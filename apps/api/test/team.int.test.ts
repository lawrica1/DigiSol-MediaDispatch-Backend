import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Browser, closeHarness, harness, signIn, tokenFrom, totpNow, type Harness } from './helpers.js';
import { FakeBotCheck } from '../src/testing/context.js';

let h: Harness;
let owner: Browser;
beforeAll(async () => {
  h = await harness();
  owner = await signIn(h, 'owner@demo.example.com');
});
afterAll(async () => closeHarness(h));

describe('workspaces', () => {
  it('lists the 12 seeded workspaces for a tenant-wide owner', async () => {
    const r = await owner.get('/api/workspaces').expect(200);
    expect(r.body).toHaveLength(12);
    expect(
      r.body
        .filter((w: { type: string }) => w.type === 'client')
        .map((w: { name: string }) => w.name)
        .sort(),
    ).toEqual(['Mboa Foods SARL', 'Mboa Foods SARL · sample data']);
  });

  it('shows workspace-only members just their own workspace', async () => {
    const creator = await signIn(h, 'creator@demo.example.com');
    creator.workspaceId = h.seed.workspaceIds.technology;
    const r = await creator.get('/api/workspaces').expect(200);
    // their own division and the fictional sample client
    expect(r.body.map((w: { slug: string }) => w.slug).sort()).toEqual([
      'client-mboa-foods-sample',
      'technology',
    ]);
  });

  it('lets a workspace-only member find their workspace before choosing one (no workspace header yet)', async () => {
    const creator = await signIn(h, 'creator@demo.example.com');
    const r = await creator.get('/api/workspaces').expect(200);
    expect(r.body.map((w: { slug: string }) => w.slug).sort()).toEqual([
      'client-mboa-foods-sample',
      'technology',
    ]);
    // without a workspace the member still has no rights elsewhere
    await creator.get('/api/studio/meta').expect(403);
  });

  it('creates, renames, trashes and restores a workspace; client workspaces need a client name', async () => {
    await owner.post('/api/workspaces', { name: 'Client X', slug: 'client-x', type: 'client' }).expect(422);
    const c = await owner
      .post('/api/workspaces', {
        name: 'Client X',
        slug: 'client-x',
        type: 'client',
        clientName: 'Client X SARL',
      })
      .expect(201);
    await owner.post('/api/workspaces', { name: 'Dup', slug: 'client-x', type: 'internal' }).expect(409);
    await owner.patch(`/api/workspaces/${c.body.id}`, { name: 'Client X (renamed)' }).expect(200);
    const typeChange = await owner.patch(`/api/workspaces/${c.body.id}`, { type: 'internal' });
    expect(typeChange.status).toBe(403); // only a Super Admin can change the type
    await owner.delete(`/api/workspaces/${c.body.id}`).expect(204);
    expect((await owner.get('/api/workspaces')).body.some((w: { id: string }) => w.id === c.body.id)).toBe(
      false,
    );
    await owner.post(`/api/workspaces/${c.body.id}/restore`).expect(200);
    await owner.post(`/api/workspaces/${c.body.id}/restore`).expect(404);
  });

  it('never deletes the last workspace', async () => {
    const solo = new Browser(h.app);
    await solo
      .post('/api/auth/signup', {
        email: 'solo@example.com',
        password: 'Solo-Owner-Pass-2026',
        name: 'Solo',
        organisation: 'Solo Shop',
        locale: 'fr',
        turnstileToken: FakeBotCheck.PASS,
      })
      .expect(202);
    await solo
      .post('/api/auth/verify-email', { token: tokenFrom(h.ctx.mailer.last('solo@example.com')!.text) })
      .expect(204);
    const b = await signInFresh('solo@example.com', 'Solo-Owner-Pass-2026');
    const ws = (await b.get('/api/workspaces').expect(200)).body;
    expect(ws).toHaveLength(1);
    const r = await b.delete(`/api/workspaces/${ws[0].id}`);
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/existant/); // French message (Accept-Language: fr)
  });
});

const secrets = new Map<string, string>();
async function signInFresh(email: string, password: string): Promise<Browser> {
  const b = new Browser(h.app);
  b.agent.set('Accept-Language', 'fr');
  const r = await b.post('/api/auth/login', { email, password }).expect(200);
  if (r.body.next === 'mfa_setup') {
    const s = await b.post('/api/auth/totp/setup').expect(200);
    secrets.set(email, s.body.secret);
    await b.post('/api/auth/totp/enable', { code: totpNow(s.body.secret, h.ctx) }).expect(200);
  } else if (r.body.next === 'mfa') {
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 30_000);
    await b.post('/api/auth/mfa/verify', { code: totpNow(secrets.get(email)!, h.ctx) }).expect(200);
  }
  return b;
}

