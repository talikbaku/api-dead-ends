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
  // Parameter names do not matter: baselines written before 0.5.0 saved every parameter as {id} ({order_id} now keeps its name).
  const knownParams = new Set([...known].map((b) => anyParam(String(b))));
  // A {word} segment (words folded or hidden at report time) matches any word in older baselines that kept the literal.
  // Both ways: a baseline written with words hidden ({word}) matches a run that shows or folds them, and the other way.
  // Parameter names are normalised on both sides first ({tenant} and {id} are the same parameter).
  const withWord = [...knownParams].filter((b) => b.includes('{word}'));
  const isKnown = (/** @type {string} */ k) => known.has(k) || knownParams.has(anyParam(k))
    || (k.includes('{word}') && [...knownParams].some((b) => wordMatch(anyParam(k), b, vocab)))
    || withWord.some((b) => wordMatch(b, anyParam(k), vocab));
  const newShadow = r.shadow.filter((s) => !isKnown(`${s.method} ${s.path}`));
  const prevDep = new Map((base?.deprecatedInUse ?? []).map((/** @type {any} */ d) => [d.key, d.calls]));
  const depGrowth = r.endpoints
    .filter((e) => e.class === 'deprecated_in_use')
    .filter((e) => e.calls > (prevDep.get(`${e.method} ${e.path}`) ?? 0));
  const fail = (failOn.has('new-shadow') && newShadow.length > 0) || (failOn.has('deprecated-growth') && depGrowth.length > 0);
  return { fail, newShadow, depGrowth };
}

/**
 * Whether `old` fits `cur` segment by segment: a segment of `cur` with {word} becomes an anchored pattern (literal
 * parts escaped, each {word} any text up to the next `/`), and what a {word} stands for must not be a spec word or a
 * parameter — hiding never turns those into {word}. Works for {word}.json, {word}:verb and spaced or encoded words.
 * @param {string} cur key with {word} segments @param {string} old the other key @param {Set<string>} [vocab]
 */
function wordMatch(cur, old, vocab = new Set()) {
  const a = cur.split('/'), b = String(old).split('/');
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    if (x === b[i]) return true;
    if (!x.includes('{word}')) return false;
    // a whole {word} segment stands only for a segment that hiding turns into {word} (not {word}:cancel, not {id})
    if (x === '{word}') return hideSegment(b[i], vocab) === '{word}' && b[i] !== '{id}';
    const re = new RegExp(`^${x.split('{word}').map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('([^/]{1,200})')}$`);
    const m = re.exec(b[i]);
    if (!m) return false;
    return m.slice(1).every((c) => {
      let d = c;
      try { d = decodeURIComponent(c); } catch { /* opaque: compare as is */ }
      return c === '{word}' || (!/[{}]/.test(c) && !vocab.has(d.toLowerCase()));
    });
  });
}

/** Key with every named path parameter written as {id} ({word} stays: it stands for a folded word, not a parameter). @param {string} k */
function anyParam(k) {
  return k.split('/').map((seg) => (/^\{[^{}/]+\}$/.test(seg) && seg !== '{word}' ? '{id}' : seg)).join('/');
}
