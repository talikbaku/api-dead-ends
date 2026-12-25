// 0.4.0 security and log-text hygiene: masking, error-text scoping, host filter, Playwright resolution,
// init writes, route-list parsing. Synthetic data only (example.test hosts, invented names).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeRepo } from './fixtures/make-repo.mjs';
import { maskText, collectErrors } from '../src/adapters/errortexts.mjs';
import { collectVlErrors, fetchVictoriaLogs, DEFAULT_ERROR_MATCH } from '../src/adapters/vlogs.mjs';
import { cleanText } from '../src/usage.mjs';
import { UNSAFE } from '../src/textsafe.mjs';
import { loadPlaywright } from '../src/probe.mjs';
import { parseRoutes, parseRoutesDetailed, routesToOpenApi } from '../src/routes.mjs';

const BIN = new URL('../bin/api-dead-ends.mjs', import.meta.url).pathname;
const run = (cwd, args, input) => spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: 'utf8', input });

// ---------- masking (U-2, U-6) ----------

test('maskText: Ruby hash-rocket output keeps no secret values', () => {
  const m = maskText('Parameters: {"password"=>"s3cr3t", "user"=>"x"}');
  assert.match(m, /"password"=>"\{secret\}"/);
  assert.doesNotMatch(m, /s3cr3t/);
  assert.match(m, /"user"=>"x"/, 'other keys keep their values');
  for (const [line, secret] of [
    [`opts {:api_key => 'abc def', :name => "maple"}`, 'abc def'],
    ['pass => hunter2, host => db', 'hunter2'],
    ['login failed password: "two words here" for user', 'two words'],
    ["token='x y' next", 'x y'],
    ['payload "{\\"secret\\":\\"v4lue\\",\\"a\\":1}"', 'v4lue'],
    ['client_secret=abcdef&x=1', 'abcdef'],
    ['-----BEGIN RSA PRIVATE KEY----- MIIEabcdef', 'MIIEabcdef'],
    ['sessionId: abcd1234', 'abcd1234'],
    ['db_password=letmein ok', 'letmein'],
  ]) assert.ok(!maskText(line).includes(secret), `${line} → ${maskText(line)}`);
});

test('maskText: long lines are cut before the patterns run (no quadratic time)', () => {
  const t = Date.now();
  for (const s of ['a-'.repeat(500_000), 'x'.repeat(1_000_000), 'password='.repeat(100_000), '"k"=>'.repeat(200_000)]) {
    assert.ok(maskText(s).length <= 200);
  }
  assert.ok(Date.now() - t < 1000, `took ${Date.now() - t} ms`);
});

// ---------- one character class (U-9) ----------

test('cleanText strips bidi, zero-width and BOM characters, the same set as maskText', () => {
  const evil = 'a‮b⁦c​d﻿e f\u0007g\u0085h';
  assert.equal(cleanText(evil), 'abcdefgh');
  const one = new RegExp(UNSAFE.source, 'u');
  const all = [...Array.from({ length: 0x3000 }, (_, i) => String.fromCharCode(i)), '\ufeff'].filter((c) => one.test(c));
  for (const c of all) {
    assert.equal(cleanText(`x${c}y`), 'xy', `cleanText keeps U+${c.charCodeAt(0).toString(16)}`);
    assert.ok(!maskText(`x${c}y`).includes(c), `maskText keeps U+${c.charCodeAt(0).toString(16)}`);
  }
  assert.ok(all.length > 60);
});

// ---------- error texts in VictoriaLogs (U-1) ----------

const T1 = '4bf92f3577b34da6a3ce929d0e0e4736', T2 = '00f067aa0ba902b74bf92f3577b34da6';
/** fake VictoriaLogs for collectVlErrors; `level` = level field present in app logs; `reused` = trace ids seen twice */
function fakeErr(calls, { level = false, reused = [] } = {}) {
  return async (path, params) => {
    calls.push({ path, ...params });
    if (path.endsWith('field_names')) return JSON.stringify({ values: [{ value: '_msg', hits: 9 }, ...(level ? [{ value: 'level', hits: 9 }] : [])] });
    const q = params.query;
    if (q.includes('count() e5')) return JSON.stringify({ method: 'POST', path: '/v1/widgets/{id}', e5: '7', traces: JSON.stringify([T1, T2]) }) + '\n';
    if (q.includes('filter n:>1')) return reused.map((t) => JSON.stringify({ trace_id: t, n: '2' })).join('\n');
    if (q.startsWith('trace_id:in(')) return JSON.stringify({ _msg: 'Error: db timeout after 3000 ms', n: '3', first: '2026-03-10T09:00:00Z', ex: JSON.stringify([T1]) }) + '\n';
    return '';
  };
}
const ERR_BASE = { methodField: 'method', pathField: 'path', statusField: 'status', traceField: 'trace_id', errorField: '_msg', base: 'container_name:"gateway"', hours: 24, now: Date.parse('2026-03-10T12:00:00Z') };
const msgQuery = (calls) => calls.find((c) => c.query?.startsWith('trace_id:in(')).query;

