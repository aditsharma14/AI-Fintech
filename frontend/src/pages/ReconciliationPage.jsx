// Reconciliation page: open exceptions from the three-way match (settlement file vs ledger vs bank) and a resolve action.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, mutate } from '../api/client.js';
import { formatPaise } from '../lib/money.js';
import { ErrorText, Page } from '../components/ui.jsx';

const REASONS = {
  missing_in_settlement: 'In our ledger, missing from the gateway file',
  missing_in_ledger: 'In the gateway file, not captured in our ledger',
  duplicate_row: 'Duplicate row in the gateway file',
  amount_mismatch: 'Amount differs from the gateway file',
  fee_mismatch: 'Fee or GST differs from the gateway file',
  bank_total_mismatch: 'Bank credit differs from the file total',
  partial_settlement: 'Paid in part: the remainder is still owed by the gateway',
  chargeback_unbooked: 'Chargeback taken by the gateway, not booked in our ledger',
};

const money = (/** @type {number | null} */ v) => (v === null ? '-' : formatPaise(v));

export function ReconciliationPage() {
  const client = useQueryClient();
  const list = useQuery({
    queryKey: ['recon-exceptions'],
    queryFn: () => api('/reconciliation/exceptions?status=open'),
  });
  const resolve = useMutation({
    mutationFn: (/** @type {string} */ id) =>
      mutate(`/reconciliation/exceptions/${id}/resolve`, { note: 'resolved from dashboard' }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['recon-exceptions'] }),
  });
  return (
    <Page title="Reconciliation">
      <ErrorText error={list.error ?? resolve.error} />
      {list.data?.length === 0 && <p className="text-slate-600">No open exceptions.</p>}
      {list.data && list.data.length > 0 && (
        <table className="w-full rounded bg-white text-sm shadow">
          <thead className="border-b text-left text-slate-600">
            <tr>
              <th className="p-2">Date</th>
              <th>Gateway</th>
              <th>Reason</th>
              <th>Reference</th>
              <th>Expected</th>
              <th>Actual</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.map((/** @type {Record<string, any>} */ e) => (
              <tr key={e.id} className="border-b">
                <td className="p-2">{e.date}</td>
                <td>{e.gateway}</td>
                <td>{REASONS[/** @type {keyof typeof REASONS} */ (e.reason)] ?? e.reason}</td>
                <td className="font-mono text-xs">{e.reference}</td>
                <td>{money(e.expected)}</td>
                <td>{money(e.actual)}</td>
                <td>
                  <button className="text-blue-700 underline" onClick={() => resolve.mutate(e.id)}>
                    Resolve
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Page>
  );
}
