// @ts-check
// Literal words in undocumented paths (customer slugs, names, link titles…): fold, hide or show them.
// Developer words are in the spec (its literal segments); customer words are not.
//   show — keep every path as it came (0.3.0 behaviour)
//   fold — (default for the CLI) a segment position that carries several different words, with the same method and
//          every other segment identical, becomes {word} and the calls are summed. A word seen on its own stays visible.
//   hide — (default for agents: MCP, UTCP) every word that is not in the spec's vocabulary, after the first segment, becomes {word}.
// Applied at report time only: usage.csv stays raw.

import { addDur } from './duration.mjs';
import { matchOp } from './spec.mjs';
import { noiseKind } from './classify.mjs';
import { addRow } from './usage.mjs';

/** A literal word: letters, `_` and `-`, 2–41 characters (the same shape classify.mjs treats as a word on a parameter). */
export const WORD = /^[a-z][a-z_-]{1,40}$/i;
export const WORD_MODES = ['show', 'fold', 'hide'];

/** A named path parameter as Datadog APM and route lists give it (`{slug}`); `{id}` and `{word}` are ours. */
const PARAM = /^\{\w+\}$/;
/** Whether a `{name}` segment must become `{id}` when words are hidden: its name is not a parameter of the spec. */
const foreignParam = (/** @type {string} */ seg, /** @type {Set<string>} */ vocab) =>
  PARAM.test(seg) && seg !== '{id}' && seg !== '{word}' && !vocab.has(seg.toLowerCase());

/**
 * Lowercase segments of the spec's base path and operation paths: literal words and `{param}` names.
 * @param {{ base?: string, ops?: Array<{ path: string }> }} spec @returns {Set<string>}
 */
export function specVocabulary(spec) {
  const out = new Set();
  for (const p of [spec?.base || '', ...(spec?.ops || []).map((o) => o.path)]) {
    for (const seg of String(p).split('/')) if (seg) out.add(seg.toLowerCase());
  }
  return out;
}

/** File extensions kept after a hidden word (`/{word}.json`). */
const COMMON_EXT = new Set(['json', 'xml', 'csv', 'txt', 'html', 'htm', 'pdf', 'xlsx', 'xls', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'js', 'css', 'map', 'yaml', 'yml', 'md', 'ics', 'rss', 'atom']);

/**
 * --words hide for a segment with dots or colons (`report.pdf`, `orders:cancel`): each word part not in the spec's
 * vocabulary becomes {word}; after a dot a common file extension is kept, after a colon (a custom verb) only a spec
 * word. A whole segment that is a spec literal stays. Other segments: unchanged (returned as is).
 * @param {string} seg @param {Set<string>} vocab @returns {string}
 */
export function hideInSegment(seg, vocab) {
  if (!/[.:]/.test(seg) || vocab.has(seg.toLowerCase())) return seg;
  const parts = seg.split(/([.:])/);
  return parts.map((t, k) => {
    if (k % 2 === 1 || !t || !WORD.test(t) || vocab.has(t.toLowerCase())) return t;
    if (k > 0 && parts[k - 1] === '.' && COMMON_EXT.has(t.toLowerCase())) return t;
    return '{word}';
  }).join('');
}

/**
 * Replace words that are not in the vocabulary with {word}, and parameter names that are not in the spec with {id}
 * (a `{name}` from Datadog APM can carry any text). The first segment is kept (it names the area: /api, /admin).
 * @param {string} path @param {Set<string>} vocab @returns {string}
 */
export function maskWords(path, vocab) {
  let first = true;
  return String(path).split('/').map((seg) => {
    if (!seg) return seg;
    if (first) { first = false; return seg; }
    if (foreignParam(seg, vocab)) return '{id}';
    if (WORD.test(seg)) return vocab.has(seg.toLowerCase()) ? seg : '{word}';
    return hideInSegment(seg, vocab);
  }).join('/');
}

/**
 * @param {any[]} rows usage rows (with or without day/hour)
 * @param {{ ops: any[], base?: string }} spec loaded spec
 * @param {{ mode?: 'fold'|'hide'|'show', minSiblings?: number, keepPreflight?: boolean }} [opt] keepPreflight: as given to classify
 * @returns {{ rows: any[], folded: Array<{ method: string, pattern: string, values: number, calls: number }> }}
 */
