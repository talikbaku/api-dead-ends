// @ts-check
// Match the usage table against the spec and assign finding classes.

import { matchOp, pathKnown } from './spec.mjs';
import { maskWords, specVocabulary } from './words.mjs';
import { addDur, summarizeDur } from './duration.mjs';
import { addRow } from './usage.mjs';

/** @typedef {import('./usage.mjs').UsageRow} UsageRow */
/** @typedef {import('./spec.mjs').Operation} Operation */

const PROBE = [
  /^\/(wp-|wordpress|xmlrpc\.php|phpmyadmin|pma(\/|$)|cgi-bin|vendor\/phpunit)/i,
  /(^|\/)\.(env|git|svn|aws|ds_store|htaccess)(\/|$)/i,
  /^\/(robots\.txt|favicon\.ico|sitemap\.xml|security\.txt|\.well-known)(\/|$)/i,
  /^\/(env|config|metrics|actuator|server-status|healthz?|ready|live|status)$/i,
  /^\/(swagger|swagger-ui|api-docs|openapi|redoc)(\/|\.|$)/i,
  /\.(php|asp|aspx|jsp|cgi|bak|sql|zip|tar|gz)$/i,
];

/**
 * @typedef {object} Options
 * @property {number} [rare]          fewer calls than this in the window → rare (default 100)
 * @property {number} [days]          window length in days (for confidence and labels)
 * @property {number} [errorShare]    5xx share for a server_errors finding (default 0.01)
 * @property {number} [errorMin]      minimum 5xx count for a finding (default 10)
 * @property {number|null} [errorCount] also a finding at this many 5xx, whatever the share (default off)
 * @property {boolean} [keepPreflight] do not move OPTIONS/HEAD to noise
 * @property {'show'|'fold'|'hide'} [words] how words on a parameter are shown in `ambiguous` (default show; the CLI passes fold)
 * @property {boolean} [twins]       merge PUT and PATCH on the same path into one "PUT|PATCH" operation (default: on for route-derived specs)
 */

/**
 * A row that is noise by its own shape (preflight, scanner path), whatever the spec says. Words in these are never folded.
 * @param {{ method: string, path: string, status?: Map<string, number> }} r
 */
export function isNoiseCandidate(r) {
  if (r.method === 'OPTIONS' || r.method === 'HEAD') return true;
  return PROBE.some((re) => re.test(r.path));
}

/**
 * Twins are on for specs built from route lists (Rails, Laravel, Flask emit PUT and PATCH for one handler).
 * @param {{ generated?: boolean }} spec @param {{ twins?: boolean }} [opt]
 */
export function twinsOn(spec, opt = {}) {
  return opt.twins ?? !!spec.generated;
}

/**
 * Paths that have both PUT and PATCH in the spec.
 * @param {{ ops: Operation[] }} spec @returns {Set<string>}
 */
export function twinPaths(spec) {
  const put = new Set(spec.ops.filter((o) => o.method === 'PUT').map((o) => o.path));
  return new Set(spec.ops.filter((o) => o.method === 'PATCH' && put.has(o.path)).map((o) => o.path));
}

/**
 * Endpoint key ("METHOD path") of an operation; PUT and PATCH twins share "PUT|PATCH path".
 * @param {{ method: string, path: string }} op @param {Set<string>} [twins] from twinPaths(), when twins are on
 */
export function opKey(op, twins) {
  return twins && (op.method === 'PUT' || op.method === 'PATCH') && twins.has(op.path) ? `PUT|PATCH ${op.path}` : `${op.method} ${op.path}`;
}

/**
 * @param {UsageRow[]} rows
 * @param {{ ops: Operation[], title: string, version: string, base: string, generated?: boolean, trafficOnly?: boolean, omitted?: Set<string> }} spec
 * @param {Options} [opt]
 */
