// @ts-check
// Literal words in undocumented paths (customer slugs, names, link titles…): fold, hide or show them.
// Developer words are in the spec (its literal segments); customer words are not.
//   show — keep every path as it came (0.3.0 behaviour)
//   fold — (default for the CLI) a segment position that carries several different words, with the same method and
//          every other segment identical, becomes {word} and the calls are summed. A word seen on its own stays visible.
//   hide — (default for agents: MCP, UTCP, --data-only) every segment that is not spec vocabulary, an ID or (first segment) a
//          common area name becomes {word} — see hideSegment().
// Applied at report time only: usage.csv stays raw.

import { addDur } from './duration.mjs';
import { matchOp } from './spec.mjs';
import { noiseKind } from './classify.mjs';
import { addRow } from './usage.mjs';
import { isIdSegment, safeVerb } from './template.mjs';

/** A literal word: letters, `_` and `-`, 2–41 characters (the same shape classify.mjs treats as a word on a parameter). */
export const WORD = /^[a-z][a-z_-]{1,40}$/i;
export const WORD_MODES = ['show', 'fold', 'hide'];

/** A named path parameter as Datadog APM and route lists give it (`{slug}`); `{id}` and `{word}` are ours. */
const PARAM = /^\{\w+\}$/;
/** Whether a `{name}` segment must become `{id}` when words are hidden: its name is not a parameter of the spec. */
const foreignParam = (/** @type {string} */ seg, /** @type {Set<string>} */ vocab) =>
  PARAM.test(seg) && seg !== '{id}' && seg !== '{word}' && !vocab.has(seg.toLowerCase());

/**
 * Lowercase segments of the spec's base path and operation paths: literal words and `{param}` names, and the literal
 * parts of segments with `.` or `:`.
 * @param {{ base?: string, ops?: Array<{ path: string }> }} spec @param {{ parts?: boolean }} [o] parts: false — whole
 *   segments only, as 0.5.0 had it (for old baselines) @returns {Set<string>}
 */
export function specVocabulary(spec, o = {}) {
  const out = new Set();
  for (const p of [spec?.base || '', ...(spec?.ops || []).map((o) => o.path)]) {
    for (const seg of String(p).split('/')) {
      if (!seg) continue;
      out.add(seg.toLowerCase());
      // the literal parts of `orders:cancel`, `files:batchGet`, `readme.md` are spec words too ({param} parts are not)
      if (o.parts !== false && /[.:]/.test(seg)) for (const x of seg.split(/[.:]/)) if (x && !/[{}]/.test(x)) out.add(x.toLowerCase());
    }
  }
  return out;
}

