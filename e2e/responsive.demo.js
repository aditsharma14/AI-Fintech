// Responsive layout (F2): every page at 360, 768 and 1280 px in light and dark has no sideways scroll, tables become cards on phones, controls are touch-sized.
/* global document, localStorage */
// Screenshots go to e2e/screenshots/ and are uploaded by CI as an artifact for review; pixel baselines are not committed because fonts and the demo's relative dates differ per machine.
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';

const SIZES = [
  { name: '360', width: 360, height: 740 },
  { name: '768', width: 768, height: 1024 },
  { name: '1280', width: 1280, height: 800 },
];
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
mkdirSync('screenshots', { recursive: true });

for (const theme of ['light', 'dark']) {
  for (const size of SIZES) {
    test.describe(`${theme} ${size.name}px`, () => {
      test.use({ viewport: { width: size.width, height: size.height }, colorScheme: theme });
      for (const [slug, path, heading] of PAGES) {
        test(`${slug} fits the viewport`, async ({ page }) => {
          await page.addInitScript((t) => localStorage.setItem('aegis-theme', t), theme);
          await page.goto(path);
          await expect(page.getByRole('heading', { level: 1, name: heading })).toBeVisible();
          await page.waitForLoadState('networkidle');
          expect(
            await page.evaluate(() => document.documentElement.getAttribute('data-theme')),
          ).toBe(theme);
          const overflow = await page.evaluate(
            () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
          );
          expect(overflow, 'horizontal overflow in px').toBeLessThanOrEqual(1);

          // Controls a thumb has to hit are at least 24x24 CSS px (WCAG 2.2, 2.5.8).
          const small = await page.evaluate(() =>
            [...document.querySelectorAll('button, select, input:not([type=hidden]), textarea')]
              .filter((el) => el.getClientRects().length > 0)
              .map((el) => ({ el, r: el.getBoundingClientRect() }))
              .filter(({ r }) => r.height < 24 || r.width < 24)
              .map(({ el }) => el.outerHTML.slice(0, 80)),
          );
          expect(small, 'controls smaller than 24px').toEqual([]);

          if (['payments', 'ledger'].includes(slug)) {
            await expect(page.getByRole('table')).toHaveCount(size.width < 768 ? 0 : 1);
          }
          await page.screenshot({
            path: `screenshots/${slug}-${size.name}-${theme}.png`,
            fullPage: true,
          });
        });
      }
    });
  }
}
