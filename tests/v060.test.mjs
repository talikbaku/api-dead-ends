// 0.6.0: logs with two records per failed request, double-record warning, request duration, reports without a spec,
// --error-count, hour vs minute granularity. Synthetic data only (invented paths, trace ids and messages).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { collectErrors, traceKind, keepPoints, timelineStep, doubleRecordWarning, checkDoubleRecords } from '../src/adapters/errortexts.mjs';
import { collectVlErrors, fetchVictoriaLogs } from '../src/adapters/vlogs.mjs';
import { classify, overThreshold, overByCount, ruleText } from '../src/classify.mjs';
import { loadSpec } from '../src/spec.mjs';
import { toMarkdown, toJson } from '../src/report.mjs';
import { toHtml } from '../src/html.mjs';
import { dataOnlyReport } from '../src/envelope.mjs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDur, formatDur, summarizeDur, tookText, esRanges, vlBuckets, guessUnit, pickDuration, bucketOf } from '../src/duration.mjs';
import { parseUsage, toCsv } from '../src/usage.mjs';
import { buildQuery, parse as esParse } from '../src/adapters/elasticsearch.mjs';
import { pickKibanaDuration } from '../src/adapters/kibana.mjs';
import { computeWindows } from '../src/windows.mjs';
import { specFromTraffic } from '../src/traffic.mjs';
import { spawn } from 'node:child_process';
import { burstOf, peakWindow, peakText, computeChanges } from '../src/changes.mjs';

const BIN = new URL('../bin/api-dead-ends.mjs', import.meta.url).pathname;
const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });

const T1 = '4bf92f3577b34da6a3ce929d0e0e4736', T2 = '00f067aa0ba902b74bf92f3577b34da6', T3 = '7a1c2e9b5d3f4a6b8c0d1e2f3a4b5c6d';
const ES = { methodField: 'method', pathField: 'path', statusField: 'status', timeField: '@timestamp', traceField: 'trace_id', errorField: 'error.message', rawPath: true };

// ---------- 1. twin records ----------

test('traceKind: two records of one request are twins; anything else with ≥ 2 records is reused (fails closed)', () => {
  assert.equal(traceKind({ n: 1 }), 'single');
  assert.equal(traceKind({ n: 2, paths: 1, statuses: 1, first: 0, last: 1200 }), 'twin');
  assert.equal(traceKind({ n: 2, paths: 2, statuses: 1, first: 0, last: 1200 }), 'reused', 'other path');
  assert.equal(traceKind({ n: 2, paths: 1, statuses: 2, first: 0, last: 1200 }), 'reused', 'other status');
  assert.equal(traceKind({ n: 2, paths: 1, statuses: 1, first: 0, last: 60_000 }), 'reused', 'far apart');
  assert.equal(traceKind({ n: 3, paths: 1, statuses: 1, first: 0, last: 100 }), 'reused', 'three records');
  assert.equal(traceKind({ n: 2 }), 'reused', 'no evidence → reused');
  assert.equal(traceKind({ n: 2, kept: 2, paths: 1, statuses: 1, first: 0, last: 100 }), 'reused', 'two records pass --access-filter');
});

/** fake Elasticsearch: top 5xx endpoint with T1 (single), T2 (twin) and T3 (resent elsewhere) */
function esFake(bodies, { t3 = { p: 2, s: 1, t0: 0, t1: 500 }, twinKept = 1 } = {}) {
  return async (b) => {
    bodies.push(b);
    if (b.aggs.ep) return { aggregations: { ep: { buckets: [{ key: '/api/orders/{id}/pay', doc_count: 9, m: { buckets: [{ key: 'POST' }] },
      t: { buckets: [{ key: T1 }, { key: T2 }, { key: T3 }] }, u: { value: 5 }, nt: { doc_count: 0 },
      tl: { buckets: [{ key_as_string: '2026-03-10T09:14:00.000Z', doc_count: 7 }, { key_as_string: '2026-03-10T09:15:00.000Z', doc_count: 2 }] } }] } } };
    if (b.aggs.d) return { aggregations: { d: { buckets: [
      { key: T2, doc_count: 2, p: { value: 1 }, s: { value: 1 }, t0: { value: 1_000 }, t1: { value: 1_800 }, k: { doc_count: twinKept } },
      { key: T3, doc_count: 2, p: { value: t3.p }, s: { value: t3.s }, t0: { value: t3.t0 }, t1: { value: t3.t1 }, k: { doc_count: 1 } },
    ] } } };
    return { aggregations: { msg: { buckets: [{ key: 'payment provider timeout after 25000 ms', doc_count: 2, first: { value_as_string: '2026-03-10T09:14:05Z' }, ex: { hits: { hits: [{ _source: { trace_id: T2 } }] } } }] } } };
  };
}