test('--errors (VictoriaLogs): error level only when a level field exists', async () => {
  const calls = [];
  const r = await collectVlErrors(fakeErr(calls, { level: true }), { ...ERR_BASE });
  assert.match(msgQuery(calls), /level:~"\(\?i\)\^\(err\|error\|fatal/);
  assert.doesNotMatch(msgQuery(calls), /_msg:~/);
  assert.equal(r.fields.level, 'level');
  assert.match(r.note, /level = error/);
  assert.match(r.note, /any service/);
  assert.deepEqual(r.basis, { distinct5xx: false, doubled: false, doubleCheck: false, accessFilter: false, level: 'error', levelField: 'level', tracesPerEndpoint: 300, hours: 24 });
});

test('--errors (VictoriaLogs): without a level field, only error-looking messages', async () => {
  const calls = [];
  const r = await collectVlErrors(fakeErr(calls), { ...ERR_BASE });
  assert.ok(msgQuery(calls).includes(`_msg:~${JSON.stringify(DEFAULT_ERROR_MATCH)}`));
  assert.match(r.note, /message matches an error pattern/);
  assert.equal(r.basis.level, 'pattern');
  assert.equal(r.endpoints[0].messages[0].text, 'Error: db timeout after {n} ms');
});

test('--errors (VictoriaLogs): --error-service narrows, --error-level any removes the filter', async () => {
  let calls = [];
  const r = await collectVlErrors(fakeErr(calls, { level: true }), { ...ERR_BASE, errorService: 'app,worker' });
  assert.match(msgQuery(calls), /container_name:in\("app","worker"\)/);
  assert.match(r.note, /services: app,worker/);
  assert.deepEqual(r.basis.services, ['app', 'worker']);
  calls = [];
  await collectVlErrors(fakeErr(calls, { level: true }), { ...ERR_BASE, errorLevel: 'any', serviceField: 'service.name', errorService: 'app' });
  assert.doesNotMatch(msgQuery(calls), /level:~|_msg:~/);
  assert.match(msgQuery(calls), /service\.name:in\("app"\)/);
  await assert.rejects(collectVlErrors(fakeErr([]), { ...ERR_BASE, errorLevel: 'debug' }), /error, warn or any/);
});

test('--errors (VictoriaLogs): a trace id shared by several requests is never read', async () => {
  const calls = [], logs = [];
  const r = await collectVlErrors(fakeErr(calls, { reused: [T2] }), { ...ERR_BASE, log: (s) => logs.push(s) });
  const q = msgQuery(calls);
  assert.ok(q.includes(T1));
  assert.ok(!q.includes(T2));
  assert.equal(r.endpoints[0].traces, 1);
  assert.match(logs.join('\n'), /1 trace id\(s\) seen on more than one request were skipped/);
});

// ---------- error texts in Elasticsearch / Kibana (U-1) ----------

test('--errors (Elasticsearch): service and level filters, reused traces excluded', async () => {
  const bodies = [];
  const search = async (b) => {
    bodies.push(b);
    if (b.aggs.ep) return { aggregations: { ep: { buckets: [{ key: '/v1/widgets/{id}', doc_count: 4, m: { buckets: [{ key: 'POST' }] }, t: { buckets: [{ key: T1 }, { key: T2 }] } }] } } };
    if (b.aggs.d) return { aggregations: { d: { buckets: [{ key: T2, doc_count: 2 }] } } };
    return { aggregations: { msg: { buckets: [{ key: 'Error: timeout 30000 ms', doc_count: 2, first: { value_as_string: '2026-03-10T09:00:00Z' }, ex: { hits: { hits: [{ _source: { trace_id: T1 } }] } } }] } } };
  };
  const r = await collectErrors(search, { methodField: 'method', pathField: 'path', statusField: 'status', timeField: '@timestamp', traceField: 'trace_id', errorField: 'error.message',
    service: 'gateway', errorService: 'app', levelField: 'log.level', rawPath: true });
  const dup = bodies.find((b) => b.aggs.d);
  assert.equal(dup.aggs.d.terms.min_doc_count, 2);
  const msg = JSON.stringify(bodies.find((b) => b.aggs.msg).query);
  assert.ok(msg.includes(T1) && !msg.includes(T2), 'reused trace dropped');
  assert.match(msg, /"match_phrase":\{"service\.name":"app"\}/);
  assert.match(msg, /"regexp":\{"log\.level":\{"value":"err\|error/);
  assert.equal(r.endpoints[0].traces, 1);
  assert.match(r.note, /log\.level = error; services: app/);
  bodies.length = 0;
  await collectErrors(search, { methodField: 'method', pathField: 'path', statusField: 'status', timeField: '@timestamp', traceField: 'trace_id', errorField: 'error.message', levelField: 'log.level', errorLevel: 'any', rawPath: true });
  assert.doesNotMatch(JSON.stringify(bodies.find((b) => b.aggs.msg).query), /regexp/);
});

// ---------- several hosts behind one gateway (D8) ----------

const NOW = Date.parse('2026-03-10T12:30:00Z');
/** fake VictoriaLogs for fetchVictoriaLogs with a host field */
function fakeHosts(calls, hosts) {
  return async (path, params) => {
    calls.push({ path, ...params });
    if (path.endsWith('field_names')) return JSON.stringify({ values: [{ value: 'method', hits: 9 }, { value: 'path', hits: 9 }, { value: 'status', hits: 9 }, { value: 'host', hits: 9 }] });
    if (params.query.includes('stats by (host)')) return hosts.map((h, i) => JSON.stringify({ host: h, n: String(100 - i) })).join('\n');
    return JSON.stringify({ method: 'GET', path: '/v1/widgets', status: '200', calls: '5' }) + '\n';
  };
}

test('fetch victorialogs: several hosts → a warning; one host → none; --host filters every query', async () => {
  let calls = [], logs = [];
  await fetchVictoriaLogs(fakeHosts(calls, ['api.example.test', 'beacon.example.test‮']), { days: 1, now: NOW, log: (s) => logs.push(s) });
  const w = logs.find((l) => l.startsWith('WARNING: host has 2 values'));
  assert.ok(w, logs.join('\n'));
  assert.match(w, /api\.example\.test \(100\), beacon\.example\.test/);
  assert.ok(!w.includes('‮'), 'server text is cleaned');
  assert.match(w, /--host/);

  calls = []; logs = [];
  await fetchVictoriaLogs(fakeHosts(calls, ['api.example.test']), { days: 1, now: NOW, log: (s) => logs.push(s) });
  assert.ok(!logs.some((l) => l.startsWith('WARNING: host')));

  calls = []; logs = [];
  await fetchVictoriaLogs(fakeHosts(calls, ['api.example.test', 'beacon.example.test']), { days: 1, now: NOW, host: 'api.example.test', log: (s) => logs.push(s) });
  const usage = calls.filter((c) => c.query?.includes('count() calls'));
  assert.ok(usage.length >= 1);
  for (const c of usage) assert.ok(c.query.includes('host:in("api.example.test")'), c.query);
  assert.ok(!calls.some((c) => c.query?.includes('stats by (host)')), 'no host survey when --host is given');
  assert.ok(!logs.some((l) => l.startsWith('WARNING: host')));

  const noHost = async (path, params) => (path.endsWith('field_names') ? JSON.stringify({ values: [{ value: 'method', hits: 1 }, { value: 'path', hits: 1 }, { value: 'status', hits: 1 }] }) : '');
  await assert.rejects(fetchVictoriaLogs(noHost, { days: 1, now: NOW, host: 'api.example.test' }), /--host-field/);
});

// ---------- Playwright only from a place you chose (U-7) ----------

test('loadPlaywright never loads a playwright planted in the current folder', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-pw-'));
  const pkg = join(dir, 'node_modules', 'playwright');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'playwright', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), 'globalThis.__adePlanted = true; module.exports = { chromium: { planted: true } };');
  const old = process.cwd();
  const oldEnv = process.env.API_DEAD_ENDS_PLAYWRIGHT;
  delete process.env.API_DEAD_ENDS_PLAYWRIGHT;
  try {
    process.chdir(dir);
    const pw = await loadPlaywright();
    assert.equal(globalThis.__adePlanted, undefined, 'planted module ran');
    assert.ok(!pw || !pw.chromium?.planted);
    // an explicit, absolute choice is honoured
    process.env.API_DEAD_ENDS_PLAYWRIGHT = join(pkg, 'index.js');
    const chosen = await loadPlaywright();
    assert.equal(chosen.chromium.planted, true);
    process.env.API_DEAD_ENDS_PLAYWRIGHT = 'node_modules/playwright/index.js';
    await assert.rejects(loadPlaywright(), /absolute path/);
  } finally {
    process.chdir(old);
    if (oldEnv === undefined) delete process.env.API_DEAD_ENDS_PLAYWRIGHT; else process.env.API_DEAD_ENDS_PLAYWRIGHT = oldEnv;
    delete globalThis.__adePlanted;
  }
  assert.ok(pathToFileURL(dir).href.startsWith('file:'));
});

// ---------- init writes (U-8) ----------

test('init: refuses a symlinked service folder and writes nothing outside', () => {
  const base = mkdtempSync(join(tmpdir(), 'ade-svc-'));
  const repo = makeRepo(join(base, 'repo'));
  mkdirSync(join(base, 'outside'));
  mkdirSync(join(repo, '.api-dead-ends'));
  symlinkSync(join(base, 'outside'), join(repo, '.api-dead-ends', 'gateway'));
  const r = run(repo, ['init', '--yes', '--force', '--source', 'none', '--service', 'gateway']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /\.api-dead-ends\/gateway is a symbolic link/);
  assert.deepEqual(readdir(join(base, 'outside')), []);
});

test('init --force replaces files by rename (the symlink-safe writer), never in place', () => {
  const base = mkdtempSync(join(tmpdir(), 'ade-force-'));
  const repo = makeRepo(join(base, 'repo'));
  assert.equal(run(repo, ['init', '--yes', '--source', 'none', '--service', 'gateway']).status, 0);
  const f = join(repo, '.api-dead-ends', 'NEXT-STEPS.md');
  const ino = statSync(f).ino;
  const r = run(repo, ['init', '--yes', '--force', '--source', 'none', '--service', 'gateway']);
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(statSync(f).ino, ino, 'file was rewritten in place');
  assert.ok(readFileSync(f, 'utf8').length > 0);
  const src = readFileSync(new URL('../src/setup/wizard.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /writeFile\(/, 'wizard writes only through writeSafe');
});

function readdir(d) { return spawnSync('ls', ['-A', d], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean); }

// ---------- route lists (5.4) ----------

test('spec from-routes: a mounted app config line never reaches the spec', () => {
  const text = [
    '                  Prefix Verb   URI Pattern                Controller#Action',
    '                 widgets GET    /widgets(.:format)         widgets#index',
    '                         PATCH  /widgets/:id(.:format)     widgets#update',
    '                   cable        /sockets                   #<Engine:0x01 @cfg={"url"=>"redis://:hunter2@cache.example.test:6379/0"}>',
    'Routes for Engine:',
    '                         GET    /x?token=abc               x#y',
    '                         GET    /go/https://example.test/a x#z',
    'some unrelated text with secret=hunter3',
  ].join('\n');
  const { routes, skipped } = parseRoutesDetailed(text);
  const json = JSON.stringify(routesToOpenApi(routes));
  for (const bad of ['hunter2', 'hunter3', 'redis', 'token', 'example.test']) assert.ok(!json.includes(bad), bad);
  assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`), ['GET /widgets', 'PATCH /widgets/{id}', 'ANY /sockets']);
  assert.equal(skipped, 3, 'query string, URL and unrelated line counted; header lines not');
  assert.deepEqual(parseRoutes(text), routes);
});

test('spec from-routes: JSON route lists drop non-path entries the same way', () => {
  const { routes, skipped } = parseRoutesDetailed(JSON.stringify([
    { method: 'GET', path: '/widgets/:id' },
    { method: 'GET', path: '/a?secret=1' },
    { method: 'POST', uri: 'orders/{id}' },
    { method: 'GET', path: '/b c' },
  ]));
  assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`), ['GET /widgets/{id}', 'POST /orders/{id}']);
  assert.equal(skipped, 2);
});

test('spec from-routes CLI: no unrecognised line is echoed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-rt-'));
  writeFileSync(join(dir, 'routes.txt'), 'GET /widgets\ncable /sockets #<X @cfg={"url"=>"redis://:hunter2@h:1/0"}>\n');
  const r = run(dir, ['spec', 'from-routes', 'routes.txt', '-o', 'openapi.json']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!(r.stdout + r.stderr).includes('hunter2'));
  assert.ok(!readFileSync(join(dir, 'openapi.json'), 'utf8').includes('hunter2'));
  assert.ok(existsSync(join(dir, 'openapi.json')));
});