export function classify(rows, spec, opt = {}) {
  const RARE = opt.rare ?? 100;
  const ERR_SHARE = opt.errorShare ?? 0.01;
  const ERR_MIN = opt.errorMin ?? 10;
  const ERR_COUNT = opt.errorCount ?? null;
  /** @type {Array<{ op: Operation, calls: number, status: Map<string, number>, first_seen: string, last_seen: string, rows: number, dur5xx: Map<string, number> | null }>} */
  const ops = spec.ops.map((o) => ({ op: o, calls: 0, status: new Map(), first_seen: '', last_seen: '', rows: 0, dur5xx: null }));
  const byOp = new Map(ops.map((x) => [x.op, x]));

  /** @type {Array<UsageRow & { kind: string }>} */
  const shadow = [];
  /** @type {Array<UsageRow & { kind: string }>} */
  const noise = [];
  let total = 0;
  // Endpoints a traffic-only spec left out (the 5,000 cap): their requests count in the totals, nothing else.
  const omitted = /** @type {Set<string> | undefined} */ (/** @type {any} */ (spec).omitted);
  let omittedRequests = 0;
  /** @type {Set<string>} left-out endpoints with calls in these rows (the window): the count the report gives */
  const omittedSeen = new Set();
  /** @type {Map<string, { op: Operation, values: Map<string, number> }>} */
  const lits = new Map();

  /** @type {Array<[UsageRow, Operation]>} */
  const matched = [];
  for (const r of rows) {
    total += r.calls;
    if (omitted?.size && omitted.has(`${r.method} ${r.path}`)) { omittedRequests += r.calls; if (r.calls > 0) omittedSeen.add(`${r.method} ${r.path}`); continue; }
    const o = matchOp(spec.ops, r.method, r.path);
    if (o) {
      noteLiteralOnParam(lits, o, r, spec.base);
      matched.push([r, o]);
      continue;
    }
    const known = pathKnown(spec.ops, r.path);
    const kind = noiseKind(r, known, opt);
    if (kind) noise.push({ ...r, kind });
    else if (known && spec.ops.filter((op) => op.re.test(r.path)).every((op) => wordOnParam(op, r.path, spec.base))) shadow.push({ ...r, kind: 'path_not_in_spec' });
    else shadow.push({ ...r, kind: known ? 'method_not_in_spec' : 'path_not_in_spec' });
  }

  // A word (e.g. /orders/export) that landed on a parameter ({id}) is most likely its own, undocumented route —
  // unless the same parameter receives many different words (then it is a real slug parameter).
  /** @type {Map<string, string>} path → matched template */
  const separate = new Map();
  for (const { op, values } of lits.values()) {
    if (values.size > 3) continue;
    for (const p of values.keys()) separate.set(`${op.method} ${p}`, op.path);
  }

  for (const [r, o] of matched) {
    // Always counted into the operation (a real slug like /categories/books must not look "not called");
    // the word is only reported as a hint in `ambiguous`.
    {
      const x = /** @type {any} */ (byOp.get(o));
      x.calls += r.calls;
      x.rows++;
      if (r.first_seen && (!x.first_seen || r.first_seen < x.first_seen)) x.first_seen = r.first_seen;
      if (r.last_seen > x.last_seen) x.last_seen = r.last_seen;
      for (const [c, n] of r.status) x.status.set(c, (x.status.get(c) || 0) + n);
      if (r.dur5xx) x.dur5xx = addDur(x.dur5xx, r.dur5xx);
    }
  }

  let endpoints = ops.map((x) => {
    const s5 = sumStatus(x.status, (c) => c >= 500);
    let cls = x.calls === 0 ? 'not_seen' : x.calls < RARE ? 'rare' : 'used';
    if (x.op.deprecated && x.calls > 0) cls = 'deprecated_in_use';
    return {
      method: x.op.method,
      path: x.op.path,
      operationId: x.op.operationId,
      deprecated: x.op.deprecated,
      class: cls,
      calls: x.calls,
      first_seen: x.first_seen,
      last_seen: x.last_seen,
      status: x.status,
      errors5xx: s5,
      ...(x.dur5xx ? { dur5xx: x.dur5xx, took5xx: summarizeDur(x.dur5xx) } : {}),
      periodicHint: x.calls === 0 && /report|export|monthly|annual|yearly|close|reconcil|batch|cron|job|sync|upload|import/i.test(x.op.path),
    };
  });
  // Without a spec every operation comes from the traffic: one with no calls (an op built from rows that a more
  // specific op took, or from days outside this window) is not "not called", it is not there.
  if (spec.trafficOnly) endpoints = endpoints.filter((e) => e.calls > 0);
  let twinsMerged = 0;
  if (twinsOn(spec, opt)) {
    const tw = twinPaths(spec);
    /** @type {Map<string, any>} */
    const merged = new Map();
    const out = [];
    for (const e of endpoints) {
      if (!((e.method === 'PUT' || e.method === 'PATCH') && tw.has(e.path))) { out.push(e); continue; }
      const m = merged.get(e.path);
      if (!m) { const x = { ...e, method: 'PUT|PATCH', status: new Map(e.status), ...(e.dur5xx ? { dur5xx: new Map(e.dur5xx) } : {}), twin: true }; merged.set(e.path, x); out.push(x); continue; }
      twinsMerged++;
      m.calls += e.calls;
      m.errors5xx += e.errors5xx;
      m.deprecated = m.deprecated && e.deprecated;
      m.operationId = m.operationId || e.operationId;
      if (e.first_seen && (!m.first_seen || e.first_seen < m.first_seen)) m.first_seen = e.first_seen;
      if (e.last_seen > m.last_seen) m.last_seen = e.last_seen;
      for (const [c, n] of e.status) m.status.set(c, (m.status.get(c) || 0) + n);
      if (e.dur5xx) { m.dur5xx = addDur(m.dur5xx, e.dur5xx); m.took5xx = summarizeDur(m.dur5xx); }
    }
    for (const m of merged.values()) {
      m.class = m.calls === 0 ? 'not_seen' : m.calls < RARE ? 'rare' : 'used';
      if (m.deprecated && m.calls > 0) m.class = 'deprecated_in_use';
      m.periodicHint = m.calls === 0 && m.periodicHint;
    }
    endpoints = out;
  }

  // Undocumented endpoints answer 5xx too: they belong in the 5xx lists, marked `undocumented`.
  for (const x of shadow) {
    /** @type {any} */ (x).errors5xx = sumStatus(x.status, (c) => c >= 500);
    // a debug/admin path answering 2xx (one rule for every report)
    if (RISKY.test(x.path) && sumStatus(x.status, (c) => c >= 200 && c < 300)) /** @type {any} */ (x).risky = true;
    if (x.dur5xx) /** @type {any} */ (x).took5xx = summarizeDur(x.dur5xx);
  }
  /** @type {any[]} */
  const with5xx = [...endpoints, ...shadow.filter((x) => /** @type {any} */ (x).errors5xx > 0).map((x) => (spec.trafficOnly ? x : Object.assign(x, { undocumented: true })))];
  const serverErrors = with5xx
    .filter((e) => overThreshold(e.errors5xx, e.calls, { errorShare: ERR_SHARE, errorMin: ERR_MIN, errorCount: ERR_COUNT }))
    .sort((a, b) => b.errors5xx / b.calls - a.errors5xx / a.calls);

  // 5xx that did not pass the threshold, and endpoints with many client errors (4xx).
  const errorsBelow = with5xx
    .filter((e) => e.errors5xx > 0 && !serverErrors.includes(e))
    .sort((a, b) => b.errors5xx - a.errors5xx);
  const clientErrors = endpoints
    .map((e) => ({ e, n: sumStatus(e.status, (c) => c >= 400 && c < 500 && c !== 404 && c !== 401) }))
    .filter(({ e, n }) => n >= ERR_MIN && e.calls > 0 && n / e.calls >= 0.1)
    .sort((a, b) => b.n / b.e.calls - a.n / a.e.calls)
    .map(({ e, n }) => ({ method: e.method, path: e.path, calls: e.calls, errors4xx: n, status: e.status }));
  // Words seen on a parameter can be customer data (slugs, names): unless words are shown, only words from the spec's
  // own vocabulary are printed; others become {word}, merged per operation with the number of distinct values.
  const mode = opt.words || 'show';
  const vocab = mode === 'show' ? null : specVocabulary(spec);
  /** @type {Map<string, { method: string, path: string, matched: string, calls: number, values: number, seen: Set<string> }>} */
  const amb = new Map();
  for (const [r, o] of matched) {
    if (!separate.has(`${o.method} ${r.path}`)) continue;
    const path = vocab ? maskWords(r.path, vocab) : r.path;
    const k = `${o.method} ${path} ${o.path}`;
    const a = amb.get(k) || { method: o.method, path, matched: o.path, calls: 0, values: 0, seen: new Set() };
    a.calls += r.calls;
    a.seen.add(r.path);
    a.values = a.seen.size;
    amb.set(k, a);
  }
  /** @type {Array<{ method: string, path: string, matched: string, calls: number, values: number }>} */
  const ambiguous = [...amb.values()].map(({ seen, ...a }) => a) // eslint-disable-line no-unused-vars
    .sort((a, b) => b.calls - a.calls);

  const days = opt.days ?? inferDays(rows);
  const confidence = days == null ? 'low' : days >= 90 ? 'high' : days >= 35 ? 'medium' : 'low';
  const shadowCalls = shadow.reduce((s, r) => s + r.calls, 0);
  const count = (/** @type {string} */ c) => endpoints.filter((e) => e.class === c).length;

  return {
    api: { title: spec.title, version: spec.version, base: spec.base, ...(/** @type {any} */ (spec).trafficOnly ? { trafficOnly: true } : {}),
      ...(omittedSeen.size ? { omittedEndpoints: omittedSeen.size, omittedRequests } : {}), ...(opt.words ? { words: opt.words } : {}) },
    window: { days, from: minOf(rows, 'first_seen'), to: maxOf(rows, 'last_seen'), confidence },
    totals: {
      operations: endpoints.length,
      requests: total,
      rows: rows.length,
      used: count('used'),
      rare: count('rare'),
      ...(spec.trafficOnly ? {} : { not_seen: count('not_seen') }),
      deprecated_in_use: count('deprecated_in_use'),
      shadow: shadow.length,
      shadowRequests: shadowCalls,
      noise: noise.length,
      noiseRequests: noise.reduce((s, r) => s + r.calls, 0),
      serverErrors: serverErrors.length,
      serverErrorsBelowThreshold: errorsBelow.length,
      clientErrors: clientErrors.length,
      ambiguous: ambiguous.length,
      twinsMerged,
    },
    thresholds: { rare: RARE, errorShare: ERR_SHARE, errorMin: ERR_MIN, errorCount: ERR_COUNT },
    endpoints,
    shadow: shadow.sort((a, b) => b.calls - a.calls),
    noise: noise.sort((a, b) => b.calls - a.calls),
    serverErrors,
    errorsBelow,
    clientErrors,
    ambiguous,
  };
}

