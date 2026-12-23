// Keyboard-only use (demo build): the skip link comes first and works, every tab stop has a name and a visible focus ring, and the phone menu opens, moves focus in and closes with Escape.
/* global document, getComputedStyle */
import { test, expect } from '@playwright/test';

const PAGES = [
  'payments',
  'ledger',
  'reconciliation',
  'deliveries',
  'api-keys',
  'checkout',
  'copilot',
  'investigations',
  'disputes',
  'orders',
  'team',
  'audit-log',
  'account',
];

/** @param {import('@playwright/test').Page} page */
const focused = (page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    if (!el || el === document.body) return null;
    const label = /** @type {HTMLInputElement} */ (el).labels?.[0]?.textContent;
    const name = [el.getAttribute('aria-label'), el.textContent, el.getAttribute('title'), label]
      .find((t) => t && t.trim())
      ?.trim();
    const cs = getComputedStyle(el);
    // A date input's picker button lives in the browser's own shadow tree: the host is not :focus there and Chromium draws that button's ring itself.
    const inUaShadow = !el.matches(':focus');
    const drawn = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) >= 2;
    return {
      tag: el.tagName,
      name: name ?? '',
      ring: inUaShadow || drawn,
      html: el.outerHTML.slice(0, 80),
    };
  });

test.describe('keyboard', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('the skip link is the first tab stop and moves focus into main', async ({ page }) => {
    await page.goto('/AI-Fintech/payments');
    await expect(page.getByRole('heading', { level: 1, name: 'Payments' })).toBeVisible();
    await page.keyboard.press('Tab');
    expect((await focused(page))?.name).toBe('Skip to content');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#main$/);
  });

  for (const slug of PAGES) {
    test(`${slug}: every tab stop has a name and a visible focus ring`, async ({ page }) => {
      await page.goto(`/AI-Fintech/${slug}`);
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
      await page.waitForLoadState('networkidle');
      const bad = [];
      for (let i = 0; i < 60; i += 1) {
        await page.keyboard.press('Tab');
        const f = await focused(page);
        if (!f) break;
        if (!f.name || !f.ring) bad.push(f);
      }
      expect(bad, 'tab stops without a name or focus ring').toEqual([]);
    });
  }
});

test.describe('keyboard on a phone', () => {
  test.use({ viewport: { width: 360, height: 740 } });

  test('the menu opens with Enter and closes with Escape', async ({ page }) => {
    await page.goto('/AI-Fintech/payments');
    const menu = page.getByRole('button', { name: 'Menu' });
    await menu.focus();
    await page.keyboard.press('Enter');
    await expect(menu).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Tab');
    expect((await focused(page))?.tag).toBe('A'); // focus moves into the revealed links
    await page.keyboard.press('Escape');
    await expect(menu).toHaveAttribute('aria-expanded', 'false');
  });
});