test('--errors (Elasticsearch): a twin is read once, its text comes from the record with the error field', async () => {
  const bodies = [], logs = [];
  const r = await collectErrors(esFake(bodies), { ...ES, service: 'gateway', log: (s) => logs.push(s) });
  const msg = bodies.find((b) => b.aggs.msg).query.bool;
  const twinClause = JSON.stringify(msg.should.find((c) => JSON.stringify(c).includes(T2)));
  assert.match(twinClause, /"exists":\{"field":"error\.message"\}/, 'twin: the record that has the error field');
  assert.doesNotMatch(twinClause, /must_not/, 'twin: a record with a status is allowed');
  const plainClause = JSON.stringify(msg.should.find((c) => JSON.stringify(c).includes(T1)));
  assert.match(plainClause, /"must_not":\[\{"exists":\{"field":"status"\}\}\]/, 'ordinary traces: still only records without a status');
  assert.ok(!JSON.stringify(msg).includes(T3), 'a trace id resent on another path is never read');
  const ep = r.endpoints[0];
  assert.equal(ep.errors5xx, 5, '5xx = distinct trace ids, not records');
  assert.equal(ep.records5xx, 9);
  assert.equal(ep.traces, 2);
  assert.equal(ep.messages[0].text, 'payment provider timeout after {n} ms');
  assert.equal(r.twinTraces, 1);
  assert.match(logs.join('\n'), /1 trace id\(s\) seen on more than one request were skipped/);
  assert.match(logs.join('\n'), /1 trace id\(s\) with two records of one request/);
  assert.deepEqual(ep.timeline, { stepMinutes: 1, points: [['2026-03-10T09:14', 7], ['2026-03-10T09:15', 2]] });
});

test('--errors (Elasticsearch): resent trace ids with another status or far-apart timestamps stay blocked', async () => {
  for (const t3 of [{ p: 1, s: 2, t0: 0, t1: 500 }, { p: 1, s: 1, t0: 0, t1: 3_600_000 }]) {
    const bodies = [];
    await collectErrors(esFake(bodies, { t3 }), { ...ES });
    assert.ok(!JSON.stringify(bodies.find((b) => b.aggs.msg).query).includes(T3), JSON.stringify(t3));
  }
});

test('--errors (Elasticsearch): --access-filter and --exclude-filter apply to the 5xx query and the duplicate check', async () => {
  let bodies = [];
  await collectErrors(esFake(bodies), { ...ES, accessFilter: 'message.keyword:"Request"', excludeFilter: 'message:"retry"' });
  const topQ = bodies.find((b) => b.aggs.ep).query.bool;
  assert.deepEqual(topQ.filter.find((f) => f.term), { term: { 'message.keyword': 'Request' } });
  assert.deepEqual(topQ.must_not, [{ match_phrase: { message: 'retry' } }]);
  const dup = bodies.find((b) => b.aggs.d).aggs.d;
  assert.equal(dup.terms.min_doc_count, 2);
  assert.deepEqual(dup.aggs.k.filter.bool.filter, [{ term: { 'message.keyword': 'Request' } }]);
  // two records that both pass the access filter are two requests, however alike
  bodies = [];
  await collectErrors(esFake(bodies, { twinKept: 2 }), { ...ES, accessFilter: 'message.keyword:"Request"' });
  assert.ok(!JSON.stringify(bodies.find((b) => b.aggs.msg).query).includes(T2));
  // without filters the check has no `k` sub-aggregation
  bodies = [];
  await collectErrors(esFake(bodies), { ...ES });
  assert.equal(bodies.find((b) => b.aggs.d).aggs.d.aggs.k, undefined);
});

/** fake VictoriaLogs for collectVlErrors with a twin (T2) and a resent trace id (T3) */
function vlFake(calls, { t3 = { np: '2', ns: '1' } } = {}) {
  return async (path, params) => {
    calls.push({ path, ...params });
    if (path.endsWith('field_names')) return JSON.stringify({ values: [{ value: '_msg', hits: 9 }, { value: 'level', hits: 9 }] });
    const q = params.query;
    if (q.includes('count() e5')) return JSON.stringify({ method: 'POST', path: '/api/orders/{id}/pay', e5: '9', e5u: '5', traces: JSON.stringify([T1, T2, T3]) }) + '\n';
    if (q.includes('filter n:>1')) return [
      { trace_id: T2, n: '2', k: '1', np: '1', ns: '1', t0: '2026-03-10T09:14:01Z', t1: '2026-03-10T09:14:02Z' },
      { trace_id: T3, n: '2', k: '1', np: t3.np, ns: t3.ns, t0: '2026-03-10T09:14:01Z', t1: t3.t1 || '2026-03-10T09:14:02Z' },
    ].map((x) => JSON.stringify(x)).join('\n');
    if (q.includes('stats by (_time:1m)')) return [{ _time: '2026-03-10T09:14:00Z', n: '7' }, { _time: '2026-03-10T09:15:00Z', n: '2' }].map((x) => JSON.stringify(x)).join('\n');
    if (q.startsWith('trace_id:in(')) return JSON.stringify({ _msg: 'payment provider timeout after 25000 ms', n: '2', first: '2026-03-10T09:14:05Z', ex: JSON.stringify([T2]) }) + '\n';
    return '';
  };
}
const VL = { methodField: 'method', pathField: 'path', statusField: 'status', traceField: 'trace_id', errorField: '_msg', base: 'container_name:"gateway"', hours: 24, now: Date.parse('2026-03-10T12:00:00Z') };

