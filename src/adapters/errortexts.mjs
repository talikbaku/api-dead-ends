// @ts-check
// Error texts behind 5xx (Elasticsearch / Kibana): for the endpoints with most 5xx in the last N hours, find the
// error records in the same traces and group their messages. Digits, UUIDs and e-mails are masked, texts cut to
// 200 characters, one example trace id per message. Only aggregates and short texts leave the cluster.

import { NORMALIZE_PAINLESS } from './elasticsearch.mjs';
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

// Key names whose values are secrets. Matched as a whole key or as part of one (db_password, x-api-key).
const SECRET_KEY = String.raw`[\w-]*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|secret_key_base|auth|authorization|session|cookie|credentials?|otp)[\w-]*|pass|pin`;
// key => "value" (Ruby inspect / hash-rocket), with the key quoted, bare or as a :symbol; quoted value
const ROCKET_Q = new RegExp(String.raw`(:?["']?)\b(${SECRET_KEY})\b\1(\s*=>\s*)(["'])(?:\\.|(?!\4)[^\\])*\4`, 'gi');
// key => value without quotes, up to , } ) ] or space
const ROCKET_U = new RegExp(String.raw`(:?["']?)\b(${SECRET_KEY})\b\1(\s*=>\s*)(?!["'{])[^\s,}\])]+`, 'gi');
// "key":"value" inside escaped JSON (a JSON string logged inside another JSON message)
const ESC_JSON = new RegExp(String.raw`(\\["'])(${SECRET_KEY})\1(\s*:\s*)\\(["'])(?:(?!\\\4).)*\\\4`, 'gi');
// key: "quoted value with spaces", key='x y', "key": "v" — the whole quoted value
const KV_Q = new RegExp(String.raw`\b(${SECRET_KEY})(["']?\s*[=:](?!>)\s*)(["'])(?:\\.|(?!\3)[^\\])*\3`, 'gi');
// key=value / key: value without quotes, up to a separator
const KV_U = new RegExp(String.raw`\b(${SECRET_KEY})(["']?\s*[=:](?!>)\s*)(?!["'{\[])(?:(?:bearer|basic)\s+)?[^\s"'&,;)}\]]+\}?`, 'gi');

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
    .replace(ROCKET_Q, '$1$2$1$3$4{secret}$4')
    .replace(ROCKET_U, '$1$2$1$3{secret}')
    .replace(ESC_JSON, '$1$2$1$3\\$4{secret}\\$4')
    .replace(KV_Q, '$1$2$3{secret}$3')
    .replace(KV_U, '$1$2{secret}')
    .replace(/\b[a-z][\w+.-]*:\/\/[^\s\/@]+@/gi, (m) => m.replace(/\/\/[^\s\/@]+@/, '//{user}@'))
    .replace(/\?[^\s"']+/g, '?{query}')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '{uuid}')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '{email}')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '{ip}')
    .replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{0,4}\b/gi, (m) => (/[0-9]/.test(m) && m.split(':').length > 3 ? '{ip}' : m))
    .replace(/=\(([^)]*)\)/g, '=({value})')
    .replace(/\b(?=[A-Za-z0-9_-]{16,}\b)(?=[A-Za-z_-]*\d)(?=\d*[A-Za-z])[A-Za-z0-9_-]+/g, '{token}')
    .replace(/\d{3,}/g, '{n}')
    .slice(0, 200);
}

const PLACEHOLDER = new Set(['-', '0', 'null', 'undefined', 'none', 'nil', 'n/a', 'unknown']);
/** A usable trace id: long enough and varied, not a placeholder a client could send on purpose. @param {string} x */
export function goodTraceId(x) {
  return /^[\w.:-]{8,128}$/.test(x) && !PLACEHOLDER.has(x.toLowerCase()) && new Set(x).size >= 4;
}

