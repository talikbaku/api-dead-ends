// 0.6.0: logs with two records per failed request, double-record warning, request duration, reports without a spec,
// --error-count, hour vs minute granularity. Synthetic data only (invented paths, trace ids and messages).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { collectErrors, traceKind, keepPoints, timelineStep, doubleRecordWarning, checkDoubleRecords } from '../src/adapters/errortexts.mjs';
import { collectVlErrors, fetchVictoriaLogs } from '../src/adapters/vlogs.mjs';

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

import { classify, overThreshold, overByCount, ruleText } from '../src/classify.mjs';
import { loadSpec } from '../src/spec.mjs';
import { toMarkdown, toJson } from '../src/report.mjs';
import { toHtml } from '../src/html.mjs';
import { dataOnlyReport } from '../src/envelope.mjs';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
