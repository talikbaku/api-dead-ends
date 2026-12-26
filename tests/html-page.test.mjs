// Runs the script of report.html against a very small DOM and reads the text a person sees at the top of "What changed today".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { toHtml } from '../src/html.mjs';
import { classify } from '../src/classify.mjs';
import { computeChanges } from '../src/changes.mjs';
import { toMarkdown, toTerminal } from '../src/report.mjs';
import { loadSpec } from '../src/spec.mjs';

const SPEC = loadSpec({ paths: { '/api/pay': { post: {} }, '/api/ok': { get: {} } } });
const DAYS = ['2026-03-08', '2026-03-09', '2026-03-10'];

/** Open the page: returns the text of #main and a finder by class. */
function open(html) {
  class Node { constructor(t) { this.data = t; } get textContent() { return this.data; } }
  class El extends Node {
    constructor(tag) { super(''); this.tagName = tag.toUpperCase(); this.kids = []; this.attrs = {}; this.className = ''; }
    append(...k) { this.kids.push(...k.map((x) => (x instanceof Node ? x : new Node(String(x))))); }
    prepend(k) { this.kids.unshift(k); }
    replaceChildren(...k) { this.kids = []; this.append(...k); }
    get children() { return this.kids.filter((k) => k instanceof El); }
    get textContent() { return this.kids.map((k) => k.textContent).join(''); } set textContent(t) { this.kids = [new Node(String(t))]; }
    get classList() { return { contains: (c) => this.className.split(' ').includes(c), add: (c) => { this.className += ' ' + c; } }; }
    setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
    addEventListener() {} querySelector() { return null; } focus() {}
    all(c) { return this.children.flatMap((k) => [...(k.classList.contains(c) ? [k] : []), ...k.all(c)]); }
  }
  const ids = {}; const byId = (id) => (ids[id] ||= new El('div'));
  byId('data').textContent = html.match(/<script id="data"[^>]*>([\s\S]*?)<\/script>/)[1];
  const document = { getElementById: byId, createElement: (t) => new El(t), createElementNS: (_, t) => new El(t), querySelectorAll: () => [], addEventListener() {} };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], { document, window: { addEventListener() {} }, Node, Intl, setTimeout, clearTimeout });
  const main = byId('main');
  return { main, lead: main.all('lead')[0], tiles: main.all('tile').map((t) => t.children.map((k) => k.textContent).join(' | ')) };
}
/** Hourly rows: e5(isToday, hour) 5xx of POST /api/pay, dur(isToday, n) their duration buckets. */
function page({ days = DAYS, upTo = 23, e5, dur = () => null, tz, all, errors, tab }) {
  const rows = days.flatMap((d, i) => Array.from({ length: (i === days.length - 1 ? upTo : 23) + 1 }, (_, h) => {
    const today = i === days.length - 1, n = e5(today, h), hour = `${d}T${String(h).padStart(2, '0')}`;
    return { method: 'POST', path: '/api/pay', calls: 100 + n, status: new Map([['200', 100], ...(n ? [['500', n]] : [])]), day: d, hour, first_seen: `${hour}:00:00.000Z`, last_seen: `${hour}:00:00.000Z`, dur5xx: n ? dur(today, n) : null };
  }));
  const changes = computeChanges(rows, SPEC, { now: Date.parse('2026-03-20') });
  const html = toHtml(classify(all ? all(rows) : rows, SPEC, { days: 3 }), { changes, tz, errors });
  return open(tab ? html.replace("? 'changes' : 'overview', win", `? '${tab}' : '${tab}', win`) : html);
}

test('page: "5xx took" is today\'s, also when today is left out of the report window', () => {
  const p = page({ e5: (t, h) => (t ? (h === 14 ? 300 : 0) : 1), dur: (t, n) => new Map([[t ? '60' : '0.5', n]]), all: (rows) => rows.filter((r) => r.day !== DAYS[2]) });
  assert.equal(p.lead.children[0].textContent, 'POST /api/pay had a burst of 5xx today');
  assert.ok(p.tiles.includes('5xx took today | 30–60 s | looks like a timeout'), p.tiles.join('\n'));
});

test('page: few measured durations are said next to the range', () => {
  const p = page({ e5: (t, h) => (t && h >= 9 ? 40 : 0), dur: () => new Map([['0.5', 3]]) });
  assert.ok(p.tiles.includes('5xx took today | 0.1–0.5 s | most of them (45 of 600 measured)'), p.tiles.join('\n'));
  assert.ok(p.tiles.some((x) => x.startsWith('First hour with a jump | 09:00 | UTC')), p.tiles.join('\n'));
});

