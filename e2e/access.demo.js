// Demo build: the team, password and dispute screens work in a real browser against the in-browser API (no server, no mail).
/* global window, PopStateEvent */
import { test, expect } from '@playwright/test';

test('team: invite, then the invitee accepts from the link and lands signed in', async ({
  page,
}) => {
  await page.goto('/AI-Fintech/team');
  await expect(page.getByRole('heading', { name: 'Team' })).toBeVisible();
  await page.getByLabel('Invite by email').fill('dev@example.com');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  const link = (await page.getByRole('dialog').locator('code').innerText()).trim();
  expect(link).toContain('/accept-invite?token=');
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await expect(page.getByText('dev@example.com')).toBeVisible();

  // The demo API lives in this page's memory, so the invitee's page is opened from the same page by navigation.
  await page.evaluate((url) => {
    // Opens the link inside the running app: a reload would wipe the in-memory demo API.
    const u = new URL(url);
    window.history.pushState({}, '', u.pathname + u.search);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, link);
  await expect(page.getByText('dev@example.com')).toBeVisible();
  await page.getByLabel('Choose a password').fill('password-2');
  await page.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible();
});

test('password: forgot shows the same answer, the demo link opens the reset page and sets a new password', async ({
  page,
}) => {
  await page.goto('/AI-Fintech/forgot-password');
  await page.getByLabel('Email').fill('demo@aegis.example');
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByText(/If that address has an account/)).toBeVisible();
  const demoLink = page.getByRole('link', { name: /reset-password\?token=/ });
  await expect(demoLink).toBeVisible();
  await demoLink.click();
  await page.getByLabel('New password').fill('password-9');
  await page.getByRole('button', { name: 'Set new password' }).click();
  await expect(page.getByRole('status')).toBeVisible();
});

test('disputes: the demo list shows what is held and the detail has no controls', async ({
  page,
}) => {
  await page.goto('/AI-Fintech/disputes');
  await expect(page.getByText(/Held by open disputes/)).toContainText('₹200.00');
  await page.getByRole('link', { name: /^dp_/ }).first().click();
  await expect(page.getByText(/refundable/i).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /resolve|accept|contest/i })).toHaveCount(0);
});
