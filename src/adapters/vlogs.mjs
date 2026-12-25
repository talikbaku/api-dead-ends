// @ts-check
// VictoriaLogs, straight over its HTTP API (LogsQL): the usage table and, optionally, error texts behind 5xx.
// Read-only: only /select/logsql/field_names and /select/logsql/query. Fields are detected from the data
// (gateway access logs: Kong, APISIX, nginx, Envoy, OpenTelemetry names), so no preset is needed.
// IDs (UUIDs, numbers) are folded on the server; the rest of the path templating happens here.

import { maskText, goodTraceId, traceKind, keepPoints, timelineStep, doubleRecordWarning, TWIN_MS } from './errortexts.mjs';
import { templatePath } from '../template.mjs';
import { DUR_KEYS, pickDuration, guessUnit, unitUnclear, vlBuckets } from '../duration.mjs';
import { cleanText } from '../usage.mjs';
import { UNSAFE } from '../textsafe.mjs';

/** Strip control, zero-width and bidi characters before printing server text. @param {unknown} x */
const plain = (x) => String(x).replace(UNSAFE, ' ');

/** A JSON array that LogsQL stats return as a string (uniq_values). @param {unknown} x @returns {unknown[]} */
function jsonArray(x) {
  if (Array.isArray(x)) return x;
  if (typeof x !== 'string') return [];
  try { const a = JSON.parse(x); return Array.isArray(a) ? a : []; } catch { return []; }
}


export const VL_CANDIDATES = {
  method: ['method', 'request.method', 'http.request.method', 'http.method', 'http_method', 'req.method', 'request_method'],
  path: ['http.route', 'path', 'request.uri', 'url.path', 'uri', 'http.target', 'url.original', 'request_uri', 'req.url', 'request.path'],
  status: ['status', 'response.status', 'http.response.status_code', 'http.status_code', 'status_code', 'http_status', 'res.statusCode', 'response_code'],
  trace: ['trace_id', 'traceId', 'trace.id', 'x-trace-id', 'traceid', 'request_id', 'x-request-id'],
  host: ['host', 'http.host', 'request.host', 'url.domain', 'server.address', 'http.request.header.host', 'authority', 'x-forwarded-host'],
  level: ['level', 'log.level', 'severity', 'severity_text', 'levelname', 'lvl'],
};

/** Default text match for error records when no level field exists (LogsQL regexp on the message field). */
export const DEFAULT_ERROR_MATCH = '(?i)(error|exception|fatal|panic|traceback|failed|failure|timeout|refused|denied|undefined|nil|null pointer)';
/** Level values that count as errors. */
const ERROR_LEVELS = '(?i)^(err|error|fatal|crit|critical|alert|emerg|emergency|panic|severe)';
const WARN_LEVELS = '(?i)^(warn|warning|err|error|fatal|crit|critical|alert|emerg|emergency|panic|severe)';

/** A comma-separated list of names → LogsQL in(...) values. @param {string|string[]} x */
function inList(x) {
  const a = (Array.isArray(x) ? x : String(x).split(',')).map((v) => String(v).trim()).filter(Boolean);
  if (!a.length) throw new Error('empty list');
  return a.map((v) => JSON.stringify(v)).join(',');
}

/** LogsQL field name: plain names as is, anything else quoted. @param {string} f */
export function fq(f) {
  return /^[A-Za-z_][\w.]*$/.test(f) && f !== '_time' ? f : JSON.stringify(f);
}

/**
 * Pick the most filled field of each kind. Explicit names win.
 * @param {Map<string, number>} hits field name → records that have it
 * @param {{ methodField?: string, pathField?: string, statusField?: string, traceField?: string, hostField?: string }} [o]
 */