/**
 * @param {(body: any) => Promise<any>} search
 * @param {{ service?: string, serviceField?: string, methodField: string, pathField: string, statusField: string, timeField: string,
 *   traceField: string, errorField: string, hours?: number, top?: number, excludeFilter?: string, keep?: string[], rawPath?: boolean,
 *   errorService?: string, errorLevel?: string, levelField?: string|null, log?: (s: string) => void }} o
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
  const since = `now-${o.hours ?? 24}h`;
  const time = { range: { [o.timeField]: { gte: since } } };
  const base = [time, ...(o.service ? [{ match_phrase: { [o.serviceField || 'service.name']: o.service } }] : [])];
  const mustNot = [];
  const m = o.excludeFilter && o.excludeFilter.match(/^\s*([\w.@-]+)\s*:\s*"?(.*?)"?\s*$/);
  if (m) mustNot.push(m[1].endsWith('.keyword') ? { term: { [m[1]]: m[2] } } : { match_phrase: { [m[1]]: m[2] } });
  const pathAgg = o.rawPath ? o.pathField : 'ep_path';
  const top = await search({
    size: 0,
    query: { bool: { filter: [...base, { range: { [o.statusField]: { gte: 500 } } }], must_not: mustNot } },
    ...(o.rawPath ? {} : { runtime_mappings: { ep_path: { type: 'keyword', script: { source: NORMALIZE_PAINLESS, params: { f: o.pathField, keep: o.keep ?? [] } } } } }),
    aggs: { ep: { terms: { field: pathAgg, size: o.top ?? 5 }, aggs: { m: { terms: { field: o.methodField, size: 1 } }, t: { terms: { field: o.traceField, size: 300 } } } } },
  });
  const endpoints = [];
  let reused = 0;
  for (const b of top.aggregations.ep.buckets) {
    let traces = b.t.buckets.map((/** @type {any} */ x) => String(x.key)).filter(goodTraceId);
    if (traces.length) {
      // a trace id on more than one access record was resent by a client (or reused): never read its logs
      const dup = await search({
        size: 0,
        query: { bool: { filter: [...base, { exists: { field: o.statusField } }, { terms: { [o.traceField]: traces } }] } },
        aggs: { d: { terms: { field: o.traceField, size: traces.length, min_doc_count: 2 } } },
      });
      const many = new Set((dup?.aggregations?.d?.buckets || []).map((/** @type {any} */ x) => String(x.key)));
      const before = traces.length;
      traces = traces.filter((x) => !many.has(x));
      reused += before - traces.length;
    }
    const messages = [];
    if (traces.length) {
      const er = await search({
        size: 0,
        // any service unless --error-service: the error is often written by the app behind the one that answered 5xx
        query: { bool: { filter: [time, { terms: { [o.traceField]: traces } }, ...errFilters], must_not: [{ exists: { field: o.statusField } }] } },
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
    endpoints.push({ method: /^[A-Z]{1,10}$/.test(m0) ? m0 : 'OTHER', path: cleanText(templatePath(String(b.key), { keep: new Set(o.keep ?? []) })), errors5xx: b.doc_count, traces: traces.length, messages });
  }
  if (reused) log(`Error texts: ${reused} trace id(s) seen on more than one request were skipped.`);
  const how = [
    level === 'any' || !o.levelField ? 'any level' : `${o.levelField} = ${level}${level === 'warn' ? ' or worse' : ''}`,
    o.errorService ? `services: ${o.errorService}` : 'any service',
  ].join('; ');
  return {
    since: `last ${o.hours ?? 24} h`,
    note: cleanText(`Error records in the same traces as the 5xx responses (up to 300 traces per endpoint), last ${o.hours ?? 24} h; ${how}; trace ids shared by several requests skipped. Digits, UUIDs, e-mails and secret-looking values masked.`),
    fields: { trace: o.traceField, error: o.errorField, ...(o.levelField && level !== 'any' ? { level: o.levelField } : {}) },
    endpoints,
  };
}

/** @param {any} o @param {string} p */
function getPath(o, p) {
  if (o == null) return undefined;
  if (p in o) return o[p];
  return p.split('.').reduce((a, k) => (a == null ? a : a[k]), o);
}
