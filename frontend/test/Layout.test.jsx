// App frame: landmarks, skip link, current-page marking, and a menu that collapses on small screens.
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../src/auth/AuthContext.jsx', () => ({
  useAuth: () => ({ user: { email: 'a@b.co', role: 'owner' }, logout: vi.fn() }),
}));
// The live stream has its own tests; here it must not touch the network.
vi.mock('../src/lib/paymentStream.js', () => ({ connectPaymentStream: () => ({ close() {} }) }));
import { Layout } from '../src/components/Layout.jsx';

const renderAt = (path) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/payments" element={<h1>Payments page</h1>} />
            <Route path="/ledger" element={<h1>Ledger page</h1>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );

describe('Layout', () => {
  it('has a skip link, a named navigation and a main landmark', () => {
    renderAt('/payments');
    expect(screen.getByRole('link', { name: 'Skip to content' })).toHaveAttribute('href', '#main');
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveAttribute('id', 'main');
  });

  it('marks the current page for assistive technology', () => {
    renderAt('/ledger');
    expect(screen.getByRole('link', { name: 'Ledger' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: 'Payments' })).not.toHaveAttribute('aria-current');
  });

  it('collapses the links behind a menu button on small screens, and the button says whether it is open', async () => {
    renderAt('/payments');
    const button = screen.getByRole('button', { name: 'Menu' });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).toHaveAttribute('aria-controls', 'primary-links');
    const links = document.getElementById('primary-links');
    expect(links?.className).toMatch(/\bhidden\b/);
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    expect(links?.className).not.toMatch(/\bhidden\b/);
    await userEvent.keyboard('{Escape}');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('closes the menu after choosing a page', async () => {
    renderAt('/payments');
    await userEvent.click(screen.getByRole('button', { name: 'Menu' }));
    await userEvent.click(screen.getByRole('link', { name: 'Ledger' }));
    expect(screen.getByRole('button', { name: 'Menu' })).toHaveAttribute('aria-expanded', 'false');
  });
});