test('--errors (VictoriaLogs): twins read once with the text from the record that has it; resent ids blocked; 5xx = distinct traces', async () => {
  const calls = [];
  const r = await collectVlErrors(vlFake(calls), { ...VL });
  const q = calls.find((c) => c.query?.startsWith('trace_id:in(')).query;
  assert.ok(q.startsWith(`trace_id:in("${T1}","${T2}") (-status:* or trace_id:in("${T2}"))`), q);
  assert.ok(!q.includes(T3));
  const dup = calls.find((c) => c.query?.includes('filter n:>1')).query;
  assert.match(dup, /^container_name:"gateway" status:\* trace_id:in\(/);
  assert.match(dup, /count_uniq\(path\) np, count_uniq\(status\) ns, min\(_time\) t0, max\(_time\) t1/);
  const ep = r.endpoints[0];
  assert.equal(ep.errors5xx, 5);
  assert.equal(ep.records5xx, 9);
  assert.equal(ep.messages[0].text, 'payment provider timeout after {n} ms');
  assert.deepEqual(ep.timeline.points, [['2026-03-10T09:14', 7], ['2026-03-10T09:15', 2]]);
  assert.equal(r.twinTraces, 1);
  // far apart → blocked
  const c2 = [];
  await collectVlErrors(vlFake(c2, { t3: { np: '1', ns: '1', t1: '2026-03-10T10:14:02Z' } }), { ...VL });
  assert.ok(!c2.find((c) => c.query?.startsWith('trace_id:in(')).query.includes(T3));
});

test('--errors (VictoriaLogs): with --access-filter the duplicate check counts every record and the ones the filter keeps', async () => {
  const calls = [];
  await collectVlErrors(vlFake(calls), { ...VL, base: 'container_name:"gateway" (kind:access)', scope: 'container_name:"gateway"', kept: '(kind:access)' });
  const dup = calls.find((c) => c.query?.includes('filter n:>1')).query;
  assert.match(dup, /^container_name:"gateway" status:\* trace_id:in/);
  assert.match(dup, /count\(\) if \(\(kind:access\)\) k/);
  const top = calls.find((c) => c.query?.includes('count() e5')).query;
  assert.match(top, /^container_name:"gateway" \(kind:access\) status:>=500/);
});

test('timeline helpers: step grows with the window, only non-zero points, busiest kept', () => {
  assert.deepEqual([timelineStep(24), timelineStep(72), timelineStep(500), timelineStep(744)], [1, 5, 15, 60]);
  assert.deepEqual(keepPoints([['2026-03-10T09:15:00Z', 1], ['2026-03-10T09:14:00Z', 3], ['x', 5], ['2026-03-10T09:16:00Z', 0]]), [['2026-03-10T09:14', 3], ['2026-03-10T09:15', 1]]);
  assert.deepEqual(keepPoints([['2026-03-10T09:15', 1], ['2026-03-10T09:14', 3], ['2026-03-10T09:16', 2]], 2), [['2026-03-10T09:14', 3], ['2026-03-10T09:16', 2]]);
});

// ---------- 2. two records per request: a warning ----------

test('doubleRecordWarning: ≥ 1.8 records per trace id (and enough records) → a warning with the fix; counts only', () => {
  const w = doubleRecordWarning(410, 205);
  assert.equal(w.doubled, true);
  assert.equal(w.ratio, 2);
  assert.match(w.warning, /^WARNING: the last hour has 410 5xx records for 205 distinct trace ids \(2\.0 per request\)/);
  assert.match(w.warning, /--access-filter/);
  assert.equal(doubleRecordWarning(300, 280).warning, null, 'one record per request');
  assert.equal(doubleRecordWarning(12, 6).warning, null, 'too few records to tell');
  assert.match(doubleRecordWarning(410, 205, { accessFilter: 'kind:access' }).warning, /even with --access-filter/);
});

test('checkDoubleRecords (Elasticsearch / Kibana): one size-0 query over the last hour, with the filters', async () => {
  const bodies = [];
  const r = await checkDoubleRecords(async (b) => { bodies.push(b); return { hits: { total: { value: 64 } }, aggregations: { u: { value: 32 } } }; },
    { service: 'gateway', statusField: 'status', timeField: '@timestamp', traceField: 'trace_id', excludeFilter: 'message:"retry"' });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].size, 0);
  assert.equal(bodies[0].track_total_hits, true);
  assert.deepEqual(bodies[0].query.bool.filter[0], { range: { '@timestamp': { gte: 'now-1h' } } });
  assert.deepEqual(bodies[0].query.bool.must_not, [{ match_phrase: { message: 'retry' } }]);
  assert.equal(r.doubled, true);
  assert.equal(r.records5xx, 64);
});

