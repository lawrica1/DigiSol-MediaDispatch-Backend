/**
 * Audience & Geo (3.5): places (branches, stores, venues) with map positions, location tags on posts, geo targets on
 * campaigns, an engagement heat map by region, and contact lists with consent records and SMS broadcasts.
 *
 * Workspace level: contact:view to look, contact:manage to change places, lists and contacts and to send SMS.
 * Addresses are geocoded with the Google Geocoding API in live mode (server key); sandbox mode uses a built-in table
 * of Cameroon towns. The map in the browser uses a separate, referrer-restricted browser key.
 */
import { AppError } from '@md/core';
import { Prisma, withTenant } from '@md/db';
import { changeCredits, expandBroadcast, refreshBroadcast } from '@md/growth';
import { normaliseCmPhone } from '@md/payments';
import { DEFAULT_QUIET, nextAllowed, segments, withOptOut, MAX_SEGMENTS } from '@md/sms';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import { must, type EActor } from './engage-common.js';

const DAY = 86_400_000;

/** Cameroon's ten regions (French names as used in official addresses) with their capitals' positions. */
export const REGIONS: Record<string, { capital: string; lat: number; lng: number }> = {
  Adamaoua: { capital: 'Ngaoundéré', lat: 7.3277, lng: 13.5847 },
  Centre: { capital: 'Yaoundé', lat: 3.848, lng: 11.5021 },
  Est: { capital: 'Bertoua', lat: 4.5772, lng: 13.6846 },
  'Extrême-Nord': { capital: 'Maroua', lat: 10.591, lng: 14.3159 },
  Littoral: { capital: 'Douala', lat: 4.0511, lng: 9.7679 },
  Nord: { capital: 'Garoua', lat: 9.3014, lng: 13.3977 },
  'Nord-Ouest': { capital: 'Bamenda', lat: 5.9631, lng: 10.1591 },
  Ouest: { capital: 'Bafoussam', lat: 5.4781, lng: 10.4176 },
  Sud: { capital: 'Ebolowa', lat: 2.9, lng: 11.15 },
  'Sud-Ouest': { capital: 'Buea', lat: 4.1527, lng: 9.2415 },
};

/** Sandbox geocoder: well-known towns only. Live mode asks Google. */
const TOWNS: Record<string, { lat: number; lng: number; region: string }> = {
  buea: { lat: 4.1527, lng: 9.2415, region: 'Sud-Ouest' },
  molyko: { lat: 4.1488, lng: 9.2888, region: 'Sud-Ouest' },
  limbe: { lat: 4.0089, lng: 9.2, region: 'Sud-Ouest' },
  kumba: { lat: 4.6363, lng: 9.4469, region: 'Sud-Ouest' },
  tiko: { lat: 4.075, lng: 9.36, region: 'Sud-Ouest' },
  douala: { lat: 4.0511, lng: 9.7679, region: 'Littoral' },
  yaounde: { lat: 3.848, lng: 11.5021, region: 'Centre' },
  bamenda: { lat: 5.9631, lng: 10.1591, region: 'Nord-Ouest' },
  bafoussam: { lat: 5.4781, lng: 10.4176, region: 'Ouest' },
  garoua: { lat: 9.3014, lng: 13.3977, region: 'Nord' },
  maroua: { lat: 10.591, lng: 14.3159, region: 'Extrême-Nord' },
  ngaoundere: { lat: 7.3277, lng: 13.5847, region: 'Adamaoua' },
  bertoua: { lat: 4.5772, lng: 13.6846, region: 'Est' },
  ebolowa: { lat: 2.9, lng: 11.15, region: 'Sud' },
  kribi: { lat: 2.9406, lng: 9.9101, region: 'Sud' },
};
const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

