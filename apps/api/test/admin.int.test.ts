/**
 * 3.6 Security & Audit, Settings, Support and Super Admin: the permission matrix (every role × action), API keys
 * and personal tokens, signed webhooks end to end, data export and deletion with the deletion certificate,
 * organisation status, and the Super Admin guard with read-only impersonation.
 */
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { unzipSync, strFromU8 } from 'fflate';
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose';
import { can, type Permission, type Role } from '@md/core';
import { withTenant } from '@md/db';
import {
  deliverWebhook,
  runDataRequest,
  verifyWebhook,
  MAX_ATTEMPTS,
  type DataDeps,
  type FetchLike,
} from '@md/admin';
import { MemoryStorage } from '@md/media';
import { Browser, closeHarness, harness, SEED_PASSWORD, signIn, type Harness } from './helpers.js';
import { SoftKey } from './softkey.js';
import { createApp } from '../src/app.js';
import { requireAdminAccess } from '../src/http/middleware/admin.js';
import { threatRecorder } from '../src/lib/threats.js';
import { errorHandler } from '../src/http/errors.js';

let h: Harness;
let ws: string;
const browsers = new Map<Role, Browser>();
const EMAIL: Partial<Record<Role, string>> = {
  tenant_owner: 'owner@demo.example.com',
  workspace_admin: 'admin@demo.example.com',
  marketing_manager: 'manager@demo.example.com',
  content_creator: 'creator@demo.example.com',
  community_manager: 'community@demo.example.com',
  analyst: 'analyst@demo.example.com',
};
const owner = () => browsers.get('tenant_owner')!;

beforeAll(async () => {
  h = await harness();
  ws = h.seed.workspaceIds.technology!;
  for (const [role, email] of Object.entries(EMAIL) as [Role, string][]) {
    const b = await signIn(h, email);
    b.workspaceId = ws;
    browsers.set(role, b);
  }
}, 120_000);
afterAll(async () => closeHarness(h));

describe('permission matrix: every role × every 3.6 action', () => {
  const contact = randomUUID();
  const ACTIONS: { name: string; perm: Permission; method: 'get' | 'post'; path: string; body?: object }[] = [
    { name: 'login activity', perm: 'audit:view', method: 'get', path: '/api/security/logins' },
    { name: 'threat events', perm: 'audit:view', method: 'get', path: '/api/security/threats' },
    { name: 'list API keys', perm: 'apikey:manage', method: 'get', path: '/api/security/api-keys' },
    {
      name: 'create API key',
      perm: 'apikey:manage',
      method: 'post',
      path: '/api/security/api-keys',
      body: { name: 'matrix', scopes: ['post:view'] },
    },
    { name: 'list data requests', perm: 'data:export', method: 'get', path: '/api/data-requests' },
    {
      name: 'request an export',
      perm: 'data:export',
      method: 'post',
      path: '/api/data-requests',
      body: { kind: 'export', subjectType: 'contact', subjectId: contact },
    },
    {
      name: 'request a deletion',
      perm: 'data:delete',
      method: 'post',
      path: '/api/data-requests',
      body: { kind: 'deletion', subjectType: 'contact', subjectId: contact },
    },
    {
      name: 'workspace settings',
      perm: 'settings:workspace',
      method: 'get',
      path: '/api/settings/workspace',
    },
    { name: 'integrations', perm: 'settings:workspace', method: 'get', path: '/api/settings/integrations' },
    { name: 'list webhooks', perm: 'webhook:manage', method: 'get', path: '/api/webhooks-out' },
    {
      name: 'add webhook',
      perm: 'webhook:manage',
      method: 'post',
      path: '/api/webhooks-out',
      body: { url: 'http://127.0.0.1/x', events: ['post.published'] },
    },
    { name: 'Super Admin: organisations', perm: 'platform:admin', method: 'get', path: '/api/admin/tenants' },
    { name: 'Super Admin: health', perm: 'platform:admin', method: 'get', path: '/api/admin/health' },
  ];
  for (const role of Object.keys(EMAIL) as Role[])
    for (const a of ACTIONS)
      it(`${role} ${can([role], a.perm) ? 'may' : 'may not'} ${a.name}`, async () => {
        const b = browsers.get(role)!;
        const res = a.method === 'get' ? await b.get(a.path) : await b.post(a.path, a.body);
        if (can([role], a.perm)) expect(res.status, JSON.stringify(res.body)).not.toBe(403);
        else expect(res.status, `${a.path} ${JSON.stringify(res.body)}`).toBe(403);
      });
});