test('fetch victorialogs: a doubled 5xx count is reported, and errors.json carries it (counts only)', async () => {
  const NOW = Date.parse('2026-03-10T12:30:00Z');
  const logs = [];
  const req = async (path, params) => {
    if (path.endsWith('field_names')) return JSON.stringify({ values: ['method', 'path', 'status', 'trace_id'].map((value) => ({ value, hits: 9 })) });
    if (params.query.includes('count_uniq(trace_id) u')) return JSON.stringify({ n: '120', u: '60' }) + '\n';
    if (params.query.includes('count() e5')) return JSON.stringify({ method: 'GET', path: '/api/orders', e5: '4', e5u: '2', traces: '[]' }) + '\n';
    return JSON.stringify({ method: 'GET', path: '/api/orders', status: '200', calls: '5' }) + '\n';
  };
  const r = await fetchVictoriaLogs(req, { days: 1, now: NOW, errors: true, errorLevel: 'any', log: (s) => logs.push(s) });
  assert.ok(logs.some((l) => /^WARNING: the last hour has 120 5xx records for 60 distinct trace ids/.test(l)), logs.join('\n'));
  assert.deepEqual(r.errors.doubleRecords, { window: 'last 1 h', records5xx: 120, traces: 60, ratio: 2, doubled: true });
});

test('fetch kibana --help lists --access-filter', () => {
  const r = cli('fetch', '--help');
  assert.match(r.stdout, /fetch kibana[^\n]*--access-filter/);
  assert.match(r.stdout, /--access-filter Q\s+keep only access records/);
});

// ---------- 5. --error-count ----------

const SHOP = loadSpec({ openapi: '3.0.0', info: { title: 'Shop', version: '1' }, paths: { '/api/orders': { get: {}, post: {} }, '/api/orders/{id}': { get: {} }, '/api/cart': { get: {} } } });
const row = (method, path, calls, st, extra = {}) => ({ method, path, calls, first_seen: '', last_seen: '', status: new Map(Object.entries(st)), ...extra });

test('--error-count: over the threshold by count alone, default off', () => {
  const rows = [row('GET', '/api/orders', 200000, { 200: 199300, 500: 700 }), row('POST', '/api/orders', 500, { 201: 480, 500: 20 })];
  const off = classify(rows, SHOP, { days: 1 });
  assert.deepEqual(off.serverErrors.map((e) => e.method), ['POST']);
  assert.equal(off.thresholds.errorCount, null);
  const on = classify(rows, SHOP, { days: 1, errorCount: 500 });
  assert.deepEqual(on.serverErrors.map((e) => e.method).sort(), ['GET', 'POST']);
  assert.equal(on.thresholds.errorCount, 500);
  assert.equal(overByCount(700, 200000, on.thresholds), true);
  assert.equal(overByCount(20, 500, on.thresholds), false);
  assert.equal(overThreshold(499, 200000, on.thresholds), false);
  assert.match(ruleText(on.thresholds), /or ≥ 500 responses at any share/);
  const md = toMarkdown(on);
  assert.match(md, /Rule: 5xx ≥ 1% of calls and ≥ 10 responses, or ≥ 500 responses at any share/);
  assert.match(md, /\| GET \| `\/api\/orders` \| 200,000 \| 700 \| 0\.35% \(over by count\) \|/);
  assert.equal(JSON.parse(toJson(on)).thresholds.errorCount, 500);
  assert.equal(dataOnlyReport(on).data.thresholds.errorCount, 500);
  const html = toHtml(on, {});
  assert.ok(html.includes('"overCount":"over by count"') && html.includes('S.overCount'), 'the badge says it in words');
});

test('cli report --error-count: validated, applied', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-v060-'));
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ openapi: '3.0.0', info: { title: 'Shop', version: '1' }, paths: { '/api/orders': { get: {} } } }));
  writeFileSync(join(dir, 'u.csv'), 'method,path,calls,status\nGET,/api/orders,200000,200:199300|500:700\n');
  const ok = cli('report', '--usage', join(dir, 'u.csv'), '--spec', join(dir, 'spec.json'), '--days', '1', '--error-count', '500', '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).totals.serverErrors, 1);
  assert.equal(cli('report', '--usage', join(dir, 'u.csv'), '--spec', join(dir, 'spec.json'), '--error-count', 'x').status, 2);
  assert.match(cli('report', '--help').stdout, /--error-count N/);
});

// ---------- 3. request duration ----------

test('duration buckets: strict parsing, additive, summary with a timeout hint', () => {
  assert.equal(formatDur(parseDur('30:4|0.1:120|bogus:9|2:-1|5:1.5|inf:2')), '0.1:120|30:4|inf:2');
  assert.equal(parseDur('nothing'), null);
  assert.deepEqual([bucketOf(0.05), bucketOf(0.1), bucketOf(14.9), bucketOf(75)], ['0.1', '0.5', '20', 'inf']);
  const t = summarizeDur(parseDur('20:46|30:2|1:2'));
  assert.equal(t.timeout, true);
  assert.equal(t.top, '10–20 s');
  assert.equal(tookText(t), '10–20 s — looks like a timeout (92% in 10–20 s)');
  const fast = summarizeDur(parseDur('0.1:50|0.5:40|2:10'));
  assert.equal(fast.timeout, false);
  assert.equal(fast.range, '0–0.5 s');
  assert.equal(summarizeDur(parseDur('2:9|5:1')).timeout, false, 'one bucket under 5 s is not a timeout');
  assert.deepEqual(esRanges('ms').at(-1), { key: 'inf', from: 60000 });
  assert.deepEqual(esRanges('s')[0], { key: '0.1', to: 0.1 });
  assert.match(vlBuckets('request_time', 's'), /^count\(\) if \(request_time:<0\.1\) d0, count\(\) if \(request_time:>=0\.1 request_time:<0\.5\) d1/);
  assert.match(vlBuckets('d', 'ns'), /d:>=100000000 d:<500000000/);
  assert.deepEqual([guessUnit(0.2), guessUnit(180), guessUnit(250000), guessUnit(3e8), guessUnit(null)], ['s', 'ms', 'us', 'ns', null]);
  assert.deepEqual(pickDuration(new Map([['duration_ms', 5], ['event.duration', 50]])), { field: 'event.duration', unit: 'ns' });
  assert.deepEqual(pickDuration(new Map([['latency', 5]])), { field: 'latency', unit: null });
  assert.deepEqual(pickDuration(new Map(), { field: 'took', unit: 's' }), { field: 'took', unit: 's' });
  assert.equal(pickDuration(new Map([['status', 9]])), null);
});

