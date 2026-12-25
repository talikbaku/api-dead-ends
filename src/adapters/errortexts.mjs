// @ts-check
// Error texts behind 5xx (Elasticsearch / Kibana): for the endpoints with most 5xx in the last N hours, find the
// error records in the same traces and group their messages. Digits, UUIDs and e-mails are masked, texts cut to
// 200 characters, one example trace id per message. Only aggregates and short texts leave the cluster.

import { NORMALIZE_PAINLESS } from './elasticsearch.mjs';
import { VERB_PREFIXES } from '../template.mjs';
import { templatePath } from '../template.mjs';
import { cleanText } from '../usage.mjs';
import { UNSAFE } from '../textsafe.mjs';

const TRACE = ['trace.id', 'x-trace-id', 'trace_id', 'traceId', 'traceid', 'request_id', 'x-request-id'];
const ERROR = ['error.message', 'error.msg', 'err.message', 'exception.message', 'error.type'];

/**
 * Pick a trace field and an error-text field that are aggregatable — and, when `counts` is given (documents of
 * this service that have the field), the one this service actually fills (a shared data view has many unused fields).
 * @param {Set<string>} agg @param {Map<string, number>} [counts]
 */
export function pickErrorFields(agg, counts) {
  const pick = (/** @type {string[]} */ c) => {
    const ok = c.map((n) => (agg.has(n) ? n : agg.has(`${n}.keyword`) ? `${n}.keyword` : null)).filter(/** @returns {x is string} */ (x) => !!x);
    if (!counts) return ok[0] || null;
    return ok.map((n) => [n, counts.get(n.replace(/\.keyword$/, '')) ?? counts.get(n) ?? 0]).filter(([, c2]) => Number(c2) > 0).sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0] || null;
  };
  return { traceField: pick(TRACE), errorField: pick(ERROR) };
}

export const ERROR_FIELD_CANDIDATES = [...TRACE, ...ERROR];
/** Log level fields, in order of preference. */
export const LEVEL_FIELDS = ['log.level', 'level', 'severity', 'severity_text', 'levelname', 'lvl'];
/** Pick an aggregatable level field. @param {Set<string>} agg */
export function pickLevelField(agg) {
  for (const n of LEVEL_FIELDS) { if (agg.has(n)) return n; if (agg.has(`${n}.keyword`)) return `${n}.keyword`; }
  return null;
}
const ERROR_LEVEL_RE = 'err|error|fatal|crit|critical|alert|emerg|emergency|panic|severe';
const WARN_LEVEL_RE = `warn|warning|${ERROR_LEVEL_RE}`;

