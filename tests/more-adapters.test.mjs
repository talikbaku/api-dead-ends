import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prometheus, PROM_PRESETS } from '../src/adapters/others.mjs';
import { csv, splunk, datadogApm, splitResource, newrelic, dynatrace, athena, azureApim, accesslog, parseAccessLine } from '../src/adapters/more.mjs';
import { addRow } from '../src/usage.mjs';

// All responses are synthetic, shaped after vendor docs.
const day = (d) => Date.UTC(2026, 10, d) / 1000;

test('prometheus: query_range matrix → calls + first/last seen; presets', () => {
  const m = { data: { resultType: 'matrix', result: [
    { metric: { method: 'GET', uri: '/api/orders/{id}', status: '200' }, values: [[day(1), '0'], [day(2), '10.2'], [day(5), '4.9'], [day(6), '0.1']] },
    { metric: { method: 'GET', uri: '/api/dead', status: '200' }, values: [[day(1), '0'], [day(2), '0']] },
  ] } };
  const rows = prometheus.parse(JSON.stringify(m), { preset: 'spring' });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calls, 15);
  assert.equal(rows[0].first_seen, '2026-11-02T00:00:00.000Z');
  assert.equal(rows[0].last_seen, '2026-11-05T00:00:00.000Z');
  assert.match(prometheus.query({ preset: 'otel', service: 's' }), /http_server_request_duration_seconds_count\{service_name="s"\}/);
  assert.throws(() => prometheus.query({ preset: 'nope' }), /preset/);
  assert.ok(Object.keys(PROM_PRESETS).length >= 10);
  const span = { data: { result: [{ metric: { span_name: 'POST /pay', http_status_code: '201' }, value: [1, '7'] }] } };
  const r2 = prometheus.parse(JSON.stringify(span), { preset: 'spanmetrics' });
  assert.deepEqual([r2[0].method, r2[0].path], ['POST', '/pay']);
});

test('csv: aliases, --map, "GET /x" names, status forms, epoch times', () => {
  const t = 'http_method,uri_path,count,status,first_seen\nGET,/a/1,3,200,1793491200\nGET,/a/2,2,500,\n';
  const rows = csv.parse(t);
  assert.deepEqual(rows[0], { method: 'GET', path: '/a/1', calls: 3, first_seen: '2026-11-01T00:00:00.000Z', last_seen: '', status: '200:3' });
  const m = csv.parse('Verb,Where,N\nPOST,/b,4\n', { map: 'method=Verb,path=Where,calls=N' });
  assert.equal(m[0].calls, 4);
  assert.throws(() => csv.parse('x,y\n1,2'), /path/);
  assert.throws(() => csv.parse('a\n1', { map: 'path=zzz' }), /zzz/);
  assert.equal(csv.parse('name,calls,status\n"GET /c",5,200:4|500:1\n')[0].status, '200:4|500:1');
});

test('splunk: CSV and JSON exports', () => {
  assert.equal(splunk.parse('method,uri_path,status,calls\nGET,/s,200,9\n')[0].calls, 9);
  const j = '{"result":{"method":"GET","uri_path":"/j","status":"404","calls":"2"}}\n{"result":{"method":"PUT","uri_path":"/k","status":"200","calls":"1"}}';
  const rows = splunk.parse(j);
  assert.deepEqual(rows.map((r) => `${r.method} ${r.path} ${r.status}`), ['GET /j 404:2', 'PUT /k 200:1']);
});

test('datadog-apm: series with normalized resource names', () => {
  assert.deepEqual(splitResource('get_/api/v1/orders/_id_'), { method: 'GET', path: '/api/v1/orders/{id}' });
  assert.deepEqual(splitResource('GET /api/v1/orders/{order_id}'), { method: 'GET', path: '/api/v1/orders/{order_id}' });
  assert.deepEqual(splitResource('post_/api/transfer_fee'), { method: 'POST', path: '/api/transfer_fee' });
  const resp = { series: [
    { scope: 'resource_name:get_/api/x/_id_,http.status_code:200', pointlist: [[day(1) * 1000, 0], [day(3) * 1000, 12], [day(9) * 1000, 3]] },
    { scope: 'resource_name:get_/api/never,http.status_code:200', pointlist: [[day(1) * 1000, 0]] },
  ] };
  const rows = datadogApm.parse(JSON.stringify(resp));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].calls, 15);
  assert.equal(rows[0].last_seen, '2026-11-09T00:00:00.000Z');
  assert.match(datadogApm.query({ service: 'svc' }), /trace\.http\.request\.hits\{service:svc\} by \{resource_name,http\.status_code\}/);
});

