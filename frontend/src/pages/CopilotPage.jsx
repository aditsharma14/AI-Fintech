// Ops Copilot: ask a question about the runbooks and docs; every sentence of the answer shows the chunk ids it relies on.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { ErrorText, Field, Page, buttonClass, inputClass } from '../components/ui.jsx';

export function CopilotPage() {
  const [question, setQuestion] = useState('');
  const ask = useMutation({ mutationFn: (q) => mutate('/copilot/ask', { question: q }) });
  const answer = ask.data;
  return (
    <Page title="Ops Copilot">
      <p className="mb-3 text-sm text-slate-600">
        Answers come only from the runbook, failure modes, decisions, ledger postings, state machine
        and threat model, and cite them. It cannot see your payments and cannot change anything.
      </p>
      <form
        className="flex flex-col gap-2 sm:max-w-2xl"
        onSubmit={(e) => {
          e.preventDefault();
          if (question.trim().length >= 3) ask.mutate(question.trim());
        }}
      >
        <Field label="Question">
          {(props) => (
            <textarea
              {...props}
              className={inputClass}
              rows={3}
              maxLength={500}
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
          )}
        </Field>
        <button
          type="submit"
          className={buttonClass}
          disabled={ask.isPending || question.trim().length < 3}
        >
          {ask.isPending ? 'Asking…' : 'Ask'}
        </button>
      </form>
      <div className="mt-4 sm:max-w-2xl" aria-live="polite">
        {ask.error ? <ErrorText error={ask.error} /> : null}
        {answer && !answer.answerable ? (
          <p className="rounded border border-slate-300 bg-slate-50 p-3 text-sm">{answer.answer}</p>
        ) : null}
        {answer?.answerable ? (
          <ul className="flex flex-col gap-3">
            {answer.sentences.map((s, i) => (
              <li key={i} className="rounded border border-slate-200 bg-white p-3 text-sm">
                <p>{s.text}</p>
                <p className="mt-1 flex flex-wrap gap-1 text-xs text-slate-600">
                  {s.cites.map((c) => (
                    <code key={c} className="rounded bg-slate-100 px-1.5 py-0.5">
                      {c}
                    </code>
                  ))}
                </p>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Page>
  );
}