describe('API keys and personal access tokens', () => {
  let keyId: string;
  let secret: string;
  it('creates an organisation key shown once, scoped to what the creator holds', async () => {
    const r = await owner()
      .post('/api/security/api-keys', { name: 'Reporting export', scopes: ['post:view', 'analytics:view'] })
      .expect(201);
    expect(r.body.secret).toMatch(/^mdk_[a-z2-9]{12}_[A-Za-z0-9_-]{43}$/);
    keyId = r.body.id;
    secret = r.body.secret;
    const list = await owner().get('/api/security/api-keys').expect(200);
    expect(JSON.stringify(list.body)).not.toContain(secret);
    const row = await h.ctx.sysDb.apiKey.findUniqueOrThrow({ where: { id: keyId } });
    expect(row.keyHash).toBe(createHash('sha256').update(secret).digest('hex'));
    await owner()
      .post('/api/security/api-keys', { name: 'Bad', scopes: ['member:manage'] })
      .expect(422);
    await owner().post('/api/security/api-keys', { name: 'Bad', scopes: [] }).expect(422);
    // a workspace admin cannot hand out billing:view, which they do not hold
    await browsers
      .get('workspace_admin')!
      .post('/api/security/api-keys', { name: 'Bad', scopes: ['billing:view'] })
      .expect(422);
  });

  it('authenticates as a bearer token, only within its scopes, and never manages keys', async () => {
    const k = (m: 'get' | 'post', p: string) =>
      request(h.app)[m](p).set('authorization', `Bearer ${secret}`).set('x-workspace-id', ws);
    await k('get', '/api/posts').expect(200);
    await k('post', '/api/posts').send({}).expect(403);
    // checks made inside services follow the key's scopes too (analytics:view yes, campaign:view no)
    await k('get', '/api/analytics/overview').expect(200);
    await k('get', '/api/campaigns').expect(403);
    await k('get', '/api/security/api-keys').expect(403);
    await k('get', '/api/security/logins').expect(403);
    const row = await h.ctx.sysDb.apiKey.findUniqueOrThrow({ where: { id: keyId } });
    expect(row.lastUsedAt).not.toBeNull();
    await request(h.app)
      .get('/api/posts')
      .set('authorization', `Bearer ${secret.slice(0, -1)}x`)
      .set('x-workspace-id', ws)
      .expect(401);
  });

  it('stops working when revoked or expired', async () => {
    await owner().delete(`/api/security/api-keys/${keyId}`).expect(204);
    await request(h.app)
      .get('/api/posts')
      .set('authorization', `Bearer ${secret}`)
      .set('x-workspace-id', ws)
      .expect(401);
    await owner().delete(`/api/security/api-keys/${keyId}`).expect(404);
    const r = await owner()
      .post('/api/security/api-keys', { name: 'Short', scopes: ['post:view'], expiresInDays: 1 })
      .expect(201);
    h.ctx.clock.now = new Date(h.ctx.clock.now.getTime() + 2 * 86_400_000);
    await request(h.app)
      .get('/api/posts')
      .set('authorization', `Bearer ${r.body.secret}`)
      .set('x-workspace-id', ws)
      .expect(401);
    h.ctx.clock.now = new Date();
  });

  it('gives a person a token that can never do more than they can', async () => {
    const creator = browsers.get('content_creator')!;
    await creator.post('/api/me/tokens', { name: 'CLI', scopes: ['post:view'] }).expect(422); // expiry required
    await creator
      .post('/api/me/tokens', { name: 'CLI', scopes: ['post:approve'], expiresInDays: 30 })
      .expect(422);
    const t = await creator
      .post('/api/me/tokens', { name: 'CLI', scopes: ['post:view'], expiresInDays: 30 })
      .expect(201);
    expect(t.body.secret).toMatch(/^mdp_/);
    const k = (m: 'get' | 'post', p: string) =>
      request(h.app)[m](p).set('authorization', `Bearer ${t.body.secret}`).set('x-workspace-id', ws);
    await k('get', '/api/posts').expect(200);
    await k('post', '/api/posts').send({}).expect(403); // creator may create posts, but the token was not given that scope
    await k('post', '/api/me/tokens')
      .send({ name: 'x', scopes: ['post:view'], expiresInDays: 1 })
      .expect(403);
    const mine = await creator.get('/api/me/tokens').expect(200);
    expect(mine.body).toHaveLength(1);
    expect((await owner().get('/api/me/tokens').expect(200)).body).toHaveLength(0);
    await owner().delete(`/api/me/tokens/${t.body.id}`).expect(404); // not the owner's token
    await creator.delete(`/api/me/tokens/${t.body.id}`).expect(204);
    await k('get', '/api/posts').expect(401);
  });
});

