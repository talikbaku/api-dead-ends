// @ts-check
// No spec? Build the list of operations from the traffic itself, like `spec from-routes` builds it from a route list.
// Every method+path seen becomes an operation, except noise (preflight, scanner paths) and paths that only ever
// answered 404/405 (broken client URLs). A report on it cannot say what is undocumented or not called — it only
// shows errors, traffic and changes. Labelled "traffic only, no spec" everywhere.

import { isNoiseCandidate } from './classify.mjs';
import { routesToOpenApi } from './routes.mjs';
import { loadSpec } from './spec.mjs';

/**
 * `--words fold` without a spec: no word is known, so a position is folded into {word} only when it holds this many
 * different words (customer slugs, names), not three as with a spec — /api/orders, /api/carts, /api/users stay apart.
 */
export const TRAFFIC_MIN_SIBLINGS = 20;

/**
 * Said wherever agent output has no spec: words are hidden by default there (customer words stay out of what an agent
 * reads), and without a spec no word is known, so different routes can merge into one {word} path.
 * @param {string} [mode] the words mode used
 */
export function noSpecWordsNote(mode = 'hide') {
  if (mode === 'hide') return 'Without a spec, words in paths are hidden as {word}, so different routes can merge (/api/orders and /api/carts both become /api/{word}). Pass a spec or routes, or words "fold" if the user agrees to share path words.';
  if (mode === 'fold') return `Without a spec, words are folded into {word} only where one path position holds ${TRAFFIC_MIN_SIBLINGS} or more different words; other words in paths are kept as logged.`;
  return 'Words in paths are shown as logged (words "show").';
}

/** An empty spec: what words are folded against before the operations are built. */
export const EMPTY_SPEC = Object.freeze({ title: '', version: '', base: '', ops: [], generated: true });

/** At most this many endpoints in a spec built from traffic: the busiest (endpoints with 5xx first). */
export const TRAFFIC_MAX_ENDPOINTS = 5000;

/**
 * @param {Array<{ method: string, path: string, calls?: number, status?: Map<string, number> }>} rows usage rows (after word folding)
 * @param {{ max?: number }} [opt]
 * @returns {ReturnType<typeof loadSpec> & { trafficOnly: true, omitted: Set<string> }} omitted: "METHOD path" of the endpoints left out
 */
export function specFromTraffic(rows, opt = {}) {
  const max = opt.max ?? TRAFFIC_MAX_ENDPOINTS;
  /** @type {Map<string, { method: string, path: string, calls: number, e5: number }>} */
  const routes = new Map();
  for (const r of rows) {
    if (isNoiseCandidate(r)) continue;
    let all = 0, nf = 0, e5 = 0;
    for (const [c, n] of r.status || []) { all += n; if (c === '404' || c === '405') nf += n; if (Number(c) >= 500) e5 += n; }
    if (all > 0 && nf === all) continue;
    if (!/^[A-Z]{1,10}$/.test(r.method) || r.method === 'OTHER') continue;
    if (!String(r.path).startsWith('/')) continue;
    const k = `${r.method} ${r.path}`;
    const x = routes.get(k) || { method: r.method, path: r.path, calls: 0, e5: 0 };
    x.calls += Number(r.calls) || 0;
    x.e5 += e5;
    routes.set(k, x);
  }
  // Thousands of distinct paths usually mean IDs or words that were not folded: keep the endpoints that matter
  // (5xx first, then the busiest) so the report stays readable and fast; the rest is counted, not dropped silently.
  let list = [...routes.values()];
  /** @type {Set<string>} */
  const omitted = new Set();
  if (list.length > max) {
    list.sort((a, b) => (b.e5 > 0 ? 1 : 0) - (a.e5 > 0 ? 1 : 0) || b.e5 - a.e5 || b.calls - a.calls);
    for (const x of list.slice(max)) omitted.add(`${x.method} ${x.path}`);
    list = list.slice(0, max);
  }
  const doc = routesToOpenApi(list.map(({ method, path }) => ({ method, path })), { title: 'Traffic only (no spec)' });
  doc.info['x-ade-generated'] = 'spec from-traffic';
  return { ...loadSpec(doc), trafficOnly: true, omitted };
}

/** Rows of the endpoints a traffic spec left out are dropped from the analysis. @template {{ method: string, path: string }} R @param {R[]} rows @param {{ omitted?: Set<string> }} spec */
export function withoutOmitted(rows, spec) {
  const o = spec.omitted;
  return o && o.size ? rows.filter((r) => !o.has(`${r.method} ${r.path}`)) : rows;
}