export async function geocode(ctx: AppContext, a: EActor, address: string) {
  must(a, 'contact:manage');
  const key = ctx.config.GOOGLE_GEOCODING_KEY;
  if (ctx.config.SEO_MODE === 'live' && key) {
    const url = `https://maps.googleapis.com/maps/api/geocode/json?address=${encodeURIComponent(address)}&region=cm&components=country:CM&key=${encodeURIComponent(key)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if (!res?.ok) throw new AppError('provider_unavailable', 'geocoding unavailable');
    const body = (await res.json()) as {
      status: string;
      results?: {
        formatted_address: string;
        place_id: string;
        geometry: { location: { lat: number; lng: number } };
        address_components: { long_name: string; types: string[] }[];
      }[];
    };
    const r = body.results?.[0];
    if (body.status !== 'OK' || !r) return { found: false as const, source: 'google' };
    const comp = (t: string) => r.address_components.find((c) => c.types.includes(t))?.long_name ?? null;
    return {
      found: true as const,
      source: 'google',
      lat: r.geometry.location.lat,
      lng: r.geometry.location.lng,
      city: comp('locality'),
      region: comp('administrative_area_level_1'),
      placeId: r.place_id,
      formatted: r.formatted_address,
    };
  }
  const f = fold(address);
  const hit = Object.entries(TOWNS).find(([t]) => new RegExp(`\\b${t}\\b`).test(f));
  if (!hit) return { found: false as const, source: 'sandbox' };
  const [town, p] = hit;
  return {
    found: true as const,
    source: 'sandbox',
    lat: p.lat,
    lng: p.lng,
    city: town[0]!.toUpperCase() + town.slice(1),
    region: p.region,
    placeId: null,
    formatted: address,
  };
}

export function mapConfig(ctx: AppContext) {
  return { browserKey: ctx.config.GOOGLE_MAPS_BROWSER_KEY ?? null, regions: REGIONS };
}

// ───────────── Places ─────────────

export interface LocationBody {
  name: string;
  kind: 'branch' | 'store' | 'venue' | 'office';
  address: string;
  city?: string | undefined;
  region?: string | undefined;
  lat?: number | null | undefined;
  lng?: number | null | undefined;
  phone?: string | undefined;
  hours?: Record<string, string> | undefined;
  public?: boolean | undefined;
}

function locView(l: {
  id: string;
  name: string;
  kind: string;
  address: string;
  city: string | null;
  region: string | null;
  lat: number | null;
  lng: number | null;
  phoneE164: string | null;
  hours: unknown;
  public: boolean;
  placeId: string | null;
}) {
  return {
    id: l.id,
    name: l.name,
    kind: l.kind,
    address: l.address,
    city: l.city,
    region: l.region,
    lat: l.lat,
    lng: l.lng,
    phone: l.phoneE164,
    hours: l.hours,
    public: l.public,
    placeId: l.placeId,
  };
}

export async function listLocations(ctx: AppContext, a: EActor) {
  must(a, 'contact:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.location.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    }),
  );
  const posts = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.masterPost.groupBy({
      by: ['locationId'],
      where: { workspaceId: a.workspaceId, locationId: { in: rows.map((r) => r.id) }, deletedAt: null },
      _count: true,
    }),
  );
  return rows.map((r) => ({ ...locView(r), posts: posts.find((p) => p.locationId === r.id)?._count ?? 0 }));
}

function locData(b: LocationBody) {
  let phone: string | null = null;
  if (b.phone) {
    phone = normaliseCmPhone(b.phone) ?? (/^\+\d{8,15}$/.test(b.phone) ? b.phone : null);
    if (!phone) throw new AppError('validation_failed', 'phone', { phone: 'invalid' });
  }
  if ((b.lat == null) !== (b.lng == null))
    throw new AppError('validation_failed', 'coordinates', { lat: 'pair' });
  if (b.region && !REGIONS[b.region])
    throw new AppError('validation_failed', 'region', { region: 'unknown' });
  return {
    name: b.name,
    kind: b.kind,
    address: b.address,
    city: b.city ?? null,
    region: b.region ?? null,
    lat: b.lat ?? null,
    lng: b.lng ?? null,
    phoneE164: phone,
    hours: b.hours ?? {},
    public: b.public ?? true,
  };
}

export async function createLocation(ctx: AppContext, a: EActor, b: LocationBody) {
  must(a, 'contact:manage');
  const row = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.location.create({
      data: { tenantId: a.tenantId, workspaceId: a.workspaceId, ...locData(b), createdBy: a.userId },
    }),
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'geo.location_created',
    entityType: 'location',
    entityId: row.id,
    ...a.meta,
  });
  return locView(row);
}

export async function updateLocation(ctx: AppContext, a: EActor, id: string, b: LocationBody) {
  must(a, 'contact:manage');
  const row = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const l = await tx.location.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!l) throw new AppError('not_found', 'place not found');
    return tx.location.update({ where: { id }, data: locData(b) });
  });
  return locView(row);
}

export async function deleteLocation(ctx: AppContext, a: EActor, id: string) {
  must(a, 'contact:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const l = await tx.location.findFirst({ where: { id, workspaceId: a.workspaceId, deletedAt: null } });
    if (!l) throw new AppError('not_found', 'place not found');
    await tx.location.update({ where: { id }, data: { deletedAt: ctx.now() } });
    await tx.masterPost.updateMany({ where: { locationId: id }, data: { locationId: null } });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'geo.location_deleted',
    entityType: 'location',
    entityId: id,
    ...a.meta,
  });
}

// ───────────── Location tags on posts ─────────────

export async function taggablePosts(ctx: AppContext, a: EActor) {
  must(a, 'contact:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.masterPost.findMany({
      where: {
        workspaceId: a.workspaceId,
        deletedAt: null,
        status: { in: ['draft', 'scheduled', 'in_review', 'approved', 'published', 'partially_published'] },
      },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: { id: true, title: true, body: true, status: true, locationId: true, updatedAt: true },
    }),
  );
  return rows.map((p) => ({
    id: p.id,
    title: p.title ?? p.body.slice(0, 80),
    status: p.status,
    locationId: p.locationId,
    updatedAt: p.updatedAt,
  }));
}

/** Sets the place a post is about. Platforms that take a place (Facebook, Instagram, Google Business) get its name and position. */
export async function tagPost(ctx: AppContext, a: EActor, postId: string, locationId: string | null) {
  must(a, 'post:create');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const p = await tx.masterPost.findFirst({
      where: { id: postId, workspaceId: a.workspaceId, deletedAt: null },
    });
    if (!p) throw new AppError('not_found', 'post not found');
    if (p.status === 'published' || p.status === 'partially_published')
      throw new AppError('conflict', 'already published', { post: 'published' });
    let location = null;
    if (locationId) {
      const l = await tx.location.findFirst({
        where: { id: locationId, workspaceId: a.workspaceId, deletedAt: null },
      });
      if (!l) throw new AppError('not_found', 'place not found');
      location = { name: l.name, address: l.address, lat: l.lat, lng: l.lng, placeId: l.placeId };
    }
    await tx.masterPost.update({
      where: { id: postId },
      data: { locationId, location: location ?? Prisma.DbNull },
    });
  });
}

// ───────────── Geo targets on campaigns ─────────────

export async function campaignTargets(ctx: AppContext, a: EActor) {
  must(a, 'contact:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const camps = await tx.campaign.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null, status: { not: 'archived' } },
      orderBy: { startDate: 'desc' },
      take: 50,
      select: { id: true, name: true, status: true, startDate: true, endDate: true },
    });
    const targets = await tx.geoTarget.findMany({ where: { campaignId: { in: camps.map((c) => c.id) } } });
    const contacts = await tx.contact.groupBy({
      by: ['region'],
      where: { workspaceId: a.workspaceId, deletedAt: null },
      _count: true,
    });
    const reach = (regions: string[]) =>
      contacts.filter((c) => c.region && regions.includes(c.region)).reduce((s, c) => s + c._count, 0);
    return camps.map((c) => {
      const t = targets.find((x) => x.campaignId === c.id);
      return {
        ...c,
        target: t
          ? {
              regions: t.regions,
              cities: t.cities,
              locationId: t.locationId,
              radiusKm: t.radiusKm,
              languages: t.languages,
              contactsInArea: reach(t.regions),
            }
          : null,
      };
    });
  });
}

export async function setCampaignTarget(
  ctx: AppContext,
  a: EActor,
  campaignId: string,
  b: {
    regions: string[];
    cities: string[];
    locationId?: string | null | undefined;
    radiusKm?: number | null | undefined;
    languages: string[];
  },
) {
  must(a, 'campaign:manage');
  for (const r of b.regions)
    if (!REGIONS[r]) throw new AppError('validation_failed', 'region', { regions: 'unknown' });
  if (b.radiusKm && !b.locationId)
    throw new AppError('validation_failed', 'radius needs a place', { radiusKm: 'needs_location' });
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (
      !(await tx.campaign.findFirst({
        where: { id: campaignId, workspaceId: a.workspaceId, deletedAt: null },
      }))
    )
      throw new AppError('not_found', 'campaign not found');
    if (
      b.locationId &&
      !(await tx.location.findFirst({
        where: { id: b.locationId, workspaceId: a.workspaceId, deletedAt: null },
      }))
    )
      throw new AppError('not_found', 'place not found');
    const data = {
      regions: b.regions,
      cities: b.cities,
      locationId: b.locationId ?? null,
      radiusKm: b.radiusKm ?? null,
      languages: b.languages,
    };
    await tx.geoTarget.upsert({
      where: { campaignId },
      update: data,
      create: { tenantId: a.tenantId, workspaceId: a.workspaceId, campaignId, ...data, createdBy: a.userId },
    });
  });
}

// ───────────── Heat map ─────────────

export async function heatmap(ctx: AppContext, a: EActor, days = 90) {
  must(a, 'contact:view');
  const since = new Date(ctx.now().getTime() - days * DAY);
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const contacts = await tx.contact.groupBy({
      by: ['region'],
      where: { workspaceId: a.workspaceId, deletedAt: null },
      _count: true,
    });
    const consented = await tx.$queryRaw<{ region: string | null; n: bigint }[]>`
      SELECT c.region, count(DISTINCT c.id) AS n FROM contacts c JOIN consents k ON k.contact_id = c.id
       WHERE c.workspace_id = ${a.workspaceId}::uuid AND c.deleted_at IS NULL AND k.channel = 'sms' AND k.status = 'granted' AND k.revoked_at IS NULL
       GROUP BY c.region`;
    const delivered = await tx.$queryRaw<{ region: string | null; n: bigint }[]>`
      SELECT c.region, count(*) AS n FROM sms_messages m JOIN contacts c ON c.id = m.contact_id
       WHERE m.workspace_id = ${a.workspaceId}::uuid AND m.status = 'delivered' AND m.created_at >= ${since}
       GROUP BY c.region`;
    const locs = await tx.location.groupBy({
      by: ['region'],
      where: { workspaceId: a.workspaceId, deletedAt: null },
      _count: true,
    });
    const n = (rows: { region: string | null; n?: bigint; _count?: number }[], r: string) => {
      const x = rows.find((y) => y.region === r);
      return x ? Number(x.n ?? x._count ?? 0) : 0;
    };
    const regions = Object.entries(REGIONS).map(([name, p]) => ({
      region: name,
      capital: p.capital,
      lat: p.lat,
      lng: p.lng,
      contacts: n(contacts as never, name),
      consented: n(consented, name),
      smsDelivered: n(delivered, name),
      places: n(locs as never, name),
    }));
    const unknown = n(contacts as never, null as never);
    return {
      days,
      regions,
      contactsWithoutRegion: unknown,
      max: Math.max(1, ...regions.map((r) => r.contacts)),
    };
  });
}

// ───────────── Contacts and lists ─────────────

export async function lists(ctx: AppContext, a: EActor) {
  must(a, 'contact:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const ls = await tx.contactList.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      orderBy: { name: 'asc' },
    });
    const counts = await tx.$queryRaw<{ list_id: string; members: bigint; consented: bigint }[]>`
      SELECT m.list_id, count(*) AS members,
             count(*) FILTER (WHERE EXISTS (SELECT 1 FROM consents k WHERE k.contact_id = m.contact_id AND k.channel = 'sms' AND k.status = 'granted' AND k.revoked_at IS NULL)) AS consented
        FROM contact_list_members m JOIN contacts c ON c.id = m.contact_id AND c.deleted_at IS NULL
       WHERE m.list_id = ANY(${ls.map((l) => l.id)}::uuid[]) GROUP BY m.list_id`;
    return ls.map((l) => {
      const c = counts.find((x) => x.list_id === l.id);
      return {
        id: l.id,
        name: l.name,
        members: Number(c?.members ?? 0),
        smsConsented: Number(c?.consented ?? 0),
        createdAt: l.createdAt,
      };
    });
  });
}

export async function createList(ctx: AppContext, a: EActor, name: string) {
  must(a, 'contact:manage');
  const l = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.contactList.create({
      data: { tenantId: a.tenantId, workspaceId: a.workspaceId, name, createdBy: a.userId },
    }),
  );
  return { id: l.id };
}

export async function listMembers(ctx: AppContext, a: EActor, listId: string) {
  must(a, 'contact:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const l = await tx.contactList.findFirst({
      where: { id: listId, workspaceId: a.workspaceId, deletedAt: null },
    });
    if (!l) throw new AppError('not_found', 'list not found');
    const rows = await tx.contactListMember.findMany({
      where: { listId, contact: { deletedAt: null } },
      include: {
        contact: {
          include: { consents: { where: { channel: 'sms' }, orderBy: { capturedAt: 'desc' }, take: 1 } },
        },
      },
      take: 1000,
    });
    return rows.map(({ contact: c }) => {
      const k = c.consents[0];
      return {
        id: c.id,
        name: c.name,
        phone: c.phoneE164 ? c.phoneE164.replace(/^(\+237\d{2})\d{4}(\d{3})$/, '$1••••$2') : null,
        locale: c.locale,
        region: c.region,
        sms: !k ? 'none' : k.status === 'revoked' || k.revokedAt ? 'opted_out' : 'granted',
        consentSource: k?.source ?? null,
        consentAt: k?.capturedAt ?? null,
      };
    });
  });
}

export interface ContactBody {
  name?: string | undefined;
  phone: string;
  locale: 'fr' | 'en';
  region?: string | undefined;
  listId?: string | undefined;
  /** consent is recorded only with its evidence: where and how the person agreed */
  smsConsent?: { source: string; note?: string | undefined; capturedAt?: string | undefined } | undefined;
}

export async function addContact(ctx: AppContext, a: EActor, b: ContactBody) {
  must(a, 'contact:manage');
  const phone = normaliseCmPhone(b.phone) ?? (/^\+\d{8,15}$/.test(b.phone) ? b.phone : null);
  if (!phone) throw new AppError('validation_failed', 'phone', { phone: 'invalid' });
  if (b.region && !REGIONS[b.region])
    throw new AppError('validation_failed', 'region', { region: 'unknown' });
  const id = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (
      b.listId &&
      !(await tx.contactList.findFirst({
        where: { id: b.listId, workspaceId: a.workspaceId, deletedAt: null },
      }))
    )
      throw new AppError('not_found', 'list not found');
    const existing = await tx.contact.findFirst({ where: { workspaceId: a.workspaceId, phoneE164: phone } });
    const c = existing
      ? await tx.contact.update({
          where: { id: existing.id },
          data: {
            name: b.name ?? existing.name,
            locale: b.locale,
            region: b.region ?? existing.region,
            deletedAt: null,
          },
        })
      : await tx.contact.create({
          data: {
            tenantId: a.tenantId,
            workspaceId: a.workspaceId,
            name: b.name ?? null,
            phoneE164: phone,
            locale: b.locale,
            region: b.region ?? null,
            createdBy: a.userId,
          },
        });
    if (b.smsConsent)
      await tx.consent.create({
        data: {
          tenantId: a.tenantId,
          contactId: c.id,
          channel: 'sms',
          status: 'granted',
          source: b.smsConsent.source,
          evidence: { note: b.smsConsent.note ?? null, recordedBy: a.userId },
          capturedAt: b.smsConsent.capturedAt ? new Date(b.smsConsent.capturedAt) : ctx.now(),
          createdBy: a.userId,
        },
      });
    if (b.listId)
      await tx.contactListMember.upsert({
        where: { listId_contactId: { listId: b.listId, contactId: c.id } },
        update: {},
        create: { tenantId: a.tenantId, listId: b.listId, contactId: c.id },
      });
    return c.id;
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'contact.saved',
    entityType: 'contact',
    entityId: id,
    ...a.meta,
    data: { consent: !!b.smsConsent },
  });
  return { id };
}

/** Records a person's request to stop (from a call, a visit or a message to the team). */
export async function revokeSms(ctx: AppContext, a: EActor, contactId: string) {
  must(a, 'contact:manage');
  const n = await withTenant(ctx.db, a.tenantId, async (tx) => {
    if (!(await tx.contact.findFirst({ where: { id: contactId, workspaceId: a.workspaceId } })))
      throw new AppError('not_found', 'contact not found');
    return tx.consent.updateMany({
      where: { contactId, channel: 'sms', status: 'granted', revokedAt: null },
      data: { status: 'revoked', revokedAt: ctx.now() },
    });
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'contact.sms_revoked',
    entityType: 'contact',
    entityId: contactId,
    ...a.meta,
    data: { revoked: n.count },
  });
}

// ───────────── SMS broadcasts ─────────────

export async function smsQuote(
  ctx: AppContext,
  a: EActor,
  b: { listId: string; body: string; locale: 'fr' | 'en' },
) {
  must(a, 'contact:view');
  const ls = await lists(ctx, a);
  const l = ls.find((x) => x.id === b.listId);
  if (!l) throw new AppError('not_found', 'list not found');
  const text = withOptOut(b.body, b.locale);
  const seg = segments(text);
  const now = ctx.now();
  const release = nextAllowed(now, DEFAULT_QUIET);
  const balance = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.creditLedger.findFirst({
      where: { tenantId: a.tenantId, kind: 'sms' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { balanceAfter: true },
    }),
  );
  return {
    text,
    encoding: seg.encoding,
    segments: seg.segments,
    remaining: seg.remaining,
    tooLong: seg.segments > MAX_SEGMENTS,
    members: l.members,
    eligible: l.smsConsented,
    skipped: l.members - l.smsConsented,
    credits: l.smsConsented * seg.segments,
    balance: balance?.balanceAfter ?? 0,
    quietUntil: release.getTime() > now.getTime() ? release : null,
    sandbox: ctx.growth.sandbox.sms,
  };
}

export async function createBroadcast(
  ctx: AppContext,
  a: EActor,
  b: { listId: string; body: string; locale: 'fr' | 'en'; scheduledFor?: string | undefined },
) {
  must(a, 'contact:manage');
  const q = await smsQuote(ctx, a, b);
  if (q.tooLong || q.segments === 0)
    throw new AppError('validation_failed', 'message length', {
      body: q.segments === 0 ? 'required' : 'too_long',
    });
  if (q.eligible === 0)
    throw new AppError('validation_failed', 'nobody to send to', { listId: 'no_consented_contacts' });
  if (q.credits > q.balance)
    throw new AppError('conflict', 'insufficient_credits', { credits: 'insufficient' });
  const when = b.scheduledFor ? new Date(b.scheduledFor) : null;
  if (when && when.getTime() < ctx.now().getTime() - 60_000)
    throw new AppError('validation_failed', 'in the past', { scheduledFor: 'past' });
  const bc = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.smsBroadcast.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        listId: b.listId,
        body: b.body,
        locale: b.locale,
        scheduledFor: when,
        createdBy: a.userId,
      },
    }),
  );
  await ctx.queues.growth.add(
    'growth',
    { task: 'sms-broadcast', tenantId: a.tenantId, broadcastId: bc.id },
    { jobId: `smsb-${bc.id}`, ...(when ? { delay: Math.max(0, when.getTime() - ctx.now().getTime()) } : {}) },
  );
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'sms.broadcast_created',
    entityType: 'sms_broadcast',
    entityId: bc.id,
    ...a.meta,
    data: { eligible: q.eligible, credits: q.credits, sandbox: q.sandbox },
  });
  return { id: bc.id, ...q };
}

export async function listBroadcasts(ctx: AppContext, a: EActor) {
  must(a, 'contact:view');
  const rows = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.smsBroadcast.findMany({
      where: { workspaceId: a.workspaceId },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
  );
  const names = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.contactList.findMany({
      where: { id: { in: rows.map((r) => r.listId) } },
      select: { id: true, name: true },
    }),
  );
  return rows.map((r) => ({
    id: r.id,
    listId: r.listId,
    listName: names.find((n) => n.id === r.listId)?.name ?? null,
    body: r.body,
    status: r.status,
    counts: r.counts,
    credits: r.credits,
    scheduledFor: r.scheduledFor,
    createdAt: r.createdAt,
  }));
}

export async function getBroadcast(ctx: AppContext, a: EActor, id: string) {
  must(a, 'contact:view');
  return withTenant(ctx.db, a.tenantId, async (tx) => {
    const b = await tx.smsBroadcast.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!b) throw new AppError('not_found', 'broadcast not found');
    const msgs = await tx.smsMessage.findMany({
      where: { broadcastId: id },
      orderBy: { createdAt: 'asc' },
      take: 1000,
      select: {
        id: true,
        toE164: true,
        status: true,
        error: true,
        provider: true,
        segments: true,
        sentAt: true,
        deliveredAt: true,
        scheduledFor: true,
      },
    });
    return {
      id: b.id,
      body: b.body,
      status: b.status,
      counts: b.counts,
      credits: b.credits,
      createdAt: b.createdAt,
      messages: msgs.map((m) => ({
        ...m,
        toE164: undefined,
        to: m.toE164.replace(/^(\+237\d{2})\d{4}(\d{3})$/, '$1••••$2'),
      })),
    };
  });
}

/** Stops what has not gone yet; held and queued messages are skipped and their credits returned. */
export async function cancelBroadcast(ctx: AppContext, a: EActor, id: string) {
  must(a, 'contact:manage');
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const b = await tx.smsBroadcast.findFirst({ where: { id, workspaceId: a.workspaceId } });
    if (!b) throw new AppError('not_found', 'broadcast not found');
    if (b.status === 'done' || b.status === 'cancelled' || b.status === 'failed')
      throw new AppError('conflict', 'already finished', { status: b.status });
    const left = await tx.smsMessage.findMany({
      where: { broadcastId: id, status: { in: ['held', 'queued'] } },
      select: { credits: true },
    });
    await tx.smsMessage.updateMany({
      where: { broadcastId: id, status: { in: ['held', 'queued'] } },
      data: { status: 'skipped', error: 'cancelled' },
    });
    await tx.smsBroadcast.update({ where: { id }, data: { status: 'cancelled' } });
    const back = left.reduce((s, m) => s + m.credits, 0);
    if (back > 0) {
      await changeCredits(tx, {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        kind: 'sms',
        delta: back,
        reason: 'refund_sms_cancelled',
        refType: 'sms_broadcast',
        refId: id,
        by: a.userId,
      });
    }
  });
  await refreshBroadcast(ctx, a.tenantId, id);
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'sms.broadcast_cancelled',
    entityType: 'sms_broadcast',
    entityId: id,
    ...a.meta,
  });
}

export { expandBroadcast };
