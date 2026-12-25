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
import { errorsAllowList } from '../src/envelope.mjs';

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
  assert.deepEqual(plain.basis, { distinct5xx: false, doubled: false, doubleCheck: false, accessFilter: false, level: plain.basis.level, ...(plain.basis.levelField ? { levelField: plain.basis.levelField } : {}), tracesPerEndpoint: 300, hours: plain.basis.hours });
  assert.ok(Number.isInteger(plain.basis.hours) && plain.basis.hours >= 1);
  const doubled = await collectErrors(esErr([], { twin: false }), { ...ES, doubled: true });
  assert.equal(doubled.endpoints[0].errors5xx, 4);
  assert.match(doubled.note, /5xx = distinct trace ids/);
  assert.equal(doubled.basis.distinct5xx, true);
  assert.equal(doubled.basis.doubled, false, 'no twins seen');
  assert.equal(doubled.basis.doubleCheck, true, 'the double-record check fired');
  const twin = await collectErrors(esErr([]), { ...ES });
  assert.equal(twin.endpoints[0].errors5xx, 4);
  const filtered = await collectErrors(esErr([]), { ...ES, accessFilter: 'message.keyword:"Request"', doubled: true });
  assert.equal(filtered.endpoints[0].errors5xx, 8, 'with --access-filter the 5xx records are counted');
  assert.equal(filtered.endpoints[0].records5xx, 8);
  assert.equal(filtered.basis.accessFilter, true);
  assert.equal(filtered.basis.doubleCheck, true);
  // the check fired although the filter was set: the note must not promise one record per request
  const fnote = errorsAllowList(filtered).note;
  assert.doesNotMatch(fnote, /one per request/);
  assert.match(fnote, /double-record check still saw about two records per request, so these counts and the Server errors table may be about doubled — check the filter/);
  const ok = await collectErrors(esErr([]), { ...ES, accessFilter: 'message.keyword:"Request"' });
  assert.match(errorsAllowList(ok).note, /5xx records that pass --access-filter \(one per request\)/);
  assert.equal(filtered.basis.distinct5xx, false);
  assert.equal(twin.basis.doubled, true, 'twins: records are doubled');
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
  assert.equal(r4.basis.distinct5xx, true);
  assert.equal(r.basis.accessFilter, true);
  assert.equal(r2.basis.doubled, true);
  assert.equal(r3.basis.doubled, false);
});

// ---------- reports without a spec, CLI flags, Node note ----------

import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify } from '../src/classify.mjs';
import { specFromTraffic } from '../src/traffic.mjs';
import { parseUsage } from '../src/usage.mjs';
import { toMarkdown } from '../src/report.mjs';
import { nodeSecurityStatus, wantsNodeNote } from '../src/nodecheck.mjs';

/** MCP tools/call over stdio; returns { id: result } */
async function mcp(cwd, calls) {
  const p = spawn(process.execPath, [BIN, 'mcp'], { cwd, env: { ...process.env, API_DEAD_ENDS_NO_NODE_NOTE: '1' } });
  let buf = '';
  const out = [];
  p.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { out.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    ...calls.map((c, i) => (c.method ? { jsonrpc: '2.0', id: i + 1, ...c } : { jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: c }))];
  p.stdin.end(msgs.map((m) => JSON.stringify(m)).join('\n') + '\n');
  await new Promise((r) => p.on('close', r));
  return Object.fromEntries(out.map((m) => [m.id, m.result ?? { protocolError: m.error }]));
}

const ROUTES_CSV = 'method,path,calls,status\n' + ['orders', 'carts', 'users', 'payments', 'invoices'].map((w, i) => `GET,/api/${w},${1000 + i},200:${995 + i}|500:5\nPOST,/api/${w},300,201:300`).join('\n') + '\n';

