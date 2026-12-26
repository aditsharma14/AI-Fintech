// Ops Copilot: ask a question about the runbooks and docs; every sentence of the answer shows the chunk ids it relies on.
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { ErrorText, Field, Page, buttonClass, inputClass } from '../components/ui.jsx';

/** The question box. @param {{ question: string, setQuestion: (q: string) => void, ask: any }} props */
function QuestionForm({ question, setQuestion, ask }) {
  return (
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
  );
}

/** One sentence of the answer with the chunk ids it relies on. @param {{ s: Record<string, any> }} props */
function Sentence({ s }) {
  return (
    <li className="rounded border border-line bg-surface p-3 text-sm">
      <p>{s.text}</p>
      <p className="mt-1 flex flex-wrap gap-1 text-xs text-muted">
        {s.cites.map((/** @type {string} */ c) => (
          <code key={c} className="rounded bg-subtle px-1.5 py-0.5">
            {c}
          </code>
        ))}
      </p>
    </li>
  );
}

/** The answer: the refusal text, or the cited sentences. @param {{ answer: any }} props */
function Answer({ answer }) {
  if (!answer) return null;
  if (!answer.answerable)
    return <p className="rounded border border-line bg-subtle p-3 text-sm">{answer.answer}</p>;
  return (
    <ul className="flex flex-col gap-3">
      {answer.sentences.map((/** @type {Record<string, any>} */ s, /** @type {number} */ i) => (
        <Sentence key={i} s={s} />
      ))}
    </ul>
  );
}

export function CopilotPage() {
  const [question, setQuestion] = useState('');
  const ask = useMutation({
    mutationFn: (/** @type {string} */ q) => mutate('/copilot/ask', { question: q }),
  });
  return (
    <Page title="Ops Copilot">
      <p className="mb-3 text-sm text-muted">
        Answers come only from the runbook, failure modes, decisions, ledger postings, state machine
        and threat model, and cite them. It cannot see your payments and cannot change anything.
      </p>
      <QuestionForm question={question} setQuestion={setQuestion} ask={ask} />
      <div className="mt-4 sm:max-w-2xl" aria-live="polite">
        {ask.error ? <ErrorText error={ask.error} /> : null}
        <Answer answer={ask.data} />
      </div>
    </Page>
  );
}
