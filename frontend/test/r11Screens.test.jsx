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
  id: '0000000000000000000000e1',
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
  reports: [{ amount: 20000, currency: 'INR' }],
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

describe('several reports on one review (round 8, gap 4)', () => {
  it('shows every report, asks which figures to book, and says how many it saw', async () => {
    const two = {
      ...review,
      reports: [
        { amount: 20000, currency: 'INR' },
        { amount: 19000, currency: 'USD' },
      ],
    };
    fetchMock.mockImplementation(async (_url, init) =>
      init?.method === 'POST' ? reply({ ...two, status: 'resolved' }) : reply([two]),
    );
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
      await screen.findByText(/Report 1 of 2: the gateway reported .*200\.00 INR/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Report 2 of 2: the gateway reported .*190\.00 USD/),
    ).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText('Outcome'), 'book_external_refund');
    await userEvent.type(screen.getByLabelText('Note'), 'book the rupee one');
    const submit = screen.getByRole('button', { name: 'Resolve with note' });
    expect(/** @type {HTMLButtonElement} */ (submit).disabled).toBe(true);
    await userEvent.selectOptions(screen.getByLabelText('Figures to book'), '0');
    await userEvent.click(submit);
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST');
      expect(JSON.parse(call?.[1]?.body)).toEqual({
        note: 'book the rupee one',
        outcome: 'book_external_refund',
        seen: 2,
        figures: { amount: 20000, currency: 'INR' },
      });
    });
  });
});