test('usage CSV: dur / dur5xx columns round-trip, add up, and stay optional', () => {
  const csv = 'method,path,calls,first_seen,last_seen,status,day,dur,dur5xx\n'
    + 'GET,/api/orders,100,,,200:95|504:5,2026-03-01,0.1:90|20:5|30:5,20:5\n'
    + 'GET,/api/orders,50,,,200:50,2026-03-02,0.5:50,\n';
  const rows = parseUsage(csv, { daily: true });
  assert.equal(formatDur(rows[0].dur), '0.1:90|20:5|30:5');
  const merged = parseUsage(csv);
  assert.equal(formatDur(merged[0].dur), '0.1:90|0.5:50|20:5|30:5');
  assert.equal(formatDur(merged[0].dur5xx), '20:5');
  const out = toCsv(rows);
  assert.match(out.split('\n')[0], /,day,dur,dur5xx$/, 'new columns always last');
  assert.equal(toCsv(parseUsage('method,path,calls,status\nGET,/a,3,200:3\n')).split('\n')[0], 'method,path,calls,first_seen,last_seen,status', 'no dur columns without durations');
  // a reader that knows only the old columns still gets every old value
  const head = out.split('\n')[0].split(',');
  assert.deepEqual(head.slice(0, 6), ['method', 'path', 'calls', 'first_seen', 'last_seen', 'status']);
});

test('report: "5xx took" through daily windows, json, md, html and the agent envelope', () => {
  const days = ['2026-03-01', '2026-03-02', '2026-03-03'];
  const rows = days.flatMap((day) => [
    { method: 'POST', path: '/api/orders', calls: 1000, first_seen: '', last_seen: '', status: new Map([['201', 960], ['504', 40]]), day, dur: parseDur('0.5:960|20:38|30:2'), dur5xx: parseDur('20:38|30:2') },
    { method: 'GET', path: '/api/cart', calls: 500, first_seen: '', last_seen: '', status: new Map([['200', 500]]), day, dur: parseDur('0.1:500') },
  ]);
  const win = computeWindows(rows, SHOP, { now: Date.parse('2026-03-20') });
  const r = win.windows.all;
  const e = r.serverErrors[0];
  assert.equal(e.took5xx.timeout, true);
  assert.equal(e.took5xx.n, 120);
  const j = JSON.parse(toJson(r));
  assert.deepEqual(j.serverErrors[0].took5xx, e.took5xx);
  assert.deepEqual(j.endpoints.find((x) => x.method === 'POST').dur5xx, { 20: 114, 30: 6 });
  const md = toMarkdown(r);
  assert.match(md, /\*\*5xx that look like a timeout\*\* on POST `\/api\/orders` \(10–20 s\)/);
  assert.match(md, /\| 5xx took \|/);
  assert.match(md, /10–20 s — looks like a timeout \(95% in 10–20 s\)/);
  assert.equal(dataOnlyReport(r).data.serverErrors[0].took5xx.timeout, true);
  const html = toHtml(r, { win });
  assert.ok(html.includes('"took":"5xx took"') && html.includes('"timeout":"looks like a timeout"'));
  assert.ok(html.includes('"tk":{'), 'packed for the page');
});

test('Elasticsearch: duration buckets in the query and the parsed rows', () => {
  const q = buildQuery({ durationField: 'event.duration', durationUnit: 'ns' });
  assert.equal(q.aggs.ep.aggs.dur.range.field, 'event.duration');
  assert.deepEqual(q.aggs.ep.aggs.dur.range.ranges[1], { key: '0.5', from: 1e8, to: 5e8 });
  assert.deepEqual(q.aggs.ep.aggs.dur5.filter, { range: { 'http.response.status_code': { gte: 500 } } });
  assert.equal(buildQuery({}).aggs.ep.aggs.dur, undefined, 'no field, no buckets');
  const rows = esParse(JSON.stringify({ aggregations: { ep: { buckets: [{ key: { method: 'GET', path: '/api/orders' }, doc_count: 10, status: { buckets: [{ key: 200, doc_count: 8 }, { key: 504, doc_count: 2 }] },
    dur: { buckets: [{ key: '0.1', doc_count: 8 }, { key: '0.5', doc_count: 0 }, { key: '20', doc_count: 2 }] }, dur5: { r: { buckets: [{ key: '20', doc_count: 2 }] } } }] } } }));
  assert.equal(rows[0].dur, '0.1:8|20:2');
  assert.equal(rows[0].dur5xx, '20:2');
});

