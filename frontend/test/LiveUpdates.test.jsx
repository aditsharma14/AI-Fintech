// Live updates (F3): stream events refresh the cached data, a reconnect that may have missed changes refetches, and the indicator tells the truth.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

let handlers;
const close = vi.fn();
vi.mock('../src/lib/paymentStream.js', () => ({
  connectPaymentStream: (h) => {
    handlers = h;
    return { close };
  },
}));
vi.mock('../src/api/client.js', () => ({
  getAccessToken: () => 'tok',
  refreshSession: async () => null,
}));

import { LiveIndicator, useLiveUpdates } from '../src/components/LiveUpdates.jsx';

function Probe() {
  return <LiveIndicator state={useLiveUpdates()} />;
}
function setup() {
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, 'invalidateQueries');
  const view = render(
    <QueryClientProvider client={qc}>
      <Probe />
    </QueryClientProvider>,
  );
  return { spy, view };
}
const keys = (spy) => spy.mock.calls.map((c) => JSON.stringify(c[0].queryKey));

describe('useLiveUpdates', () => {
  beforeEach(() => close.mockClear());

  it('shows nothing until the stream is live, then Live, then Reconnecting', () => {
    setup();
    expect(screen.queryByRole('status')).toBeNull();
    act(() => handlers.onState('live'));
    expect(screen.getByRole('status')).toHaveTextContent('Live');
    act(() => handlers.onState('reconnecting'));
    expect(screen.getByRole('status')).toHaveTextContent('Reconnecting…');
    act(() => handlers.onState('unavailable'));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('a payment event refreshes the list, that payment and the ledger', () => {
    const { spy } = setup();
    act(() =>
      handlers.onEvent({ type: 'payment', data: { id: 'p1', status: 'captured', version: 2 } }),
    );
    expect(keys(spy)).toEqual([
      '["payments"]',
      '["payment","p1"]',
      '["ledger-balances"]',
      '["ledger-entries"]',
    ]);
  });

  it('a reconnect that could not resume refetches everything, a resumed one does not', () => {
    const { spy } = setup();
    act(() =>
      handlers.onEvent({ type: 'ready', data: { resumed: true }, resumed: true, reconnect: true }),
    );
    expect(spy).not.toHaveBeenCalled();
    act(() =>
      handlers.onEvent({
        type: 'ready',
        data: { resumed: false },
        resumed: false,
        reconnect: false,
      }),
    );
    expect(spy).not.toHaveBeenCalled(); // the first connection has nothing to catch up on
    act(() =>
      handlers.onEvent({
        type: 'ready',
        data: { resumed: false },
        resumed: false,
        reconnect: true,
      }),
    );
    expect(keys(spy)).toContain('["payment"]');
    spy.mockClear();
    act(() => handlers.onEvent({ type: 'reset', data: {} }));
    expect(keys(spy)).toContain('["payments"]');
  });

  it('closes the stream when unmounted', () => {
    const { view } = setup();
    view.unmount();
    expect(close).toHaveBeenCalledOnce();
  });
});
