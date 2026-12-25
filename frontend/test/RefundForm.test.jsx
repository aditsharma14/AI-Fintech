// Refund form: validation, paise conversion, idempotency key reuse and API error display.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RefundForm } from '../src/components/RefundForm.jsx';

// The server says what is refundable; the form must not recompute it.
const payment = {
  id: '000000000000000000000ea1',
  amount: 100000,
  refundedAmount: 20000,
  refundableAmount: 80000,
  status: 'partially_refunded',
}; // ₹800 refundable
const ok = {
  ok: true,
  status: 202,
  json: async () => ({
    success: true,
    data: { id: 'r1', status: 'pending' },
    error: null,
    meta: {},
  }),
};

function renderForm(props = {}) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <RefundForm payment={payment} {...props} />
    </QueryClientProvider>,
  );
}

describe('RefundForm and open disputes', () => {
  it('offers the server refundable amount (disputes already taken out), not amount minus refunded', async () => {
    const held = { ...payment, refundedAmount: 0, disputedAmount: 40000, refundableAmount: 60000 };
    renderForm({ payment: held });
    expect(screen.getByLabelText(/blank for full ₹600\.00/)).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText(/Amount/), '600.01');
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    expect(await screen.findByText('Cannot exceed ₹600.00')).toBeInTheDocument();
  });
});

describe('RefundForm', () => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(ok);
    vi.stubGlobal('fetch', fetchMock);
  });
  const lastCall = () => fetchMock.mock.calls.at(-1);

  it('submits a partial refund as integer paise with an Idempotency-Key', async () => {
    renderForm();
    await userEvent.type(screen.getByLabelText(/Amount/), '250.50');
    await userEvent.type(screen.getByLabelText('Reason'), 'damaged');
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = lastCall();
    expect(url).toBe('/api/v1/payments/000000000000000000000ea1/refunds');
    expect(JSON.parse(init.body)).toEqual({ amount: 25050, reason: 'damaged' });
    expect(new Headers(init.headers).get('idempotency-key')).toMatch(/^[0-9a-f-]{36}$/);
    expect(await screen.findByText(/Refund accepted/)).toBeInTheDocument();
  });

  it('a blank amount means a full refund of what is left (no amount sent)', async () => {
    renderForm();
    expect(screen.getByLabelText(/Amount/)).toBeInTheDocument();
    expect(screen.getByText(/full ₹800.00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(lastCall()[1].body)).toEqual({});
  });

  it('blocks amounts above the refundable balance, decimals beyond paise and junk, without calling the API', async () => {
    renderForm();
    const input = screen.getByLabelText(/Amount/);
    for (const [text, message] of [
      ['800.01', /Cannot exceed ₹800.00/],
      ['1.234', /valid amount/],
      ['abc', /valid amount/],
    ]) {
      await userEvent.clear(input);
      await userEvent.type(input, text);
      await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reserved (pending) refunds reduce what can be refunded', async () => {
    renderForm({ payment: { ...payment, refundPending: 30000, refundableAmount: 50000 } });
    expect(screen.getByText(/full ₹500.00/)).toBeInTheDocument();
  });

  it('shows the API error and reuses the same Idempotency-Key when retried', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({
        success: false,
        error: { code: 'GATEWAY_ERROR', message: 'Payment gateway unavailable' },
      }),
    });
    renderForm();
    await userEvent.type(screen.getByLabelText(/Amount/), '10');
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    expect(await screen.findByText('Payment gateway unavailable')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const keys = fetchMock.mock.calls.map((c) => new Headers(c[1].headers).get('idempotency-key'));
    expect(keys[0]).toBe(keys[1]);
  });

  it('shows nothing to refund when fully refunded', () => {
    renderForm({ payment: { ...payment, refundedAmount: 100000, refundableAmount: 0 } });
    expect(screen.getByText('Nothing left to refund.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refund' })).not.toBeInTheDocument();
  });
  it('keeps the confirmation visible after the accepted refund reserves everything that was left', async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    const view = render(
      <QueryClientProvider client={client}>
        <RefundForm payment={payment} />
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Refund' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Refund accepted');
    // The refetched payment now carries the whole remaining amount as pending.
    view.rerender(
      <QueryClientProvider client={client}>
        <RefundForm payment={{ ...payment, refundableAmount: 0 }} />
      </QueryClientProvider>,
    );
    expect(screen.getByRole('status')).toHaveTextContent('Refund accepted');
    expect(screen.getByText('Nothing left to refund.')).toBeInTheDocument();
  });
});