/** File extensions kept after a hidden word (`/{word}.json`). */
const COMMON_EXT = new Set(['json', 'xml', 'csv', 'txt', 'html', 'htm', 'pdf', 'xlsx', 'xls', 'zip', 'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'js', 'css', 'map', 'yaml', 'yml', 'md', 'ics', 'rss', 'atom']);
/** First path segments kept as they are under --words hide (an area of the app, not customer text). */
export const AREA_NAMES = new Set(['api', 'apis', 'rest', 'graphql', 'gql', 'rpc', 'grpc', 'admin', 'internal', 'public', 'private', 'static', 'assets',
  'health', 'healthz', 'ready', 'readyz', 'live', 'livez', 'metrics', 'status', 'auth', 'oauth', 'oauth2', 'login', 'logout', 'app', 'web', 'mobile',
  'docs', 'swagger', 'openapi', 'ws', 'robots.txt', 'favicon.ico', 'sitemap.xml', '.well-known', 'webhook', 'webhooks', 'callback', 'callbacks', 'files', 'uploads', 'images', 'img', 'media', 'cdn', 'v', 'service', 'services']);

/** Developer words kept under --words hide in any position (the "debug/admin path answering 2xx" signal). */
export const RISKY_WORDS = new Set(['debug', 'actuator', 'env', 'config', 'console', 'trace', 'pprof', 'vars', 'heapdump', 'phpinfo', 'api-docs',
  'swagger', 'wp-admin', 'wp-login', '.env', '.git', 'server-status', 'admin', 'internal', 'metrics', 'robots.txt', 'favicon.ico', 'sitemap.xml', '.well-known']);

/** Extensions kept after a risky word (`phpinfo.php`, `config.json`). */
const RISKY_EXT = new Set([...COMMON_EXT, 'php', 'asp', 'aspx', 'jsp', 'cgi', 'ini', 'conf', 'env', 'bak', 'old', 'sql', 'log']);

/** A word-ish part before an extension or a verb: letters, digits, `_`, `-`, at most 64 characters. */
const PART = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * --words hide for one path segment (not the first). The segment is percent-decoded first (an invalid escape makes it
 * opaque). It is kept only when it is a spec literal, a spec `{param}`, `{id}`/`{word}`, a short version (`v2`) or made
 * only of spec words joined by `.` or `:`. An ID-like segment becomes `{id}`, a foreign `{name}` `{id}`. Otherwise:
 * `<part>.<common extension>` → `{word}.json`, `<part>:<spec verb>` → `{word}:cancel` (a spec word part stays), and
 * anything else — a plain word, spaces, punctuation, non-ASCII letters, letters mixed with digits, other shapes —
 * becomes `{word}`. Idempotent: hiding a hidden segment changes nothing.
 * The first segment of a path is also kept when it is a common area name (`api`, `admin`, `static` …).
 * @param {string} seg @param {Set<string>} vocab from specVocabulary() @param {boolean} [first] the first path segment
 * @param {{ legacy?: boolean }} [o] legacy: area names and risky words are not kept (how 0.5.0 folded them)
 * @returns {string}
 */
export function hideSegment(seg, vocab, first = false, o = {}) {
  if (!seg) return seg;
  if (seg === '{id}' || seg === '{word}') return seg;
  if (PARAM.test(seg)) return foreignParam(seg, vocab) ? '{id}' : seg;
  let d = seg;
  if (seg.includes('%')) {
    if (/%(?![0-9a-f]{2})/i.test(seg)) return '{word}';
    try { d = decodeURIComponent(seg); } catch { return '{word}'; }
  }
  const low = d.toLowerCase();
  if (!o.legacy) {
    if (first && AREA_NAMES.has(low)) return d;
    // developer words that signal a risky path (debug, actuator, .env …) stay visible anywhere: they are a security
    // signal, not customer text — the whole segment, or `<risky>.<extension>` (phpinfo.php, config.json); anything
    // else after a risky word is hidden (`admin.{word}`)
    if (RISKY_WORDS.has(low)) return d;
    // .env.local, .git.old: the risky dot-word stays, the rest is hidden
    const dm = /^(\.[a-z][\w-]*)\.(.+)$/i.exec(d);
    if (dm && RISKY_WORDS.has(dm[1].toLowerCase())) return RISKY_EXT.has(dm[2].toLowerCase()) && !/^\.(env|git)$/i.test(dm[1]) ? d : `${dm[1]}.{word}`;
    const rm = /^([^.:]+)\.(.+)$/.exec(d);
    if (rm && RISKY_WORDS.has(rm[1].toLowerCase())) return RISKY_EXT.has(rm[2].toLowerCase()) ? d : `${rm[1]}.{word}`;
  }
  if (vocab.has(low)) return d === seg ? seg : d;
  if (/^v\d{1,3}$/i.test(d)) return seg;
  const parts = low.split(/[.:]/);
  if (parts.length > 1 && parts.every((x) => x && vocab.has(x))) return d;
  // Google-style `<id>:<verb>` (123:cancel, {id}:cancel): the id part is an ID; a spec verb stays, another plain verb
  // becomes {word} ({id}:{word}), a token-like "verb" makes the whole segment {id}
  const col = d.indexOf(':');
  if (col > 0) {
    const head = d.slice(0, col), verb = d.slice(col + 1);
    if (head !== '{word}' && (head === '{id}' || PARAM.test(head) || isIdSegment(head))) {
      const idPart = PARAM.test(head) && !foreignParam(head, vocab) ? head : '{id}';
      if (verb === '{word}') return `${idPart}:{word}`;
      if (!safeVerb(verb)) return '{id}';
      return vocab.has(verb.toLowerCase()) ? `${idPart}:${verb}` : `${idPart}:{word}`;
    }
  }
  if (isIdSegment(d)) return '{id}';
  // a part: a spec word or {param} stays, {word}/{id} stays (idempotent), anything else is hidden
  const part = (/** @type {string} */ x) => (x === '{word}' || x === '{id}' || (PARAM.test(x) && !foreignParam(x, vocab)) ? x
    : PARAM.test(x) ? '{word}' : vocab.has(x.toLowerCase()) ? x : '{word}');
  let m = /^([^.:]+)\.([A-Za-z0-9]{1,8})$/.exec(d);
  if (m && (PART.test(m[1]) || PARAM.test(m[1])) && COMMON_EXT.has(m[2].toLowerCase())) return `${part(m[1])}.${m[2]}`;
  m = /^([^.:]+):([A-Za-z][A-Za-z0-9_-]{0,63})$/.exec(d);
  if (m && (PART.test(m[1]) || PARAM.test(m[1])) && vocab.has(m[2].toLowerCase())) return `${part(m[1])}:${m[2]}`;
  return '{word}';
}

/** @deprecated name kept for callers: see hideSegment. @param {string} seg @param {Set<string>} vocab */
export const hideInSegment = hideSegment;

/**
 * Replace words that are not in the vocabulary with {word}, and parameter names that are not in the spec with {id}
 * (a `{name}` from Datadog APM can carry any text). The first segment too, unless it is spec vocabulary or a common area name (/api, /admin).
 * @param {string} path @param {Set<string>} vocab @returns {string}
 */
export function maskWords(path, vocab) {
  let first = true;
  return String(path).split('/').map((seg) => {
    if (!seg) return seg;
    const f = first; first = false;
    return hideSegment(seg, vocab, f);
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
        const f = first; first = false;
        const h = hideSegment(seg, vocab, f);
        if (h === '{word}') mark.add(`${i}#${j}`);
        else if (h === '{id}' && seg !== '{id}') idMark.add(`${i}#${j}`);
        else if (h !== seg) partMark.set(`${i}#${j}`, h);
      });
    });
  } else {
    /** @type {Map<string, { values: Set<string>, members: Array<[number, number]> }>} */
    const groups = new Map();
    segs.forEach((s, i) => {
      if (!s) return;
      s.forEach((seg, j) => {
        if (!seg || !isWord(seg)) return;
        // never fold what --words hide keeps (area names as the first segment, risky words): fold and hide agree
        if (hideSegment(seg, vocab, s.findIndex(Boolean) === j) !== '{word}') return;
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
