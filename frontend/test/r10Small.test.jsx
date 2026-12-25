// The small things a person trips on: focus after a failed submit, focus rings, tap targets, the wait after too many attempts, a first-run hint, the skip link (audit round 6, batch D: R10 to R14, S2).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({
    user: { id: 'u1', email: 'o@x.co', role: 'owner' },
    canWrite: true,
    expired: false,
    login: async () => {
      const { ApiError } = await import('../src/api/client.js');
      throw new ApiError(401, 'UNAUTHENTICATED', 'Invalid credentials');
    },
    logout: vi.fn(),
  }),
}));
vi.mock('../src/lib/paymentStream.js', () => ({ connectPaymentStream: () => ({ close() {} }) }));
import { LoginPage } from '../src/pages/AuthPages.jsx';
import { PaymentsPage } from '../src/pages/PaymentsPage.jsx';
import { Layout } from '../src/components/Layout.jsx';
import { api } from '../src/api/client.js';

const reply = (data, meta = { nextCursor: null }) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta }),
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
});

describe('after a failed submit the person keeps their place (R10)', () => {
  it('focus is never left on the page body: it stays on the button or moves to the error', async () => {
    const user = userEvent.setup();
    wrap(<LoginPage />);
    await user.type(screen.getByLabelText('Email'), 'o@x.co');
    await user.type(screen.getByLabelText('Password'), 'wrong password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const alert = await screen.findByRole('alert');
    const button = screen.getByRole('button', { name: 'Sign in' });
    await waitFor(() => expect([alert, button]).toContain(document.activeElement));
  });
});

describe('date filters can be seen when focused (R11)', () => {
  it('both carry the shared focus ring', async () => {
    fetchMock.mockResolvedValue(reply([]));
    wrap(<PaymentsPage />);
    for (const name of ['From', 'To'])
      expect((await screen.findByLabelText(name)).className).toContain('focus-ring');
  });
});

describe('links in lists are big enough to tap (R12)', () => {
  it('a payment id link and the account link have a target of at least 24 px', async () => {
    fetchMock.mockResolvedValue(
      reply([
        {
          id: 'a'.repeat(24),
          status: 'captured',
          amount: 100,
          currency: 'INR',
          gateway: 'swiftpay',
          createdAt: '2026-12-25T00:00:00Z',
        },
      ]),
    );
    wrap(<PaymentsPage />);
    const link = await screen.findByRole('link', { name: /^a{24}$|^a{8}/ });
    expect(link.className).toContain('min-h-6');
    wrap(
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<p>x</p>} />
        </Route>
      </Routes>,
    );
    expect(screen.getByRole('link', { name: 'o@x.co' }).className).toContain('min-h-6');
  });
});

describe('too many attempts say how long to wait (R13)', () => {
  it.each([
    ['129', 'Too many attempts. Try again in about 2 minutes.'],
    ['60', 'Too many attempts. Try again in about 1 minute.'],
    ['40', 'Too many attempts. Try again in about 40 seconds.'],
  ])('Retry-After %s', async (after, message) => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers({ 'retry-after': after }),
      json: async () => ({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many requests, retry later' },
      }),
    });
    await expect(api('/x')).rejects.toMatchObject({ status: 429, message });
  });

  it('without the header the server words are kept', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: new Headers(),
      json: async () => ({
        success: false,
        error: { code: 'RATE_LIMITED', message: 'Too many requests, retry later' },
      }),
    });
    await expect(api('/x')).rejects.toMatchObject({ message: 'Too many requests, retry later' });
  });
});

describe('a new account is pointed at where to start (R14)', () => {
  it('no filters and no payments: a first-run hint with links', async () => {
    fetchMock.mockResolvedValue(reply([]));
    wrap(<PaymentsPage />);
    expect(await screen.findByText('No payments yet.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Test checkout' }).getAttribute('href')).toBe(
      '/checkout',
    );
    expect(screen.getByRole('link', { name: 'API keys' }).getAttribute('href')).toBe('/api-keys');
  });

  it('with a filter set the empty answer is about the filter', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(reply([]));
    wrap(<PaymentsPage />);
    await user.selectOptions(await screen.findByLabelText('Status'), 'failed');
    expect(await screen.findByText('No payments found.')).toBeTruthy();
  });
});

describe('the skip link lands in the content (S2)', () => {
  it('activating it puts focus on the main region', async () => {
    wrap(
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<p>x</p>} />
        </Route>
      </Routes>,
    );
    await userEvent.setup().click(screen.getByRole('link', { name: 'Skip to content' }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });
});

describe('the error takes focus only when focus was lost (R10)', () => {
  it('takes it from the page body, leaves it where it is otherwise', async () => {
    const { ErrorText } = await import('../src/components/ui.jsx');
    const { unmount } = render(<ErrorText error={{ message: 'It failed' }} />);
    expect(document.activeElement).toBe(screen.getByRole('alert'));
    unmount();
    const { rerender } = render(
      <>
        <button>Keep me</button>
        <ErrorText error={null} />
      </>,
    );
    screen.getByRole('button', { name: 'Keep me' }).focus();
    rerender(
      <>
        <button>Keep me</button>
        <ErrorText error={{ message: 'It failed' }} />
      </>,
    );
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Keep me' }));
  });
});
