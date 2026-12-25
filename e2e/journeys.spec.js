// Cross-browser journeys (chromium, firefox, webkit): onboarding + API key, reconciliation exception, webhook endpoint
// + delivery retry, role restrictions, and an axe pass over every page. Payment + refund is journey.spec.js.
import { test, expect } from '@playwright/test';
import { expectAccessible } from './support/axe.js';
import {
  makeViewer,
  seedCapturedPayment,
  seedDeadDelivery,
  seedException,
  seedHeldCapture,
} from './support/fixtures.js';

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

/** @param {import('@playwright/test').Page} page @param {string} email */
async function login(page, email) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Payments' })).toBeVisible();
}

test('onboarding: sign up, create an API key, call the API with it, revoke it', async ({
  page,
  request,
}, info) => {
  await register(page, emailFor(info, 'key'), 'Key Stores');
  await page
    .getByRole('navigation', { name: 'Main' })
    .getByRole('link', { name: 'API keys', exact: true })
    .click();
  await expect(page.getByRole('heading', { name: 'API keys' })).toBeVisible();
  await expectAccessible(page, 'api keys (empty)');

  await page.getByLabel('Key name').fill('e2e server');
  await page.getByRole('button', { name: 'Create key' }).click();
  const secret = (await page.getByRole('dialog').locator('code').innerText()).trim();
  expect(secret.length).toBeGreaterThan(20);
  await page.getByRole('button', { name: 'I have copied it' }).click();
  await expect(page.getByText('e2e server')).toBeVisible();

  const asKey = () => request.get('/api/v1/payments', { headers: { 'x-api-key': secret } });
  expect((await asKey()).status()).toBe(200);

  await page.getByRole('button', { name: 'Revoke key e2e server' }).click();
  await expect(async () => expect((await asKey()).status()).toBe(401)).toPass({ timeout: 15000 });
  await expectAccessible(page, 'api keys (revoked)');
});

test('reconciliation: an open exception is resolved from the dashboard', async ({ page }, info) => {
  const email = emailFor(info, 'recon');
  await register(page, email, 'Recon Stores');
  const reference = `E2E-REF-${Date.now()}`;
  seedException(email, reference);
  await page.getByRole('link', { name: 'Reconciliation', exact: true }).click();
  await expect(page.getByText(reference)).toBeVisible();
  await expectAccessible(page, 'reconciliation (open exception)');
  await page.getByRole('button', { name: 'Resolve' }).click();
  await page
    .getByRole('textbox', { name: 'Note', exact: true })
    .fill('checked against the bank file');
  await page.getByRole('button', { name: 'Resolve with note' }).click();
  await expect(page.getByText(reference)).toHaveCount(0);
  await expect(page.getByText('No open exceptions.')).toBeVisible();
});

test('reconciliation: a held capture needs an outcome, and resolving it ends the hold on the payment', async ({
  page,
}, info) => {
  const email = emailFor(info, 'held');
  await register(page, email, 'Held Stores');
  const paymentId = seedHeldCapture(email);
  await page.goto(`/payments/${paymentId}`);
  await expect(page.getByText(/Held: the gateway reported a capture/)).toBeVisible();

  await page.getByRole('link', { name: 'Reconciliation', exact: true }).first().click();
  await page.getByRole('button', { name: 'Resolve' }).click();
  await page.getByRole('textbox', { name: 'Note', exact: true }).fill('confirmed with the gateway');
  // Without an outcome the action cannot be sent: the exception stays open.
  await expect(page.getByRole('button', { name: 'Resolve with note' })).toBeDisabled();
  await page.getByLabel('Outcome').selectOption('not_charged');
  await page.getByRole('button', { name: 'Resolve with note' }).click();
  await expect(page.getByText('No open exceptions.')).toBeVisible();

  await page.goto(`/payments/${paymentId}`);
  await expect(page.getByText(/Held: the gateway reported a capture/)).toHaveCount(0);
  await expect(page.getByText('expired').first()).toBeVisible();
});