// Key names whose values are secrets, matched as a whole key or as part of one (db_password, x-api-key,
// user[password]). Keys are cut to 64 characters by the scanner below and tested with this anchored check, so no
// pattern ever starts with an unbounded run (a 4 KB line of "otp-otp-…" stays linear).
const SECRET_PART = /(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|session|cookie|credential|otp)/i;
const SECRET_WORD = /^(?:pass|pin)$/i;
/** @param {string} k */
const isSecretKey = (k) => SECRET_PART.test(k) || SECRET_WORD.test(k);
// key, optional closing quote (also \" inside escaped JSON) or ] (user[password]), then => = : or %3D
const KEY_SEP = /(?<![\w-])([\w-]{1,64})(?:\\?["'])?\]?\s*(?:=>|=|:(?![:\/])|%3[Dd])\s*/g;
const MAX_VALUE = 200;

/**
 * End index (exclusive) of a secret value starting at `i`, and how to rebuild it.
 * Quoted ("x y", 'x', \"x\"): up to the matching quote. List or object ([…], {…}): up to the matching bracket.
 * Otherwise up to a separator, with an optional "Bearer "/"Basic " prefix. Never more than MAX_VALUE characters.
 * @param {string} s @param {number} i @returns {{ end: number, open: string, close: string } | null}
 */
function valueAt(s, i) {
  const cap = Math.min(s.length, i + MAX_VALUE);
  const c = s[i];
  if (c === '\\' && (s[i + 1] === '"' || s[i + 1] === "'")) {
    const q = s.slice(i, i + 2);
    const j = s.indexOf(q, i + 2);
    const end = j >= 0 && j < cap ? j : cap;
    return { end: j >= 0 && j < cap ? end + 2 : end, open: q, close: j >= 0 && j < cap ? q : '' };
  }
  if (c === '"' || c === "'") {
    let j = i + 1;
    while (j < cap && s[j] !== c) j += s[j] === '\\' ? 2 : 1;
    return j < cap ? { end: j + 1, open: c, close: c } : { end: cap, open: c, close: '' };
  }
  if (c === '[' || c === '{') {
    let depth = 0; let j = i;
    for (; j < cap; j++) {
      const ch = s[j];
      if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') { depth--; if (depth === 0) break; }
    }
    return j < cap ? { end: j + 1, open: c, close: s[j] } : { end: cap, open: c, close: '' };
  }
  const pre = /^(?:bearer|basic)\s+/i.exec(s.slice(i, i + 10));
  let j = i + (pre ? pre[0].length : 0);
  const from = j;
  while (j < cap && !/[\s"'&,;)}\]]/.test(s[j])) j++;
  if (j === from) return null;
  if (s[j] === '}' && s.lastIndexOf('{', j) >= from) j++; // "{secret}" left by the bearer pass
  return { end: j, open: '', close: '' };
}

/** Replace the values of secret-looking keys. Linear in the line length. @param {string} s */
function maskKeyValues(s) {
  let out = ''; let last = 0; let m;
  KEY_SEP.lastIndex = 0;
  while ((m = KEY_SEP.exec(s))) {
    const vStart = m.index + m[0].length;
    if (!isSecretKey(m[1]) || vStart >= s.length) continue;
    const v = valueAt(s, vStart);
    if (!v) continue;
    out += s.slice(last, vStart) + v.open + '{secret}' + v.close;
    last = v.end;
    KEY_SEP.lastIndex = Math.max(v.end, KEY_SEP.lastIndex);
  }
  return out + s.slice(last);
}

/**
 * Mask what identifies people, objects or secrets; keep the shape of the message.
 * Not a guarantee: error texts are free text — review before sharing. Not masked: names, titles and other free
 * text, URLs and paths without credentials, secrets made only of letters under an unknown key name, short tokens.
 * The line is cut to 4 KB before any pattern runs, so a huge log line cannot make masking slow.
 * @param {string} s
 */
export function maskText(s) {
  return String(s).split('\n')[0].slice(0, 4096)
    .replace(UNSAFE, ' ')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----.*/g, '{pem}')
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '{jwt}')
    .replace(/\b(bearer|basic)\s+[\w.~+\/=-]+/gi, '$1 {secret}')
    .replace(/^[\s\S]*$/, (x) => maskKeyValues(x))
    .replace(/(?<![\w+.-])[a-z][\w+.-]{0,30}:\/\/[^\s\/@]{1,200}@/gi, (m) => m.replace(/\/\/[^\s\/@]+@/, '//{user}@'))
    .replace(/\?[^\s"']+/g, '?{query}')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{uuid}')
    .replace(/(?<![\w.+-])[\w.+-]{1,64}@[\w-]{1,253}\.[\w.]+/g, '{email}')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '{ip}')
    .replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}\b/gi, (m) => (/[0-9]/.test(m) && m.split(':').length > 3 ? '{ip}' : m))
    .replace(/=\(([^)]*)\)/g, '=({value})')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g, (t) => (/\d/.test(t) && /[A-Za-z]/.test(t) ? '{token}' : t))
    .replace(/\d{3,}/g, '{n}')
    .slice(0, 200);
}

