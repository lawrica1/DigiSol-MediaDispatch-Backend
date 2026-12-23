/**
 * 3.4 seed data.
 *
 * - Cameroon public holidays (shared reference rows, tenant_id NULL) for this year and the next two. Islamic holidays
 *   are estimates until an admin confirms the decreed date.
 * - A fictional sample client workspace, "Mboa Foods SARL · sample data", so Analytics, Inbox, Calendar, Campaigns and
 *   Clients show realistic numbers in development and in tests. Its channels have no tokens (nothing is ever posted
 *   or synced from them) and every figure is generated from a fixed seed. Not real people, not real results.
 */
import { cameroonHolidays } from '@md/engage';
import type { Db } from '../client.js';

const DAY = 86_400_000;
export const SAMPLE_SLUG = 'client-mboa-foods-sample';

/** Small deterministic generator so the sample is identical on every run. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const d0 = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const iso = (d: Date) => d.toISOString().slice(0, 10);

export async function seedHolidays(db: Db, now = new Date()): Promise<number> {
  let n = 0;
  for (let y = now.getUTCFullYear(); y <= now.getUTCFullYear() + 2; y++) {
    for (const h of cameroonHolidays(y)) {
      const date = new Date(`${h.date}T00:00:00Z`);
      const exists = await db.calendarEvent.findFirst({
        where: {
          tenantId: null,
          country: 'CM',
          nameEn: h.nameEn,
          date: { gte: new Date(`${y}-01-01T00:00:00Z`), lte: new Date(`${y}-12-31T00:00:00Z`) },
        },
      });
      if (exists) continue;
      await db.calendarEvent.create({
        data: {
          tenantId: null,
          workspaceId: null,
          country: 'CM',
          date,
          nameEn: h.nameEn,
          nameFr: h.nameFr,
          kind: h.kind,
          estimated: h.estimated,
        },
      });
      n++;
    }
  }
  return n;
}

interface SampleInput {
  tenantId: string;
  users: Record<string, string>;
  now?: Date;
}

const POSTS: [string, string][] = [
  ['Ndolé Friday', 'Ndolé Friday is back at Mboa Foods, Buea. Order before noon for delivery.'],
  ['Mother’s Day platters', 'Book a family platter for Mother’s Day. Delivery in Buea and Limbe.'],
  ['Behind the kitchen', 'Meet the team that prepares your eru every morning.'],
  ['Koki corn season', 'Koki corn is in season. Limited portions each day.'],
  ['Office lunch boxes', 'Lunch boxes for offices in Molyko: order by 10 am, delivered by 1 pm.'],
  ['Pepper soup Sunday', 'Pepper soup Sunday: warm bowls for rainy afternoons.'],
  ['Mobile money accepted', 'Pay with MTN MoMo or Orange Money at the counter or on delivery.'],
  ['New opening hours', 'From Monday we open at 7:30 for breakfast.'],
];

export async function seedEngageSample(db: Db, p: SampleInput): Promise<string> {
  const now = p.now ?? new Date();
  const today = d0(now);
  const ws = await db.workspace.upsert({
    where: { tenantId_slug: { tenantId: p.tenantId, slug: SAMPLE_SLUG } },
    update: {},
    create: {
      tenantId: p.tenantId,
      slug: SAMPLE_SLUG,
      name: 'Mboa Foods SARL · sample data',
      type: 'client',
      clientName: 'Mboa Foods SARL (fictional sample client)',
      locale: 'fr',
    },
  });
  // The demo team also works on the sample client (roles as in their own workspace).
  const roles: [
    string,
    'workspace_admin' | 'marketing_manager' | 'content_creator' | 'community_manager' | 'analyst',
  ][] = [
    ['admin', 'workspace_admin'],
    ['manager', 'marketing_manager'],
    ['creator', 'content_creator'],
    ['community', 'community_manager'],
    ['analyst', 'analyst'],
  ];
  for (const [key, role] of roles) {
    const userId = p.users[key];
    if (
      userId &&
      !(await db.membership.findFirst({ where: { tenantId: p.tenantId, userId, workspaceId: ws.id, role } }))
    )
      await db.membership.create({ data: { tenantId: p.tenantId, userId, workspaceId: ws.id, role } });
  }
  // Seed once: a second run leaves the sample as it is.
  if (await db.channel.findFirst({ where: { workspaceId: ws.id } })) return ws.id;
  const r = rng(20261212);
  const tenantId = p.tenantId;
  const workspaceId = ws.id;
  const manager = p.users.manager ?? p.users.owner ?? null;
  const community = p.users.community ?? p.users.owner ?? null;
  // The waiting approval is asked for by the writer, so the manager can decide it (nobody approves their own request).
  const writer = p.users.creator ?? manager;

  const chDefs = [
    { platform: 'facebook' as const, name: 'Mboa Foods', handle: 'mboafoods.sample', base: 900 },
    { platform: 'instagram' as const, name: 'Mboa Foods', handle: '@mboafoods.sample', base: 650 },
    { platform: 'whatsapp' as const, name: 'Mboa Foods WhatsApp', handle: '+237 6XX XXX XXX', base: 0 },
    { platform: 'linkedin' as const, name: 'Mboa Foods SARL', handle: 'mboa-foods-sample', base: 120 },
  ];
  const channels: { id: string; platform: (typeof chDefs)[number]['platform'] }[] = [];
  for (const c of chDefs) {
    const ch = await db.channel.create({
      data: {
        tenantId,
        workspaceId,
        platform: c.platform,
        externalAccountId: `sample-${c.platform}`,
        name: c.name,
        handle: c.handle,
        health: 'connected',
        scopes: [],
        capabilities: { sample: true },
        inboxSync: { enabled: c.platform !== 'linkedin' },
      },
    });
    channels.push({ id: ch.id, platform: c.platform });
  }

  // Account metrics: 90 days, one value per channel per day (additive).
  const metricRows: {
    tenantId: string;
    workspaceId: string;
    channelId: string;
    postVersionId: string | null;
    time: Date;
    name: string;
    value: number;
  }[] = [];
  for (let i = 90; i >= 1; i--) {
    const day = new Date(today.getTime() - i * DAY);
    const weekend = [0, 6].includes(day.getUTCDay());
    chDefs.forEach((c, k) => {
      if (!c.base) return;
      const views = Math.round(c.base * (0.7 + r() * 0.6) * (weekend ? 1.25 : 1) * (1 + (90 - i) / 180));
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: channels[k]!.id,
        postVersionId: null,
        time: day,
        name: 'views',
        value: views,
      });
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: channels[k]!.id,
        postVersionId: null,
        time: day,
        name: 'engagements',
        value: Math.round(views * (0.03 + r() * 0.04)),
      });
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: channels[k]!.id,
        postVersionId: null,
        time: day,
        name: 'clicks',
        value: Math.round(views * (0.005 + r() * 0.01)),
      });
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: channels[k]!.id,
        postVersionId: null,
        time: day,
        name: 'followers',
        value: Math.round(r() * (c.base / 120)),
      });
    });
  }

  // Campaigns: one finished, one running, one planned.
  const camp = async (
    name: string,
    goal: 'awareness' | 'sales' | 'engagement',
    start: number,
    end: number,
    status: 'completed' | 'active' | 'planning',
    budget: number,
    kpis: Record<string, number>,
  ) =>
    db.campaign.create({
      data: {
        tenantId,
        workspaceId,
        name,
        goal,
        status,
        startDate: new Date(today.getTime() + start * DAY),
        endDate: new Date(today.getTime() + end * DAY),
        budgetMinor: BigInt(budget),
        currency: 'XAF',
        description: 'Fictional sample campaign.',
        channels: ['facebook', 'instagram', 'whatsapp'],
        kpis,
        ownerId: manager,
        createdBy: manager,
      },
    });
  const past = await camp('Back to school lunch boxes', 'sales', -75, -45, 'completed', 150_000, {
    views: 40_000,
    engagements: 1_500,
  });
  const live = await camp('Ndolé Fridays', 'engagement', -20, 25, 'active', 250_000, {
    views: 60_000,
    engagements: 2_400,
    posts: 16,
  });
  await camp('Festive season platters', 'awareness', 30, 60, 'planning', 400_000, { views: 120_000 });

  // Published posts: 28 over 60 days (enough for learned best times), each on Facebook and Instagram.
  const versions: { id: string; publishedAt: Date }[] = [];
  for (let i = 0; i < 28; i++) {
    const daysAgo = 60 - i * 2 - Math.floor(r() * 2);
    const hour = [11, 12, 13, 18, 19, 20][Math.floor(r() * 6)]!;
    const publishedAt = new Date(today.getTime() - daysAgo * DAY + (hour - 1) * 3_600_000); // Douala is UTC+1
    const [title, body] = POSTS[i % POSTS.length]!;
    const campaignId = daysAgo > 45 && daysAgo <= 75 ? past.id : daysAgo <= 20 ? live.id : null;
    const mp = await db.masterPost.create({
      data: {
        tenantId,
        workspaceId,
        campaignId,
        title,
        body,
        hashtags: ['#Buea', '#MboaFoods'],
        status: 'published',
        createdBy: manager,
      },
    });
    for (const k of [0, 1]) {
      const ch = channels[k]!;
      const v = await db.postVersion.create({
        data: {
          tenantId,
          masterPostId: mp.id,
          channelId: ch.id,
          platform: ch.platform,
          body,
          status: 'published',
          externalId: `sample-${ch.platform}-${i}`,
          externalUrl: null,
          publishedAt,
        },
      });
      versions.push({ id: v.id, publishedAt });
      const evening = hour >= 18;
      const views = Math.round((k === 0 ? 1400 : 1000) * (0.6 + r() * 0.8) * (evening ? 1.3 : 1));
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: ch.id,
        postVersionId: v.id,
        time: new Date(publishedAt.getTime() + 2 * DAY),
        name: 'views',
        value: views,
      });
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: ch.id,
        postVersionId: v.id,
        time: new Date(publishedAt.getTime() + 2 * DAY),
        name: 'engagements',
        value: Math.round(views * (evening ? 0.07 : 0.045) * (0.7 + r() * 0.6)),
      });
      metricRows.push({
        tenantId,
        workspaceId,
        channelId: ch.id,
        postVersionId: v.id,
        time: new Date(publishedAt.getTime() + 2 * DAY),
        name: 'clicks',
        value: Math.round(views * 0.012),
      });
    }
  }
  await db.metric.createMany({ data: metricRows });

  // Scheduled posts in the coming week (calendar) and a draft waiting for approval.
  for (let i = 1; i <= 3; i++) {
    const [title, body] = POSTS[(i + 3) % POSTS.length]!;
    const mp = await db.masterPost.create({
      data: {
        tenantId,
        workspaceId,
        campaignId: live.id,
        title: `${title} (scheduled)`,
        body,
        status: 'scheduled',
        createdBy: manager,
      },
    });
    await db.schedule.create({
      data: {
        tenantId,
        masterPostId: mp.id,
        runAt: new Date(today.getTime() + i * 2 * DAY + 11 * 3_600_000),
        timezone: 'Africa/Douala',
        createdBy: manager,
      },
    });
  }
  const wf = await db.approvalWorkflow.create({
    data: {
      tenantId,
      workspaceId,
      name: 'Client sign-off',
      steps: [
        { role: 'marketing_manager', label: 'Marketing review' },
        { guest: true, label: 'Client approval' },
      ],
      appliesTo: { scope: 'all', dueHours: 24 },
      createdBy: manager,
    },
  });
  const draft = await db.masterPost.create({
    data: {
      tenantId,
      workspaceId,
      campaignId: live.id,
      title: 'Ndolé Friday: family size',
      body: 'New family size ndolé for 6 people. Order by Thursday evening.',
      status: 'in_review',
      createdBy: writer,
    },
  });
  await db.approval.create({
    data: {
      tenantId,
      workspaceId,
      masterPostId: draft.id,
      workflowId: wf.id,
      postRevision: 1,
      dueAt: new Date(now.getTime() + 20 * 3_600_000),
      createdBy: writer,
      steps: {
        create: [
          { tenantId, position: 0, approverRole: 'marketing_manager' },
          { tenantId, position: 1 },
        ],
      },
    },
  });

  // Inbox: comments, Messenger, WhatsApp and a mention, with SLAs.
  const thread = async (
    k: number,
    kind: 'comment' | 'direct_message' | 'whatsapp' | 'mention',
    ext: string,
    subject: string,
    msgs: [string, string, number, boolean][],
    priority = 'normal',
    assignee: string | null = null,
  ) => {
    const last = msgs[msgs.length - 1]!;
    const lastAt = new Date(now.getTime() - last[2] * 60_000);
    const firstIn = msgs.find((m) => !m[3]);
    const t = await db.inboxThread.create({
      data: {
        tenantId,
        workspaceId,
        channelId: channels[k]!.id,
        kind,
        externalThreadId: ext,
        subject,
        priority,
        assigneeId: assignee,
        unread: msgs.filter((m) => !m[3]).length,
        lastMessageAt: lastAt,
        slaDueAt: last[3]
          ? null
          : new Date(
              now.getTime() -
                (firstIn ? firstIn[2] : 0) * 60_000 +
                ({ urgent: 1, high: 4, normal: 24, low: 72 } as Record<string, number>)[priority]! *
                  3_600_000,
            ),
        windowExpiresAt:
          kind === 'whatsapp' || kind === 'direct_message'
            ? new Date(lastAt.getTime() + 24 * 3_600_000)
            : null,
      },
    });
    let n = 0;
    for (const [author, text, minsAgo, outbound] of msgs)
      await db.inboxMessage.create({
        data: {
          tenantId,
          threadId: t.id,
          direction: outbound ? 'outbound' : 'inbound',
          externalId: `${ext}-${n++}`,
          body: text,
          authorName: author,
          sentById: outbound ? community : null,
          sentAt: new Date(now.getTime() - minsAgo * 60_000),
          status: outbound ? 'sent' : 'received',
        },
      });
  };
  await thread(0, 'comment', 'sample-fb-c1', 'Ndolé Friday', [
    ['Customer A', 'Do you deliver to Molyko?', 95, false],
  ]);
  await thread(0, 'comment', 'sample-fb-c2', 'Mother’s Day platters', [
    ['Customer B', 'How much is the family platter?', 300, false],
    ['Mboa Foods', 'It is 12,000 XAF for 6 people. Send us a message to book.', 280, true],
  ]);
  await thread(
    1,
    'comment',
    'sample-ig-c1',
    'Behind the kitchen',
    [['customer.c', 'The eru looks amazing!', 40, false]],
    'low',
  );
  await thread(
    0,
    'direct_message',
    'sample-fb-m1',
    'Order question',
    [['Customer D', 'I paid with MoMo but did not get a confirmation.', 70, false]],
    'high',
    community,
  );
  await thread(2, 'whatsapp', 'sample-wa-1', '+237 6•• ••• 101', [
    ['Customer E', 'Bonjour, vous livrez à Limbe ce samedi ?', 25, false],
  ]);
  await thread(2, 'whatsapp', 'sample-wa-2', '+237 6•• ••• 202', [
    ['Customer F', 'Una get koki today?', 26 * 60, false],
  ]);
  await thread(
    1,
    'mention',
    'sample-ig-mn1',
    'Story mention',
    [['customer.g', 'Lunch at @mboafoods.sample today', 180, false]],
    'low',
  );

  await db.savedReply.createMany({
    data: [
      {
        tenantId,
        workspaceId,
        title: 'Delivery areas',
        body: 'We deliver in Buea (Molyko, Bonduma, Great Soppo) and Limbe. Orders before noon arrive the same day.',
        locale: 'en',
        shortcut: '/delivery',
        kinds: ['comment', 'direct_message', 'whatsapp'],
        createdBy: community,
      },
      {
        tenantId,
        workspaceId,
        title: 'Zones de livraison',
        body: 'Nous livrons à Buea (Molyko, Bonduma, Great Soppo) et à Limbe. Les commandes avant midi arrivent le jour même.',
        locale: 'fr',
        shortcut: '/livraison',
        kinds: ['comment', 'direct_message', 'whatsapp'],
        createdBy: community,
      },
      {
        tenantId,
        workspaceId,
        title: 'Payment check',
        body: 'Thank you. Please send the MoMo transaction ID and we will confirm your order within 30 minutes.',
        locale: 'en',
        shortcut: '/momo',
        kinds: ['direct_message', 'whatsapp'],
        createdBy: community,
      },
    ],
  });

  // Client contract, time and ad spend (Clients & Portfolio).
  await db.clientContract.create({
    data: {
      tenantId,
      workspaceId,
      name: 'Social media retainer 2026',
      startDate: new Date(`${today.getUTCFullYear()}-01-01T00:00:00Z`),
      retainerMinor: 350_000n,
      currency: 'XAF',
      cycle: 'monthly',
      hoursIncluded: 24,
      status: 'active',
      notes: 'Fictional sample contract.',
      createdBy: manager,
    },
  });
  if (manager)
    for (let i = 1; i <= 8; i++)
      await db.timeEntry.create({
        data: {
          tenantId,
          workspaceId,
          userId: manager,
          date: new Date(today.getTime() - i * 3 * DAY),
          minutes: 60 + Math.round(r() * 120),
          activity: ['Content calendar', 'Design and copy', 'Community replies', 'Monthly report'][i % 4]!,
          campaignId: live.id,
          billable: true,
        },
      });
  for (let i = 1; i <= 10; i++)
    await db.adSpendEntry.create({
      data: {
        tenantId,
        workspaceId,
        date: new Date(today.getTime() - i * 2 * DAY),
        platform: i % 2 ? 'facebook' : 'instagram',
        amountMinor: BigInt(4_000 + Math.round(r() * 3_000)),
        currency: 'XAF',
        campaignId: i <= 9 ? live.id : past.id,
        source: 'manual',
        note: 'Sample spend',
        createdBy: manager,
      },
    });

  // A boost waiting for a second person (no money moves: ads stay in sandbox until switched on).
  if (manager) {
    const v = versions[versions.length - 1]!;
    const pv = await db.postVersion.findUnique({ where: { id: v.id } });
    await db.adBoost.create({
      data: {
        tenantId,
        workspaceId,
        campaignId: live.id,
        postVersionId: v.id,
        channelId: pv!.channelId,
        objective: 'engagement',
        budgetMinor: 35_000n,
        currency: 'XAF',
        startAt: new Date(today.getTime() + DAY),
        endAt: new Date(today.getTime() + 8 * DAY),
        audience: { countries: ['CM'], cities: ['Buea', 'Limbe'], ageMin: 18, ageMax: 45 },
        status: 'pending_approval',
        requestedBy: manager,
        requestedAt: now,
        external: { sandbox: true },
      },
    });
  }

  // Competitor with public counts entered by the team.
  await db.competitor.create({
    data: {
      tenantId,
      workspaceId,
      name: 'Sample competitor (fictional)',
      handles: { facebook: 'sample.competitor' },
      snapshots: [0, 30, 60].map((ago, i) => ({
        date: iso(new Date(today.getTime() - ago * DAY)),
        platform: 'facebook',
        followers: 5200 - i * 140,
      })),
      createdBy: manager,
    },
  });
  return ws.id;
}
