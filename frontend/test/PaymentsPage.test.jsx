// Payments list: renders rows, sends filters as query params, supports load more, shows empty state.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { PaymentsPage, buildQuery } from '../src/pages/PaymentsPage.jsx';

const payment = (n, over = {}) => ({
  id: `aaaaaaaaaaaaaaaaaaaa000${n}`,
  orderId: 'o',
  gateway: 'swiftpay',
  amount: 49900 * n,
  refundedAmount: 0,
  currency: 'INR',
  status: 'captured',
  createdAt: '2026-12-01T10:00:00.000Z',
  ...over,
});
const envelope = (items, nextCursor = null) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data: items, error: null, meta: { nextCursor } }),
});

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <PaymentsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('PaymentsPage', () => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  const urls = () => fetchMock.mock.calls.map((c) => String(c[0]));

  it('renders payments with formatted amounts and status badges', async () => {
    fetchMock.mockResolvedValue(
      envelope([payment(1), payment(2, { status: 'failed', gateway: 'flakypay' })]),
    );
    renderPage();
    expect(await screen.findByText('₹499.00')).toBeInTheDocument();
    expect(screen.getByText('₹998.00')).toBeInTheDocument();
    const table = within(screen.getByRole('table'));
    expect(table.getByText('failed')).toBeInTheDocument();
    expect(table.getByText('flakypay')).toBeInTheDocument();
  });

  it('sends the selected status, gateway and dates to the API', async () => {
    fetchMock.mockResolvedValue(envelope([payment(1)]));
    renderPage();
    await screen.findByText('₹499.00');
    await userEvent.selectOptions(screen.getByLabelText('Status'), 'refunded');
    await userEvent.selectOptions(screen.getByLabelText('Gateway'), 'upislow');
    await userEvent.type(screen.getByLabelText('From'), '2026-12-01');
    await waitFor(() => {
      const last = urls().at(-1);
      expect(last).toContain('status=refunded');
      expect(last).toContain('gateway=upislow');
      expect(last).toContain('from=2026-12-01T00%3A00%3A00.000Z');
    });
    expect(urls()[0]).not.toContain('status=');
  });

  it('loads the next page with the cursor', async () => {
    fetchMock
      .mockResolvedValueOnce(envelope([payment(1)], 'cursor123'))
      .mockResolvedValueOnce(envelope([payment(2)]));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('₹998.00')).toBeInTheDocument();
    expect(urls()[1]).toContain('cursor=cursor123');
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument();
  });

  it('shows an empty state and an API error message', async () => {
    fetchMock.mockResolvedValueOnce(envelope([]));
    const { unmount } = renderPage();
    expect(await screen.findByText('No payments found.')).toBeInTheDocument();
    unmount();
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        success: false,
        error: { code: 'VALIDATION_ERROR', message: 'bad filter' },
      }),
    });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('bad filter');
  });

  it('omits empty filters from the query string', () => {
    expect(buildQuery({ status: '', gateway: 'swiftpay', from: '', to: '' }, null)).toBe(
      'limit=20&gateway=swiftpay',
    );
  });
});