export function pickVlFields(hits, o = {}) {
  const best = (/** @type {string[]} */ c) => c.filter((n) => (hits.get(n) || 0) > 0).sort((a, b) => (hits.get(b) || 0) - (hits.get(a) || 0))[0] || null;
  return {
    methodField: o.methodField || best(VL_CANDIDATES.method),
    pathField: o.pathField || best(VL_CANDIDATES.path),
    statusField: o.statusField || best(VL_CANDIDATES.status),
    traceField: o.traceField || best(VL_CANDIDATES.trace),
    hostField: o.hostField || best(VL_CANDIDATES.host),
  };
}

/** Server-side folding: query string off, UUIDs and numeric segments → {id}. Keeps the result small. @param {string} p */
export function foldPipes(p) {
  const f = fq(p);
  return [
    `replace_regexp ("\\\\?.*", "") at ${f}`,
    `replace_regexp ("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}", "{id}") at ${f}`,
    `replace_regexp ("/[0-9]+(/|$)", "/{id}$1") at ${f}`,
    `replace_regexp ("/[0-9]+(/|$)", "/{id}$1") at ${f}`,
  ].join(' | ');
}

/**
 * The base filter: service, extra LogsQL filter, exclusions.
 * @param {{ service?: string, serviceField?: string, accessFilter?: string, excludeFilter?: string }} o
 */
export function baseFilter(o) {
  const parts = [];
  if (o.service) parts.push(`${fq(o.serviceField || 'container_name')}:${JSON.stringify(o.service)}`);
  if (o.accessFilter) parts.push(`(${o.accessFilter})`);
  if (o.excludeFilter) parts.push(`-(${o.excludeFilter})`);
  return parts.join(' ') || '*';
}

/**
 * @typedef {(path: string, params: Record<string, string>) => Promise<string>} VlRequest  returns the response body
 * @typedef {{ service?: string, serviceField?: string, accessFilter?: string, excludeFilter?: string, days?: number,
 *   daily?: boolean, hourly?: boolean, methodField?: string, pathField?: string, statusField?: string, traceField?: string,
 *   errorField?: string, errors?: boolean, errorHours?: number, maxRows?: number, now?: number, keep?: Iterable<string>, log?: (s: string) => void,
 *   errorService?: string, errorLevel?: string, errorMatch?: string, host?: string, hostField?: string, durationField?: string, durationUnit?: string }} VlOptions
 */

