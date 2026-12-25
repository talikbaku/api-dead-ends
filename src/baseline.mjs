// @ts-check
import { hideSegment } from './words.mjs';
import { templatePath } from './template.mjs';
// CI baseline: known shadow endpoints. CI fails only on new ones.

/** Baselines from 0.6.0 on: verbs after `{id}:` are compared, words follow the 0.6.0 fold/hide rules. */
export const BASELINE_SCHEMA = 2;

/** @param {ReturnType<typeof import('./classify.mjs').classify>} r */
export function makeBaseline(r) {
  return {
    schemaVersion: BASELINE_SCHEMA,
    shadow: r.shadow.map((s) => `${s.method} ${s.path}`).sort(),
    deprecatedInUse: r.endpoints.filter((e) => e.class === 'deprecated_in_use').map((e) => ({ key: `${e.method} ${e.path}`, calls: e.calls })),
  };
}

/** At most this many literal-position patterns per canonical key; beyond, the canonical key alone decides. */
const MAX_MASKS = 64;

/**
 * @param {ReturnType<typeof import('./classify.mjs').classify>} r
 * @param {any} base
 * @param {{ failOn?: string[], vocab?: Set<string>, legacyVocab?: Set<string> }} [opt] vocab: the spec's words (a {word} never
 *   stands for one of them); legacyVocab: the same as 0.5.0 saw it (whole segments only), for baselines before 0.6.0
 */
export function compareBaseline(r, base, opt = {}) {
  const failOn = new Set(opt.failOn ?? ['new-shadow']);
  // Baselines written before 0.6.0 (schemaVersion < 2): `7:run` was not templated, area names and risky words could
  // be folded into {word}, and a Google-style verb was part of a bare {id}. Their keys are brought to today's form, they
  // are compared with area/risky words as words, and a run's `{id}:verb` may match their bare {id} (one way).
  const legacy = !(Number(base?.schemaVersion) >= BASELINE_SCHEMA);
  // today's vocabulary for canonical keys and literal segments; 0.5.0's (whole spec segments) only to decide what an
  // old baseline's {word} may stand for
  const vocab = opt.vocab ?? new Set();
  const oldVocab = opt.legacyVocab ?? vocab;
  const known = new Set((base?.shadow ?? []).map((/** @type {unknown} */ b) => (legacy ? upgradeKey(String(b)) : String(b))));
  // 1) Exact, or with every parameter name as {id} (`{order_id}:cancel` = `{id}:cancel`; two verbs must be equal).
  const knownParams = new Set([...known].map((b) => anyParam(b)));
  // 2) When hidden or folded words are involved (a {word} on either side): two keys match when every segment pair is
  // equal (also after percent-decoding) or, where either side has {word}, both hide to the same thing (--words hide
  // rules: spec words stay, others → {word}, first segment as hide treats it). Two literal segments never meet, so
  // /api/import → /api/export is still new. The cost of hiding: a {word} key also covers a new single-word sibling at
  // that position. Indexed by the canonical (all-hidden) key, then by which positions are literal: linear in practice.
  /** @type {Map<string, { masks: Map<string, { items: string[][], cache: Map<string, Set<string>> }>, over: Map<string, Set<string>> }>} */
  const index = new Map();
  // old baselines: bucketed by a coarse key (every segment hidden with 0.5.0's words), then by which segments are
  // literal (not {word}); per run-key pattern a set of projections (literal: decoded text; against a {word} of the run:
  // the baseline segment hidden with today's words) — linear like the index below
  /** @type {Map<string, Map<string, { items: Array<{ lit: string[], hid: string[] }>, cache: Map<string, Set<string>> }>>} */
  const oldIndex = new Map();
  if (legacy) for (const b of known) {
    const segs = anyParam(b).split('/');
    const mask = segs.map((x, i) => (i > 0 && x === '{word}' ? '0' : '1')).join('');
    const c = canonKey(b, oldVocab, true);
    const byMask = oldIndex.get(c) || new Map(); oldIndex.set(c, byMask);
    const g = byMask.get(mask) || { items: [], cache: new Map() }; byMask.set(mask, g);
    g.items.push({ lit: segs.map((x) => dec(x)), hid: segs.map((x, i) => (i > 0 && mask[i] === '1' ? anyParam(hideSegment(x, vocab, i === 1)) : x)) });
  }
  else for (const b of known) {
    const x = segInfo(b, vocab, legacy);
    const e = index.get(x.canon) || { masks: new Map(), over: new Map() }; index.set(x.canon, e);
    let g = e.masks.get(x.mask);
    if (!g) {
      // past the cap: grouped by pattern, each group a set of its literal projections (still linear)
      if (e.masks.size >= MAX_MASKS) { const o = e.over.get(x.mask) || new Set(); o.add(proj(x.lits, x.mask)); e.over.set(x.mask, o); continue; }
      g = { items: [], cache: new Map() }; e.masks.set(x.mask, g);
    }
    g.items.push(x.lits);
  }
  const anyWordMatch = (/** @type {string} */ k) => {
    if (legacy) return oldMatch(k);
    const x = segInfo(k, vocab, false);
    const e = index.get(x.canon);
    if (!e) return false;
    const kWord = x.mask.includes('0');
    for (const [maskB, set] of e.over) {
      if (!kWord && !maskB.includes('0')) continue;
      const both = [...x.mask].map((c, i) => (c === '1' && maskB[i] === '1' ? '1' : '0')).join('');
      // the group's projections are on its own pattern: compare on the shared literal positions
      for (const p of set) { const l = p.split('\u0000'); if (proj(l, both) === proj(x.lits, both)) return true; }
    }
    for (const [maskB, g] of e.masks) {
      if (!kWord && !maskB.includes('0')) continue; // two literal keys: only exact matches (step 1)
      const both = [...x.mask].map((c, i) => (c === '1' && maskB[i] === '1' ? '1' : '0')).join('');
      let set = g.cache.get(both);
      if (!set) { set = new Set(g.items.map((l) => proj(l, both))); g.cache.set(both, set); }
      if (set.has(proj(x.lits, both))) return true;
    }
    return false;
  };
  /** an old baseline key: equal segments, an old {word} for whatever 0.5.0 would have called a word, a {word} of the run
   * for what hiding turns into it (today's words) @param {string} k */
  function oldMatch(k) {
    const segs = anyParam(k).split('/');
    const byMask = oldIndex.get(canonKey(k, oldVocab, true));
    if (!byMask) return false;
    const kMask = segs.map((x, i) => (i > 0 && x.includes('{word}') ? '0' : '1')).join('');
    const kWord = kMask.includes('0');
    for (const [mask, g] of byMask) {
      if (mask.length !== segs.length || (!kWord && !mask.includes('0'))) continue;
      // positions where the baseline has {word}: the run segment must be a word as 0.5.0 saw words
      if (![...mask].every((c, i) => c === '1' || hideSegment(segs[i], oldVocab, i === 1, { legacy: true }) === '{word}')) continue;
      const pk = (/** @type {(i: number) => string} */ f) => [...mask].map((c, i) => (c === '1' ? f(i) : '')).join('\u0000');
      let set = g.cache.get(kMask);
      if (!set) { set = new Set(g.items.map((it) => pk((i) => (kMask[i] === '1' ? `L${it.lit[i]}` : `H${it.hid[i]}`)))); g.cache.set(kMask, set); }
      if (set.has(pk((i) => (kMask[i] === '1' ? `L${dec(segs[i])}` : `H${segs[i]}`)))) return true;
    }
    return false;
  }
  const match = (/** @type {string} */ k) => known.has(k) || knownParams.has(anyParam(k)) || anyWordMatch(k);
  const isKnown = (/** @type {string} */ k) => match(k) || (legacy && /\}:[^/]+/.test(k) && match(k.replace(/(\{(?!word\})[^{}/]+\}):[^/]+/g, '$1')));
  const newShadow = r.shadow.filter((s) => !isKnown(`${s.method} ${s.path}`));
  const prevDep = new Map((base?.deprecatedInUse ?? []).map((/** @type {any} */ d) => [d.key, d.calls]));
  const depGrowth = r.endpoints
    .filter((e) => e.class === 'deprecated_in_use')
    .filter((e) => e.calls > (prevDep.get(`${e.method} ${e.path}`) ?? 0));
  const fail = (failOn.has('new-shadow') && newShadow.length > 0) || (failOn.has('deprecated-growth') && depGrowth.length > 0);
  return { fail, newShadow, depGrowth };
}