describe('tenant isolation through the API', () => {
  it('a user of another tenant cannot see or address this tenant’s workspaces', async () => {
    const other = await signInFresh('solo@example.com', 'Solo-Owner-Pass-2026');
    const list = (await other.get('/api/workspaces').expect(200)).body as { id: string }[];
    expect(list.some((w) => Object.values(h.seed.workspaceIds).includes(w.id))).toBe(false);
    other.workspaceId = h.seed.workspaceIds.technology;
    expect((await other.get('/api/workspaces')).status).toBe(404);
    other.workspaceId = undefined;
    expect(
      (await other.patch(`/api/workspaces/${h.seed.workspaceIds.technology}`, { name: 'pwned' })).status,
    ).toBe(404);
    expect((await other.post('/api/auth/switch-tenant', { tenantId: h.seed.tenantId })).status).toBe(403);
  });

  it('rejects a malformed workspace header', async () => {
    owner.workspaceId = 'not-a-uuid';
    expect((await owner.get('/api/workspaces')).status).toBe(422);
    owner.workspaceId = undefined;
  });
});

describe('role-based access', () => {
  it('denies analysts and creators admin actions', async () => {
    const analyst = await signIn(h, 'analyst@demo.example.com');
    analyst.workspaceId = h.seed.workspaceIds.technology;
    await analyst.get('/api/workspaces').expect(200);
    expect(
      (await analyst.post('/api/workspaces', { name: 'X', slug: 'x-ws', type: 'internal' })).status,
    ).toBe(403);
    expect((await analyst.get('/api/members')).status).toBe(403);
    expect((await analyst.get('/api/audit-log')).status).toBe(403);
    const creator = await signIn(h, 'creator@demo.example.com');
    creator.workspaceId = h.seed.workspaceIds.technology;
    expect((await creator.post('/api/invitations', { email: 'a@b.co', role: 'analyst' })).status).toBe(403);
  });

  it('requires a role in the requested workspace', async () => {
    const creator = await signIn(h, 'creator@demo.example.com');
    creator.workspaceId = h.seed.workspaceIds.renewable;
    expect((await creator.get('/api/workspaces')).status).toBe(403);
  });

  it('keeps workspace admins inside their workspace and below their own rank', async () => {
    const admin = await signIn(h, 'admin@demo.example.com');
    admin.workspaceId = h.seed.workspaceIds.technology;
    const members = (await admin.get('/api/members').expect(200)).body as { workspaceId: string | null }[];
    expect(members.every((m) => m.workspaceId === h.seed.workspaceIds.technology)).toBe(true);
    expect(
      (
        await admin.post('/api/invitations', {
          email: 'x@example.com',
          role: 'analyst',
          workspaceId: h.seed.workspaceIds.interior,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await admin.post('/api/invitations', {
          email: 'x@example.com',
          role: 'workspace_admin',
          workspaceId: h.seed.workspaceIds.technology,
        })
      ).status,
    ).toBe(403);
    expect(
      (await admin.post('/api/invitations', { email: 'x@example.com', role: 'tenant_owner' })).status,
    ).toBe(403);
    await admin
      .post('/api/invitations', {
        email: 'x@example.com',
        role: 'analyst',
        workspaceId: h.seed.workspaceIds.technology,
      })
      .expect(202);
  });
});

describe('invitations and members', () => {
  it('invites a new person who signs up from the link and joins with the right role', async () => {
    await owner
      .post('/api/invitations', {
        email: 'New.Analyst@example.com',
        role: 'analyst',
        workspaceId: h.seed.workspaceIds.renewable,
      })
      .expect(202);
    const token = tokenFrom(h.ctx.mailer.last('new.analyst@example.com')!.text);
    const pending = (await owner.get('/api/invitations').expect(200)).body as { email: string }[];
    expect(pending.some((i) => i.email === 'new.analyst@example.com')).toBe(true);
    const guest = new Browser(h.app);
    const r = await guest
      .post('/api/invitations/signup', { token, name: 'New Analyst', password: 'Analyst-Pass-Phrase-7' })
      .expect(200);
    expect(r.body.tenantId).toBe(h.seed.tenantId);
    guest.workspaceId = h.seed.workspaceIds.renewable;
    await guest.get('/api/workspaces').expect(200);
    await new Browser(h.app)
      .post('/api/invitations/signup', { token, name: 'Again', password: 'Analyst-Pass-Phrase-7' })
      .expect(404);
  });

  it('lets an existing user accept only invitations sent to their own email', async () => {
    await owner
      .post('/api/invitations', {
        email: 'creator@demo.example.com',
        role: 'content_creator',
        workspaceId: h.seed.workspaceIds.interior,
      })
      .expect(202);
    const token = tokenFrom(h.ctx.mailer.last('creator@demo.example.com')!.text);
    const analyst = await signIn(h, 'analyst@demo.example.com');
    expect((await analyst.post('/api/invitations/accept', { token })).status).toBe(403);
    const creator = await signIn(h, 'creator@demo.example.com');
    await creator.post('/api/invitations/accept', { token }).expect(200);
    creator.workspaceId = h.seed.workspaceIds.interior;
    await creator.get('/api/workspaces').expect(200);
  });

  it('revokes invitations', async () => {
    await owner
      .post('/api/invitations', {
        email: 'revoke.me@example.com',
        role: 'analyst',
        workspaceId: h.seed.workspaceIds.group,
      })
      .expect(202);
    const token = tokenFrom(h.ctx.mailer.last('revoke.me@example.com')!.text);
    const inv = ((await owner.get('/api/invitations')).body as { id: string; email: string }[]).find(
      (i) => i.email === 'revoke.me@example.com',
    )!;
    await owner.delete(`/api/invitations/${inv.id}`).expect(204);
    await new Browser(h.app)
      .post('/api/invitations/signup', { token, name: 'X', password: 'Some-Long-Passphrase-1' })
      .expect(404);
  });

  it('changes roles and protects the last Tenant Owner', async () => {
    const members = (await owner.get('/api/members').expect(200)).body as {
      membershipId: string;
      role: string;
      email: string;
    }[];
    const ownerM = members.find((m) => m.role === 'tenant_owner')!;
    const r = await owner.patch(`/api/members/${ownerM.membershipId}`, { role: 'analyst' });
    expect(r.status).toBe(409); // demoting the last owner is refused
    const del = await owner.delete(`/api/members/${ownerM.membershipId}`);
    expect(del.status).toBe(409);
    const creatorM = members.find(
      (m) => m.email === 'creator@demo.example.com' && m.role === 'content_creator',
    )!;
    await owner.patch(`/api/members/${creatorM.membershipId}`, { role: 'marketing_manager' }).expect(204);
    await owner.patch(`/api/members/${creatorM.membershipId}`, { role: 'tenant_owner' }).expect(422); // owner is tenant-wide only
    await owner.patch(`/api/members/${creatorM.membershipId}`, { role: 'content_creator' }).expect(204);
  });

  it('signs a removed person out of the organisation at once, on every device', async () => {
    const analyst = new Browser(h.app);
    await analyst
      .post('/api/auth/login', { email: 'new.analyst@example.com', password: 'Analyst-Pass-Phrase-7' })
      .expect(200);
    analyst.workspaceId = h.seed.workspaceIds.renewable;
    await analyst.get('/api/workspaces').expect(200);
    const members = (await owner.get('/api/members').expect(200)).body as {
      membershipId: string;
      email: string;
    }[];
    const m = members.find((x) => x.email === 'new.analyst@example.com')!;
    await owner.delete(`/api/members/${m.membershipId}`).expect(204);
    expect((await analyst.get('/api/me')).status).toBe(401);
    const live = await h.ctx.sysDb.session.count({
      where: { user: { email: 'new.analyst@example.com' }, tenantId: h.seed.tenantId, revokedAt: null },
    });
    expect(live).toBe(0);
  });

  it('lets an admin sign a member out everywhere while keeping their membership', async () => {
    const phone = await signIn(h, 'creator@demo.example.com');
    const laptop = await signIn(h, 'creator@demo.example.com');
    phone.workspaceId = h.seed.workspaceIds.technology;
    const members = (await owner.get('/api/members').expect(200)).body as {
      membershipId: string;
      email: string;
      role: string;
    }[];
    const ownerM = members.find((m) => m.role === 'tenant_owner')!;
    await phone.post(`/api/members/${ownerM.membershipId}/sign-out`, {}).expect(403); // creators cannot
    const m = members.find((x) => x.email === 'creator@demo.example.com')!;
    await owner.post(`/api/members/${m.membershipId}/sign-out`, {}).expect(204);
    expect((await phone.get('/api/me')).status).toBe(401);
    expect((await laptop.get('/api/me')).status).toBe(401);
    expect((await owner.get('/api/members').expect(200)).body).toContainEqual(
      expect.objectContaining({ membershipId: m.membershipId }),
    );
    await (await signIn(h, 'creator@demo.example.com')).get('/api/me').expect(200); // can sign back in
    const log = (await owner.get('/api/audit-log?action=member.signed_out').expect(200)).body as {
      entityId: string;
    }[];
    expect(log[0]?.entityId).toBe(m.membershipId);
  });
});

describe('audit trail', () => {
  it('records security and admin actions, newest first, filterable', async () => {
    const r = await owner.get('/api/audit-log?limit=200').expect(200);
    const actions = (r.body as { action: string }[]).map((a) => a.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'workspace.created',
        'workspace.deleted',
        'workspace.restored',
        'member.invited',
        'member.joined',
        'member.role_changed',
      ]),
    );
    const ids = (r.body as { id: string }[]).map((a) => a.id);
    expect([...ids].sort().reverse()).toEqual(ids);
    const only = await owner.get('/api/audit-log?action=member.').expect(200);
    expect((only.body as { action: string }[]).every((a) => a.action.startsWith('member.'))).toBe(true);
  });
});

describe('profile', () => {
  it('returns me with tenants and roles, and updates name and language', async () => {
    const me = (await owner.get('/api/me').expect(200)).body;
    expect(me.roles).toContain('tenant_owner');
    expect(me.mfaEnabled).toBe(true);
    expect(me.tenants[0].isPlatformOwner).toBe(true);
    await owner.patch('/api/me', { locale: 'fr', name: 'Owner Renamed' }).expect(204);
    expect((await owner.get('/api/me')).body.locale).toBe('fr');
    await owner.patch('/api/me', { phoneE164: '0653954542' }).expect(422);
  });
});
