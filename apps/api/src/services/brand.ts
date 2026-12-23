/**
 * Brand Kits (3.3): colours (with a WCAG check of every text/background pair), fonts, voice, rules, banned words
 * and brand files (logos and patterns from the Media Library). The workspace's default kit feeds Brand Check and,
 * for client workspaces, the client logo in Ad Studio templates.
 */
import { AppError } from '@md/core';
import { withTenant, type TenantTx } from '@md/db';
import type { AppContext } from '../context.js';
import { audit } from './audit.js';
import type { Actor } from './channels.js';
import { getMedia, usable } from './media.js';

export interface Colour {
  name: string;
  hex: string;
  role: 'primary' | 'secondary' | 'accent' | 'text' | 'background' | 'neutral';
}
export interface Font {
  family: string;
  role: 'heading' | 'body' | 'accent';
  weights: number[];
}
export interface Voice {
  tone: string[];
  doList: string[];
  dontList: string[];
  sample: string;
}
export interface KitRules {
  logoMinPx?: number | undefined;
  clearSpace?: number | undefined;
  photoStyle?: string | undefined;
  notes?: string | undefined;
}
export const ASSET_ROLES = ['logo', 'logo-dark', 'icon', 'pattern', 'photo'] as const;

function lum(hex: string): number {
  const v = hex.replace('#', '');
  const c = [0, 2, 4]
    .map((i) => parseInt(v.slice(i, i + 2), 16) / 255)
    .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}

/** WCAG 2.2 contrast ratio of two #rrggbb colours. */
export function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p) as [number, number];
  return Math.round(((x + 0.05) / (y + 0.05)) * 100) / 100;
}

/** Every pair a person could put text on: text and primary/accent colours over background and neutral colours. */
export function colourPairs(colours: Colour[]) {
  const fg = colours.filter((c) => ['text', 'primary', 'accent', 'secondary'].includes(c.role));
  const bg = colours.filter((c) => ['background', 'neutral', 'primary'].includes(c.role));
  const out: { fg: string; bg: string; ratio: number; aa: boolean; aaLarge: boolean }[] = [];
  for (const f of fg)
    for (const b of bg) {
      if (f.hex.toLowerCase() === b.hex.toLowerCase()) continue;
      const ratio = contrast(f.hex, b.hex);
      out.push({ fg: f.name, bg: b.name, ratio, aa: ratio >= 4.5, aaLarge: ratio >= 3 });
    }
  return out.sort((p, q) => q.ratio - p.ratio);
}

async function findKit(tx: TenantTx, a: Actor, id: string) {
  const k = await tx.brandKit.findFirst({
    where: { id, workspaceId: a.workspaceId, deletedAt: null },
    include: { assets: true },
  });
  if (!k) throw new AppError('not_found');
  return k;
}

async function kitOut(ctx: AppContext, a: Actor, k: Awaited<ReturnType<typeof findKit>>) {
  const colours = (k.colours ?? []) as unknown as Colour[];
  const assets = await Promise.all(
    k.assets.map(async (x) => ({
      id: x.id,
      role: x.role,
      minSizePx: x.minSizePx,
      clearSpace: x.clearSpace,
      media: await getMedia(ctx, a, x.mediaAssetId).catch(() => null),
    })),
  );
  return {
    id: k.id,
    name: k.name,
    isDefault: k.isDefault,
    colours,
    pairs: colourPairs(colours),
    fonts: (k.fonts ?? []) as unknown as Font[],
    voice: { tone: [], doList: [], dontList: [], sample: '', ...((k.voice ?? {}) as Partial<Voice>) },
    rules: (k.rules ?? {}) as KitRules,
    bannedWords: k.bannedWords,
    assets,
    hasLogo: assets.some((x) => x.role === 'logo' && x.media?.usable),
    updatedAt: k.updatedAt,
  };
}
export type KitOut = Awaited<ReturnType<typeof kitOut>>;

export async function listKits(ctx: AppContext, a: Actor) {
  const kits = await withTenant(ctx.db, a.tenantId, (tx) =>
    tx.brandKit.findMany({
      where: { workspaceId: a.workspaceId, deletedAt: null },
      include: { assets: true },
      orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
    }),
  );
  return Promise.all(kits.map((k) => kitOut(ctx, a, k)));
}

export async function getKit(ctx: AppContext, a: Actor, id: string) {
  const k = await withTenant(ctx.db, a.tenantId, (tx) => findKit(tx, a, id));
  return kitOut(ctx, a, k);
}

export interface KitPatch {
  name?: string | undefined;
  colours?: Colour[] | undefined;
  fonts?: Font[] | undefined;
  voice?: Voice | undefined;
  rules?: KitRules | undefined;
  bannedWords?: string[] | undefined;
}

