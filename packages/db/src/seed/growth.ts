/**
 * 3.5 seed data: billing, SMS, Audience & Geo, AI Hub and SEO.
 *
 * - Credit packs (platform reference data). XAF prices are still open, so every pack is marked sample: the price is
 *   indicative and can only be paid in PAYMENTS_MODE=sandbox. The screens say "Sample price, not on sale".
 * - For the DigiSol tenant: an internal subscription, a billing profile, opening credit balances and a short payment
 *   and invoice history. Every payment and invoice is marked sandbox (no money ever moved).
 * - For the fictional sample client "Mboa Foods SARL · sample data": two branches, 40 contacts with consent records,
 *   a contact list, one finished SMS broadcast, an SEO site on the fixture origin with keywords and 30 days of
 *   rankings, and starter prompts. Not real people, not real results.
 */
import { Prisma } from '../generated/client.js';
import type { Db } from '../client.js';

const DAY = 86_400_000;

/** prices are minor units: XAF has no decimals, USD is in cents. */
export const CREDIT_PACKS = [
  { code: 'ai-500', kind: 'ai', credits: 500, prices: { XAF: 5_000, USD: 900 }, sort: 10 },
  { code: 'ai-2000', kind: 'ai', credits: 2_000, prices: { XAF: 17_500, USD: 3_000 }, sort: 11 },
  { code: 'sms-1000', kind: 'sms', credits: 1_000, prices: { XAF: 25_000, USD: 4_500 }, sort: 20 },
  { code: 'sms-5000', kind: 'sms', credits: 5_000, prices: { XAF: 110_000, USD: 19_000 }, sort: 21 },
  { code: 'seo-200', kind: 'seo', credits: 200, prices: { XAF: 10_000, USD: 1_800 }, sort: 30 },
  { code: 'video-50', kind: 'video', credits: 50, prices: { XAF: 15_000, USD: 2_700 }, sort: 40 },
] as const;

