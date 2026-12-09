// Browser e2e: register, create an order, pay through the mock checkout, see it captured, refund, see ledger and reconciliation; axe finds no serious violations.
import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

/** Fails on serious or critical accessibility violations on the current page. @param {import('@playwright/test').Page} page @param {string} where */
async function expectAccessible(page, where) {
  const { violations } = await new AxeBuilder({ page }).analyze();
  const bad = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(
    bad.map((v) => `${v.id}: ${v.help} (${v.nodes.length} nodes)`),
    `serious axe violations on ${where}`,
  ).toEqual([]);
}

test('merchant journey from signup to refund, accessible throughout', async ({ page, context }) => {
  const email = `e2e-${Date.now()}@example.com`;

  await page.goto('/register');
  await expectAccessible(page, 'register');
  await page.getByLabel('Business name').fill('E2E Stores');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('correct-horse-1');
  await page.getByRole('button', { name: /create account|register|sign up/i }).click();
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible();
  await expectAccessible(page, 'payments (empty)');

  // A second tab watches the payments list: it must update by itself when the payment is captured (live stream, no reload).
  const watch = await context.newPage();
  await watch.goto('/payments');
  await expect(watch.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();

  // Create an order and a payment, then pay on the mock hosted checkout (opens in a new tab).
  await page.getByRole('link', { name: 'Test checkout', exact: true }).click();
  await expectAccessible(page, 'test checkout');
  await page.getByLabel(/Amount/).fill('499');
  const popupPromise = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Create order and open checkout' }).click();
  const checkout = await popupPromise;
  await checkout.waitForLoadState();
  await checkout.getByRole('button', { name: 'Pay', exact: true }).click();
  await expect(checkout.getByText('captured', { exact: true })).toBeVisible();
  await checkout.close();

  // The webhook captures the payment: the watching tab shows it without a reload, then the list shows it with the amount in en-IN format.
  await expect(
    watch
      .locator('span')
      .filter({ hasText: /^captured$/ })
      .first(),
  ).toBeVisible({ timeout: 60000 });
  await watch.close();
  await page.getByRole('link', { name: 'Payments', exact: true }).click();
  await expect(page.getByRole('link', { name: /^[0-9a-f]{8}$/ }).first()).toBeVisible();
  await expect(page.getByText('₹499.00').first()).toBeVisible();
  await expectAccessible(page, 'payments (with data)');

  // Payment detail, ledger entries, then a full refund.
  await page
    .getByRole('link', { name: /^[0-9a-f]{8}$/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Ledger entries' })).toBeVisible();
  await expectAccessible(page, 'payment detail');
  await page.getByRole('button', { name: 'Refund', exact: true }).click();
  await expect(page.getByText('Refund accepted')).toBeVisible();
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Refunds' })).toBeVisible({ timeout: 2000 });
    await expect(
      page
        .locator('span')
        .filter({ hasText: /^refunded$/ })
        .first(),
    ).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 120000 });

  // Ledger and reconciliation pages load and are accessible.
  await page.getByRole('link', { name: 'Ledger', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ledger' })).toBeVisible();
  await expectAccessible(page, 'ledger');
  await page.getByRole('link', { name: 'Reconciliation', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Reconciliation' })).toBeVisible();
  await expectAccessible(page, 'reconciliation');
});
