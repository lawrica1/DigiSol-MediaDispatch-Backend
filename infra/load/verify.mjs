// Watches the 10,000 posts scheduled for the same minute until every version has a final state.
// "Lost" = a version still ready, queued or publishing long after its time with no job behind it. Writes out/verify.json.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const pg = createRequire(new URL('../../packages/db/package.json', import.meta.url))('pg');

const url =
  process.env.LOAD_DB_OWNER_URL ?? 'postgresql://postgres:devpass@localhost:5432/mediadispatch_load';
const runAt = new Date(process.env.LOAD_RUN_AT);
const limitMs = Number(process.env.LOAD_VERIFY_MINUTES ?? 30) * 60_000;
const c = new pg.Client({ connectionString: url });
await c.connect();
const q = async () =>
  (
    await c.query(
      `SELECT v.status, count(*)::int AS n, max(v.published_at) AS last
         FROM post_versions v JOIN master_posts m ON m.id = v.master_post_id
        WHERE m.title LIKE 'Load %' GROUP BY v.status`,
    )
  ).rows;
const started = Date.now();
let rows = [];
let lastPrint = 0;
for (;;) {
  rows = await q();
  const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const open = (by.ready ?? 0) + (by.queued ?? 0) + (by.publishing ?? 0);
  if (Date.now() - lastPrint > 15_000) {
    console.log(new Date().toISOString(), JSON.stringify(by));
    lastPrint = Date.now();
  }
  if (Date.now() > runAt.getTime() && open === 0) break;
  if (Date.now() - started > limitMs) break;
  await new Promise((r) => setTimeout(r, 2000));
}
const by = Object.fromEntries(rows.map((r) => [r.status, r.n]));
const last = rows
  .map((r) => r.last)
  .filter(Boolean)
  .sort()
  .at(-1);
const total = rows.reduce((a, r) => a + r.n, 0);
const firstPub = (
  await c.query(`SELECT min(v.published_at) AS first FROM post_versions v JOIN master_posts m ON m.id = v.master_post_id
                  WHERE m.title LIKE 'Load %'`)
).rows[0].first;
await c.end();
const result = {
  runAt: runAt.toISOString(),
  total,
  byStatus: by,
  lost: (by.ready ?? 0) + (by.queued ?? 0) + (by.publishing ?? 0),
  firstPublishedAt: firstPub,
  lastPublishedAt: last ?? null,
  secondsFromRunAtToLast: last ? Math.round((new Date(last).getTime() - runAt.getTime()) / 1000) : null,
};
fs.writeFileSync(path.resolve(import.meta.dirname, 'out/verify.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(result.lost === 0 && (by.published ?? 0) === total ? 0 : 1);
