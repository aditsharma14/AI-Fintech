// How each simulated gateway behaves; numbers live here so tests can reason about them.

/**
 * @typedef {{
 *   successRate: number,
 *   createFailureRate: number,
 *   createTimeoutRate: number,
 *   completion: 'immediate' | 'slow',
 * }} Personality
 */

/** @type {Record<string, Personality>} */
export const PERSONALITIES = {
  // Fast and reliable.
  swiftpay: {
    successRate: 0.97,
    createFailureRate: 0,
    createTimeoutRate: 0,
    completion: 'immediate',
  },
  // Unreliable: random 5xx and hangs on create, 80% success.
  flakypay: {
    successRate: 0.8,
    createFailureRate: 0.1,
    createTimeoutRate: 0.05,
    completion: 'immediate',
  },
  // UPI-like: stays pending 5-60s after Pay, sometimes never completes.
  upislow: { successRate: 0.9, createFailureRate: 0, createTimeoutRate: 0, completion: 'slow' },
};

export const UPI_NEVER_COMPLETES_RATE = 0.1;
