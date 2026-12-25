// Investigations: ask the agent to diagnose a stuck payment or refund (read-only), review the cited report, approve or reject its proposal.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, mutate } from '../api/client.js';
import { formatDateTime } from '../lib/format.js';
import {
  EmptyState,
  ErrorState,
  ErrorText,
  Field,
  Loading,
  Page,
  buttonClass,
  inputClass,
} from '../components/ui.jsx';
import { route } from '../api/routes.js';

/** @type {Record<string, string>} */
const CAUSES = {
  gateway_create_unresolved: 'Gateway payment creation is unresolved',
  awaiting_gateway_confirmation: 'Waiting on a silent gateway',
  webhook_deferred: 'Gateway webhook deferred',
  refund_outcome_unknown: 'Refund outcome unknown',
  refund_call_incomplete: 'Refund call incomplete',
  merchant_endpoint_failing: 'Your webhook endpoint is failing',
  settlement_mismatch: 'Settlement mismatch',
  gateway_rejected: 'Gateway rejected the payment',
  no_fault_found: 'No fault found',
  inconclusive: 'Inconclusive',
};
/** @type {Record<string, string>} */
const ACTIONS = {
  none: 'No action proposed',
  wait_and_recheck: 'Wait and recheck',
  escalate_to_gateway: 'Escalate to the gateway',
  retry_outbox_delivery: 'Retry the webhook delivery',
  review_recon_exception: 'Review the reconciliation exception',
};

/** @param {{ item: Record<string, any>, onDecide: (id: string, decision: string) => void, deciding: boolean }} props */
function Card({ item, onDecide, deciding }) {
  return (
    <li className="rounded border border-line bg-surface p-3 text-sm">
      <p className="font-medium">{CAUSES[item.rootCause] ?? item.rootCause}</p>
      <p className="mt-1">{item.summary}</p>
      <p className="mt-1 flex flex-wrap items-center gap-1 text-xs text-muted">
        Evidence:
        {item.evidence.length === 0 ? ' none' : null}
        {item.evidence.map((/** @type {string} */ e) => (
          <code key={e} className="rounded bg-subtle px-1.5 py-0.5">
            {e}
          </code>
        ))}
      </p>
      <p className="mt-2">
        Proposed: <strong>{ACTIONS[item.proposal.action] ?? item.proposal.action}</strong>
        {item.proposal.targetId ? (
          <>
            {' '}
            on <code>{item.proposal.targetId}</code>
          </>
        ) : null}
        . {item.proposal.reason}
      </p>
      <p className="mt-1 text-xs text-muted">
        {item.subjectType} {item.subjectId} · {item.steps} steps · {formatDateTime(item.createdAt)}
      </p>
      {item.status === 'proposed' ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted">
            Awaiting your approval. Approving records your decision; it does not run anything.
          </span>
          <button
            type="button"
            className={buttonClass}
            disabled={deciding}
            onClick={() => onDecide(item.id, 'approved')}
          >
            Approve
          </button>
          <button
            type="button"
            className={buttonClass}
            disabled={deciding}
            onClick={() => onDecide(item.id, 'rejected')}
          >
            Reject
          </button>
        </div>
      ) : (
        <p className="mt-2 text-xs font-medium">Status: {item.status}</p>
      )}
    </li>
  );
}

/** The form that opens an investigation. @param {{ run: any, decideError: unknown }} props */
function InvestigateForm({ run, decideError }) {
  const [subjectType, setSubjectType] = useState('payment');
  const [subjectId, setSubjectId] = useState('');
  const id = subjectId.trim();
  return (
    <form
      className="mb-4 flex flex-col gap-2 sm:max-w-xl"
      onSubmit={(e) => {
        e.preventDefault();
        if (id) run.mutate({ subjectType, subjectId: id });
      }}
    >
      <Field label="Type">
        {(props) => (
          <select
            {...props}
            className={inputClass}
            value={subjectType}
            onChange={(e) => setSubjectType(e.target.value)}
          >
            <option value="payment">Payment</option>
            <option value="refund">Refund</option>
          </select>
        )}
      </Field>
      <Field label="Payment or refund id">
        {(props) => (
          <input
            {...props}
            className={inputClass}
            value={subjectId}
            onChange={(e) => setSubjectId(e.target.value)}
          />
        )}
      </Field>
      <button type="submit" className={buttonClass} disabled={run.isPending || !id}>
        {run.isPending ? 'Investigating…' : 'Investigate'}
      </button>
      <ErrorText error={run.error ?? decideError} />
    </form>
  );
}

export function InvestigationsPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['investigations'], queryFn: () => api('/investigations') });
  const refresh = () => qc.invalidateQueries({ queryKey: ['investigations'] });
  const run = useMutation({
    mutationFn: (/** @type {{ subjectType: string, subjectId: string }} */ subject) =>
      mutate('/investigations', subject),
    onSuccess: refresh,
  });
  const decide = useMutation({
    mutationFn: (/** @type {{ id: string, decision: string }} */ { id, decision }) =>
      mutate(route('/investigations/{id}/decision', { id }), { decision }),
    onSuccess: refresh,
  });
  const items = list.data ?? [];
  const shown =
    run.data && !items.some((/** @type {Record<string, any>} */ i) => i.id === run.data.id)
      ? [run.data, ...items]
      : items;
  return (
    <Page title="Investigations">
      <p className="mb-3 text-sm text-muted">
        The investigator reads this payment&apos;s own records and reports a likely cause with the
        ids it relied on. It cannot change anything; it can only propose an action for you to
        approve.
      </p>
      <InvestigateForm run={run} decideError={decide.error} />
      {list.isLoading ? <Loading /> : null}
      {list.error ? <ErrorState error={list.error} onRetry={list.refetch} /> : null}
      {!list.isLoading && !list.error && shown.length === 0 ? (
        <EmptyState title="No investigations yet." />
      ) : null}
      <ul className="flex flex-col gap-3 sm:max-w-2xl" aria-live="polite">
        {shown.map((/** @type {Record<string, any>} */ i) => (
          <Card
            key={i.id}
            item={i}
            deciding={decide.isPending}
            onDecide={(/** @type {string} */ id, /** @type {string} */ decision) =>
              decide.mutate({ id, decision })
            }
          />
        ))}
      </ul>
    </Page>
  );
}