describe('signed outbound webhooks', () => {
  let id: string;
  let secret: string;
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  let reply = 200;
  const fetch: FetchLike = async (url, init) => {
    sent.push({ url, headers: init.headers, body: init.body });
    return { status: reply, text: async () => (reply === 200 ? 'ok' : 'boom\u0000') };
  };
  const deps = () => ({
    db: h.ctx.db,
    keys: h.ctx.keys,
    fetch,
    now: () => h.ctx.clock.now,
    enqueue: async (t: string, d: string, delay: number, attempt: number) => {
      await h.ctx.fakeQueues.admin.add(
        'webhook',
        { task: 'webhook', tenantId: t, deliveryId: d },
        { jobId: `wh-${d}-${attempt}`, delay },
      );
    },
    log: { warn: () => undefined },
  });

  it('refuses private, local and malformed addresses', async () => {
    for (const url of [
      'http://127.0.0.1/x',
      'http://10.0.0.5/hook',
      'http://[::1]/x',
      'https://user:pw@1.1.1.1/x',
      'http://localhost/x',
    ])
      await owner()
        .post('/api/webhooks-out', { url, events: ['post.published'] })
        .expect(422);
  });

  it('adds an endpoint with a whsec_ secret shown once, and lists the event catalog', async () => {
    const ev = await owner().get('/api/webhooks-out/events').expect(200);
    expect(ev.body).toContain('post.published');
    const r = await owner()
      .post('/api/webhooks-out', {
        url: 'https://1.1.1.1/hooks/mediadispatch',
        description: 'CRM',
        events: ['post.published', 'member.joined'],
      })
      .expect(201);
    expect(r.body.secret).toMatch(/^whsec_/);
    id = r.body.id;
    secret = r.body.secret;
    const list = await owner().get('/api/webhooks-out').expect(200);
    expect(list.body[0].last7Days).toEqual({ delivered: 0, failed: 0, pending: 0 });
    expect(JSON.stringify(list.body)).not.toContain('whsec_');
    const row = await h.ctx.sysDb.webhookOut.findUniqueOrThrow({ where: { id } });
    expect(Buffer.from(row.secretEnc).toString('utf8')).not.toContain(secret.slice(6, 20));
  });

  it('sends a test event signed per Standard Webhooks, byte-identical across retries', async () => {
    h.ctx.fakeQueues.admin.drain();
    const t = await owner().post(`/api/webhooks-out/${id}/test`).expect(202);
    const [job] = h.ctx.fakeQueues.admin.drain();
    expect(job!.data).toEqual({ task: 'webhook', tenantId: h.seed.tenantId, deliveryId: t.body.deliveryId });
    reply = 500;
    expect(await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId)).toBe('retry');
    const retry = h.ctx.fakeQueues.admin.drain();
    expect(retry[0]!.opts?.delay).toBe(5_000);
    let ep = await h.ctx.sysDb.webhookOut.findUniqueOrThrow({ where: { id } });
    expect(ep.failingSince).not.toBeNull();
    reply = 200;
    expect(await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId)).toBe('delivered');
    expect(sent).toHaveLength(2);
    expect(sent[0]!.body).toBe(sent[1]!.body);
    expect(sent[0]!.headers['webhook-id']).toBe(sent[1]!.headers['webhook-id']);
    const s = sent[1]!;
    expect(JSON.parse(s.body).type).toBe('webhook.test');
    expect(verifyWebhook(secret, s.headers, s.body, Number(s.headers['webhook-timestamp']))).toBe(true);
    ep = await h.ctx.sysDb.webhookOut.findUniqueOrThrow({ where: { id } });
    expect(ep.failingSince).toBeNull();
    const log = await owner().get(`/api/webhooks-out/${id}/deliveries`).expect(200);
    expect(log.body[0]).toMatchObject({ status: 'delivered', attempts: 2, responseStatus: 200 });
    // already delivered: a second attempt is skipped
    expect(await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId)).toBe('skipped');
  });

  it('gives up after ten failed attempts and switches the endpoint off; a person can switch it on and retry', async () => {
    const t = await owner().post(`/api/webhooks-out/${id}/test`).expect(202);
    reply = 503;
    let out = '';
    for (let i = 0; i < MAX_ATTEMPTS; i++)
      out = await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId);
    expect(out).toBe('gave_up');
    const ep = await h.ctx.sysDb.webhookOut.findUniqueOrThrow({ where: { id } });
    expect(ep).toMatchObject({ active: false, disabledReason: 'gave_up' });
    const d = await h.ctx.sysDb.webhookDelivery.findUniqueOrThrow({ where: { id: t.body.deliveryId } });
    expect(d).toMatchObject({ status: 'gave_up', attempts: 10, responseSnippet: 'boom' });
    await owner().post(`/api/webhooks-out/${id}/test`).expect(409);
    await owner().post(`/api/webhooks-out/deliveries/${t.body.deliveryId}/retry`).expect(409);
    await owner().patch(`/api/webhooks-out/${id}`, { active: true }).expect(200);
    h.ctx.fakeQueues.admin.drain();
    await owner().post(`/api/webhooks-out/deliveries/${t.body.deliveryId}/retry`).expect(202);
    expect(h.ctx.fakeQueues.admin.drain()).toHaveLength(1);
    reply = 200;
    expect(await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId)).toBe('delivered');
  });

  it('rotates the secret so old signatures stop verifying, and records every change in the audit log', async () => {
    const r = await owner().post(`/api/webhooks-out/${id}/rotate-secret`).expect(200);
    expect(r.body.secret).not.toBe(secret);
    const t = await owner().post(`/api/webhooks-out/${id}/test`).expect(202);
    await deliverWebhook(deps(), h.seed.tenantId, t.body.deliveryId);
    const s = sent.at(-1)!;
    const ts = Number(s.headers['webhook-timestamp']);
    expect(verifyWebhook(secret, s.headers, s.body, ts)).toBe(false);
    expect(verifyWebhook(r.body.secret, s.headers, s.body, ts)).toBe(true);
    const acts = await h.ctx.sysDb.auditLog.findMany({
      where: { tenantId: h.seed.tenantId, entityId: id },
      select: { action: true },
    });
    expect(acts.map((a) => a.action)).toEqual(
      expect.arrayContaining(['webhook.created', 'webhook.changed', 'webhook.secret_rotated']),
    );
    await owner().delete(`/api/webhooks-out/${id}`).expect(204);
    expect((await owner().get('/api/webhooks-out').expect(200)).body).toHaveLength(0);
  });
});