export async function seedCreditPacks(db: Db): Promise<void> {
  for (const p of CREDIT_PACKS) {
    // A pack the Super Admin has priced for real (sample = false) is never overwritten by a re-seed.
    const existing = await db.creditPack.findUnique({ where: { code: p.code }, select: { sample: true } });
    if (existing && !existing.sample) continue;
    await db.creditPack.upsert({
      where: { code: p.code },
      update: { kind: p.kind, credits: p.credits, prices: p.prices, sort: p.sort, sample: true },
      create: {
        code: p.code,
        kind: p.kind,
        credits: p.credits,
        prices: p.prices,
        sort: p.sort,
        sample: true,
      },
    });
  }
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

interface GrowthInput {
  tenantId: string;
  sampleWorkspaceId: string;
  users: Record<string, string>;
  now?: Date;
}

const FIRST = [
  'Ngozi',
  'Ebai',
  'Mbah',
  'Fon',
  'Tabi',
  'Ayuk',
  'Nkeng',
  'Enow',
  'Bih',
  'Akwa',
  'Manyi',
  'Etta',
  'Neba',
  'Asong',
];
const LAST = ['Tanyi', 'Ojong', 'Ndip', 'Eyong', 'Achu', 'Nfor', 'Besong', 'Takang', 'Mbu', 'Agbor'];
const REGIONS = ['Sud-Ouest', 'Sud-Ouest', 'Sud-Ouest', 'Littoral', 'Littoral', 'Centre', 'Nord-Ouest'];

export async function seedGrowth(db: Db, p: GrowthInput): Promise<void> {
  const now = p.now ?? new Date();
  const { tenantId } = p;
  const owner = p.users.owner ?? null;
  const manager = p.users.manager ?? owner;
  await seedCreditPacks(db);

  // ── DigiSol tenant billing ──
  const enterprise = await db.plan.findUnique({ where: { code: 'enterprise' } });
  if (enterprise && !(await db.subscription.findFirst({ where: { tenantId } }))) {
    await db.subscription.create({
      data: {
        tenantId,
        planId: enterprise.id,
        status: 'active',
        interval: 'year',
        currency: 'XAF',
        currentPeriodStart: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)),
        currentPeriodEnd: new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1)),
        createdBy: owner,
      },
    });
  }
  await db.billingProfile.upsert({
    where: { tenantId },
    update: {},
    create: {
      tenantId,
      legalName: 'DigiSol Group',
      address: 'Bokwaongo, Buea, Cameroon',
      email: 'billing@demo.example.com',
      locale: 'en',
      updatedBy: owner,
    },
  });
  if (!(await db.payment.findFirst({ where: { tenantId, sandbox: true } }))) {
    const history: {
      pack: (typeof CREDIT_PACKS)[number];
      provider: 'campay' | 'fapshi' | 'stripe';
      method: 'mtn_momo' | 'orange_money' | 'card';
      status: 'succeeded' | 'failed' | 'expired';
      daysAgo: number;
      phone?: string;
      reason?: string;
    }[] = [
      {
        pack: CREDIT_PACKS[1],
        provider: 'campay',
        method: 'mtn_momo',
        status: 'succeeded',
        daysAgo: 40,
        phone: '+237670000001',
      },
      {
        pack: CREDIT_PACKS[2],
        provider: 'campay',
        method: 'orange_money',
        status: 'failed',
        daysAgo: 25,
        phone: '+237690000002',
        reason: 'The payer declined the request on their phone.',
      },
      {
        pack: CREDIT_PACKS[2],
        provider: 'fapshi',
        method: 'orange_money',
        status: 'succeeded',
        daysAgo: 25,
        phone: '+237690000002',
      },
      { pack: CREDIT_PACKS[4], provider: 'stripe', method: 'card', status: 'succeeded', daysAgo: 12 },
      {
        pack: CREDIT_PACKS[0],
        provider: 'campay',
        method: 'mtn_momo',
        status: 'expired',
        daysAgo: 3,
        phone: '+237670000001',
        reason: 'No answer on the phone within 10 minutes.',
      },
    ];
    const balances: Record<string, number> = {};
    const grant = async (
      kind: string,
      delta: number,
      reason: string,
      at: Date,
      refType?: string,
      refId?: string,
    ) => {
      balances[kind] = (balances[kind] ?? 0) + delta;
      await db.creditLedger.create({
        data: {
          tenantId,
          kind: kind as 'ai',
          delta,
          balanceAfter: balances[kind]!,
          reason,
          refType: refType ?? null,
          refId: refId ?? null,
          createdAt: at,
          createdBy: owner,
        },
      });
    };
    const opening = new Date(now.getTime() - 60 * DAY);
    for (const [kind, n] of [
      ['ai', 1000],
      ['sms', 500],
      ['seo', 100],
      ['video', 20],
    ] as const)
      await grant(kind, n, 'sample_opening_balance', opening);
    for (const h of history) {
      const at = new Date(now.getTime() - h.daysAgo * DAY);
      const currency = h.provider === 'stripe' ? 'USD' : 'XAF';
      const amount = h.pack.prices[currency];
      let invoiceId: string | null = null;
      if (h.status === 'succeeded') {
        const [{ n }] = await db.$queryRaw<{ n: bigint }[]>`SELECT nextval('invoice_number_seq') AS n`;
        const seq = Number(n);
        const subtotal = BigInt(amount);
        const inv = await db.invoice.create({
          data: {
            tenantId,
            number: `DS-${at.getUTCFullYear()}-${String(seq).padStart(6, '0')}`,
            sequence: seq,
            status: 'paid',
            currency,
            subtotalMinor: subtotal,
            taxMinor: 0n,
            totalMinor: subtotal,
            lines: [
              {
                code: h.pack.code,
                description: `${h.pack.credits} ${h.pack.kind} credits`,
                qty: 1,
                unitMinor: amount,
              },
            ],
            dueAt: at,
            paidAt: at,
            kind: 'credits',
            taxRate: new Prisma.Decimal(0),
            buyer: { name: 'DigiSol Group', address: 'Bokwaongo, Buea, Cameroon' },
            seller: { name: 'DigiSol Group', address: 'Bokwaongo, Buea, Cameroon' },
            sandbox: true,
            locale: 'en',
            createdAt: at,
            createdBy: owner,
          },
        });
        invoiceId = inv.id;
      }
      const pay = await db.payment.create({
        data: {
          tenantId,
          invoiceId,
          provider: h.provider,
          method: h.method,
          status: h.status,
          amountMinor: BigInt(amount),
          currency,
          idempotencyKey: `sample-${h.pack.code}-${h.daysAgo}-${h.provider}`,
          externalRef: `sample-${h.provider}-${h.daysAgo}-${h.pack.code}`,
          payerPhone: h.phone ?? null,
          failureReason: h.reason ?? null,
          settledAt: h.status === 'succeeded' ? at : null,
          providerData: { pack: h.pack.code },
          sandbox: true,
          createdAt: at,
          createdBy: owner,
        },
      });
      await db.paymentEvent.create({
        data: { tenantId, paymentId: pay.id, type: 'created', toStatus: 'initiated', createdAt: at },
      });
      await db.paymentEvent.create({
        data: {
          tenantId,
          paymentId: pay.id,
          type: 'status',
          fromStatus: 'initiated',
          toStatus: h.status,
          createdAt: at,
        },
      });
      if (h.status === 'succeeded')
        await grant(h.pack.kind, h.pack.credits, 'purchase', at, 'payment', pay.id);
    }
    // A little spending so usage charts have a shape.
    await grant('ai', -340, 'usage', new Date(now.getTime() - 5 * DAY));
    await grant('sms', -210, 'usage', new Date(now.getTime() - 9 * DAY), 'sms_broadcast');
    await grant('seo', -12, 'usage', new Date(now.getTime() - 2 * DAY));
  }
  if (!(await db.savedPaymentMethod.findFirst({ where: { tenantId } }))) {
    await db.savedPaymentMethod.create({
      data: {
        tenantId,
        method: 'mtn_momo',
        label: 'Finance MoMo (sample)',
        phoneE164: '+237670000001',
        isDefault: true,
        createdBy: owner,
      },
    });
  }

  // ── Sample client workspace ──
  const workspaceId = p.sampleWorkspaceId;
  if (await db.location.findFirst({ where: { workspaceId } })) return;
  const r = rng(35_2026);
  await db.location.createMany({
    data: [
      {
        tenantId,
        workspaceId,
        name: 'Mboa Foods · Buea (sample)',
        kind: 'branch',
        address: 'Molyko, Buea',
        city: 'Buea',
        region: 'Sud-Ouest',
        lat: 4.1527,
        lng: 9.2415,
        hours: { mon_sat: '08:00-21:00', sun: '10:00-18:00' },
        createdBy: manager,
      },
      {
        tenantId,
        workspaceId,
        name: 'Mboa Foods · Limbe (sample)',
        kind: 'branch',
        address: 'Down Beach, Limbe',
        city: 'Limbe',
        region: 'Sud-Ouest',
        lat: 4.0089,
        lng: 9.2,
        hours: { mon_sat: '09:00-22:00', sun: '12:00-20:00' },
        createdBy: manager,
      },
    ],
  });
  const list = await db.contactList.create({
    data: { tenantId, workspaceId, name: 'Clients fidèles (sample)', createdBy: manager },
  });
  const contactIds: string[] = [];
  for (let i = 0; i < 40; i++) {
    const region = REGIONS[Math.floor(r() * REGIONS.length)]!;
    const c = await db.contact.create({
      data: {
        tenantId,
        workspaceId,
        name: `${FIRST[i % FIRST.length]} ${LAST[(i * 3) % LAST.length]}`,
        // +23767000xxxx: a block that is not assigned to real subscribers in this data set.
        phoneE164: `+2376700${String(100_000 + i).slice(1)}`,
        locale: r() < 0.7 ? 'fr' : 'en',
        region,
        createdBy: manager,
      },
    });
    contactIds.push(c.id);
    const captured = new Date(now.getTime() - (30 + Math.floor(r() * 200)) * DAY);
    // 34 opted in to SMS; 3 later sent STOP; 6 never opted in (they are skipped by broadcasts).
    if (i < 34)
      await db.consent.create({
        data: {
          tenantId,
          contactId: c.id,
          channel: 'sms',
          status: i < 3 ? 'revoked' : 'granted',
          source: 'in_store_form',
          evidence: { form: 'loyalty-card-2026', sample: true },
          capturedAt: captured,
          revokedAt: i < 3 ? new Date(captured.getTime() + 20 * DAY) : null,
          createdBy: manager,
        },
      });
  }
  await db.contactListMember.createMany({
    data: contactIds.map((contactId) => ({ tenantId, listId: list.id, contactId })),
  });
  const sentAt = new Date(now.getTime() - 9 * DAY);
  const body = 'Mboa Foods: Ndolé Friday is back at Buea and Limbe, 12:00-15:00. Reply STOP to opt out.';
  const bc = await db.smsBroadcast.create({
    data: {
      tenantId,
      workspaceId,
      listId: list.id,
      body,
      locale: 'en',
      status: 'done',
      counts: { total: 40, eligible: 31, skipped: 9, sent: 31, delivered: 29, failed: 2 },
      credits: 31,
      createdAt: sentAt,
      createdBy: manager,
    },
  });
  for (let i = 0; i < 40; i++) {
    const eligible = i >= 3 && i < 34;
    const failed = i === 10 || i === 21;
    await db.smsMessage.create({
      data: {
        tenantId,
        workspaceId,
        broadcastId: bc.id,
        contactId: contactIds[i]!,
        toE164: `+2376700${String(100_000 + i).slice(1)}`,
        body,
        status: !eligible ? 'skipped' : failed ? 'undelivered' : 'delivered',
        error: !eligible ? (i < 3 ? 'opted_out' : 'no_consent') : failed ? 'Handset unreachable' : null,
        provider: eligible ? (i % 5 === 0 ? 'twilio' : 'africastalking') : null,
        providerRef: eligible ? `sample-sms-${i}` : null,
        segments: 1,
        credits: eligible ? 1 : 0,
        sentAt: eligible ? sentAt : null,
        deliveredAt: eligible && !failed ? new Date(sentAt.getTime() + 40_000) : null,
        createdAt: sentAt,
        createdBy: manager,
      },
    });
  }

  await db.prompt.createMany({
    data: [
      {
        tenantId,
        workspaceId: null,
        title: 'Weekly special (EN)',
        capability: 'copywriter',
        language: 'en',
        platform: 'facebook',
        tags: ['offer'],
        body: "Announce this week's special: {dish}, {price}, available {days} at {branches}. One clear call to action: order on WhatsApp.",
        createdBy: manager,
      },
      {
        tenantId,
        workspaceId: null,
        title: 'Plat de la semaine (FR)',
        capability: 'copywriter',
        language: 'fr',
        platform: 'instagram',
        tags: ['offre'],
        body: "Annonce le plat de la semaine : {plat}, {prix}, disponible {jours} à {agences}. Un seul appel à l'action : commander sur WhatsApp.",
        createdBy: manager,
      },
      {
        tenantId,
        workspaceId,
        title: 'Local hashtags for Buea',
        capability: 'hashtags',
        language: 'en',
        platform: 'instagram',
        tags: ['local'],
        body: 'Suggest hashtags for a food post in Buea and Limbe. Mix local and broad tags; no more than 8.',
        createdBy: manager,
      },
      {
        tenantId,
        workspaceId,
        title: 'Translate menu notes',
        capability: 'translate',
        language: 'fr',
        platform: null,
        tags: ['menu'],
        body: 'Translate these menu notes. Keep dish names in their original language.',
        createdBy: manager,
      },
    ],
  });

  const site = await db.seoSite.create({
    data: {
      tenantId,
      workspaceId,
      url: 'https://mboa-foods.demo.example',
      brand: 'Mboa Foods',
      competitors: ['saveurs-de-buea.demo.example', 'limbe-grill.demo.example'],
      language: 'fr',
      sample: true,
      createdBy: manager,
    },
  });
  const kws: [string, string, number, string][] = [
    ['restaurant buea', 'fr', 880, 'low'],
    ['ndolé buea', 'fr', 210, 'low'],
    ['livraison repas buea', 'fr', 320, 'medium'],
    ['restaurant limbe', 'fr', 590, 'low'],
    ['best restaurant in buea', 'en', 390, 'medium'],
    ['jollof rice limbe', 'en', 140, 'low'],
    ['traiteur mariage buea', 'fr', 170, 'medium'],
    ['poisson braisé limbe', 'fr', 260, 'low'],
  ];
  for (const [i, [keyword, language, volume, competition]] of kws.entries()) {
    const kw = await db.seoKeyword.create({
      data: {
        tenantId,
        siteId: site.id,
        keyword,
        language,
        volume,
        competition,
        cpcUsd: new Prisma.Decimal((0.05 + r() * 0.3).toFixed(2)),
        trend: Array.from({ length: 12 }, () => Math.round(volume * (0.7 + r() * 0.6))),
        tracked: i < 6,
        source: 'sandbox',
      },
    });
    if (i >= 6) continue;
    let pos = 8 + Math.floor(r() * 25);
    const rows = [];
    for (let d = 29; d >= 0; d--) {
      pos = Math.max(1, Math.min(100, pos + Math.round((r() - 0.6) * 3)));
      rows.push({
        tenantId,
        keywordId: kw.id,
        checkedAt: new Date(now.getTime() - d * DAY),
        position: pos,
        url: `https://mboa-foods.demo.example/${i % 2 ? 'menu/' : ''}`,
        source: 'sandbox',
      });
    }
    await db.seoRanking.createMany({ data: rows });
  }
  await db.aiVisibilityCheck.create({
    data: {
      tenantId,
      siteId: site.id,
      question: 'Quel est le meilleur restaurant pour un ndolé à Buea ?',
      language: 'fr',
      answer:
        '(sandbox) Plusieurs adresses reviennent souvent : Saveurs de Buea, Mboa Foods à Molyko et Limbe Grill.',
      brandPosition: 2,
      competitors: [
        { name: 'Saveurs de Buea', position: 1 },
        { name: 'Limbe Grill', position: 3 },
      ],
      provider: 'sandbox',
      checkedAt: new Date(now.getTime() - 4 * DAY),
      createdBy: manager,
    },
  });
}