/**
 * A server-error finding: (5xx share ≥ errorShare AND 5xx ≥ errorMin) OR 5xx ≥ errorCount (when set).
 * @param {number} e5 @param {number} calls @param {{ errorShare: number, errorMin: number, errorCount?: number|null }} th
 */
export function overThreshold(e5, calls, th) {
  if (!(calls > 0) || !(e5 > 0)) return false;
  return (e5 >= th.errorMin && e5 / calls >= th.errorShare) || (th.errorCount != null && e5 >= th.errorCount);
}

/** Over the threshold only because of --error-count (the share is below it). @param {number} e5 @param {number} calls @param {{ errorShare: number, errorMin: number, errorCount?: number|null }} th */
export function overByCount(e5, calls, th) {
  return overThreshold(e5, calls, th) && !(e5 >= th.errorMin && e5 / calls >= th.errorShare);
}

/** The rule in words. @param {{ errorShare: number, errorMin: number, errorCount?: number|null }} th */
export function ruleText(th) {
  return `5xx ≥ ${+(th.errorShare * 100).toFixed(3)}% of calls and ≥ ${th.errorMin} responses${th.errorCount != null ? `, or ≥ ${th.errorCount} responses at any share` : ''}`;
}

/** Debug, admin and infrastructure paths: worth a look when they answer 2xx. */
export const RISKY = /(^|\/)(debug|actuator|admin|wp-(admin|login)|internal|metrics|env|config|\.env|\.git|phpinfo|console|swagger|api-docs|heapdump|trace|pprof|vars|server-status)(\/|$|\.)/i;

