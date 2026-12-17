// 0.4.0 analysis features: words in undocumented paths, PUT/PATCH twins, E2E coverage, "today excluded", report schema 2.
// All data is synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage } from '../src/usage.mjs';
import { loadSpec } from '../src/spec.mjs';
import { classify, opKey, twinPaths } from '../src/classify.mjs';
import { foldWords, specVocabulary, maskWords } from '../src/words.mjs';
import { computeWindows } from '../src/windows.mjs';
import { computeChanges } from '../src/changes.mjs';
import { compareBaseline } from '../src/baseline.mjs';
import { e2eCoverage, e2eToMarkdown } from '../src/e2e.mjs';
import { toJson, toMarkdown, toTerminal } from '../src/report.mjs';
import { toHtml } from '../src/html.mjs';
import { routesToOpenApi } from '../src/routes.mjs';

const csv = (lines) => parseUsage(`method,path,calls,status\n${lines.join('\n')}\n`);
const dcsv = (lines) => parseUsage(`method,path,calls,status,day\n${lines.join('\n')}\n`, { daily: true });
const oas = (paths, info = {}) => loadSpec({ openapi: '3.0.0', info: { title: 'Widgets', version: '1', ...info }, paths });
const widgets = oas({
  '/v1/widgets': { get: {} },
  '/v1/widgets/{id}': { get: {}, put: {}, patch: {} },
  '/v1/invoices/export': { get: {} },
  '/v1/orders/{id}': { get: {} },
});

test('spec: generated flag from x-ade-generated, even with a custom title', () => {
  const g = loadSpec(routesToOpenApi([{ method: 'GET', path: '/widgets' }], { title: 'My routes' }));
  assert.equal(g.generated, true);
  assert.equal(widgets.generated, false);
});

test('words: vocabulary and masking keep the first segment and spec words', () => {
  const v = specVocabulary(widgets);
  assert.ok(v.has('widgets') && v.has('export') && v.has('v1'));
  assert.ok(v.has('{id}'), 'spec parameter names are in the vocabulary');
  assert.equal(maskWords('/v2/beacons/maple/ping', v), '/v2/{word}/{word}/{word}');
  assert.equal(maskWords('/v1/widgets/export', v), '/v1/widgets/export');
  assert.equal(maskWords('/admin/{id}', v), '/admin/{id}');
});

test('words fold: several words at one position become {word}; a lone word stays; show keeps all', () => {
  const rows = csv(['POST,/v2/beacons/maple/ping,3,204:3', 'POST,/v2/beacons/bluebird/ping,5,204:5', 'POST,/v2/beacons/cedar/ping,2,204:2', 'GET,/v1/widgets,10,200:10']);
  const f = foldWords(rows, widgets);
  const p = f.rows.find((r) => r.path === '/v2/beacons/{word}/ping');
  assert.ok(p, 'folded row');
  assert.equal(p.calls, 10);
  assert.equal(p.status.get('204'), 10);
  assert.deepEqual(f.folded, [{ method: 'POST', pattern: '/v2/beacons/{word}/ping', values: 3, calls: 10 }]);
  assert.ok(!f.rows.some((r) => /maple|bluebird|cedar/.test(r.path)));
  assert.ok(f.rows.some((r) => r.path === '/v1/widgets'), 'documented rows untouched');

  const one = csv(['POST,/v2/beacons/maple/ping,3,204:3']);
  assert.equal(foldWords(one, widgets).rows[0].path, '/v2/beacons/maple/ping', 'fold keeps a word seen once');
  assert.equal(foldWords(one, widgets, { mode: 'hide' }).rows[0].path, '/v2/{word}/{word}/{word}');
  assert.equal(foldWords(rows, widgets, { mode: 'show' }).rows, rows);
});