test('page: without earlier days it says that nothing was compared, never that all is well', () => {
  // the overview opens first (nothing in errorsUp), so the page is told to start on this tab
  const html = toHtml(classify([], SPEC, {}), { changes: { ...computeChanges([{ method: 'POST', path: '/api/pay', calls: 500, status: new Map([['500', 400], ['200', 100]]), day: DAYS[2], hour: `${DAYS[2]}T09`, first_seen: '', last_seen: '' }], SPEC, { now: Date.parse('2026-03-20') }) } });
  const q = open(html.replace("? 'changes' : 'overview', win", "? 'changes' : 'changes', win"));
  assert.equal(q.lead.children[0].textContent, 'Nothing to compare today with yet');
  assert.match(q.lead.textContent, /No earlier day in the data has these hours\..*Next: fetch with --days 3 or more\./);
  assert.ok(q.tiles.includes('5xx today | 400 | 80.0% of requests'), q.tiles.join('\n'));
  assert.doesNotMatch(q.main.textContent, /No endpoint returns clearly more/);
});

test('page: a burst is named by its own hour, an earlier jump is said apart', () => {
  const p = page({ e5: (t, h) => (t && h === 2 ? 12 : t && h === 14 ? 200 : 0) });
  assert.ok(p.tiles.includes('Burst hour | 14:00 | UTC, burst in one hour, not a trend; first jump at 02:00 UTC'), p.tiles.join('\n'));
  assert.match(p.lead.textContent, /shortly before 14:00 UTC or within that hour\./);
});

test('page: --tz UTC keeps the hour text whole; no jump still gives a next step', () => {
  const p = page({ e5: (t, h) => (t && h === 14 ? 200 : 0), tz: 'UTC' });
  assert.ok(p.tiles.includes('Burst hour | 14:00 | UTC (14:00 UTC), burst in one hour, not a trend'), p.tiles.join('\n'));
  assert.match(page({ e5: (t) => (t ? 4 : 0) }).lead.textContent, /Next: see its status codes in the tab "Server errors"/);
});

test('page: hours without data have no bar and the chart says so', () => {
  const p = page({ upTo: 9, e5: (t, h) => (t && h >= 7 ? 100 : 0) }), bars = p.main.all('bars')[0];
  assert.equal(bars.children.flatMap((s) => s.children).filter((k) => k.tagName === 'I').length, 10);
  assert.match(bars.attrs['aria-label'], /data until 09:59 UTC/);
  assert.match(p.main.all('chart')[0].textContent, /data until 09:59 UTC/);
});

test('page: long paths wrap in headings', () => {
  const css = toHtml(classify([], SPEC, {}), {}).match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css, /\.card h2\{overflow-wrap:anywhere/); assert.match(css, /\.lead h2\{[^}]*overflow-wrap:anywhere/);
});

/** One row per hour for POST /api/pay from hour `from` (index into the hours of DAYS[1] + DAYS[2]) on. */
const rolling = (from, to, e5) => Array.from({ length: to - from + 1 }, (_, i) => {
  const at = from + i, hour = `${DAYS[at < 24 ? 1 : 2]}T${String(at % 24).padStart(2, '0')}`, n = e5(at >= 24, at % 24);
  return { method: 'POST', path: '/api/pay', calls: 100 + n, status: new Map([['200', 100], ...(n ? [['500', n]] : [])]), day: hour.slice(0, 10), hour, first_seen: '', last_seen: '' };
});
const NOW = { now: Date.parse('2026-03-20') };

test('changes: the last 24 hours have no hour in common, so nothing is "up"', () => {
  const rows = rolling(16, 39, () => 40), c = computeChanges(rows, SPEC, NOW);
  assert.deepEqual([c.previousDays, c.comparedHours, c.errorsUp, c.appeared, c.callsUp], [[], 0, [], [], []]);
  assert.equal(c.totals.e5, 640, "today's own numbers stay");
  const r = classify(rows, SPEC, { days: 1 });
  assert.match(toMarkdown(r, { changes: c }), /\| 5xx \| 640 \| — \| — \|/);
  const t = toTerminal(r, { changes: c });
  assert.match(t, /Today, nothing to compare with yet: 2,240 requests, 640 × 5xx/); assert.doesNotMatch(t, /before 0/);
});