test('Kibana: duration field from the data view; a unit-less name gets its unit from the median', async () => {
  const numeric = new Set(['latency', 'event.duration']);
  const searches = [];
  const search = async (b) => { searches.push(b); return { aggregations: { p: { values: { '50.0': 0.21 } } } }; };
  const base = { svcField: 'service.name', timeField: '@timestamp', numeric };
  assert.deepEqual(await pickKibanaDuration(search, { ...base, o: { service: 's' }, cnt: new Map([['latency', 90], ['event.duration', 10]]) }), { field: 'latency', unit: 's', guessed: true });
  assert.equal(searches.length, 1);
  assert.deepEqual(await pickKibanaDuration(search, { ...base, o: { service: 's' }, cnt: new Map([['event.duration', 10]]) }), { field: 'event.duration', unit: 'ns', guessed: false });
  assert.equal(await pickKibanaDuration(search, { ...base, o: { service: 's' }, cnt: new Map() }), null);
  await assert.rejects(pickKibanaDuration(search, { ...base, o: { service: 's', durationField: 'message' }, cnt: new Map() }), /not a numeric field/);
});

test('fetch victorialogs: duration buckets per method+path+status; dur5xx only on 5xx rows', async () => {
  const NOW = Date.parse('2026-03-10T12:30:00Z');
  const calls = [];
  const req = async (path, params) => {
    calls.push(params.query || '');
    if (path.endsWith('field_names')) return JSON.stringify({ values: ['method', 'path', 'status', 'request_time'].map((value) => ({ value, hits: 9 })) });
    if (params.query.includes('count() calls')) return [
      { method: 'GET', path: '/api/orders', status: '200', calls: '10', d0: '9', d1: '1' },
      { method: 'GET', path: '/api/orders', status: '504', calls: '3', d6: '3' },
    ].map((x) => JSON.stringify(x)).join('\n');
    return '';
  };
  const r = await fetchVictoriaLogs(req, { days: 1, now: NOW });
  assert.deepEqual(r.duration, { field: 'request_time', unit: 's', guessed: false });
  assert.ok(calls.some((q) => q.includes('count() if (request_time:>=10 request_time:<20) d6')));
  const ok = r.rows.find((x) => x.status === '200:10'), bad = r.rows.find((x) => x.status === '504:3');
  assert.equal(ok.dur, '0.1:9|0.5:1');
  assert.equal(ok.dur5xx, undefined);
  assert.equal(bad.dur5xx, '20:3');
});

test('cli: --duration-unit is checked', () => {
  assert.equal(cli('query', 'elasticsearch', '--duration-field', 'took', '--duration-unit', 'min').status, 2);
  const q = cli('query', 'elasticsearch', '--duration-field', 'took', '--duration-unit', 's');
  assert.equal(q.status, 0, q.stderr);
  assert.match(q.stdout, /"dur5"/);
});

// ---------- 4. report without a spec; 5xx on undocumented paths ----------

const NOSPEC_CSV = 'method,path,calls,status\n'
  + 'GET,/api/orders,5000,200:4950|500:50\n'
  + 'POST,/api/orders,800,201:800\n'
  + 'GET,/api/orders/18734,900,200:900\n'
  + 'OPTIONS,/api/orders,300,204:300\n'
  + 'GET,/wp-login.php,40,404:40\n'
  + 'GET,/api/oldthing,12,404:12\n';

