// @ts-check
import { hideSegment } from './words.mjs';
// CI baseline: known shadow endpoints. CI fails only on new ones.

/** @param {ReturnType<typeof import('./classify.mjs').classify>} r */
export function makeBaseline(r) {
  return {
    schemaVersion: 1,
    shadow: r.shadow.map((s) => `${s.method} ${s.path}`).sort(),
    deprecatedInUse: r.endpoints.filter((e) => e.class === 'deprecated_in_use').map((e) => ({ key: `${e.method} ${e.path}`, calls: e.calls })),
  };
}

/**
 * @param {ReturnType<typeof import('./classify.mjs').classify>} r
 * @param {any} base
 * @param {{ failOn?: string[], vocab?: Set<string> }} [opt] vocab: the spec's words (a {word} never stands for one of them)
 */
export function compareBaseline(r, base, opt = {}) {
  const failOn = new Set(opt.failOn ?? ['new-shadow']);
  const vocab = opt.vocab ?? new Set();
  const known = new Set(base?.shadow ?? []);
  // 1) Exact, or with every parameter name as {id} (0.5.0 baselines kept {id}; `{id}:<verb>` counts as {id}).
  const knownParams = new Set([...known].map((b) => anyParam(String(b))));
  // 2) When hidden or folded words are involved (a {word} on either side): two keys match when every segment pair is
  // equal (also after percent-decoding) or, where either side has {word}, both hide to the same thing (--words hide
  // rules: spec words stay, others → {word}, first segment as hide treats it). Two literal segments never meet, so
  // /api/import → /api/export is still new. The cost of hiding: a {word} key also covers a new single-word sibling at
  // that position. Indexed by the canonical (all-hidden) key, then by which positions are literal: linear in practice.
  /** @type {Map<string, Map<string, { items: string[][], cache: Map<string, Set<string>> }>>} */
  const index = new Map();
  for (const b of known) {
    const x = segInfo(String(b), vocab);
    const byMask = index.get(x.canon) || new Map(); index.set(x.canon, byMask);
    const g = byMask.get(x.mask) || { items: [], cache: new Map() }; byMask.set(x.mask, g);
    g.items.push(x.lits);
  }
  const anyWordMatch = (/** @type {string} */ k) => {
    const x = segInfo(k, vocab);
    const byMask = index.get(x.canon);
    if (!byMask) return false;
    const kWord = x.mask.includes('0');
    for (const [maskB, g] of byMask) {
      if (!kWord && !maskB.includes('0')) continue; // two literal keys: only exact matches (step 1)
      const both = [...x.mask].map((c, i) => (c === '1' && maskB[i] === '1' ? '1' : '0')).join('');
      let set = g.cache.get(both);
      if (!set) { set = new Set(g.items.map((l) => proj(l, both))); g.cache.set(both, set); }
      if (set.has(proj(x.lits, both))) return true;
    }
    return false;
  };
  const isKnown = (/** @type {string} */ k) => known.has(k) || knownParams.has(anyParam(k)) || anyWordMatch(k);
  const newShadow = r.shadow.filter((s) => !isKnown(`${s.method} ${s.path}`));
  const prevDep = new Map((base?.deprecatedInUse ?? []).map((/** @type {any} */ d) => [d.key, d.calls]));
  const depGrowth = r.endpoints
    .filter((e) => e.class === 'deprecated_in_use')
    .filter((e) => e.calls > (prevDep.get(`${e.method} ${e.path}`) ?? 0));
  const fail = (failOn.has('new-shadow') && newShadow.length > 0) || (failOn.has('deprecated-growth') && depGrowth.length > 0);
  return { fail, newShadow, depGrowth };
}

/**
 * Per key: the canonical (all-hidden) key, which segments are literal ('1') or carry {word} ('0'), and the decoded
 * literal segments. @param {string} key @param {Set<string>} vocab
 */
function segInfo(key, vocab) {
  const dec = (/** @type {string} */ x) => { try { return decodeURIComponent(x); } catch { return x; } };
  const segs = anyParam(key).split('/');
  const mask = segs.map((x, i) => (i > 0 && x.includes('{word}') ? '0' : '1')).join('');
  return { canon: canonKey(key, vocab), mask, lits: segs.map((x, i) => (mask[i] === '1' ? dec(x) : '')) };
}
/** @param {string[]} lits @param {string} mask */
const proj = (lits, mask) => lits.map((x, i) => (mask[i] === '1' ? x : '')).join('\u0000');

/**
 * Canonical form of a "METHOD /path" key for baseline comparison.
 * @param {string} key @param {Set<string>} vocab @returns {string}
 */
export function canonKey(key, vocab) {
  const sp = key.indexOf(' ');
  const method = sp < 0 ? '' : key.slice(0, sp);
  let first = true;
  const path = (sp < 0 ? key : key.slice(sp + 1)).split('/').map((seg) => {
    if (!seg) return seg;
    const f = first; first = false;
    const h = hideSegment(seg, vocab, f);
    return /^\{[^{}/]+\}(:.*)?$/.test(h) && !h.startsWith('{word}') ? '{id}' : h;
  }).join('/');
  return `${method} ${path}`;
}

/** Key with every named path parameter (and `{param}:<verb>`) written as {id} ({word} stays: a folded word, not a parameter). @param {string} k */
function anyParam(k) {
  return k.split('/').map((seg) => (/^\{[^{}/]+\}(:[^/]*)?$/.test(seg) && !seg.startsWith('{word}') ? '{id}' : seg)).join('/');
}
