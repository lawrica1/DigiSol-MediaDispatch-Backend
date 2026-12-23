/**
 * Plan, engage, measure (3.4) through the HTTP API against Postgres with RLS, on the fictional sample workspace
 * "Mboa Foods SARL · sample data" from the seed: campaigns and the two-person boost rule, approvals with a client
 * review link and the scheduling gate, calendar, inbox reply rules, analytics and reports, notifications, clients.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withTenant } from '@md/db';
import { Browser, closeHarness, harness, signIn, type Harness } from './helpers.js';

let h: Harness;
let ws: string;
let owner: Browser;
let manager: Browser;
let creator: Browser;
let community: Browser;
let analyst: Browser;

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  h = await harness({ CONNECTORS_MODE: 'sandbox' });
  ws = h.seed.workspaceIds['client-mboa-foods-sample']!;
  expect(ws).toBeTruthy();
  owner = await signIn(h, 'owner@demo.example.com');
  manager = await signIn(h, 'manager@demo.example.com');
  creator = await signIn(h, 'creator@demo.example.com');
  community = await signIn(h, 'community@demo.example.com');
  analyst = await signIn(h, 'analyst@demo.example.com');
  for (const b of [owner, manager, creator, community, analyst]) b.workspaceId = ws;
}, 120_000);

afterAll(async () => closeHarness(h));

describe('Campaigns and Boost & Paid Ads', () => {
  let campaignId: string;

  it('creates, validates and lists campaigns; analysts cannot create', async () => {
    const bad = await manager
      .post('/api/campaigns', { name: 'X', goal: 'sales', startDate: day(5), endDate: day(1) })
      .expect(422);
    expect(bad.body.error.fields.endDate).toBe('before_start');
    await analyst
      .post('/api/campaigns', { name: 'X', goal: 'sales', startDate: day(1), endDate: day(5) })
      .expect(403);
    const c = await manager
      .post('/api/campaigns', {
        name: 'Rainy season soups',
        goal: 'engagement',
        startDate: day(0),
        endDate: day(30),
        budgetMinor: 100_000,
        kpis: { views: 10_000 },
      })
      .expect(201);
    campaignId = c.body.id;
    const list = await analyst.get('/api/campaigns').expect(200);
    expect(list.body.map((x: { name: string }) => x.name)).toEqual(
      expect.arrayContaining(['Rainy season soups', 'Ndolé Fridays']),
    );
    const ndole = list.body.find((x: { name: string }) => x.name === 'Ndolé Fridays');
    expect(ndole.published).toBeGreaterThan(0);
    expect(ndole.spentMinor).toBeGreaterThan(0);
    await manager.patch(`/api/campaigns/${campaignId}`, { status: 'active' }).expect(200);
  });

  it('shows results against KPIs and the Campaign Pulse', async () => {
    const list = await manager.get('/api/campaigns?status=active').expect(200);
    const ndole = list.body.find((x: { name: string }) => x.name === 'Ndolé Fridays');
    const r = await manager.get(`/api/campaigns/${ndole.id}/results`).expect(200);
    expect(r.body.totals.views).toBeGreaterThan(0);
    expect(r.body.kpis.find((k: { key: string }) => k.key === 'views').progress).toBeGreaterThan(0);
    const pulse = await manager.get('/api/campaigns/pulse').expect(200);
    expect(pulse.body.campaigns.map((c: { name: string }) => c.name)).toContain('Ndolé Fridays');
    expect(pulse.body.campaigns.find((c: { name: string }) => c.name === 'Ndolé Fridays').boostsWaiting).toBe(
      1,
    );
  });

  it('enforces the two-person rule and keeps ads in sandbox', async () => {
    const published = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.postVersion.findFirst({
        where: { platform: 'facebook', status: 'published', masterPost: { workspaceId: ws } },
      }),
    );
    const startAt = new Date(Date.now() + 86_400_000).toISOString();
    const endAt = new Date(Date.now() + 6 * 86_400_000).toISOString();
    const tooSmall = await manager
      .post('/api/boosts', {
        postVersionId: published!.id,
        objective: 'engagement',
        budgetMinor: 1000,
        currency: 'XAF',
        startAt,
        endAt,
      })
      .expect(422);
    expect(tooSmall.body.error.fields).toBeTruthy();
    const b = await manager
      .post('/api/boosts', {
        postVersionId: published!.id,
        campaignId,
        objective: 'engagement',
        budgetMinor: 25_000,
        currency: 'XAF',
        startAt,
        endAt,
        audience: { countries: ['CM'] },
      })
      .expect(201);
    expect(b.body.status).toBe('draft');
    expect(b.body.sandbox).toBe(true);
    await manager.post(`/api/boosts/${b.body.id}/submit`, {}).expect(200);
    const self = await manager.post(`/api/boosts/${b.body.id}/approve`, {}).expect(403);
    expect(self.body.error.fields.boost).toBe('two_person');
    await creator.post(`/api/boosts/${b.body.id}/approve`, {}).expect(403);
    const ok = await owner
      .post(`/api/boosts/${b.body.id}/approve`, { note: 'Fine for one week' })
      .expect(200);
    expect(ok.body.status).toBe('approved');
    expect(ok.body.approvedByName).toBe('Demo Owner');
    const again = await owner.post(`/api/boosts/${b.body.id}/approve`, {}).expect(409);
    expect(again.body.error.fields.boost).toBe('not_allowed');
    // the requester was told
    const notes = await manager.get('/api/notifications').expect(200);
    expect(notes.body.items.some((n: { event: string }) => n.event === 'boost.approved')).toBe(true);
  });
});

describe('Approvals with a client review link, and the scheduling gate', () => {
  let postId: string;
  let approvalId: string;
  let channelId: string;

  it('sends a post through a role step and a client step', async () => {
    const ch = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.channel.findFirst({ where: { workspaceId: ws, platform: 'facebook' } }),
    );
    channelId = ch!.id;
    const p = await creator
      .post('/api/posts', {
        title: 'Weekend eru',
        body: 'Eru and fufu this weekend at Mboa Foods, Buea.',
        mediaIds: [],
        channelIds: [channelId],
      })
      .expect(201);
    postId = p.body.id;
    // a workflow applies to every post here, so scheduling waits for approval
    const blocked = await manager
      .post(`/api/posts/${postId}/schedule`, { runAt: new Date(Date.now() + 3 * 86_400_000).toISOString() })
      .expect(409);
    expect(blocked.body.error.fields.approval).toBe('required');
    const a = await creator
      .post(`/api/posts/${postId}/approval`, { note: 'Please check the price' })
      .expect(201);
    approvalId = a.body.id;
    expect(a.body.steps).toHaveLength(2);
    // the marketing managers were told
    const notes = await manager.get('/api/notifications?unread=true').expect(200);
    expect(notes.body.items.some((n: { event: string }) => n.event === 'approval.requested')).toBe(true);
    const mine = await manager.get('/api/approvals?mine=true').expect(200);
    expect(mine.body.map((x: { id: string }) => x.id)).toContain(approvalId);
    expect(mine.body.find((x: { id: string }) => x.id === approvalId).canDecide).toBe(true);
    // the person who asked is never offered the decision (and the API refuses it)
    const asked = await creator.get(`/api/approvals?postId=${postId}`).expect(200);
    expect(asked.body[0].canDecide).toBe(false);
    await creator.post(`/api/approvals/${approvalId}/decision`, { decision: 'approved' }).expect(403);
    const needsWhy = await manager
      .post(`/api/approvals/${approvalId}/decision`, { decision: 'rejected' })
      .expect(422);
    expect(needsWhy.body.error.fields.comment).toBe('required');
    const s1 = await manager
      .post(`/api/approvals/${approvalId}/decision`, { decision: 'approved' })
      .expect(200);
    expect(s1.body.currentStep).toBe(1);
    expect(s1.body.status).toBe('pending');
  });

  it('lets the client decide once through a hashed link', async () => {
    const link = await creator
      .post(`/api/approvals/${approvalId}/review-link`, {
        email: 'client@demo.example.com',
        name: 'Client Reviewer',
      })
      .expect(201);
    const token = new URL(link.body.url).pathname.split('/').pop()!;
    expect(h.ctx.mailer.last('client@demo.example.com')?.text).toContain(link.body.url);
    // only the hash is stored
    const step = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.approvalStep.findUnique({ where: { id: link.body.stepId } }),
    );
    expect(step!.reviewTokenHash).not.toContain(token);
    const guest = new Browser(h.app);
    const view = await guest.get(`/api/review/${token}`).expect(200);
    expect(view.headers['cache-control']).toBe('no-store');
    expect(view.body.state).toBe('active');
    expect(view.body.post.body).toContain('Eru and fufu');
    expect(JSON.stringify(view.body)).not.toContain('demo.example.com');
    await guest.get('/api/review/not-a-token').expect(422);
    await guest.get(`/api/review/${'A'.repeat(43)}`).expect(404);
    await guest.post(`/api/review/${token}`, { decision: 'approved', name: 'Client Reviewer' }).expect(200);
    await guest.post(`/api/review/${token}`, { decision: 'approved', name: 'Client Reviewer' }).expect(404);
    const done = await manager.get(`/api/approvals?postId=${postId}`).expect(200);
    expect(done.body[0].status).toBe('approved');
    expect(done.body[0].steps[1].decidedByName).toBe('Client Reviewer');
    const trail = await manager.get('/api/approvals/trail').expect(200);
    expect(
      trail.body.some((e: { type: string; guest: boolean }) => e.type === 'approval_approved' && e.guest),
    ).toBe(true);
  });

  it('schedules an approved post, and an edit makes the approval stale', async () => {
    const runAt = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const s = await manager.post(`/api/posts/${postId}/schedule`, { runAt }).expect(200);
    expect(s.body.status).toBe('scheduled');
    await manager.post(`/api/posts/${postId}/unschedule`, {}).expect(200);
    await creator
      .put(`/api/posts/${postId}`, {
        title: 'Weekend eru',
        body: 'Eru, fufu and water fufu this weekend.',
        mediaIds: [],
        channelIds: [channelId],
      })
      .expect(200);
    const stale = await manager.get(`/api/approvals?postId=${postId}`).expect(200);
    expect(stale.body[0].stale).toBe(true);
    const blocked = await manager.post(`/api/posts/${postId}/schedule`, { runAt }).expect(409);
    expect(blocked.body.error.fields.approval).toBe('required');
  });

  it('keeps comments and history on the post', async () => {
    const c = await manager
      .post(`/api/posts/${postId}/comments`, { body: 'Price is right now.' })
      .expect(201);
    const mineC = c.body.comments.find((x: { mine: boolean }) => x.mine);
    await manager.patch(`/api/posts/${postId}/comments/${mineC.id}`, { resolved: true }).expect(200);
    const t = await creator.get(`/api/posts/${postId}/thread`).expect(200);
    expect(t.body.comments.map((x: { body: string }) => x.body)).toEqual(
      expect.arrayContaining(['Please check the price', 'Price is right now.']),
    );
    expect(t.body.events.map((e: { type: string }) => e.type)).toEqual(
      expect.arrayContaining(['approval_requested', 'approval_approved']),
    );
  });
});

describe('Calendar & Scheduler', () => {
  it('shows posts and holidays, and adds and confirms events', async () => {
    const year = new Date().getUTCFullYear();
    const ev = await manager.get(`/api/calendar/events?year=${year}`).expect(200);
    expect(ev.body.some((e: { nameEn: string }) => e.nameEn === 'National Day')).toBe(true);
    const est = ev.body.find((e: { estimated: boolean }) => e.estimated);
    if (est) {
      await manager.post(`/api/calendar/events/${est.id}/confirm`, {}).expect(403);
      const c = await owner.post(`/api/calendar/events/${est.id}/confirm`, {}).expect(200);
      const after = await owner.get(`/api/calendar/events?year=${year}`).expect(200);
      expect(after.body.find((e: { id: string }) => e.id === c.body.id).estimated).toBe(false);
    }
    await manager
      .post('/api/calendar/events', { date: day(10), nameEn: 'Buea food fair', kind: 'event' })
      .expect(201);
    const cal = await manager.get(`/api/calendar?from=${day(-1)}&to=${day(14)}`).expect(200);
    const kinds = new Set(cal.body.items.map((i: { kind: string }) => i.kind));
    expect(kinds.has('post')).toBe(true);
    expect(kinds.has('event')).toBe(true);
    expect(cal.body.timezone).toBe('Africa/Douala');
    await manager.get(`/api/calendar?from=${day(0)}&to=${day(90)}`).expect(422);
  });

  it('learns best times from the sample results and manages slots and recurring posts', async () => {
    const bt = await manager.get('/api/calendar/best-times').expect(200);
    expect(bt.body.posts).toBeGreaterThanOrEqual(20);
    expect(bt.body.suggestions[0].source).toBe('learned');
    const slots = await manager.get('/api/calendar/slots').expect(200);
    const fb = slots.body.channels.find((c: { platform: string }) => c.platform === 'facebook');
    const set = await manager
      .put(`/api/calendar/slots/${fb.id}`, {
        slots: [
          { weekday: 2, minute: 12 * 60 },
          { weekday: 4, minute: 19 * 60 },
        ],
      })
      .expect(200);
    expect(set.body.channels.find((c: { id: string }) => c.id === fb.id).next).toBeTruthy();
    const post = (await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.masterPost.findFirst({ where: { workspaceId: ws, status: 'published' } }),
    ))!;
    const badRule = await manager
      .post('/api/calendar/recurring', {
        postId: post.id,
        rule: { freq: 'weekly', interval: 1, weekdays: [], time: '12:00', start: day(1) },
      })
      .expect(422);
    expect(badRule.body.error.fields).toBeTruthy();
    const rec = await manager
      .post('/api/calendar/recurring', {
        postId: post.id,
        rule: { freq: 'weekly', interval: 1, weekdays: [5], time: '11:30', start: day(1), count: 6 },
      })
      .expect(201);
    expect(rec.body.upcoming.length).toBe(5);
    await analyst
      .post('/api/calendar/recurring', {
        postId: post.id,
        rule: { freq: 'daily', interval: 1, time: '11:30', start: day(1) },
      })
      .expect(403);
  });
});

describe('Unified Inbox', () => {
  it('lists conversations with SLA state and counts', async () => {
    const list = await community.get('/api/inbox').expect(200);
    expect(list.body.length).toBeGreaterThanOrEqual(6);
    const counts = await community.get('/api/inbox/counts').expect(200);
    expect(counts.body.kinds.whatsapp.open).toBe(2);
    const mine = await community.get('/api/inbox?assignee=me').expect(200);
    expect(mine.body.map((t: { subject: string }) => t.subject)).toContain('Order question');
  });

  it('applies the WhatsApp 24-hour window and queues replies for the worker', async () => {
    const list = await community.get('/api/inbox?kind=whatsapp').expect(200);
    const old = list.body.find((t: { subject: string }) => t.subject.endsWith('202'));
    const fresh = list.body.find((t: { subject: string }) => t.subject.endsWith('101'));
    const o = await community.get(`/api/inbox/${old.id}`).expect(200);
    expect(o.body.window.open).toBe(false);
    expect(o.body.window.whenClosed).toBe('template');
    expect(o.body.budget.freeLimit).toBe(1000);
    const refused = await community
      .post(`/api/inbox/${old.id}/reply`, { text: 'Yes we get koki' })
      .expect(409);
    expect(refused.body.error.fields.reply).toBe('template_required');
    await community
      .post(`/api/inbox/${old.id}/reply`, {
        text: 'Hello, your order',
        template: { name: 'order_update', language: 'en' },
      })
      .expect(200);
    const r = await community
      .post(`/api/inbox/${fresh.id}/reply`, { text: 'Oui, nous livrons à Limbe samedi.' })
      .expect(200);
    expect(r.body.messages.at(-1).status).toBe('queued');
    expect(r.body.status).toBe('pending');
    expect(r.body.sla).toBe('none');
    expect(h.ctx.fakeQueues.engage.jobs.filter((j) => j.data.task === 'reply').length).toBeGreaterThanOrEqual(
      2,
    );
    await analyst.post(`/api/inbox/${fresh.id}/reply`, { text: 'x' }).expect(403);
  });

  it('assigns with a notification and keeps saved replies', async () => {
    const list = await owner.get('/api/inbox?kind=comment&assignee=none').expect(200);
    const t = list.body[0];
    const users = await withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
      tx.user.findFirst({ where: { email: 'community@demo.example.com' } }),
    );
    await manager.patch(`/api/inbox/${t.id}`, { assigneeId: users!.id }).expect(403);
    await owner.patch(`/api/inbox/${t.id}`, { assigneeId: users!.id, priority: 'high' }).expect(200);
    const n = await community.get('/api/notifications').expect(200);
    expect(n.body.items.some((x: { event: string }) => x.event === 'inbox.assigned')).toBe(true);
    const sr = await community.get('/api/saved-replies').expect(200);
    expect(sr.body.map((x: { shortcut: string }) => x.shortcut)).toEqual(
      expect.arrayContaining(['/delivery', '/livraison']),
    );
    const dup = await community
      .post('/api/saved-replies', { title: 'Dup', body: 'x', locale: 'en', shortcut: '/delivery' })
      .expect(422);
    expect(dup.body.error.fields.shortcut).toBe('taken');
    const board = await manager.get('/api/inbox/sla').expect(200);
    expect(board.body.people.length).toBeGreaterThan(0);
  });
});

describe('Analytics & Reports', () => {
  it('reports totals with period comparison, platforms, posts and audience', async () => {
    const o = await analyst.get('/api/analytics/overview').expect(200);
    expect(o.body.totals.views).toBeGreaterThan(10_000);
    expect(o.body.series.views).toHaveLength(28);
    expect(o.body.changes.views).not.toBeNull();
    const p = await analyst.get('/api/analytics/platforms').expect(200);
    expect(p.body.platforms.map((x: { platform: string }) => x.platform)).toEqual(
      expect.arrayContaining(['facebook', 'instagram']),
    );
    const posts = await analyst
      .get(`/api/analytics/posts?from=${day(-60)}&to=${day(0)}&sort=rate`)
      .expect(200);
    expect(posts.body.posts.length).toBeGreaterThan(10);
    const aud = await analyst.get('/api/analytics/audience').expect(200);
    expect(aud.body.followersGained).toBeGreaterThan(0);
    await creator.get('/api/analytics/overview').expect(403);
  });

  it('exports CSV for Excel and queues report files', async () => {
    const csv = await analyst.get(`/api/analytics/export/posts?from=${day(-60)}&to=${day(0)}`).expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain('Published,Platform,Channel,Post');
    const needsRecipients = await analyst
      .post('/api/reports', {
        name: 'Weekly',
        definition: { sections: ['overview'], period: { preset: 'last_7' } },
        format: 'pdf',
        locale: 'fr',
        recipients: [],
        schedule: { freq: 'weekly', interval: 1, weekdays: [1], time: '08:00', start: day(0) },
      })
      .expect(422);
    expect(needsRecipients.body.error.fields.recipients).toBe('required');
    const saved = await analyst
      .post('/api/reports', {
        name: 'Weekly',
        definition: { sections: ['overview', 'top_posts'], period: { preset: 'last_7' } },
        format: 'pdf',
        locale: 'fr',
        recipients: ['client@demo.example.com'],
        schedule: { freq: 'weekly', interval: 1, weekdays: [1], time: '08:00', start: day(0) },
      })
      .expect(201);
    expect(saved.body.nextRunAt).toBeTruthy();
    const run = await analyst
      .post('/api/reports/run', { reportId: saved.body.id, format: 'xlsx' })
      .expect(202);
    expect(run.body.status).toBe('queued');
    expect(h.ctx.fakeQueues.engage.jobs.some((j) => j.data.task === 'report')).toBe(true);
    await analyst.get(`/api/report-runs/${run.body.id}/download`).expect(409);
  });

  it('tracks competitors from public counts', async () => {
    const c = await analyst.get('/api/competitors').expect(200);
    expect(c.body[0].latest[0].followers).toBeGreaterThan(0);
    await analyst
      .post(`/api/competitors/${c.body[0].id}/snapshots`, {
        date: day(5),
        platform: 'facebook',
        followers: 1,
      })
      .expect(422);
  });
});

describe('Notifications', () => {
  it('validates quiet hours and keeps preferences per person', async () => {
    await manager
      .put('/api/notifications/prefs', { quietHours: { start: '22:00', end: '22:00' } })
      .expect(422);
    const p = await manager
      .put('/api/notifications/prefs', {
        quietHours: { start: '21:00', end: '07:00' },
        events: [{ event: 'report.ready', channels: ['in_app', 'email'], digest: true }],
      })
      .expect(200);
    expect(p.body.quietHours.start).toBe('21:00');
    expect(p.body.events.find((e: { event: string }) => e.event === 'report.ready')).toMatchObject({
      digest: true,
      custom: true,
    });
    const read = await manager.post('/api/notifications/read', { ids: 'all' }).expect(200);
    expect(read.body.unread).toBe(0);
  });

  it('shows the delivery log with masked addresses to rule managers only', async () => {
    await analyst.get('/api/notifications/delivery-log').expect(403);
    const log = await owner.get('/api/notifications/delivery-log').expect(200);
    const email = log.body.items.find((i: { channel: string }) => i.channel === 'email');
    expect(email.recipient).toMatch(/^.•••@demo\.example\.com$/);
    const rule = await owner
      .post('/api/notification-rules', { event: 'post.failed', roles: ['marketing_manager'], critical: true })
      .expect(201);
    expect(rule.body.id).toBeTruthy();
    await owner.post('/api/notification-rules', { event: 'nope', roles: ['analyst'] }).expect(422);
  });
});

describe('Clients & Portfolio', () => {
  it('keeps internal and client totals apart and enforces contract and spend rules', async () => {
    await manager.get('/api/clients/portfolio').expect(403);
    const p = await owner.get('/api/clients/portfolio').expect(200);
    expect(p.body.internal.workspaces).toBe(10);
    expect(p.body.client.workspaces).toBe(2);
    const sample = p.body.workspaces.find((w: { id: string }) => w.id === ws);
    expect(sample.contract.hoursIncluded).toBe(24);
    const conflict = await owner
      .post('/api/clients/contracts', {
        workspaceId: ws,
        name: 'Second',
        startDate: day(0),
        retainerMinor: 1,
        currency: 'XAF',
        cycle: 'monthly',
        hoursIncluded: 1,
        status: 'active',
      })
      .expect(409);
    expect(conflict.body.error.fields.status).toBe('one_active');
    const internal = h.seed.workspaceIds.technology!;
    const notClient = await owner
      .post('/api/clients/contracts', {
        workspaceId: internal,
        name: 'X',
        startDate: day(0),
        retainerMinor: 1,
        currency: 'XAF',
        cycle: 'monthly',
        hoursIncluded: 1,
        status: 'draft',
      })
      .expect(422);
    expect(notClient.body.error.fields.workspaceId).toBe('not_client');
    const noNote = await owner
      .post('/api/clients/spend', {
        workspaceId: ws,
        date: day(0),
        platform: 'facebook',
        amountMinor: -500,
        currency: 'XAF',
      })
      .expect(422);
    expect(noNote.body.error.fields.note).toBe('required');
    const s = await owner
      .post('/api/clients/spend', {
        workspaceId: ws,
        date: day(0),
        platform: 'facebook',
        amountMinor: -500,
        currency: 'XAF',
        note: 'Refund from Meta',
      })
      .expect(201);
    // the database refuses changes to recorded spend
    await expect(
      withTenant(h.ctx.db, h.seed.tenantId, (tx) =>
        tx.adSpendEntry.update({ where: { id: s.body.id }, data: { amountMinor: 1n } }),
      ),
    ).rejects.toThrow();
    await owner
      .post('/api/clients/time', {
        workspaceId: internal,
        date: day(0),
        minutes: 90,
        activity: 'Division calendar',
        billable: true,
      })
      .expect(201);
    const ts = await owner.get('/api/clients/time-spend').expect(200);
    const tec = ts.body.byWorkspace.find((w: { id: string }) => w.id === internal);
    // internal work is never billable
    expect(tec.billableMinutes).toBe(0);
  });
});
