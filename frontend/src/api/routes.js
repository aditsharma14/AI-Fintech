// Builds API paths from a template and its parameters, each checked against the pattern the OpenAPI document gives it, and reads typed
// answers.
import { PATH_PARAMS } from './routes.generated.js';
import { api } from './client.js';

/** @typedef {import('./types.generated.d.ts').Answers} Answers */

/**
 * `route('/payments/{id}', { id })`: the path with every parameter encoded; a parameter that does not match its schema is refused, so a
 * stray id can never reach another route.
 * @param {string} template @param {Record<string, string | undefined>} [params]
 */
export function route(template, params = {}) {
  const patterns =
    /** @type {Record<string, Record<string, string>>} */ (PATH_PARAMS)[template] ?? {};
  return template.replace(/\{(\w+)\}/g, (_, name) => {
    const value = params[name];
    const pattern = patterns[name];
    if (typeof value !== 'string' || (pattern && !new RegExp(pattern).test(value)))
      throw new Error(`"${name}" is not a valid value for ${template}`);
    return encodeURIComponent(value);
  });
}

/**
 * A GET whose answer is typed from the OpenAPI document.
 * @template {keyof Answers & `GET ${string}`} K
 * @param {K} key "GET /payments/{id}"
 * @param {Record<string, string | undefined>} [params]
 * @param {string} [query] already encoded, without the "?"
 * @returns {Promise<Answers[K]>}
 */
export const read = (key, params, query) =>
  api(route(key.slice(4), params) + (query ? `?${query}` : ''));