const PLACEHOLDER = new Set(['-', '0', 'null', 'undefined', 'none', 'nil', 'n/a', 'unknown']);
/** A usable trace id: long enough and varied, not a placeholder a client could send on purpose. @param {string} x */
export function goodTraceId(x) {
  return /^[\w.:-]{8,128}$/.test(x) && !PLACEHOLDER.has(x.toLowerCase()) && new Set(x).size >= 4;
}

/** Clause for a `field:"value"` filter (KQL-like, as --access-filter / --exclude-filter take it), or null. @param {string|undefined} q */
export function filterClause(q) {
  const m = q && q.match(/^\s*([\w.@-]+)\s*:\s*"?(.*?)"?\s*$/);
  if (!m) return null;
  return m[1].endsWith('.keyword') ? { term: { [m[1]]: m[2] } } : { match_phrase: { [m[1]]: m[2] } };
}

/** Records of one request that may share a trace id: at most this far apart (ms). */
export const TWIN_MS = 5000;

/**
 * How a trace id with more than one record is treated. Logs that write two records per failed request (an access
 * record and an error record, same path and status, within seconds) are "twins": the request is read once, and its
 * error text is taken from the record that has the error field. Anything else (more records, other paths or statuses,
 * records far apart, or ≥ 2 records that pass --access-filter) is a trace id resent or reused by a client: never read.
 * Fails closed: without path/status/time evidence the trace is treated as reused.
 * @param {{ n: number, kept?: number|null, paths?: number|null, statuses?: number|null, first?: number|null, last?: number|null }} x
 * @returns {'single'|'twin'|'reused'}
 */
export function traceKind(x) {
  if (x.kept != null && x.kept >= 2) return 'reused';
  if (!(x.n >= 2)) return 'single';
  const ok = x.n === 2 && x.paths === 1 && x.statuses === 1 && Number.isFinite(x.first) && Number.isFinite(x.last)
    && Math.abs(Number(x.last) - Number(x.first)) <= TWIN_MS;
  return ok ? 'twin' : 'reused';
}

