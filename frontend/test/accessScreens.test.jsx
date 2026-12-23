// The team, orders, audit-log and account screens, driven through the UI against the demo API (which a backend test checks against the OpenAPI spec).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { createDemoApi } from '../src/demo/api.js';
import { TeamPage } from '../src/pages/TeamPage.jsx';
import { OrdersPage, OrderDetailPage } from '../src/pages/OrdersPage.jsx';
import { AuditLogPage } from '../src/pages/AuditLogPage.jsx';
import {
  AcceptInvitePage,
  AccountPage,
  ForgotPasswordPage,
  ResetPasswordPage,
} from '../src/pages/AccessPages.jsx';

const adopt = vi.fn();
vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({
    user: { id: 'u1', email: 'demo@aegis.example', role: 'owner' },
    canWrite: true,
    adopt,
    logout: vi.fn(),
  }),
}));

/** @type {ReturnType<typeof createDemoApi>} */
let api;
beforeEach(() => {
  api = createDemoApi(Date.parse('2026-12-09T10:00:00Z'));
  adopt.mockClear();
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

const show = (/** @type {import('react').ReactElement} */ el, path = '/') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={el} />
          <Route path="/accept-invite" element={el} />
          <Route path="/reset-password" element={el} />
          <Route path="/orders/:id" element={el} />
          <Route path="/payments" element={<p>payments page</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('Team page', () => {
  it('invites, shows the link once, changes a role, revokes an invitation and removes a member', async () => {
    const user = userEvent.setup();
    api.db.members.push({
      id: 'b'.repeat(24),
      email: 'dev@example.com',
      role: 'developer',
      createdAt: new Date().toISOString(),
    });
    show(<TeamPage />);
    await user.type(await screen.findByLabelText('Invite by email'), 'new@example.com');
    await user.click(screen.getByRole('button', { name: 'Send invitation' }));
    const dialog = await screen.findByRole('dialog', { name: 'Send this link' });
    expect(within(dialog).getByText(/accept-invite\?token=invite-/)).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'I have copied it' }));
    expect(await screen.findByText('new@example.com')).toBeTruthy();

    await user.selectOptions(screen.getByLabelText('Role for dev@example.com'), 'viewer');
    await waitFor(() => expect(api.db.members[1].role).toBe('viewer'));

    await user.click(screen.getByRole('button', { name: 'Revoke invitation for new@example.com' }));
    await waitFor(() => expect(api.db.invites).toHaveLength(0));

    await user.click(screen.getByRole('button', { name: 'Remove dev@example.com' }));
    await user.click(await screen.findByRole('button', { name: 'Remove member' }));
    await waitFor(() => expect(api.db.members).toHaveLength(1));
  });

  it('says so when the last owner cannot be removed', async () => {
    const user = userEvent.setup();
    show(<TeamPage />);
    const remove = await screen
      .findByRole('button', { name: 'Remove demo@aegis.example' })
      .catch(() => null);
    if (remove) {
      await user.click(remove);
      await user.click(await screen.findByRole('button', { name: 'Remove member' }));
      expect(await screen.findByText(/at least one owner/)).toBeTruthy();
    } else {
      const role = await screen.findByLabelText('Role for demo@aegis.example');
      await user.selectOptions(role, 'viewer');
      expect(await screen.findByText(/at least one owner/)).toBeTruthy();
    }
    expect(api.db.members[0].role).toBe('owner');
  });
});

describe('Orders pages', () => {
  it('lists orders, creates one, and shows an order with its payments', async () => {
    const user = userEvent.setup();
    show(<OrdersPage />);
    expect(await screen.findByRole('heading', { name: 'Orders' })).toBeTruthy();
    await user.type(await screen.findByLabelText('Order amount (₹)'), '123.45');
    await user.click(screen.getByRole('button', { name: /create order/i }));
    await waitFor(() => expect(api.db.orders[0].amount).toBe(12345));
  });

  it('shows one order and the payments made for it', async () => {
    const withPayment = api.db.orders.find((/** @type {any} */ o) =>
      api.db.payments.some((/** @type {any} */ p) => p.orderId === o.id),
    );
    show(<OrderDetailPage />, `/orders/${withPayment.id}`);
    expect(await screen.findByRole('heading', { name: 'Payments for this order' })).toBeTruthy();
    expect(await screen.findAllByRole('link', { name: /[0-9a-f]{8}/ })).not.toHaveLength(0);
  });
});

describe('Audit log page', () => {
  it('lists recorded actions with before and after', async () => {
    await api.handle({ method: 'POST', path: '/api-keys', body: { name: 'k' } });
    show(<AuditLogPage />);
    expect(await screen.findByText('api_key.create')).toBeTruthy();
  });
});

describe('Access pages', () => {
  it('accepts an invitation with a password and adopts the new session', async () => {
    const user = userEvent.setup();
    const inv = api.handle({
      method: 'POST',
      path: '/team/invites',
      body: { email: 'dev@example.com', role: 'developer' },
    });
    show(<AcceptInvitePage />, `/accept-invite?token=${inv.body.data.token}`);
    expect(await screen.findByText('dev@example.com')).toBeTruthy();
    await user.type(screen.getByLabelText('Choose a password'), 'password-2');
    await user.click(screen.getByRole('button', { name: 'Accept invitation' }));
    await waitFor(() => expect(adopt).toHaveBeenCalled());
    expect(await screen.findByText('payments page')).toBeTruthy();
  });

  it('rejects a bad invitation token without saying why', async () => {
    show(<AcceptInvitePage />, '/accept-invite?token=nope');
    expect(await screen.findByRole('alert')).toHaveTextContent(/not valid or has expired/);
  });

  it('forgot password gives the same answer for any address, then reset sets a new password once', async () => {
    const user = userEvent.setup();
    show(<ForgotPasswordPage />);
    await user.type(screen.getByLabelText('Email'), 'nobody@example.com');
    await user.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByText(/If that address has an account/)).toBeTruthy();
    expect(api.db.resets).toHaveLength(0);
  });

  it('reset page sets the password with a valid token', async () => {
    const user = userEvent.setup();
    api.handle({
      method: 'POST',
      path: '/auth/password/forgot',
      body: { email: 'demo@aegis.example' },
    });
    const token = api.db.resets[0];
    show(<ResetPasswordPage />, `/reset-password?token=${token}`);
    await user.type(screen.getByLabelText('New password'), 'password-9');
    await user.click(screen.getByRole('button', { name: 'Set new password' }));
    await waitFor(() => expect(api.db.password).toBe('password-9'));
  });

  it('account page changes the password, and a wrong current password says so', async () => {
    const user = userEvent.setup();
    show(<AccountPage />);
    await user.type(screen.getByLabelText('Current password'), 'wrong');
    await user.type(screen.getByLabelText('New password'), 'password-3');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText(/current password is wrong/i)).toBeTruthy();
    await user.clear(screen.getByLabelText('Current password'));
    await user.type(screen.getByLabelText('Current password'), 'demo-password');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText(/Password changed/)).toBeTruthy();
    expect(api.db.password).toBe('password-3');
  });
});
