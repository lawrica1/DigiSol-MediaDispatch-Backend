// k6: 10,000 posts all scheduled for the same minute (build plan: "10,000 scheduled posts in the same minute",
// 0 lost jobs). The posts are created and scheduled ahead of time; verify.mjs then watches the worker publish them.
import http from 'k6/http';
import { check, sleep } from 'k6';

const data = JSON.parse(open('./out/load-data.json'));
const API = __ENV.LOAD_API || 'http://localhost:4200';
const TOTAL = Number(__ENV.LOAD_POSTS || 10000);
const RUN_AT = __ENV.LOAD_RUN_AT; // ISO time, the same for every post
const RATE = Number(__ENV.LOAD_RATE || 60); // posts per second (2 requests each)

export const options = {
  scenarios: {
    schedule: {
      executor: 'shared-iterations',
      vus: Number(__ENV.LOAD_SCHED_VUS || 120),
      iterations: TOTAL,
      maxDuration: '20m',
    },
  },
  thresholds: { http_req_failed: ['rate<0.001'], checks: ['rate>0.999'] },
  summaryTrendStats: ['avg', 'med', 'p(95)', 'p(99)', 'max'],
};

export default function () {
  const i = __ITER + __VU * 1_000_000;
  const key = data.keys[(__VU - 1) % data.keys.length];
  const headers = {
    authorization: `Bearer ${key}`,
    'x-workspace-id': data.workspaceId,
    'content-type': 'application/json',
  };
  const channelId = data.channelIds[i % data.channelIds.length];
  const created = http.post(
    `${API}/api/posts`,
    JSON.stringify({
      title: `Load ${i}`,
      body: `Load test post ${i}. Sample data, sandbox only.`,
      channelIds: [channelId],
    }),
    { headers, tags: { name: 'create post' } },
  );
  if (!check(created, { created: (r) => r.status === 201 })) return;
  const id = created.json('id');
  const s = http.post(`${API}/api/posts/${id}/schedule`, JSON.stringify({ runAt: RUN_AT }), {
    headers,
    tags: { name: 'schedule post' },
  });
  check(s, { scheduled: (r) => r.status === 200 });
  // Keep inside each key's 600 requests per minute.
  const perVuRate = RATE / Number(__ENV.LOAD_SCHED_VUS || 120);
  const wait = 1 / perVuRate - (created.timings.duration + s.timings.duration) / 1000;
  if (wait > 0) sleep(wait);
}
