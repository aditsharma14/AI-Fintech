// Path parameters are checked against the OpenAPI schema before a request is built.
import { describe, it, expect } from 'vitest';
import { route } from '../src/api/routes.js';

const ID = 'a'.repeat(24);

describe('route', () => {
  it('fills a parameter that matches its schema', () => {
    expect(route('/payments/{id}', { id: ID })).toBe(`/payments/${ID}`);
    expect(route('/orders/{id}/payments', { id: ID })).toBe(`/orders/${ID}/payments`);
  });
  it('refuses a parameter that is not an id, so it cannot reach another route', () => {
    expect(() => route('/payments/{id}', { id: '../api-keys' })).toThrow(/not a valid value/);
    expect(() => route('/payments/{id}', { id: `${ID}/refunds` })).toThrow();
    expect(() => route('/payments/{id}', {})).toThrow();
  });
});