test('mcp without a spec: words stay hidden by default, with a note; nothing is "not seen"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rev-'));
  writeFileSync(join(dir, 'u.csv'), ROUTES_CSV);
  const res = await mcp(dir, [{ name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7 } }, { name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7, words: 'fold' } },
    { name: 'write_report', arguments: { usage: 'u.csv', days: 7, out: '.api-dead-ends/r' } }, { method: 'tools/list' }]);
  const hide = res[1].structuredContent.data;
  assert.equal(hide.trafficOnly, true);
  assert.match(hide.wordsNote, /different routes can merge.*words "fold" if the user agrees/);
  assert.ok(hide.serverErrors.every((e) => !/orders|carts|users|payments|invoices/.test(e.path)), 'no word leaves without consent');
  assert.equal('not_seen' in hide.totals, false);
  assert.equal(hide.totals.operations, 2, 'GET and POST /{word}/{word}: no phantom 0-call operation');
  const fold = res[2].structuredContent.data;
  assert.equal(fold.totals.operations, 10, 'fold keeps the routes apart');
  assert.equal(fold.serverErrors.length, 0);
  assert.equal(fold.errorsBelowThreshold.length, 5, '5xx of different routes stay apart');
  assert.match(fold.wordsNote, /20 or more different words/);
  assert.match(res[3].structuredContent.data.wordsNote, /different routes can merge/);
  const tools = res[4].tools;
  for (const n of ['analyze_usage', 'write_report']) assert.match(tools.find((t) => t.name === n).inputSchema.properties.spec.description, /different routes can merge.*words \\?"fold\\?" if the user agrees/, n);
  assert.match(tools.find((t) => t.name === 'write_report').inputSchema.properties.spec.description, /need the CLI/);
});

test('classify without a spec never says "not seen", even for an operation with no calls in the window', () => {
  const rows = parseUsage('method,path,calls,status\nGET,/api/a,10,200:10\nGET,/api/b,5,200:5\n');
  const spec = specFromTraffic(rows);
  const r = classify(rows.filter((x) => x.path === '/api/a'), spec, { days: 1 });
  assert.deepEqual(r.endpoints.map((e) => e.path), ['/api/a']);
  assert.equal('not_seen' in r.totals, false);
  assert.ok(!r.endpoints.some((e) => e.class === 'not_seen'));
});

test('cli report --json --data-only without a spec hides words by default; human reports fold', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rev-'));
  const slugs = ['north-bakery', 'blue-kiosk', 'tiny-garden', 'river-books', 'cozy-lamps'];
  writeFileSync(join(dir, 'u.csv'), 'method,path,calls,status\n' + slugs.map((s) => `GET,/api/shops/${s}/orders,200,200:150|500:50`).join('\n') + '\n');
  const a = await run(['report', '--usage', 'u.csv', '--days', '7', '--json', '--data-only'], { cwd: dir });
  assert.equal(a.status, 0, a.stderr);
  for (const s of slugs) assert.ok(!a.stdout.includes(s), s);
  assert.ok(a.stdout.includes('{word}'));
  assert.match(JSON.parse(a.stdout).data.wordsNote, /different routes can merge.*--words fold/, 'top of data, as in MCP; CLI spelling');
  assert.match(a.stderr, /no --spec.*Words in paths are hidden as \{word\}.*--words fold if you agree/);
  const b = await run(['report', '--usage', 'u.csv', '--days', '7'], { cwd: dir });
  assert.ok(b.stdout.includes('north-bakery'), 'fold: 5 words < 20, kept for the human report');
  assert.match(b.stderr, /20\+ different words: pass --words hide before sharing/);
});

