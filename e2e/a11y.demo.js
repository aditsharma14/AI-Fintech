// Accessibility gate on the demo build: axe finds ZERO violations of any impact on every page, in light and dark, at 1280 and 360 px.
/* global localStorage */
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const PAGES = [
  ['payments', '/AI-Fintech/payments', 'Payments'],
  ['ledger', '/AI-Fintech/ledger', 'Ledger'],
  ['reconciliation', '/AI-Fintech/reconciliation', 'Reconciliation'],
  ['webhooks', '/AI-Fintech/deliveries', 'Webhook deliveries'],
  ['api-keys', '/AI-Fintech/api-keys', 'API keys'],
  ['checkout', '/AI-Fintech/checkout', 'Test checkout'],
  ['copilot', '/AI-Fintech/copilot', 'Ops Copilot'],
  ['investigations', '/AI-Fintech/investigations', 'Investigations'],
  ['disputes', '/AI-Fintech/disputes', 'Disputes'],
  ['orders', '/AI-Fintech/orders', 'Orders'],
  ['team', '/AI-Fintech/team', 'Team'],
  ['audit-log', '/AI-Fintech/audit-log', 'Audit log'],
  ['account', '/AI-Fintech/account', 'Account'],
];

for (const theme of ['light', 'dark']) {
  for (const width of [1280, 360]) {
    test.describe(`axe ${theme} ${width}px`, () => {
      test.use({ viewport: { width, height: 800 }, colorScheme: theme });
      for (const [slug, path, heading] of PAGES) {
        test(`${slug} has no axe violations`, async ({ page }) => {
          await page.addInitScript((t) => localStorage.setItem('aegis-theme', t), theme);
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
          await page.waitForLoadState('networkidle');
          const { violations } = await new AxeBuilder({ page }).analyze();
          expect(
            violations.map((v) => `${v.impact} ${v.id}: ${v.help} (${v.nodes.length} nodes)`),
            `axe violations on ${slug} (${theme}, ${width}px)`,
          ).toEqual([]);
        });
      }
    });
  }
}
