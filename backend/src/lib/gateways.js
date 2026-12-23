// The set of supported payment gateways, shared by validation, services and the mock gateways.
export const GATEWAYS = /** @type {const} */ (['swiftpay', 'flakypay', 'upislow', 'razorpay']);

/** @typedef {typeof GATEWAYS[number]} Gateway */
