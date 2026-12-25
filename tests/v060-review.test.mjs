// 0.6.0 review fixes: duration units, twin records with --access-filter, 5xx counts in error texts, reports without
// a spec, report details. Synthetic data only (invented paths, trace ids and messages).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { collectErrors } from '../src/adapters/errortexts.mjs';
import { collectVlErrors, fetchVictoriaLogs } from '../src/adapters/vlogs.mjs';
import { buildQuery, queryText } from '../src/adapters/elasticsearch.mjs';
import { pickKibanaDuration } from '../src/adapters/kibana.mjs';
import { guessUnit, knownUnit } from '../src/duration.mjs';

const BIN = new URL('../bin/api-dead-ends.mjs', import.meta.url).pathname;
/** run the CLI without blocking the event loop (a fake server may run in this process) */
const run = (args, opt = {}) => new Promise((res) => {
  const p = spawn(process.execPath, [BIN, ...args], { cwd: opt.cwd, env: { ...process.env, API_DEAD_ENDS_NO_NODE_NOTE: '1', ...(opt.env || {}) } });
  let stdout = '', stderr = '';
  p.stdout.on('data', (d) => { stdout += d; });
  p.stderr.on('data', (d) => { stderr += d; });
  if (opt.input != null) p.stdin.end(opt.input); else p.stdin.end();
  p.on('close', (status) => res({ status, stdout, stderr }));
});

const T1 = '4bf92f3577b34da6a3ce929d0e0e4736', T2 = '00f067aa0ba902b74bf92f3577b34da6';
const ES = { methodField: 'method', pathField: 'path', statusField: 'status', timeField: '@timestamp', traceField: 'trace_id', errorField: 'error.message', rawPath: true };

// ---------- duration units ----------

