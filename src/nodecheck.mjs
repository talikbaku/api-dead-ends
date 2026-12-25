// @ts-check
// Is this Node missing published security fixes? Shown before commands that use the network or parse input files.

/** Oldest Node release per supported line that has all published security fixes (December 2026). */
export const NODE_SECURE = '22.24.0 / 24.24.0 / 26.15.1';
/**
 * Whether this Node lacks published security fixes: 'eol' (no fixes any more: < 22, 23, 25), 'old' (a supported
 * line below its latest security release, e.g. the Brotli fix CVE-2026-111497 in 22.23.4 / 24.22.1 / 26.12.1 and
 * the November and December 2026 releases, and CVE-2026-143945, JSON.parse memory corruption, fixed in 26.15.1),
 * or '' (up to date).
 * @param {string} [v] @returns {'eol' | 'old' | ''}
 */
export function nodeSecurityStatus(v = process.versions.node) {
  const [a, b = 0, c = 0] = v.replace(/^v/, '').split('.').map(Number);
  const lt = (/** @type {number} */ x, /** @type {number} */ y) => b < x || (b === x && c < y);
  if (a < 22 || a === 23 || a === 25) return 'eol';
  if (a === 22) return lt(24, 0) ? 'old' : '';
  if (a === 24) return lt(24, 0) ? 'old' : '';
  if (a === 26) return lt(15, 1) ? 'old' : '';
  return '';
}
/** One-line note for stderr, or '' when Node is up to date. @param {string} [v] */
export function nodeSecurityNote(v = process.versions.node) {
  const st = nodeSecurityStatus(v);
  if (st === 'eol') return `Note: Node ${v} is end-of-life and gets no security fixes; use Node 22, 24 or 26 (at least ${NODE_SECURE}).`;
  if (st === 'old') return `Note: Node ${v} misses Node.js security fixes (October–December 2026, incl. CVE-2026-111497 in fetch's Brotli decoder, the December TLS fixes and CVE-2026-143945 in JSON.parse on Node 26); update to at least ${NODE_SECURE}.`;
  return '';
}

/**
 * Commands that get the note: those that use the network (fetch, probe, logging-probe send) and those that parse
 * input files (report, convert, spec, logging-probe verify): JSON.parse and the YAML/CSV readers run on them.
 * @param {string|undefined} cmd @param {string|undefined} [sub]
 */
export function wantsNodeNote(cmd, sub) {
  return ['fetch', 'probe', 'report', 'convert', 'spec', 'logging-probe'].includes(String(cmd)) && !(cmd === 'logging-probe' && sub !== 'send' && sub !== 'verify');
}