test('specFromTraffic: operations from traffic, without noise or 404-only paths', () => {
  const s = specFromTraffic(parseUsage(NOSPEC_CSV));
  assert.equal(s.trafficOnly, true);
  assert.deepEqual(s.ops.map((o) => `${o.method} ${o.path}`).sort(), ['GET /api/orders', 'GET /api/orders/{id}', 'POST /api/orders']);
  const r = classify(parseUsage(NOSPEC_CSV), s, { days: 7, twins: false });
  assert.equal(r.api.trafficOnly, true);
  assert.equal(r.totals.shadow, 0);
  assert.equal('not_seen' in r.totals, false, 'nothing is "not called" without a spec');
  assert.equal(r.totals.noise, 3);
  assert.equal(r.serverErrors[0].path, '/api/orders');
  const md = toMarkdown(r);
  assert.match(md, /^# api-dead-ends report: traffic only, no spec/);
  assert.match(md, /Traffic only, no spec\./);
  for (const h of ['## Undocumented', '## Not called', '## Deprecated']) assert.ok(!md.includes(h), h);
  const html = toHtml(r, {});
  assert.ok(html.includes('"noSpec":true'));
  const env = dataOnlyReport(r).data;
  assert.equal(env.api.trafficOnly, true);
  for (const k of ['notSeen', 'shadow', 'deprecatedInUse', 'possiblyUndocumented']) assert.equal(k in env, false, k);
  // an OTHER-method row stays out of the operations, but is not labelled "not in the spec" when there is no spec
  const r2 = classify(parseUsage('method,path,calls,status\nGET,/api/a,100,200:100\nFOO,/api/a,50,500:50\n'), specFromTraffic(parseUsage('method,path,calls,status\nGET,/api/a,100,200:100\nFOO,/api/a,50,500:50\n')), { days: 1 });
  assert.equal(r2.serverErrors[0].undocumented, undefined);
  assert.doesNotMatch(toMarkdown(r2), /not in the spec/);
});

test('cli report without --spec: traffic only; spec-only flags refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-v060-'));
  writeFileSync(join(dir, 'u.csv'), NOSPEC_CSV);
  const r = cli('report', '--usage', join(dir, 'u.csv'), '--days', '7', '--out', join(dir, 'rep'));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /no --spec — traffic only: 3 endpoints/);
  assert.match(r.stderr, /3 endpoints \(traffic only, no spec\)/);
  assert.doesNotMatch(r.stderr, /Undocumented|Not called/);
  const md = readFileSync(join(dir, 'rep', 'report.md'), 'utf8');
  assert.match(md, /traffic only, no spec/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'rep', 'report.json'), 'utf8')).api.trafficOnly, true);
  for (const f of ['--e2e', '--write-baseline']) {
    const x = cli('report', '--usage', join(dir, 'u.csv'), f, ...(f === '--e2e' ? [] : [join(dir, 'b.json')]));
    assert.equal(x.status, 2, f);
    assert.match(x.stderr, /needs --spec/);
  }
  assert.equal(cli('report', '--spec', join(dir, 'u.csv')).status, 2, '--usage is still required');
});

test('5xx on undocumented paths are in the server-error lists, marked; spikes compare with their own days', () => {
  const rows = [row('GET', '/api/orders', 1000, { 200: 1000 }), row('POST', '/api/internal/rebuild', 200, { 200: 150, 502: 50 }), row('GET', '/api/legacy/feed', 900, { 200: 897, 500: 3 })];
  const r = classify(rows, SHOP, { days: 1 });
  assert.equal(r.serverErrors[0].path, '/api/internal/rebuild');
  assert.equal(r.serverErrors[0].undocumented, true);
  assert.equal(r.errorsBelow[0].path, '/api/legacy/feed');
  assert.equal(r.totals.serverErrors, 1);
  assert.equal(r.totals.serverErrorsBelowThreshold, 1);
  assert.equal(r.totals.shadow, 2, 'still undocumented too');
  const md = toMarkdown(r);
  assert.match(md, /\| POST \| `\/api\/internal\/rebuild` \| 200 \| 50 \| 25\.00% \| [^|]*\| not in the spec \|/);
  assert.equal(JSON.parse(toJson(r)).serverErrors[0].undocumented, true);
  // a steady undocumented 5xx is not a "recent spike"
  const days = ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04'];
  const win = computeWindows(days.map((day) => ({ ...row('POST', '/api/internal/rebuild', 200, { 200: 150, 502: 50 }), day })), SHOP, { now: Date.parse('2026-03-20') });
  assert.equal(win.spikes.length, 0);
});

test('mcp analyze_usage without spec: traffic only; errorCount applies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-v060-mcp-'));
  writeFileSync(join(dir, 'u.csv'), NOSPEC_CSV);
  const p = spawn(process.execPath, [BIN, 'mcp'], { cwd: dir, env: { ...process.env, API_DEAD_ENDS_NO_NODE_NOTE: '1' } });
  let buf = '';
  const out = [];
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7, words: 'fold' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7, errorShare: 5 } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7, e2e: true } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/list' }];
  p.stdin.end(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
  await new Promise((r) => p.on('close', r));
  const res = Object.fromEntries(out.map((m) => [m.id, m.result ?? { protocolError: m.error }]));
  const a = res[1].structuredContent.data;
  assert.equal(a.trafficOnly, true);
  for (const k of ['shadow', 'shadowRequests', 'deprecated_in_use', 'not_seen']) assert.equal(k in a.totals, false, `totals.${k} left out without a spec`);
  assert.equal('note' in a, false, 'no not_seen note without a spec');
  for (const k of ['notSeen', 'shadow', 'deprecatedInUse', 'possiblyUndocumented']) assert.equal(k in a, false, `${k} left out, not empty`);
  assert.equal(a.serverErrors.length, 1);
  assert.ok(res[2].protocolError || res[2].isError, 'unknown argument refused');
  assert.equal(res[3].isError, true);
  const tool = res[4].tools.find((t) => t.name === 'analyze_usage');
  assert.equal(tool.inputSchema.properties.errorCount.type, 'integer');
  assert.match(tool.inputSchema.properties.spec.description, /Optional/);
});

// ---------- 6. hours vs minutes ----------

test('burstOf: one hour holds the 5xx and the next hour is quiet → burst; a rising trend or the last hour → not', () => {
  const h = (m) => Array.from({ length: 12 }, (_, i) => m[i] || 0);
  assert.deepEqual(burstOf(h({ 9: 120, 10: 3 }), 11), { burst: true, burstHour: 9 });
  assert.equal(burstOf(h({ 9: 40, 10: 45, 11: 50 }), 11).burst, false, 'a trend');
  assert.equal(burstOf(h({ 11: 120 }), 11).burst, false, 'the last full hour: no hour after it yet');
  assert.equal(burstOf(h({ 9: 120, 10: 30 }), 11).burst, false, 'the next hour is not quiet');
  assert.equal(burstOf(h({ 9: 6 }), 11).burst, false, 'too few');
});

