// @ts-check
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

/** Whether `old` fits `cur` segment by segment, a {word} in `cur` standing for any word not in the spec. @param {string} cur key with {word} segments @param {string} old the other key @param {Set<string>} [vocab] */
function wordMatch(cur, old, vocab = new Set()) {
  const a = cur.split('/'), b = String(old).split('/');
  if (a.length !== b.length) return false;
  // {word} stands for a word that is not in the spec: folding and hiding never turn a spec word into {word}
  return a.every((x, i) => { if (x === b[i]) return true; if (!x.endsWith('{word}') || x.slice(0, -6) !== b[i].slice(0, x.length - 6)) return false;
    const lit = b[i].slice(x.length - 6); return /^[a-z][a-z_-]{1,40}$/i.test(lit) && !vocab.has(lit.toLowerCase()); });
}

/** Key with every named path parameter written as {id} ({word} stays: it stands for a folded word, not a parameter). @param {string} k */
function anyParam(k) {
  return k.split('/').map((seg) => (/^\{[^{}/]+\}$/.test(seg) && seg !== '{word}' ? '{id}' : seg)).join('/');
}
