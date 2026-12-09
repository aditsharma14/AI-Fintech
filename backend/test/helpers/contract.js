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

/**
 * @param {string} method HTTP method @param {string} url full request URL
 * @param {{ status: number, body: unknown, headers: Record<string, string> }} res
 * @returns {Promise<{ operationId: string } | { error: string } | null>} null when the request is outside the documented API
 */
export async function checkResponse(method, url, res) {
  const { spec, templates } = await (loaded ??= context());
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith('/api/v1/') || method === 'OPTIONS' || method === 'HEAD') return null; // preflight and HEAD are not API operations
  const rel = pathname.slice('/api/v1'.length);
  if (rel === '/docs' || rel.startsWith('/docs.') || rel === '/openapi.json') return null;
  const hit = templates.find((t) => t.regex.test(rel) && spec.paths[t.path][method.toLowerCase()]);
  if (!hit)
    return res.status === 404 || res.status === 405
      ? null
      : { error: `${method} ${rel} is not in the OpenAPI document (status ${res.status})` };
  const op = spec.paths[hit.path][method.toLowerCase()];
  const declared = op.responses[String(res.status)] ?? op.responses.default;
  const schema = declared.content?.['application/json']?.schema;
  if (!schema)
    return {
      error: `${method} ${hit.path}: status ${res.status} has no JSON response in the document`,
    };
  const key = `${op.operationId}:${op.responses[String(res.status)] ? res.status : 'default'}`;
  const validate = compiled.get(key) ?? ajv.compile(schema);
  compiled.set(key, validate);
  if (validate(res.body)) return { operationId: op.operationId };
  const detail = (validate.errors ?? [])
    .slice(0, 4)
    .map((/** @type {import('ajv').ErrorObject} */ e) => `${e.instancePath || '/'} ${e.message}`)
    .join('; ');
  return {
    error: `${method} ${hit.path} -> ${res.status} does not match the OpenAPI response: ${detail}`,
  };
}
