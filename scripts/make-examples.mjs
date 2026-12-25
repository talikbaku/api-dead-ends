// Synthetic examples for the hourly / duration / error-text features. ALL DATA IS INVENTED (the "Shop API" demo).
//   node scripts/make-examples.mjs
// Reads examples/shop-usage-daily.csv (30 days, written by demo/make-demo.mjs) and writes:
//   examples/shop-usage-hourly.csv   the same traffic, the last 3 days split into hours, with request-duration buckets
//                                    (dur, dur5xx), a one-hour 5xx burst on POST /payments that looks like a timeout,
//                                    a few 5xx a day on GET /products (many in total, far under 1%: --error-count) and
//                                    5xx on an undocumented route
//   examples/shop-errors.json        error texts as `fetch … --errors --access-filter …` writes them: masked texts, a 5xx
//                                    timeline per minute, trace ids with two records per request read once. The
//                                    export used --access-filter (one record per request), so the usage table and
//                                    errors5xx count each request once and there is no double-record warning.
//   examples/report/                 report --spec … --errors … --error-count 500
//   examples/report-no-spec/         the same usage table without a spec (traffic only)

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseUsage, addRow, toCsv } from '../src/usage.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const EX = ROOT + 'examples/';
const rows = parseUsage(readFileSync(EX + 'shop-usage-daily.csv', 'utf8'), { daily: true });
const days = [...new Set(rows.map((r) => r.day))].sort();
const HOURLY = new Set(days.slice(-3));
const TODAY = /** @type {string} */ (days.at(-1));

let seed = 7;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
// a working-day curve: quiet at night, busy 09–18 UTC
const W = Array.from({ length: 24 }, (_, h) => 0.25 + Math.max(0, Math.sin(((h - 5) / 16) * Math.PI)));
const WS = W.reduce((a, b) => a + b, 0);
/** split n into 24 hourly parts along `w` (integers, same total) @param {number} n @param {number[]} [w] */
function split(n, w = W) {
  const s = w.reduce((a, b) => a + b, 0) || 1;
  const parts = w.map((x) => Math.floor((n * x) / s));
  let rest = n - parts.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0; i = (i + 7) % 24, rest--) parts[i]++;
  return parts;
}
/** duration buckets for `n` requests: shares per bucket key @param {number} n @param {Record<string, number>} shares */
function buckets(n, shares) {
  const keys = Object.keys(shares);
  const out = new Map();
  let left = n;
  keys.forEach((k, i) => { const c = i === keys.length - 1 ? left : Math.min(left, Math.round(n * shares[k] * (0.9 + rnd() * 0.2))); if (c > 0) out.set(k, c); left -= c; });
  return out;
}
const FAST_GET = { 0.1: 0.84, 0.5: 0.14, 1: 0.02 };
const POST = { 0.5: 0.7, 1: 0.25, 2: 0.05 };

const acc = new Map();
for (const r of rows) {
  const key = `${r.method} ${r.path}`;
  const status = new Map(r.status);
  // a few 5xx every day on the busiest endpoint: many in total, far under 1% (an --error-count finding)
  if (key === 'GET /api/v1/products') { const e = 19 + Math.round(rnd() * 6); status.set('200', (status.get('200') || 0) - e); status.set('503', e); }
  // an undocumented route (the spec has /orders/{id}/repeat) that fails now and then
  if (key === 'POST /api/v1/orders/{id}/retry') { const e = Math.max(1, Math.round(r.calls * 0.04)); status.set('200', (status.get('200') || r.calls) - e); status.set('500', e); }
  // payments were fine on the two days before today (the burst below is today's only)
  if (key === 'POST /api/v1/payments' && HOURLY.has(r.day) && r.day !== TODAY) { const e = 2 + Math.round(rnd() * 2); status.set('200', r.calls - e); status.set('502', e); }
  if (!HOURLY.has(r.day)) { addRow(acc, { ...r, status, first_seen: `${r.day}T00:00:00.000Z`, last_seen: `${r.day}T00:00:00.000Z` }, { template: false, daily: true }); continue; }
  const callsH = split(r.calls);
  const stH = [...status].map(([c, n]) => {
    // today's payment failures all fall into one hour (14:00 UTC), and the hour after is quiet again: a burst
    if (key === 'POST /api/v1/payments' && r.day === TODAY && c >= '500') return [c, split(n, W.map((_, h) => (h === 14 ? 1 : 0)))];
    return [c, split(n)];
  });
  for (let h = 0; h < 24; h++) {
    const hour = `${r.day}T${String(h).padStart(2, '0')}`;
    const st = new Map(stH.map(([c, parts]) => [c, parts[h]]).filter(([, n]) => n > 0));
    const calls = [...st.values()].reduce((a, b) => a + b, 0) || callsH[h];
    if (!calls) continue;
    const e5 = [...st].filter(([c]) => c >= '500').reduce((a, [, n]) => a + n, 0);
    // 5xx durations: payments wait for a provider that gives up after about 45 s; search times out upstream after 2–10 s
    const slow = key === 'POST /api/v1/payments' ? { 60: 0.93, 30: 0.07 } : key === 'GET /api/v1/products/search' ? { 5: 0.45, 10: 0.55 } : { 0.5: 0.8, 1: 0.2 };
    const dur5 = e5 ? buckets(e5, slow) : null;
    const dur = buckets(calls - e5, r.method === 'GET' ? FAST_GET : POST);
    for (const [k, n] of dur5 || []) dur.set(k, (dur.get(k) || 0) + n);
    addRow(acc, { method: r.method, path: r.path, calls, status: st, first_seen: `${hour}:00:00.000Z`, last_seen: `${hour}:00:00.000Z`, hour, dur, ...(dur5 ? { dur5xx: dur5 } : {}) }, { template: false, hourly: true });
  }
}
const out = [...acc.values()].sort((a, b) => ((a.hour || a.day) < (b.hour || b.day) ? -1 : (a.hour || a.day) > (b.hour || b.day) ? 1 : b.calls - a.calls));
writeFileSync(EX + 'shop-usage-hourly.csv', toCsv(out));

