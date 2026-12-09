// Observability: W3C trace context propagation (request -> logs -> gateway/AI calls -> outbox) and Prometheus /metrics.
import http from 'node:http';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { startTestApp, stopTestApp, registerMerchant } from './helpers/testApp.js';
import { fakeGateway } from './helpers/fakeGateway.js';
import { postWebhook, capturedEvent, pendingPayment } from './helpers/webhooks.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { createGatewayClient } from '../src/lib/gatewayClient.js';
import { createAiClient } from '../src/lib/aiClient.js';
import { currentTraceId, parseTraceparent, runWithTrace, traceHeaders } from '../src/lib/trace.js';
import { OutboxEvent } from '../src/models/outboxEvent.js';
import { Payment } from '../src/models/payment.js';

/** @type {import('express').Express} */
let app;
beforeAll(async () => {
  ({ app } = await startTestApp());
});
afterAll(stopTestApp);

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT = `00-${TRACE}-00f067aa0ba902b7-01`;

describe('trace context', () => {
  it('parses a valid traceparent and rejects malformed ones', () => {
    expect(parseTraceparent(PARENT)).toBe(TRACE);
    for (const bad of [
      '',
      'garbage',
      `00-${'0'.repeat(32)}-00f067aa0ba902b7-01`,
      `00-${TRACE}-0000000000000000-01`,
      `00-${TRACE.slice(1)}-00f067aa0ba902b7-01`,
    ])
      expect(parseTraceparent(bad)).toBeNull();
  });

  it('traceHeaders carries the current trace id (new span id) and is empty outside a trace', () => {
    expect(traceHeaders()).toEqual({});
    runWithTrace(TRACE, () => {
      expect(currentTraceId()).toBe(TRACE);
      expect(traceHeaders().traceparent).toMatch(new RegExp(`^00-${TRACE}-[0-9a-f]{16}-01$`));
    });
  });

  it('an incoming traceparent is continued and echoed; without one a new trace id is generated', async () => {
    const a = await request(app).get('/api/v1/health').set('traceparent', PARENT);
    expect(a.headers['x-trace-id']).toBe(TRACE);
    const b = await request(app).get('/api/v1/health');
    expect(b.headers['x-trace-id']).toMatch(/^[0-9a-f]{32}$/);
    expect(b.headers['x-trace-id']).not.toBe(TRACE);
  });

  it('outbound gateway and AI calls forward the trace', async () => {
    /** @type {string[]} */
    const seen = [];
    const server = http.createServer((req, res) => {
      seen.push(String(req.headers.traceparent));
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          gatewayPaymentId: 'g',
          checkoutUrl: 'x',
          riskScore: 0.1,
          decision: 'allow',
          topReasons: [],
        }),
      );
    });
    await new Promise((r) => server.listen(0, () => r(undefined)));
    const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
    const url = `http://127.0.0.1:${port}`;
    try {
      await runWithTrace(TRACE, async () => {
        await createGatewayClient({ MOCKGW_URL: url, GATEWAY_TIMEOUT_MS: 1000 }).createPayment({
          gateway: 'swiftpay',
          paymentId: 'p',
          amount: 1,
          currency: 'INR',
        });
        await createAiClient({ AI_URL: url, AI_INTERNAL_TOKEN: 't', AI_TIMEOUT_MS: 1000 }).score({
          amount: 1,
          currency: 'INR',
          gateway: 'swiftpay',
          hourOfDay: 1,
          attemptsLastHour: 0,
        });
      });
    } finally {
      server.close();
    }
    expect(seen).toHaveLength(2);
    for (const h of seen) expect(h).toContain(TRACE);
  });

  it('payments and outbox events remember the trace of the request that created them', async () => {
    const m = await registerMerchant(app);
    const order = await request(app)
      .post('/api/v1/orders')
      .set({ Authorization: `Bearer ${m.token}` })
      .send({ amount: 5000 });
    const res = await request(app)
      .post(`/api/v1/orders/${order.body.data.id}/payments`)
      .set({ Authorization: `Bearer ${m.token}` })
      .set('traceparent', PARENT)
      .send({ gateway: 'swiftpay' });
    expect((await Payment.findById(res.body.data.id))?.traceId).toBe(TRACE);
    const events = await OutboxEvent.find({ aggregateId: res.body.data.id });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.traceId === TRACE)).toBe(true);
  });
});

describe('/metrics', () => {
  const metrics = (/** @type {import('express').Express} */ a, token = '') =>
    request(a)
      .get('/metrics')
      .set(token ? { Authorization: `Bearer ${token}` } : {});

  it('exposes Prometheus text with payment, webhook, outbox, refund, recon and http series that reflect real activity', async () => {
    const m = await registerMerchant(app);
    const p = await pendingPayment(app, m.token, 12345);
    await postWebhook(app, 'swiftpay', capturedEvent(p));
    const res = await metrics(app);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    for (const name of [
      'aegis_payments_by_status',
      'aegis_webhook_events_by_status',
      'aegis_webhook_oldest_deferred_age_seconds',
      'aegis_outbox_events_by_status',
      'aegis_outbox_oldest_pending_age_seconds',
      'aegis_refunds_by_status',
      'aegis_recon_open_exceptions',
      'aegis_balance_unfolded_deltas',
      'aegis_gateway_command_oldest_open_age_seconds',
      'aegis_balance_oldest_unfolded_age_seconds',
      'aegis_txn_retries_total',
      'aegis_http_requests_total',
      'aegis_http_request_duration_seconds',
    ])
      expect(res.text).toContain(`# TYPE ${name}`);
    expect(res.text).toMatch(/aegis_http_request_duration_seconds_count\{[^}]*\} \d+/);
    const captured = res.text.match(
      /aegis_payments_by_status\{gateway="swiftpay",status="captured"\} (\d+)/,
    );
    expect(Number(captured?.[1])).toBeGreaterThanOrEqual(1);
    expect(res.text).toMatch(
      /aegis_http_requests_total\{method="POST",route="\/api\/v1\/webhooks\/:gateway",status="200"\} \d+/,
    );
  });

  it('requires the bearer token when METRICS_TOKEN is set', async () => {
    const guarded = createApp(loadConfig({ NODE_ENV: 'test', METRICS_TOKEN: 'scrape-me' }), {
      gatewayClient: fakeGateway(),
    });
    expect((await metrics(guarded)).status).toBe(401);
    expect((await metrics(guarded, 'wrong')).status).toBe(401);
    expect((await metrics(guarded, 'scrape-me')).status).toBe(200);
  });
});
