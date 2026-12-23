// Gateway webhook route: raw body in (needed for the signature), envelope out. No user auth; the signature is the auth.
import { Router } from 'express';
import { ok } from '../lib/envelope.js';
import { badRequest } from '../lib/errors.js';
import { SIGNATURE_HEADER } from '../lib/webhookSignature.js';
import * as webhookService from '../services/webhookService.js';

/** @param {import('../config.js').Config} config */
export function createWebhooksRouter(config) {
  const router = Router();
  router.post('/:gateway', async (req, res) => {
    if (!Buffer.isBuffer(req.body)) throw badRequest('Expected a raw body', 'INVALID_WEBHOOK');
    const raw = req.body.toString('utf8');
    const result =
      req.params.gateway === 'razorpay'
        ? await webhookService.receiveRazorpay(
            config,
            raw,
            req.header('x-razorpay-signature'),
            req.header('x-razorpay-event-id'),
          )
        : await webhookService.receive(
            config,
            String(req.params.gateway),
            raw,
            req.header(SIGNATURE_HEADER),
          );
    // 200 even for duplicates: the gateway must stop retrying once we have the event.
    res.status(200).json(ok(result));
  });
  return router;
}
