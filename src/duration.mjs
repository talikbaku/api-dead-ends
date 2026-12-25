// @ts-check
// Request duration as fixed, additive buckets (counts only, never single values): <0.1 s, 0.1–0.5 s, 0.5–1 s, 1–2 s,
// 2–5 s, 5–10 s, 10–20 s, 20–30 s, 30–60 s, ≥ 60 s. Usage-table columns `dur` (all requests) and `dur5xx` (5xx only),
// written like `status`: "0.1:120|0.5:30|30:5" — the key is the bucket's upper bound in seconds, `inf` the last one.
// Old readers ignore the columns; tables without them work as before.

/** Upper bounds of the buckets in seconds. */
export const DUR_EDGES = [0.1, 0.5, 1, 2, 5, 10, 20, 30, 60];
/** Bucket keys, in order. */
export const DUR_KEYS = [...DUR_EDGES.map(String), 'inf'];
/** Units: how many of them make one second. */
export const DUR_UNITS = /** @type {const} */ ({ ns: 1e9, us: 1e6, ms: 1e3, s: 1 });

/**
 * Duration fields seen in access logs, with their unit when the name says it (null: guessed from the values).
 * @type {Array<[string, keyof typeof DUR_UNITS | null]>}
 */
export const DURATION_CANDIDATES = [
  ['event.duration', 'ns'], ['transaction.duration.us', 'us'], ['http.response.time', null], ['request_time', 's'],
  ['upstream_response_time', 's'], ['latency', null], ['latencies.request', 'ms'], ['duration', null], ['duration_ms', 'ms'],
  ['response_time', null], ['elapsed', null], ['took', 'ms'],
];

/** @param {unknown} u @returns {u is keyof typeof DUR_UNITS} */
export const isUnit = (u) => typeof u === 'string' && Object.hasOwn(DUR_UNITS, u);

/** The unit a known field name implies (event.duration → ns, request_time → s …), or null. @param {string|undefined} field */
export function knownUnit(field) {
  return (field && DURATION_CANDIDATES.find(([n]) => n === field)?.[1]) || null;
}

/**
 * Unit for a field without one in its name, from its median and its largest value (or p99). HTTP medians are rarely
 * under 1 ms or over 100 s, but a median of 0.5–100 fits both milliseconds and seconds. There only one shape is taken
 * as seconds: the timeout shape, where most requests wait for a fixed limit, so the median is close to the largest
 * value (median ≥ 0.3 × max, e.g. 20 and 25: a 20 s timeout; in milliseconds nothing over 25 ms in a whole day).
 * A largest value ≥ 1000 means ms (in seconds a request of over 16 minutes). Otherwise, or without the values:
 * null — the caller asks for --duration-unit instead of guessing (a median of 5 and a max of 400 fits both).
 * @param {number|null|undefined} median
 * @param {number|null|undefined} [max] the largest value or a high percentile
 * @returns {keyof typeof DUR_UNITS | null}
 */
export function guessUnit(median, max) {
  const m = Number(median);
  if (median == null || !Number.isFinite(m) || m <= 0) return null;
  if (m < 0.5) return 's';
  if (m > 1e7) return 'ns';
  if (m > 1e5) return 'us';
  if (m > 100) return 'ms';
  const x = Number(max);
  if (max == null || !Number.isFinite(x) || x <= 0) return null;
  if (x >= 1000) return 'ms';
  if (x < 600 && m >= 0.3 * x) return 's';
  return null;
}

/** Message when the unit cannot be told from the values. @param {string} field @param {unknown} median @param {unknown} max */
export function unitUnclear(field, median, max) {
  const v = (/** @type {unknown} */ x) => (x == null || !Number.isFinite(Number(x)) ? '?' : String(+Number(x).toPrecision(4)));
  return `Duration: cannot tell the unit of ${field} from its values (median ${v(median)}, max ${v(max)}: milliseconds or seconds?). No duration buckets this time; pass --duration-unit ms (or s, us, ns) to add them.`;
}

/**
 * The duration field to use: an explicit one wins; otherwise the most filled candidate.
 * @param {Map<string, number>} counts field → records that have it (only numeric fields)
 * @param {{ field?: string, unit?: string }} [o]
 * @returns {{ field: string, unit: keyof typeof DUR_UNITS | null } | null} unit null: guess it from the values
 */
export function pickDuration(counts, o = {}) {
  const known = new Map(DURATION_CANDIDATES);
  if (o.field) return { field: o.field, unit: isUnit(o.unit) ? o.unit : known.get(o.field) ?? null };
  const best = DURATION_CANDIDATES.filter(([n]) => (counts.get(n) || 0) > 0).sort((a, b) => (counts.get(b[0]) || 0) - (counts.get(a[0]) || 0))[0];
  if (!best) return null;
  return { field: best[0], unit: isUnit(o.unit) ? o.unit : best[1] };
}

/** Bucket key for a duration in seconds. @param {number} sec */
export function bucketOf(sec) {
  const i = DUR_EDGES.findIndex((e) => sec < e);
  return i < 0 ? 'inf' : DUR_KEYS[i];
}

/**
 * Elasticsearch `range` aggregation ranges for a field in `unit`.
 * @param {keyof typeof DUR_UNITS} unit
 */
export function esRanges(unit) {
  const f = DUR_UNITS[unit];
  return DUR_KEYS.map((key, i) => ({ key, ...(i > 0 ? { from: DUR_EDGES[i - 1] * f } : {}), ...(i < DUR_EDGES.length ? { to: DUR_EDGES[i] * f } : {}) }));
}

