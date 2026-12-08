// Test checkout: creates an order and a payment on a chosen gateway, then opens the mock hosted checkout.
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useMutation } from '@tanstack/react-query';
import { mutate } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { rupeesToPaise } from '../lib/money.js';
import { ErrorText, Page, buttonClass, inputClass } from '../components/ui.jsx';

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
    defaultValues: { amount: '499', gateway: 'swiftpay' },
  });
  const pay = useMutation({
    mutationFn: async (v) => {
      const order = await mutate('/orders', { amount: rupeesToPaise(v.amount) });
      return mutate(`/orders/${order.id}/payments`, { gateway: v.gateway });
    },
    onSuccess: (payment) => window.open(payment.checkoutUrl, '_blank', 'noopener'),
  });
  if (!canWrite) return <p>Your role cannot create payments.</p>;
  return (
    <Page title="Test checkout">
      <form onSubmit={handleSubmit((v) => pay.mutate(v))} className="max-w-sm space-y-3">
        <div>
          <label htmlFor="amount" className="block text-sm font-medium">
            Amount (₹)
          </label>
          <input id="amount" className={inputClass} {...register('amount')} />
          {formState.errors.amount && (
            <p role="alert" className="text-sm text-red-700">
              {formState.errors.amount.message}
            </p>
          )}
        </div>
        <div>
          <label htmlFor="gateway" className="block text-sm font-medium">
            Gateway
          </label>
          <select id="gateway" className={inputClass} {...register('gateway')}>
            <option>swiftpay</option>
            <option>flakypay</option>
            <option>upislow</option>
          </select>
        </div>
        <button className={buttonClass} disabled={pay.isPending}>
          Create order and open checkout
        </button>
        <ErrorText error={pay.error} />
        {pay.isSuccess && (
          <p className="text-sm text-green-700">
            Payment created: {pay.data.status}. Checkout opened in a new tab.
          </p>
        )}
      </form>
    </Page>
  );
}
