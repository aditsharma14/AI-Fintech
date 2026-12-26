// Payment detail: status timeline, ledger entries, risk score and the refund form (owner/developer only).
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';
import { EvidencePack } from '../components/EvidencePack.jsx';
import { RefundForm } from '../components/RefundForm.jsx';
import { Badge, ErrorState, Loading, Page, buttonClass } from '../components/ui.jsx';
import { formatDateTime } from '../lib/format.js';
import { formatPaise } from '../lib/money.js';
import { read } from '../api/routes.js';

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
            {r.held && (
              <span className="ml-2">
                held: the gateway reported it differently; resolve it on the{' '}
                <Link className="underline" to="/reconciliation">
                  Reconciliation
                </Link>{' '}
                page
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** Why refunds are stopped, by the reason of the review that stops them. */
const STOPPED_BY = /** @type {Record<string, string>} */ ({
  dispute_anomaly: 'a dispute event on this payment could not be booked',
  refund_unknown: 'a refund the gateway made that none of ours match',
  refund_after_release: 'a refund we had released that the gateway confirmed',
  refund_repeated: 'a second refund the gateway reported',
});

/** Why this payment is waiting for a person, and where to end it. @param {{ p: any }} props */
function Holds({ p }) {
  if (!p.captureHold && !p.underReview) return null;
  return (
    <div role="status" className="mb-4 rounded bg-warn-bg p-3 text-sm">
      {p.captureHold && (
        <p>
          Held: the gateway reported a capture that does not match this payment. Nothing is booked
          and the order stays blocked until someone resolves it on the{' '}
          <Link className="underline" to="/reconciliation">
            Reconciliation
          </Link>{' '}
          page.
        </p>
      )}
      {p.underReview && (
        <p>
          Refunds are stopped: {STOPPED_BY[p.reviewReason] ?? STOPPED_BY.dispute_anomaly}. Resolve
          it on the{' '}
          <Link className="underline" to="/reconciliation">
            Reconciliation
          </Link>{' '}
          page.
        </p>
      )}
    </div>
  );
}

/**
 * The refund form. Once a refund was accepted it stays mounted: live updates can flip the payment to "refunded" within a second, and the
 * confirmation must not vanish with it.
 * @param {{ p: any }} props
 */
function RefundSection({ p }) {
  const [accepted, setAccepted] = useState(false);
  const refundable = p.status === 'captured' || p.status === 'partially_refunded';
  if (!refundable && !accepted) return null;
  return (
    <>
      <h2 className="mb-2 font-medium">Refund</h2>
      <RefundForm payment={p} onDone={() => setAccepted(true)} />
    </>
  );
}

/** The button that opens the chargeback evidence pack. @param {{ paymentId: string }} props */
function EvidenceSection({ paymentId }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="mt-6">
      <button
        className={buttonClass}
        aria-expanded={open}
        aria-controls="evidence-panel"
        onClick={() => setOpen(!open)}
      >
        Prepare chargeback evidence
      </button>
      <div id="evidence-panel">{open && <EvidencePack paymentId={paymentId} />}</div>
    </div>
  );
}

export function PaymentDetailPage() {
  const { id } = useParams();
  const { canWrite } = useAuth();
  const {
    data: p,
    error,
    isPending,
    refetch,
  } = useQuery({ queryKey: ['payment', id], queryFn: () => read('GET /payments/{id}', { id }) });
  if (error) return <ErrorState error={error} onRetry={() => refetch()} />;
  if (isPending) return <Loading label="Loading payment…" />;

  return (
    <Page title={`Payment ${p.id.slice(-8)}`} actions={<Badge value={p.status} />}>
      <Holds p={p} />

      <Summary p={p} />

      <Timeline p={p} />

      <LedgerEntries p={p} />

      <Refunds p={p} />

      {canWrite && <RefundSection p={p} />}
      {canWrite && <EvidenceSection paymentId={p.id} />}
    </Page>
  );
}