test('peakWindow: the busiest few minutes of an errors.json timeline; malformed input is ignored', () => {
  const tl = { stepMinutes: 1, points: [['2026-03-10T08:02', 2], ['2026-03-10T09:14', 61], ['2026-03-10T09:15', 25], ['2026-03-10T10:40', 12]] };
  const w = peakWindow(tl);
  assert.deepEqual(w, { from: '2026-03-10 09:14', to: '2026-03-10 09:16', n: 86, total: 100, share: 0.86 });
  assert.equal(peakText(w), '86% of 5xx between 09:14 and 09:16 UTC (2026-03-10)');
  assert.equal(peakText(peakWindow({ stepMinutes: 1, points: [['2026-03-10T08:00', 10], ['2026-03-10T09:00', 10], ['2026-03-10T10:00', 10]] })), '', 'spread out: nothing to say');
  for (const bad of [null, {}, { stepMinutes: 'x', points: [] }, { stepMinutes: 1, points: 'x' }, { stepMinutes: 1, points: [['<b>', 50], [1, 2], ['2026-03-10T09:14', 'NaN']] }]) assert.equal(peakWindow(bad), null);
});

test('report: "First hour with a jump", a burst label and the minutes from error texts', () => {
  const spec = loadSpec({ paths: { '/api/orders': { post: {} } } });
  const rows = [];
  for (const day of ['2026-03-08', '2026-03-09', '2026-03-10']) for (let h = 0; h < 12; h++) {
    const today = day === '2026-03-10';
    const e5 = today && h === 9 ? 100 : today && h === 10 ? 2 : 0;
    rows.push({ method: 'POST', path: '/api/orders', calls: 1000, first_seen: '', last_seen: '', status: new Map([['201', 1000 - e5], ...(e5 ? [['503', e5]] : [])]), hour: `${day}T${String(h).padStart(2, '0')}` });
  }
  const ch = computeChanges(rows, spec, { now: Date.parse('2026-03-10T12:10:00Z') });
  const x = ch.errorsUp[0];
  assert.equal(x.burst, true);
  assert.equal(x.burstHour, 9);
  const errors = { note: 'n', endpoints: [{ method: 'POST', path: '/api/orders', errors5xx: 102, messages: [], timeline: { stepMinutes: 1, points: [['2026-03-10T09:14', 61], ['2026-03-10T09:15', 25], ['2026-03-10T10:40', 2]] } }],
    doubleRecords: { window: 'last 1 h', records5xx: 64, traces: 32, ratio: 2, doubled: true } };
  const r = classify(rows.map((q) => ({ ...q, hour: undefined })), spec, { days: 3 });
  const md = toMarkdown(r, { changes: ch, errors });
  assert.match(md, /\| Method \| Path \| 5xx today \| Before \(avg\) \| First hour with a jump \| Shape \| Calls change \|/);
  assert.match(md, /burst in one hour, not a trend \(09:00 UTC\); 98% of 5xx between 09:14 and 09:16 UTC \(2026-03-10\)/);
  assert.match(md, /### POST `\/api\/orders` — 102 × 5xx\n\n98% of 5xx between 09:14 and 09:16 UTC/);
  assert.match(md, /\*\*Two records per failed request\?\*\* In the last hour before the export, 64 5xx records carried 32 distinct trace ids/);
  assert.doesNotMatch(md, /\| Started \|/);
  const html = toHtml(r, { changes: ch, errors });
  assert.ok(html.includes('"minutes":"98% of 5xx between 09:14 and 09:16 UTC (2026-03-10)"'));
  assert.ok(html.includes('"peak":"98% of 5xx'));
  assert.ok(!html.includes('"timeline"'), 'the page gets text, not the raw timeline');
  assert.ok(html.includes('"burst":"burst in one hour, not a trend"') && html.includes('"firstJump":"First hour with a jump"'));
});

test('cli report without --spec: route names stay apart; a position with many words (slugs) is still folded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-v060-'));
  const routes = ['orders', 'carts', 'users', 'products', 'invoices'].map((w) => `GET,/api/${w},100,200:100`);
  const slugs = Array.from({ length: 25 }, (_, i) => `GET,/shop/brand-${String.fromCharCode(97 + i)}x/items,3,200:3`);
  writeFileSync(join(dir, 'u.csv'), ['method,path,calls,status', ...routes, ...slugs].join('\n') + '\n');
  const r = cli('report', '--usage', join(dir, 'u.csv'), '--days', '7', '--json');
  assert.equal(r.status, 0, r.stderr);
  const paths = JSON.parse(r.stdout).endpoints.map((e) => e.path);
  for (const w of ['orders', 'carts', 'users', 'products', 'invoices']) assert.ok(paths.includes(`/api/${w}`), w);
  assert.ok(paths.includes('/shop/{word}/items'), paths.join(' '));
});
