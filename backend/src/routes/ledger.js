// Ledger read routes: trial balance and entries (read-only; postings come from services).
import { Router } from 'express';
import { z } from 'zod';
import { ok } from '../lib/envelope.js';
import { getPrincipal, getValidated } from '../lib/requestContext.js';
import { authenticate, requirePermission } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { paginationShape } from '../lib/pagination.js';
import * as ledgerService from '../services/ledgerService.js';

export const listSchema = z.object(paginationShape).strict();

/** @param {import('../config.js').Config} config */
export function createLedgerRouter(config) {
  const router = Router();
  router.use(authenticate(config), requirePermission('ledger:read'));

  router.get('/balances', async (req, res) => {
    res.json(ok(await ledgerService.getBalances(getPrincipal(req).merchantId)));
  });

  router.get('/entries', validate('query', listSchema), async (req, res) => {
    const q = /** @type {z.infer<typeof listSchema>} */ (getValidated(req, 'query'));
    const { entries, nextCursor } = await ledgerService.listEntries(getPrincipal(req).merchantId, {
      limit: q.limit,
      before: q.cursor,
    });
    res.json(ok(entries, { nextCursor, limit: q.limit }));
  });
  return router;
}