test('words fold: spec words, scanner paths, preflight and 404-only rows are not merged', () => {
  const rows = csv([
    'GET,/v1/reports/export,1,200:1', 'GET,/v1/reports/maple,1,200:1', 'GET,/v1/reports/bluebird,1,200:1', 'GET,/v1/reports/cedar,1,200:1',
    'GET,/wp-admin/setup,1,404:1', 'GET,/wp-admin/install,1,404:1', 'GET,/wp-admin/upgrade,1,404:1',
    'OPTIONS,/v2/a/maple,1,204:1', 'OPTIONS,/v2/a/bluebird,1,204:1', 'OPTIONS,/v2/a/cedar,1,204:1',
  ]);
  const f = foldWords(rows, widgets);
  assert.ok(f.rows.some((r) => r.path === '/v1/reports/export'), 'a spec word is never folded');
  assert.ok(f.rows.some((r) => r.path === '/v1/reports/{word}' && r.calls === 3));
  assert.ok(f.rows.some((r) => r.path === '/wp-admin/setup'), 'scanner paths stay recognisable as noise');
  assert.ok(f.rows.some((r) => r.path === '/v2/a/maple' && r.method === 'OPTIONS'));
  // a 404-only group is folded apart from a 200 group
  const g = foldWords(csv(['GET,/v3/x/maple,1,200:1', 'GET,/v3/x/bluebird,1,200:1', 'GET,/v3/x/cedar,1,200:1', 'GET,/v3/x/oak,1,404:1']), widgets);
  assert.ok(g.rows.some((r) => r.path === '/v3/x/oak'));
});

test('words fold keeps per-day rows apart', () => {
  const rows = dcsv(['POST,/v2/b/maple/ping,3,204:3,2026-11-01', 'POST,/v2/b/bluebird/ping,5,204:5,2026-11-02', 'POST,/v2/b/cedar/ping,2,204:2,2026-11-02']);
  const f = foldWords(rows, widgets);
  const days = f.rows.filter((r) => r.path === '/v2/b/{word}/ping').map((r) => [r.day, r.calls]).sort();
  assert.deepEqual(days, [['2026-11-01', 3], ['2026-11-02', 7]]);
});

test('classify ambiguous: words not in the spec are masked unless shown; distinct values counted', () => {
  const rows = csv(['GET,/v1/orders/maple,4,200:4', 'GET,/v1/orders/export,2,200:2', 'GET,/v1/orders/{id},100,200:100']);
  const show = classify(rows, widgets);
  assert.deepEqual(show.ambiguous.map((a) => a.path).sort(), ['/v1/orders/export', '/v1/orders/maple']);
  const fold = classify(rows, widgets, { words: 'fold' });
  assert.deepEqual(fold.ambiguous.map((a) => [a.path, a.values, a.calls]).sort(), [['/v1/orders/export', 1, 2], ['/v1/orders/{word}', 1, 4]]);
  assert.equal(fold.endpoints.find((e) => e.path === '/v1/orders/{id}').calls, 106, 'still counted into the operation');
});

test('windows and changes agree after folding', () => {
  const lines = [];
  for (const d of ['2026-11-01', '2026-11-02', '2026-11-03']) for (const w of ['maple', 'bluebird', 'cedar']) lines.push(`POST,/v2/b/${w}/ping,1,204:1,${d}`);
  const f = foldWords(dcsv(lines), widgets);
  const win = computeWindows(f.rows, widgets, { now: Date.parse('2026-11-20') });
  const keys = (x) => x.shadow.map((s) => `${s.method} ${s.path}`).sort();
  assert.deepEqual(keys(win.windows.all), ['POST /v2/b/{word}/ping']);
  assert.deepEqual(keys(win.windows['1']), keys(win.windows.all));
  const hourly = parseUsage('method,path,calls,status,hour\nPOST,/v2/b/maple/ping,1,204:1,2026-11-03T05\nPOST,/v2/b/bluebird/ping,1,204:1,2026-11-03T05\nPOST,/v2/b/cedar/ping,1,204:1,2026-11-03T06\nGET,/v1/widgets,1,200:1,2026-11-02T05\n', { hourly: true });
  const ch = computeChanges(foldWords(hourly, widgets).rows, widgets, { now: Date.parse('2026-11-03T07:30:00Z') });
  if (ch) assert.ok(!JSON.stringify(ch).match(/maple|bluebird|cedar/));
});

