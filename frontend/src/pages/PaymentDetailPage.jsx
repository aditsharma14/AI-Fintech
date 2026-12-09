// Payment detail: status timeline, ledger entries, risk score and the refund form (owner/developer only).
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { RefundForm } from '../components/RefundForm.jsx';
import { Badge, ErrorState, Loading, Page } from '../components/ui.jsx';
import { formatDateTime } from '../lib/format.js';
import { formatPaise } from '../lib/money.js';

export function PaymentDetailPage() {
  const { id } = useParams();
  const { canWrite } = useAuth();
  const {
    data: p,
    error,
    isPending,
    refetch,
  } = useQuery({ queryKey: ['payment', id], queryFn: () => api(`/payments/${id}`) });
  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (isPending) return <Loading label="Loading payment…" />;
  const reserved = p.refunds
    .filter((r) => r.status === 'pending')
    .reduce((t, r) => t + r.amount, 0);
  const refundable = p.status === 'captured' || p.status === 'partially_refunded';

  return (
    <Page title={`Payment ${p.id.slice(-8)}`} actions={<Badge value={p.status} />}>
      <dl className="mb-6 grid grid-cols-2 gap-2 rounded bg-white p-4 text-sm shadow sm:grid-cols-4">
        <div>
          <dt className="text-slate-500">Amount</dt>
          <dd>{formatPaise(p.amount)}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Refunded</dt>
          <dd>{formatPaise(p.refundedAmount)}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Gateway</dt>
          <dd>{p.gateway}</dd>
        </div>
        <div>
          <dt className="text-slate-500">Risk</dt>
          <dd>{p.riskDecision ? `${p.riskDecision} (${p.riskScore ?? '-'})` : 'not scored'}</dd>
          {p.riskReasons?.length > 0 && (
            <dd className="text-xs text-slate-500">{p.riskReasons.join(', ')}</dd>
          )}
        </div>
      </dl>

      <h2 className="mb-2 font-medium">Timeline</h2>
      <ol className="mb-6 space-y-1 text-sm">
        {p.timeline.map((h, i) => (
          <li key={i}>
            <Badge value={h.to} />{' '}
            <span className="text-slate-500">
              {h.reason} · {formatDateTime(h.at)}
            </span>
          </li>
        ))}
      </ol>

      <h2 className="mb-2 font-medium">Ledger entries</h2>
      {p.ledgerEntries.length === 0 ? (
        <p className="mb-6 text-sm text-slate-600">No postings yet.</p>
      ) : (
        <div className="mb-6 space-y-2">
          {p.ledgerEntries.map((e) => (
            <table key={e.id} className="w-full rounded bg-white text-sm shadow">
              <caption className="p-2 text-left text-xs text-slate-500">
                Entry {e.id.slice(-8)}
                {e.reversalOf ? ' (reversal)' : ''}
              </caption>
              <tbody>
                {e.lines.map((l, i) => (
                  <tr key={i} className="border-t">
                    <td className="p-1.5">{l.account}</td>
                    <td>{l.side === 'debit' ? formatPaise(l.amount) : ''}</td>
                    <td>{l.side === 'credit' ? formatPaise(l.amount) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </div>
      )}

      {p.refunds.length > 0 && (
        <>
          <h2 className="mb-2 font-medium">Refunds</h2>
          <ul className="mb-6 text-sm">
            {p.refunds.map((r) => (
              <li key={r.id}>
                {formatPaise(r.amount)} <Badge value={r.status} />
              </li>
            ))}
          </ul>
        </>
      )}

      {canWrite && refundable && (
        <>
          <h2 className="mb-2 font-medium">Refund</h2>
          <RefundForm payment={p} refundPendingPaise={reserved} />
        </>
      )}
    </Page>
  );
}
