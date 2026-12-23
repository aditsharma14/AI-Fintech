// The refund confirmation must survive the payment flipping to "refunded" (live updates make that happen within a second).
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PaymentDetailPage } from '../src/pages/PaymentDetailPage.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { email: 'o@x.co', role: 'owner' }, canWrite: true, logout: vi.fn() }),
}));

const base = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  gateway: 'swiftpay',
  amount: 49900,
  refunds: [],
  ledgerEntries: [],
  timeline: [],
  riskScore: null,
  riskDecision: null,
  riskReasons: [],
};
const reply = (data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});

describe('payment detail refund', () => {
  it('keeps "Refund accepted" visible after the payment becomes refunded', async () => {
    let refunded = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        if (init?.method === 'POST') {
          refunded = true; // the gateway confirms at once; the next fetch of the payment says so
          return reply({ id: 'r1', status: 'pending', amount: 49900 });
        }
        return reply(
          refunded
            ? { ...base, status: 'refunded', refundedAmount: 49900, refundableAmount: 0 }
            : { ...base, status: 'captured', refundedAmount: 0, refundableAmount: 49900 },
        );
      }),
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/payments/aaaaaaaaaaaaaaaaaaaaaaaa']}>
          <Routes>
            <Route path="/payments/:id" element={<PaymentDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Refund' }));
    expect(await screen.findByText(/Refund accepted/)).toBeInTheDocument();
    expect(await screen.findByText('Nothing left to refund.')).toBeInTheDocument();
    expect(screen.getByText(/Refund accepted/)).toBeInTheDocument();
  });

  it('does not mount the evidence panel until the operator asks for it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({ ...base, status: 'captured', refundedAmount: 0, refundableAmount: 49900 }),
      ),
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={['/payments/aaaaaaaaaaaaaaaaaaaaaaaa']}>
          <Routes>
            <Route path="/payments/:id" element={<PaymentDetailPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const open = await screen.findByRole('button', { name: 'Prepare chargeback evidence' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByLabelText('Dispute reason')).toBeNull();
    await userEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText('Dispute reason')).toBeInTheDocument();
  });
});
