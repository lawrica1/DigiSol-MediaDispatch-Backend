import { describe, expect, it } from 'vitest';
import {
  BoostError,
  bestTimes,
  boostTransition,
  byPlatform,
  cameroonHolidays,
  canDecide,
  change,
  decide,
  easterSunday,
  expectedSpend,
  formatValue,
  guessPriority,
  hashToken,
  inboxSupport,
  isStale,
  isTimeZone,
  linkState,
  localParts,
  messagingWindow,
  newReviewToken,
  nextRun,
  reportHtml,
  reportXlsx,
  safeCell,
  series,
  sheetName,
  slaDue,
  slaState,
  tableCsv,
  tokenMatches,
  totals,
  upcomingRuns,
  validateBoost,
  validateRule,
  validateWorkflow,
  whatsappReplyCost,
  xReadCostCents,
  youtubeRepliesLeft,
  zonedTime,
  type ApprovalState,
  type ReportModel,
} from './index.js';

const H = 3_600_000;

describe('time zones', () => {
  it('reads and builds wall-clock times in Africa/Douala (UTC+1, no DST)', () => {
    const at = new Date('2027-05-20T08:30:00Z');
    expect(localParts(at)).toMatchObject({ year: 2027, month: 5, day: 20, hour: 9, minute: 30, weekday: 4 });
    expect(zonedTime(2027, 5, 20, 9, 30).toISOString()).toBe('2027-05-20T08:30:00.000Z');
  });
  it('handles a DST zone and rejects unknown zones', () => {
    expect(zonedTime(2027, 7, 1, 12, 0, 'Europe/Paris').toISOString()).toBe('2027-07-01T10:00:00.000Z');
    expect(zonedTime(2027, 1, 1, 12, 0, 'Europe/Paris').toISOString()).toBe('2027-01-01T11:00:00.000Z');
    expect(isTimeZone('Africa/Douala')).toBe(true);
    expect(isTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('Cameroon holidays', () => {
  it('computes Easter for known years', () => {
    expect(easterSunday(2027).toISOString().slice(0, 10)).toBe('2027-03-28');
    expect(easterSunday(2026).toISOString().slice(0, 10)).toBe('2026-04-05');
    expect(easterSunday(2028).toISOString().slice(0, 10)).toBe('2028-04-16');
  });
  it('lists 2027 with Good Friday, Ascension, National Day and estimated Islamic dates', () => {
    const h = cameroonHolidays(2027);
    const by = Object.fromEntries(h.map((x) => [x.nameEn, x]));
    expect(by['Good Friday']!.date).toBe('2027-03-26');
    expect(by['Ascension Day']!.date).toBe('2027-05-06');
    expect(by['National Day']!.date).toBe('2027-05-20');
    expect(by['Youth Day']!.date).toBe('2027-02-11');
    expect(by['End of Ramadan (Djouldé Soumaé)']).toMatchObject({ date: '2027-03-09', estimated: true });
    expect(by["International Women's Day"]!.kind).toBe('observance');
    expect(h.map((x) => x.date)).toEqual([...h.map((x) => x.date)].sort());
    expect(h.every((x) => x.nameFr.length > 2)).toBe(true);
  });
  it('omits Islamic dates for years without an estimate', () => {
    expect(cameroonHolidays(2040).some((x) => x.estimated)).toBe(false);
  });
});

describe('recurring posts', () => {
  const base = { interval: 1, time: '19:00', start: '2027-01-04' } as const;
  it('validates rules', () => {
    expect(validateRule({ ...base, freq: 'weekly', weekdays: [] })).toContain('weekdays');
    expect(validateRule({ ...base, freq: 'monthly' })).toContain('monthDay');
    expect(
      validateRule({ ...base, freq: 'daily', time: '25:00', interval: 0, until: '2026-01-01', count: 0 }),
    ).toEqual(expect.arrayContaining(['time', 'interval', 'until', 'count']));
    expect(nextRun({ ...base, freq: 'daily', time: 'x' }, new Date())).toBeNull();
  });
  it('runs every Tuesday and Thursday at 19:00 Douala time', () => {
    const r = { ...base, freq: 'weekly' as const, weekdays: [2, 4] };
    const runs = upcomingRuns(r, new Date('2027-01-04T00:00:00Z'), 3).map((d) => d.toISOString());
    expect(runs).toEqual([
      '2027-01-05T18:00:00.000Z',
      '2027-01-07T18:00:00.000Z',
      '2027-01-12T18:00:00.000Z',
    ]);
  });
  it('supports every other week, daily intervals, monthly clamping, until and count', () => {
    const fortnight = upcomingRuns(
      { ...base, freq: 'weekly', interval: 2, weekdays: [1] },
      new Date('2027-01-03T00:00:00Z'),
      2,
    );
    expect(fortnight.map((d) => d.toISOString().slice(0, 10))).toEqual(['2027-01-04', '2027-01-18']);
    const daily = upcomingRuns({ ...base, freq: 'daily', interval: 3 }, new Date('2027-01-04T00:00:00Z'), 2);
    expect(daily.map((d) => d.toISOString().slice(0, 10))).toEqual(['2027-01-04', '2027-01-07']);
    const monthly = upcomingRuns(
      { ...base, freq: 'monthly', monthDay: 31, start: '2027-01-01' },
      new Date('2027-01-01T00:00:00Z'),
      3,
    );
    expect(monthly.map((d) => d.toISOString().slice(0, 10))).toEqual([
      '2027-01-31',
      '2027-02-28',
      '2027-03-31',
    ]);
    expect(
      nextRun({ ...base, freq: 'daily', until: '2027-01-05' }, new Date('2027-01-05T19:00:00Z')),
    ).toBeNull();
    expect(nextRun({ ...base, freq: 'daily', count: 2 }, new Date('2027-01-04T00:00:00Z'), 2)).toBeNull();
  });
});

describe('best times', () => {
  it('returns the stated starting point until 20 posts exist', () => {
    const s = bestTimes([]);
    expect(s).toHaveLength(5);
    expect(s.every((x) => x.source === 'starting_point' && x.rate === null)).toBe(true);
  });
  it('learns from results, ignoring thin slots and bad rows', () => {
    const rows = [
      ...Array.from({ length: 10 }, () => ({ weekday: 2, hour: 19, engagements: 30, views: 300 })),
      ...Array.from({ length: 10 }, () => ({ weekday: 4, hour: 12, engagements: 10, views: 300 })),
      { weekday: 6, hour: 9, engagements: 300, views: 300 },
      { weekday: 9, hour: 9, engagements: 1, views: 1 },
    ];
    const s = bestTimes(rows, 3);
    expect(s.map((x) => [x.weekday, x.hour])).toEqual([
      [2, 19],
      [4, 12],
    ]);
    expect(s[0]).toMatchObject({ source: 'learned', posts: 10 });
    expect(s[0]!.rate).toBeCloseTo(0.1);
  });
});

describe('inbox rules', () => {
  const now = new Date('2027-01-10T12:00:00Z');
  it('WhatsApp: free-form inside 24 h, templates after; no inbound means templates only', () => {
    expect(messagingWindow('whatsapp', 'whatsapp', new Date(now.getTime() - 23 * H), now)).toMatchObject({
      open: true,
      remainingMs: H,
    });
    expect(messagingWindow('whatsapp', 'whatsapp', new Date(now.getTime() - 25 * H), now)).toMatchObject({
      open: false,
      whenClosed: 'template',
    });
    expect(messagingWindow('whatsapp', 'whatsapp', null, now)).toMatchObject({
      open: false,
      whenClosed: 'template',
    });
  });
  it('Instagram DMs: human-agent replies up to 7 days, then not allowed; comments have no window', () => {
    expect(
      messagingWindow('instagram', 'direct_message', new Date(now.getTime() - 48 * H), now).whenClosed,
    ).toBe('human_agent');
    expect(
      messagingWindow('instagram', 'direct_message', new Date(now.getTime() - 8 * 24 * H), now).whenClosed,
    ).toBe('not_allowed');
    expect(messagingWindow('instagram', 'direct_message', new Date(now.getTime() - H), now).open).toBe(true);
    expect(messagingWindow('instagram', 'direct_message', null, now).whenClosed).toBe('not_allowed');
    expect(messagingWindow('facebook', 'comment', null, now)).toMatchObject({
      open: true,
      whenClosed: 'none',
    });
  });
  it('counts WhatsApp free replies, SLAs, priorities and paid platform budgets', () => {
    expect(whatsappReplyCost(999, 25)).toEqual({ free: true, costMinor: 0 });
    expect(whatsappReplyCost(1000, 25)).toEqual({ free: false, costMinor: 25 });
    expect(slaDue(now, 'urgent').getTime() - now.getTime()).toBe(H);
    expect(slaState(null)).toBe('none');
    expect(slaState(new Date(now.getTime() - 1), now)).toBe('breached');
    expect(slaState(new Date(now.getTime() + 30 * 60_000), now)).toBe('due_soon');
    expect(slaState(new Date(now.getTime() + 5 * H), now)).toBe('ok');
    expect(guessPriority('This is a scam!')).toBe('urgent');
    expect(guessPriority('Ma connexion no di work since morning')).toBe('high');
    expect(guessPriority('Hello, what are your prices?')).toBe('normal');
    expect(youtubeRepliesLeft(9_960)).toBe(0);
    expect(youtubeRepliesLeft(0)).toBe(200);
    expect(xReadCostCents(100)).toBe(50);
    expect(inboxSupport('tiktok')).toMatchObject({ sync: false, note: 'tiktok_no_api' });
    expect(inboxSupport('x').note).toBe('x_paid_reads');
    expect(inboxSupport('facebook').sync).toBe(true);
    expect(inboxSupport('gbp').reply).toBe(true);
  });
});

describe('Boost & Paid Ads', () => {
  const now = new Date('2027-01-10T08:00:00Z');
  const good = {
    objective: 'traffic',
    budgetMinor: 70_000,
    currency: 'XAF',
    startAt: new Date('2027-01-11T00:00:00Z'),
    endAt: new Date('2027-01-18T00:00:00Z'),
    audience: { countries: ['CM'], ageMin: 18, ageMax: 45 },
  };
  it('validates budget, dates, audience and currency', () => {
    expect(validateBoost(good, now)).toEqual([]);
    expect(validateBoost({ ...good, budgetMinor: 3000 }, now)).toContain('daily_too_low');
    expect(validateBoost({ ...good, objective: 'x', currency: 'GBP', budgetMinor: 0 }, now)).toEqual(
      expect.arrayContaining(['objective', 'currency', 'budget']),
    );
    expect(validateBoost({ ...good, endAt: good.startAt }, now)).toContain('dates');
    expect(validateBoost({ ...good, endAt: new Date('2027-06-01T00:00:00Z') }, now)).toContain('too_long');
    expect(validateBoost({ ...good, startAt: new Date('2027-01-01T00:00:00Z') }, now)).toContain(
      'start_past',
    );
    expect(validateBoost({ ...good, audience: { countries: [], ageMin: 16, ageMax: 70 } }, now)).toEqual(
      expect.arrayContaining(['countries', 'age']),
    );
  });
  it('needs two different people to approve spend', () => {
    const requester = { id: 'u1', canApprove: true };
    const approver = { id: 'u2', canApprove: true };
    expect(boostTransition('draft', 'submit', requester, 'u1')).toBe('pending_approval');
    expect(() => boostTransition('pending_approval', 'approve', requester, 'u1')).toThrow(BoostError);
    try {
      boostTransition('pending_approval', 'approve', requester, 'u1');
    } catch (e) {
      expect((e as BoostError).code).toBe('two_person');
    }
    expect(() =>
      boostTransition('pending_approval', 'approve', { id: 'u3', canApprove: false }, 'u1'),
    ).toThrow(/may not approve/);
    expect(boostTransition('pending_approval', 'approve', approver, 'u1')).toBe('approved');
    expect(boostTransition('pending_approval', 'reject', approver, 'u1')).toBe('rejected');
    expect(boostTransition('rejected', 'edit', requester, 'u1')).toBe('draft');
  });
  it('only the scheduler launches, completes or fails; illegal moves are refused', () => {
    const sys = { id: 'system', canApprove: false, system: true };
    expect(() => boostTransition('approved', 'launch', { id: 'u2', canApprove: true }, 'u1')).toThrow(
      /scheduler/,
    );
    expect(boostTransition('approved', 'launch', sys, 'u1')).toBe('running');
    expect(boostTransition('running', 'pause', { id: 'u2', canApprove: true }, 'u1')).toBe('paused');
    expect(boostTransition('paused', 'resume', { id: 'u2', canApprove: true }, 'u1')).toBe('running');
    expect(boostTransition('running', 'complete', sys, 'u1')).toBe('completed');
    expect(boostTransition('running', 'fail', sys, 'u1')).toBe('failed');
    expect(boostTransition('approved', 'cancel', { id: 'u1', canApprove: false }, 'u1')).toBe('cancelled');
    expect(() => boostTransition('completed', 'pause', sys, 'u1')).toThrow(/cannot pause/);
  });
  it('paces expected spend evenly', () => {
    const b = { budgetMinor: 70_000, startAt: good.startAt, endAt: good.endAt };
    expect(expectedSpend(b, new Date('2027-01-10T00:00:00Z'))).toBe(0);
    expect(expectedSpend(b, new Date('2027-01-14T12:00:00Z'))).toBe(35_000);
    expect(expectedSpend(b, new Date('2027-02-01T00:00:00Z'))).toBe(70_000);
  });
});

describe('approval workflows and guest links', () => {
  const state: ApprovalState = {
    status: 'pending',
    currentStep: 0,
    steps: [
      { position: 0, approverRole: 'manager', decision: 'pending' },
      { position: 1, approverUserId: 'cvo', decision: 'pending' },
      { position: 2, guest: true, decision: 'pending' },
    ],
  };
  it('validates workflows', () => {
    expect(validateWorkflow([])).toContain('empty');
    expect(validateWorkflow([{ role: 'manager', userId: 'x' }])).toContain('step_0');
    expect(validateWorkflow(Array.from({ length: 7 }, () => ({ role: 'manager' })))).toContain('too_many');
    expect(validateWorkflow([{ role: 'manager' }, { guest: true }])).toEqual([]);
  });
  it('lets only the right person decide, step by step, to approval', () => {
    expect(canDecide(state, { id: 'a', role: 'creator' })).toBe(false);
    expect(canDecide(state, { id: 'a', role: 'manager' })).toBe(true);
    expect(canDecide(state, { id: 'a', role: 'admin' })).toBe(true);
    expect(canDecide(state, { id: 'g', role: 'guest', guest: true })).toBe(false);
    const s1 = decide(state, 'approved');
    expect(s1.currentStep).toBe(1);
    expect(canDecide(s1, { id: 'other', role: 'manager' })).toBe(false);
    expect(canDecide(s1, { id: 'cvo', role: 'manager' })).toBe(true);
    expect(canDecide(s1, { id: 'own', role: 'owner' })).toBe(true);
    const s2 = decide(s1, 'approved');
    expect(canDecide(s2, { id: 'cvo', role: 'owner' })).toBe(false);
    expect(canDecide(s2, { id: 'g', role: 'guest', guest: true })).toBe(true);
    const done = decide(s2, 'approved');
    expect(done.status).toBe('approved');
    expect(canDecide(done, { id: 'g', role: 'guest', guest: true })).toBe(false);
    expect(decide(state, 'rejected').status).toBe('rejected');
    expect(decide(state, 'changes_requested').status).toBe('changes_requested');
    expect(
      canDecide({ ...state, steps: [{ position: 0, decision: 'pending' }] }, { id: 'a', role: 'owner' }),
    ).toBe(false);
    expect(isStale(3, 4)).toBe(true);
    expect(isStale(4, 4)).toBe(false);
  });
  it('makes review tokens that are stored only as hashes and expire in 7 days', () => {
    const now = new Date('2027-01-10T00:00:00Z');
    const t = newReviewToken(now);
    expect(t.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t.hash).toBe(hashToken(t.token));
    expect(t.hash).not.toContain(t.token);
    expect(t.expiresAt.toISOString()).toBe('2027-01-17T00:00:00.000Z');
    expect(tokenMatches(t.token, t.hash)).toBe(true);
    expect(tokenMatches(newReviewToken().token, t.hash)).toBe(false);
    expect(tokenMatches('short', t.hash)).toBe(false);
    expect(tokenMatches(t.token, 'nothex')).toBe(false);
    expect(linkState({ linkExpiresAt: t.expiresAt, linkRevokedAt: null, decision: null }, now)).toBe(
      'active',
    );
    expect(linkState({ linkExpiresAt: t.expiresAt, linkRevokedAt: null, decision: null }, t.expiresAt)).toBe(
      'expired',
    );
    expect(linkState({ linkExpiresAt: t.expiresAt, linkRevokedAt: now, decision: null }, now)).toBe(
      'revoked',
    );
    expect(linkState({ linkExpiresAt: t.expiresAt, linkRevokedAt: null, decision: 'approved' }, now)).toBe(
      'used',
    );
    expect(linkState({ linkExpiresAt: null, linkRevokedAt: null, decision: null }, now)).toBe('expired');
  });
});

describe('analytics and report files', () => {
  const rows = [
    { day: '2027-01-01', platform: 'facebook', name: 'views', value: 1000 },
    { day: '2027-01-01', platform: 'facebook', name: 'engagements', value: 50 },
    { day: '2027-01-03', platform: 'linkedin', name: 'views', value: 400 },
    { day: '2027-01-03', platform: 'linkedin', name: 'engagements', value: 40 },
    { day: '2027-01-03', platform: 'linkedin', name: 'clicks', value: 12 },
    { day: '2027-01-02', platform: 'facebook', name: 'followers', value: 7 },
  ];
  it('totals, changes, series and platform split', () => {
    expect(totals(rows)).toMatchObject({ views: 1400, engagements: 90, clicks: 12, followersGained: 7 });
    expect(totals(rows).engagementRate).toBeCloseTo(90 / 1400);
    expect(totals([]).engagementRate).toBeNull();
    expect(change(150, 100)).toBe(0.5);
    expect(change(5, 0)).toBeNull();
    expect(series(rows, 'views', '2027-01-01', '2027-01-04')).toEqual([
      { day: '2027-01-01', value: 1000 },
      { day: '2027-01-02', value: 0 },
      { day: '2027-01-03', value: 400 },
      { day: '2027-01-04', value: 0 },
    ]);
    expect(byPlatform(rows).map((p) => p.platform)).toEqual(['facebook', 'linkedin']);
  });
  const model: ReportModel = {
    title: 'Monthly results',
    subtitle: 'All channels',
    workspace: 'Mboa Foods SARL',
    period: { from: '2027-01-01', to: '2027-01-31' },
    generatedAt: new Date('2027-02-01T06:00:00Z'),
    locale: 'fr',
    currency: 'XAF',
    kpis: [{ label: 'Vues', value: '1 400', change: '+12 %' }],
    tables: [
      {
        title: 'Posts: top / best [Jan]',
        columns: [
          { key: 'post', label: 'Post' },
          { key: 'views', label: 'Vues', kind: 'number' },
          { key: 'rate', label: 'Taux', kind: 'percent' },
          { key: 'spend', label: 'Dépense', kind: 'money' },
        ],
        rows: [
          { post: '=HYPERLINK("http://evil")', views: 1000, rate: 0.05, spend: 70000 },
          { post: 'Livraison "gratuite", Buea', views: null, rate: null, spend: null },
        ],
      },
      { title: 'Empty', columns: [{ key: 'a', label: 'A' }], rows: [] },
    ],
    notes: ['Facebook reach splits are no longer provided by Meta.'],
  };
  it('writes a real XLSX (zip) with safe sheet names and cells', async () => {
    const buf = await reportXlsx(model);
    expect(buf.subarray(0, 2).toString()).toBe('PK');
    expect(buf.length).toBeGreaterThan(2000);
    const used = new Set<string>();
    expect(sheetName('Posts: top / best [Jan]', used)).toBe('Posts  top   best  Jan');
    expect(sheetName('Posts: top / best [Jan]', used)).toBe('Posts  top   best  Jan 2');
    expect(sheetName('', used)).toBe('Sheet');
    expect(safeCell('=1+1')).toBe("'=1+1");
    expect(safeCell('Hello')).toBe('Hello');
  });
  it('writes CSV with a BOM, quoting and formula guard', () => {
    const csv = tableCsv(model.tables[0]!);
    expect(csv.startsWith('﻿Post,Vues,Taux,Dépense\r\n')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil"")"`);
    expect(csv).toContain('"Livraison ""gratuite"", Buea",,,');
  });
  it('renders printable HTML with no external requests and escaped text', () => {
    const html = reportHtml(model);
    expect(html).toContain('<html lang="fr">');
    expect(html).toContain('Livraison &quot;gratuite&quot;');
    expect(html).toContain('Aucune donnée pour cette période.');
    expect(html).not.toMatch(/(src|href)=["']https?:/);
    expect(formatValue(0.05, 'percent', 'en', 'XAF')).toBe('5%');
    expect(formatValue(70000, 'money', 'en', 'XAF')).toMatch(/70,000/);
    expect(formatValue(1000, 'number', 'fr', 'XAF')).toMatch(/1\s000/);
    expect(formatValue(null, 'number', 'en', 'XAF')).toBe('–');
    expect(formatValue('x', 'text', 'en', 'XAF')).toBe('x');
    expect(reportHtml({ ...model, locale: 'en', tables: [{ ...model.tables[1]! }] })).toContain(
      'No data for this period.',
    );
  });
});
