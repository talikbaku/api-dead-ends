// @ts-check
// No spec? Build the list of operations from the traffic itself, like `spec from-routes` builds it from a route list.
// Every method+path seen becomes an operation, except noise (preflight, scanner paths) and paths that only ever
// answered 404/405 (broken client URLs). A report on it cannot say what is undocumented or not called — it only
// shows errors, traffic and changes. Labelled "traffic only, no spec" everywhere.

import { noiseKind } from './classify.mjs';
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
 * @param {'cli'|'mcp'} [surface] how the way out is spelled: `--words fold` (CLI) or words "fold" (MCP)
 */
export function noSpecWordsNote(mode = 'hide', surface = 'mcp') {
  if (mode === 'hide') return `Without a spec, words in paths are hidden as {word}, so different routes can merge (/api/orders and /api/carts both become /api/{word}). ${surface === 'cli' ? 'Pass --spec, or --words fold' : 'Pass a spec or routes, or words "fold"'} if the user agrees to share path words.`;
  if (mode === 'fold') return `Without a spec, words are folded into {word} only where one path position holds ${TRAFFIC_MIN_SIBLINGS} or more different words; other words in paths are kept as logged.`;
  return 'Words in paths are shown as logged (words "show").';
}

/** An empty spec: what words are folded against before the operations are built. */
export const EMPTY_SPEC = Object.freeze({ title: '', version: '', base: '', ops: [], generated: true });

/** At most this many endpoints in a spec built from traffic: endpoints with 5xx first, then new ones (at most 10% of the cap), then the busiest. */
export const TRAFFIC_MAX_ENDPOINTS = 5000;
/** Share of the cap that new endpoints (seen only on the last day or hour) can take ahead of the busiest. */
export const NEW_SHARE = 0.1;

/**
 * @param {Array<{ method: string, path: string, calls?: number, status?: Map<string, number>, day?: string, hour?: string }>} rows usage rows (after word folding)
 * @param {{ max?: number, keepPreflight?: boolean }} [opt] keepPreflight: as passed to classify (OPTIONS/HEAD are endpoints then)
 * @returns {ReturnType<typeof loadSpec> & { trafficOnly: true, omitted: Set<string> }} omitted: "METHOD path" of the endpoints left out
 */
export function specFromTraffic(rows, opt = {}) {
  const max = opt.max ?? TRAFFIC_MAX_ENDPOINTS;
  /** @type {Map<string, { method: string, path: string, calls: number, e5: number }>} */
  const routes = new Map();
  for (const r of rows) {
    // exactly what classify sets aside as noise (preflight, scanner paths without a 2xx, 404/405-only paths), so every
    // pair is an endpoint, noise or left out and the summary adds up
    if (noiseKind(r, false, { keepPreflight: opt.keepPreflight })) continue;
    let e5 = 0;
    for (const [c, n] of r.status || []) if (Number(c) >= 500) e5 += n;
    if (!/^[A-Z]{1,10}$/.test(r.method) || r.method === 'OTHER') continue;
    if (!String(r.path).startsWith('/')) continue;
    const k = `${r.method} ${r.path}`;
    const x = routes.get(k) || { method: r.method, path: r.path, calls: 0, e5: 0, at: new Set() };
    x.calls += Number(r.calls) || 0;
    x.e5 += e5;
    x.at.add(r.hour || r.day || '');
    routes.set(k, x);
  }
  // New endpoints: seen only in the latest day (or hour) of the table — a release that just added a route.
  const latest = rows.reduce((m, r) => { const t = r.hour || r.day || ''; return t > m ? t : m; }, '');
  const isNew = (/** @type {{ at: Set<string> }} */ x) => (latest && x.at.size === 1 && x.at.has(latest) ? 1 : 0);
  // Thousands of distinct paths usually mean IDs or words that were not folded: keep the endpoints that matter
  // (5xx first, then new endpoints, then the busiest) so the report stays readable and fast; the rest is counted
  // (endpoints and requests: classify adds their calls to the totals), not dropped silently.
  let list = [...routes.values()];
  /** @type {Set<string>} */
  const omitted = new Set();
  if (list.length > max) {
    // new endpoints get at most 10% of the cap (the busiest of them): thousands of one-off paths on the last day
    // (IDs that were not folded) must not push out the endpoints that carry the traffic
    const quota = Math.max(1, Math.floor(max * NEW_SHARE));
    const promoted = new Set(list.filter((x) => isNew(x)).sort((a, b) => b.calls - a.calls).slice(0, quota));
    const pr = (/** @type {any} */ x) => (promoted.has(x) ? 1 : 0);
    list.sort((a, b) => (b.e5 > 0 ? 1 : 0) - (a.e5 > 0 ? 1 : 0) || pr(b) - pr(a) || b.e5 - a.e5 || b.calls - a.calls);
    for (const x of list.slice(max)) omitted.add(`${x.method} ${x.path}`);
    list = list.slice(0, max);
  }
  const doc = routesToOpenApi(list.map(({ method, path }) => ({ method, path })), { title: 'Traffic only (no spec)' });
  doc.info['x-ade-generated'] = 'spec from-traffic';
  return { ...loadSpec(doc), trafficOnly: true, omitted };
}

/** Rows of the endpoints a traffic spec left out, dropped (hourly rows for "What changed today"; classify counts them itself). @template {{ method: string, path: string }} R @param {R[]} rows @param {{ omitted?: Set<string> }} spec */
export function withoutOmitted(rows, spec) {
  const o = spec.omitted;
  return o && o.size ? rows.filter((r) => !o.has(`${r.method} ${r.path}`)) : rows;
}
