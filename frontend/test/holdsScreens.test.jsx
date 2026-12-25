// Holds can be ended from the screens: an outcome is required for a held capture or refund, and a held payment says so and where to go.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';
import { PaymentDetailPage } from '../src/pages/PaymentDetailPage.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', email: 'o@x.co', role: 'owner' }, canWrite: true }),
}));

const reply = (data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});
const exception = (reason) => ({
  id: '0000000000000000000000e1',
  gateway: 'swiftpay',
  date: '2026-12-02',
  reason,
  reference: 'a'.repeat(24),
  expected: 50000,
  actual: 100,
  reports: [{ amount: 100, currency: null }],
  status: 'open',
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

describe('resolving a hold', () => {
  for (const [reason, choice, value] of [
    ['capture_mismatch', 'The customer was not charged', 'not_charged'],
    ['refund_mismatch', 'The gateway did not refund: release the reservation', 'release'],
    ['refund_unknown', 'The gateway really made this refund: record it', 'book_external_refund'],
    ['refund_repeated', 'The gateway did not refund again: nothing to book', 'not_refunded'],
    [
      'refund_after_release',
      'The gateway really refunded it: book the amount it refunded',
      'book_refund',
    ],
  ]) {
    it(`${reason}: the outcome is required and is sent with the note`, async () => {
      const user = userEvent.setup();
      fetchMock.mockImplementation(async (url, init) =>
        init?.method === 'POST'
          ? reply({ ...exception(reason), status: 'resolved' })
          : reply([exception(reason)]),
      );
      show(<ReconciliationPage />);
      await user.click(await screen.findByRole('button', { name: /^Resolve/ }));
      const dialog = screen.getByRole('dialog');
      await user.type(within(dialog).getByLabelText('Note'), 'checked at the gateway');
      const submit = within(dialog).getByRole('button', { name: 'Resolve with note' });
      expect(submit).toBeDisabled(); // a note alone is not enough
      await user.selectOptions(within(dialog).getByLabelText('Outcome'), choice);
      expect(submit).toBeEnabled();
      await user.click(submit);
      await waitFor(() => {
        const call = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST');
        expect(JSON.parse(call[1].body)).toEqual({
          note: 'checked at the gateway',
          outcome: value,
          seen: 1,
        });
      });
    });
  }

  it('shows both amounts with both currencies, and the exception own words, before anyone books it', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(
      reply([
        {
          ...exception('refund_after_release'),
          expected: 20000,
          actual: 500,
          expectedCurrency: 'INR',
          actualCurrency: 'USD',
          reports: [{ amount: 500, currency: 'USD' }],
          note: 'we asked for 20000 INR, the gateway made 500 USD; the figures differ',
        },
      ]),
    );
    show(<ReconciliationPage />);
    expect(await screen.findByText('₹200.00 INR')).toBeTruthy();
    expect(screen.getByText('₹5.00 USD')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /^Resolve/ }));
    expect(within(screen.getByRole('dialog')).getByText(/the gateway made 500 USD/)).toBeTruthy();
  });

  it('other reasons take a note only', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(reply([exception('amount_mismatch')]));
    show(<ReconciliationPage />);
    await user.click(await screen.findByRole('button', { name: /^Resolve/ }));
    expect(screen.queryByLabelText('Outcome')).toBeNull();
  });
});

describe('a held payment', () => {
  it('says it is held, that refunds may be stopped, and where to resolve it', async () => {
    fetchMock.mockResolvedValue(
      reply({
        id: 'a'.repeat(24),
        status: 'pending',
        amount: 50000,
        refundedAmount: 0,
        refundableAmount: 0,
        currency: 'INR',
        gateway: 'swiftpay',
        captureHold: { reason: 'capture_mismatch', at: '2026-12-02T00:00:00Z' },
        underReview: true,
        refunds: [{ id: 'r1', amount: 100, status: 'unknown', held: true }],
        ledgerEntries: [],
        timeline: [],
        riskReasons: [],
      }),
    );
    show(<PaymentDetailPage />, `/payments/${'a'.repeat(24)}`);
    expect(await screen.findByText(/does not match this payment/)).toBeTruthy();
    expect(screen.getByText(/Refunds are stopped/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: 'Reconciliation' }).length).toBeGreaterThan(0);
    expect(screen.getByText(/held: the gateway reported it differently/)).toBeTruthy();
  });
});