/**
 * LogsQL stats functions that count records per bucket: `count() if (f:<0.1) d0, …`. Values that are not numbers
 * (e.g. nginx "0.1, 0.2" for several upstreams) match no bucket.
 * @param {string} f quoted field name @param {keyof typeof DUR_UNITS} unit
 */
export function vlBuckets(f, unit) {
  const k = DUR_UNITS[unit];
  const v = (/** @type {number} */ x) => String(+(x * k).toPrecision(12));
  return DUR_KEYS.map((_, i) => {
    const lo = i > 0 ? `${f}:>=${v(DUR_EDGES[i - 1])}` : '';
    const hi = i < DUR_EDGES.length ? `${f}:<${v(DUR_EDGES[i])}` : '';
    return `count() if (${[lo, hi].filter(Boolean).join(' ')}) d${i}`;
  }).join(', ');
}

/**
 * Parse a `dur` cell, a Map or an object. Unknown keys and non-integer counts are ignored; nothing valid → null.
 * @param {unknown} x @returns {Map<string, number> | null}
 */
export function parseDur(x) {
  if (x == null || x === '') return null;
  /** @type {Array<[string, unknown]>} */
  let pairs;
  if (x instanceof Map) pairs = [...x];
  else if (typeof x === 'object') pairs = Object.entries(/** @type {object} */ (x));
  else pairs = String(x).split('|').map((kv) => { const i = kv.lastIndexOf(':'); return /** @type {[string, unknown]} */ (i < 0 ? ['', ''] : [kv.slice(0, i).trim(), kv.slice(i + 1).trim()]); });
  /** @type {Map<string, number>} */
  const m = new Map();
  for (const [k, v] of pairs) {
    const n = Number(v);
    if (!DUR_KEYS.includes(k) || !Number.isSafeInteger(n) || n < 0) continue;
    if (n) m.set(k, (m.get(k) || 0) + n);
  }
  return m.size ? m : null;
}

/** "0.1:120|30:5" in bucket order. @param {Map<string, number> | null | undefined} m */
export function formatDur(m) {
  if (!m) return '';
  return DUR_KEYS.filter((k) => m.get(k)).map((k) => `${k}:${m.get(k)}`).join('|');
}

/** Add `src` into `dst` (a new Map when dst is null). @param {Map<string, number> | null | undefined} dst @param {unknown} src */
export function addDur(dst, src) {
  const s = src instanceof Map ? src : parseDur(src);
  if (!s || !s.size) return dst || null;
  const d = dst || new Map();
  for (const [k, n] of s) d.set(k, (d.get(k) || 0) + n);
  return d;
}

/** Readable label of a bucket. @param {string} k */
export function durLabel(k) {
  const i = DUR_KEYS.indexOf(k);
  if (i < 0) return '';
  if (i === 0) return '< 0.1 s';
  if (k === 'inf') return '≥ 60 s';
  return `${DUR_EDGES[i - 1]}–${DUR_EDGES[i]} s`;
}

/**
 * How long the requests in a bucket map took: the range from the 10th to the 90th percentile bucket, the busiest
 * bucket and its share, and `timeout` when ≥ 80% fall into one bucket of 5 s or more (a fixed limit somewhere).
 * @param {Map<string, number> | null | undefined} m
 * @returns {{ n: number, range: string, top: string, topShare: number, timeout: boolean } | null}
 */
export function summarizeDur(m) {
  if (!m || !m.size) return null;
  const counts = DUR_KEYS.map((k) => m.get(k) || 0);
  const n = counts.reduce((a, b) => a + b, 0);
  if (!n) return null;
  const at = (/** @type {number} */ q) => { let c = 0; for (let i = 0; i < counts.length; i++) { c += counts[i]; if (c >= q * n) return i; } return counts.length - 1; };
  const lo = at(0.1), hi = at(0.9);
  let top = 0;
  counts.forEach((c, i) => { if (c > counts[top]) top = i; });
  const range = lo === hi ? durLabel(DUR_KEYS[lo]) : `${lo === 0 ? 0 : DUR_EDGES[lo - 1]}–${DUR_KEYS[hi] === 'inf' ? '60+' : DUR_EDGES[hi]} s`;
  const topShare = counts[top] / n;
  const lower = top > 0 ? DUR_EDGES[top - 1] : 0;
  return { n, range, top: durLabel(DUR_KEYS[top]), topShare: Math.round(topShare * 1000) / 1000, timeout: topShare >= 0.8 && lower >= 5 && n >= 5 };
}

/** Shown with "5xx took": what the range means. */
export const TOOK_NOTE = '"5xx took" is the range from the 10th to the 90th percentile of the 5xx durations, in fixed buckets (< 0.1 s … ≥ 60 s); "n of N measured" when fewer than 90% of the 5xx had a duration.';

/** " (12 of 40 measured)" when fewer than 90% of `total` have a duration, else ''. @param {ReturnType<typeof summarizeDur>} s @param {number} total */
export function measuredText(s, total) {
  if (!s || !(total > 0) || s.n >= 0.9 * total) return '';
  return ` (${s.n.toLocaleString('en-US')} of ${total.toLocaleString('en-US')} measured)`;
}

/**
 * Short text for a report cell: "20–30 s", "20–30 s (40 of 100 measured)" or "20–30 s — looks like a timeout (93%)".
 * @param {ReturnType<typeof summarizeDur>} s @param {number} [total] 5xx of the endpoint, for the coverage note
 */
export function tookText(s, total) {
  if (!s) return '';
  const r = s.range + (total ? measuredText(s, total) : '');
  return s.timeout ? `${r} — looks like a timeout (${Math.round(s.topShare * 100)}% in ${s.top})` : r;
}