/** A key of a baseline from before 0.6.0 in today's form: `7:run` → `{id}:run`. @param {string} key */
function upgradeKey(key) {
  const sp = key.indexOf(' ');
  if (sp < 0) return key;
  return key.slice(0, sp + 1) + key.slice(sp + 1).split('/').map((seg) => {
    const col = seg.indexOf(':');
    if (col <= 0 || /^\{/.test(seg)) return seg;
    const t = templatePath('/' + seg);
    return t.startsWith('/{id}') ? t.slice(1) : seg;
  }).join('/');
}

/**
 * Per key: the canonical (all-hidden) key, which segments are literal ('1') or carry {word} ('0'), and the decoded
 * literal segments. @param {string} key @param {Set<string>} vocab @param {boolean} legacy
 */
function segInfo(key, vocab, legacy) {
  const segs = anyParam(key).split('/');
  const mask = segs.map((x, i) => (i > 0 && x.includes('{word}') ? '0' : '1')).join('');
  return { canon: canonKey(key, vocab, legacy), mask, lits: segs.map((x, i) => (mask[i] === '1' ? dec(x) : '')) };
}
/** @param {string} x */
const dec = (x) => { try { return decodeURIComponent(x); } catch { return x; } };
/** @param {string[]} lits @param {string} mask */
const proj = (lits, mask) => lits.map((x, i) => (mask[i] === '1' ? x : '')).join('\u0000');

/**
 * Canonical form of a "METHOD /path" key for baseline comparison: every segment hidden, parameters as {id} (a verb
 * after it kept as hiding left it).
 * @param {string} key @param {Set<string>} vocab @param {boolean} [legacy] area names and risky words as words
 * @returns {string}
 */
export function canonKey(key, vocab, legacy = false) {
  const sp = key.indexOf(' ');
  const method = sp < 0 ? '' : key.slice(0, sp);
  let first = true;
  const path = (sp < 0 ? key : key.slice(sp + 1)).split('/').map((seg) => {
    if (!seg) return seg;
    const f = first; first = false;
    return anyParam(hideSegment(seg, vocab, f, { legacy }));
  }).join('/');
  return `${method} ${path}`;
}

/** Key with every named path parameter written as {id}, a verb after it kept ({word} stays: a folded word). @param {string} k */
function anyParam(k) {
  return k.split('/').map((seg) => seg.replace(/^\{(?!word\})[^{}/:]+\}(?=$|:)/, '{id}')).join('/');
}
