// The fixed chart of accounts every merchant gets; one place so models, services and docs agree.

/** @type {ReadonlyArray<{code: string, type: 'asset'|'liability'|'expense', normalSide: 'debit'|'credit'}>} */
export const CHART = [
  { code: 'customer_clearing', type: 'liability', normalSide: 'credit' },
  { code: 'gateway_receivable', type: 'asset', normalSide: 'debit' },
  { code: 'merchant_balance', type: 'liability', normalSide: 'credit' },
  { code: 'fees_expense', type: 'expense', normalSide: 'debit' },
  { code: 'gst_on_fees', type: 'asset', normalSide: 'debit' },
  { code: 'refunds_payable', type: 'liability', normalSide: 'credit' },
  // Money held back while a cardholder dispute is open (D71).
  { code: 'disputes_held', type: 'liability', normalSide: 'credit' },
  // Cash the gateway has actually paid out to the merchant's settlement bank account (reconciliation, D29).
  { code: 'bank', type: 'asset', normalSide: 'debit' },
];

export const ACCOUNT_CODES = CHART.map((a) => a.code);