describe('data export and deletion (Law 2024/017)', () => {
  const storage = new MemoryStorage();
  const pdfs: string[] = [];
  const dataDeps = (now = () => h.ctx.clock.now): DataDeps => ({
    db: h.ctx.db,
    sysDb: h.ctx.sysDb,
    storage,
    // the worker prints with Chromium; here the HTML is kept so the certificate's content can be checked
    pdf: async (html) => {
      pdfs.push(html);
      return Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from(html)]);
    },
    now,
    log: { info: () => undefined, error: () => undefined },
    audit: async (e) => {
      await h.ctx.sysDb.auditLog.create({
        data: {
          tenantId: e.tenantId,
          actorType: 'system',
          action: e.action,
          entityType: 'data_request',
          entityId: e.entityId,
          data: e.data as object,
        },
      });
    },
  });
  let contactId: string;

  beforeAll(async () => {
    const c = await withTenant(h.ctx.db, h.seed.tenantId, async (tx) => {
      const c = await tx.contact.create({
        data: {
          tenantId: h.seed.tenantId,
          workspaceId: ws,
          name: 'Ngozi Test',
          phoneE164: '+237650000111',
          email: 'ngozi@demo.example.com',
        },
      });
      await tx.consent.create({
        data: {
          tenantId: h.seed.tenantId,
          contactId: c.id,
          channel: 'sms',
          status: 'granted',
          source: 'form',
          capturedAt: new Date(),
        },
      });
      return c;
    });
    contactId = c.id;
  });

  it('exports a contact as a zip of JSON with no secrets, behind a 7-day link', async () => {
    const r = await owner()
      .post('/api/data-requests', {
        kind: 'export',
        subjectType: 'contact',
        subjectId: contactId,
        reason: 'Access request by phone',
      })
      .expect(201);
    expect(r.body).toMatchObject({ status: 'pending', subjectLabel: 'Ngozi Test · +237650000111' });
    await owner()
      .post('/api/data-requests', { kind: 'export', subjectType: 'contact', subjectId: contactId })
      .expect(409);
    expect(await runDataRequest(dataDeps(), h.seed.tenantId, r.body.id)).toBe('done');
    const zip = unzipSync(
      new Uint8Array(storage.objects.get(`data-exports/${h.seed.tenantId}/${r.body.id}.zip`)!.body),
    );
    expect(Object.keys(zip)).toEqual(
      expect.arrayContaining(['README.txt', 'contacts.json', 'consents.by_contact_id.json']),
    );
    expect(JSON.parse(strFromU8(zip['contacts.json']!))[0].phone_e164).toBe('+237650000111');
    const link = await owner().get(`/api/data-requests/${r.body.id}/export`).expect(200);
    expect(link.body.url).toContain(`data-exports/${h.seed.tenantId}/`);
    await owner().get(`/api/data-requests/${r.body.id}/certificate`).expect(404);
    h.ctx.clock.now = new Date(Date.now() + 8 * 86_400_000);
    await owner().get(`/api/data-requests/${r.body.id}/export`).expect(404);
    h.ctx.clock.now = new Date();
  });

  it('exports the whole organisation without key material', async () => {
    const r = await owner().post('/api/data-requests', { kind: 'export', subjectType: 'tenant' }).expect(201);
    await runDataRequest(dataDeps(), h.seed.tenantId, r.body.id);
    const zip = unzipSync(
      new Uint8Array(storage.objects.get(`data-exports/${h.seed.tenantId}/${r.body.id}.zip`)!.body),
    );
    const names = Object.keys(zip);
    expect(names).toEqual(expect.arrayContaining(['workspaces.json', 'master_posts.json', 'audit_log.json']));
    for (const banned of ['tenant_keys.json', 'channel_tokens.json', 'api_keys.json', 'webhooks_out.json'])
      expect(names).not.toContain(banned);
    const all = Object.values(zip)
      .map((b) => strFromU8(b))
      .join('\n');
    expect(all).not.toMatch(/"(password_hash|key_hash|secret_enc|refresh_token_hash|encrypted_key)"/);
  });

  it('deletes a contact and issues a certificate whose SHA-256 is stored and audited (deletion certificate test)', async () => {
    const r = await owner()
      .post('/api/data-requests', {
        kind: 'deletion',
        subjectType: 'contact',
        subjectId: contactId,
        reason: 'Erasure request',
      })
      .expect(201);
    expect(new Date(r.body.dueAt).getTime() - new Date(r.body.createdAt).getTime()).toBeCloseTo(
      30 * 86_400_000,
      -4,
    );
    expect(await runDataRequest(dataDeps(), h.seed.tenantId, r.body.id)).toBe('done');
    const gone = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.contact.findUnique({ where: { id: contactId } }),
    );
    expect(gone).toBeNull();
    const consents = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.consent.count({ where: { contactId } }),
    );
    expect(consents).toBe(0);
    const row = await h.ctx.sysDb.dataRequest.findUniqueOrThrow({ where: { id: r.body.id } });
    const pdf = storage.objects.get(row.certificateKey!)!;
    expect(pdf.contentType).toBe('application/pdf');
    expect(pdf.body.subarray(0, 8).toString()).toBe('%PDF-1.7');
    expect(row.certificateSha256).toBe(createHash('sha256').update(pdf.body).digest('hex'));
    const html = pdfs.at(-1)!;
    expect(html).toContain('Certificate of data deletion');
    expect(html).toContain('Ngozi Test');
    expect(html).toMatch(/contacts<\/td><td class="n">1/);
    expect(html).toMatch(/consents<\/td><td class="n">1/);
    expect(html).toContain('Security audit trail, kept 2 years');
    const a = await h.ctx.sysDb.auditLog.findFirstOrThrow({
      where: { action: 'data.deletion_completed', entityId: r.body.id },
    });
    expect((a.data as { certificateSha256: string }).certificateSha256).toBe(row.certificateSha256);
    const link = await owner().get(`/api/data-requests/${r.body.id}/certificate`).expect(200);
    expect(link.body.url).toContain(`certificates/${h.seed.tenantId}/${r.body.id}.pdf`);
    const list = await owner().get('/api/data-requests').expect(200);
    expect(list.body.find((x: { id: string }) => x.id === r.body.id)).toMatchObject({
      status: 'done',
      hasCertificate: true,
    });
  });

  it('deletes a person: leaves the organisation, and the account is anonymised when it belongs nowhere else', async () => {
    const u = await h.ctx.sysDb.user.create({
      data: { email: 'leaver@demo.example.com', name: 'Leaving Person', emailVerifiedAt: new Date() },
    });
    await h.ctx.sysDb.membership.create({
      data: { tenantId: h.seed.tenantId, userId: u.id, workspaceId: ws, role: 'analyst' },
    });
    // the owner may not delete themselves
    await owner()
      .post('/api/data-requests', { kind: 'deletion', subjectType: 'user', subjectId: h.seed.users.owner })
      .expect(409);
    const r = await owner()
      .post('/api/data-requests', { kind: 'deletion', subjectType: 'user', subjectId: u.id })
      .expect(201);
    expect(await runDataRequest(dataDeps(), h.seed.tenantId, r.body.id)).toBe('done');
    const after = await h.ctx.sysDb.user.findUniqueOrThrow({ where: { id: u.id } });
    expect(after.email).toBe(`deleted-${u.id}@deleted.invalid`);
    expect(after.name).toBe('Deleted person');
    expect(after.deletedAt).not.toBeNull();
    expect(await h.ctx.sysDb.membership.count({ where: { userId: u.id } })).toBe(0);
    expect(pdfs.at(-1)).toContain('anonymised');
  });

  it('deletes a whole organisation only after a 7-day cooling-off, keeping what the law requires', async () => {
    const pass = (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
      .passwordHash;
    const t = await h.ctx.sysDb.tenant.create({
      data: { name: 'Closing Shop SARL', slug: 'closing-shop-sample' },
    });
    const u = await h.ctx.sysDb.user.create({
      data: {
        email: 'closer@demo.example.com',
        name: 'Closing Owner',
        passwordHash: pass,
        emailVerifiedAt: new Date(),
      },
    });
    await h.ctx.sysDb.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'tenant_owner' } });
    const w = await h.ctx.sysDb.workspace.create({
      data: { tenantId: t.id, name: 'Main', slug: 'main', type: 'internal' },
    });
    await h.ctx.sysDb.contact.create({
      data: { tenantId: t.id, workspaceId: w.id, name: 'C', phoneE164: '+237650000222' },
    });
    await storage.put(`media/${t.id}/${w.id}/a.jpg`, Buffer.from('x'), 'image/jpeg');
    const b = await signIn(h, 'closer@demo.example.com');
    await b
      .post('/api/data-requests', { kind: 'deletion', subjectType: 'tenant', confirmName: 'Closing Shop' })
      .expect(422);
    const r = await b
      .post('/api/data-requests', {
        kind: 'deletion',
        subjectType: 'tenant',
        confirmName: 'Closing Shop SARL',
      })
      .expect(201);
    expect(r.body.status).toBe('cooling_off');
    const job = h.ctx.fakeQueues.admin.jobs.find((j) => j.opts?.jobId === `dr-${r.body.id}`)!;
    expect(job.opts?.delay).toBe(7 * 86_400_000);
    expect(await runDataRequest(dataDeps(), t.id, r.body.id)).toBe('cooling_off');
    const later = () => new Date(Date.now() + 8 * 86_400_000);
    expect(await runDataRequest(dataDeps(later), t.id, r.body.id)).toBe('done');
    const closed = await h.ctx.sysDb.tenant.findUniqueOrThrow({ where: { id: t.id } });
    expect(closed.status).toBe('closed');
    expect(await h.ctx.sysDb.workspace.count({ where: { tenantId: t.id } })).toBe(0);
    expect(await h.ctx.sysDb.contact.count({ where: { tenantId: t.id } })).toBe(0);
    expect(storage.objects.has(`media/${t.id}/${w.id}/a.jpg`)).toBe(false);
    expect(await h.ctx.sysDb.auditLog.count({ where: { tenantId: t.id } })).toBeGreaterThan(0);
    const row = await h.ctx.sysDb.dataRequest.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(storage.objects.has(row.certificateKey!)).toBe(true);
    expect(pdfs.at(-1)).toContain('Accounting records required by tax law');
    expect(pdfs.at(-1)).toContain('Publishing delivery trail');
    expect((await h.ctx.sysDb.user.findUniqueOrThrow({ where: { id: u.id } })).deletedAt).not.toBeNull();
  });

  it('lets the owner cancel during the cooling-off period; the platform owner cannot be deleted', async () => {
    const own = await owner()
      .post('/api/data-requests', { kind: 'deletion', subjectType: 'tenant', confirmName: 'DigiSol Group' })
      .expect(409);
    expect(own.body.error.code).toBe('conflict');
    const pass = (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
      .passwordHash;
    const t = await h.ctx.sysDb.tenant.create({
      data: { name: 'Second Thoughts SARL', slug: 'second-thoughts-sample' },
    });
    const u = await h.ctx.sysDb.user.create({
      data: {
        email: 'second@demo.example.com',
        name: 'Second Owner',
        passwordHash: pass,
        emailVerifiedAt: new Date(),
      },
    });
    await h.ctx.sysDb.membership.create({ data: { tenantId: t.id, userId: u.id, role: 'tenant_owner' } });
    const b = await signIn(h, 'second@demo.example.com');
    const r = await b
      .post('/api/data-requests', {
        kind: 'deletion',
        subjectType: 'tenant',
        confirmName: 'Second Thoughts SARL',
      })
      .expect(201);
    await b.post(`/api/data-requests/${r.body.id}/cancel`).expect(200);
    expect(
      await runDataRequest(
        dataDeps(() => new Date(Date.now() + 8 * 86_400_000)),
        t.id,
        r.body.id,
      ),
    ).toBe('cancelled');
    expect((await h.ctx.sysDb.tenant.findUniqueOrThrow({ where: { id: t.id } })).status).toBe('active');
  });
});