// error texts, as fetch kibana|victorialogs --errors writes them (masked, counts only, one example trace id)
/** today's 5xx of one endpoint in the hourly table @param {string} method @param {string} path */
const today5xx = (method, path) => out.filter((r) => r.hour?.startsWith(TODAY) && r.method === method && r.path === path).reduce((a, r) => a + [...r.status].filter(([c]) => c >= '500').reduce((x, [, n]) => x + n, 0), 0);
const pay5 = today5xx('POST', '/api/v1/payments');
const prod5 = today5xx('GET', '/api/v1/products');
const minute = (/** @type {string} */ hm) => `${TODAY}T${hm}`;
// every number adds up: the timeline and the message counts sum to errors5xx (the 14:32 minute takes the rest)
const pay31 = Math.round(pay5 * 0.58);
const payTimeline = [['14:06', 2], ['14:31', pay31], ['14:32', pay5 - 2 - pay31 - 3 - 1], ['14:33', 3], ['14:52', 1]];
const payTimeout = Math.round(pay5 * 0.8);
/** spread n over the given minutes along the weights (integers, same total) @param {number} n @param {Array<[string, number]>} w */
const spread = (n, w) => { const s = w.reduce((a, [, x]) => a + x, 0); const parts = w.map(([m, x]) => [m, Math.floor((n * x) / s)]); let rest = n - parts.reduce((a, [, x]) => a + Number(x), 0); for (let i = 0; rest > 0; i = (i + 1) % parts.length, rest--) parts[i][1] = Number(parts[i][1]) + 1; return parts; };
const prodTimeline = spread(prod5, [['00:41', 1], ['03:12', 2], ['07:55', 3], ['11:20', 4], ['15:02', 5], ['19:44', 4], ['22:30', 3]]);
const errors = {
  since: 'last 24 h',
  note: 'Error records in the same traces as the 5xx responses (up to 300 traces per endpoint), last 24 h; log.level = error; any service; trace ids shared by several requests skipped; two records of one request read once; 5xx = 5xx records. Digits, UUIDs, e-mails and secret-looking values masked.',
  fields: { trace: 'trace.id', error: 'error.message', level: 'log.level' },
  twinTraces: Math.round(pay5 * 0.9),
  basis: { distinct5xx: false, doubled: true, accessFilter: true, level: 'error', levelField: 'log.level', tracesPerEndpoint: 300, hours: 24 },
  endpoints: [
    { method: 'POST', path: '/api/v1/payments', errors5xx: pay5, records5xx: pay5, traces: Math.min(pay5, 300),
      messages: [
        { text: 'payment provider: no response within {n} ms, giving up', count: payTimeout, firstSeen: `${TODAY}T14:06:12.000Z`, trace: '{example-trace-1}' },
        { text: 'charge {token} failed: upstream connect error or disconnect/reset before headers', count: pay5 - payTimeout, firstSeen: `${TODAY}T14:31:02.000Z`, trace: '{example-trace-2}' },
      ],
      timeline: { stepMinutes: 1, points: payTimeline.map(([hm, n]) => [minute(String(hm)), n]).filter(([, n]) => Number(n) > 0) } },
    { method: 'GET', path: '/api/v1/products', errors5xx: prod5, records5xx: prod5, traces: prod5,
      messages: [{ text: 'search index replica {n} not ready, retry later', count: prod5, firstSeen: `${TODAY}T00:41:09.000Z`, trace: '{example-trace-3}' }],
      timeline: { stepMinutes: 1, points: prodTimeline.map(([hm, n]) => [minute(String(hm)), n]).filter(([, n]) => Number(n) > 0) } },
  ],
};
writeFileSync(EX + 'shop-errors.json', JSON.stringify(errors, null, 2) + '\n');

const BIN = ROOT + 'bin/api-dead-ends.mjs';
const run = (/** @type {string[]} */ args) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  if (r.status !== 0) throw new Error(r.stderr);
  return r.stderr;
};
for (const d of ['report', 'report-no-spec']) rmSync(EX + d, { recursive: true, force: true });
mkdirSync(EX + 'report', { recursive: true });
console.log(run(['report', '--usage', 'examples/shop-usage-hourly.csv', '--spec', 'examples/shop.openapi.json', '--errors', 'examples/shop-errors.json', '--error-count', '500', '--out', 'examples/report']));
console.log(run(['report', '--usage', 'examples/shop-usage-hourly.csv', '--errors', 'examples/shop-errors.json', '--error-count', '500', '--out', 'examples/report-no-spec']));
// README "Try the demo" runs the same two commands