test('changes: with some hours in common only those are compared', () => {
  // yesterday from 10:00, today to 15:59, steady 40 per hour: 6 hours in common
  const steady = computeChanges(rolling(10, 39, () => 40), SPEC, NOW);
  assert.deepEqual([steady.comparedHours, steady.totals.e5, steady.totals.e5Before, steady.errorsUp.length], [6, 240, 240, 0]);
  assert.equal(steady.perHour[9].notCompared, true); assert.equal('notCompared' in steady.perHour[10], false);
  assert.match(steady.note, /Only 6 of 16 hours are compared/);
  const rows = rolling(10, 39, (today, h) => (today && (h === 3 || h === 12) ? 100 : 0)), c = computeChanges(rows, SPEC, NOW);
  assert.deepEqual([c.errorsUp[0].e5, c.errorsUp[0].e5Before, c.errorsUp[0].firstErrorHour], [100, 0, 12]);
  const p = open(toHtml(classify(rows, SPEC, { days: 2 }), { changes: c }));
  assert.match(p.lead.textContent, /Only 6 of 16 hours are compared/);
  assert.match(p.lead.textContent, /100 more 5xx today are in hours that were not compared/);
  assert.ok(p.tiles.includes('5xx in compared hours | 0 → 100 | before → today, and 100 in other hours'), p.tiles.join('\n'));
  const r = classify(rows, SPEC, { days: 2 });
  assert.match(toTerminal(r, { changes: c }), /only 6 of 16 hours compared.*; 100 more 5xx today in hours not compared/);
  assert.match(toMarkdown(r, { changes: c }), /100 more 5xx today are in hours that were not compared/);
  // the incident only in an hour that cannot be compared: said and drawn, not hidden behind "no endpoint"
  const c2 = computeChanges(rolling(10, 39, (today, h) => (today && h === 3 ? 500 : 0)), SPEC, NOW);
  assert.equal(c2.errorsUp.length, 0);
  const html = toHtml(classify([], SPEC, {}), { changes: c2 }).replace("? 'changes' : 'overview', win", "? 'changes' : 'changes', win"), q = open(html);
  assert.match(q.lead.textContent, /No endpoint returns clearly more 5xx in compared hours.*500 more 5xx today/);
  assert.match(q.main.all('bars')[0].attrs['aria-label'], /peak 500 03:00 UTC/);
});

test('changes: an hour without rows inside the export is a real 0: a night incident is found', () => {
  const rows = DAYS.flatMap((d, i) => Array.from({ length: 24 }, (_, h) => {
    const n = i === 2 && h === 3 ? 500 : 0, hour = `${d}T${String(h).padStart(2, '0')}`;
    return h >= 6 || n ? [{ method: 'POST', path: '/api/pay', calls: 100 + n, status: new Map([['200', 100], ...(n ? [['500', n]] : [])]), day: d, hour, first_seen: '', last_seen: '' }] : [];
  }).flat());
  const c = computeChanges(rows, SPEC, NOW);
  assert.deepEqual([c.comparedHours, c.errorsUp[0].e5, c.errorsUp[0].e5Before, c.errorsUp[0].burstHour], [24, 500, 0, 3]);
  assert.equal('e5NotCompared' in c.totals, false);
});

test('page: with the minutes known the next step names the minute, error texts first', () => {
  const errors = { note: '', endpoints: [{ method: 'POST', path: '/api/pay', errors5xx: 65, messages: [{ text: 'no answer from the provider', count: 60, firstSeen: '', trace: '' }], timeline: { stepMinutes: 1, points: [[`${DAYS[2]}T14:06`, 2], [`${DAYS[2]}T14:31`, 40], [`${DAYS[2]}T14:32`, 23]] } }] };
  const e5 = (t, h) => (t && h === 14 ? 65 : 0);
  assert.match(page({ e5, errors }).lead.textContent, /Next: read its error texts in the tab "Error texts", then check what was released or changed just before 14:31 UTC\./);
  assert.match(page({ e5, errors, tz: 'America/New_York' }).lead.textContent, /just before 14:31 UTC \(10:31 (EDT|GMT-4)\)\./);
  // minutes of another hour do not name the burst
  const other = { ...errors, endpoints: [{ ...errors.endpoints[0], timeline: { stepMinutes: 1, points: [[`${DAYS[2]}T09:15`, 65]] } }] };
  assert.match(page({ e5, errors: other }).lead.textContent, /shortly before 14:00 UTC or within that hour/);
});

test('page: the overview starts with what fails today', () => {
  const p = page({ e5: (t, h) => (t && h === 14 ? 300 : 0), tab: 'overview' });
  assert.equal(p.lead.children[0].textContent, 'Start with POST /api/pay');
  assert.match(p.main.all('first')[0].textContent, /300 × 5xx today \(before 0\)/);
});
