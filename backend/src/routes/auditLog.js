// Admin audit log (owner only): who changed what, newest first.
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { paginationShape } from '../lib/pagination.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import * as auditService from '../services/auditService.js';

export const listSchema = z.object({ ...paginationShape }).strict();

/** @param {import('../config.js').Config} config */
export function createAuditLogRouter(config) {
  const router = Router();
  router.use(authenticate(config));
  router.get(
    '/',
    requirePermission('audit:read'),
    validate('query', listSchema),
    async (req, res) => {
      const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
      const { items, nextCursor } = await auditService.listAudit(getPrincipal(req).merchantId, q);
      res.json(ok(items, { nextCursor, limit: q.limit }));
    },
  );
  return router;
}
