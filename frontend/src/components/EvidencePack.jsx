// Chargeback evidence pack (A4): the assistant drafts cited claims from this payment's records; the operator edits them, then exports.
// Nothing here is sent to a gateway: export returns markdown to download.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { ErrorText, Field, buttonClass, inputClass } from './ui.jsx';
import { route } from '../api/routes.js';

const REASONS = [
  ['general', 'General'],
  ['fraudulent', 'Fraudulent / unrecognised'],
  ['product_not_received', 'Product not received'],
  ['duplicate', 'Duplicate charge'],
  ['amount_incorrect', 'Amount incorrect'],
];

/** State and server calls of one pack: draft, edit and export. @param {string} paymentId */
function useEvidencePack(paymentId) {
  const [reason, setReason] = useState('general');
  const [pack, setPack] = useState(/** @type {any} */ (null));
  const [claims, setClaims] = useState(/** @type {{ text: string, cites: string[] }[]} */ ([]));
  const [markdown, setMarkdown] = useState('');
  const adopt = (/** @type {any} */ p) => {
    setPack(p);
    setClaims(p.claims.map((/** @type {any} */ c) => ({ text: c.text, cites: [...c.cites] })));
  };
  const draft = useMutation({
    mutationFn: () => mutate('/evidence-packs', { paymentId, reason }),
    onSuccess: (p) => {
      setMarkdown('');
      adopt(p);
    },
  });
  const save = useMutation({
    mutationFn: () =>
      mutate(route('/evidence-packs/{id}', { id: pack.id }), { claims }, { method: 'PATCH' }),
    onSuccess: adopt,
  });
  const exportPack = useMutation({
    mutationFn: async () => {
      await mutate(route('/evidence-packs/{id}', { id: pack.id }), { claims }, { method: 'PATCH' });
      return mutate(route('/evidence-packs/{id}/export', { id: pack.id }));
    },
    onSuccess: (p) => {
      adopt(p);
      setMarkdown(p.markdown);
    },
  });
  return { reason, setReason, pack, claims, setClaims, markdown, draft, save, exportPack };
}

/**
 * @param {{ claims: { text: string, cites: string[] }[], setClaims: (c: { text: string, cites: string[] }[]) => void, frozen: boolean }}
 * props
 */
function ClaimList({ claims, setClaims, frozen }) {
  return (
    <ol className="space-y-3">
      {claims.map((c, i) => (
        <li key={i} className="rounded bg-surface p-3 shadow">
          <Field label={`Claim ${i + 1}`}>
            {(p) => (
              <textarea
                {...p}
                className={`${inputClass} w-full`}
                rows={2}
                maxLength={600}
                readOnly={frozen}
                value={c.text}
                onChange={(e) =>
                  setClaims(claims.map((x, j) => (j === i ? { ...x, text: e.target.value } : x)))
                }
              />
            )}
          </Field>
          <p className="mt-1 break-all text-xs text-muted">
            Cites: {c.cites.map((id) => id.slice(-8)).join(', ')}
          </p>
          {!frozen && (
            <button
              className="mt-1 min-h-6 min-w-6 px-1 text-sm underline"
              aria-label={`Remove claim ${i + 1}`}
              onClick={() => setClaims(claims.filter((_, j) => j !== i))}
            >
              Remove
            </button>
          )}
        </li>
      ))}
    </ol>
  );
}

/** @param {{ markdown: string, paymentId: string }} props */
function ExportedMarkdown({ markdown, paymentId }) {
  const download = `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}`;
  return (
    <div className="mt-3">
      <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-surface p-3 text-xs shadow">
        {markdown}
      </pre>
      <a
        className="mt-2 inline-block underline"
        href={download}
        download={`evidence-${paymentId}.md`}
      >
        Download markdown
      </a>
    </div>
  );
}

/**
 * The drafted claims with their actions.
 * @param
 * {{ pack: any, claims: { text: string, cites: string[] }[], setClaims: (c: { text: string, cites: string[] }[]) => void,
 *     frozen: boolean, save: { isPending: boolean, mutate: () => void }, exportPack: { isPending: boolean, mutate: () => void } }}
 * props
 */
function PackEditor({ pack, claims, setClaims, frozen, save, exportPack }) {
  return (
    <div className="space-y-3">
      {pack.dropped > 0 && (
        <p role="status" className="text-sm text-warn">
          {pack.dropped} drafted claims were dropped because they cited nothing in this
          payment&apos;s records.
        </p>
      )}
      {claims.length === 0 && <p className="text-sm text-muted">No claims left.</p>}
      <ClaimList claims={claims} setClaims={setClaims} frozen={frozen} />
      {!frozen && (
        <div className="flex gap-2">
          <button className={buttonClass} disabled={save.isPending} onClick={() => save.mutate()}>
            Save edits
          </button>
          <button
            className={buttonClass}
            disabled={exportPack.isPending || claims.length === 0}
            onClick={() => exportPack.mutate()}
          >
            Export
          </button>
        </div>
      )}
    </div>
  );
}

/** @param {{ paymentId: string }} props */
export function EvidencePack({ paymentId }) {
  const { reason, setReason, pack, claims, setClaims, markdown, draft, save, exportPack } =
    useEvidencePack(paymentId);
  const frozen = pack?.status === 'exported';
  // A plain div, not <section aria-labelledby>: that landmark crashed Firefox's accessibility engine under axe (D57).
  return (
    <div className="mt-6">
      <h2 className="mb-2 font-medium">Chargeback evidence</h2>
      <p className="mb-3 text-sm text-muted">
        The assistant drafts claims from this payment&apos;s records only. Every claim cites the
        records it relies on; claims that cite anything else are dropped. Review and edit before you
        export.
      </p>
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field label="Dispute reason">
          {(p) => (
            <select
              {...p}
              className={inputClass}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
            >
              {REASONS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          )}
        </Field>
        <button className={buttonClass} disabled={draft.isPending} onClick={() => draft.mutate()}>
          {draft.isPending ? 'Drafting…' : 'Draft evidence pack'}
        </button>
      </div>
      <ErrorText error={draft.error ?? save.error ?? exportPack.error} />
      {pack && <PackEditor pack={pack} {...{ claims, setClaims, frozen, save, exportPack }} />}
      {markdown && <ExportedMarkdown markdown={markdown} paymentId={paymentId} />}
    </div>
  );
}
