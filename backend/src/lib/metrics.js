// Minimal Prometheus text exposition: in-process HTTP series plus gauges collected from the database on every scrape.

const BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

/** @param {Record<string, string>} labels */
const fmtLabels = (labels) => {
  const parts = Object.entries(labels).map(
    ([k, v]) =>
      `${k}="${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`,
  );
  return parts.length ? `{${parts.join(',')}}` : '';
};

/** @type {Map<string, number>} */
const httpCounts = new Map();
/** @type {Map<string, { buckets: number[], sum: number, count: number }>} */
const httpDurations = new Map();

/**
 * Records one finished request; route is the matched template, never the raw URL (bounded cardinality).
 * @param {string} method
 * @param {string} route
 * @param {number} status
 * @param {number} seconds
 */
export function observeHttp(method, route, status, seconds) {
  const key = JSON.stringify({ method, route, status: String(status) });
  httpCounts.set(key, (httpCounts.get(key) ?? 0) + 1);
  const dKey = JSON.stringify({ method, route });
  const d = httpDurations.get(dKey) ?? { buckets: BUCKETS.map(() => 0), sum: 0, count: 0 };
  BUCKETS.forEach((b, i) => {
    if (seconds <= b) d.buckets[i] += 1;
  });
  d.sum += seconds;
  d.count += 1;
  httpDurations.set(dKey, d);
}

/** @type {Map<string, { name: string, labels: Record<string, string>, value: number }>} */
const counters = new Map();
const COUNTER_HELP = {
  aegis_txn_attempts_total:
    'Mongo transaction attempts by name (an attempt after the first is a retry).',
  aegis_txn_retries_total:
    'Mongo transaction retries after a transient error such as a write conflict, by name.',
  aegis_webhook_signature_rejected_total:
    'Inbound gateway webhooks rejected by signature or clock-skew checks, by gateway and reason.',
};

/**
 * In-process counter; each API/worker process exposes only its own (Prometheus sums them).
 * @param {string} name
 * @param {Record<string, string>} labels
 */
export function incCounter(name, labels, by = 1) {
  const key = name + JSON.stringify(labels);
  const c = counters.get(key) ?? { name, labels, value: 0 };
  c.value += by;
  counters.set(key, c);
}

/** Current value of a counter series, for tests and the contention harness. @param {string} name @param {Record<string, string>} labels */
export const counterSnapshot = (name, labels) =>
  counters.get(name + JSON.stringify(labels))?.value ?? 0;

/**
 * @typedef {{ name: string, help: string, type: 'gauge' | 'counter', samples: Array<{ labels: Record<string, string>, value: number }> }}
 * Family
 */

/** @param {Family[]} families gauges collected from the database for this scrape */
export function renderMetrics(families) {
  /** @type {string[]} */
  const out = [];
  for (const f of families) {
    out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of f.samples) out.push(`${f.name}${fmtLabels(s.labels)} ${s.value}`);
  }
  for (const [name, help] of Object.entries(COUNTER_HELP)) {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`);
    for (const c of counters.values())
      if (c.name === name) out.push(`${name}${fmtLabels(c.labels)} ${c.value}`);
  }
  out.push(
    '# HELP aegis_http_requests_total HTTP requests by method, route template and status.',
    '# TYPE aegis_http_requests_total counter',
  );
  for (const [k, v] of httpCounts)
    out.push(`aegis_http_requests_total${fmtLabels(JSON.parse(k))} ${v}`);
  out.push(
    '# HELP aegis_http_request_duration_seconds HTTP request duration.',
    '# TYPE aegis_http_request_duration_seconds histogram',
  );
  for (const [k, d] of httpDurations) {
    const labels = JSON.parse(k);
    BUCKETS.forEach((b, i) =>
      out.push(
        `aegis_http_request_duration_seconds_bucket${fmtLabels({ ...labels, le: String(b) })} ${d.buckets[i]}`,
      ),
    );
    out.push(
      `aegis_http_request_duration_seconds_bucket${fmtLabels({ ...labels, le: '+Inf' })} ${d.count}`,
    );
    out.push(
      `aegis_http_request_duration_seconds_sum${fmtLabels(labels)} ${d.sum}`,
      `aegis_http_request_duration_seconds_count${fmtLabels(labels)} ${d.count}`,
    );
  }
  return `${out.join('\n')}\n`;
}
