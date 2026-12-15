// The merchant filter of the payment change stream is the tenant boundary: it must be present whatever resume option is given.
import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { Payment } from '../src/models/payment.js';
import { watchStatusChanges } from '../src/repositories/paymentRepo.js';

afterEach(() => vi.restoreAllMocks());

/** Calls watchStatusChanges with Payment.watch stubbed, and returns the arguments it passed. */
function watchArgs(
  /** @type {unknown} */ resumeAfter,
  /** @type {any} */ startAt,
  merchantId = '6b2149850000000000000001',
) {
  const spy = vi.spyOn(Payment, 'watch').mockReturnValue(/** @type {any} */ ({}));
  watchStatusChanges(merchantId, resumeAfter, startAt);
  const [pipeline, options] = /** @type {[any[], any]} */ (spy.mock.calls.at(-1));
  return { pipeline, options };
}

describe('watchStatusChanges', () => {
  /** @type {Array<[string, unknown, any]>} */
  const cases = [
    ['no resume option', undefined, undefined],
    ['a resume token', { _data: 'abc' }, undefined],
    ["another merchant's resume token", { _data: '826B2149850000000E2B04' }, undefined],
    ['a start time', undefined, { t: 1, i: 1 }],
    ['a token and a start time', { _data: 'abc' }, { t: 1, i: 1 }],
  ];
  it.each(cases)('puts the caller merchantId in $match with %s', (_name, token, at) => {
    const { pipeline } = watchArgs(token, at);
    const match = pipeline[0].$match;
    expect(String(match['fullDocument.merchantId'])).toBe('6b2149850000000000000001');
    expect(match['fullDocument.merchantId']).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(pipeline).toHaveLength(1);
  });

  it('uses the resume token as given and never a start time alongside it', () => {
    const { options } = watchArgs({ _data: 'abc' }, { t: 1, i: 1 });
    expect(options.resumeAfter).toEqual({ _data: 'abc' });
    expect(options.startAtOperationTime).toBeUndefined();
  });

  it('scopes each call to its own merchant', () => {
    const a = watchArgs(undefined, undefined, '6b2149850000000000000001').pipeline[0].$match;
    const b = watchArgs(undefined, undefined, '6b2149850000000000000002').pipeline[0].$match;
    expect(String(a['fullDocument.merchantId'])).not.toBe(String(b['fullDocument.merchantId']));
  });
});
