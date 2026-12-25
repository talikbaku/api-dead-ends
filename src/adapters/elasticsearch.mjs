// @ts-check
// Elasticsearch / OpenSearch / Kibana Dev Tools.
// Verified on a real production cluster through Kibana:
// a full 15-day query hits the proxy timeout; 3-hour windows take 3-10 s each.

import { esRanges, isUnit, knownUnit } from '../duration.mjs';

/** Painless: the same templating as src/template.mjs (simplified: numbers, IDs with digits ≥ 6 chars, '@'; a Google-style
 * `<id>:<verb>` becomes `{id}:verb` when the verb is a plain ASCII word (letters first, ≤ 24 characters, not ID- or token-like:
 * no key prefix such as sk-, xox, AKIA, few case switches), else `{id}`; templatePath checks the verb again). */
export const NORMALIZE_PAINLESS = `
  def d = doc[params.f];
  if (d.size() == 0) return;
  String u = d.value;
  int q = u.indexOf('?'); if (q >= 0) u = u.substring(0, q);
  q = u.indexOf('#'); if (q >= 0) u = u.substring(0, q);
  int sch = u.indexOf('://');
  if (sch >= 0) { int sl = u.indexOf('/', sch + 3); u = sl < 0 ? '/' : u.substring(sl); }
  StringBuilder sb = new StringBuilder();
  for (String seg : u.splitOnToken('/')) {
    if (seg.length() == 0) continue;
    sb.append('/');
    boolean keep = params.containsKey('keep') && params.keep.contains(seg);
    int col = seg.indexOf(':');
    String head = col > 0 ? seg.substring(0, col) : seg;
    boolean digit = false; boolean all = true; boolean at = false;
    for (int i = 0; i < head.length(); i++) {
      char c = head.charAt(i);
      if (Character.isDigit(c)) digit = true; else all = false;
      if (c == (char) 64) at = true;
    }
    boolean idHead = all || at || (digit && head.length() >= 6);
    if (keep || !idHead) { sb.append(seg); continue; }
    if (col <= 0) { sb.append('{id}'); continue; }
    String verb = seg.substring(col + 1);
    String lv = verb.toLowerCase();
    char v0 = verb.length() > 0 ? verb.charAt(0) : (char) 48;
    boolean ok = verb.length() >= 1 && verb.length() <= 24 && ((v0 >= (char) 97 && v0 <= (char) 122) || (v0 >= (char) 65 && v0 <= (char) 90));
    boolean vdigit = false; int sw = 0;
    for (int i = 0; ok && i < verb.length(); i++) {
      char c = verb.charAt(i);
      boolean lo = c >= (char) 97 && c <= (char) 122; boolean up = c >= (char) 65 && c <= (char) 90; boolean dg = c >= (char) 48 && c <= (char) 57;
      if (!(lo || up || dg || c == (char) 95 || c == (char) 45)) ok = false;
      if (dg) vdigit = true;
      if (i > 0) { char p = verb.charAt(i - 1); boolean plo = p >= (char) 97 && p <= (char) 122; boolean pup = p >= (char) 65 && p <= (char) 90; if ((plo && up) || (pup && lo)) sw++; }
    }
    if (ok && vdigit && verb.length() >= 6) ok = false;
    if (ok && sw >= 4) ok = false;
    if (ok && (lv.startsWith('sk-') || lv.startsWith('sk_') || lv.startsWith('pk-') || lv.startsWith('pk_') || lv.startsWith('rk_') || lv.startsWith('xox') || lv.startsWith('akia') || lv.startsWith('asia') || lv.startsWith('ghp_') || lv.startsWith('gho_') || lv.startsWith('ghs_') || lv.startsWith('glpat') || lv.startsWith('eyj') || lv.startsWith('aiza') || lv.startsWith('ya29'))) ok = false;
    sb.append(ok ? '{id}:' + verb : '{id}');
  }
  String r = sb.length() == 0 ? '/' : sb.toString();
  emit(r.length() > 200 ? r.substring(0, 200) : r);
`.trim();

/**
 * @typedef {object} EsOptions
 * @property {string} [service]       service filter value
 * @property {string} [serviceField]  default service.name
 * @property {string} [methodField]   default http.request.method
 * @property {string} [pathField]     default url.original (prefer http.route if you have it)
 * @property {string} [statusField]   default http.response.status_code
 * @property {string} [timeField]     default @timestamp
 * @property {string} [excludeFilter] drop duplicate records, e.g. message.keyword:"unexpected error returned in response"
 * @property {string} [accessFilter]  KQL-like filter for access records only, e.g. message:"Request" (against double counting)
 * @property {string|number} [from]   gte (e.g. now-15d or epoch ms)
 * @property {string|number} [to]     lt (e.g. now)
 * @property {boolean} [rawPath]      do not template the path in the cluster (when the field is already a template: http.route)
 * @property {object} [after]         after_key for the next page
 * @property {number} [size]
 * @property {string[]} [keep]      literal spec segments that must not be folded (see literalSegments)
 * @property {string} [durationField] numeric request duration field: adds bucket counts (all requests, 5xx only)
 * @property {string} [durationUnit]  ns, us, ms or s (default: from the field name, e.g. event.duration → ns; else ms)
 */

