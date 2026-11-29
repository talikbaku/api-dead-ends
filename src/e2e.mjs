// @ts-check
// E2E coverage: which spec operations a test run really reached.
// An operation is covered only by a response other than the ignored codes (401/403/404 by default):
// a 401/403 means the request stopped at auth, a 404 that it never reached a handler. 5xx counts as covered (the handler ran).
// Computed over every row, today included: a QA batch that just ran is today's traffic.

import { UNSAFE } from './textsafe.mjs';

export const E2E_IGNORE = [401, 403, 404];

/**
 * @param {any} r classify() result over all rows, today included
 * @param {{ ignore?: number[] }} [opt]
 */
export function e2eCoverage(r, { ignore = E2E_IGNORE } = {}) {
  const ign = new Set(ignore.map(Number));
  /** @type {Record<'covered'|'authOrMissingOnly'|'neverCalled'|'statusUnknown', any[]>} */
  const out = { covered: [], authOrMissingOnly: [], neverCalled: [], statusUnknown: [] };
  for (const e of r.endpoints || []) {
    let ok = 0, ignored = 0, unclear = 0, known = 0;
    for (const [c, n] of e.status || []) {
      known += n;
      if (/^[1-5]xx$/i.test(c)) {
        // a class code (4xx) only counts when no ignored code falls in that class
        const cls = Number(c[0]);
        if ([...ign].some((x) => Math.floor(x / 100) === cls)) unclear += n; else ok += n;
      } else if (ign.has(Number(c))) ignored += n;
      else ok += n;
    }
    const item = { method: e.method, path: e.path, calls: e.calls, status: Object.fromEntries(e.status || []), okResponses: ok };
    if (ok > 0) out.covered.push(item);
    else if (!e.calls) out.neverCalled.push(item);
    else if (ignored > 0 && !unclear && known >= e.calls) out.authOrMissingOnly.push(item);
    else out.statusUnknown.push(item); // no status, a class code that may hide an ignored one, or calls without a status
  }
  for (const k of /** @type {const} */ (['covered', 'authOrMissingOnly', 'neverCalled', 'statusUnknown'])) {
    out[k].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
  }
  return {
    ignore: [...ign].sort((a, b) => a - b),
    totals: {
      operations: (r.endpoints || []).length,
      covered: out.covered.length,
      authOrMissingOnly: out.authOrMissingOnly.length,
      neverCalled: out.neverCalled.length,
      statusUnknown: out.statusUnknown.length,
    },
    ...out,
  };
}

/** @param {ReturnType<typeof e2eCoverage>} e @returns {string} */
export function e2eToMarkdown(e) {
  const n = (/** @type {number} */ x) => Number(x).toLocaleString('en-US');
  const code = (/** @type {string} */ s) => `\`${String(s).replace(UNSAFE, '').replace(/[\u0000-\u001f]/g, ' ').replace(/`/g, "'").replace(/\|/g, '\\|')}\``;
  const st = (/** @type {Record<string, number>} */ o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([c, k]) => `${c}:${n(k)}`).join(' ');
  const t = e.totals;
  const ig = e.ignore.join('/');
  const L = ['## E2E coverage', ''];
  L.push(`**${n(t.covered)} of ${n(t.operations)} operations covered**: at least one response other than ${ig}. ${n(t.authOrMissingOnly)} got only ${ig}, ${n(t.neverCalled)} were never called${t.statusUnknown ? `, ${n(t.statusUnknown)} have calls without a clear status` : ''}.`, '');
  L.push(`> Counted over every row, today included (a test run that just finished is today's traffic). A ${ig} means the request stopped at auth or never reached a handler, so it does not count as covered; 5xx does (the handler ran).`, '');
  const table = (/** @type {string} */ title, /** @type {any[]} */ rows, /** @type {boolean} */ withStatus) => {
    L.push(`### ${title}`, '');
    if (!rows.length) { L.push('_None._', ''); return; }
    L.push(withStatus ? '| Method | Path | Calls | Statuses |' : '| Method | Path |', withStatus ? '|---|---|---:|---|' : '|---|---|');
    for (const x of rows) L.push(withStatus ? `| ${code(x.method)} | ${code(x.path)} | ${n(x.calls)} | ${code(st(x.status))} |` : `| ${code(x.method)} | ${code(x.path)} |`);
    L.push('');
  };
  table(`Only ${ig} (not covered)`, e.authOrMissingOnly, true);
  table('Never called', e.neverCalled, false);
  if (e.statusUnknown.length) table('Status unclear', e.statusUnknown, true);
  table('Covered', e.covered, true);
  return L.join('\n');
}
