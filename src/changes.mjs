// @ts-check
// "What changed": today (up to the last full hour) against the same hours on the previous days.
// Needs a per-hour usage table (`--hourly`). Totals per hour, endpoints whose calls or errors moved most,
// new and vanished endpoints, peak load, and for error spikes the first hour they started.
// "Today" is the UTC day of the last full hour in the data.

import { matchOp } from './spec.mjs';
import { sumStatus, noiseKeys } from './classify.mjs';
import { addDur, summarizeDur } from './duration.mjs';

/**
 * @param {import('./usage.mjs').UsageRow[]} rows  rows with `hour` ('YYYY-MM-DDTHH', UTC)
 * @param {{ ops: any[] }} spec
 * @param {{ now?: number, days?: number, minCalls?: number, keepPreflight?: boolean }} [opt]  days: how many previous days to compare with (default 2)
 */
export function computeChanges(rows, spec, opt = {}) {
  const hrs = [...new Set(rows.map((r) => r.hour).filter(Boolean))].sort();
  if (!hrs.length) return null;
  const nowHour = new Date(opt.now ?? Date.now()).toISOString().slice(0, 13);
  // the current hour is still filling up; so is the last hour of an export made mid-hour (known from real last_seen times)
  let dataEnd = -Infinity, precise = false;
  for (const r of rows) {
    const t = Date.parse(r.last_seen);
    if (!Number.isFinite(t)) continue;
    if (t % 3600e3 !== 0) precise = true;
    if (t > dataEnd) dataEnd = t;
  }
  if (!precise) dataEnd = Infinity;
  const full = hrs.filter((h) => h < nowHour && Date.parse(`${h}:00:00Z`) + 3600e3 <= dataEnd + 120e3); // 2 min slack for late records
  if (!full.length) return null;
  const lastHour = /** @type {string} */ (full.at(-1));
  const today = lastHour.slice(0, 10);
  const upTo = Number(lastHour.slice(11, 13)); // hours 00..upTo are compared
  const H = upTo + 1;
  const candidates = Array.from({ length: opt.days ?? 2 }, (_, i) => shift(today, -(i + 1)));
  // a previous day counts for an hour only if the data has that hour (an export may start mid-day)
  // … that is, when the hour lies inside the export: an hour without rows after its start had no traffic (a quiet night), a real 0
  const first = /** @type {string} */ (hrs[0]), daysIn = new Set(hrs.map((h) => h.slice(0, 10)));
  const covered = (/** @type {string} */ d, /** @type {number} */ h) => daysIn.has(d) && `${d}T${String(h).padStart(2, '0')}` >= first;
  const daysAt = Array.from({ length: H }, (_, h) => candidates.filter((d) => covered(d, h)).length);
  // like with like: an hour no previous day has (a rolling 24 h export) is not compared, never read as "0 before"
  const base = daysAt.some((n) => n > 0);
  const counts = (/** @type {number} */ h) => !base || daysAt[h] > 0;
  const compared = daysAt.filter((n) => n > 0).length;
  const prevDays = candidates.filter((d) => daysAt.some((_, h) => covered(d, h)));
  // noise (preflight, scanner paths, 404-only) counts in the totals but is no endpoint: its raw paths stay out
  const noise = noiseKeys(rows, spec, { keepPreflight: opt.keepPreflight });
  const keyOf = (/** @type {any} */ r) => { const op = matchOp(spec.ops, r.method, r.path); return op ? `${op.method} ${op.path}` : `${r.method} ${r.path}`; };

  /** @typedef {{ calls: number[], e5: number[], e4: number[] }} Hours */
  /** @returns {Hours} */
  const hours = () => ({ calls: Array(H).fill(0), e5: Array(H).fill(0), e4: Array(H).fill(0) });
  /** @type {Map<string, { method: string, path: string, inSpec: boolean, today: Hours, before: Hours, dur5: Map<string, number> | null }>} */
  const by = new Map();
  const tot = { today: hours(), before: hours() };
  for (const r of rows) {
    if (!r.hour) continue;
    const day = r.hour.slice(0, 10), h = Number(r.hour.slice(11, 13));
    if (h > upTo) continue;
    const side = day === today ? 'today' : candidates.includes(day) ? 'before' : null;
    if (!side) continue;
    const e5 = sumStatus(r.status, (c) => c >= 500), e4 = sumStatus(r.status, (c) => c >= 400 && c < 500);
    if (noise.has(`${r.method} ${r.path}`)) { const t = tot[side]; t.calls[h] += r.calls; t.e5[h] += e5; t.e4[h] += e4; continue; }
    const k = keyOf(r);
    let e = by.get(k);
    if (!e) {
      const [method, ...p] = k.split(' ');
      e = { method, path: p.join(' '), inSpec: !!matchOp(spec.ops, r.method, r.path), today: hours(), before: hours(), dur5: null };
      by.set(k, e);
    }
    if (side === 'today' && r.dur5xx && counts(h)) e.dur5 = addDur(e.dur5, r.dur5xx);
    for (const t of [e[side], tot[side]]) { t.calls[h] += r.calls; t.e5[h] += e5; t.e4[h] += e4; }
  }
  /** per-hour average over the previous days that have that hour @param {number[]} a */
  const avgH = (a) => a.map((x, h) => (daysAt[h] ? x / daysAt[h] : 0));
  const only = (/** @type {number[]} */ a) => a.map((x, h) => (counts(h) ? x : 0));
  const sum = (/** @type {number[]} */ a) => only(a).reduce((x, y) => x + y, 0);
  const min = opt.minCalls ?? 50;
  const rest = (/** @type {number[]} */ a) => a.reduce((x, y) => x + y, 0) - sum(a); // today, in hours that are not compared
  const list = [...by.values()].map((e) => {
    const b5 = avgH(e.before.e5), burst = burstOf(e.today.e5, upTo);
    return {
      method: e.method, path: e.path, inSpec: e.inSpec,
      calls: sum(e.today.calls), callsBefore: sum(avgH(e.before.calls)), e5: sum(e.today.e5), e5Before: sum(b5), e4: sum(e.today.e4), e4Before: sum(avgH(e.before.e4)),
      firstErrorHour: firstBadHour(only(e.today.e5), b5),
      ...(burst.burst && !counts(burst.burstHour ?? 0) ? { burst: false } : burst),
      hourly5xx: e.today.e5,
      ...(rest(e.today.e5) ? { e5NotCompared: rest(e.today.e5) } : {}),
      ...(e.dur5 ? { took5xx: summarizeDur(e.dur5) } : {}), // today only
      peakRps: e.today.calls.reduce((a, x) => Math.max(a, x), 0) / 3600,
    };
  });
  const ratio = (/** @type {number} */ a, /** @type {number} */ b) => (a + 1) / (b + 1);
  const errorsUp = list.filter((x) => x.e5 - x.e5Before >= 10 && ratio(x.e5, x.e5Before) >= 3).sort((a, b) => (b.e5 - b.e5Before) - (a.e5 - a.e5Before));
  const clientErrorsUp = list.filter((x) => x.e4 - x.e4Before >= 50 && ratio(x.e4, x.e4Before) >= 2).sort((a, b) => (b.e4 - b.e4Before) - (a.e4 - a.e4Before));
  const callsUp = list.filter((x) => Math.max(x.calls, x.callsBefore) >= min && x.callsBefore > 0 && x.calls / x.callsBefore >= 1.5).sort((a, b) => b.calls / b.callsBefore - a.calls / a.callsBefore);
  const callsDown = list.filter((x) => x.calls > 0 && Math.max(x.calls, x.callsBefore) >= min && x.calls / Math.max(x.callsBefore, 1) <= 0.67).sort((a, b) => a.calls / Math.max(a.callsBefore, 1) - b.calls / Math.max(b.callsBefore, 1));
  const appeared = list.filter((x) => x.calls >= 20 && x.callsBefore === 0).sort((a, b) => b.calls - a.calls);
  const vanished = list.filter((x) => x.calls === 0 && x.callsBefore >= 20 && !(by.get(`${x.method} ${x.path}`)?.today.calls.some((n) => n > 0))).sort((a, b) => b.callsBefore - a.callsBefore);
  // calls and 5xx up together: more load on an endpoint that now fails (retries, a client loop, an exhausted pool)
  const loadAndErrors = errorsUp.filter((x) => x.callsBefore > 0 && x.calls / x.callsBefore >= 1.3);
  const bCalls = avgH(tot.before.calls), b5 = avgH(tot.before.e5);
  const peakOf = (/** @type {number[]} */ a) => a.reduce((b, x, h) => (x > b.calls ? { hour: h, calls: x } : b), { hour: 0, calls: 0 });
  const pT = peakOf(only(tot.today.calls)), pB = peakOf(bCalls);
  const none = (/** @type {typeof list} */ a) => (base ? a : []);
  return {
    today, upToHour: upTo, previousDays: prevDays, comparedHours: compared,
    totals: { calls: sum(tot.today.calls), callsBefore: sum(bCalls), e5: sum(tot.today.e5), e5Before: sum(b5), ...(rest(tot.today.e5) ? { e5NotCompared: rest(tot.today.e5) } : {}) },
    perHour: tot.today.calls.map((c, h) => ({ hour: h, calls: c, callsBefore: bCalls[h], e5: tot.today.e5[h], e5Before: b5[h], ...(daysAt[h] ? {} : { notCompared: true }) })),
    load: { peakHour: pT.hour, peakRps: pT.calls / 3600, peakHourBefore: pB.hour, peakRpsBefore: pB.calls / 3600 },
    errorsUp: none(errorsUp), clientErrorsUp: none(clientErrorsUp), loadAndErrors: none(loadAndErrors),
    callsUp: none(callsUp), callsDown: none(callsDown), appeared: none(appeared), vanished: none(vanished),
    note: base
      ? `Today (UTC day) 00:00–${String(upTo).padStart(2, '0')}:59 UTC against the same hours on ${prevDays.join(', ')} (average per hour over the days that have it).${compared < H ? ` Only ${compared} of ${H} hours are compared: the earlier days have no data for the others.` : ''}${precise ? '' : ' The data has no exact last-seen times: if it was exported mid-hour, the last hour is partial.'}`
      : 'No previous days in the data have these hours, so there is nothing to compare with — fetch with --days 3 or more.',
  };
}

