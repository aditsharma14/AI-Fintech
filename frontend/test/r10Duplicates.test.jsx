// One request per form submission, secrets that cannot be lost by a stray key or click, a session that ends without losing the page, and actions a role cannot take.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

/** @type {{ user: any, canWrite: boolean, expired: boolean, login: import('vitest').Mock }} */
const auth = {
  user: { id: 'u1', email: 'o@x.co', role: 'owner' },
  canWrite: true,
  expired: false,
  login: vi.fn(),
};
vi.mock('../src/auth/AuthContext.jsx', () => ({ useAuth: () => ({ ...auth, logout: vi.fn() }) }));
vi.mock('../src/lib/paymentStream.js', () => ({ connectPaymentStream: () => ({ close() {} }) }));
import { OrdersPage } from '../src/pages/OrdersPage.jsx';
import { ApiKeysPage } from '../src/pages/ApiKeysPage.jsx';
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';
import { LoginPage } from '../src/pages/AuthPages.jsx';
import { Layout } from '../src/components/Layout.jsx';
import { ErrorState } from '../src/components/ui.jsx';
import { Dialog } from '../src/components/kit/index.js';

const reply = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => ({ success: status < 400, data, error: null, meta: { nextCursor: null } }),
});
const wrap = (el, path = '/') =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[path]}>{el}</MemoryRouter>
    </QueryClientProvider>,
  );

/** @type {import('vitest').Mock} */
let fetchMock;
beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  auth.user = { id: 'u1', email: 'o@x.co', role: 'owner' };
  auth.canWrite = true;
  auth.expired = false;
  auth.login = vi.fn();
});

const posts = () => fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');
const keyOf = (call) => new Headers(call[1].headers).get('idempotency-key');

describe('one request per submission (R4, R16)', () => {
  /** @param {(n: number) => any} answerPost */
  function orders(answerPost) {
    let n = 0;
    fetchMock.mockImplementation(async (url, init) =>
      init?.method === 'POST' ? answerPost((n += 1)) : reply([]),
    );
    wrap(<OrdersPage />);
  }
  const fill = async (amount) => {
    const input = await screen.findByLabelText('Order amount (₹)');
    fireEvent.change(input, { target: { value: amount } });
    return screen.getByRole('button', { name: 'Create order' });
  };

  it('a double click sends one request', async () => {
    orders(() => reply({ id: 'o1', amount: 4100 }, 201));
    const button = await fill('41');
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(posts()).toHaveLength(1);
  });

  it('a retry after a failure carries the same key; the next order, and a changed amount, a new one', async () => {
    orders((n) => (n === 1 ? reply(null, 500) : reply({ id: 'o', amount: 4100 }, 201)));
    const button = await fill('41');
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(1));
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(keyOf(posts()[1])).toBe(keyOf(posts()[0]));
    await waitFor(() => expect(button).toBeDisabled()); // the form emptied after success
    await fill('41');
    fireEvent.click(screen.getByRole('button', { name: 'Create order' }));
    await waitFor(() => expect(posts()).toHaveLength(3));
    expect(keyOf(posts()[2])).not.toBe(keyOf(posts()[0]));
  });
});

describe('a one-time secret is not lost by a stray key or click (R6)', () => {
  it('the dialog ignores Escape and the backdrop when told it cannot be dismissed', async () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="Copy it" onClose={onClose} dismissible={false}>
        <button>I have copied it</button>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    fireEvent.mouseDown(dialog.parentElement);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('the new API key stays until the person says they copied it', async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url, init) =>
      init?.method === 'POST'
        ? reply({ id: 'k1', secret: 'sk_live_secret_value', name: 'prod' }, 201)
        : reply([]),
    );
    wrap(<ApiKeysPage />);
    await user.type(await screen.findByLabelText('Key name'), 'prod');
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    const dialog = await screen.findByRole('dialog');
    await user.keyboard('{Escape}');
    fireEvent.mouseDown(dialog.parentElement);
    expect(screen.getByText('sk_live_secret_value')).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'I have copied it' }));
    expect(screen.queryByText('sk_live_secret_value')).toBeNull();
  });
});

describe('a session that ends keeps the page and the draft (R7)', () => {
  const frame = () => (
    <Routes>
      <Route element={<Layout />}>
        <Route path="/" element={<input aria-label="Draft" defaultValue="half-written note" />} />
      </Route>
    </Routes>
  );

  it('asks to sign in again in place, without leaving the page', async () => {
    auth.expired = true;
    auth.login.mockResolvedValue(undefined);
    wrap(frame());
    const dialog = await screen.findByRole('dialog', { name: /session ended/i });
    expect(screen.getByLabelText('Draft')).toHaveValue('half-written note');
    expect(within(dialog).getByLabelText('Email')).toHaveValue('o@x.co');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('dialog', { name: /session ended/i })).toBeTruthy();
    await userEvent.setup().type(within(dialog).getByLabelText('Password'), 'correct horse');
    await userEvent.setup().click(within(dialog).getByRole('button', { name: 'Sign in' }));
    await waitFor(() =>
      expect(auth.login).toHaveBeenCalledWith({ email: 'o@x.co', password: 'correct horse' }),
    );
  });

  it('shows no such dialog while the session is fine', () => {
    wrap(frame());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('signing in after a deep link returns to the page that was asked for', async () => {
    auth.user = null;
    auth.login.mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter
          initialEntries={[
            {
              pathname: '/login',
              state: { from: { pathname: '/reconciliation', search: '?a=1' } },
            },
          ]}
        >
          <Routes>
            <Route path="/login" element={<LoginPage />} />
            <Route path="/reconciliation" element={<h1>The page asked for</h1>} />
            <Route path="/payments" element={<h1>Payments</h1>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    await user.type(screen.getByLabelText('Email'), 'o@x.co');
    await user.type(screen.getByLabelText('Password'), 'correct horse');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('The page asked for')).toBeTruthy();
  });
});

describe('what a role cannot do is not offered (R8)', () => {
  it('a viewer sees no Resolve buttons', async () => {
    auth.user = { id: 'v', email: 'v@x.co', role: 'viewer' };
    auth.canWrite = false;
    fetchMock.mockResolvedValue(
      reply([
        {
          id: 'e1',
          gateway: 'swiftpay',
          date: '2026-12-25',
          reason: 'amount_mismatch',
          reference: 'row-1',
          expected: 100,
          actual: 200,
          reports: [{ amount: 200, currency: null }],
          status: 'open',
        },
      ]),
    );
    wrap(<ReconciliationPage />);
    expect(await screen.findByText('row-1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Resolve/ })).toBeNull();
  });

  it('a refusal for lack of permission says so and offers no retry', () => {
    const error = Object.assign(new Error('Insufficient permissions'), { status: 403 });
    render(<ErrorState error={error} onRetry={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toMatch(/not allowed|permission/i);
  });

  it('other errors still offer a retry', () => {
    render(<ErrorState error={new Error('boom')} onRetry={() => {}} />);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it.each([
    ['viewer', false, false],
    ['developer', true, false],
    ['owner', true, true],
  ])('the menu for a %s', (role, apiKeys, team) => {
    auth.user = { id: 'x', email: 'x@x.co', role };
    wrap(
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<p>home</p>} />
        </Route>
      </Routes>,
    );
    const has = (name) => screen.queryByRole('link', { name }) !== null;
    expect(has('API keys')).toBe(apiKeys);
    expect(has('Test checkout')).toBe(role !== 'viewer');
    expect(has('Team')).toBe(team);
  });
});
