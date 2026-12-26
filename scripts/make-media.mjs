// Builds the animated terminal SVGs for the README from REAL output (no mock-ups).
//   node scripts/make-media.mjs            → docs/media/report-{light,dark}.svg
//   node scripts/make-media.mjs docs/media/claude-session.json  also → docs/media/claude-{light,dark}.svg
// <session.json>: a real `claude -p` run: prompt, steps, answer, and the cards/chart that condense that answer.
// Animated SVG uses only CSS (GitHub renders <img> SVGs without scripts or external fonts).

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = new URL('..', import.meta.url).pathname;
const OUT = ROOT + 'docs/media/';
mkdirSync(OUT, { recursive: true });

const THEMES = {
  light: { bg: '#ffffff', bar: '#f1f3f5', border: '#d0d7de', text: '#1f2328', dim: '#6e7781', prompt: '#0969da', red: '#cf222e', yellow: '#9a6700', cyan: '#0550ae', green: '#1a7f37', user: '#8250df' },
  dark: { bg: '#0d1117', bar: '#161b22', border: '#30363d', text: '#e6edf3', dim: '#8b949e', prompt: '#58a6ff', red: '#ff7b72', yellow: '#d29922', cyan: '#79c0ff', green: '#3fb950', user: '#d2a8ff' },
};
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * @param {{ title: string, command: string, lines: Array<{ text: string, color?: string, bold?: boolean }>, width?: number, cycle?: number, file: string }} o
 */
function terminal(o) {
  const W = o.width || 760, LH = 19, PAD = 16, TOP = 36, FS = 13, CH = 7.83; // char width of a 13px monospace font
  const H = TOP + PAD + (o.lines.length + 1) * LH + PAD;
  const T = o.cycle || 16;
  const typeEnd = Math.min(2.4, 0.5 + o.command.length * 0.03);
  const pct = (sec) => ((sec / T) * 100).toFixed(2);
  const fadeAt = T - 1.4;
  for (const [name, c] of Object.entries(THEMES)) {
    let css = `text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:${FS}px;white-space:pre}`;
    css += `.cur{animation:cur ${T}s steps(1) infinite}@keyframes cur{0%,${pct(typeEnd)}%{opacity:1}${pct(typeEnd + 0.01)}%,100%{opacity:0}}`;
    // typing: a cover over the command slides right in steps
    css += `.cover{animation:type ${T}s steps(${o.command.length}) infinite}@keyframes type{0%,${pct(0.4)}%{transform:translateX(0)}${pct(typeEnd)}%,100%{transform:translateX(${(o.command.length + 1) * CH}px)}}`;
    let body = '';
    o.lines.forEach((l, i) => {
      const at = typeEnd + 0.5 + i * (l.text ? 0.22 : 0.08);
      css += `.l${i}{opacity:0;animation:l${i} ${T}s infinite}@keyframes l${i}{0%,${pct(at)}%{opacity:0}${pct(at + 0.12)}%,${pct(fadeAt)}%{opacity:1}${pct(fadeAt + 0.8)}%,100%{opacity:0}}`;
      body += `<text class="l${i}" x="${PAD}" y="${TOP + PAD + (i + 2) * LH - 5}" fill="${c[l.color || 'text']}"${l.bold ? ' font-weight="700"' : ''}>${esc(l.text)}</text>`;
    });
    css += `.cmd{animation:cmd ${T}s infinite}@keyframes cmd{0%,${pct(fadeAt)}%{opacity:1}${pct(fadeAt + 0.8)}%,100%{opacity:0}}`;
    const y0 = TOP + PAD + LH - 5;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title)}">
