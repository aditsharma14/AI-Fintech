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

/** Records one finished request; route is the matched template, never the raw URL (bounded cardinality). @param {string} method @param {string} route @param {number} status @param {number} seconds */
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

/** @typedef {{ name: string, help: string, type: 'gauge' | 'counter', samples: Array<{ labels: Record<string, string>, value: number }> }} Family */

/** @param {Family[]} families gauges collected from the database for this scrape */
export function renderMetrics(families) {
  /** @type {string[]} */
  const out = [];
  for (const f of families) {
    out.push(`# HELP ${f.name} ${f.help}`, `# TYPE ${f.name} ${f.type}`);
    for (const s of f.samples) out.push(`${f.name}${fmtLabels(s.labels)} ${s.value}`);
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
