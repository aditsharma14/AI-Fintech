// Refund form: validates in rupees, converts to integer paise by string parsing, sends one Idempotency-Key per attempt.
import { useRef } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { formatPaise, rupeesToPaise } from '../lib/money.js';
import { ErrorText, buttonClass, inputClass } from './ui.jsx';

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

/** @param {{ payment: { id: string, amount: number, refundedAmount: number, status: string }, refundPendingPaise?: number, onDone?: () => void }} props */
export function RefundForm({ payment, refundPendingPaise = 0, onDone }) {
  const refundable = payment.amount - payment.refundedAmount - refundPendingPaise;
  const queryClient = useQueryClient();
  // One key per logical refund: a double click or network retry reuses it, so the API refunds only once.
  const keyRef = useRef(crypto.randomUUID());
  const { register, handleSubmit, formState } = useForm({
    resolver: zodResolver(makeSchema(refundable)),
    defaultValues: { amount: '', reason: '' },
  });
  const refund = useMutation({
    mutationFn: (values) =>
      mutate(
        `/payments/${payment.id}/refunds`,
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

  if (refundable <= 0) return <p className="text-sm text-slate-600">Nothing left to refund.</p>;
  return (
    <form
      onSubmit={handleSubmit((v) => refund.mutate(v))}
      className="space-y-2"
      aria-label="Refund"
    >
      <div>
        <label htmlFor="refund-amount" className="block text-sm font-medium">
          Amount (₹), blank for full {formatPaise(refundable)}
        </label>
        <input
          id="refund-amount"
          inputMode="decimal"
          className={inputClass}
          {...register('amount')}
        />
        {formState.errors.amount && (
          <p role="alert" className="text-sm text-red-700">
            {formState.errors.amount.message}
          </p>
        )}
      </div>
      <div>
        <label htmlFor="refund-reason" className="block text-sm font-medium">
          Reason
        </label>
        <input id="refund-reason" className={inputClass} {...register('reason')} />
      </div>
      <button type="submit" className={buttonClass} disabled={refund.isPending}>
        {refund.isPending ? 'Refunding…' : 'Refund'}
      </button>
      <ErrorText error={refund.error} />
      {refund.isSuccess && (
        <p className="text-sm text-green-700">Refund accepted, waiting for the gateway.</p>
      )}
    </form>
  );
}
