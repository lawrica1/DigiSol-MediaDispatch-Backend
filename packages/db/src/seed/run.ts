/**
 * Idempotent seed: reference data (roles, permissions, plans), the DigiSol Group platform tenant with its
 * internal workspaces (5 divisions, masterbrand, 4 products) and one Ad Studio client workspace for the fictional
 * client "Mboa Foods SARL", and demo users. Safe to run repeatedly.
 *
 * Runs as md_system (or the owner) because it writes across tenants. Demo user passwords come from SEED_PASSWORD;
 * the first Super Admin is created when SEED_SUPERADMIN_EMAIL is set (password SEED_SUPERADMIN_PASSWORD, else SEED_PASSWORD).
 */
import { pathToFileURL } from 'node:url';
import { limitRows } from '@md/connectors';
import { PERMISSIONS, ROLE_PERMISSIONS, ROLES, type Role } from '@md/core';
import { createDb, type Db } from '../client.js';
import { hashPasswordForSeed } from './hash.js';
import { SAMPLE_SLUG, seedEngageSample, seedHolidays } from './engage.js';
import { seedCreditPacks, seedGrowth } from './growth.js';
import { seedFlags, seedSupportSample } from './admin.js';

const ROLE_META: Record<Role, { label: string; description: string; rank: number }> = {
  super_admin: { label: 'Super Admin', description: 'DigiSol platform staff', rank: 100 },
  tenant_owner: {
    label: 'Tenant Owner',
    description: 'Billing, workspaces, brand kits, all channels and team',
    rank: 90,
  },
  workspace_admin: {
    label: 'Workspace Admin',
    description: 'Channels, team and approval rules in a workspace',
    rank: 80,
  },
  marketing_manager: {
    label: 'Marketing Manager',
    description: 'Campaigns, approvals and all analytics',
    rank: 70,
  },
  content_creator: {
    label: 'Content Creator',
    description: 'Drafts and designs, submits for approval',
    rank: 50,
  },
  community_manager: { label: 'Community Manager', description: 'Unified inbox replies', rank: 50 },
  analyst: { label: 'Analyst', description: 'Dashboards and reports, read-only', rank: 30 },
  client_reviewer: {
    label: 'Client Reviewer',
    description: 'Guest approval through a signed link',
    rank: 10,
  },
};

export const PLATFORM_TENANT_SLUG = 'digisol-group';

const WORKSPACES = [
  { slug: 'group', name: 'DigiSol Group', division: 'group', costCentre: 'CC-GRP' },
  { slug: 'technology', name: 'Technology Division', division: 'technology', costCentre: 'CC-TEC' },
  { slug: 'cybersecurity', name: 'Cybersecurity Division', division: 'cybersecurity', costCentre: 'CC-CYB' },
  { slug: 'renewable', name: 'Renewable Energy Division', division: 'renewable', costCentre: 'CC-REN' },
  { slug: 'smarthome', name: 'Smart Home Systems Division', division: 'smarthome', costCentre: 'CC-SMH' },
  { slug: 'interior', name: 'Interior Design Division', division: 'interior', costCentre: 'CC-INT' },
  { slug: 'stockvero', name: 'StockVero · by DigiSol', division: 'technology', costCentre: 'CC-STV' },
  { slug: 'stayloria', name: 'Stayloria · by DigiSol', division: 'technology', costCentre: 'CC-STY' },
  { slug: 'digifleet', name: 'Digifleet · by DigiSol', division: 'technology', costCentre: 'CC-DFL' },
  { slug: 'digischool', name: 'DigiSchool · by DigiSol', division: 'technology', costCentre: 'CC-DSC' },
] as const;

/** Plan structure. Prices stay null (not on sale) until a Super Admin sets them: XAF price points are still open. */
const PLANS = [
  {
    code: 'starter',
    name: 'Starter',
    limits: { workspaces: 1, channels: 5, users: 2, scheduledPosts: 150, aiCredits: 200 },
  },
  {
    code: 'pro',
    name: 'Pro',
    limits: { workspaces: 3, channels: 15, users: 5, scheduledPosts: 1000, aiCredits: 1000 },
  },
  {
    code: 'agency',
    name: 'Agency',
    limits: { workspaces: 25, channels: 100, users: 25, scheduledPosts: 10000, aiCredits: 5000 },
  },
  {
    code: 'enterprise',
    name: 'Enterprise',
    limits: { workspaces: null, channels: null, users: null, scheduledPosts: null, aiCredits: null },
  },
] as const;

