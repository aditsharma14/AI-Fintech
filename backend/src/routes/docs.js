// API docs: the OpenAPI document as JSON, plus an HTML page rendered from it. The page's one inline style and script carry a
// per-request nonce (lib/csp.js), so the policy needs no 'unsafe-inline'.
import { Router } from 'express';
import { cspFor, newNonce } from '../lib/csp.js';
import { buildSpec } from '../openapi/spec.js';

const CSS = `body{font-family:system-ui,sans-serif;max-width:60rem;margin:2rem auto;padding:0 1rem;line-height:1.5}
h2{margin-top:2rem}details{border:1px solid #ccc;border-radius:6px;margin:.5rem 0;padding:.5rem 1rem}
summary{cursor:pointer}code,pre{background:#f4f4f4;border-radius:4px;padding:.1rem .3rem}pre{padding:.6rem;overflow:auto}
.m{display:inline-block;min-width:4rem;font-weight:700;text-transform:uppercase}`;

const esc = (/** @type {unknown} */ v) =>
  String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const SCRIPT = `document.getElementById('expand').addEventListener('click',function(){document.querySelectorAll('details').forEach(function(d){d.open=true})})`;

/**
 * @typedef {{ content: Record<string, { schema: unknown }> }} Response
 * @typedef
 *   {{ parameters?: Array<{ name: string, in: string, required?: boolean }>, requestBody?: Response, responses: Record<string, Response>,
 *     tags: string[], operationId: string, summary: string, description?: string }}
 *   Operation
 */

/** @param {ReturnType<typeof buildSpec>} spec @returns {(nonce: string) => string} */
function renderPage(spec) {
  /** @type {Record<string, string[]>} */
  const byTag = {};
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(
      /** @type {Record<string, Operation>} */ (/** @type {unknown} */ (ops)),
    )) {
      const params = (op.parameters ?? [])
        .map(
          (p) =>
            `<li><code>${esc(p.name)}</code> (${esc(p.in)}${p.required ? ', required' : ''})</li>`,
        )
        .join('');
      const body = op.requestBody
        ? `<p>Request body</p><pre>${esc(JSON.stringify(op.requestBody.content['application/json'].schema, null, 2))}</pre>`
        : '';
      const responses = Object.entries(op.responses)
        .map(
          ([code, r]) =>
            `<p>Response <code>${esc(code)}</code></p><pre>${esc(JSON.stringify(/** @type {Response} */ (r).content['application/json'].schema, null, 2))}</pre>`,
        )
        .join('');
      (byTag[op.tags[0]] ??= []).push(
        `<details id="${esc(op.operationId)}"><summary><span class="m">${esc(method)}</span> <code>${esc(path)}</code> ${esc(op.summary)} <small>${esc(op.operationId)}</small></summary>` +
          `${op.description ? `<p>${esc(op.description)}</p>` : ''}${params ? `<ul>${params}</ul>` : ''}${body}${responses}</details>`,
      );
    }
  }
  const sections = Object.entries(byTag)
    .map(([tag, items]) => `<h2>${esc(tag)}</h2>${items.join('')}`)
    .join('');
  return (nonce) =>
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(spec.info.title)}</title><style nonce="${nonce}">${CSS}</style></head><body><h1>${esc(spec.info.title)}</h1><p>${esc(spec.info.description)}</p><p><a href="/api/v1/openapi.json">openapi.json</a> · <button id="expand" type="button">Expand all</button></p>${sections}<script nonce="${nonce}">${SCRIPT}</script></body></html>`;
}

export function createDocsRouter() {
  const router = Router();
  const spec = buildSpec();
  const page = renderPage(spec);
  router.get('/openapi.json', (_req, res) => {
    res.json(spec);
  });
  router.get('/docs', (_req, res) => {
    const nonce = newNonce();
    res.set('Content-Security-Policy', cspFor(nonce)).type('html').send(page(nonce));
  });
  return router;
}
