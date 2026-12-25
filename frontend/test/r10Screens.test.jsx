// What the screens say while a payment waits for a person, and what they do when a page cannot load.
import { lazy, Suspense } from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';
import { PaymentDetailPage } from '../src/pages/PaymentDetailPage.jsx';
import { RouteBoundary } from '../src/components/RouteBoundary.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', email: 'o@x.co', role: 'owner' }, canWrite: true }),
}));

const PAY = 'a'.repeat(24);
const reply = (data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});
const review = (over = {}) => ({
  id: 'e1',
  gateway: 'swiftpay',
  date: '2026-12-25',
  reason: 'refund_after_release',
  reference: `${'b'.repeat(24)}:gwr_walk_two`,
  paymentId: PAY,
  gatewayRef: 'gwr_walk_two',
  expected: 20000,
  actual: 500,
  expectedCurrency: 'INR',
  actualCurrency: 'INR',
  reports: [{ amount: 500, currency: 'INR' }],
  note: 'the gateway confirmed a refund we had released or seen rejected: we asked for ₹200.00, the gateway made ₹5.00; it can be booked',
  status: 'open',
  ...over,
});
const show = (el, path = '/') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={el} />
          <Route path="/payments/:id" element={el} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

/** @type {import('vitest').Mock} */
let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

describe('each review says which payment and refund it is about (R5)', () => {
  it('the row has a readable label and a link to the payment, and each Resolve button names its row', async () => {
    fetchMock.mockResolvedValue(
      reply([review(), review({ id: 'e2', gatewayRef: 'gwr_other', paymentId: 'c'.repeat(24) })]),
    );
    show(<ReconciliationPage />);
    const buttons = await screen.findAllByRole('button', { name: /^Resolve/ });
    expect(buttons).toHaveLength(2);
    expect(buttons[0].getAttribute('aria-label')).not.toBe(buttons[1].getAttribute('aria-label'));
    expect(buttons[0].getAttribute('aria-label')).toContain('gwr_walk_two');
    const links = screen.getAllByRole('link', { name: /Payment aaaaaaaa/ });
    expect(links[0].getAttribute('href')).toBe(`/payments/${PAY}`);
    expect(screen.queryByText(/b{24}:gwr_walk_two/)).toBeNull(); // the raw key is not the label
  });

  it('the dialog names the item and puts both figures beside the options (S1)', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(reply([review({ reason: 'refund_mismatch' })]));
    show(<ReconciliationPage />);
    await user.click(await screen.findByRole('button', { name: /^Resolve/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('heading').textContent).toContain('gwr_walk_two');
    expect(within(dialog).getByText('We asked for ₹200.00 INR')).toBeTruthy();
    expect(within(dialog).getByText('The gateway reported ₹5.00 INR')).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: /Payment aaaaaaaa/ })).toBeTruthy();
  });
});

describe('the payment says why refunds are stopped (R1)', () => {
  const payment = (over) => ({
    id: PAY,
    status: 'captured',
    amount: 50000,
    refundedAmount: 0,
    refundableAmount: 50000,
    currency: 'INR',
    gateway: 'swiftpay',
    captureHold: null,
    underReview: true,
    refunds: [],
    ledgerEntries: [],
    timeline: [],
    riskReasons: [],
    ...over,
  });

  it.each([
    ['refund_unknown', /a refund the gateway made that none of ours match/],
    ['refund_after_release', /a refund we had released that the gateway confirmed/],
    ['refund_repeated', /a second refund the gateway reported/],
    ['dispute_anomaly', /a dispute event on this payment could not be booked/],
  ])('%s', async (reviewReason, words) => {
    fetchMock.mockResolvedValue(reply(payment({ reviewReason })));
    show(<PaymentDetailPage />, `/payments/${PAY}`);
    const banner = await screen.findByText(/Refunds are stopped/);
    expect(banner.textContent).toMatch(words);
    if (reviewReason !== 'dispute_anomaly') expect(banner.textContent).not.toMatch(/dispute/i);
  });
});

describe('a page that cannot load does not blank the screen (R3)', () => {
  it('shows what happened and a Reload button that reloads', async () => {
    const reload = vi.fn();
    const Broken = lazy(() =>
      Promise.reject(new Error('Failed to fetch dynamically imported module')),
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(
      <RouteBoundary reload={reload}>
        <Suspense fallback={<p>Loading…</p>}>
          <Broken />
        </Suspense>
      </RouteBoundary>,
    );
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/could not load/i);
    await userEvent.setup().click(within(alert).getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('shows its children when nothing goes wrong', () => {
    render(
      <RouteBoundary>
        <p>fine</p>
      </RouteBoundary>,
    );
    expect(screen.getByText('fine')).toBeTruthy();
  });
});

describe('the payment link in a review is big enough to tap (R12, found in the re-walk)', () => {
  it('has a target of at least 24 px', async () => {
    fetchMock.mockResolvedValue(reply([review()]));
    show(<ReconciliationPage />);
    const link = await screen.findByRole('link', { name: /Payment aaaaaaaa/ });
    expect(link.className).toContain('min-h-6');
  });
});