/** 5xx per time step, non-zero steps only, at most `max` (the busiest ones), in time order. @param {Array<[string, number]>} pts @param {number} [max] */
export function keepPoints(pts, max = 1500) {
  const ok = pts.filter(([t, n]) => /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(t) && Number(n) > 0).map(([t, n]) => /** @type {[string, number]} */ ([t.slice(0, 16), Number(n)]));
  const top = ok.length > max ? [...ok].sort((a, b) => b[1] - a[1]).slice(0, max) : ok;
  return top.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/** Step (minutes) for the 5xx timeline: 1 minute up to 48 hours, coarser beyond (keeps the bucket count small). @param {number} hours */
export function timelineStep(hours) {
  return hours <= 48 ? 1 : hours <= 240 ? 5 : hours <= 720 ? 15 : 60;
}

/**
 * Two records per failed request? 5xx records against distinct trace ids in one window (counts only).
 * At ≥ 1.8 records per trace id (and at least 20 records) the 5xx in the usage table are about doubled.
 * @param {number} docs @param {number} traces @param {{ accessFilter?: string, hint?: string }} [o]
 */
export function doubleRecordWarning(docs, traces, o = {}) {
  const d = Number(docs) || 0, t = Number(traces) || 0;
  const ratio = t ? d / t : 0;
  const doubled = d >= 20 && t > 0 && ratio >= 1.8;
  const hint = o.hint || `--access-filter 'message.keyword:"<the text of the access record>"'`;
  const warning = !doubled ? null : o.accessFilter
    ? `WARNING: even with --access-filter, the last hour has ${d} 5xx records for ${t} distinct trace ids (${ratio.toFixed(1)} per request). Check that the filter keeps exactly one record per request.`
    : `WARNING: the last hour has ${d} 5xx records for ${t} distinct trace ids (${ratio.toFixed(1)} per request): these logs seem to write two records per failed request, so 5xx in the usage table are about doubled. Keep one record per request with ${hint} (docs/MORE.md, "Two records per request").`;
  return { window: 'last 1 h', records5xx: d, traces: t, ratio: Math.round(ratio * 100) / 100, doubled, ...(o.accessFilter ? { accessFilter: true } : {}), warning };
}

/**
 * Elasticsearch / Kibana: one size-0 query over the last hour (5xx records with a trace id, and their distinct trace ids).
 * @param {(body: any) => Promise<any>} search
 * @param {{ service?: string, serviceField?: string, statusField: string, timeField: string, traceField: string, accessFilter?: string, excludeFilter?: string }} o
 */
export async function checkDoubleRecords(search, o) {
  const access = filterClause(o.accessFilter), exclude = filterClause(o.excludeFilter);
  const r = await search({
    size: 0, track_total_hits: true,
    query: { bool: { filter: [
      { range: { [o.timeField]: { gte: 'now-1h' } } }, ...(o.service ? [{ match_phrase: { [o.serviceField || 'service.name']: o.service } }] : []),
      { range: { [o.statusField]: { gte: 500 } } }, { exists: { field: o.traceField } }, ...(access ? [access] : []),
    ], must_not: exclude ? [exclude] : [] } },
    aggs: { u: { cardinality: { field: o.traceField } } },
  });
  const total = r?.hits?.total;
  return doubleRecordWarning(typeof total === 'object' ? total?.value : total, r?.aggregations?.u?.value, { accessFilter: o.accessFilter });
}

/**
 * @param {(body: any) => Promise<any>} search
 * @param {{ service?: string, serviceField?: string, methodField: string, pathField: string, statusField: string, timeField: string,
 *   traceField: string, errorField: string, hours?: number, top?: number, excludeFilter?: string, accessFilter?: string, keep?: string[], rawPath?: boolean,
 *   errorService?: string, errorLevel?: string, levelField?: string|null, doubled?: boolean, log?: (s: string) => void }} o
 *   doubled: the double-record check fired (5xx records outnumber trace ids about 2:1)
 */
export async function collectErrors(search, o) {
  const log = o.log || (() => {});
  const level = o.errorLevel || 'error';
  if (!['error', 'warn', 'any'].includes(level)) throw new Error('--error-level must be error, warn or any');
  // filters on the error records: --error-service, and the level when the data view has a level field
  /** @type {any[]} */
  const errFilters = [];
  if (o.errorService) {
    const svcs = String(o.errorService).split(',').map((x) => x.trim()).filter(Boolean);
    errFilters.push({ bool: { should: svcs.map((v) => ({ match_phrase: { [o.serviceField || 'service.name']: v } })), minimum_should_match: 1 } });
  }
  if (level !== 'any' && o.levelField) errFilters.push({ regexp: { [o.levelField]: { value: level === 'warn' ? WARN_LEVEL_RE : ERROR_LEVEL_RE, case_insensitive: true } } });
  const hours = o.hours ?? 24;
  const since = `now-${hours}h`;
  const time = { range: { [o.timeField]: { gte: since } } };
  const base = [time, ...(o.service ? [{ match_phrase: { [o.serviceField || 'service.name']: o.service } }] : [])];
  // --access-filter / --exclude-filter: the same records as the usage table (one per request)
  const access = filterClause(o.accessFilter);
  const exclude = filterClause(o.excludeFilter);
  const mustNot = exclude ? [exclude] : [];
  const pathAgg = o.rawPath ? o.pathField : 'ep_path';
  const step = timelineStep(hours);
  const top = await search({
    size: 0,
    query: { bool: { filter: [...base, ...(access ? [access] : []), { range: { [o.statusField]: { gte: 500 } } }], must_not: mustNot } },
    ...(o.rawPath ? {} : { runtime_mappings: { ep_path: { type: 'keyword', script: { source: NORMALIZE_PAINLESS, params: { f: o.pathField, keep: o.keep ?? [], verbPrefixes: VERB_PREFIXES } } } } }),
    aggs: { ep: { terms: { field: pathAgg, size: o.top ?? 5 }, aggs: {
      m: { terms: { field: o.methodField, size: 1 } }, t: { terms: { field: o.traceField, size: 300 } },
      // requests, not records: distinct trace ids (+ records without one)
      u: { cardinality: { field: o.traceField } }, nt: { missing: { field: o.traceField } },
      tl: { date_histogram: { field: o.timeField, fixed_interval: `${step}m`, min_doc_count: 1 } },
    } } },
  });
  const endpoints = [];
  let reused = 0, twins = 0, distinctUsed = false;
  for (const b of top.aggregations.ep.buckets) {
    let traces = b.t.buckets.map((/** @type {any} */ x) => String(x.key)).filter(goodTraceId);
    /** @type {Set<string>} */
    const twinSet = new Set();
    if (traces.length) {
      // A trace id on more than one access record was resent by a client (or reused): never read its logs.
      // Exception: exactly two records of one request (same path and status, seconds apart) — see traceKind.
      const dup = await search({
        size: 0,
        query: { bool: { filter: [...base, { exists: { field: o.statusField } }, { terms: { [o.traceField]: traces } }] } },
        aggs: { d: { terms: { field: o.traceField, size: traces.length, min_doc_count: 2 }, aggs: {
          p: { cardinality: { field: o.pathField } }, s: { cardinality: { field: o.statusField } },
          t0: { min: { field: o.timeField } }, t1: { max: { field: o.timeField } },
          ...(access || exclude ? { k: { filter: { bool: { filter: access ? [access] : [], must_not: mustNot } } } } : {}),
        } } },
      });
      const many = new Set();
      for (const x of dup?.aggregations?.d?.buckets || []) {
        const kind = traceKind({ n: Number(x.doc_count), kept: access || exclude ? (x.k?.doc_count ?? 2) : null, paths: x.p?.value ?? null, statuses: x.s?.value ?? null, first: x.t0?.value ?? null, last: x.t1?.value ?? null });
        if (kind === 'twin') twinSet.add(String(x.key));
        else if (kind === 'reused') many.add(String(x.key));
      }
      const before = traces.length;
      traces = traces.filter((x) => !many.has(x));
      reused += before - traces.length;
      twins += twinSet.size;
    }
    const messages = [];
    if (traces.length) {
      const plain = traces.filter((x) => !twinSet.has(x));
      // ordinary traces: records without a status (app logs); twins: also the record with a status that carries the error
      /** @type {any} */
      const who = !twinSet.size
        ? { bool: { filter: [time, { terms: { [o.traceField]: traces } }, ...errFilters], must_not: [{ exists: { field: o.statusField } }] } }
        : { bool: { filter: [time, ...errFilters], should: [
          ...(plain.length ? [{ bool: { filter: [{ terms: { [o.traceField]: plain } }], must_not: [{ exists: { field: o.statusField } }] } }] : []),
          // with --access-filter the access record of a twin is left out: only the other record carries the error
          { bool: { filter: [{ terms: { [o.traceField]: [...twinSet] } }, { exists: { field: o.errorField.replace(/\.keyword$/, '') } }], ...(access ? { must_not: [access] } : {}) } },
        ], minimum_should_match: 1 } };
      const er = await search({
        size: 0,
        // any service unless --error-service: the error is often written by the app behind the one that answered 5xx
        query: who,
        aggs: { msg: { terms: { field: o.errorField, size: 50 }, aggs: { first: { min: { field: o.timeField } }, ex: { top_hits: { size: 1, sort: [{ [o.timeField]: 'desc' }], _source: [o.traceField.replace(/\.keyword$/, '')] } } } } },
      });
      /** @type {Map<string, { text: string, count: number, firstSeen: string, trace: string }>} */
      const grouped = new Map();
      for (const x of er.aggregations.msg.buckets) {
        const text = maskText(x.key);
        const src = x.ex.hits.hits[0]?._source || {};
        const trace = String(getPath(src, o.traceField.replace(/\.keyword$/, '')) || '').slice(0, 80);
        const g = grouped.get(text) || { text, count: 0, firstSeen: x.first.value_as_string || '', trace };
        g.count += x.doc_count;
        if (x.first.value_as_string && x.first.value_as_string < g.firstSeen) g.firstSeen = x.first.value_as_string;
        grouped.set(text, g);
      }
      messages.push(...[...grouped.values()].sort((a, c) => c.count - a.count).slice(0, 8));
    }
    const m0 = String(b.m.buckets[0]?.key || '').toUpperCase();
    const distinct = b.u && Number.isFinite(b.u.value) ? Number(b.u.value) + (Number(b.nt?.doc_count) || 0) : null;
    // the bucket key is epoch ms; key_as_string follows the field's format and time zone, so it is only a fallback
    const points = keepPoints((b.tl?.buckets || []).map((/** @type {any} */ x) => [Number.isFinite(x.key) ? new Date(x.key).toISOString() : String(x.key_as_string || ''), Number(x.doc_count) || 0]));
    // 5xx = distinct trace ids only when the records are known to be doubled (twins here, or the double-record check)
    // and no --access-filter already keeps one record per request; otherwise every 5xx record is a request
    const useDistinct = !o.accessFilter && (twinSet.size > 0 || !!o.doubled) && distinct != null && distinct <= b.doc_count;
    if (useDistinct) distinctUsed = true;
    endpoints.push({ method: /^[A-Z]{1,10}$/.test(m0) ? m0 : 'OTHER', path: cleanText(templatePath(String(b.key), { keep: new Set(o.keep ?? []) })),
      errors5xx: useDistinct ? /** @type {number} */ (distinct) : b.doc_count, records5xx: b.doc_count, traces: traces.length, messages,
      ...(points.length ? { timeline: { stepMinutes: step, points } } : {}) });
  }
  if (reused) log(`Error texts: ${reused} trace id(s) seen on more than one request were skipped.`);
  if (twins) log(`Error texts: ${twins} trace id(s) with two records of one request (same path and status, ≤ ${TWIN_MS / 1000} s apart) read once.`);
  const how = [
    level === 'any' || !o.levelField ? 'any level' : `${o.levelField} = ${level}${level === 'warn' ? ' or worse' : ''}`,
    o.errorService ? `services: ${o.errorService}` : 'any service',
  ].join('; ');
  return {
    since: `last ${hours} h`,
    note: cleanText(`Error records in the same traces as the 5xx responses (up to 300 traces per endpoint), last ${hours} h; ${how}; trace ids shared by several requests skipped${twins ? '; two records of one request read once' : ''}; ${distinctUsed ? '5xx = distinct trace ids (two records per request)' : '5xx = 5xx records'}. Digits, UUIDs, e-mails and secret-looking values masked.`),
    fields: { trace: o.traceField, error: o.errorField, ...(o.levelField && level !== 'any' ? { level: o.levelField } : {}) },
    ...(twins ? { twinTraces: twins } : {}),
    // how the texts were read, as data (the report builds its note from this, never from free text)
    basis: { distinct5xx: distinctUsed, doubled: twins > 0, doubleCheck: !!o.doubled, accessFilter: !!o.accessFilter, level: level === 'any' || !o.levelField ? 'any' : level, ...(o.levelField && level !== 'any' ? { levelField: o.levelField } : {}),
      ...(o.errorService ? { services: String(o.errorService).split(',').map((x) => x.trim()).filter(Boolean) } : {}), tracesPerEndpoint: 300, hours },
    endpoints,
  };
}

/** @param {any} o @param {string} p */
function getPath(o, p) {
  if (o == null) return undefined;
  if (p in o) return o[p];
  return p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
}
