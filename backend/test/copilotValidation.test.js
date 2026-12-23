// Found by Schemathesis (seed 97147717815173231578717644993450210695): a question the AI service rejects must be a 400 here, never a 503.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { createApp } from '../src/app.js';
import { fakeGateway } from './helpers/fakeGateway.js';

/** The AI service's own rule (ai/app.py): Python strip(), then 3 to 500 characters counted as code points. */
// eslint-disable-next-line no-control-regex -- the control characters are the point: Python's strip() removes them
const PY_WHITESPACE_EDGES = /^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g;
const pythonStrip = (/** @type {string} */ s) => s.replace(PY_WHITESPACE_EDGES, '');
const aiAccepts = (/** @type {string} */ q) => {
  const n = [...pythonStrip(q)].length;
  return n >= 3 && n <= 500;
};

/** @type {import('../src/config.js').Config} */
let config;
beforeAll(async () => {
  ({ config } = await startTestApp());
});
afterAll(stopTestApp);

describe('the question limits agree with the AI service', () => {
  it.each([
    ['a control character that Python strips', '00\u001f'],
    ['a NEL that Python strips', '\u0085ab\u0085'],
    ['two emoji (2 code points, 4 UTF-16 units)', '😀😀'],
    ['only separators', '\u001f\u001f\u001f'],
  ])('%s is refused with 400, and the AI is not asked', async (_name, question) => {
    let asked = 0;
    const app = createApp(config, {
      gatewayClient: fakeGateway(),
      aiClient: {
        score: async () => /** @type {any} */ (null),
        copilotAsk: async (q) => {
          asked++;
          return aiAccepts(q)
            ? { answerable: false, answer: '', sentences: [], retrieved: [], dropped: 0 }
            : null;
        },
      },
    });
    const m = await registerMerchant(app);
    const res = await request(app)
      .post('/api/v1/copilot/ask')
      .set({ Authorization: `Bearer ${m.token}` })
      .send({ question });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(asked).toBe(0);
  });

  it('still accepts a normal question, including three emoji', async () => {
    const app = createApp(config, {
      gatewayClient: fakeGateway(),
      aiClient: {
        score: async () => /** @type {any} */ (null),
        copilotAsk: async (q) =>
          aiAccepts(q)
            ? { answerable: false, answer: '', sentences: [], retrieved: [], dropped: 0 }
            : null,
      },
    });
    const m = await registerMerchant(app);
    for (const question of ['why is my refund stuck?', '😀😀😀']) {
      const res = await request(app)
        .post('/api/v1/copilot/ask')
        .set({ Authorization: `Bearer ${m.token}` })
        .send({ question });
      expect(res.status).toBe(200);
    }
  });
});
