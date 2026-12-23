// The set of supported payment gateways, shared by validation, services and the mock gateways.
export const GATEWAYS = /** @type {const} */ (['swiftpay', 'flakypay', 'upislow', 'razorpay']);

/** Gateways with a settlement-file source to reconcile against (Razorpay has none here, see docs/razorpay.md). */
export const RECONCILED_GATEWAYS = GATEWAYS.filter((g) => g !== 'razorpay');

/** @typedef {typeof GATEWAYS[number]} Gateway */
