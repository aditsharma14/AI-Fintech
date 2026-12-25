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

export function TestCheckoutPage() {
  const { canWrite } = useAuth();
  const { register, handleSubmit, formState } = useForm({
    resolver: zodResolver(schema),
    defaultValues:
      /** @type {{ amount: string, gateway: 'swiftpay' | 'flakypay' | 'upislow' }} */ ({
        amount: '499',
        gateway: 'swiftpay',
      }),
  });
  const pay = useMutation({
    mutationFn: async (
      /** @type {{ amount: string, gateway: 'swiftpay' | 'flakypay' | 'upislow' }} */ v,
    ) => {
      const order = await mutate('/orders', { amount: rupeesToPaise(v.amount) });
      return mutate(route('/orders/{id}/payments', { id: order.id }), { gateway: v.gateway });
    },
    onSuccess: (payment) => window.open(payment.checkoutUrl, '_blank', 'noopener'),
  });
  if (!canWrite) return <p>Your role cannot create payments.</p>;
  return (
    <Page title="Test checkout">
      <form onSubmit={handleSubmit((v) => pay.mutate(v))} className="max-w-sm space-y-3">
        <Field
          label="Amount (₹)"
          hint="Rupees, for example 499 or 499.50"
          error={formState.errors.amount?.message}
        >
          {(p) => (
            <input {...p} inputMode="decimal" className={inputClass} {...register('amount')} />
          )}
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
