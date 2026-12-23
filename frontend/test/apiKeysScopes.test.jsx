// API key screen: the scope list matches the backend's, new keys carry the chosen scopes, and rotation offers an overlap.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { createDemoApi } from '../src/demo/api.js';
import { ApiKeysPage, KEY_SCOPES } from '../src/pages/ApiKeysPage.jsx';
import { KEY_SCOPES as BACKEND_SCOPES } from '../../backend/src/lib/permissions.js';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { id: 'u1', email: 'o@x.co', role: 'owner' }, canWrite: true }),
}));

/** @type {ReturnType<typeof createDemoApi>} */
let api;
beforeEach(() => {
  api = createDemoApi();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
      const u = new URL(url, 'http://x.test');
      const res = api.handle({
        method: init.method ?? 'GET',
        path: u.pathname.replace(/^\/api\/v1/, ''),
        query: Object.fromEntries(u.searchParams),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return { ok: res.status < 400, status: res.status, json: async () => res.body };
    }),
  );
});

const show = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <ApiKeysPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('API keys screen', () => {
  it('offers exactly the scopes the backend allows for a key', () => {
    expect([...KEY_SCOPES].sort()).toEqual([...BACKEND_SCOPES].sort());
  });

  it('creates a key with the scopes ticked and shows them in the list', async () => {
    const user = userEvent.setup();
    show();
    await user.type(await screen.findByLabelText('Key name'), 'reporting');
    await user.click(screen.getByLabelText('payments:create'));
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    await user.click(await screen.findByRole('button', { name: 'I have copied it' }));
    await waitFor(() =>
      expect(api.db.apiKeys[0].scopes.sort()).toEqual(['payments:create', 'payments:read']),
    );
    expect(await screen.findByText('payments:read, payments:create')).toBeTruthy();
  });

  it('rotates a key with a chosen overlap, shows the new secret and when the old key retires', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Rotate key Demo key' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rotate Demo key' });
    await user.selectOptions(within(dialog).getByLabelText('Old key'), '3600');
    await user.click(within(dialog).getByRole('button', { name: 'Rotate key' }));
    expect(await screen.findByRole('dialog', { name: 'Copy your API key' })).toBeTruthy();
    expect(api.db.apiKeys).toHaveLength(2);
    expect(await screen.findByText(/retires/)).toBeTruthy();
  });
});