test('datadog-apm: route parameters keep their name; Datadog-normalised ones become {id}', () => {
  assert.deepEqual(splitResource('GET /api/v1/categories/:slug'), { method: 'GET', path: '/api/v1/categories/{slug}' });
  assert.deepEqual(splitResource('get_/api/v1/categories/:slug/items'), { method: 'GET', path: '/api/v1/categories/{slug}/items' });
  assert.deepEqual(splitResource('GET /api/v1/orders/{id:int}'), { method: 'GET', path: '/api/v1/orders/{id}' });
  // tag normalisation drops a trailing "_": "{id}" at the end of the resource becomes "_id"
  assert.deepEqual(splitResource('get_/api/v1/orders/_id'), { method: 'GET', path: '/api/v1/orders/{id}' });
  assert.deepEqual(splitResource('get_/api/v1/customers/_id_/orders'), { method: 'GET', path: '/api/v1/customers/{id}/orders' });
  assert.deepEqual(splitResource('get_/_health'), { method: 'GET', path: '/_health' }); // a first segment stays literal
});

test('datadog-apm --hourly: query uses 1-hour buckets on whole hours, max 62 days', () => {
  const q = datadogApm.query({ service: 'orders-api', hourly: true, days: 7, metric: 'trace.http.server.request.hits' });
  assert.match(q, /sum:trace\.http\.server\.request\.hits\{service:orders-api\} by \{resource_name,http\.status_code\}\.as_count\(\)\.rollup\(sum, 3600\)/);
  assert.match(q, /from=\$\(\( \$\(date \+%s\) \/ 3600 \* 3600 - 7 \* 86400 \)\)/);
  assert.match(q, /convert datadog-apm datadog-apm\.json --hourly -o usage\.csv/);
  assert.match(datadogApm.query({ hourly: true }), / - 14 \* 86400 /); // default window for hourly
  assert.match(datadogApm.query({}), /rollup\(sum, 86400\)/); // daily stays the default
  assert.match(datadogApm.query({}), / - 90 \* 86400 /);
  assert.throws(() => datadogApm.query({ hourly: true, days: 63 }), /at most 62 days/);
});

test('datadog-apm --hourly: rollup(sum, 3600) response → one row per hour', async () => {
  const { readFileSync } = await import('node:fs');
  const text = readFileSync(new URL('./fixtures/datadog-apm.hourly.json', import.meta.url), 'utf8');
  const rows = datadogApm.parse(text, { hourly: true });
  assert.ok(rows.every((r) => r.hour && r.day === r.hour.slice(0, 10) && r.first_seen === `${r.hour}:00:00.000Z`));
  const acc = new Map();
  for (const r of rows) addRow(acc, r, { hourly: true });
  const got = [...acc.values()].map((r) => `${r.method} ${r.path} ${r.hour} ${r.calls} ${[...r.status].map(([c, n]) => `${c}:${n}`).join('|')}`).sort();
  assert.deepEqual(got, [
    'GET /api/v1/customers/{id}/orders 2026-11-02T09 7 200:7',
    'GET /api/v1/orders/{id} 2026-11-02T11 4 200:4',
    'GET /api/v1/orders/{order_id} 2026-11-02T09 40 200:40',
    'GET /api/v1/orders/{order_id} 2026-11-02T10 128 200:125|500:3',
    'POST /api/v1/orders 2026-11-02T10 12 201:12',
    'POST /api/v1/orders 2026-11-02T23 2 201:2',
  ]); // null and zero points are skipped; an endpoint with no calls gives no rows
  // the same response without --hourly still gives totals
  const tot = datadogApm.parse(text);
  assert.equal(tot.find((r) => r.path === '/api/v1/orders/{order_id}' && r.status === '200:165')?.last_seen, '2026-11-02T10:00:00.000Z');
});

