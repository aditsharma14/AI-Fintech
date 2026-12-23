// Payment detail: status timeline, ledger entries, risk score and the refund form (owner/developer only).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { api } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { EvidencePack } from '../components/EvidencePack.jsx';
import { RefundForm } from '../components/RefundForm.jsx';
import { Badge, ErrorState, Loading, Page, buttonClass } from '../components/ui.jsx';
import { formatDateTime } from '../lib/format.js';
import { formatPaise } from '../lib/money.js';

/** @param {{ p: any }} props */
function Summary({ p }) {
  return (
    <dl className="mb-6 grid grid-cols-2 gap-2 rounded bg-surface p-4 text-sm shadow sm:grid-cols-4">
      <div>
        <dt className="text-muted">Amount</dt>
        <dd>{formatPaise(p.amount)}</dd>
      </div>
      <div>
        <dt className="text-muted">Refunded</dt>
        <dd>{formatPaise(p.refundedAmount)}</dd>
      </div>
      <div>
        <dt className="text-muted">Gateway</dt>
        <dd>{p.gateway}</dd>
      </div>
      <div>
        <dt className="text-muted">Risk</dt>
        <dd>{p.riskDecision ? `${p.riskDecision} (${p.riskScore ?? '-'})` : 'not scored'}</dd>
        <dd className="text-xs text-muted">
          Advisory only. The model is trained on synthetic data and never blocks a payment.
        </dd>
        {p.riskReasons?.length > 0 && (
          <dd className="text-xs text-muted">{p.riskReasons.join(', ')}</dd>
        )}
      </div>
    </dl>
  );
}

/** @param {{ p: any }} props */
function Timeline({ p }) {
  return (
    <>
      <h2 className="mb-2 font-medium">Timeline</h2>
      <ol className="mb-6 space-y-1 text-sm">
        {p.timeline.map((/** @type {Record<string, any>} */ h, /** @type {number} */ i) => (
          <li key={i}>
            <Badge value={h.to} />{' '}
            <span className="text-muted">
              {h.reason} · {formatDateTime(h.at)}
            </span>
          </li>
        ))}
      </ol>
    </>
  );
}

/** @param {{ p: any }} props */
function LedgerEntries({ p }) {
  return (
    <>
      <h2 className="mb-2 font-medium">Ledger entries</h2>
      {p.ledgerEntries.length === 0 ? (
        <p className="mb-6 text-sm text-muted">No postings yet.</p>
      ) : (
        <div className="mb-6 space-y-2">
          {p.ledgerEntries.map((/** @type {Record<string, any>} */ e) => (
            <table key={e.id} className="w-full rounded bg-surface text-sm shadow">
              <caption className="p-2 text-left text-xs text-muted">
                Entry {e.id.slice(-8)}
                {e.reversalOf ? ' (reversal)' : ''}
              </caption>
              <tbody>
                {e.lines.map((/** @type {Record<string, any>} */ l, /** @type {number} */ i) => (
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
    </>
  );
}

/** @param {{ p: any }} props */
function Refunds({ p }) {
  if (p.refunds.length === 0) return null;
  return (
    <>
      <h2 className="mb-2 font-medium">Refunds</h2>
      <ul className="mb-6 text-sm">
        {p.refunds.map((/** @type {any} */ r) => (
          <li key={r.id}>
            {formatPaise(r.amount)} <Badge value={r.status} />
          </li>
        ))}
      </ul>
    </>
  );
}

export function PaymentDetailPage() {
  const { id } = useParams();
  const { canWrite } = useAuth();
  // Once a refund was accepted the form stays mounted: live updates can flip the payment to "refunded" within a second,
  // and the confirmation must not vanish with it.
  const [refundAccepted, setRefundAccepted] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const {
    data: p,
    error,
    isPending,
    refetch,
  } = useQuery({ queryKey: ['payment', id], queryFn: () => api(`/payments/${id}`) });
  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (isPending) return <Loading label="Loading payment…" />;
  const reserved = p.refunds
    .filter((/** @type {Record<string, any>} */ r) => r.status === 'pending')
    .reduce((/** @type {number} */ t, /** @type {Record<string, any>} */ r) => t + r.amount, 0);
  const refundable = p.status === 'captured' || p.status === 'partially_refunded';

  return (
    <Page title={`Payment ${p.id.slice(-8)}`} actions={<Badge value={p.status} />}>
      <Summary p={p} />

      <Timeline p={p} />

      <LedgerEntries p={p} />

      <Refunds p={p} />

      {canWrite && (refundable || refundAccepted) && (
        <>
          <h2 className="mb-2 font-medium">Refund</h2>
          <RefundForm
            payment={p}
            refundPendingPaise={reserved}
            onDone={() => setRefundAccepted(true)}
          />
        </>
      )}
      {canWrite && (
        <div className="mt-6">
          <button
            className={buttonClass}
            aria-expanded={evidenceOpen}
            aria-controls="evidence-panel"
            onClick={() => setEvidenceOpen(!evidenceOpen)}
          >
            Prepare chargeback evidence
          </button>
          <div id="evidence-panel">{evidenceOpen && <EvidencePack paymentId={p.id} />}</div>
        </div>
      )}
    </Page>
  );
}