test('without a spec at most 5,000 endpoints (5xx first) (CLI and MCP, also hourly; speed: see the CPU-time test)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rev-'));
  // two word positions per path, each word once: nothing folds
  const w = (i) => (i * 2654435761 >>> 0).toString(36).replace(/[0-9]/g, (c) => 'abcdefghij'[c]);
  let csv = 'method,path,calls,status\n';
  for (let i = 0; i < 20000; i++) csv += `GET,/api/x${w(i)}/y${w(i)},3,${i === 19999 ? '500:3' : '401:3'}\n`;
  writeFileSync(join(dir, 'u.csv'), csv);
  let h = 'method,path,calls,status,day,hour\n';
  for (let d = 1; d <= 14; d++) for (let i = 0; i < 1500; i++) {
    const day = `2026-03-${String(d).padStart(2, '0')}`;
    h += `GET,/api/x${w(i + d * 977)}/y${w(i + d * 977)},3,401:3,${day},${day}T${String(i % 24).padStart(2, '0')}\n`;
  }
  writeFileSync(join(dir, 'h.csv'), h);
  const a = await run(['report', '--usage', 'u.csv', '--days', '7', '--out', 'rep'], { cwd: dir });
  assert.equal(a.status, 0, a.stderr);
  assert.match(a.stderr, /5,000 endpoints from the usage table \(15,000 endpoints \(45,000 requests\) left out/);
  const j = JSON.parse(readFileSync(join(dir, 'rep', 'report.json'), 'utf8'));
  assert.equal(j.api.omittedEndpoints, 15000);
  assert.equal(j.totals.operations, 5000);
  assert.equal(j.errorsBelow.length + j.serverErrors.length, 1, 'the endpoint with 5xx is kept');
  assert.equal(j.api.omittedRequests, 45000);
  assert.equal(j.totals.requests, 60000, 'the requests of the endpoints left out still count');
  const md = readFileSync(join(dir, 'rep', 'report.md'), 'utf8');
  assert.match(md, /- 60,000 requests in 20,000 method\+path pairs \(5,000 endpoints; 15,000 endpoints, 45,000 requests left out\)/);
  assert.match(md, /15,000 endpoints \(45,000 requests\) left out/);
  assert.match(a.stderr, /5,000 endpoints \(traffic only, no spec\), 15,000 endpoints \(45,000 requests\) left out: server errors 0 \(\+1 below threshold\)/, 'terminal summary');
  const hr = await run(['report', '--usage', 'h.csv', '--out', 'rep-h'], { cwd: dir });
  assert.equal(hr.status, 0, hr.stderr);
  const res = await mcp(dir, [{ name: 'analyze_usage', arguments: { usage: 'u.csv', days: 7, words: 'fold' } }, { name: 'analyze_usage', arguments: { usage: 'h.csv', words: 'fold' } }]);
  assert.equal(res[1].structuredContent.data.omittedEndpoints, 15000);
  assert.equal(res[1].structuredContent.data.omittedRequests, 45000);
  assert.equal(res[1].structuredContent.data.totals.requests, 60000);
  assert.ok(res[2].structuredContent.data.totals);
});

test('cli --error-count: whole numbers only, negative values get the range message, checked before any note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rev-'));
  writeFileSync(join(dir, 'u.csv'), ROUTES_CSV);
  for (const x of ['-5', '2.5', '0', 'x']) {
    const r = await run(['report', '--usage', 'u.csv', '--error-count', x], { cwd: dir });
    assert.equal(r.status, 2, x);
    assert.match(r.stderr, /--error-count must be a whole number between 1 and 1000000000000/, x);
    assert.doesNotMatch(r.stderr, /no --spec|ambiguous/, x);
  }
  const neg = await run(['report', '--usage', 'u.csv', '--rare', '-3'], { cwd: dir });
  assert.match(neg.stderr, /--rare must be a number between 1/);
});

test('Node check: 26 before 26.15.1 misses CVE-2026-143945; the note covers commands that parse files', () => {
  assert.equal(nodeSecurityStatus('26.15.0'), 'old');
  assert.equal(nodeSecurityStatus('26.15.1'), '');
  assert.equal(nodeSecurityStatus('24.24.0'), '');
  assert.equal(nodeSecurityStatus('22.24.0'), '');
  assert.equal(nodeSecurityStatus('25.9.0'), 'eol');
  assert.equal(nodeSecurityStatus('26.15.1-rc.1'), 'old', 'a pre-release counts as old');
  assert.equal(nodeSecurityStatus('v26.15.1'), '');
  assert.equal(nodeSecurityStatus('20.0.0-nightly'), 'eol');
  for (const [c, s] of [['report'], ['convert'], ['spec', 'from-routes'], ['logging-probe', 'verify'], ['logging-probe', 'send'], ['fetch', 'kibana'], ['probe']]) assert.equal(wantsNodeNote(c, s), true, c);
  for (const c of ['coverage', 'query', 'detect', 'init', 'logging-check']) assert.equal(wantsNodeNote(c), true, c);
  for (const c of ['mcp', undefined]) assert.equal(wantsNodeNote(c), false, String(c));
  assert.equal(wantsNodeNote('logging-probe', 'plan'), false);
});