/**
 * A one-hour burst, not a trend: at least 80% of today's 5xx fall into one hour, and the hour after it (which must
 * already be in the data) is quiet again (≤ 10% of that hour). An hourly table cannot say more: a minute-long burst
 * looks like "5xx up from that hour" — the error texts (--errors) carry 5xx per minute.
 * @param {number[]} e5 per hour today @param {number} upTo last full hour
 * @returns {{ burst: boolean, burstHour?: number }}
 */
export function burstOf(e5, upTo) {
  const total = e5.reduce((a, b) => a + b, 0);
  if (total < 10) return { burst: false };
  let h = 0;
  e5.forEach((x, i) => { if (x > e5[h]) h = i; });
  if (h >= upTo || e5[h] < 0.8 * total || (e5[h + 1] || 0) > 0.1 * e5[h]) return { burst: false };
  return { burst: true, burstHour: h };
}

/**
 * The busiest stretch of a 5xx timeline (errors.json `timeline`): at most `span` steps in a row with the most 5xx.
 * The timeline comes from a file: anything malformed gives null.
 * @param {any} tl { stepMinutes, points: [['YYYY-MM-DDTHH:MM', n], …] } @param {{ span?: number, min?: number }} [o]
 * @returns {{ from: string, to: string, n: number, total: number, share: number } | null} from/to: 'YYYY-MM-DD HH:MM' UTC, `to` exclusive
 */
