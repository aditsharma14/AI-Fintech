// The read-only (viewer) role sees the data but none of the controls that change anything.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { PaymentDetailPage } from '../src/pages/PaymentDetailPage.jsx';
import { DeliveriesPage } from '../src/pages/DeliveriesPage.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { email: 'v@x.co', role: 'viewer' }, canWrite: false, logout: vi.fn() }),
}));

const payment = {
  id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
  gateway: 'swiftpay',
  amount: 49900,
  refundedAmount: 0,
  refundableAmount: 49900,
  status: 'captured',
  refunds: [],
  ledgerEntries: [],
  timeline: [],
  riskScore: null,
  riskDecision: null,
  riskReasons: [],
};
const reply = (/** @type {unknown} */ data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: { nextCursor: null } }),
});
const mount = (/** @type {import('react').ReactElement} */ element, path = '/') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={element} />
          <Route path="/payments/:id" element={element} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('viewer role', () => {
  it('sees a captured payment but no refund form and no evidence button', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply(payment)),
    );
    mount(<PaymentDetailPage />, '/payments/aaaaaaaaaaaaaaaaaaaaaaaa');
    expect(await screen.findByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refund' })).toBeNull();
    expect(screen.queryByRole('form', { name: 'Refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: /chargeback evidence/i })).toBeNull();
  });

  it('sees the webhook endpoint but cannot change it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (/** @type {string} */ url) =>
        url.includes('/webhook-endpoint') ? reply({ url: 'https://example.test/hook' }) : reply([]),
      ),
    );
    mount(<DeliveriesPage />);
    expect(await screen.findByText(/example\.test\/hook/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /save|update|rotate/i })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
