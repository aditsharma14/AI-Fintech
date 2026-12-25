// Disputes screens are read-only: they show what is held and offer no way to change a dispute.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { DisputesPage, DisputeDetailPage } from '../src/pages/DisputesPage.jsx';

const reply = (data, meta = { nextCursor: null }) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta }),
});
const dispute = {
  id: '0000000000000000000000d1',
  paymentId: 'p1',
  gateway: 'swiftpay',
  gatewayDisputeId: 'dp_1',
  amount: 40000,
  status: 'opened',
  heldAmount: 40000,
  overcommitted: false,
  createdAt: '2026-12-01T10:00:00.000Z',
  closedAt: null,
};
function view(element, path) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/disputes" element={element} />
          <Route path="/disputes/:id" element={element} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('Disputes page', () => {
  it('shows each dispute with the amount it holds, and the total held', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => reply([dispute], { nextCursor: null, totalHeld: 40000 })),
    );
    view(<DisputesPage />, '/disputes');
    expect(await screen.findByRole('link', { name: 'dp_1' })).toBeInTheDocument();
    expect(screen.getByText(/Held by open disputes/)).toHaveTextContent('₹400.00');
    expect(screen.queryByRole('button', { name: /resolve|accept|contest|refund/i })).toBeNull();
  });
});

describe('Dispute detail', () => {
  it('shows what is held and what is still refundable on the payment', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        reply({
          ...dispute,
          payment: {
            id: 'a'.repeat(24),
            status: 'captured',
            currency: 'INR',
            amount: 100000,
            refundedAmount: 0,
            disputedAmount: 40000,
            refundableAmount: 60000,
          },
        }),
      ),
    );
    view(<DisputeDetailPage />, '/disputes/0000000000000000000000d1');
    expect(await screen.findByText(/held out of your balance/)).toBeInTheDocument();
    expect(screen.getByText('Still refundable').nextSibling).toHaveTextContent('₹600.00');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