/** @param {VlRequest} request @param {VlOptions} o */
export async function fetchVictoriaLogs(request, o) {
  const log = o.log || (() => {});
  const now = o.now ?? Date.now();
  const days = o.days ?? 7;
  let base = baseFilter(o);
  let scope = baseFilter({ service: o.service, serviceField: o.serviceField });
  const kept = [o.accessFilter ? `(${o.accessFilter})` : '', o.excludeFilter ? `-(${o.excludeFilter})` : ''].filter(Boolean).join(' ');
  const iso = (/** @type {number} */ t) => new Date(t).toISOString();

  // 1. detect fields on the last day of data
  const fnBody = await request('/select/logsql/field_names', { query: base, start: iso(now - 864e5), end: iso(now) });
  /** @type {Map<string, number>} */
  const hits = new Map();
  for (const x of parseFieldNames(fnBody)) hits.set(x.value, x.hits);
  if (!hits.size) throw new Error(`VictoriaLogs: no records for ${base} in the last 24 h. Check --service / --service-field (default container_name) or pass --access-filter '<LogsQL>'.`);
  const F = pickVlFields(hits, o);
  if (!F.methodField || !F.pathField || !F.statusField) {
    const names = plain([...hits.keys()].filter((n) => !n.startsWith('_')).slice(0, 40).join(', ')).slice(0, 600);
    throw new Error(`VictoriaLogs: could not find the ${!F.methodField ? 'method' : !F.pathField ? 'path' : 'status'} field. Fields seen: ${names}. Pass --method-field / --path-field / --status-field.`);
  }
  // request duration (optional): a named field, or the most filled candidate; unit from the name or the median
  /** @type {{ field: string, unit: 'ns'|'us'|'ms'|'s', guessed: boolean } | null} */
  let dur = null;
  const dp = pickDuration(hits, { field: o.durationField, unit: o.durationUnit });
  if (dp) {
    let unit = dp.unit, guessed = false;
    if (!unit) {
      // unit from the median and the largest value; values that fit both ms and s → no duration, ask for --duration-unit
      guessed = true;
      let p50 = null, mx = null;
      try {
        const j = parseLines(await request('/select/logsql/query', { query: `${base} ${fq(dp.field)}:* | stats quantile(0.5, ${fq(dp.field)}) p50, max(${fq(dp.field)}) mx`, start: iso(now - 864e5), end: iso(now) }))[0];
        const num = (/** @type {unknown} */ v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
        if (j) { p50 = num(j.p50); mx = num(j.mx); }
      } catch { /* unknown: asked for below */ }
      unit = guessUnit(p50, mx);
      if (!unit) log(plain(unitUnclear(dp.field, p50, mx)));
    }
    if (unit) dur = { field: dp.field, unit, guessed };
  }
  log(plain(`Fields: method=${F.methodField} path=${F.pathField} status=${F.statusField}${F.traceField ? ` trace=${F.traceField}` : ''}${F.hostField ? ` host=${F.hostField}` : ''}${dur ? ` duration=${dur.field} (${dur.unit}${dur.guessed ? ', guessed from the values; --duration-unit to change' : ''})` : ''}`));

  // 1b. one API or several? Gateways log every host they serve; mixing them makes other APIs look undocumented.
  if (o.host) {
    if (!F.hostField) throw new Error('VictoriaLogs: --host given but no host field found. Pass --host-field.');
    base = `${base} ${fq(F.hostField)}:in(${inList(o.host)})`;
    scope = `${scope} ${fq(F.hostField)}:in(${inList(o.host)})`;
    log(plain(`Host filter: ${F.hostField} in ${o.host}`.slice(0, 200)));
  } else if (F.hostField && !(o.accessFilter || '').includes(F.hostField)) {
    const h = fq(F.hostField);
    const hq = `${base} ${h}:* | stats by (${h}) count() n | sort by (n desc) | limit 6`;
    const hostsSeen = parseLines(await request('/select/logsql/query', { query: hq, start: iso(now - 864e5), end: iso(now) }))
      .map((j) => ({ v: plain(j[F.hostField] ?? '').slice(0, 60), n: Number(j.n) || 0 })).filter((x) => x.v);
    if (hostsSeen.length > 1) {
      log(`WARNING: ${plain(F.hostField)} has ${hostsSeen.length > 5 ? 'more than 5' : hostsSeen.length} values in the last 24 h (top: ${hostsSeen.slice(0, 5).map((x) => `${x.v} (${x.n})`).join(', ')}). If these are different APIs, pass --host <name> to keep one: other APIs' endpoints would show up as undocumented. A host field may also be a machine name; then ignore this.`);
    }
  }

  // 1c. two records per failed request? 5xx records against distinct trace ids in the last hour (counts only)
  /** @type {any} */
  let doubleRecords = null;
  if (F.traceField) {
    try {
      const dq = `${base} ${fq(F.statusField)}:>=500 ${fq(F.traceField)}:* | stats count() n, count_uniq(${fq(F.traceField)}) u`;
      const j = parseLines(await request('/select/logsql/query', { query: dq, start: iso(now - 3600e3), end: iso(now) }))[0];
      if (j && j.n != null && j.u != null) {
        doubleRecords = doubleRecordWarning(Number(j.n), Number(j.u), { accessFilter: o.accessFilter, hint: "--access-filter '<LogsQL filter that matches only the access records>'" });
        if (doubleRecords.warning) log(plain(doubleRecords.warning));
      }
    } catch { /* optional */ }
  }

  // 2. usage, one day at a time
  const m = fq(F.methodField), p = fq(F.pathField), s = fq(F.statusField);
  const bucket = o.hourly ? '_time:1h, ' : o.daily ? '_time:1d, ' : '';
  const maxRows = o.maxRows ?? (o.hourly ? 200000 : 50000);
  const rows = [];
  const truncated = [];
  const dayMs = 864e5;
  const start0 = Math.floor((now - days * dayMs) / dayMs) * dayMs;
  for (let t = start0; t < now; t += dayMs) {
    const end = Math.min(t + dayMs, now);
    const durStats = dur ? `, ${vlBuckets(fq(dur.field), dur.unit)}` : '';
    const q = `${base} ${m}:* ${p}:* ${s}:* | ${foldPipes(F.pathField)} | stats by (${bucket}${m}, ${p}, ${s}) count() calls, min(_time) first_seen, max(_time) last_seen${durStats} | sort by (calls desc) | limit ${maxRows + 1}`;
    const body = await request('/select/logsql/query', { query: q, start: iso(t), end: iso(end) });
    const got = parseLines(body);
    if (got.length > maxRows) { truncated.push(iso(t).slice(0, 10)); got.length = maxRows; }
    for (const j of got) {
      const calls = Number(j.calls) || 0;
      const path = j[F.pathField];
      if (!calls || !path) continue;
      const time = j._time ? String(j._time) : '';
      const st = String(j[F.statusField] ?? '');
      rows.push({
        method: String(j[F.methodField] || ''), path: String(path), calls,
        first_seen: String(j.first_seen || time), last_seen: String(j.last_seen || time),
        status: /^\d{3}$/.test(st) ? `${st}:${calls}` : '',
        ...(dur ? (() => {
          const d = DUR_KEYS.map((k, i) => [k, Number(j[`d${i}`]) || 0]).filter(([, n]) => Number(n) > 0).map(([k, n]) => `${k}:${n}`).join('|');
          return { dur: d, ...(/^5\d\d$/.test(st) ? { dur5xx: d } : {}) };
        })() : {}),
        ...((o.daily || o.hourly) ? { day: (time || iso(t)).slice(0, 10) } : {}),
        ...(o.hourly && time ? { hour: time.slice(0, 13) } : {}),
      });
    }
    log(`${iso(t).slice(0, 10)} ok (${got.length} groups)`);
  }
  if (truncated.length) log(`WARNING: more than ${maxRows} method+path+status groups on ${truncated.join(', ')} — only the biggest kept. Narrow with --service / --access-filter or raise --max-rows.`);

  // 3. error texts behind 5xx: other records (app logs) in the same traces
  let errors = null;
  if (o.errors) {
    if (!F.traceField) log('No trace id field found — error texts skipped. Pass --trace-field.');
    else {
      if (/request/i.test(F.traceField)) log(`Note: ${plain(F.traceField)} is a request id set by clients; error texts are taken only from records that share it.`);
      // the usage table is the main result: a failure here must not lose it
      try {
        errors = await collectVlErrors(request, { ...F, traceField: F.traceField, base, ...(kept ? { scope, kept } : {}), errorField: o.errorField || '_msg', hours: o.errorHours ?? 24, now, keep: o.keep ? new Set(o.keep) : undefined,
          errorService: o.errorService, serviceField: o.serviceField, errorLevel: o.errorLevel, errorMatch: o.errorMatch, accessFilter: o.accessFilter, doubled: !!doubleRecords?.doubled, log });
      }
      catch (e) { log(`Error texts skipped: ${plain(String(/** @type {Error} */ (e).message)).slice(0, 200)}`); }
    }
  }
  if (errors && doubleRecords?.doubled) errors.doubleRecords = (({ warning, ...x }) => x)(doubleRecords); // eslint-disable-line no-unused-vars
  return { rows, truncated, fields: F, errors, doubleRecords, ...(dur ? { duration: dur } : {}) };
}

/**
 * Error texts behind 5xx. Reads only records that (1) share a trace id with a 5xx access record, (2) have no
 * status (application logs, not access lines), (3) are error-level — by the level field when there is one,
 * otherwise by an error-looking message — and (4) come from --error-service when given. Trace ids that appear on
 * more than one access record are dropped: a client can resend a trace id (traceparent) to pull in other logs.
 * @param {VlRequest} request
 * `scope` (service and host only) and `kept` (--access-filter / --exclude-filter as one LogsQL filter): see the twin check below.
 * @param {{ methodField: string, pathField: string, statusField: string, traceField: string, errorField: string, base: string, scope?: string, kept?: string, hours: number, now: number,
 *   top?: number, keep?: Set<string>, errorService?: string, serviceField?: string, errorLevel?: string, errorMatch?: string, levelField?: string, log?: (s: string) => void,
 *   accessFilter?: string, doubled?: boolean }} o  accessFilter: the --access-filter LogsQL (the twin's access record is left out); doubled: the double-record check fired
 */
export async function collectVlErrors(request, o) {
  const log = o.log || (() => {});
  const iso = (/** @type {number} */ t) => new Date(t).toISOString();
  const range = { start: iso(o.now - o.hours * 3600e3), end: iso(o.now) };
  const m = fq(o.methodField), p = fq(o.pathField), s = fq(o.statusField), tr = fq(o.traceField), ef = fq(o.errorField);
  const level = o.errorLevel || 'error';
  if (!['error', 'warn', 'any'].includes(level)) throw new Error('--error-level must be error, warn or any');
  // filters on the error records
  const svcF = o.errorService ? `${fq(o.serviceField || 'container_name')}:in(${inList(o.errorService)})` : '';
  let levelField = o.levelField || null;
  if (level !== 'any' && !levelField) {
    // the level field of the application logs (not of the gateway): look at records without a status
    const fn = await request('/select/logsql/field_names', { query: `${tr}:* -${s}:* ${svcF}`.trim(), ...range });
    /** @type {Map<string, number>} */
    const h = new Map();
    for (const x of parseFieldNames(fn)) h.set(x.value, x.hits);
    levelField = VL_CANDIDATES.level.filter((n) => (h.get(n) || 0) > 0).sort((a, b) => (h.get(b) || 0) - (h.get(a) || 0))[0] || null;
  }
  const lvlF = level === 'any' ? ''
    : levelField ? `${fq(levelField)}:~${JSON.stringify(level === 'warn' ? WARN_LEVELS : ERROR_LEVELS)}`
      : `${ef}:~${JSON.stringify(o.errorMatch || DEFAULT_ERROR_MATCH)}`;
  const topQ = `${o.base} ${s}:>=500 ${tr}:* | ${foldPipes(o.pathField)} | stats by (${m}, ${p}) count() e5, count_uniq(${tr}) e5u, uniq_values(${tr}) limit 300 traces | sort by (e5 desc) | limit ${o.top ?? 5}`;
  const top = parseLines(await request('/select/logsql/query', { query: topQ, ...range }));
  const step = timelineStep(o.hours);
  const endpoints = [];
  let reused = 0, twins = 0, distinctUsed = false;
  for (const b of top) {
    let traces = jsonArray(b.traces).map(String).filter(goodTraceId);
    /** @type {Set<string>} */
    const twinSet = new Set();
    if (traces.length) {
      // A trace id on more than one access record was resent by a client (or reused): never read its logs.
      // Exception: exactly two records of one request (same path and status, seconds apart) — see traceKind.
      // o.base already holds --access-filter / --exclude-filter, so `n` counts the records the usage table counts.
      // With --access-filter / --exclude-filter (o.kept), every record of the trace is counted (o.scope: service and host
      // only), and `k` counts the records those filters keep: two kept records are two requests.
      const kept = o.kept && o.scope ? `, count() if (${o.kept}) k` : '';
      const rq = `${kept ? o.scope : o.base} ${s}:* ${tr}:in(${traces.map((x) => JSON.stringify(x)).join(',')}) | stats by (${tr}) count() n${kept}, count_uniq(${p}) np, count_uniq(${s}) ns, min(_time) t0, max(_time) t1 | filter n:>1`;
      const many = new Set();
      for (const x of parseLines(await request('/select/logsql/query', { query: rq, ...range }))) {
        const key = String(x[o.traceField] ?? '');
        const num = (/** @type {unknown} */ v) => (v == null || v === '' ? null : Number(v));
        const kind = traceKind({ n: Number(x.n) || 0, kept: kept ? num(x.k) ?? 2 : null, paths: num(x.np), statuses: num(x.ns), first: x.t0 ? Date.parse(String(x.t0)) : null, last: x.t1 ? Date.parse(String(x.t1)) : null });
        if (kind === 'twin') twinSet.add(key);
        else if (kind === 'reused') many.add(key);
      }
      const before = traces.length;
      traces = traces.filter((x) => !many.has(x));
      reused += before - traces.length;
      twins += [...twinSet].filter((x) => traces.includes(x)).length;
    }
    const messages = [];
    if (traces.length) {
      const plain = traces.filter((x) => !twinSet.has(x)), tw = traces.filter((x) => twinSet.has(x));
      const list = (/** @type {string[]} */ a) => a.map((x) => JSON.stringify(x)).join(',');
      // not limited to the gateway: the error is usually written by the app behind it (narrow with --error-service).
      // Ordinary traces: records without a status; twins: also the record with a status that carries the error text.
      // With --access-filter the twin's access record is left out: only the other record carries the error text.
      const twinPart = o.accessFilter ? `(${tr}:in(${list(tw)}) -(${o.accessFilter}))` : `${tr}:in(${list(tw)})`;
      const who = !tw.length ? `${tr}:in(${list(traces)}) -${s}:*`
        : plain.length ? `${tr}:in(${list(traces)}) (-${s}:* or ${twinPart})` : twinPart;
      const q = `${who} ${ef}:* ${svcF} ${lvlF} | stats by (${ef}) count() n, min(_time) first, uniq_values(${tr}) limit 1 ex | sort by (n desc) | limit 50`.replace(/ {2,}/g, ' ');
      /** @type {Map<string, { text: string, count: number, firstSeen: string, trace: string }>} */
      const grouped = new Map();
      for (const x of parseLines(await request('/select/logsql/query', { query: q, ...range }))) {
        const text = maskText(String(x[o.errorField] ?? ''));
        if (!text.trim()) continue;
        const g = grouped.get(text) || { text, count: 0, firstSeen: String(x.first || ''), trace: String(jsonArray(x.ex)[0] ?? '').slice(0, 80) };
        g.count += Number(x.n) || 0;
        if (x.first && String(x.first) < g.firstSeen) g.firstSeen = String(x.first);
        grouped.set(text, g);
      }
      messages.push(...[...grouped.values()].sort((a, c) => c.count - a.count).slice(0, 8));
    }
    const m0 = String(b[o.methodField] || '').toUpperCase();
    // 5xx per minute for this endpoint (counts only)
    /** @type {Array<[string, number]>} */
    let pts = [];
    try {
      const mv = String(b[o.methodField] ?? ''), pv = String(b[o.pathField] ?? '');
      const tq = `${o.base} ${s}:>=500 ${tr}:* | ${foldPipes(o.pathField)} | filter ${m}:=${JSON.stringify(mv)} ${p}:=${JSON.stringify(pv)} | stats by (_time:${step}m) count() n`;
      pts = parseLines(await request('/select/logsql/query', { query: tq, ...range })).map((x) => /** @type {[string, number]} */ ([String(x._time || ''), Number(x.n) || 0]));
    } catch { /* the timeline is optional */ }
    const points = keepPoints(pts);
    const e5 = Number(b.e5) || 0, e5u = Number(b.e5u);
    // 5xx = distinct trace ids only for doubled records (twins, or the double-record check) without --access-filter
    const useDistinct = !o.accessFilter && (twinSet.size > 0 || !!o.doubled) && Number.isFinite(e5u) && e5u > 0 && e5u <= e5;
    if (useDistinct) distinctUsed = true;
    endpoints.push({ method: /^[A-Z]{1,10}$/.test(m0) ? m0 : 'OTHER', path: cleanText(templatePath(String(b[o.pathField] || ''), { keep: o.keep })),
      errors5xx: useDistinct ? e5u : e5, records5xx: e5, traces: traces.length, messages,
      ...(points.length ? { timeline: { stepMinutes: step, points } } : {}) });
  }
  if (reused) log(`Error texts: ${reused} trace id(s) seen on more than one request were skipped.`);
  if (twins) log(`Error texts: ${twins} trace id(s) with two records of one request (same path and status, ≤ ${TWIN_MS / 1000} s apart) read once.`);
  const how = [
    level === 'any' ? 'any level' : levelField ? `${levelField} = ${level}${level === 'warn' ? ' or worse' : ''}` : `message matches an error pattern${o.errorMatch ? ' (--error-match)' : ''}`,
    o.errorService ? `services: ${o.errorService}` : 'any service',
  ].join('; ');
  return {
    since: `last ${o.hours} h`,
    note: plain(`Records without a status in the same traces as the 5xx responses (up to 300 traces per endpoint), last ${o.hours} h; ${how}; trace ids shared by several requests skipped${twins ? '; two records of one request read once' : ''}; ${distinctUsed ? '5xx = distinct trace ids (two records per request)' : '5xx = 5xx records'}. Digits, UUIDs, e-mails and secret-looking values masked.`).slice(0, 400),
    fields: { trace: o.traceField, error: o.errorField, ...(levelField && level !== 'any' ? { level: levelField } : {}) },
    ...(twins ? { twinTraces: twins } : {}),
    basis: { distinct5xx: distinctUsed, doubled: twins > 0, doubleCheck: !!o.doubled, accessFilter: !!o.accessFilter, level: level === 'any' ? 'any' : levelField ? level : 'pattern', ...(levelField && level !== 'any' ? { levelField } : {}),
      ...(o.errorService ? { services: String(o.errorService).split(',').map((/** @type {string} */ x) => x.trim()).filter(Boolean) } : {}), tracesPerEndpoint: 300, hours: o.hours },
    endpoints,
  };
}

/** @param {string} body */
function parseLines(body) {
  const out = [];
  for (const line of String(body).split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* skip */ }
  }
  return out;
}

