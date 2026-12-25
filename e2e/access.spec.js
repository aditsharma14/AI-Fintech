// Real-stack browser journeys for team, password, disputes, orders, audit log, key scopes and rotation, and the required reconciliation note.
// Every step the test is about goes through the UI; fixtures are only used for what the product has no screen for (a dispute, a reconciliation exception) and to read console mail.
import { test, expect } from '@playwright/test';
import { expectAccessible } from './support/axe.js';
import { mailedLink, seedCapturedPayment, seedDispute, seedException } from './support/fixtures.js';

const PASSWORD = 'correct-horse-1';
let counter = 0;
/** @param {import('@playwright/test').TestInfo} info @param {string} tag */
const emailFor = (info, tag) =>
  `e2e-${tag}-${info.project.name}-${Date.now()}-${counter++}@example.com`;

/** @param {import('@playwright/test').Page} page @param {string} email @param {string} business */
async function register(page, email, business) {
  await page.goto('/register');
  await page.getByLabel('Business name').fill(business);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible();
}

/** @param {import('@playwright/test').Page} page @param {string} email @param {string} password */
async function login(page, email, password = PASSWORD) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

test('team: invite a developer, they join from the link, the owner changes the role, then removes them', async ({
  page,
  browser,
}, info) => {
  const owner = emailFor(info, 'owner');
  const invitee = emailFor(info, 'dev');
  await register(page, owner, 'Team Stores');
  await page.getByRole('link', { name: 'Team', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Team' })).toBeVisible();
  await expectAccessible(page, 'team');

  await page.getByLabel('Invite by email').fill(invitee);
  await page.getByLabel('Role', { exact: true }).selectOption('developer');
  await page.getByRole('button', { name: 'Send invitation' }).click();
  const link = (await page.getByRole('dialog').locator('code').innerText()).trim();
  expect(link).toContain('/accept-invite?token=');
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await expect(page.getByText(invitee)).toBeVisible();

  // The invitee, in a fresh browser context, opens the link and chooses a password.
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL });
  const guest = await ctx.newPage();
  await guest.goto(link);
  await expect(guest.getByText(invitee)).toBeVisible();
  await guest.getByLabel('Choose a password').fill('another-horse-2');
  await guest.getByRole('button', { name: 'Accept invitation' }).click();
  await expect(guest.getByRole('heading', { name: 'Payments' })).toBeVisible();
  await expect(guest.getByText(/\(developer\)/)).toBeVisible();
  await expect(guest.getByRole('link', { name: 'Team', exact: true })).toHaveCount(0);

  // The link works once.
  const again = await ctx.newPage();
  await again.goto(link);
  await expect(again.getByRole('alert')).toContainText('not valid or has expired');

  // The owner demotes them; their session ends and they must sign in again as a viewer.
  await page.reload();
  await page.getByLabel(`Role for ${invitee}`).selectOption('viewer');
  await expect(page.getByLabel(`Role for ${invitee}`)).toHaveValue('viewer');
  await guest.goto('/payments');
  await expect(guest.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await login(guest, invitee, 'another-horse-2');
  await expect(guest.getByText(/\(viewer\)/)).toBeVisible();

  // The only owner cannot be demoted.
  await page.getByLabel(`Role for ${owner}`).selectOption('viewer');
  await expect(page.getByText(/at least one owner/i)).toBeVisible();

  // Removing the member ends their access at once.
  await page.getByRole('button', { name: `Remove ${invitee}` }).click();
  await page.getByRole('button', { name: 'Remove member' }).click();
  await expect(page.getByText(invitee)).toHaveCount(0);
  await guest.reload();
  await expect(guest.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await ctx.close();
});

test('team: a pending invitation can be revoked and then no longer works', async ({
  page,
  browser,
}, info) => {
  const invitee = emailFor(info, 'revoked');
  await register(page, emailFor(info, 'owner2'), 'Revoke Stores');
  await page.getByRole('link', { name: 'Team', exact: true }).click();
  await page.getByLabel('Invite by email').fill(invitee);
  await page.getByRole('button', { name: 'Send invitation' }).click();
  const link = (await page.getByRole('dialog').locator('code').innerText()).trim();
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await page.getByRole('button', { name: `Revoke invitation for ${invitee}` }).click();
  await expect(page.getByText(invitee)).toHaveCount(0);
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL });
  const guest = await ctx.newPage();
  await guest.goto(link);
  await expect(guest.getByRole('alert')).toContainText('not valid or has expired');
  await ctx.close();
});