test('datadog-apm --hourly: refuses daily (or widened) buckets instead of piling a day into hour 00', () => {
  const daily = { series: [{ scope: 'resource_name:get_/api/v1/orders,http.status_code:200', interval: 86400000, pointlist: [[day(1) * 1000, 5], [day(2) * 1000, 6]] }] };
  assert.throws(() => datadogApm.parse(JSON.stringify(daily), { hourly: true }), /needs 1-hour buckets, this response has 86400-second buckets/);
  const noInterval = { series: [{ scope: 'resource_name:get_/api/v1/orders,http.status_code:200', pointlist: [[day(1) * 1000, 5], [day(2) * 1000, 6]] }] };
  assert.throws(() => datadogApm.parse(JSON.stringify(noInterval), { hourly: true }), /1-hour buckets/);
  assert.equal(datadogApm.parse(JSON.stringify(daily), { daily: true }).length, 2);
});

test('datadog-apm: a trailing "_name" is folded only when it names an ID; spec literals are never folded', () => {
  // real routes that start with "_" stay literal (they used to turn into {id} and show up as "not called")
  assert.deepEqual(splitResource('get_/api/v1/_search'), { method: 'GET', path: '/api/v1/_search' });
  assert.deepEqual(splitResource('get_/api/_internal'), { method: 'GET', path: '/api/_internal' });
  assert.deepEqual(splitResource('post_/index/_bulk'), { method: 'POST', path: '/index/_bulk' });
  assert.deepEqual(splitResource('get_/v1/orders/_count'), { method: 'GET', path: '/v1/orders/_count' });
  // Datadog-normalised ID parameters at the end still fold
  assert.deepEqual(splitResource('get_/api/v1/orders/_order_id'), { method: 'GET', path: '/api/v1/orders/{id}' });
  assert.deepEqual(splitResource('get_/api/v1/files/_uuid'), { method: 'GET', path: '/api/v1/files/{id}' });
  // a segment the spec has as a literal is kept, even in the _x_ form
  assert.deepEqual(splitResource('get_/api/_internal_/stats', new Set(['_internal_'])), { method: 'GET', path: '/api/_internal_/stats' });
  assert.deepEqual(splitResource('get_/api/_internal_/stats'), { method: 'GET', path: '/api/{id}/stats' });
  const resp = { series: [{ scope: 'resource_name:get_/api/v1/_search,http.status_code:200', pointlist: [[day(1) * 1000, 50]] }] };
  assert.equal(datadogApm.parse(JSON.stringify(resp), { literals: ['_search'] })[0].path, '/api/v1/_search');
});

test('datadog-apm: unusual brace forms still become {id}', () => {
  assert.equal(splitResource('GET /api/v1/orders/{id:\\d{3}}').path, '/api/v1/orders/{id}');
  assert.equal(splitResource('GET /files/{*path}').path, '/files/{id}');
  assert.equal(splitResource('GET /files/{path*}').path, '/files/{id}');
  assert.equal(splitResource('GET /orders/{order-id}').path, '/orders/{id}');
});

test('datadog-apm --hourly without "interval": bucket size from the gaps, refused when unknown', () => {
  const one = { series: [{ scope: 'resource_name:get_/a,http.status_code:200', pointlist: [[1793577600000, 500]] }] };
  assert.throws(() => datadogApm.parse(JSON.stringify(one), { hourly: true }), /cannot tell the bucket size/);
  // a single-point series is fine when another series in the response shows 1-hour buckets
  const mixed = { series: [one.series[0], { scope: 'resource_name:get_/b,http.status_code:200', pointlist: [[1793577600000, 1], [1793581200000, 2]] }] };
  assert.equal(datadogApm.parse(JSON.stringify(mixed), { hourly: true }).length, 3);
  // with interval, a single point is fine
  const withIv = { series: [{ ...one.series[0], interval: 3600000 }] };
  assert.equal(datadogApm.parse(JSON.stringify(withIv), { hourly: true })[0].hour, '2026-11-02T00');
});

