// Load test preparation (run by infra/load/run-load.sh against the load-test API).
// Signs in the seeded owner (two-step setup), connects sandbox Facebook Pages in the Technology workspace,
// creates organisation API keys for the virtual users, and writes infra/load/out/load-data.json for k6.
// Sample data only: the API runs with CONNECTORS_MODE=sandbox, so nothing reaches a real platform.
import fs from 'node:fs';
import path from 'node:path';
import { base32Decode, totp } from '../../apps/api/dist/lib/totp.js';

const API = process.env.LOAD_API ?? 'http://localhost:4200';
const WEB = process.env.LOAD_WEB ?? 'http://localhost:3200';
const PASSWORD = process.env.LOAD_PASSWORD ?? 'Load-Test-Only-2026!';
// 50 = the most active organisation keys allowed; 500 users share them at about 4 requests a second per key (limit 10).
const KEYS = Number(process.env.LOAD_KEYS ?? 50);
const OUT = path.resolve(import.meta.dirname, 'out');

const jar = new Map();
async function call(method, p, body, extra = {}) {
  const headers = {
    origin: WEB,
    cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
    ...(jar.get('md_csrf') ? { 'x-csrf-token': jar.get('md_csrf') } : {}),
    ...(body ? { 'content-type': 'application/json' } : {}),
    ...extra,
  };
  const r = await fetch(API + p, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'manual',
  });
  for (const c of r.headers.getSetCookie()) {
    const [kv] = c.split(';');
    const i = kv.indexOf('=');
    jar.set(kv.slice(0, i), kv.slice(i + 1));
  }
  const text = await r.text();
  const json = text && r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text;
  if (r.status >= 400) throw new Error(`${method} ${p} -> ${r.status} ${text.slice(0, 300)}`);
  return { status: r.status, body: json, headers: r.headers };
}

const login = await call('POST', '/api/auth/login', { email: 'owner@demo.example.com', password: PASSWORD });
if (login.body.next === 'mfa_setup') {
  const s = await call('POST', '/api/auth/totp/setup');
  await call('POST', '/api/auth/totp/enable', { code: totp(base32Decode(s.body.secret)) });
}
const workspaces = (await call('GET', '/api/workspaces')).body;
const ws = workspaces.find((w) => w.slug === 'technology');
if (!ws) throw new Error('Technology workspace not found');
const W = { 'x-workspace-id': ws.id };

const start = await call('POST', '/api/channels/connect', { platform: 'facebook' }, W);
const cb = new URL(start.body.url);
const back = await call('GET', cb.pathname + cb.search, undefined, W);
const pick = new URL(back.headers.get('location')).searchParams.get('pick');
const list = (await call('GET', `/api/channels/pick/${pick}`, undefined, W)).body;
const saved = await call(
  'POST',
  `/api/channels/pick/${pick}`,
  { indexes: list.accounts.map((a) => a.index) },
  W,
);
const channelIds = saved.body.channelIds;

const scopes = [
  'post:view',
  'post:create',
  'post:publish',
  'channel:view',
  'campaign:view',
  'analytics:view',
];
const keys = [];
for (let i = 0; i < KEYS; i++) {
  const k = await call(
    'POST',
    '/api/security/api-keys',
    { name: `Load test ${i + 1}`, scopes, workspaceId: ws.id },
    W,
  );
  keys.push(k.body.secret ?? k.body.key);
}
if (keys.some((k) => !k)) throw new Error('key secret missing in the create response');

fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(
  path.join(OUT, 'load-data.json'),
  JSON.stringify({ workspaceId: ws.id, channelIds, keys }, null, 2),
);
console.log(`prepared: workspace ${ws.slug}, ${channelIds.length} channels, ${keys.length} API keys`);