function data(p: KitPatch) {
  return {
    ...(p.name !== undefined ? { name: p.name } : {}),
    ...(p.colours ? { colours: p.colours.map((c) => ({ ...c, hex: c.hex.toLowerCase() })) as object } : {}),
    ...(p.fonts ? { fonts: p.fonts as object } : {}),
    ...(p.voice ? { voice: p.voice as object } : {}),
    ...(p.rules ? { rules: p.rules as object } : {}),
    ...(p.bannedWords
      ? { bannedWords: [...new Set(p.bannedWords.map((w) => w.trim().toLowerCase()).filter(Boolean))] }
      : {}),
  };
}

export async function createKit(ctx: AppContext, a: Actor, p: KitPatch & { name: string }) {
  const k = await withTenant(ctx.db, a.tenantId, async (tx) => {
    const first = !(await tx.brandKit.findFirst({ where: { workspaceId: a.workspaceId, deletedAt: null } }));
    const created = await tx.brandKit.create({
      data: {
        tenantId: a.tenantId,
        workspaceId: a.workspaceId,
        isDefault: first,
        bannedWords: [],
        createdBy: a.userId,
        ...data(p),
        name: p.name,
      },
    });
    return findKit(tx, a, created.id);
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'brandkit.create',
    entityType: 'brand_kit',
    entityId: k.id,
    ...a.meta,
  });
  return kitOut(ctx, a, k);
}

export async function updateKit(ctx: AppContext, a: Actor, id: string, p: KitPatch) {
  const k = await withTenant(ctx.db, a.tenantId, async (tx) => {
    await findKit(tx, a, id);
    await tx.brandKit.update({ where: { id }, data: data(p) });
    return findKit(tx, a, id);
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'brandkit.update',
    entityType: 'brand_kit',
    entityId: id,
    ...a.meta,
    data: { fields: Object.keys(p) },
  });
  return kitOut(ctx, a, k);
}

export async function setDefaultKit(ctx: AppContext, a: Actor, id: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await findKit(tx, a, id);
    await tx.brandKit.updateMany({
      where: { workspaceId: a.workspaceId, isDefault: true },
      data: { isDefault: false },
    });
    await tx.brandKit.update({ where: { id }, data: { isDefault: true } });
  });
}

export async function deleteKit(ctx: AppContext, a: Actor, id: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    const k = await findKit(tx, a, id);
    await tx.brandKit.update({ where: { id }, data: { deletedAt: ctx.now(), isDefault: false } });
    if (k.isDefault) {
      const next = await tx.brandKit.findFirst({
        where: { workspaceId: a.workspaceId, deletedAt: null },
        orderBy: { createdAt: 'asc' },
      });
      if (next) await tx.brandKit.update({ where: { id: next.id }, data: { isDefault: true } });
    }
  });
  await audit(ctx.sysDb, ctx.log, {
    tenantId: a.tenantId,
    workspaceId: a.workspaceId,
    actorId: a.userId,
    actorType: 'user',
    action: 'brandkit.delete',
    entityType: 'brand_kit',
    entityId: id,
    ...a.meta,
  });
}

export async function addKitAsset(
  ctx: AppContext,
  a: Actor,
  kitId: string,
  p: {
    mediaAssetId: string;
    role: (typeof ASSET_ROLES)[number];
    minSizePx?: number | undefined;
    clearSpace?: number | undefined;
  },
) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await findKit(tx, a, kitId);
    const m = await tx.mediaAsset.findFirst({ where: { id: p.mediaAssetId, workspaceId: a.workspaceId } });
    if (!m || m.kind !== 'image')
      throw new AppError('validation_failed', 'not an image of this workspace', { mediaAssetId: 'unknown' });
    if (!usable(m, ctx.now()))
      throw new AppError('validation_failed', 'file not usable', { mediaAssetId: 'not_usable' });
    await tx.brandAsset.create({
      data: {
        tenantId: a.tenantId,
        brandKitId: kitId,
        mediaAssetId: p.mediaAssetId,
        role: p.role,
        minSizePx: p.minSizePx ?? null,
        clearSpace: p.clearSpace ?? null,
        createdBy: a.userId,
      },
    });
  });
  return getKit(ctx, a, kitId);
}

export async function removeKitAsset(ctx: AppContext, a: Actor, kitId: string, assetId: string) {
  await withTenant(ctx.db, a.tenantId, async (tx) => {
    await findKit(tx, a, kitId);
    const n = await tx.brandAsset.deleteMany({ where: { id: assetId, brandKitId: kitId } });
    if (!n.count) throw new AppError('not_found');
  });
  return getKit(ctx, a, kitId);
}