test('newrelic: NerdGraph facets, transaction names', () => {
  const ng = { data: { actor: { account: { nrql: { results: [
    { facet: ['GET', 'WebTransaction/Go/GET /api/a', 200], calls: 5, first_seen: 1793491200000, last_seen: 1793577600000 },
    { facet: 'WebTransaction/SpringController/orders/list', calls: 2 },
  ] } } } } };
  const rows = newrelic.parse(JSON.stringify(ng));
  assert.deepEqual([rows[0].method, rows[0].path, rows[0].status], ['GET', '/api/a', '200:5']);
  assert.equal(rows[0].first_seen, '2026-11-01T00:00:00.000Z');
  assert.equal(rows[1].path, '/orders/list');
});

test('dynatrace, athena, azure-apim', () => {
  const dt = { result: { records: [{ 'http.request.method': 'GET', 'http.route': '/r/{id}', 'http.response.status_code': 200, calls: 8 }] } };
  assert.equal(dynatrace.parse(JSON.stringify(dt))[0].path, '/r/{id}');
  assert.equal(athena.parse('method,path,status,calls\nGET,/alb,200,3\n')[0].calls, 3);
  assert.match(athena.query({ days: 7 }), /interval '7' day/);
  const apim = { tables: [{ columns: [{ name: 'name' }, { name: 'resultCode' }, { name: 'calls' }], rows: [['GET /apim/x', '200', 4]] }] };
  assert.equal(azureApim.parse(JSON.stringify(apim))[0].path, '/apim/x');
});

test('accesslog: combined, JSON lines, junk; no IP or UA kept', () => {
  const c = parseAccessLine('203.0.113.9 - - [10/Nov/2026:13:55:36 +0300] "GET /api/orders/123?token=abc HTTP/1.1" 200 512 "-" "curl/8"');
  assert.deepEqual(c, { method: 'GET', path: '/api/orders/123?token=abc', status: '200', time: '2026-11-10T10:55:36.000Z' });
  const j = parseAccessLine('{"time":"2026-11-10T10:00:00Z","request":"POST /pay HTTP/2","status":201,"remote_addr":"203.0.113.9"}');
  assert.deepEqual(j, { method: 'POST', path: '/pay', status: '201', time: '2026-11-10T10:00:00Z' });
  assert.equal(parseAccessLine('garbage'), null);
  const rows = accesslog.parse('203.0.113.9 - - [10/Nov/2026:13:55:36 +0000] "GET /x/1 HTTP/1.1" 404 0 "-" "-"\n');
  assert.ok(!JSON.stringify(rows).includes('203.0.113.9'));
});

test('accesslog: streams plain and .gz files and aggregates', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-log-'));
  const line = (p, s) => `198.51.100.1 - - [10/Nov/2026:00:00:00 +0000] "GET ${p} HTTP/1.1" ${s} 1 "-" "-"\n`;
  writeFileSync(join(dir, 'a.log'), line('/u/1', 200) + line('/u/2', 200) + 'junk\n');
  writeFileSync(join(dir, 'b.log.gz'), gzipSync(line('/u/3', 500)));
  const acc = new Map();
  const st = await accesslog.stream([join(dir, 'a.log'), join(dir, 'b.log.gz')], (r) => addRow(acc, r));
  assert.deepEqual(st, { lines: 4, bad: 1 });
  const u = acc.get('GET /u/{id}');
  assert.equal(u.calls, 3);
  assert.equal(u.status.get('500'), 1);
});

test('victorialogs: LogsQL stats JSON lines, daily buckets, custom fields', async () => {
  const { victorialogs } = await import('../src/adapters/others.mjs');
  const text = '{"_time":"2026-11-24T00:00:00Z","method":"GET","path":"/api/links/42","status":"200","calls":"120"}\n{"_time":"2026-11-25T00:00:00Z","method":"POST","path":"/api/links","status":"500","calls":"3"}\n';
  const rows = victorialogs.parse(text, { daily: true });
  assert.deepEqual(rows.map((r) => [r.method, r.path, r.calls, r.status, r.day]), [['GET', '/api/links/42', 120, '200:120', '2026-11-24'], ['POST', '/api/links', 3, '500:3', '2026-11-25']]);
  assert.match(victorialogs.query({ service: 'kong', days: 30, daily: true }), /_time:30d container_name:kong .*stats by \(_time:1d, method, path, status\) count\(\) calls/);
});
