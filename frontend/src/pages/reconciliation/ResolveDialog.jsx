// The dialog a person answers a review in: the outcome, the figures to book when several were reported, and a note.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useSubmission } from '../../lib/submission.js';
import { mutate } from '../../api/client.js';
import { route } from '../../api/routes.js';
import { Dialog, Field, buttonClass, inputClass, ErrorText } from '../../components/ui.jsx';
import { OUTCOMES, OUTCOME_HELP } from './outcomes.js';
import { WhatItIs, labelOf, money } from './review.jsx';

/**
 * A select inside a Field.
 * @param {{ label: string, value: string, onChange: (v: string) => void, children: import('react').ReactNode }} props
 */
function Choice({ label, value, onChange, children }) {
  return (
    <Field label={label}>
      {(p) => (
        <select
          {...p}
          className={`${inputClass} w-full`}
          value={value}
          onChange={(e) => onChange(e.target.value)}
        >
          <option value="">Choose…</option>
          {children}
        </select>
      )}
    </Field>
  );
}

/**
 * The figures to choose from when the gateway reported several.
 * @param {{ reports: any[], value: string, onChange: (v: string) => void }} props
 */
function FigureChoice({ reports, value, onChange }) {
  return (
    <Choice label="Figures to book" value={value} onChange={onChange}>
      {reports.map((r, i) => (
        <option key={`${r.amount}:${r.currency}`} value={String(i)}>
          {r.amount === null ? 'no amount' : money(r.amount, r.currency)}
        </option>
      ))}
    </Choice>
  );
}

/** The answer a person is giving: what they chose, which figures, and why. @param {any} target */
function useAnswer(target) {
  const [note, setNote] = useState('');
  const [outcome, setOutcome] = useState('');
  const [figure, setFigure] = useState('');
  const choices = target ? OUTCOMES[target.reason] : undefined;
  const picks = outcome.startsWith('book') && target?.reports.length > 1;
  const ready = note.trim() !== '' && (!choices || outcome !== '') && (!picks || figure !== '');
  const body = () => ({
    note: note.trim(),
    ...(choices ? { outcome } : {}),
    // What the person saw: a review that gained a report since is refused, so old figures are never booked.
    seen: target.reports.length,
    ...(picks ? { figures: target.reports[Number(figure)] } : {}),
  });
  const clear = () => {
    setNote('');
    setOutcome('');
    setFigure('');
  };
  return {
    note,
    setNote,
    outcome,
    setOutcome,
    figure,
    setFigure,
    choices,
    picks,
    ready,
    body,
    clear,
  };
}

/**
 * The fields of the answer and its submit button.
 * @param {{ target: any, a: ReturnType<typeof useAnswer>, onSubmit: () => void, pending: boolean,
 *   error: { message?: string } | null }} props
 */
function AnswerForm({ target, a, onSubmit, pending, error }) {
  return (
    <form
      className="space-y-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {a.choices && (
        <Choice label="Outcome" value={a.outcome} onChange={a.setOutcome}>
          {a.choices.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Choice>
      )}
      {a.picks && <FigureChoice reports={target.reports} value={a.figure} onChange={a.setFigure} />}
      <Field label="Note">
        {(p) => (
          <textarea
            {...p}
            className={`${inputClass} w-full`}
            rows={3}
            maxLength={500}
            value={a.note}
            onChange={(e) => a.setNote(e.target.value)}
          />
        )}
      </Field>
      <button className={buttonClass} disabled={pending || !a.ready}>
        Resolve with note
      </button>
      <ErrorText error={error} />
    </form>
  );
}

/** @param {{ target: any, onClose: () => void, onDone: () => void, onStale: () => void }} props */
export function ResolveDialog({ target, onClose, onDone, onStale }) {
  const a = useAnswer(target);
  const sub = useSubmission();
  const resolve = useMutation({
    mutationFn: () => {
      const body = a.body();
      return mutate(route('/reconciliation/exceptions/{id}/resolve', { id: target.id }), body, {
        key: sub.keyFor({ id: target.id, ...body }),
      });
    },
    onSettled: (_d, err) => {
      sub.finish(!err);
      if (err) onStale();
    },
    onSuccess: () => {
      a.clear();
      onDone();
    },
  });
  return (
    <Dialog
      open={target !== null}
      title={target ? `Resolve ${labelOf(target)}` : 'Resolve exception'}
      onClose={onClose}
    >
      <p className="mb-2 text-sm">Say why this is closed. The note stays on the record.</p>
      <WhatItIs target={target} />
      {a.choices && <p className="mb-2 text-sm">{OUTCOME_HELP[target.reason]}</p>}
      <AnswerForm
        target={target}
        a={a}
        pending={resolve.isPending}
        error={resolve.error}
        onSubmit={() => a.ready && sub.start() && resolve.mutate()}
      />
    </Dialog>
  );
}