/**
 * A word in the path sits on a parameter of this operation.
 * @param {Operation} op @param {string} path @param {string} base
 */
function wordOnParam(op, path, base) {
  let p = path;
  if (base && p.startsWith(base + '/')) p = p.slice(base.length);
  const seen = p.split('/').filter(Boolean);
  const tpl = op.path.split('/').filter(Boolean);
  return seen.length === tpl.length && tpl.some((t, i) => /^\{[^}]+\}$/.test(t) && /^[a-z][a-z_-]{1,40}$/i.test(seen[i]));
}

/**
 * Remember observed literal segments that sit on a spec parameter.
 * @param {Map<string, { op: Operation, values: Map<string, number> }>} lits
 * @param {Operation} op @param {UsageRow} r @param {string} base
 */
function noteLiteralOnParam(lits, op, r, base) {
  if (!op.params) return;
  let p = r.path;
  if (base && p.startsWith(base + '/')) p = p.slice(base.length);
  const seen = p.split('/').filter(Boolean);
  const tpl = op.path.split('/').filter(Boolean);
  if (seen.length !== tpl.length) return;
  tpl.forEach((t, i) => {
    const v = seen[i];
    if (!/^\{[^}]+\}$/.test(t) || v === '{id}' || !/^[a-z][a-z_-]{1,40}$/i.test(v)) return;
    const k = `${op.method} ${op.path} #${i}`;
    if (!lits.has(k)) lits.set(k, { op, values: new Map() });
    const m = /** @type {any} */ (lits.get(k)).values;
    m.set(r.path, (m.get(r.path) || 0) + r.calls);
  });
}

