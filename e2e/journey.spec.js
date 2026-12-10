// Browser e2e: register, create an order, pay through the mock checkout, see it captured, refund, see ledger and reconciliation; axe finds no serious violations.
import { test, expect } from '@playwright/test';
import { expectAccessible } from './support/axe.js';

test('merchant journey from signup to refund, accessible throughout', async ({ page, context }) => {
  const email = `e2e-${test.info().project.name}-${Date.now()}@example.com`;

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
  const diag = /** @type {string[]} */ ([]);
  watch.on('console', (m) => diag.push(`console ${m.type()}: ${m.text()}`));
  watch.on('pageerror', (e) => diag.push(`pageerror: ${e.message}`));
  watch.on('requestfailed', (r) => diag.push(`failed ${r.url()} ${r.failure()?.errorText}`));
  watch.on('response', (r) => {
    if (r.url().includes('/api/')) diag.push(`${r.status()} ${r.url()}`);
  });
  await watch.goto('/payments');
  try {
    await expect(watch.getByRole('status').filter({ hasText: 'Live' })).toBeVisible();
  } catch (e) {
    const body = await watch
      .locator('body')
      .innerText()
      .catch(() => '?');
    throw new Error(
      `live indicator never showed. url=${watch.url()} body=${JSON.stringify(body.slice(0, 300))} seen=${diag.join(' | ')}
${e}`,
    );
  }

  // Create an order and a payment, then pay on the mock hosted checkout (opens in a new tab).
  await page.getByRole('link', { name: 'Test checkout', exact: true }).click();
  await expectAccessible(page, 'test checkout');
  await page.getByLabel(/Amount/).fill('499');
  const popupPromise = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Create order and open checkout' }).click();
  const checkout = await popupPromise;
  await checkout.waitForLoadState();
  await checkout.getByRole('button', { name: 'Pay', exact: true }).click();
  // The gateway captures asynchronously after the redirect, so reload the hosted page until it says so.
  await expect(async () => {
    await checkout.reload();
    await expect(checkout.getByText('captured', { exact: true })).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30000 });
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
  const refundDiag = /** @type {string[]} */ ([]);
  page.on('console', (m) => refundDiag.push(`console ${m.type()}: ${m.text().slice(0, 200)}`));
  page.on('pageerror', (e) => refundDiag.push(`pageerror: ${e.message.slice(0, 200)}`));
  page.on('crash', () => refundDiag.push('CRASH'));
  page.on('response', (r) => {
    if (r.url().includes('/api/'))
      refundDiag.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
  await page.getByRole('button', { name: 'Refund', exact: true }).click();
  try {
    await expect(page.getByText('Refund accepted')).toBeVisible();
  } catch (e) {
    throw new Error(`refund confirmation missing; page saw: ${refundDiag.join(' | ')}
${e}`);
  }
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
