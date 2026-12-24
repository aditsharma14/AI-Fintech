// Public demo smoke test (F6): the static build runs on its own, serves seeded data from the in-browser API, and lets a visitor refund and investigate.
import { test, expect } from '@playwright/test';

test('demo build loads seeded data, refunds a payment and runs an investigation', async ({
  page,
}) => {
  const external = [];
  page.on('request', (r) => {
    const u = new URL(r.url());
    if (u.hostname !== 'localhost') external.push(r.url());
  });
  await page.goto('/AI-Fintech/');
  await expect(page.getByTestId('aegis-demo-build')).toContainText('Public demo');
  // The demo restores a signed-in session on load, so the app opens straight on Payments.
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible();
  // The heading shows before the seeded list has loaded, so the count is polled (it failed once on an immediate read: demo run 51604860464).
  const rows = page.getByRole('link', { name: /^[0-9a-f]{8}$/ });
  await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(5);

  await page.getByLabel('Status').selectOption('captured');
  await page
    .getByRole('link', { name: /^[0-9a-f]{8}$/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Ledger entries' })).toBeVisible();
  await page.getByRole('button', { name: 'Refund', exact: true }).click();
  await expect(page.getByText('Refund accepted')).toBeVisible();

  await page.getByRole('link', { name: 'Ledger', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Ledger' })).toBeVisible();

  await page.getByRole('link', { name: 'Ops Copilot', exact: true }).click();
  await page.getByLabel('Question').fill('why is my refund stuck?');
  await page.getByRole('button', { name: 'Ask' }).click();
  await expect(page.getByText('runbook#stuck-refunds')).toBeVisible();

  await page.reload(); // deep link keeps working under the Pages base path
  await expect(page.getByRole('heading', { name: 'Ops Copilot' })).toBeVisible();
  expect(external).toEqual([]);
});