test('password: change it while signed in, then forget it and reset from the mailed link', async ({
  page,
  browser,
}, info) => {
  const email = emailFor(info, 'pw');
  await register(page, email, 'Password Stores');
  await page.getByRole('link', { name: email }).click();
  await expect(page.getByRole('heading', { name: 'Account' })).toBeVisible();
  await page.getByLabel('Current password').fill('wrong-password-1');
  await page.getByLabel('New password').fill('second-horse-2');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText(/current password is not right/i)).toBeVisible();
  await page.getByLabel('Current password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText(/Password changed/)).toBeVisible();
  await expectAccessible(page, 'account');

  // Forgot it: the same answer for this address and for one that has no account.
  const ctx = await browser.newContext({ baseURL: info.project.use.baseURL });
  const guest = await ctx.newPage();
  await guest.goto('/login');
  await guest.getByRole('link', { name: 'Forgot password?' }).click();
  // The address bar changes before the page does: wait for the new page, as a person would, or the Email field typed into is the old page's.
  await expect(guest.getByRole('heading', { name: 'Forgot password' })).toBeVisible();
  const answers = [];
  /** @type {string[]} */
  const seen = [];
  guest.on('request', (r) => seen.push(`> ${r.method()} ${r.url()}`));
  guest.on('response', (r) => seen.push(`${r.status()} ${r.request().method()} ${r.url()}`));
  guest.on('requestfailed', (r) => seen.push(`FAILED ${r.url()} ${r.failure()?.errorText}`));
  guest.on('console', (m) => seen.push(`console.${m.type()} ${m.text()}`));
  for (const who of ['nobody-here@example.com', email]) {
    await guest.getByLabel('Email').fill(who);
    seen.push(
      `email field holds "${await guest.getByLabel('Email').inputValue()}" at ${guest.url()}`,
    );
    await guest.getByRole('button', { name: 'Send reset link' }).click();
    seen.push(
      `clicked; button disabled: ${await guest
        .getByRole('button', { name: 'Send reset link' })
        .isDisabled()
        .catch(() => 'gone')}`,
    );
    // Either the confirmation or an error shows; say which, with its text, instead of timing out blind.
    await expect(
      guest.getByRole('status').or(guest.getByRole('alert')).first(),
      `no answer for ${who}; the page saw:\n${seen.join('\n')}`,
    ).toBeVisible();
    const shown = await guest.getByRole('alert').allInnerTexts();
    expect(shown, `forgot-password for ${who} showed an error`).toEqual([]);
    answers.push(await guest.getByRole('status').innerText());
    await guest.goto('/forgot-password');
  }
  expect(answers[0]).toBe(answers[1]);

  const link = mailedLink(email, 'reset-password');
  await guest.goto(link);
  await guest.getByLabel('New password').fill('third-horse-3');
  await guest.getByRole('button', { name: 'Set new password' }).click();
  await login(guest, email, 'third-horse-3');
  await expect(guest.getByRole('heading', { name: 'Payments' })).toBeVisible();

  // The link is single use, and the old password no longer works.
  await guest.goto(link);
  await guest.getByLabel('New password').fill('fourth-horse-4');
  await guest.getByRole('button', { name: 'Set new password' }).click();
  await expect(guest.getByRole('alert')).toBeVisible();
  await ctx.close();
});

test('disputes: the list shows what is held, the detail shows what is still refundable, and offers no edit', async ({
  page,
}, info) => {
  const email = emailFor(info, 'disp');
  await register(page, email, 'Dispute Stores');
  const paymentId = seedCapturedPayment(email);
  seedDispute(email, paymentId, 20000);
  await page.getByRole('link', { name: 'Disputes', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Disputes' })).toBeVisible();
  await expect(page.getByText(/Held by open disputes/)).toContainText('₹200.00');
  await expectAccessible(page, 'disputes');
  await page.getByRole('link', { name: /^dp_e2e_/ }).click();
  await expect(page.getByText(/refundable/i).first()).toBeVisible();
  await expect(page.getByText('₹299.00').first()).toBeVisible(); // 499.00 - 200.00 held
  await expect(page.getByRole('button', { name: /resolve|accept|contest|refund/i })).toHaveCount(0);
  await expectAccessible(page, 'dispute detail');
});

test('orders, audit log, key scopes and rotation, and the required note on an exception', async ({
  page,
}, info) => {
  const email = emailFor(info, 'screens');
  await register(page, email, 'Screens Stores');

  await page.getByRole('link', { name: 'Orders', exact: true }).click();
  await page.getByLabel('Order amount (₹)').fill('123.45');
  await page.getByRole('button', { name: /create order/i }).click();
  await expect(page.getByText('₹123.45').first()).toBeVisible();
  await expectAccessible(page, 'orders');
  await page
    .getByRole('link', { name: /^[0-9a-f]{8}$/ })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: 'Payments for this order' })).toBeVisible();

  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'API keys', exact: true })
    .click();
  await page.getByLabel('Key name').fill('scoped key');
  await page.getByLabel('refunds:create').check();
  await page.getByRole('button', { name: 'Create key' }).click();
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await expect(page.getByText('payments:read, refunds:create')).toBeVisible();
  await page.getByRole('button', { name: 'Rotate key scoped key' }).click();
  await page.getByLabel('Old key').selectOption('3600');
  await page.getByRole('dialog').getByRole('button', { name: 'Rotate key' }).click();
  await expect(page.getByRole('dialog').locator('code')).toBeVisible();
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await expect(page.getByText(/retires/)).toBeVisible();
  await expectAccessible(page, 'api keys (rotated)');

  await page.getByRole('link', { name: 'Audit log', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Audit log' })).toBeVisible();
  await expect(page.getByText('api_key.rotate')).toBeVisible();
  await expect(page.getByText('api_key.create')).toBeVisible();
  await expectAccessible(page, 'audit log');

  const reference = `E2E-NOTE-${Date.now()}`;
  seedException(email, reference);
  await page.getByRole('link', { name: 'Reconciliation', exact: true }).click();
  await page.getByRole('button', { name: 'Resolve' }).click();
  const submit = page.getByRole('button', { name: 'Resolve with note' });
  await expect(submit).toBeDisabled();
  await page.getByRole('textbox', { name: 'Note', exact: true }).fill('   ');
  await expect(submit).toBeDisabled();
  await page
    .getByRole('textbox', { name: 'Note', exact: true })
    .fill('checked against the bank file');
  await submit.click();
  await expect(page.getByText(reference)).toHaveCount(0);
});
