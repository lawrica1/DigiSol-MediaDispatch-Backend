/**
 * Processes stored webhook events. Receivers (API) verify signatures and store each event once; here we act on
 * them: a revoked Meta permission marks matching channels permission_missing (3.2), and incoming WhatsApp messages
 * are filed into the Unified Inbox (3.4) under the tenant that owns the receiving number. 3.5: payment callbacks
 * settle payments, SMS delivery reports update messages, and STOP/ARRET replies revoke SMS consent.
 */
import { whatsappWebhookItems } from '@md/connectors';
import type { Db } from '@md/db';
import type { WebhookEvent } from '@md/payments';
import type { NotifyDeps } from '@md/publishing';
import { fileItems } from './engage.js';
import { disconnected, warnChannel, type ChannelRow } from './maintenance.js';

export interface WebhookDeps {
  sysDb: Db;
  /** md_app connection for filing inbox messages under RLS (omit to only mark events). */
  db?: Db;
  now?: () => Date;
  /** Tells who can reconnect a channel that lost its permission (needs `db`). */
  notify?: NotifyDeps;
  /** 3.5: payment callbacks and SMS reports (see growth.ts) */
  growth?: {
    payment(ev: WebhookEvent): Promise<string>;
    sms(kind: string, item: unknown): Promise<string>;
  };
}

/** Marks the event processed and returns what it was. Registered md_system use: webhooks_in has no tenant yet. */
export async function processWebhook(d: WebhookDeps, webhookId: string): Promise<string> {
  const rows = await d.sysDb.$queryRaw<{ provider: string; payload: unknown; processed_at: Date | null }[]>`
    SELECT provider, payload, processed_at FROM webhooks_in WHERE id = ${webhookId}::uuid`;
  const w = rows[0];
  if (!w || w.processed_at) return 'skipped';
  let action = 'stored';
  if ((w.provider === 'campay' || w.provider === 'fapshi' || w.provider === 'stripe') && d.growth) {
    action = `payment_${await d.growth.payment((w.payload as { event: WebhookEvent }).event)}`;
  } else if (w.provider.startsWith('sms_') && d.growth) {
    const p = w.payload as { kind: string; item: unknown };
    action = `sms_${await d.growth.sms(p.kind, p.item)}`;
  } else if (
    w.provider === 'meta' &&
    d.db &&
    (w.payload as { object?: string }).object === 'whatsapp_business_account'
  ) {
    const byPhone = new Map<string, ReturnType<typeof whatsappWebhookItems>[number]['item'][]>();
    for (const x of whatsappWebhookItems(w.payload))
      byPhone.set(x.phoneNumberId, [...(byPhone.get(x.phoneNumberId) ?? []), x.item]);
    for (const [phone, items] of byPhone) {
      const chs = await d.sysDb.$queryRaw<{ id: string; tenant_id: string; workspace_id: string }[]>`
        SELECT id, tenant_id, workspace_id FROM channels
         WHERE platform = 'whatsapp' AND external_account_id = ${phone} AND deleted_at IS NULL`;
      for (const ch of chs)
        await fileItems(
          { db: d.db },
          ch.tenant_id,
          { id: ch.id, workspaceId: ch.workspace_id },
          items,
          d.now?.() ?? new Date(),
        );
      if (chs.length) action = 'inbox_filed';
    }
  } else if (w.provider === 'meta') {
    const p = w.payload as { object?: string; entry?: { id?: string; changes?: { field?: string }[] }[] };
    const revoked = (p.entry ?? []).filter((e) =>
      e.changes?.some((c) => c.field === 'permissions' || c.field === 'deauthorize'),
    );
    for (const e of revoked) {
      if (!e.id) continue;
      // Only channels not flagged yet come back, so a repeated event does not repeat the notice.
      const flagged = await d.sysDb.$queryRaw<ChannelRow[]>`
        UPDATE channels SET health = 'permission_missing', health_detail = 'Permission removed on the platform. Reconnect.', last_health_at = now()
         WHERE external_account_id = ${e.id} AND deleted_at IS NULL AND health <> 'permission_missing'
        RETURNING id, tenant_id, workspace_id, platform::text AS platform, name, health::text AS health, token_expires_at`;
      if (d.db)
        for (const ch of flagged) await warnChannel({ db: d.db, notify: d.notify }, ch, disconnected(ch));
      action = 'permissions_revoked';
    }
  }
  await d.sysDb.$executeRaw`UPDATE webhooks_in SET processed_at = now() WHERE id = ${webhookId}::uuid`;
  return action;
}