<style>${css}</style>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${c.bg}" stroke="${c.border}"/>
<path d="M0.5 10.5a10 10 0 0 1 10-10h${W - 21}a10 10 0 0 1 10 10v16h-${W - 1}z" fill="${c.bar}"/>
<circle cx="18" cy="14" r="5" fill="#ff5f57"/><circle cx="36" cy="14" r="5" fill="#febc2e"/><circle cx="54" cy="14" r="5" fill="#28c840"/>
<text x="${W / 2}" y="18" text-anchor="middle" fill="${c.dim}" style="font-size:12px">${esc(o.title)}</text>
<defs><clipPath id="screen"><rect x="1" y="27" width="${W - 2}" height="${H - 28}" rx="9"/></clipPath></defs>
<g clip-path="url(#screen)">
<g class="cmd"><text x="${PAD}" y="${y0}" fill="${c.prompt}">$</text><text x="${PAD + 2 * CH}" y="${y0}" fill="${c.text}">${esc(o.command)}</text>
<g class="cover"><rect x="${PAD + 2 * CH}" y="${y0 - FS}" width="${W}" height="${LH}" fill="${c.bg}"/>
<rect class="cur" x="${PAD + 2 * CH}" y="${y0 - FS + 2}" width="${CH}" height="${FS + 2}" fill="${c.dim}"/></g></g>
${body}
</g>
</svg>
`;
    writeFileSync(OUT + `${o.file}-${name}.svg`, svg);
  }
}

/**
 * One question → headline, big numbers, one chart. Plays once and stops; with reduced motion it is static.
 * @param {{ title: string, prompt: string, headline: string, cards: Array<{ label: string, value: string, note: string, color: string, asked: string }>, chart: { title: string, values: number[] }, next: string, footnote: string, file: string }} o
 */
function cards(o) {
  const W = 760, H = 546, DY = 78, PAD = 20, GAP = 12, CW = (W - 2 * PAD - 3 * GAP) / 4;
  const max = Math.max(...o.chart.values), peak = o.chart.values.indexOf(max), step = (W - 2 * PAD) / o.chart.values.length;
  const BASE = 366, BAR = 72;
  const bx = (/** @type {number} */ i) => PAD + i * step;
  const hour = (/** @type {number} */ i) => `${String(i).padStart(2, '0')}:00`;
  for (const [name, c] of Object.entries(THEMES)) {
    const css = `text{font-family:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}`
      + '@keyframes in{from{opacity:0;transform:translateY(8px)}}@keyframes up{from{transform:scaleY(0)}}.a{animation:in .4s ease-out both}'
      + `.p{animation:up .6s ease-out 2.7s both;transform-origin:0 ${BASE}px}@media (prefers-reduced-motion:reduce){.a,.p{animation:none}}`;
    // Each asked part is bold in the colour of the card that answers it; textLength keeps the line inside the box in any system font.
    let rest = o.prompt, spans = '';
    for (const k of o.cards) {
      const i = rest.indexOf(k.asked);
      if (i < 0) throw new Error(`"${k.asked}" is not in the prompt`);
      spans += `${esc(rest.slice(0, i))}<tspan font-weight="700" fill="${c[k.color]}">${esc(k.asked)}</tspan>`;
      rest = rest.slice(i + k.asked.length);
    }
    const ask = `<text x="${PAD + 16}" y="101" font-size="18.5" textLength="${W - 2 * PAD - 32}" lengthAdjust="spacingAndGlyphs" fill="${c.dim}">${spans}${esc(rest)}</text>`;
    const at = (/** @type {number} */ s) => `class="a" style="animation-delay:${s}s"`;
    const tiles = o.cards.map((k, i) => {
      const x = PAD + i * (CW + GAP);
      return `<g ${at(+(0.8 + i * 0.4).toFixed(1))}><rect x="${x}" y="130" width="${CW}" height="108" rx="10" fill="${c.bar}" stroke="${c.border}"/>