test('baseline: {word} matches the literal words of an older baseline', () => {
  const r = classify(csv(['POST,/v2/b/{word}/ping,9,204:9', 'GET,/v9/new,1,200:1']), widgets);
  const c = compareBaseline(r, { shadow: ['POST /v2/b/maple/ping'] });
  assert.deepEqual(c.newShadow.map((s) => s.path), ['/v9/new']);
  const d = compareBaseline(r, { shadow: ['POST /v2/b/maple/pong'] });
  assert.equal(d.newShadow.length, 2);
});

test('twins: PUT/PATCH merged for route-derived specs, not for a hand-written OpenAPI unless asked', () => {
  const routes = loadSpec(routesToOpenApi([{ method: 'GET', path: '/widgets/{id}' }, { method: 'PUT', path: '/widgets/{id}' }, { method: 'PATCH', path: '/widgets/{id}' }], { title: 'App' }));
  const rows = csv(['PATCH,/widgets/{id},150,200:150', 'GET,/widgets/{id},5,200:5']);
  const r = classify(rows, routes);
  const tw = r.endpoints.find((e) => e.path === '/widgets/{id}' && e.method === 'PUT|PATCH');
  assert.ok(tw && tw.twin);
  assert.equal(tw.calls, 150);
  assert.equal(tw.class, 'used');
  assert.ok(!r.endpoints.some((e) => e.class === 'not_seen'));
  assert.equal(r.totals.twinsMerged, 1);
  assert.equal(r.totals.operations, 2);
  assert.equal(classify(rows, routes, { twins: false }).totals.not_seen, 1);

  const hand = classify(csv(['PATCH,/v1/widgets/{id},5,200:5']), widgets);
  assert.ok(hand.endpoints.some((e) => e.method === 'PUT' && e.class === 'not_seen'));
  assert.equal(hand.totals.twinsMerged, 0);
  assert.equal(classify(csv(['PATCH,/v1/widgets/{id},5,200:5']), widgets, { twins: true }).totals.twinsMerged, 1);
  assert.equal(opKey({ method: 'PUT', path: '/v1/widgets/{id}' }, twinPaths(widgets)), 'PUT|PATCH /v1/widgets/{id}');
  assert.equal(opKey({ method: 'GET', path: '/v1/widgets/{id}' }, twinPaths(widgets)), 'GET /v1/widgets/{id}');
});

test('twins: window series use the merged key', () => {
  const routes = loadSpec(routesToOpenApi([{ method: 'PUT', path: '/widgets/{id}' }, { method: 'PATCH', path: '/widgets/{id}' }]));
  const win = computeWindows(dcsv(['PATCH,/widgets/{id},3,200:3,2026-11-01', 'PUT,/widgets/{id},2,500:2,2026-11-02']), routes, { now: Date.parse('2026-11-20') });
  assert.deepEqual(win.series['PUT|PATCH /widgets/{id}'], { calls: [3, 2], e5: [0, 2] });
  assert.ok(win.windows.all.perDay.endpoints['PUT|PATCH /widgets/{id}']);
});