export function peakWindow(tl, o = {}) {
  const step = Number(tl?.stepMinutes);
  if (!Number.isInteger(step) || step < 1 || step > 1440 || !Array.isArray(tl?.points)) return null;
  /** @type {Array<[number, number]>} */
  const pts = [];
  for (const p of tl.points.slice(0, 5000)) {
    if (!Array.isArray(p) || typeof p[0] !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(p[0])) continue;
    const t = Date.parse(`${p[0]}:00Z`), n = Number(p[1]);
    if (Number.isFinite(t) && Number.isFinite(n) && n > 0) pts.push([t, n]);
  }
  pts.sort((a, b) => a[0] - b[0]);
  const total = pts.reduce((a, p) => a + p[1], 0);
  if (!total || total < (o.min ?? 10)) return null;
  const span = (o.span ?? 5) * step * 60e3;
  let best = { i: 0, j: 0, n: 0 }, j = 0, sum = 0;
  for (let i = 0; i < pts.length; i++) {
    while (j < pts.length && pts[j][0] < pts[i][0] + span) { sum += pts[j][1]; j++; }
    if (sum > best.n) best = { i, j: j - 1, n: sum };
    sum -= pts[i][1];
  }
  const fmt = (/** @type {number} */ t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
  return { from: fmt(pts[best.i][0]), to: fmt(pts[best.j][0] + step * 60e3), n: best.n, total, share: best.n / total };
}

/** "86% of 5xx between 09:14 and 09:16 UTC (2026-03-10)" when one short stretch holds at least half of them. @param {ReturnType<typeof peakWindow>} w */
export function peakText(w) {
  if (!w || w.share < 0.5) return '';
  const d = w.from.slice(0, 10), same = w.to.slice(0, 10) === d;
  return `${Math.round(w.share * 100)}% of 5xx between ${w.from.slice(11)} and ${same ? w.to.slice(11) : w.to} UTC (${d})`;
}

/** First hour where 5xx jump. @param {number[]} today @param {number[]} before */
export function firstBadHour(today, before) {
  const i = today.findIndex((n, h) => isBadHour(n, before[h] || 0));
  return i < 0 ? null : i;
}

/** 5xx in an hour: ≥ 10 and ≥ 5 × the same hour before + 5. @param {number} n @param {number} before */
export function isBadHour(n, before) { return n >= 10 && n >= 5 * before + 5; }

/** @param {string} day @param {number} n */
function shift(day, n) {
  return new Date(Date.parse(day + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
}

/** Requests per second, readable at any size. @param {number} x */
export function rps(x) {
  return x >= 10 ? x.toFixed(0) : x >= 1 ? x.toFixed(1) : x >= 0.01 ? x.toFixed(2) : x > 0 ? '<0.01' : '0';
}

/** Hour label in UTC and, optionally, in a named time zone. @param {string} day @param {number} h @param {string} [tz] */
export function hourLabel(day, h, tz) {
  const utc = `${String(h).padStart(2, '0')}:00 UTC`;
  if (!tz) return utc;
  try {
    const local = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' }).format(new Date(`${day}T${String(h).padStart(2, '0')}:00:00Z`));
    return `${utc} (${local})`;
  } catch { return utc; }
}