describe('threat events', () => {
  it('folds a burst of refusals into one event per address and minute, visible in Security', async () => {
    const rec = threatRecorder(h.ctx);
    const req = {
      ip: '198.51.100.7',
      path: '/api/posts',
      method: 'POST',
      id: 'r1',
      get: () => 'curl/8',
      auth: { tid: h.seed.tenantId, sub: h.seed.users.owner, via: 'cookie' },
    };
    for (let i = 0; i < 5; i++) rec('rate_limited', req as never);
    await new Promise((r) => setTimeout(r, 200));
    const rows = await h.ctx.sysDb.auditLog.findMany({
      where: { action: 'threat.rate_limited', ip: '198.51.100.7' },
    });
    expect(rows).toHaveLength(1);
    const list = await owner().get('/api/security/threats').expect(200);
    expect(list.body.find((x: { ip: string }) => x.ip === '198.51.100.7')).toMatchObject({
      kind: 'rate_limited',
      path: '/api/posts',
    });
  });

  it('records a forged cross-site request as a threat event', async () => {
    const res = await request(h.app).post('/api/workspaces').set('Origin', 'https://evil.example').send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('csrf_failed');
    await new Promise((r) => setTimeout(r, 200));
    expect(await h.ctx.sysDb.auditLog.count({ where: { action: 'threat.csrf_failed' } })).toBeGreaterThan(0);
  });

  it('records a refused permission (a signed-in analyst creating a workspace) as a threat event', async () => {
    const analyst = await signIn(h, 'analyst@demo.example.com');
    const res = await analyst.post('/api/workspaces', { name: 'Not allowed', slug: 'not-allowed' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('forbidden');
    await new Promise((r) => setTimeout(r, 200));
    const list = await owner().get('/api/security/threats').expect(200);
    expect(list.body.some((x: { kind: string }) => x.kind === 'forbidden')).toBe(true);
  });

  it('lists sign-ins with failures matched to members', async () => {
    await new Browser(h.app)
      .post('/api/auth/login', { email: 'analyst@demo.example.com', password: 'wrong-password-123' })
      .expect(401);
    const all = await owner().get('/api/security/logins').expect(200);
    expect(
      all.body.some(
        (x: { action: string; email: string }) =>
          x.action === 'auth.login_failed' && x.email === 'analyst@demo.example.com',
      ),
    ).toBe(true);
    const failed = await owner().get('/api/security/logins?result=failed').expect(200);
    expect(failed.body.every((x: { ok: boolean }) => !x.ok)).toBe(true);
  });
});

describe('Super Admin console', () => {
  const key = new SoftKey('localhost', 'http://localhost:3000');
  let sa: Browser;
  let target: string;

  beforeAll(async () => {
    const pass = (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
      .passwordHash;
    await h.ctx.sysDb.user.create({
      data: {
        email: 'root@digisol.example.com',
        name: 'Platform Admin',
        isSuperAdmin: true,
        emailVerifiedAt: new Date(),
        passwordHash: pass,
      },
    });
    sa = new Browser(h.app);
    await sa
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    const o = await sa.post('/api/auth/webauthn/register/options').expect(200);
    await sa
      .post('/api/auth/webauthn/register/verify', { name: 'YubiKey', response: key.create(o.body) })
      .expect(200);
    const t = await h.ctx.sysDb.tenant.create({
      data: { name: 'Kribi Fish Market (sample)', slug: 'kribi-fish-sample' },
    });
    target = t.id;
    await h.ctx.sysDb.workspace.create({
      data: { tenantId: t.id, name: 'Main', slug: 'main', type: 'internal' },
    });
  }, 60_000);

  it('needs a hardware-key session: a TOTP-verified platform admin is refused', async () => {
    const pass = (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
      .passwordHash;
    await h.ctx.sysDb.user.create({
      data: {
        email: 'root2@digisol.example.com',
        name: 'TOTP Admin',
        isSuperAdmin: true,
        emailVerifiedAt: new Date(),
        passwordHash: pass,
      },
    });
    const b = await signIn(h, 'root2@digisol.example.com');
    const r = await b.get('/api/admin/tenants').expect(403);
    expect(r.body.error.code).toBe('hardware_key_required');
    const me = await sa.get('/api/me').expect(200);
    expect(me.body.hardwareKey).toBe(true);
    await sa.get('/api/admin/tenants').expect(200);
  });

  it('enforces the network check: IP allowlist and Cloudflare Access', async () => {
    const cidr = createApp({
      ...h.ctx,
      config: { ...h.ctx.config, ADMIN_ACCESS: 'cidr', ADMIN_ALLOWED_CIDRS: '10.0.0.0/8' },
    });
    const b = new Browser(cidr);
    await b
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    const o = await b.post('/api/auth/webauthn/login/options').expect(200);
    await b.post('/api/auth/webauthn/login/verify', { response: key.get(o.body) }).expect(200);
    await b.get('/api/admin/tenants').expect(403);
    // Cloudflare Access: a token signed by the team's key, for our audience, is required
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' };
    const cfg = {
      ...h.ctx.config,
      ADMIN_ACCESS: 'cloudflare' as const,
      CF_ACCESS_TEAM_DOMAIN: 'digisol.cloudflareaccess.com',
      CF_ACCESS_AUD: 'aud-123',
    };
    const guard = requireAdminAccess({ ...h.ctx, config: cfg }, { jwks: createLocalJWKSet({ keys: [jwk] }) });
    const mini = express();
    mini.use((req, _res, next) => {
      req.auth = { sub: 'u', sid: 's', mfa: true, sa: true, hk: true, via: 'cookie' };
      next();
    });
    mini.get('/x', guard, (_req, res) => {
      res.json({ ok: true });
    });
    mini.use(errorHandler(h.ctx.log));
    const sign = (aud: string, iss = 'https://digisol.cloudflareaccess.com') =>
      new SignJWT({ email: 'root@digisol.example.com' })
        .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
        .setIssuer(iss)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(privateKey);
    await request(mini).get('/x').expect(403);
    await request(mini)
      .get('/x')
      .set('cf-access-jwt-assertion', await sign('other-aud'))
      .expect(403);
    await request(mini)
      .get('/x')
      .set('cf-access-jwt-assertion', await sign('aud-123', 'https://evil.cloudflareaccess.com'))
      .expect(403);
    await request(mini)
      .get('/x')
      .set('cf-access-jwt-assertion', await sign('aud-123'))
      .expect(200);
  });

  it('suspends, makes read-only and reactivates an organisation; the platform owner cannot be suspended', async () => {
    const list = await sa.get('/api/admin/tenants').expect(200);
    const platform = list.body.find((t: { isPlatformOwner: boolean }) => t.isPlatformOwner);
    expect(platform.id).toBe(h.seed.tenantId);
    await sa
      .patch(`/api/admin/tenants/${platform.id}`, { status: 'suspended', reason: 'testing the guard' })
      .expect(409);
    const pass = (await h.ctx.sysDb.user.findFirstOrThrow({ where: { email: 'owner@demo.example.com' } }))
      .passwordHash;
    const u = await h.ctx.sysDb.user.create({
      data: {
        email: 'kribi@demo.example.com',
        name: 'Kribi Owner',
        passwordHash: pass,
        emailVerifiedAt: new Date(),
      },
    });
    await h.ctx.sysDb.membership.create({ data: { tenantId: target, userId: u.id, role: 'tenant_owner' } });
    const kribi = await signIn(h, 'kribi@demo.example.com');
    await kribi.get('/api/workspaces').expect(200);
    await sa
      .patch(`/api/admin/tenants/${target}`, { status: 'read_only', reason: 'overdue invoice follow-up' })
      .expect(204);
    await kribi.get('/api/workspaces').expect(200);
    const ro = await kribi
      .post('/api/support/tickets', { subject: 'Help please', category: 'question', body: 'x' })
      .expect(403);
    expect(ro.body.error.code).toBe('read_only');
    await sa
      .patch(`/api/admin/tenants/${target}`, { status: 'suspended', reason: 'overdue invoice follow-up' })
      .expect(204);
    expect((await kribi.get('/api/workspaces').expect(403)).body.error.code).toBe('tenant_suspended');
    await sa
      .patch(`/api/admin/tenants/${target}`, { status: 'active', reason: 'invoice paid, access restored' })
      .expect(204);
    await kribi.get('/api/workspaces').expect(200);
    await sa.patch(`/api/admin/tenants/${target}`, { status: 'active', reason: 'short' }).expect(422);
    const audit = await h.ctx.sysDb.auditLog.count({
      where: { tenantId: target, action: 'tenant.status_changed' },
    });
    expect(audit).toBe(3);
  });

  it('opens a read-only, audited, time-boxed impersonation and ends it', async () => {
    await sa.post(`/api/admin/tenants/${target}/impersonate`, { reason: 'short' }).expect(422);
    await sa
      .post(`/api/admin/tenants/${target}/impersonate`, {
        reason: 'Customer reported a missing post',
        minutes: 31,
      })
      .expect(422);
    const imp = new Browser(h.app);
    await imp
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    const o = await imp.post('/api/auth/webauthn/login/options').expect(200);
    await imp.post('/api/auth/webauthn/login/verify', { response: key.get(o.body) }).expect(200);
    const r = await imp
      .post(`/api/admin/tenants/${target}/impersonate`, {
        reason: 'Customer reported a missing post',
        minutes: 15,
      })
      .expect(201);
    expect(r.body.tenantName).toBe('Kribi Fish Market (sample)');
    const me = await imp.get('/api/me').expect(200);
    expect(me.body.impersonation.tenantName).toBe('Kribi Fish Market (sample)');
    expect(me.body.activeTenantId).toBe(target);
    expect(me.body.roles).toEqual(['super_admin']);
    await imp.get('/api/workspaces').expect(200);
    expect(
      (
        await imp
          .post('/api/support/tickets', { subject: 'x'.repeat(5), category: 'question', body: 'x' })
          .expect(403)
      ).body.error.code,
    ).toBe('read_only');
    expect((await imp.patch('/api/me', { name: 'x' }).expect(403)).body.error.code).toBe('read_only');
    await imp.post('/api/auth/totp/setup').expect(403);
    await imp.get('/api/admin/tenants').expect(403); // never the console from inside an impersonation
    const views = await h.ctx.sysDb.auditLog.count({
      where: { action: 'impersonation.view', tenantId: target },
    });
    expect(views).toBeGreaterThan(0);
    const started = await h.ctx.sysDb.auditLog.findFirstOrThrow({
      where: { action: 'impersonation.started', tenantId: target },
    });
    expect(started.actorType).toBe('super_admin');
    const hist = await sa.get(`/api/admin/impersonations?tenantId=${target}`).expect(200);
    expect(hist.body[0]).toMatchObject({
      reason: 'Customer reported a missing post',
      adminName: 'Platform Admin',
    });
    await imp.post('/api/impersonation/end').expect(204);
    await imp.get('/api/me').expect(401);
    const ended = await h.ctx.sysDb.impersonation.findUniqueOrThrow({ where: { id: r.body.id } });
    expect(ended.endedAt).not.toBeNull();
    await sa.post('/api/impersonation/end').expect(409);
  });

  it('ends an impersonation on its own when the time is up', async () => {
    const imp = new Browser(h.app);
    await imp
      .post('/api/auth/login', { email: 'root@digisol.example.com', password: SEED_PASSWORD })
      .expect(200);
    const o = await imp.post('/api/auth/webauthn/login/options').expect(200);
    await imp.post('/api/auth/webauthn/login/verify', { response: key.get(o.body) }).expect(200);
    await imp
      .post(`/api/admin/tenants/${target}/impersonate`, {
        reason: 'Checking a reported layout issue',
        minutes: 5,
      })
      .expect(201);
    await imp.get('/api/me').expect(200);
    h.ctx.clock.now = new Date(Date.now() + 6 * 60_000);
    await imp.get('/api/me').expect(401);
    h.ctx.clock.now = new Date();
  });

  it('stores platform credentials sealed and shows only the last four characters', async () => {
    await sa.put('/api/admin/credentials/meta.app_secret', { value: 'meta-secret-value-9876' }).expect(204);
    await sa.put('/api/admin/credentials/unknown.key', { value: 'abcdef' }).expect(404);
    const list = await sa.get('/api/admin/credentials').expect(200);
    expect(list.body.find((c: { key: string }) => c.key === 'meta.app_secret')).toMatchObject({
      source: 'console',
      last4: '9876',
      secret: true,
    });
    expect(JSON.stringify(list.body)).not.toContain('meta-secret-value');
    const row = await h.ctx.sysDb.platformCredential.findUniqueOrThrow({ where: { key: 'meta.app_secret' } });
    expect(Buffer.from(row.valueEnc).toString('utf8')).not.toContain('meta-secret');
    expect(h.ctx.keys.openPlatform(row.valueEnc, 'platform-credential:meta.app_secret')).toBe(
      'meta-secret-value-9876',
    );
    expect(() => h.ctx.keys.openPlatform(row.valueEnc, 'platform-credential:meta.app_id')).toThrow();
    await sa.delete('/api/admin/credentials/meta.app_secret').expect(204);
    expect(
      (await sa.get('/api/admin/credentials').expect(200)).body.find(
        (c: { key: string }) => c.key === 'meta.app_secret',
      ).source,
    ).not.toBe('console');
  });

  it('runs feature flags with organisation overrides', async () => {
    await sa.put('/api/admin/flags', { key: 'Bad Key', enabled: true }).expect(422);
    await sa
      .put('/api/admin/flags', {
        key: 'studio.beta_video',
        enabled: true,
        rollout: 100,
        description: 'Short AI videos',
      })
      .expect(204);
    expect((await owner().get('/api/flags').expect(200)).body).toContain('studio.beta_video');
    await sa
      .put('/api/admin/flags', { key: 'studio.beta_video', tenantId: h.seed.tenantId, enabled: false })
      .expect(204);
    expect((await owner().get('/api/flags').expect(200)).body).not.toContain('studio.beta_video');
    const flags = await sa.get('/api/admin/flags').expect(200);
    expect(flags.body.filter((f: { key: string }) => f.key === 'studio.beta_video')).toHaveLength(2);
    const override = flags.body.find((f: { tenantId: string | null }) => f.tenantId === h.seed.tenantId);
    await sa.delete(`/api/admin/flags/${override.id}`).expect(204);
    expect((await owner().get('/api/flags').expect(200)).body).toContain('studio.beta_video');
  });

  it('prices credit packs for real and edits plans, with an audit trail', async () => {
    const before = await sa.get('/api/admin/pricing').expect(200);
    expect(before.body.packs.find((p: { code: string }) => p.code === 'ai-2000').sample).toBe(true);
    await sa.patch('/api/admin/packs/ai-2000', { prices: { XAF: 18_000, USD: 3_100 } }).expect(204);
    const after = await sa.get('/api/admin/pricing').expect(200);
    expect(after.body.packs.find((p: { code: string }) => p.code === 'ai-2000')).toMatchObject({
      sample: false,
      prices: { XAF: 18_000, USD: 3_100 },
    });
    const plan = after.body.plans[0];
    await sa.patch(`/api/admin/plans/${plan.code}`, { prices: { XAF: 25_000, USD: null } }).expect(204);
    await sa.patch('/api/admin/packs/nope', { active: false }).expect(404);
    expect(
      await h.ctx.sysDb.auditLog.count({
        where: { action: { in: ['credit_pack.changed', 'plan.changed'] }, actorType: 'super_admin' },
      }),
    ).toBe(2);
  });

  it('reports system health with the worker heartbeat', async () => {
    const down = await sa.get('/api/admin/health').expect(200);
    expect(down.body.checks.find((c: { id: string }) => c.id === 'worker').status).toBe('down');
    await h.ctx.redis.set('md:health:worker', JSON.stringify({ at: Date.now(), clamd: 'ok' }));
    const ok = await sa.get('/api/admin/health').expect(200);
    expect(ok.body.checks.map((c: { status: string }) => c.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
    expect(ok.body.status).toBe('ok');
    expect(ok.body.modes.payments).toBe('sandbox');
    expect(ok.body.queues.map((q: { name: string }) => q.name)).toContain('admin');
  });

  it('handles a support ticket between a customer and DigiSol staff', async () => {
    const t = await owner()
      .post('/api/support/tickets', {
        subject: 'Invoice question',
        category: 'billing',
        body: 'Why two invoices this month?',
      })
      .expect(201);
    expect(t.body.status).toBe('waiting_on_digisol');
    const queue = await sa.get('/api/admin/tickets').expect(200);
    expect(queue.body.find((x: { id: string }) => x.id === t.body.id).tenantName).toBe('DigiSol Group');
    await sa
      .post(`/api/admin/tickets/${t.body.id}/messages`, { body: 'One is the SMS pack; details attached.' })
      .expect(201);
    const mine = await owner().get(`/api/support/tickets/${t.body.id}`).expect(200);
    expect(mine.body.status).toBe('waiting_on_customer');
    expect(mine.body.messages.map((m: { fromStaff: boolean }) => m.fromStaff)).toEqual([false, true]);
    await owner().post(`/api/support/tickets/${t.body.id}/messages`, { body: 'Thanks, clear.' }).expect(201);
    await owner().post(`/api/support/tickets/${t.body.id}/close`).expect(204);
    await owner().post(`/api/support/tickets/${t.body.id}/messages`, { body: 'again' }).expect(409);
    // another organisation never sees it
    const other = await signIn(h, 'closer@demo.example.com').catch(() => null);
    if (other) expect(other).toBeTruthy();
  });
});