test('Elasticsearch: the duration unit comes from --duration-unit, else from the field name, else ms', () => {
  const ranges = (o) => buildQuery(o).aggs.ep.aggs.dur.range.ranges;
  assert.equal(knownUnit('event.duration'), 'ns');
  assert.equal(knownUnit('latency'), null);
  assert.equal(ranges({ durationField: 'event.duration' })[0].to, 0.1 * 1e9, 'event.duration is in nanoseconds');
  assert.equal(ranges({ durationField: 'transaction.duration.us' })[0].to, 0.1 * 1e6);
  assert.equal(ranges({ durationField: 'event.duration', durationUnit: 'ms' })[0].to, 100, 'the flag wins');
  assert.equal(ranges({ durationField: 'latency' })[0].to, 100, 'unknown name: ms');
  assert.match(queryText({ durationField: 'event.duration' }), /# Duration buckets: event\.duration read in ns \(from the field name\)/);
  assert.match(queryText({ durationField: 'latency' }), /read in ms \(default; pass --duration-unit/);
});

test('guessUnit: a median of 0.5–100 needs the largest value; ambiguous → null', () => {
  assert.equal(guessUnit(20.4, 21.2), 's', 'seconds: most requests wait for a 20 s timeout');
  assert.equal(guessUnit(40, 30000), 'ms', 'milliseconds: the slowest request took 30 s');
  assert.equal(guessUnit(20, null), null, 'no maximum: do not guess');
  assert.equal(guessUnit(20, 800), null, '600–1000: either');
  assert.equal(guessUnit(0.2, null), 's');
  assert.equal(guessUnit(180, null), 'ms');
  assert.equal(guessUnit(null, 5), null);
});

test('Kibana: a seconds field with 20 s timeouts is read in seconds; an unclear one is left out with a message', async () => {
  const numeric = new Set(['latency']);
  const base = { svcField: 'service.name', timeField: '@timestamp', numeric, cnt: new Map([['latency', 90]]), o: { service: 's' } };
  const fake = (p50, mx) => async (b) => { assert.ok(b.aggs.mx.max, 'asks for the maximum too'); return { aggregations: { p: { values: { '50.0': p50 } }, mx: { value: mx } } }; };
  assert.deepEqual(await pickKibanaDuration(fake(20.1, 20.9), base), { field: 'latency', unit: 's', guessed: true });
  assert.deepEqual(await pickKibanaDuration(fake(35, 42000), base), { field: 'latency', unit: 'ms', guessed: true });
  const logs = [];
  assert.equal(await pickKibanaDuration(fake(20, 800), { ...base, log: (m) => logs.push(m) }), null);
  assert.match(logs.join('\n'), /cannot tell the unit of latency .*median 20, max 800.*--duration-unit/);
  assert.equal(await pickKibanaDuration(async () => { throw new Error('x'); }, { ...base, log: () => {} }), null, 'stats failed: no guess');
});

test('fetch victorialogs: an unclear unit → no dur columns and a message; seconds with timeouts → buckets in s', async () => {
  const NOW = Date.parse('2026-03-10T12:30:00Z');
  const fake = (p50, mx, calls) => async (path, params) => {
    calls.push(params.query || '');
    if (path.endsWith('field_names')) return JSON.stringify({ values: ['method', 'path', 'status', 'latency'].map((value) => ({ value, hits: 9 })) });
    if (params.query.includes('quantile(0.5')) return JSON.stringify({ p50: String(p50), mx: String(mx) }) + '\n';
    if (params.query.includes('count() calls')) return JSON.stringify({ method: 'GET', path: '/api/reports', status: '504', calls: '3', d6: '3', d7: '0' }) + '\n';
    return '';
  };
  const logs = [], c1 = [];
  const r = await fetchVictoriaLogs(fake(20, 800, c1), { days: 1, now: NOW, log: (m) => logs.push(m) });
  assert.equal(r.duration, undefined);
  assert.equal(r.rows[0].dur, undefined);
  assert.ok(c1.some((q) => q.includes('max(latency) mx')));
  assert.match(logs.join('\n'), /cannot tell the unit of latency.*--duration-unit/);
  const c2 = [];
  const r2 = await fetchVictoriaLogs(fake(20.2, 21, c2), { days: 1, now: NOW, log: () => {} });
  assert.deepEqual(r2.duration, { field: 'latency', unit: 's', guessed: true });
  assert.ok(c2.some((q) => q.includes('count() if (latency:>=10 latency:<20) d6')), 'bucket bounds in seconds');
});

/** a tiny Elasticsearch: answers the stats query and an empty composite page; records every body */
async function fakeEs(stats) {
  const bodies = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      const body = JSON.parse(b);
      bodies.push(body);
      res.setHeader('content-type', 'application/json');
      if (body.aggs?.mx) res.end(JSON.stringify({ aggregations: { p: { values: { '50.0': stats[0] } }, mx: { value: stats[1] } } }));
      else res.end(JSON.stringify({ aggregations: { ep: { buckets: [] } } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}`, bodies, close: () => new Promise((r) => srv.close(r)) };
}

test('fetch elasticsearch: prints the duration unit it uses (flag, field name or values) and asks when unclear', async () => {
  const es = await fakeEs([20.3, 21]);
  try {
    const a = await run(['fetch', 'elasticsearch', '--url', es.url, '--index', 'logs', '--days', '1', '--duration-field', 'event.duration']);
    assert.equal(a.status, 0, a.stderr);
    assert.match(a.stderr, /Duration: event\.duration in ns \(from the field name/);
    assert.equal(es.bodies.find((b) => b.aggs?.ep).aggs.ep.aggs.dur.range.ranges[0].to, 1e8);
    es.bodies.length = 0;
    const b = await run(['fetch', 'elasticsearch', '--url', es.url, '--index', 'logs', '--days', '1', '--duration-field', 'latency']);
    assert.match(b.stderr, /Duration: latency in s \(guessed from the values/);
    assert.equal(es.bodies.find((x) => x.aggs?.ep).aggs.ep.aggs.dur.range.ranges[0].to, 0.1);
  } finally { await es.close(); }
  const es2 = await fakeEs([20, 800]);
  try {
    const c = await run(['fetch', 'elasticsearch', '--url', es2.url, '--index', 'logs', '--days', '1', '--duration-field', 'latency']);
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stderr, /cannot tell the unit of latency/);
    assert.equal(es2.bodies.find((x) => x.aggs?.ep).aggs.ep.aggs.dur, undefined, 'no buckets in an unknown unit');
  } finally { await es2.close(); }
});

// ---------- error texts: twins with --access-filter, 5xx counts, timeline ----------

/** fake Elasticsearch for collectErrors: one endpoint, T1 plain, T2 twin (unless twin: false) */
function esErr(bodies, { twin = true, k = 1, kMissing = false, tl } = {}) {
  return async (b) => {
    bodies.push(b);
    if (b.aggs.ep) return { aggregations: { ep: { buckets: [{ key: '/api/reports/{id}', doc_count: 8, m: { buckets: [{ key: 'GET' }] },
      t: { buckets: [{ key: T1 }, { key: T2 }] }, u: { value: 4 }, nt: { doc_count: 0 },
      tl: { buckets: tl || [{ key: Date.parse('2026-03-10T09:14:00Z'), key_as_string: '2026-03-10T10:14:00.000+01:00', doc_count: 8 }] } }] } } };
    if (b.aggs.d) return { aggregations: { d: { buckets: twin ? [{ key: T2, doc_count: 2, p: { value: 1 }, s: { value: 1 }, t0: { value: 1000 }, t1: { value: 1500 }, ...(kMissing ? {} : { k: { doc_count: k } }) }] : [] } } };
    return { aggregations: { msg: { buckets: [{ key: 'report store timeout', doc_count: 2, first: { value_as_string: '2026-03-10T09:14:05Z' }, ex: { hits: { hits: [{ _source: { trace_id: T2 } }] } } }] } } };
  };
}

test('--errors (Elasticsearch): with --access-filter the twin clause leaves the access record out', async () => {
  const bodies = [];
  await collectErrors(esErr(bodies), { ...ES, accessFilter: 'message.keyword:"Request"' });
  const tw = bodies.find((b) => b.aggs.msg).query.bool.should.find((c) => JSON.stringify(c).includes(T2) && !JSON.stringify(c).includes(T1));
  assert.deepEqual(tw.bool.must_not, [{ term: { 'message.keyword': 'Request' } }]);
});

test('--errors (Elasticsearch): a twin without the access-filter count is treated as reused (fails closed)', async () => {
  const bodies = [];
  await collectErrors(esErr(bodies, { kMissing: true }), { ...ES, accessFilter: 'message.keyword:"Request"' });
  assert.ok(!JSON.stringify(bodies.find((b) => b.aggs.msg).query).includes(T2));
});

test('--errors (Elasticsearch): timeline from the epoch key, not key_as_string (other time zone)', async () => {
  const r = await collectErrors(esErr([]), { ...ES });
  assert.deepEqual(r.endpoints[0].timeline.points, [['2026-03-10T09:14', 8]]);
  const r2 = await collectErrors(esErr([], { tl: [{ key_as_string: '2026-03-10T09:20:00.000Z', doc_count: 1 }] }), { ...ES });
  assert.deepEqual(r2.endpoints[0].timeline.points, [['2026-03-10T09:20', 1]], 'no numeric key: the string is used');
});

test('--errors: 5xx = distinct trace ids only for doubled records without --access-filter; records5xx kept', async () => {
  const plain = await collectErrors(esErr([], { twin: false }), { ...ES });
  assert.equal(plain.endpoints[0].errors5xx, 8, 'no twins, no doubling: every 5xx record is a request (retries share a trace id)');
  assert.match(plain.note, /5xx = 5xx records/);
  const doubled = await collectErrors(esErr([], { twin: false }), { ...ES, doubled: true });
  assert.equal(doubled.endpoints[0].errors5xx, 4);
  assert.match(doubled.note, /5xx = distinct trace ids/);
  const twin = await collectErrors(esErr([]), { ...ES });
  assert.equal(twin.endpoints[0].errors5xx, 4);
  const filtered = await collectErrors(esErr([]), { ...ES, accessFilter: 'message.keyword:"Request"', doubled: true });
  assert.equal(filtered.endpoints[0].errors5xx, 8, '--access-filter already keeps one record per request');
  assert.equal(filtered.endpoints[0].records5xx, 8);
});

/** fake VictoriaLogs for collectVlErrors: T1 plain, T2 twin unless twin: false */
function vlErr(calls, { twin = true } = {}) {
  return async (path, params) => {
    calls.push({ path, ...params });
    if (path.endsWith('field_names')) return JSON.stringify({ values: [{ value: 'level', hits: 9 }] });
    const q = params.query;
    if (q.includes('count() e5')) return JSON.stringify({ method: 'GET', path: '/api/reports/{id}', e5: '8', e5u: '4', traces: JSON.stringify([T1, T2]) }) + '\n';
    if (q.includes('filter n:>1')) return twin ? JSON.stringify({ trace_id: T2, n: '2', k: '1', np: '1', ns: '1', t0: '2026-03-10T09:14:01Z', t1: '2026-03-10T09:14:02Z' }) + '\n' : '';
    if (q.startsWith('trace_id:in(')) return JSON.stringify({ _msg: 'report store timeout', n: '2', first: '2026-03-10T09:14:05Z', ex: JSON.stringify([T2]) }) + '\n';
    return '';
  };
}
const VL = { methodField: 'method', pathField: 'path', statusField: 'status', traceField: 'trace_id', errorField: '_msg', base: 'container_name:"gateway"', hours: 24, now: Date.parse('2026-03-10T12:00:00Z') };

test('--errors (VictoriaLogs): with --access-filter the twin part leaves the access record out; 5xx count rule', async () => {
  const calls = [];
  const r = await collectVlErrors(vlErr(calls), { ...VL, base: 'container_name:"gateway" (kind:access)', scope: 'container_name:"gateway"', kept: '(kind:access)', accessFilter: 'kind:access' });
  const q = calls.find((c) => c.query?.startsWith('trace_id:in(')).query;
  assert.ok(q.includes(`(-status:* or (trace_id:in("${T2}") -(kind:access)))`), q);
  assert.equal(r.endpoints[0].errors5xx, 8, 'access filter: records are requests');
  const c2 = [];
  const r2 = await collectVlErrors(vlErr(c2), { ...VL });
  assert.ok(c2.find((c) => c.query?.startsWith('trace_id:in(')).query.includes(`(-status:* or trace_id:in("${T2}"))`), 'unchanged without a filter');
  assert.equal(r2.endpoints[0].errors5xx, 4, 'twins: distinct trace ids');
  const r3 = await collectVlErrors(vlErr([], { twin: false }), { ...VL });
  assert.equal(r3.endpoints[0].errors5xx, 8, 'no twins, no doubling');
  const r4 = await collectVlErrors(vlErr([], { twin: false }), { ...VL, doubled: true });
  assert.equal(r4.endpoints[0].errors5xx, 4);
  assert.equal(r4.endpoints[0].records5xx, 8);
});
