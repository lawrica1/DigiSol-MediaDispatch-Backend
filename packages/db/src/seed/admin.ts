/**
 * 3.6 seed: platform feature flags (global rows, idempotent) and, with demo users, one sample support ticket.
 * A flag the Super Admin has changed keeps its state: only missing flags are created.
 */
import type { Db } from '../client.js';

export const FLAGS = [
  {
    key: 'desktop.app_download',
    enabled: true,
    rollout: 100,
    description: 'Shows the “Get the desktop app” card in Settings › Workspace with the installer downloads.',
  },
] as const;

export async function seedFlags(db: Db): Promise<void> {
  for (const f of FLAGS) {
    const existing = await db.featureFlag.findFirst({
      where: { key: f.key, tenantId: null },
      select: { id: true },
    });
    if (!existing) await db.featureFlag.create({ data: { ...f, tenantId: null } });
  }
}

export async function seedSupportSample(
  db: Db,
  p: { tenantId: string; users: Record<string, string> },
): Promise<void> {
  const by = p.users.owner;
  if (!by || (await db.supportTicket.count({ where: { tenantId: p.tenantId } }))) return;
  await db.supportTicket.create({
    data: {
      tenantId: p.tenantId,
      subject: 'Sample: how do we add a second WhatsApp number?',
      category: 'question',
      status: p.users.superadmin ? 'waiting_on_customer' : 'open',
      createdBy: by,
      messages: {
        create: [
          {
            tenantId: p.tenantId,
            authorId: by,
            fromStaff: false,
            body: 'Sample ticket. We would like a second WhatsApp Business number for the Mboa Foods sample workspace. What are the steps?',
          },
          // A staff reply only when a platform admin account was seeded to sign it.
          ...(p.users.superadmin
            ? [
                {
                  tenantId: p.tenantId,
                  authorId: p.users.superadmin,
                  fromStaff: true,
                  body: 'Sample reply. Add it under Channels › Connect, choose WhatsApp, and sign in with the Meta business that owns the number. Tell us if the number does not appear.',
                },
              ]
            : []),
        ],
      },
    },
  });
}
