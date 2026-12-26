// Test checkout: creates an order and a payment on a chosen gateway, then opens the mock hosted checkout.
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { rupeesToPaise } from '../lib/money.js';
import { ErrorText, Field, Page, buttonClass, inputClass } from '../components/ui.jsx';
import { route } from '../api/routes.js';

const schema = z.object({
  amount: z
    .string()
    .refine((v) => rupeesToPaise(v) !== null, 'Enter a valid amount like 499 or 499.50'),
  gateway: z.enum(['swiftpay', 'flakypay', 'upislow']),
});

/** @typedef {{ amount: string, gateway: 'swiftpay' | 'flakypay' | 'upislow' }} CheckoutValues */

/** Creates the order, then the payment on it, then opens the checkout in a new tab. */
function useCheckoutPayment() {
  return useMutation({
    mutationFn: async (/** @type {CheckoutValues} */ v) => {
      const order = await mutate('/orders', { amount: rupeesToPaise(v.amount) });
      return mutate(route('/orders/{id}/payments', { id: order.id }), { gateway: v.gateway });
    },
    onSuccess: (payment) => window.open(payment.checkoutUrl, '_blank', 'noopener'),
  });
}

/** @param {{ register: any, error: string | undefined }} props */
function CheckoutFields({ register, error }) {
  return (
    <>
      <Field label="Amount (₹)" hint="Rupees, for example 499 or 499.50" error={error}>
        {(p) => <input {...p} inputMode="decimal" className={inputClass} {...register('amount')} />}
      </Field>
      <Field label="Gateway">
        {(p) => (
          <select {...p} className={inputClass} {...register('gateway')}>
            <option>swiftpay</option>
            <option>flakypay</option>
            <option>upislow</option>
          </select>
        )}
      </Field>
    </>
  );
}

export function TestCheckoutPage() {
  const { canWrite } = useAuth();
  const { register, handleSubmit, formState } = useForm({
    resolver: zodResolver(schema),
    defaultValues: /** @type {CheckoutValues} */ ({
      amount: '499',
      gateway: 'swiftpay',
    }),
  });
  const pay = useCheckoutPayment();
  if (!canWrite) return <p>Your role cannot create payments.</p>;
  return (
    <Page title="Test checkout">
      <form onSubmit={handleSubmit((v) => pay.mutate(v))} className="max-w-sm space-y-3">
        <CheckoutFields register={register} error={formState.errors.amount?.message} />
        <button className={buttonClass} disabled={pay.isPending}>
          Create order and open checkout
        </button>
        <ErrorText error={pay.error} />
        {pay.isSuccess && (
          <p role="status" className="text-sm text-ok">
            Payment created: {pay.data.status}. Checkout opened in a new tab.
          </p>
        )}
      </form>
    </Page>
  );
}
