// Investigations page: run one on a payment, see the grounded report, and approve or reject the proposed action (a human decides).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { InvestigationsPage } from '../src/pages/InvestigationsPage.jsx';

const inv = {
  id: '0000000000000000000000a1',
  subjectType: 'payment',
  subjectId: 'p1',
  paymentId: 'p1',
  rootCause: 'merchant_endpoint_failing',
  summary: 'Your endpoint returned 500 six times.',
  evidence: ['d1'],
  proposal: {
    action: 'retry_outbox_delivery',
    targetId: 'd1',
    reason: 'Retry after fixing the endpoint.',
  },
  steps: 4,
  status: 'proposed',
  decidedAt: null,
  note: null,
  createdAt: '2026-12-09T10:00:00.000Z',
};
const reply = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => ({
    success: status < 400,
    data: status < 400 ? data : null,
    error: status < 400 ? null : data,
    meta: {},
  }),
});
const renderPage = () =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <InvestigationsPage />
    </QueryClientProvider>,
  );

describe('InvestigationsPage', () => {
  /** @type {import('vitest').Mock} */
  let fetchMock;
  beforeEach(() => {
    fetchMock = vi.fn(async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/decision'))
        return reply({ ...inv, status: 'approved' });
      if (init?.method === 'POST') return reply(inv, 201);
      return reply([]);
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  it('shows an empty state', async () => {
    renderPage();
    expect(await screen.findByText('No investigations yet.')).toBeTruthy();
  });

  it('runs an investigation and shows cause, evidence and the proposal as pending approval', async () => {
    renderPage();
    await userEvent.type(await screen.findByLabelText('Payment or refund id'), 'p1');
    await userEvent.click(screen.getByRole('button', { name: 'Investigate' }));
    expect(await screen.findByText('Your endpoint returned 500 six times.')).toBeTruthy();
    expect(screen.getAllByText('d1', { selector: 'code' }).length).toBe(2); // once as evidence, once as the proposal target
    expect(screen.getByText(/Awaiting your approval/)).toBeTruthy();
    const post = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST');
    expect(JSON.parse(post[1].body)).toEqual({ subjectType: 'payment', subjectId: 'p1' });
  });

  it('approving sends the decision and says nothing is executed automatically', async () => {
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === 'POST' && String(url).endsWith('/decision'))
        return reply({ ...inv, status: 'approved' });
      return reply([inv]);
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some((c) =>
          String(c[0]).endsWith('/investigations/0000000000000000000000a1/decision'),
        ),
      ).toBe(true),
    );
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith('/decision'));
    expect(JSON.parse(call[1].body)).toEqual({ decision: 'approved' });
    expect(screen.getByText(/does not run anything/)).toBeTruthy();
  });
});