/**
 * @param {UsageRow} r
 * @param {boolean} known
 * @param {Options} opt
 */
export function noiseKind(r, known, opt) {
  return noiseKindOf(r, known, opt);
}

/**
 * "METHOD path" of every pair classify sets aside as noise, judged over the whole table (all days and hours summed),
 * so per-day and per-hour views (perDay, "What changed today") leave out exactly the noise of the report.
 * @param {any[]} rows @param {{ ops: any[] }} spec @param {{ keepPreflight?: boolean }} [opt] @returns {Set<string>}
 */
export function noiseKeys(rows, spec, opt = {}) {
  /** @type {Map<string, any>} */
  const whole = new Map();
  for (const r of rows) addRow(whole, { ...r, day: undefined, hour: undefined }, { template: false });
  // cheap checks first: only a candidate (preflight, scanner path, 404/405 only) is matched against the spec
  return new Set([...whole.values()].filter((x) => (noiseKind(x, true, opt) || noiseKind(x, false, opt)) && !matchOp(spec.ops, x.method, x.path)
    && noiseKind(x, pathKnown(spec.ops, x.path), opt)).map((x) => `${x.method} ${x.path}`));
}

/** @param {any} r @param {boolean} known @param {any} opt */
function noiseKindOf(r, known, opt) {
  if (!opt.keepPreflight && (r.method === 'OPTIONS' || r.method === 'HEAD')) return 'preflight';
  if (PROBE.some((re) => re.test(r.path)) && !sumStatus(r.status, (c) => c >= 200 && c < 300)) return 'probe';
  const all = sumStatus(r.status, () => true);
  const notFound = sumStatus(r.status, (c) => c === 404 || c === 405);
  if (!known && all > 0 && notFound === all) return 'not_found_only';
  return null;
}

/**
 * @param {Map<string, number>} m
 * @param {(code: number) => boolean} pred
 */
export function sumStatus(m, pred) {
  let s = 0;
  for (const [c, n] of m) {
    const code = /^[1-5]xx$/i.test(c) ? Number(c[0]) * 100 : Number(c); // status classes (5xx) count as their class
    if (pred(code)) s += n;
  }
  return s;
}

/** @param {UsageRow[]} rows */
function inferDays(rows) {
  const a = minOf(rows, 'first_seen');
  const b = maxOf(rows, 'last_seen');
  if (!a || !b) return null;
  let d = (Date.parse(b) - Date.parse(a)) / 86400e3;
  // daily buckets (Prometheus, Datadog rollups) stamp each day at 00:00 — the last bucket still covers a whole day
  if (/T00:00:00(\.000)?Z$/.test(a) && /T00:00:00(\.000)?Z$/.test(b)) d += 1;
  return Number.isFinite(d) ? Math.max(1, Math.round(d)) : null;
}

/** @param {UsageRow[]} rows @param {'first_seen'|'last_seen'} k */
function minOf(rows, k) {
  return rows.map((r) => r[k]).filter(Boolean).sort()[0] || '';
}
/** @param {UsageRow[]} rows @param {'first_seen'|'last_seen'} k */
function maxOf(rows, k) {
  return rows.map((r) => r[k]).filter(Boolean).sort().at(-1) || '';
}