export interface SeedResult {
  tenantId: string;
  workspaceIds: Record<string, string>;
  users: Record<string, string>;
}

export async function seed(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<SeedResult> {
  // Reference data
  for (const r of ROLES) {
    const m = ROLE_META[r];
    await db.role.upsert({ where: { name: r }, update: m, create: { name: r, ...m } });
  }
  for (const p of PERMISSIONS) {
    await db.permission.upsert({
      where: { key: p },
      update: {},
      create: { key: p, description: p.replace(':', ' · ') },
    });
  }
  await db.rolePermission.deleteMany({});
  await db.rolePermission.createMany({
    data: ROLES.flatMap((r) => [...ROLE_PERMISSIONS[r]].map((permissionKey) => ({ role: r, permissionKey }))),
  });
  for (const p of PLANS) {
    await db.plan.upsert({
      where: { code: p.code },
      update: { name: p.name, limits: p.limits },
      create: {
        code: p.code,
        name: p.name,
        limits: p.limits,
        prices: { XAF: null, XOF: null, USD: null, EUR: null },
      },
    });
  }

  // Platform tenant and workspaces
  const tenant = await db.tenant.upsert({
    where: { slug: PLATFORM_TENANT_SLUG },
    update: {},
    create: {
      name: 'DigiSol Group',
      slug: PLATFORM_TENANT_SLUG,
      isPlatformOwner: true,
      country: 'CM',
      defaultLocale: 'en',
    },
  });
  const workspaceIds: Record<string, string> = {};
  for (const w of WORKSPACES) {
    const ws = await db.workspace.upsert({
      where: { tenantId_slug: { tenantId: tenant.id, slug: w.slug } },
      update: { name: w.name },
      create: { tenantId: tenant.id, type: 'internal', ...w },
    });
    workspaceIds[w.slug] = ws.id;
  }
  const client = await db.workspace.upsert({
    where: { tenantId_slug: { tenantId: tenant.id, slug: 'client-mboa-foods' } },
    update: {},
    create: {
      tenantId: tenant.id,
      slug: 'client-mboa-foods',
      name: 'Mboa Foods SARL',
      type: 'client',
      clientName: 'Mboa Foods SARL (fictional sample client)',
      locale: 'fr',
    },
  });
  workspaceIds['client-mboa-foods'] = client.id;

  // Demo users (fictional; example.com addresses). Only created when SEED_PASSWORD is provided.
  const users: Record<string, string> = {};
  const password = env.SEED_PASSWORD;
  if (password) {
    const hash = await hashPasswordForSeed(password);
    const demo: { key: string; email: string; name: string; role: Role; workspace?: string }[] = [
      { key: 'owner', email: 'owner@demo.example.com', name: 'Demo Owner', role: 'tenant_owner' },
      {
        key: 'admin',
        email: 'admin@demo.example.com',
        name: 'Demo Workspace Admin',
        role: 'workspace_admin',
        workspace: 'technology',
      },
      {
        key: 'manager',
        email: 'manager@demo.example.com',
        name: 'Demo Marketing Manager',
        role: 'marketing_manager',
        workspace: 'technology',
      },
      {
        key: 'creator',
        email: 'creator@demo.example.com',
        name: 'Demo Content Creator',
        role: 'content_creator',
        workspace: 'technology',
      },
      {
        key: 'community',
        email: 'community@demo.example.com',
        name: 'Demo Community Manager',
        role: 'community_manager',
        workspace: 'technology',
      },
      {
        key: 'analyst',
        email: 'analyst@demo.example.com',
        name: 'Demo Analyst',
        role: 'analyst',
        workspace: 'technology',
      },
    ];
    for (const u of demo) {
      const user = await db.user.upsert({
        where: { email: u.email },
        update: {},
        create: { email: u.email, name: u.name, passwordHash: hash, emailVerifiedAt: new Date() },
      });
      users[u.key] = user.id;
      const workspaceId = u.workspace ? (workspaceIds[u.workspace] ?? null) : null;
      const existing = await db.membership.findFirst({
        where: { tenantId: tenant.id, userId: user.id, workspaceId, role: u.role },
      });
      if (!existing)
        await db.membership.create({
          data: { tenantId: tenant.id, userId: user.id, workspaceId, role: u.role },
        });
    }
  }
  // First Super Admin. In production only this account is created (no demo users): set SEED_SUPERADMIN_EMAIL and
  // SEED_SUPERADMIN_PASSWORD once, then sign in, change the password and register a hardware security key.
  const saPassword = env.SEED_SUPERADMIN_PASSWORD ?? password;
  if (env.SEED_SUPERADMIN_EMAIL && saPassword) {
    const sa = await db.user.upsert({
      where: { email: env.SEED_SUPERADMIN_EMAIL.toLowerCase() },
      update: { isSuperAdmin: true },
      create: {
        email: env.SEED_SUPERADMIN_EMAIL.toLowerCase(),
        name: 'DigiSol Super Admin',
        passwordHash: await hashPasswordForSeed(saPassword),
        isSuperAdmin: true,
        emailVerifiedAt: new Date(),
      },
    });
    users.superadmin = sa.id;
  }
  // Platform rules (mirror of @md/connectors LIMITS, with source URL and check date).
  for (const r of limitRows()) {
    const data = { value: r.value as object, sourceUrl: r.sourceUrl, checkedAt: new Date(r.checkedAt) };
    await db.platformLimit.upsert({
      where: { platform_key: { platform: r.platform, key: r.key } },
      update: data,
      create: { platform: r.platform, key: r.key, ...data },
    });
  }

  // Default brand kit for each internal workspace: the DigiSol Brand Atlas v1.0 (colours, type, voice rules).
  // Client workspaces start without one; the client's kit is made in Brand Kits.
  for (const w of WORKSPACES) {
    const workspaceId = workspaceIds[w.slug]!;
    const has = await db.brandKit.findFirst({ where: { workspaceId, deletedAt: null } });
    if (!has)
      await db.brandKit.create({
        data: {
          tenantId: tenant.id,
          workspaceId,
          name: 'DigiSol Brand Atlas v1.0',
          isDefault: true,
          colours: [
            { name: 'Navy', hex: '#3d3d7b', role: 'primary' },
            { name: 'Blue', hex: '#32a2db', role: 'accent' },
            { name: 'Sky', hex: '#70c7e9', role: 'secondary' },
            { name: 'Ink', hex: '#20262e', role: 'text' },
            { name: 'White', hex: '#ffffff', role: 'background' },
          ],
          fonts: [
            { family: 'Poppins', role: 'heading', weights: [600] },
            { family: 'IBM Plex Sans', role: 'body', weights: [400, 600] },
            { family: 'IBM Plex Mono', role: 'accent', weights: [500] },
          ],
          voice: {
            tone: ['Clear', 'Practical', 'Confident', 'Warm'],
            doList: [
              'Say what we do in plain words, with one next step',
              'Name offers as "DigiSol <name>" and products as "<name> · by DigiSol"',
              'Use real photos of our people and sites, with written consent',
            ],
            dontList: [
              'No emoji used as icons',
              'Never invent testimonials, results or prices',
              'Keep VERIFY items out of public posts',
            ],
            sample: 'One team for your power, network and security. Book a free site survey.',
          },
          rules: {
            logoMinPx: 96,
            clearSpace: 0.5,
            photoStyle: 'Real people and real sites in Cameroon, natural light.',
          },
          bannedWords: [],
        },
      });
  }

  // Sample media for Compose (served by the web app from /demo-media; fictional client artwork, not photos).
  for (const m of DEMO_MEDIA) {
    const ws = workspaceIds[m.workspace]!;
    const storageKey = `demo/${m.workspace}/${m.file}`;
    const existing = await db.mediaAsset.findUnique({ where: { storageKey } });
    if (!existing) {
      await db.mediaAsset.create({
        data: {
          tenantId: tenant.id,
          workspaceId: ws,
          kind: m.kind,
          mime: m.mime,
          bytes: BigInt(m.bytes),
          width: m.width,
          height: m.height,
          durationMs: m.durationMs ?? null,
          storageKey,
          checksum: m.file,
          scanStatus: 'clean',
          source: 'demo',
          altText: m.alt,
        },
      });
    }
  }
  // 3.4: shared Cameroon holidays, and the fictional sample workspace (demo users only).
  await seedHolidays(db);
  if (password) workspaceIds[SAMPLE_SLUG] = await seedEngageSample(db, { tenantId: tenant.id, users });
  // 3.5: credit packs always; billing history, places, contacts, SMS, prompts and SEO sample only with demo users.
  await seedCreditPacks(db);
  if (password && workspaceIds[SAMPLE_SLUG])
    await seedGrowth(db, { tenantId: tenant.id, sampleWorkspaceId: workspaceIds[SAMPLE_SLUG], users });
  // 3.6: platform feature flags always; a sample support ticket only with demo users.
  await seedFlags(db);
  if (password) await seedSupportSample(db, { tenantId: tenant.id, users });
  return { tenantId: tenant.id, workspaceIds, users };
}

const DEMO_MEDIA: {
  workspace: string;
  file: string;
  kind: 'image' | 'video';
  mime: string;
  bytes: number;
  width: number;
  height: number;
  durationMs?: number;
  alt: string;
}[] = [
  {
    workspace: 'technology',
    file: 'digisol-tech-1200x628.jpg',
    kind: 'image',
    mime: 'image/jpeg',
    bytes: 50_929,
    width: 1200,
    height: 628,
    alt: 'DigiSol Technology banner: websites that work on 3G',
  },
  {
    workspace: 'technology',
    file: 'mboa-ndole-1080x1080.jpg',
    kind: 'image',
    mime: 'image/jpeg',
    bytes: 46_556,
    width: 1080,
    height: 1080,
    alt: 'Square card: Ndolé Friday',
  },
  {
    workspace: 'technology',
    file: 'mboa-reel-1080x1920.mp4',
    kind: 'video',
    mime: 'video/mp4',
    bytes: 96_121,
    width: 1080,
    height: 1920,
    durationMs: 8_000,
    alt: 'Vertical sample reel',
  },
  {
    workspace: 'client-mboa-foods',
    file: 'mboa-ndole-1080x1080.jpg',
    kind: 'image',
    mime: 'image/jpeg',
    bytes: 46_556,
    width: 1080,
    height: 1080,
    alt: 'Square card: Ndolé Friday at Mboa Foods, Buea',
  },
  {
    workspace: 'client-mboa-foods',
    file: 'mboa-menu-1080x1350.jpg',
    kind: 'image',
    mime: 'image/jpeg',
    bytes: 47_040,
    width: 1080,
    height: 1350,
    alt: 'Portrait card: the new Mboa Foods menu',
  },
  {
    workspace: 'client-mboa-foods',
    file: 'mboa-reel-1080x1920.mp4',
    kind: 'video',
    mime: 'video/mp4',
    bytes: 96_121,
    width: 1080,
    height: 1920,
    durationMs: 8_000,
    alt: 'Vertical sample reel for Mboa Foods',
  },
];

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;
if (isMain) {
  const url = process.env.DATABASE_SYSTEM_URL ?? process.env.DATABASE_MIGRATION_URL;
  if (!url) {
    console.error('Set DATABASE_SYSTEM_URL (md_system role) to run the seed.');
    process.exit(1);
  }
  const db = createDb({ url });
  seed(db)
    .then((r) =>
      console.log(
        `Seeded tenant ${r.tenantId} with ${Object.keys(r.workspaceIds).length} workspaces and ${Object.keys(r.users).length} users`,
      ),
    )
    .catch((e: unknown) => {
      console.error(e);
      process.exitCode = 1;
    })
    .finally(() => void db.$disconnect());
}