// ---------- 0.4.0 release review fixes ----------

test('review: maskText stays fast on crafted 4 KB lines (no backtracking on secret-key runs)', () => {
  for (const unit of ['otp-', 'pwd-', 'pwd-a-', 'password-', 'a-', 'a.', 'a1-', 'a@', 'http://', 'token_']) {
    const line = unit.repeat(Math.ceil(4096 / unit.length)).slice(0, 4096);
    for (const x of [line, `${line}=x`, `password=${line}`, `x ${line}@b.example.test`, `"${line}"=>"v"`]) {
      const t = performance.now();
      maskText(x);
      const ms = performance.now() - t;
      assert.ok(ms < 50, `${unit}: ${ms.toFixed(1)} ms`);
    }
  }
});

test('review: secrets inside lists, objects, form fields and URL-encoded pairs are masked', () => {
  for (const [line, secret] of [
    ["<QueryDict: {'password': ['S3cretPw!']}>", 'S3cretPw'],
    ["{ password: [ 'S3cretPw!' ] }", 'S3cretPw'],
    ['password=[Summer!Pw] next', 'Summer'],
    ['token={abc def} ok', 'abc def'],
    ['user[password]=hunter2&x=1', 'hunter2'],
    ['password%3Dhunter2', 'hunter2'],
    ['session: [ "a", "b" ]', '"a"'],
  ]) assert.ok(!maskText(line).includes(secret), `${line} → ${maskText(line)}`);
  assert.equal(maskText("{'password': ['x'], 'user': ['maple']}"), "{'password': [{secret}], 'user': ['maple']}");
  assert.equal(maskText('Auth::Error raised'), 'Auth::Error raised');
});

