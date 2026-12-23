/**
 * Notifications (3.4): one call creates the in-app notice for each person, follows their channel preference and
 * quiet hours for email, writes the Delivery Log and sends a live notice. Shared by the API and the worker. Never
 * throws: a notification problem must not undo the action that caused it.
 */
import { route, type QuietHours, type Severity } from '@md/engage';
import { withTenant, type Db } from '@md/db';
import type { Redis } from 'ioredis';
import { emit } from './events.js';
import type { Mailer } from './mail.js';

export interface Notice {
  event: string;
  severity: Severity;
  title: string;
  body: string;
  link?: string | undefined;
  workspaceId?: string | null | undefined;
}

export interface NotifyDeps {
  db: Db;
  log: { warn(o: object, m: string): void; error(o: object, m: string): void };
  mailer: Pick<Mailer, 'send'>;
  redis?: Pick<Redis, 'publish'> | undefined;
  now: () => Date;
  publicWebUrl: string;
  /** True when `mailer` delivers directly (worker SMTP); false when it only queues the email (API). */
  mailDelivers?: boolean | undefined;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Email body for a notice: plain text and escaped HTML, always with a way to change email settings. */
export function noticeEmail(n: Pick<Notice, 'body' | 'link'>, publicWebUrl: string) {
  const link = n.link ? new URL(n.link, publicWebUrl).toString() : publicWebUrl;
  return {
    text: `${n.body}\n\n${link}\n\nChange which emails you get: ${publicWebUrl}/notifications/settings`,
    html: `<p>${esc(n.body)}</p><p><a href="${esc(link)}">Open in MediaDispatch</a></p><p style="color:#5f6873;font-size:12px">Change which emails you get in Notifications › Settings.</p>`,
  };
}

export async function notifyMany(
  d: NotifyDeps,
  tenantId: string,
  userIds: string[],
  n: Notice,
): Promise<number> {
  const ids = [...new Set(userIds)];
  if (!ids.length) return 0;
  try {
    const now = d.now();
    const sends: { to: string; deliveryId: string }[] = [];
    const count = await withTenant(d.db, tenantId, async (tx) => {
      // Only people who belong to this tenant (memberships are under RLS).
      const members = await tx.membership.findMany({
        where: { tenantId, userId: { in: ids } },
        select: { userId: true },
      });
      const users = await tx.user.findMany({
        where: { id: { in: [...new Set(members.map((m) => m.userId))] }, deletedAt: null },
        select: { id: true, email: true, quietHours: true },
      });
      const prefs = await tx.notificationPref.findMany({
        where: { tenantId, userId: { in: users.map((u) => u.id) }, event: n.event },
      });
      for (const u of users) {
        const pref = prefs.find((p) => p.userId === u.id) ?? null;
        const r = route(n.event, n.severity, pref, (u.quietHours as QuietHours | null) ?? null, now);
        const note = await tx.notification.create({
          data: {
            tenantId,
            userId: u.id,
            type: n.event.split('.')[0] ?? 'system',
            event: n.event,
            severity: n.severity,
            title: n.title,
            body: n.body,
            link: n.link ?? null,
            workspaceId: n.workspaceId ?? null,
          },
        });
        await tx.notificationDelivery.create({
          data: {
            tenantId,
            notificationId: note.id,
            channel: 'in_app',
            recipient: u.id,
            status: 'delivered',
            sentAt: now,
          },
        });
        if (r.email || r.digest) {
          const del = await tx.notificationDelivery.create({
            data: {
              tenantId,
              notificationId: note.id,
              channel: 'email',
              recipient: u.email,
              provider: 'smtp',
              status: r.email ? 'queued' : 'held',
              error: r.held ?? null,
            },
          });
          if (r.email) sends.push({ to: u.email, deliveryId: del.id });
        }
      }
      return users.length;
    });
    const body = noticeEmail(n, d.publicWebUrl);
    for (const s of sends) {
      try {
        await d.mailer.send({ to: s.to, template: `notify.${n.event}`, subject: n.title, ...body });
        if (d.mailDelivers)
          await withTenant(d.db, tenantId, (tx) =>
            tx.notificationDelivery.update({
              where: { id: s.deliveryId },
              data: { status: 'sent', sentAt: d.now() },
            }),
          );
      } catch (err) {
        d.log.warn({ err, event: n.event }, 'notification email not sent');
        await withTenant(d.db, tenantId, (tx) =>
          tx.notificationDelivery.update({
            where: { id: s.deliveryId },
            data: { status: 'failed', error: 'mail_unavailable' },
          }),
        );
      }
    }
    if (n.workspaceId)
      await emit(d.redis, tenantId, {
        type: 'notification.created',
        workspaceId: n.workspaceId,
        id: n.event,
      });
    return count;
  } catch (err) {
    d.log.error({ err, event: n.event }, 'notification failed');
    return 0;
  }
}

/**
 * Team events (failed posts, disconnected channels, SLA breaches): the default people plus whoever the workspace's
 * Notification Rules add. A rule marked critical raises the notice to critical (email even in quiet hours).
 */
export async function notifyEvent(
  d: NotifyDeps,
  tenantId: string,
  workspaceId: string,
  base: string[],
  n: Notice,
): Promise<number> {
  try {
    const extra = await withTenant(d.db, tenantId, async (tx) => {
      const rules = await tx.notificationRule.findMany({
        where: { tenantId, event: n.event, active: true, OR: [{ workspaceId }, { workspaceId: null }] },
      });
      const ids = new Set<string>();
      let critical = false;
      for (const r of rules) {
        const rec = r.recipients as { roles?: string[]; userIds?: string[] };
        for (const u of rec.userIds ?? []) ids.add(u);
        if (rec.roles?.length) {
          const ms = await tx.membership.findMany({
            where: {
              tenantId,
              role: { in: rec.roles as never[] },
              OR: [{ workspaceId }, { workspaceId: null }],
            },
            select: { userId: true },
          });
          for (const m of ms) ids.add(m.userId);
        }
        critical ||= r.critical;
      }
      return { ids: [...ids], critical };
    });
    return notifyMany(d, tenantId, [...base, ...extra.ids], {
      ...n,
      workspaceId,
      severity: extra.critical ? 'critical' : n.severity,
    });
  } catch (err) {
    d.log.error({ err, event: n.event }, 'notification rules failed');
    return notifyMany(d, tenantId, base, { ...n, workspaceId });
  }
}
