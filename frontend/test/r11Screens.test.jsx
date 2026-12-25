// A refund review says what stays refundable before the person chooses "recorded elsewhere".
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', email: 'o@x.co', role: 'owner' }, canWrite: true }),
}));

const reply = (data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});
const review = {
  id: 'e1',
  gateway: 'swiftpay',
  date: '2026-12-25',
  reason: 'refund_unknown',
  reference: 'rf:gwr_1:' + 'a'.repeat(24),
  paymentId: 'a'.repeat(24),
  gatewayRef: 'gwr_1',
  expected: null,
  actual: 20000,
  expectedCurrency: null,
  actualCurrency: 'INR',
  refundable: 50000,
  refundableCurrency: 'INR',
  note: 'the gateway reports a refund that none of our refunds match',
  status: 'open',
};

/** @type {import('vitest').Mock} */
let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(reply([review]));
  vi.stubGlobal('fetch', fetchMock);
});

describe('what stays refundable is shown in the dialog (item 2)', () => {
  it('names the amount still refundable on the payment', async () => {
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter>
          <ReconciliationPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: /^Resolve/ }));
    expect(
      await screen.findByText(/Still refundable on this payment: ₹500\.00/),
    ).toBeInTheDocument();
  });
});
