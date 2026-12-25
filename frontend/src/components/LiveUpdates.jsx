// Live updates (F3): keeps one payment stream open while signed in, refreshes the cached payments and ledger when it reports a change, and
// shows its state.
import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getAccessToken, refreshSession } from '../api/client.js';
import { connectPaymentStream } from '../lib/paymentStream.js';

export function useLiveUpdates() {
  const qc = useQueryClient();
  const [state, setState] = useState(
    /** @type {'connecting'|'live'|'reconnecting'|'unavailable'} */ ('connecting'),
  );
  useEffect(() => {
    const refreshAll = () => {
      qc.invalidateQueries({ queryKey: ['payments'] });
      qc.invalidateQueries({ queryKey: ['payment'] });
      qc.invalidateQueries({ queryKey: ['ledger-balances'] });
      qc.invalidateQueries({ queryKey: ['ledger-entries'] });
    };
    const handle = connectPaymentStream({
      getToken: getAccessToken,
      refresh: refreshSession,
      onState: setState,
      onEvent: (e) => {
        if (e.type === 'payment') {
          qc.invalidateQueries({ queryKey: ['payments'] });
          qc.invalidateQueries({ queryKey: ['payment', e.data.id] });
          qc.invalidateQueries({ queryKey: ['ledger-balances'] });
          qc.invalidateQueries({ queryKey: ['ledger-entries'] });
        } else if (e.type === 'reset' || (e.type === 'ready' && e.reconnect && !e.resumed))
          refreshAll(); // we may have missed changes while disconnected
      },
    });
    return () => handle.close();
  }, [qc]);
  return state;
}

/** @param {{ state: string }} props */
export function LiveIndicator({ state }) {
  if (state !== 'live' && state !== 'reconnecting') return null;
  return (
    <span
      role="status"
      className={`rounded px-2 py-0.5 text-xs font-medium ${state === 'live' ? 'bg-ok-bg text-ok' : 'bg-warn-bg text-warn'}`}
    >
      {state === 'live' ? 'Live' : 'Reconnecting…'}
    </span>
  );
}
