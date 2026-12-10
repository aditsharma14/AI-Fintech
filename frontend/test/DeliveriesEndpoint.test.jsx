// Saving the webhook endpoint must update the "Endpoint:" line without a reload, and show the one-time secret.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DeliveriesPage } from '../src/pages/DeliveriesPage.jsx';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { email: 'o@x.co', role: 'owner' }, canWrite: true, logout: vi.fn() }),
}));

const reply = (data, meta = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta }),
});

describe('webhook endpoint form', () => {
  it('shows the saved URL after saving, without a reload', async () => {
    let saved = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, init) => {
        if (String(url).endsWith('/webhook-endpoint')) {
          if (init?.method === 'PUT') {
            saved = JSON.parse(init.body).url;
            return reply({ url: saved, secret: 'whsec_x' });
          }
          return saved ? reply({ url: saved }) : { ok: false, status: 404, json: async () => ({}) };
        }
        return reply([], { nextCursor: null });
      }),
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <DeliveriesPage />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/not configured/)).toBeTruthy();
    await userEvent.type(screen.getByLabelText(/Endpoint URL/), 'https://shop.example/hooks');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Endpoint: https:\/\/shop\.example\/hooks/)).toBeTruthy();
  });
});