/** @param {EsOptions} o */
export function buildQuery(o = {}) {
  const f = {
    service: o.serviceField || 'service.name',
    method: o.methodField || 'http.request.method',
    path: o.pathField || 'url.original',
    status: o.statusField || 'http.response.status_code',
    time: o.timeField || '@timestamp',
  };
  /** @type {any[]} */
  const filter = [
    { range: { [f.time]: { gte: o.from ?? `now-${o.days ?? 15}d`, lt: o.to ?? 'now', ...(typeof o.from === 'number' ? { format: 'epoch_millis' } : {}) } } },
    { exists: { field: f.path } },
  ];
  if (o.service) filter.unshift({ match_phrase: { [f.service]: o.service } });
  if (o.accessFilter) {
    const m = o.accessFilter.match(/^\s*([\w.@-]+)\s*:\s*"?(.*?)"?\s*$/);
    if (m) filter.push(m[1].endsWith('.keyword') ? { term: { [m[1]]: m[2] } } : { match_phrase: { [m[1]]: m[2] } }); // .keyword → exact match
  }
  /** @type {any[]} */
  const mustNot = [];
  if (o.excludeFilter) {
    const m = o.excludeFilter.match(/^\s*([\w.@-]+)\s*:\s*"?(.*?)"?\s*$/);
    if (m) mustNot.push(m[1].endsWith('.keyword') ? { term: { [m[1]]: m[2] } } : { match_phrase: { [m[1]]: m[2] } });
  }
  return {
    size: 0,
    track_total_hits: false,
    query: { bool: { filter, ...(mustNot.length ? { must_not: mustNot } : {}) } },
    ...(o.rawPath ? {} : { runtime_mappings: { ep_path: { type: 'keyword', script: { source: NORMALIZE_PAINLESS, params: { f: f.path, keep: o.keep ?? [] } } } } }),
    aggs: {
      ep: {
        composite: {
          size: o.size ?? 1000,
          sources: [
            { method: { terms: { field: f.method, missing_bucket: true } } },
            { path: { terms: { field: o.rawPath ? f.path : 'ep_path' } } },
          ],
          ...(o.after ? { after: o.after } : {}),
        },
        aggs: {
          first_seen: { min: { field: f.time } },
          last_seen: { max: { field: f.time } },
          status: { terms: { field: f.status, size: 20 } },
          ...(o.durationField ? (() => {
            const ranges = esRanges(durationUnitOf(o));
            return { dur: { range: { field: o.durationField, ranges } }, dur5: { filter: { range: { [f.status]: { gte: 500 } } }, aggs: { r: { range: { field: o.durationField, ranges } } } } };
          })() : {}),
        },
      },
    },
  };
}

/** The unit the duration buckets use: --duration-unit, else the unit the field name implies, else ms. @param {EsOptions} o */
export function durationUnitOf(o) {
  return isUnit(o.durationUnit) ? o.durationUnit : knownUnit(o.durationField) ?? 'ms';
}

/**
 * Median and maximum of a numeric field (one size-0 query, counts only). Nulls when the query fails.
 * @param {(body: any) => Promise<any>} search @param {{ field: string, filter: any[] }} q
 */
export async function durationStats(search, q) {
  try {
    const r = await search({ size: 0, query: { bool: { filter: [...q.filter, { exists: { field: q.field } }] } },
      aggs: { p: { percentiles: { field: q.field, percents: [50] } }, mx: { max: { field: q.field } } } });
    const v = r?.aggregations?.p?.values;
    const median = v ? Number(v['50.0'] ?? v['50'] ?? Object.values(v)[0]) : null;
    const mx = r?.aggregations?.mx?.value;
    return { median: median != null && Number.isFinite(median) ? median : null, max: mx == null || !Number.isFinite(Number(mx)) ? null : Number(mx) };
  } catch { return { median: null, max: null }; }
}

/** Text for Kibana Dev Tools → Console. */
export function queryText(/** @type {EsOptions & { index?: string }} */ o = {}) {
  return [
    ...(o.durationField ? [`# Duration buckets: ${o.durationField} read in ${durationUnitOf(o)}${isUnit(o.durationUnit) ? ' (--duration-unit)' : knownUnit(o.durationField) ? ' (from the field name)' : ' (default; pass --duration-unit if the field is in another unit)'}.`] : []),
    '# Kibana: Dev Tools → Console. Run, then repeat with "after": <aggregations.ep.after_key> until after_key is absent.',
    '# Save every response into one file (one JSON per page, or a JSON array), then: api-dead-ends convert elasticsearch <file>',
    '# If it times out, narrow "gte"/"lt" to a few hours per request (3 h windows worked on ~6M req/day).',
    `POST /${o.index || '<index-pattern>'}/_search`,
    JSON.stringify(buildQuery(o), null, 2),
  ].join('\n');
}

