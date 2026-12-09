// Shared axe check: fails on serious or critical accessibility violations on the current page.
import { expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** @param {import('@playwright/test').Page} page @param {string} where */
export async function expectAccessible(page, where) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    bad.map((v) => `${v.id}: ${v.help} (${v.nodes.length} nodes)`),
    `serious axe violations on ${where}`,
  ).toEqual([]);
}