/** /select/logsql/field_names → [{value, hits}] @param {string} body */
function parseFieldNames(body) {
  try {
    const j = JSON.parse(body);
    return (Array.isArray(j?.values) ? j.values : []).map((/** @type {any} */ x) => ({ value: String(x.value), hits: Number(x.hits) || 0 }));
  } catch { return []; }
}

/**
 * HTTP request for the CLI. Auth: VL_AUTH env (whole Authorization header value, e.g. "Basic …" or "Bearer …").
 * Multi-tenant: tenant "AccountID:ProjectID".
 * @param {string} url @param {{ tenant?: string, timeoutMs?: number }} [o] @returns {VlRequest}
 */
export function httpRequest(url, o = {}) {
  const baseUrl = String(url).replace(/\/+$/, '').replace(/\/select\/logsql.*$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) throw new Error('--url must start with http:// or https://');
  const auth = process.env.VL_AUTH;
  const host = new URL(baseUrl).hostname;
  if (auth && /^http:/i.test(baseUrl) && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(host)) throw new Error('VL_AUTH over plain http would send the password in clear text. Use https://, or an SSH tunnel to http://localhost.');
  const [acc, proj] = String(o.tenant || '').split(':');
  return async (path, params) => {
    const r = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-encoding': 'gzip', ...(auth ? { authorization: auth } : {}), ...(acc ? { AccountID: acc, ProjectID: proj || '0' } : {}) },
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(o.timeoutMs ?? 180_000),
      redirect: 'error',
    }).catch((e) => { throw new Error(`cannot reach VictoriaLogs at ${baseUrl}: ${plain(e?.cause?.code || e?.cause?.message || e?.message || e).slice(0, 120)}`); });
    const text = await r.text();
    if (!r.ok) throw new Error(`VictoriaLogs HTTP ${r.status}: ${plain(text.split('\n')[0]).slice(0, 200)}`);
    return text;
  };
}
