// One character class for every text that comes from traffic or logs: control characters, zero-width and
// bidirectional format characters (they can reorder or hide text in terminals, Markdown and HTML).
// C0/C1 controls, U+061C, U+180E, U+200B-U+200F, U+2028/2029, U+202A-U+202E, U+2060-U+2064, U+2066-U+2069,
// U+FEFF, U+FFF9-U+FFFB (interlinear annotation) and the invisible tag characters U+E0000-U+E007F.
export const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/**
 * Strip unsafe characters and cut to `max`. The input is cut to 4 KB first so later regexes stay cheap.
 * @param {unknown} s @param {number} [max]
 */
export function stripUnsafe(s, max = 300) {
  return String(s).slice(0, 4096).replace(UNSAFE, '').slice(0, max);
}
