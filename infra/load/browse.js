// k6: 500 people using MediaDispatch at once (read-heavy screens through the API).
// Target from the build plan: p95 < 300 ms, under 1% errors. Each virtual user uses one of the prepared API keys.
import http from 'k6/http';
import { check, sleep } from 'k6';

const data = JSON.parse(open('./out/load-data.json'));
const API = __ENV.LOAD_API || 'http://localhost:4200';
// Production runs two API containers behind Caddy; LOAD_APIS lists them and each user sticks to one.
const APIS = (__ENV.LOAD_APIS || API).split(',');
const VUS = Number(__ENV.LOAD_VUS || 500);

export const options = {
  scenarios: {
    browse: {
      executor: 'ramping-vus',
      stages: [
        { duration: '30s', target: VUS },
        { duration: '2m', target: VUS },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<300'],
  },
  summaryTrendStats: ['avg', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

const PAGES = [
  '/api/posts?limit=20',
  '/api/channels',
  '/api/campaigns',
  '/api/analytics/overview',
  '/api/posts?status=scheduled&limit=50',
];

export default function () {
  const key = data.keys[(__VU - 1) % data.keys.length];
  const headers = { authorization: `Bearer ${key}`, 'x-workspace-id': data.workspaceId };
  const p = PAGES[Math.floor(Math.random() * PAGES.length)];
  const r = http.get(APIS[(__VU - 1) % APIS.length] + p, { headers, tags: { name: p.split('?')[0] } });
  check(r, { 'status 200': (x) => x.status === 200 });
  // A person reads a screen for a few seconds before the next one: about 0.4 requests per second per user.
  sleep(1.5 + Math.random() * 2);
}
