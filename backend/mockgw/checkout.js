// Hosted checkout page: Pay / Fail / Leave pending. It never asks for card data; it only yields a token.

/** @param {string} s */
const esc = (s) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** @param {{ id: string, gateway: string, amount: number, currency: string, status: string }} p */
export function checkoutPage(p) {
  const rupees = `${Math.floor(p.amount / 100)}.${String(p.amount % 100).padStart(2, '0')}`;
  const done = p.status !== 'pending';
  const button = (/** @type {string} */ action, /** @type {string} */ label) =>
    `<form method="post" action="/checkout/${esc(p.id)}/action"><input type="hidden" name="action" value="${action}"><button ${done ? 'disabled' : ''}>${label}</button></form>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Mock checkout</title>
<style>body{font-family:system-ui;max-width:380px;margin:60px auto}button{width:100%;padding:12px;margin:6px 0;font-size:16px}</style></head>
<body><h2>${esc(p.gateway)} (mock)</h2><p>Pay <b>${esc(p.currency)} ${rupees}</b></p>
<p>Status: <b>${esc(p.status)}</b></p>
${button('pay', 'Pay')}${button('fail', 'Fail')}${button('pending', 'Leave pending')}
<p><small>Test mode: no card details are collected.</small></p></body></html>`;
}
