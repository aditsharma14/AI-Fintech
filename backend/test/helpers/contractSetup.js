// Vitest setup file: every supertest response in every test file is validated against the OpenAPI document (B3).
import SupertestTest from 'supertest/lib/test.js';

// `assert` is part of supertest's runtime API but missing from its typings.
const Test = /** @type {any} */ (SupertestTest);
import { checkResponse } from './contract.js';

const original = Test.prototype.assert;
Test.prototype.assert = function (
  /** @type {any} */ resError,
  /** @type {any} */ res,
  /** @type {any} */ fn,
) {
  return original.call(
    this,
    resError,
    res,
    (/** @type {Error | null} */ err, /** @type {any} */ r) => {
      let error = err;
      if (!error && r) {
        const result = checkResponse(this.method, this.url, r);
        if (result && 'error' in result) error = new Error(`contract: ${result.error}`);
      }
      if (fn) fn.call(this, error, r);
    },
  );
};
