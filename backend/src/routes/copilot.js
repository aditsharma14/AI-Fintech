// Ops Copilot: forwards a question (never merchant data) to the AI service and returns the answer with citations Express re-validated.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { AppError } from '../lib/errors.js';
import { getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { idempotent } from '../middleware/idempotency.js';
import { validate } from '../middleware/validate.js';

/**
 * The AI service strips with Python's str.strip(), which also removes \x1c-\x1f and NEL; JavaScript's trim() does not. Measure the same
 * way, so what we accept it accepts.
 */
// eslint-disable-next-line no-control-regex -- the control characters are the point: Python's strip() removes them
const PY_WHITESPACE_EDGES = /^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g;
const pythonStripped = (/** @type {string} */ s) => s.replace(PY_WHITESPACE_EDGES, '');

export const askSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(3)
      .max(500)
      .refine((q) => [...pythonStripped(q)].length >= 3, 'Must be at least 3 characters'),
  })
  .strict();

/** @param {import('../config.js').Config} config @param {import('../lib/aiClient.js').AiClient} aiClient */
export function createCopilotRouter(config, aiClient) {
  const router = Router();
  router.use(authenticate(config));
  router.post(
    '/ask',
    requirePermission('ledger:read'),
    idempotent(),
    validate('body', askSchema),
    async (req, res) => {
      const { question } = /** @type {z.infer<typeof askSchema>} */ (getValidated(req, 'body'));
      const answer = (await aiClient.copilotAsk?.(question)) ?? null;
      if (!answer)
        throw new AppError(503, 'COPILOT_UNAVAILABLE', 'The assistant is unavailable right now');
      res.json(ok(answer));
    },
  );
  return router;
}