test('webhooks: configure the endpoint, then redeliver a dead-lettered event until it is delivered', async ({
  page,
  request,
}, info) => {
  const email = emailFor(info, 'hook');
  await register(page, email, 'Hook Stores');
  seedDeadDelivery(email);
  await page.getByRole('link', { name: 'Webhooks', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Webhook deliveries' })).toBeVisible();
  await expect(page.getByText('not configured')).toBeVisible();

  const sink = `e2e-${info.project.name}-${Date.now()}`;
  await page.getByLabel('Endpoint URL').fill(`http://mockgw:4000/sink/${sink}`);
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText(/Signing secret \(shown once\)/)).toBeVisible();
  await expect(page.getByText(`http://mockgw:4000/sink/${sink}`)).toBeVisible();
  await expectAccessible(page, 'deliveries (dead event)');

  await expect(page.getByText('HTTP 500')).toBeVisible();
  await page.getByRole('button', { name: 'Redeliver' }).click();
  // The worker picks the event up and delivers it to the sink; the list shows it delivered and the sink saw one POST.
  await expect(async () => {
    await page.reload();
    await expect(page.locator('li').getByText('delivered', { exact: true }).first()).toBeVisible({
      timeout: 2000,
    });
  }).toPass({ timeout: 90000 });
  const mock = process.env.E2E_MOCKGW_URL ?? 'http://localhost:4000';
  const seen = await (await request.get(`${mock}/sink/${sink}`)).json();
  expect(seen.received).toBeGreaterThanOrEqual(1);
});

test('roles: a viewer can read but cannot create keys, payments, refunds or endpoints', async ({
  page,
  request,
  browser,
}, info) => {
  const ownerEmail = emailFor(info, 'owner');
  await register(page, ownerEmail, 'Role Stores');
  const viewerEmail = emailFor(info, 'viewer');
  const signup = await request.post('/api/v1/auth/register', {
    data: { merchantName: 'Placeholder', email: viewerEmail, password: PASSWORD },
  });
  expect(signup.status()).toBe(201);
  makeViewer(ownerEmail, viewerEmail);
  const paymentId = seedCapturedPayment(ownerEmail);

  // The owner can refund the payment (the button is there)...
  await page.goto(`/payments/${paymentId}`);
  await expect(page.getByRole('button', { name: 'Refund', exact: true })).toBeVisible();

  // ...the viewer sees the same payment, with no way to refund it.
  const v = await (await browser.newContext({ baseURL: new URL(page.url()).origin })).newPage();
  await login(v, viewerEmail);
  await expect(v.getByText(/\(viewer\)/)).toBeVisible();
  await v.goto(`/payments/${paymentId}`);
  await expect(v.getByRole('heading', { name: 'Ledger entries' })).toBeVisible();
  await expect(v.getByRole('button', { name: 'Refund', exact: true })).toHaveCount(0);
  await expectAccessible(v, 'payment detail (viewer)');
  await v.goto('/api-keys');
  await expect(v.getByLabel('Key name')).toHaveCount(0);
  await v.goto('/checkout');
  await expect(v.getByText('Your role cannot create payments.')).toBeVisible();
  await v.goto('/deliveries');
  await expect(v.getByLabel('Endpoint URL')).toHaveCount(0);

  // The API refuses too, whatever the UI shows.
  const loggedIn = await request.post('/api/v1/auth/login', {
    data: { email: viewerEmail, password: PASSWORD },
  });
  const token = (await loggedIn.json()).data.accessToken;
  const res = await request.post(`/api/v1/payments/${paymentId}/refunds`, {
    headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': `viewer-${Date.now()}` },
    data: { amount: 1000 },
  });
  expect(res.status()).toBe(403);
  await v.close();
});

test('every page is free of serious axe violations', async ({ page }, info) => {
  const email = emailFor(info, 'axe');
  await register(page, email, 'Axe Stores');
  const paymentId = seedCapturedPayment(email);
  seedDeadDelivery(email);
  seedException(email, `AXE-${Date.now()}`);
  for (const path of [
    '/payments',
    `/payments/${paymentId}`,
    '/ledger',
    '/reconciliation',
    '/deliveries',
    '/api-keys',
    '/investigations',
    '/copilot',
    '/checkout',
  ]) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText(/^Loading/)).toHaveCount(0); // the live stream never idles the network
    await expectAccessible(page, path);
  }
  // The chargeback evidence panel is opened on demand; it must be accessible once open too.
  await page.goto(`/payments/${paymentId}`);
  await page.getByRole('button', { name: 'Prepare chargeback evidence' }).click();
  await expect(page.getByLabel('Dispute reason')).toBeVisible();
  await expectAccessible(page, 'payment detail with the evidence panel open');
});