/**
 * Parse _search response(s) with a composite aggregation: one JSON, a JSON array or JSONL.
 * Also understands the Kibana internal search wrapper ({ rawResponse }).
 * @param {string} text
 */
export function parse(text) {
  const docs = splitJson(text);
  const out = [];
  for (let d of docs) {
    if (d.rawResponse) d = d.rawResponse;
    const buckets = d?.aggregations?.ep?.buckets;
    if (!Array.isArray(buckets)) throw new Error('Elasticsearch: no aggregations.ep.buckets — is this the response to the query from `api-dead-ends query elasticsearch`?');
    for (const b of buckets) {
      out.push({
        method: b.key.method ?? '',
        path: String(b.key.path),
        calls: b.doc_count,
        first_seen: b.first_seen?.value_as_string || '',
        last_seen: b.last_seen?.value_as_string || '',
        status: (b.status?.buckets || []).map((/** @type {any} */ s) => `${s.key}:${s.doc_count}`).join('|'),
        ...(b.dur ? { dur: rangeBuckets(b.dur.buckets), dur5xx: rangeBuckets(b.dur5?.r?.buckets) } : {}),
      });
    }
  }
  return out;
}

/** Range-aggregation buckets (keyed or as a list) → "key:count|…". @param {any} b */
function rangeBuckets(b) {
  const list = Array.isArray(b) ? b : b && typeof b === 'object' ? Object.entries(b).map(([key, x]) => ({ ...(/** @type {any} */ (x)), key })) : [];
  return list.filter((x) => x && x.doc_count > 0).map((x) => `${x.key}:${x.doc_count}`).join('|');
}

/** @param {string} text */
export function splitJson(text) {
  const t = text.trim();
  if (t.startsWith('[')) return JSON.parse(t);
  try {
    return [JSON.parse(t)];
  } catch {
    // several JSON documents in a row (as Dev Tools saves them) or JSONL
    const out = [];
    let depth = 0, start = -1, inStr = false, escp = false;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (inStr) { if (escp) escp = false; else if (ch === '\\') escp = true; else if (ch === '"') inStr = false; continue; }
      if (ch === '"') inStr = true;
      else if (ch === '{') { if (depth++ === 0) start = i; }
      else if (ch === '}') { if (--depth === 0) out.push(JSON.parse(t.slice(start, i + 1))); }
    }
    return out;
  }
}

/**
 * Walk time windows, splitting on timeout. search(body) is an injected transport.
 * @param {(body: any) => Promise<any>} search
 * @param {EsOptions & { days?: number, windowHours?: number, now?: number, minWindowHours?: number, daily?: boolean, hourly?: boolean, onProgress?: (msg: string) => void }} o
 */
export async function collect(search, o) {
  const H = 3600e3;
  const now = o.now ?? Date.now();
  const wh = o.hourly ? 1 : o.daily && 24 % (o.windowHours ?? 3) !== 0 ? 3 : (o.windowHours ?? 3); // daily output needs windows that divide a day; hourly needs 1 h
  const win = wh * H;
  // With daily output, align windows to UTC hours so each 3-hour window sits inside one day.
  const start = o.daily || o.hourly ? Math.floor((now - (o.days ?? 15) * 24 * H) / win) * win : now - (o.days ?? 15) * 24 * H;
  const minWin = (o.minWindowHours ?? 0.25) * H;
  /** @type {Array<[number, number]>} */
  const queue = [];
  for (let t = start; t < now; t += win) queue.push([t, Math.min(t + win, now)]);
  const rows = [];
  const skipped = [];
  while (queue.length) {
    const [from, to] = /** @type {[number, number]} */ (queue.shift());
    try {
      let after;
      const win = []; // a window's rows are merged only after all its pages succeed — otherwise splitting would double count
      for (let page = 0; ; page++) {
        if (page >= 1000) throw new Error('more than 1000 pages in one window');
        const res = await search(buildQuery({ ...o, from, to, after }));
        if (res?.timed_out) throw new Error('timed_out');
        const a = (res.rawResponse ?? res).aggregations.ep;
        win.push(...parse(JSON.stringify(res)));
        if (!a.after_key || a.buckets.length < (o.size ?? 1000)) break;
        after = a.after_key;
      }
      const iso = new Date(from).toISOString();
      rows.push(...(o.hourly ? win.map((r) => ({ ...r, day: iso.slice(0, 10), hour: iso.slice(0, 13) })) : o.daily ? win.map((r) => ({ ...r, day: iso.slice(0, 10) })) : win));
      o.onProgress?.(`${new Date(from).toISOString().slice(0, 16)}: ok`);
    } catch (e) {
      if (to - from > minWin) {
        const mid = from + Math.floor((to - from) / 2);
        queue.unshift([from, mid], [mid, to]);
        o.onProgress?.(`${new Date(from).toISOString().slice(0, 16)}: split (${String(/** @type {Error} */ (e).message).split('\n')[0].slice(0, 60)})`);
      } else {
        skipped.push([from, to]);
        o.onProgress?.(`${new Date(from).toISOString().slice(0, 16)}: skipped`);
      }
    }
  }
  return { rows, skipped };
}
