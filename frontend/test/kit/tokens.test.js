// Design tokens (F1): both themes define every token and every text/background pair meets WCAG AA contrast (4.5:1).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const css = readFileSync('src/design/tokens.css', 'utf8');
/** Variables declared in the block that starts at `selector`. */
function block(selector) {
  const start = css.indexOf(selector);
  const body = css.slice(css.indexOf('{', start) + 1, css.indexOf('}', start));
  return Object.fromEntries(
    [...body.matchAll(/--([a-z-]+):\s*(#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]),
  );
}
const light = block(':root {');
const dark = block(":root[data-theme='dark']");
const osDark = block(":root:not([data-theme='light'])");

const lum = (hex) => {
  const [r, g, b] = [1, 3, 5]
    .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const PAIRS = [
  ['fg', 'bg'],
  ['fg', 'surface'],
  ['fg', 'subtle'],
  ['muted', 'bg'],
  ['muted', 'surface'],
  ['muted', 'subtle'],
  ['primary-fg', 'primary'],
  ['danger', 'surface'],
  ['danger', 'danger-bg'],
  ['ok', 'ok-bg'],
  ['warn', 'warn-bg'],
  ['info', 'info-bg'],
  ['focus', 'surface'],
  ['focus', 'bg'],
];

describe.each([
  ['light', light],
  ['dark', dark],
])('%s theme', (_name, theme) => {
  it('defines the same tokens as the other theme', () => {
    expect(Object.keys(theme).sort()).toEqual(
      Object.keys(light)
        .filter((k) => !['radius', 'space'].includes(k))
        .sort(),
    );
  });
  it.each(PAIRS)('%s on %s has AA contrast', (fg, bg) => {
    expect(contrast(theme[fg], theme[bg])).toBeGreaterThanOrEqual(4.5);
  });
});

it('the OS-preference block carries the same dark values as the explicit dark theme', () => {
  expect(osDark).toEqual(dark);
});