test('report.md: a backslash in error texts cannot undo the escaping (no link from log text)', () => {
  const rows = parseUsage('method,path,calls,status\nGET,/api/a,100,200:50|500:50\n');
  const r = classify(rows, specFromTraffic(rows), { days: 1 });
  const md = toMarkdown(r, { errors: { note: 'n \\[x\\](https://evil.example)', endpoints: [{ method: 'GET', path: '/api/a', errors5xx: 50, messages: [{ text: '\\[x\\](https://evil.example)', count: 3, firstSeen: '', trace: '' }] }] } });
  assert.ok(md.includes('\\\\\\[x\\\\\\](https://evil.example)'), 'every backslash and bracket escaped');
  assert.doesNotMatch(md, /(^|[^\\])\\\[x/m);
});

// ---------- report details ----------

import { toTerminal } from '../src/report.mjs';
import { toHtml } from '../src/html.mjs';
import { loadSpec } from '../src/spec.mjs';

const SPEC = loadSpec({ openapi: '3.0.0', info: { title: 'Shop', version: '1' }, paths: { '/api/orders': { get: {} }, '/api/orders/{id}': { get: {} }, '/api/carts': { get: {} } } });
const durRow = (method, path, calls, status, dur5xx) => ({ method, path, calls, status: new Map(Object.entries(status).map(([k, v]) => [k, v])), ...(dur5xx ? { dur5xx: new Map(Object.entries(dur5xx)) } : {}) });

test('"5xx took": "n of N measured" below 90% coverage, the p10–p90 meaning is explained', () => {
  const r = classify([durRow('GET', '/api/orders', 1000, { 200: 900, 504: 100 }, { 30: 40 }), durRow('GET', '/api/carts', 500, { 200: 480, 500: 20 }, { 0.5: 19 })], SPEC, { days: 1 });
  const md = toMarkdown(r);
  assert.match(md, /\| GET \| `\/api\/orders` \|[^\n]*20–30 s \(40 of 100 measured\) — looks like a timeout/);
  assert.doesNotMatch(md, /19 of 20 measured/, '95% measured: no note');
  assert.match(md, /10th to the 90th percentile/);
  const html = toHtml(r, {});
  assert.ok(html.includes('10th to the 90th percentile') && html.includes("' ' + S.measured + ')'"));
});

test('report.html: the "5xx took" column only when some row has durations', () => {
  const html = toHtml(classify([durRow('GET', '/api/orders', 1000, { 200: 900, 500: 100 })], SPEC, { days: 1 }), {});
  assert.ok(html.includes('const hasTook = l.e5.some((e) => e.tk)') && html.includes('hasTook ? S.took : null'));
});

test('terminal: 5xx that look like a timeout are named below the threshold too; HTML "Look at first" lists them', () => {
  const r = classify([durRow('GET', '/api/orders', 100000, { 200: 99950, 504: 50 }, { 30: 50 })], SPEC, { days: 1 });
  assert.equal(r.serverErrors.length, 0);
  const t = toTerminal(r);
  assert.match(t, /Below the threshold, 5xx that look like a timeout: 1\n {2}GET {4}\/api\/orders .*took 20–30 s/);
  const html = toHtml(r, {});
  assert.ok(html.includes("!over.has(e.m + ' ' + e.p) && e.tk && e.tk.timeout"));
});

test('error texts: the heading shows the spec operation and the logged path', () => {
  const r = classify([durRow('GET', '/api/orders/{id}', 100, { 200: 50, 500: 50 })], SPEC, { days: 1 });
  const errors = { note: '', endpoints: [{ method: 'GET', path: '/api/orders/ab12', op: '/api/orders/{id}', errors5xx: 50, messages: [] }] };
  assert.match(toMarkdown(r, { errors }), /### GET `\/api\/orders\/\{id\}` \(logged as `\/api\/orders\/ab12`\) — 50 × 5xx/);
  assert.ok(toHtml(r, { errors }).includes("' (' + S.loggedAs + ' ' + e.path + ')'"));
});

test('report.html: accessible names with counts, wrapping tabs, focusable scroll regions, aligned headers', () => {
  const html = toHtml(classify([durRow('GET', '/api/orders', 10, { 200: 10 })], SPEC, { days: 1 }), {});
  const css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css, /\.tabs\{display:flex;flex-wrap:wrap/);
  assert.doesNotMatch(css.match(/\.tabs\{[^}]*\}/)[0], /overflow-x/);
  assert.match(css, /th\.n\{text-align:right\}/);
  assert.match(css, /\.card p\{margin:0;padding:9px 13px\}/);
  for (const s of ["'aria-label': S[k] + ', ' + c[0]", "'aria-hidden': 'true' }, c[0])", "el('span', { class: 'k', style: 'display:block' }, k), el('span', { class: 'sr' }, ', ')", "scrollIntoView({ block: 'nearest', inline: 'nearest' })", "querySelectorAll('.tw')", "c.setAttribute('role', 'region')", "c.setAttribute('tabindex', '0')"]) assert.ok(html.includes(s), s);
  assert.ok(!html.includes("class: 'cnt ' + c[1] }"), 'no "cnt " class with a trailing space');
});

test('report without a spec: summary counts pairs like the spec report, noise set aside in the same sentence; the traffic-only sentence is not repeated in the footer', () => {
  const rows = parseUsage('method,path,calls,status\nGET,/api/a,100,200:100\nPOST,/api/a,50,201:50\nOPTIONS,/api/a,30,204:30\n');
  const r = classify(rows, specFromTraffic(rows), { days: 1 });
  assert.match(toMarkdown(r), /- 180 requests in 3 method\+path pairs \(2 endpoints; 1 noise pair, 30 requests set aside\) in 1 day; 1 rare\./);
  assert.ok(!toHtml(r, {}).includes("' ' + S.notVerdict); //"), 'the footer does not repeat the not-called hint');
});

test('top-level --help: --out writes report.html too', async () => {
  assert.match((await run(['--help'])).stdout, /--out DIR\s+write report\.md, report\.json and report\.html there/);
});

test('--data-only hides words in error-text paths too (with and without a spec)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rev-'));
  const slugs = ['north-bakery', 'blue-kiosk', 'tiny-garden', 'river-books', 'cozy-lamps'];
  writeFileSync(join(dir, 'u.csv'), 'method,path,calls,status\n' + slugs.map((s) => `GET,/api/shops/${s}/orders,200,200:150|500:50`).join('\n') + '\n');
  writeFileSync(join(dir, 'e.json'), JSON.stringify({ note: 'n', endpoints: [{ method: 'GET', path: '/api/shops/north-bakery/orders', errors5xx: 50, messages: [{ text: 'x', count: 1 }] }] }));
  writeFileSync(join(dir, 's.json'), JSON.stringify({ openapi: '3.0.0', info: { title: 'S', version: '1' }, paths: { '/api/shops/{shop}/orders': { get: {} } } }));
  for (const extra of [[], ['--spec', 's.json']]) {
    const r = await run(['report', '--usage', 'u.csv', '--days', '7', '--json', '--data-only', '--errors', 'e.json', ...extra], { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!r.stdout.includes('north-bakery'), extra.join(' ') || 'no spec');
  }
});

