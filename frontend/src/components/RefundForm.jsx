// Refund form: validates in rupees, converts to integer paise by string parsing, sends one Idempotency-Key per attempt.
import { useRef } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { formatPaise, rupeesToPaise } from '../lib/money.js';
import { ErrorText, Field, buttonClass, inputClass } from './ui.jsx';
import { route } from '../api/routes.js';

/** @param {number} refundablePaise */
const makeSchema = (refundablePaise) =>
  z.object({
    amount: z
      .string()
      .trim()
      .refine(
        (v) => v === '' || rupeesToPaise(v) !== null,
        'Enter a valid amount like 499 or 499.50',
      )
      .refine(
        (v) => v === '' || (rupeesToPaise(v) ?? 0) <= refundablePaise,
        `Cannot exceed ${formatPaise(refundablePaise)}`,
      ),
    reason: z.string().max(200, 'Max 200 characters'),
  });

/** The confirmation that stays after the form is gone. */
function Accepted() {
  return (
    <p role="status" className="text-sm text-ok">
      Refund accepted, waiting for the gateway.
    </p>
  );
}

/**
 * The refund request: one key per logical refund (a double click or network retry reuses it, so the API refunds only once).
 * @param {{ id: string }} payment @param {(() => void) | undefined} onDone
 */
function useRefundRequest(payment, onDone) {
  const queryClient = useQueryClient();
  const keyRef = useRef(crypto.randomUUID());
  return useMutation({
    mutationFn: (/** @type {{ amount: string, reason: string }} */ values) =>
      mutate(
        route('/payments/{id}/refunds', { id: payment.id }),
        {
          ...(values.amount ? { amount: rupeesToPaise(values.amount) } : {}),
          ...(values.reason ? { reason: values.reason } : {}),
        },
        { key: keyRef.current },
      ),
    onSuccess: () => {
      keyRef.current = crypto.randomUUID();
      queryClient.invalidateQueries({ queryKey: ['payment', payment.id] });
      onDone?.();
    },
  });
}

/**
 * @param {{ payment: { id: string, refundableAmount: number }, onDone?: () => void }} props `refundableAmount` is the server's figure:
 * refunds in flight and disputes are already taken out.
 */
export function RefundForm({ payment, onDone }) {
  const refundable = payment.refundableAmount;
  const { register, handleSubmit, formState } = useForm({
    resolver: zodResolver(makeSchema(refundable)),
    defaultValues: { amount: '', reason: '' },
  });
  const refund = useRefundRequest(payment, onDone);

  // After an accepted refund the reservation can use up everything that was left; the confirmation must not vanish with the form.
  if (refundable <= 0)
    return (
      <div className="space-y-2">
        {refund.isSuccess && <Accepted />}
        <p className="text-sm text-muted">Nothing left to refund.</p>
      </div>
    );
  return (
    <form
      onSubmit={handleSubmit((v) => refund.mutate(v))}
      className="space-y-2"
      aria-label="Refund"
    >
      <Field
        label={`Amount (₹), blank for full ${formatPaise(refundable)}`}
        error={formState.errors.amount?.message}
      >
        {(p) => <input {...p} inputMode="decimal" className={inputClass} {...register('amount')} />}
      </Field>
      <Field label="Reason" error={formState.errors.reason?.message}>
        {(p) => <input {...p} className={inputClass} {...register('reason')} />}
      </Field>
      <button type="submit" className={buttonClass} disabled={refund.isPending}>
        {refund.isPending ? 'Refunding…' : 'Refund'}
      </button>
      <ErrorText error={refund.error} />
      {refund.isSuccess && <Accepted />}
    </form>
  );
}