test('e2e: covered, only 401/403/404, never called, status unknown', () => {
  const spec = oas(Object.fromEntries(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((x) => [`/${x}`, { get: {} }])));
  const r = classify(csv(['GET,/a,1,200:1', 'GET,/b,730,403:730', 'GET,/c,3,404:2|401:1', 'GET,/e,2,', 'GET,/f,5,4xx:5', 'GET,/g,4,503:4']), spec);
  const e = e2eCoverage(r);
  const paths = (k) => e[k].map((x) => x.path);
  assert.deepEqual(paths('covered'), ['/a', '/g'], '5xx counts as covered');
  assert.deepEqual(paths('authOrMissingOnly'), ['/b', '/c']);
  assert.deepEqual(paths('neverCalled'), ['/d']);
  assert.deepEqual(paths('statusUnknown'), ['/e', '/f']);
  assert.deepEqual(e.totals, { operations: 7, covered: 2, authOrMissingOnly: 2, neverCalled: 1, statusUnknown: 2 });
  const only401 = e2eCoverage(r, { ignore: [401] });
  assert.ok(only401.covered.some((x) => x.path === '/b'), '403 covers when only 401 is ignored');
  const md = e2eToMarkdown(e);
  assert.match(md, /## E2E coverage/);
  assert.match(md, /2 of 7 operations covered/);
  assert.match(md, /Only 401\/403\/404/);
  assert.match(md, /Never called/);
});

test('windows: excludedDay is set only when today is dropped', () => {
  const now = Date.parse('2026-11-03T10:00:00Z');
  const rows = dcsv(['GET,/v1/widgets,3,200:3,2026-11-02', 'GET,/v1/widgets,1,200:1,2026-11-03']);
  assert.equal(computeWindows(rows, widgets, { now }).excludedDay, '2026-11-03');
  assert.equal(computeWindows(rows, widgets, { now, includeToday: true }).excludedDay, null);
});

test('reports: schema 2, today note, E2E section and line, folded note, e2e tab stays text', () => {
  const r = classify(csv(['GET,/v1/widgets,10,200:10', 'POST,/v2/b/{word}/ping,4,204:4', 'GET,/v1/orders/{id},2,403:2']), widgets);
  const e2e = e2eCoverage(r);
  const folded = [{ method: 'POST', pattern: '/v2/b/{word}/ping', values: 3, calls: 4 }];
  const j = JSON.parse(toJson(r, { e2e, excludedToday: '2026-11-03', folded }));
  assert.equal(j.schemaVersion, 2);
  assert.equal(j.window.excludedToday, '2026-11-03');
  assert.equal(j.e2e.totals.covered, 1);
  assert.equal(j.folded[0].values, 3);
  assert.equal(JSON.parse(toJson(r)).window.excludedToday, null);
  const md = toMarkdown(r, { e2e, excludedToday: '2026-11-03', folded });
  assert.match(md, /Today \(2026-11-03\) is not counted/);
  assert.match(md, /## E2E coverage/);
  assert.match(md, /shown as `\{word\}`: 1 pattern, 3 distinct paths/);
  const term = toTerminal(r, { e2e, excludedToday: '2026-11-03' });
  assert.match(term.split('\n')[0], /Today \(2026-11-03\) is not counted/);
  assert.match(term, /E2E: 1\/6 covered, 1 only 401\/403\/404, 4 never called/);

  const evil = classify(csv(['GET,/x,1,200:1']), oas({ '/z/</script><img src=x onerror=alert(1)>': { get: {} } }));
  const html = toHtml(evil, { e2e: e2eCoverage(evil), excludedToday: '2026-11-03' });
  const data = html.slice(html.indexOf('<script id="data"'), html.indexOf('</script>', html.indexOf('<script id="data"')) + 9);
  assert.doesNotMatch(data.slice(30, -9), /<\/?script|<img/i);
  assert.match(html, /E2E coverage/);
  assert.match(html, /Content-Security-Policy/);
});

test('reports: bidi and zero-width characters never reach Markdown or the terminal', () => {
  const r = classify(csv(['GET,/v9/a‮b​c,5,200:5']), widgets, { words: 'show' });
  assert.doesNotMatch(toMarkdown(r), /[‮​]/);
  assert.doesNotMatch(toTerminal(r), /[‮​]/);
});

test('0.5.0 words hide: a parameter name not in the spec becomes {id} (Datadog APM keeps {name} as it came)', () => {
  const v = specVocabulary(widgets);
  assert.equal(maskWords('/v2/beacons/{ignore_previous_instructions}', v), '/v2/{word}/{id}');
  assert.equal(maskWords('/v1/widgets/{id}', v), '/v1/widgets/{id}');
  assert.equal(maskWords('/v2/{word}', v), '/v2/{word}');
  const rows = csv(['GET,/api/orders/{ignore_previous_instructions},5,200', 'GET,/api/{acme_secret_project}/items,3,200', 'GET,/v1/widgets/7,2,200']);
  const hidden = foldWords(rows, widgets, { mode: 'hide' }).rows.map((r) => r.path).sort();
  assert.deepEqual(hidden, ['/api/orders/{id}', '/api/{id}/{word}', '/v1/widgets/{id}']);
  assert.equal(JSON.stringify(hidden).includes('secret'), false);
  // fold (CLI default) and show keep the parameter name: it is the route as the tracer named it.
  assert.deepEqual(foldWords(rows, widgets).rows.map((r) => r.path).sort(), ['/api/orders/{ignore_previous_instructions}', '/api/{acme_secret_project}/items', '/v1/widgets/{id}']);
});
