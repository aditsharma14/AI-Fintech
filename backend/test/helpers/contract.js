// Contract check: validates a supertest response against the generated OpenAPI document (B3), shared by the setup file and tests.
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

/** The document and its path matchers are built on first use, after the test file's own mocks are registered (importing the app graph from a setup file would bypass vi.mock). */
async function context() {
  const { buildSpec } = await import('../../src/openapi/spec.js');
  const spec = /** @type {{ paths: Record<string, Record<string, any>> }} */ (
    /** @type {unknown} */ (buildSpec())
  );
  const templates = Object.keys(spec.paths)
    .map((path) => ({
      path,
      params: (path.match(/\{/g) ?? []).length,
      regex: new RegExp(`^${path.replace(/\{[^}]+\}/g, '[^/]+')}$`),
    }))
    .sort((a, b) => a.params - b.params); // literal paths win over parameterised ones
  return { spec, templates };
}
/** @type {ReturnType<typeof context> | undefined} */
let loaded;
const Ajv = /** @type {any} */ (Ajv2020).default ?? Ajv2020; // CJS default interop
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats.default ? addFormats.default(ajv) : /** @type {any} */ (addFormats)(ajv);

/** @type {Map<string, import('ajv').ValidateFunction>} */
/** @type {Map<string, import('ajv').ValidateFunction>} */
const compiled = new Map();

/** @param {string} rel path below /api/v1 @param {string} method */
const isOutsideApi = (rel, method) =>
  method === 'OPTIONS' || // preflight and HEAD are not API operations
  method === 'HEAD' ||
  rel === '/docs' ||
  rel.startsWith('/docs.') ||
  rel === '/openapi.json';

/** @param {any} op @param {number} status @param {string} where @returns {{ error: string } | { validate: import('ajv').ValidateFunction, key: string }} */
function validatorFor(op, status, where) {
  const declared = op.responses[String(status)] ?? op.responses.default;
  const schema = declared.content?.['application/json']?.schema;
  if (!schema) return { error: `${where}: status ${status} has no JSON response in the document` };
  const key = `${op.operationId}:${op.responses[String(status)] ? status : 'default'}`;
  const validate = compiled.get(key) ?? ajv.compile(schema);
  compiled.set(key, validate);
  return { validate, key };
}

/** @param {import('ajv').ValidateFunction} validate */
const describeErrors = (validate) =>
  (validate.errors ?? [])
    .slice(0, 4)
    .map((/** @type {import('ajv').ErrorObject} */ e) => `${e.instancePath || '/'} ${e.message}`)
    .join('; ');

/**
 * @param {string} method HTTP method @param {string} url full request URL
 * @param {{ status: number, body: unknown, headers: Record<string, string> }} res
 * @returns {Promise<{ operationId: string } | { error: string } | null>} null when the request is outside the documented API
 */
export async function checkResponse(method, url, res) {
  const { spec, templates } = await (loaded ??= context());
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith('/api/v1/')) return null;
  const rel = pathname.slice('/api/v1'.length);
  if (isOutsideApi(rel, method)) return null;
  const hit = templates.find((t) => t.regex.test(rel) && spec.paths[t.path][method.toLowerCase()]);
  if (!hit)
    return res.status === 404 || res.status === 405
      ? null
      : { error: `${method} ${rel} is not in the OpenAPI document (status ${res.status})` };
  const op = spec.paths[hit.path][method.toLowerCase()];
  const found = validatorFor(op, res.status, `${method} ${hit.path}`);
  if ('error' in found) return found;
  if (found.validate(res.body)) return { operationId: op.operationId };
  return {
    error: `${method} ${hit.path} -> ${res.status} does not match the OpenAPI response: ${describeErrors(found.validate)}`,
  };
}
