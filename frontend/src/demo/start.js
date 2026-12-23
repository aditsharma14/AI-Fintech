// Demo bootstrap (F6): starts the MSW service worker backed by the in-memory demo API and shows a banner. Loaded only when VITE_DEMO=true.
import { http, HttpResponse } from 'msw';
import { setupWorker } from 'msw/browser';
import { createDemoApi } from './api.js';

export const DEMO_MARKER = 'aegis-demo-build';

export async function startDemo() {
  const api = createDemoApi();
  const worker = setupWorker(
    http.all('*/api/v1/*', async ({ request }) => {
      const url = new URL(request.url);
      const body = ['GET', 'DELETE', 'HEAD'].includes(request.method)
        ? undefined
        : await request.json().catch(() => ({}));
      const res = api.handle({
        method: request.method,
        path: url.pathname.replace(/^.*\/api\/v1/, ''),
        query: Object.fromEntries(url.searchParams),
        body,
      });
      return HttpResponse.json(res.body, { status: res.status });
    }),
  );
  await worker.start({
    serviceWorker: { url: `${import.meta.env.BASE_URL}mockServiceWorker.js` },
    onUnhandledFrame: 'bypass',
    quiet: true,
  });
  const banner = document.createElement('aside'); // a landmark, so axe finds no content outside one
  banner.setAttribute('data-testid', DEMO_MARKER);
  banner.setAttribute('aria-label', 'Demo notice');
  banner.style.cssText =
    'background:#1e3a8a;color:#fff;font:13px system-ui;padding:6px 12px;text-align:center';
  banner.textContent =
    'Public demo: simulated data in your browser, nothing is sent anywhere. Sign-in is automatic.';
  document.body.prepend(banner);
}
