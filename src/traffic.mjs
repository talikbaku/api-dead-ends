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

/** An empty spec: what words are folded against before the operations are built. */
export const EMPTY_SPEC = Object.freeze({ title: '', version: '', base: '', ops: [], generated: true });

/**
 * @param {Array<{ method: string, path: string, status?: Map<string, number> }>} rows usage rows (after word folding)
 * @returns {ReturnType<typeof loadSpec> & { trafficOnly: true }}
 */
export function specFromTraffic(rows) {
  /** @type {Map<string, { method: string, path: string }>} */
  const routes = new Map();
  for (const r of rows) {
    if (isNoiseCandidate(r)) continue;
    let all = 0, nf = 0;
    for (const [c, n] of r.status || []) { all += n; if (c === '404' || c === '405') nf += n; }
    if (all > 0 && nf === all) continue;
    if (!/^[A-Z]{1,10}$/.test(r.method) || r.method === 'OTHER') continue;
    if (!String(r.path).startsWith('/')) continue;
    routes.set(`${r.method} ${r.path}`, { method: r.method, path: r.path });
  }
  const doc = routesToOpenApi([...routes.values()], { title: 'Traffic only (no spec)' });
  doc.info['x-ade-generated'] = 'spec from-traffic';
  return { ...loadSpec(doc), trafficOnly: true };
}