test('review: Unicode tag characters and other invisible format characters are stripped', () => {
  for (const c of ['\u{E0041}', '\u{E007F}', '؜', '᠎', '￹', '￻']) {
    assert.equal(cleanText(`a${c}b`), 'ab', `U+${c.codePointAt(0).toString(16)}`);
    assert.ok(!maskText(`x${c}y`).includes(c));
  }
});

test('review: a mount line never turns config text into a route; paths with @ are dropped', () => {
  const r = parseRoutesDetailed('mounted /x #<Foo cfg GET /pw@cache.example.test:6379/1>\nGET /a/user@host\nusers GET /users(.:format) users#index');
  assert.deepEqual(r.routes, [{ method: 'ANY', path: '/x' }, { method: 'GET', path: '/users' }]);
  assert.equal(r.skipped, 1);
});

test('review: the UTCP manual uses bare placeholders (the client quotes them)', async () => {
  const { utcpManual } = await import('../src/utcp.mjs');
  const cmds = utcpManual().tools.map((t) => t.tool_call_template.commands[0].command);
  for (const c of cmds) {
    assert.doesNotMatch(c, /'UTCP_ARG_/);
    assert.match(c, /(^|\s)UTCP_ARG_\w+_UTCP_END(\s|$)/);
  }
});

test('review: fetch elasticsearch refuses a non-http URL and an API key over plain http', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ade-es-'));
  const env = { ...process.env, API_DEAD_ENDS_NO_NODE_NOTE: '1' };
  const ftp = spawnSync(process.execPath, [BIN, 'fetch', 'elasticsearch', '--url', 'ftp://es.example.test', '--index', 'logs-*'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(ftp.status, 2); assert.match(ftp.stderr, /http:\/\/ or https:\/\//);
  const plain = spawnSync(process.execPath, [BIN, 'fetch', 'elasticsearch', '--url', 'http://es.example.test:9200', '--index', 'logs-*'], { cwd: dir, encoding: 'utf8', env: { ...env, ES_API_KEY: 'k' } });
  assert.equal(plain.status, 2); assert.match(plain.stderr, /clear text/);
  assert.doesNotMatch(plain.stderr, /\bk\b.*\bk\b/);
});
