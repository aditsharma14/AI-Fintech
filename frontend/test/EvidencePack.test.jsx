// Evidence pack panel (A4): draft from a payment, see which claims were dropped, edit text, remove claims, export.
import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EvidencePack } from '../src/components/EvidencePack.jsx';

const PID = 'a'.repeat(24);
const REF = 'b'.repeat(24);
const pack = (over = {}) => ({
  id: 'c'.repeat(24),
  paymentId: PID,
  reason: 'general',
  claims: [
    { text: `Payment ${PID} of INR 499.00 is captured.`, cites: [PID] },
    { text: `Refund ${REF} of INR 10.00 is pending.`, cites: [REF] },
  ],
  facts: [
    { id: PID, kind: 'payment', text: 'Payment fact' },
    { id: REF, kind: 'refund', text: 'Refund fact' },
  ],
  dropped: 2,
  edited: false,
  status: 'draft',
  exportedAt: null,
  createdAt: new Date().toISOString(),
  ...over,
});
const reply = (data, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => ({ success: true, data, error: null, meta: {} }),
});

function setup() {
  const calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ url: String(url), method: init.method ?? 'GET', body });
      if (String(url).endsWith('/evidence-packs') && init.method === 'POST')
        return reply(pack(), 201);
      if (init.method === 'PATCH') return reply(pack({ claims: body.claims, edited: true }));
      if (String(url).endsWith('/export'))
        return reply(
          pack({ status: 'exported', markdown: '# Chargeback evidence\n1. exported text' }),
        );
      return reply(pack());
    }),
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <EvidencePack paymentId={PID} />
    </QueryClientProvider>,
  );
  return calls;
}

describe('EvidencePack', () => {
  it('drafts with the chosen reason, says how many claims were dropped, and shows each claim with its citations', async () => {
    const calls = setup();
    await userEvent.selectOptions(screen.getByLabelText('Dispute reason'), 'product_not_received');
    await userEvent.click(screen.getByRole('button', { name: 'Draft evidence pack' }));
    expect(await screen.findByLabelText('Claim 1')).toHaveValue(
      `Payment ${PID} of INR 499.00 is captured.`,
    );
    expect(screen.getByLabelText('Claim 2')).toBeInTheDocument();
    expect(screen.getByText(/2 drafted claims were dropped/)).toBeInTheDocument();
    expect(calls[0].body).toEqual({ paymentId: PID, reason: 'product_not_received' });
  });

  it('saves edited text and removed claims, then exports and shows the markdown', async () => {
    const calls = setup();
    await userEvent.click(screen.getByRole('button', { name: 'Draft evidence pack' }));
    const first = await screen.findByLabelText('Claim 1');
    await userEvent.clear(first);
    await userEvent.type(first, 'Operator wording.');
    await userEvent.click(screen.getByRole('button', { name: 'Remove claim 2' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save edits' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH').body.claims).toEqual([
      { text: 'Operator wording.', cites: [PID] },
    ]);
    await userEvent.click(screen.getByRole('button', { name: 'Export' }));
    expect(await screen.findByText(/exported text/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save edits' })).toBeNull(); // frozen after export
  });
});