export function foldWords(rows, spec, opt = {}) {
  const mode = opt.mode || 'fold';
  if (mode === 'show' || !rows.length) return { rows, folded: [] };
  const MIN = Math.max(2, opt.minSiblings ?? 3);
  const vocab = specVocabulary(spec);
  // Only undocumented rows. Preflight and scanner paths stay as they are so noise is still recognised — but only rows
  // that really end up as noise (judged over the whole table, like classify does: a scanner-looking path that answered
  // 2xx, or OPTIONS/HEAD with --keep-preflight, is an endpoint and loses its words like any other).
  /** @type {Map<string, any>} */
  const whole = new Map();
  for (const r of rows) addRow(whole, { ...r, day: undefined, hour: undefined }, { template: false });
  const noise = new Set([...whole.values()].filter((x) => noiseKind(x, true, { keepPreflight: opt.keepPreflight })).map((x) => `${x.method} ${x.path}`));
  const cand = rows.map((r) => !noise.has(`${r.method} ${r.path}`) && !matchOp(spec.ops, r.method, r.path));
  /** @type {Array<string[] | null>} */
  const segs = rows.map((r, i) => (cand[i] ? String(r.path).split('/') : null));
  const isWord = (/** @type {string} */ s) => WORD.test(s) && !vocab.has(s.toLowerCase());
  // Only-404/405 rows (broken client URLs) are grouped apart, so merging never turns them into undocumented endpoints.
  const nf = (/** @type {any} */ r) => { let all = 0, n = 0; for (const [c, k] of r.status || []) { all += k; if (c === '404' || c === '405') n += k; } return all > 0 && n === all ? 'nf' : ''; };

  /** @type {Set<string>} "row index #segment" to replace */
  const mark = new Set();
  /** @type {Set<string>} "row index #segment" of a foreign `{name}` to replace with {id} (hide only) */
  const idMark = new Set();
  /** @type {Map<string, string>} "row index #segment" → the segment with its word parts hidden (dots, colons; hide only) */
  const partMark = new Map();
  if (mode === 'hide') {
    segs.forEach((s, i) => {
      if (!s) return;
      let first = true;
      s.forEach((seg, j) => {
        if (!seg) return;
        if (first) { first = false; return; }
        if (foreignParam(seg, vocab)) idMark.add(`${i}#${j}`);
        else if (isWord(seg)) mark.add(`${i}#${j}`);
        else { const h = hideInSegment(seg, vocab); if (h !== seg) partMark.set(`${i}#${j}`, h); }
      });
    });
  } else {
    /** @type {Map<string, { values: Set<string>, members: Array<[number, number]> }>} */
    const groups = new Map();
    segs.forEach((s, i) => {
      if (!s) return;
      s.forEach((seg, j) => {
        if (!seg || !isWord(seg)) return;
        const k = `${rows[i].method} ${nf(rows[i])} ${s.map((x, q) => (q === j ? '\u0000' : x)).join('/')}`;
        const g = groups.get(k) || { values: new Set(), members: [] };
        g.values.add(seg.toLowerCase());
        g.members.push([i, j]);
        groups.set(k, g);
      });
    });
    for (const g of groups.values()) if (g.values.size >= MIN) for (const [i, j] of g.members) mark.add(`${i}#${j}`);
  }
  if (!mark.size && !idMark.size && !partMark.size) return { rows, folded: [] };

  /** @type {Map<string, any>} */
  const acc = new Map();
  /** @type {Map<string, { method: string, pattern: string, paths: Set<string>, calls: number }>} */
  const pats = new Map();
  rows.forEach((r, i) => {
    let path = r.path;
    const s = segs[i];
    if (s && s.some((_, j) => idMark.has(`${i}#${j}`))) path = s.map((seg, j) => (idMark.has(`${i}#${j}`) ? '{id}' : seg)).join('/');
    if (s && s.some((_, j) => mark.has(`${i}#${j}`) || partMark.has(`${i}#${j}`))) {
      path = path.split('/').map((seg, j) => (mark.has(`${i}#${j}`) ? '{word}' : partMark.get(`${i}#${j}`) ?? seg)).join('/');
      const pk = `${r.method} ${path}`;
      const p = pats.get(pk) || { method: r.method, pattern: path, paths: new Set(), calls: 0 };
      p.paths.add(r.path);
      p.calls += r.calls;
      pats.set(pk, p);
    }
    const key = `${r.method} ${path} ${r.day || ''} ${r.hour || ''}`;
    const o = acc.get(key);
    if (!o) { acc.set(key, { ...r, path, status: new Map(r.status || []), ...(r.dur ? { dur: new Map(r.dur) } : {}), ...(r.dur5xx ? { dur5xx: new Map(r.dur5xx) } : {}) }); return; }
    o.calls += r.calls;
    if (r.first_seen && (!o.first_seen || r.first_seen < o.first_seen)) o.first_seen = r.first_seen;
    if (r.last_seen && r.last_seen > o.last_seen) o.last_seen = r.last_seen;
    for (const [c, n] of r.status || []) o.status.set(c, (o.status.get(c) || 0) + n);
    if (r.dur) o.dur = addDur(o.dur, r.dur);
    if (r.dur5xx) o.dur5xx = addDur(o.dur5xx, r.dur5xx);
  });
  const folded = [...pats.values()].map((p) => ({ method: p.method, pattern: p.pattern, values: p.paths.size, calls: p.calls }))
    .sort((a, b) => b.calls - a.calls || a.pattern.localeCompare(b.pattern));
  return { rows: [...acc.values()], folded };
}