test('speed without a spec: 20,000 distinct paths in < 3 s CPU, and close to linear (in process, CPU time, best of 2)', async () => {
  const { computeWindows } = await import('../src/windows.mjs');
  const { computeChanges } = await import('../src/changes.mjs');
  const { foldWords } = await import('../src/words.mjs');
  const w = (i) => (i * 2654435761 >>> 0).toString(36).replace(/[0-9]/g, (c) => 'abcdefghij'[c]);
  const table = (n) => { let h = 'method,path,calls,status,day,hour\n'; for (let i = 0; i < n; i++) { const day = `2026-03-${String(1 + (i % 14)).padStart(2, '0')}`; h += `GET,/api/x${w(i)}/y${w(i)},3,${i % 97 ? '401:3' : '500:3'},${day},${day}T${String(i % 24).padStart(2, '0')}\n`; } return h; };
  const pipeline = (csv) => {
    const daily = foldWords(parseUsage(csv, { daily: true }), { ops: [], base: '' }, { mode: 'hide' }).rows;
    const hourly = foldWords(parseUsage(csv, { hourly: true }), { ops: [], base: '' }, { mode: 'hide' }).rows;
    const spec = specFromTraffic(daily);
    const win = computeWindows(daily, spec, { includeToday: true, words: 'hide' });
    computeChanges(hourly, spec);
    toMarkdown(win.windows.all, { spikes: win.spikes });
  };
  const cpu = (fn) => { let best = Infinity; for (let k = 0; k < 2; k++) { const c = process.cpuUsage(); fn(); const d = process.cpuUsage(c); best = Math.min(best, (d.user + d.system) / 1000); } return best; };
  const t5 = cpu(() => pipeline(table(5000))), t20 = cpu(() => pipeline(table(20000)));
  assert.ok(t20 < 3000, `20,000 paths: ${t20.toFixed(0)} ms CPU`);
  assert.ok(t20 < 8 * Math.max(t5, 20), `20,000: ${t20.toFixed(0)} ms vs 5,000: ${t5.toFixed(0)} ms (not linear)`);
});
