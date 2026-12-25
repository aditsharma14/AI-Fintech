// Every page shows the same three states (loading, empty, error with retry); the API-key dialog manages focus.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { email: 'o@x.co', role: 'owner' }, canWrite: true, logout: vi.fn() }),
}));
import { PaymentsPage } from '../src/pages/PaymentsPage.jsx';
import { LedgerPage } from '../src/pages/LedgerPage.jsx';
import { ReconciliationPage } from '../src/pages/ReconciliationPage.jsx';
import { DeliveriesPage } from '../src/pages/DeliveriesPage.jsx';
import { ApiKeysPage } from '../src/pages/ApiKeysPage.jsx';
import { DisputesPage } from '../src/pages/DisputesPage.jsx';
import { PaymentDetailPage } from '../src/pages/PaymentDetailPage.jsx';

const ok = (data, meta = { nextCursor: null }) => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data, error: null, meta }),
});
const failure = {
  ok: false,
  status: 500,
  json: async () => ({ success: false, error: { code: 'INTERNAL', message: 'Server is unhappy' } }),
};
const balances = {
  accounts: [],
  totalDebit: 0,
  totalCredit: 0,
  balanced: true,
};

/** Page, route to mount it at, and what its first request(s) should answer to be "empty". */
const pages = [
  {
    name: 'Payments',
    element: () => <PaymentsPage />,
    empty: () => ok([]),
    text: /No payments yet/,
  },
  {
    name: 'Ledger',
    element: () => <LedgerPage />,
    empty: (url) => (String(url).includes('balances') ? ok(balances) : ok([])),
    text: /No ledger entries yet/,
  },
  {
    name: 'Reconciliation',
    element: () => <ReconciliationPage />,
    empty: () => ok([]),
    text: /No open exceptions/,
  },
  {
    name: 'Webhooks',
    element: () => <DeliveriesPage />,
    empty: (url) => (String(url).includes('endpoint') ? ok(null) : ok([])),
    text: /No deliveries yet/,
  },
  {
    name: 'Disputes',
    element: () => <DisputesPage />,
    empty: () => ok([]),
    text: /No disputes/,
  },
  {
    name: 'API keys',
    element: () => <ApiKeysPage />,
    empty: () => ok([]),
    text: /No API keys yet/,
  },
];

function renderPage(element, path = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/" element={element} />
          <Route path="/payments/:id" element={element} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe.each(pages)('$name page', ({ element, empty: emptyAnswer, text: emptyText }) => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('announces loading while the first request is in flight', () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    renderPage(element());
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('explains an empty result', async () => {
    fetchMock.mockImplementation(async (url) => emptyAnswer(url));
    renderPage(element());
    expect(await screen.findByText(emptyText)).toBeInTheDocument();
  });

  it('shows the error as an alert with a Try again button that asks again', async () => {
    fetchMock.mockResolvedValue(failure);
    renderPage(element());
    expect(await screen.findByRole('alert')).toHaveTextContent('Server is unhappy');
    const before = fetchMock.mock.calls.length;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
  });
});

describe('Payment detail page', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  it('announces loading, and shows an error with retry', async () => {
    fetch.mockReturnValueOnce(new Promise(() => {}));
    const { unmount } = renderPage(<PaymentDetailPage />, '/payments/000000000000000000000abc');
    expect(screen.getByRole('status')).toBeInTheDocument();
    unmount();
    fetch.mockResolvedValue(failure);
    renderPage(<PaymentDetailPage />, '/payments/000000000000000000000abc');
    expect(await screen.findByRole('alert')).toHaveTextContent('Server is unhappy');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('API key secret dialog', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });
  it('reveals the secret once in a modal, returns focus to the create button, and clears the secret on close', async () => {
    fetch.mockImplementation(async (url, init) => {
      if (init?.method === 'POST')
        return ok({ id: 'k1', name: 'ci', prefix: 'ak_abcd', secret: 'ak_SECRET_VALUE' });
      return ok([]);
    });
    renderPage(<ApiKeysPage />);
    await screen.findByText(/No API keys yet/);
    await userEvent.type(screen.getByLabelText('Key name'), 'ci');
    const create = screen.getByRole('button', { name: 'Create key' });
    await userEvent.click(create);
    const dialog = await screen.findByRole('dialog', { name: /copy your api key/i });
    expect(dialog).toHaveTextContent('ak_SECRET_VALUE');
    expect(dialog).toContainElement(document.activeElement);
    await userEvent.click(screen.getByRole('button', { name: 'I have copied it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('ak_SECRET_VALUE')).toBeNull();
    expect(create).toHaveFocus();
  });
});