<text x="${x + 14}" y="155" font-size="14" fill="${c.text}">${esc(k.label)}</text>
<text x="${x + 14}" y="196" font-size="34" font-weight="700" fill="${c[k.color]}">${esc(k.value)}</text>
<text x="${x + 14}" y="222" font-size="14" fill="${c.text}">${esc(k.note)}</text></g>`;
    }).join('\n');
    const bars = o.chart.values.map((v, i) => { const h = v ? Math.max(4, (v / max) * BAR) : 2; return `<rect${i === peak ? ' class="p"' : ''} x="${(bx(i) + 3).toFixed(1)}" y="${BASE - h}" width="${(step - 6).toFixed(1)}" height="${h}" rx="${v ? 3 : 1}" fill="${v ? c.red : c.border}"/>`; }).join('');
    const tick = (/** @type {number} */ i) => `<text x="${(bx(i) + step / 2).toFixed(1)}" y="${BASE + 18}" text-anchor="middle" font-size="13" fill="${c.text}"${i === peak ? ' font-weight="700"' : ''}>${hour(i)}</text>`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(o.title)}">
<style>${css}</style>
<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10" fill="${c.bg}" stroke="${c.border}"/>
<path d="M0.5 10.5a10 10 0 0 1 10-10h${W - 21}a10 10 0 0 1 10 10v16h-${W - 1}z" fill="${c.bar}"/>
<circle cx="18" cy="14" r="5" fill="#ff5f57"/><circle cx="36" cy="14" r="5" fill="#febc2e"/><circle cx="54" cy="14" r="5" fill="#28c840"/>
<text x="${W / 2}" y="18" text-anchor="middle" font-size="12" fill="${c.dim}">${esc(o.title)}</text>
<rect x="${PAD}" y="44" width="${W - 2 * PAD}" height="76" rx="14" fill="none" stroke="${c.user}" stroke-width="2"/>
<text x="${PAD + 16}" y="70" font-size="14" font-weight="700" fill="${c.user}">You ask</text>
${ask}
<g transform="translate(0 ${DY})"><text ${at(0.4)} x="${PAD}" y="72" font-size="14" font-weight="700" fill="${c.user}">Claude answers</text>
<text ${at(0.4)} x="${PAD}" y="106" font-size="26" font-weight="700" fill="${c.text}">${esc(o.headline)}</text>
${tiles}
<g ${at(2.4)}><text x="${PAD}" y="272" font-size="14" fill="${c.text}">${esc(o.chart.title)}</text>${bars}
<text x="${(bx(peak) + step + 4).toFixed(1)}" y="${BASE - BAR + 18}" font-size="20" font-weight="700" fill="${c.red}">${max}</text>
${[0, 6, peak, o.chart.values.length - 1].map(tick).join('')}</g>
<g ${at(3.2)}><text x="${PAD}" y="422" font-size="16" font-weight="700" fill="${c.prompt}">${esc(o.next)}</text>
<text x="${PAD}" y="447" font-size="13" fill="${c.dim}">${esc(o.footnote)}</text></g></g>
</svg>
`;
    writeFileSync(OUT + `${o.file}-${name}.svg`, svg);
  }
}

// 1. Real `report` run on the synthetic Shop API example.
// Written to a temp folder: examples/report belongs to make-examples.mjs.
const tmp = mkdtempSync(join(tmpdir(), 'ade-media-'));
const r = spawnSync(process.execPath, [ROOT + 'bin/api-dead-ends.mjs', 'report', '--usage', 'examples/shop-usage-hourly.csv', '--spec', 'examples/shop.openapi.json', '--errors', 'examples/shop-errors.json', '--out', tmp],
  { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
rmSync(tmp, { recursive: true, force: true });
if (r.status !== 0) throw new Error(r.stderr);
const out = r.stderr.trimEnd().split('\n').filter((l) => !/^Note: Node/.test(l))
  .map((l) => l.replace(` → ${tmp}/report.md`, ' → report/report.md'))
  .flatMap((l) => {
    if (l.length <= 98) return [l];
    if (l.includes(', rare')) return l.split(/(?<=,) (?=rare)/).map((p, i) => (i ? '  ' + p : p));
    return l.split(/(?<=,) (?=burst)|(?<=;) /).map((p, i) => (i ? ' '.repeat(44) + p : p));
  });
const color = (l) => (/^[✖▲Δ⏱]/.test(l) ? { color: 'red', bold: true } : /^[!↓]/.test(l) ? { color: 'yellow', bold: true } : /^○/.test(l) ? { color: 'cyan', bold: true } : /^\s+…/.test(l) ? { color: 'dim' } : /operations:|deprecated in use|→ report/.test(l) ? { color: 'green' } : {});
terminal({
  title: 'api-dead-ends — your traffic vs your OpenAPI spec',
  command: 'npx api-dead-ends report --usage usage.csv --spec openapi.json --errors errors.json --out report/',
  lines: out.map((text) => ({ text, ...color(text) })),
  width: 830,
  file: 'report',
});
console.log('report-{light,dark}.svg');

// 2. Optional: a real Claude Code session with the plugin.
if (process.argv[2]) {
  const s = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  cards({ title: 'Claude Code + api-dead-ends plugin', ...s, file: 'claude' });
  console.log('claude-{light,dark}.svg');
}
