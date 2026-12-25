// Test checkout: validates the amount, creates an order and a payment, opens the hosted checkout, and is read-only for viewers.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { TestCheckoutPage } from '../src/pages/TestCheckoutPage.jsx';

let canWrite = true;
vi.mock('../src/auth/AuthContext.jsx', () => ({ useAuth: () => ({ canWrite }) }));

const reply = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => ({ success: status < 400, data, error: null, meta: {} }),
});

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <TestCheckoutPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  canWrite = true;
  vi.stubGlobal('open', vi.fn());
});

describe('TestCheckoutPage', () => {
  it('tells a viewer it cannot create payments', () => {
    canWrite = false;
    mount();
    expect(screen.getByText('Your role cannot create payments.')).toBeInTheDocument();
  });

  it('rejects an invalid amount without calling the API', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mount();
    const amount = screen.getByLabelText(/Amount/);
    await userEvent.clear(amount);
    await userEvent.type(amount, 'abc');
    await userEvent.click(screen.getByRole('button', { name: /Create order/ }));
    expect(await screen.findByText(/Enter a valid amount/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates the order in paise, pays on the chosen gateway and opens the checkout', async () => {
    const calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        calls.push([String(url), JSON.parse(init.body)]);
        return String(url).endsWith('/orders')
          ? reply({ id: '0000000000000000000000b1' }, 201)
          : reply({ status: 'pending', checkoutUrl: 'http://gw.test/checkout/1' }, 201);
      }),
    );
    mount();
    await userEvent.selectOptions(screen.getByLabelText('Gateway'), 'flakypay');
    await userEvent.click(screen.getByRole('button', { name: /Create order/ }));
    expect(await screen.findByRole('status')).toHaveTextContent('Payment created: pending');
    expect(calls[0][1]).toEqual({ amount: 49900 });
    expect(calls[1][0]).toContain('/orders/0000000000000000000000b1/payments');
    expect(calls[1][1]).toEqual({ gateway: 'flakypay' });
    expect(window.open).toHaveBeenCalledWith('http://gw.test/checkout/1', '_blank', 'noopener');
  });

  it('shows the API error when the order fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ success: false, error: { code: 'INTERNAL', message: 'boom' } }),
      })),
    );
    mount();
    await userEvent.click(screen.getByRole('button', { name: /Create order/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
  });
});
