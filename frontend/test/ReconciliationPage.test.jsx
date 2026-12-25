// Reconciliation page: lists open exceptions with readable reasons and amounts, and resolving calls the API.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', email: 'o@x.co', role: 'owner' }, canWrite: true }),
}));
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';

const ex = {
  id: '0000000000000000000000e1',
  gateway: 'swiftpay',
  date: '2026-12-02',
  reason: 'amount_mismatch',
  reference: 'pay_123',
  expected: 40000,
  actual: 40500,
  reports: [{ amount: 40500, currency: null }],
  status: 'open',
};
const reply = (data) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});

const renderPage = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ReconciliationPage />
    </QueryClientProvider>,
  );

describe('ReconciliationPage', () => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('shows an empty state', async () => {
    fetchMock.mockResolvedValue(reply([]));
    renderPage();
    expect(await screen.findByText('No open exceptions.')).toBeTruthy();
  });

  it('renders the reason in words and exact rupee amounts, and resolves an exception', async () => {
    fetchMock.mockImplementation(async (url, init) =>
      init?.method === 'POST' ? reply({ ...ex, status: 'resolved' }) : reply([ex]),
    );
    renderPage();
    expect(await screen.findByText('Amount differs from the gateway file')).toBeTruthy();
    expect(screen.getByText('pay_123')).toBeTruthy();
    expect(screen.getByText(/400\.00/)).toBeTruthy();
    expect(screen.getByText(/405\.00/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /^Resolve/ }));
    const submit = screen.getByRole('button', { name: 'Resolve with note' });
    expect(/** @type {HTMLButtonElement} */ (submit).disabled).toBe(true);
    await userEvent.type(screen.getByLabelText('Note'), '  checked against the bank file  ');
    await userEvent.click(submit);
    await waitFor(() => {
      const call = fetchMock.mock.calls.find((c) =>
        String(c[0]).endsWith('/reconciliation/exceptions/0000000000000000000000e1/resolve'),
      );
      expect(JSON.parse(call?.[1]?.body)).toEqual({
        note: 'checked against the bank file',
        seen: 1,
      });
    });
  });
});
