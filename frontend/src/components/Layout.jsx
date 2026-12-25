// App frame: skip link, responsive navigation (collapses behind a menu button on small screens), signed-in user, logout.
import { Suspense, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { RouteBoundary } from './RouteBoundary.jsx';
import { SessionEnded } from './SessionEnded.jsx';
import { useAuth } from '../auth/AuthContext.jsx';
import { Skeleton, ThemeToggle } from './kit/index.js';
import { LiveIndicator, useLiveUpdates } from './LiveUpdates.jsx';

const links = [
  ['/payments', 'Payments'],
  ['/orders', 'Orders'],
  ['/disputes', 'Disputes'],
  ['/ledger', 'Ledger'],
  ['/reconciliation', 'Reconciliation'],
  ['/deliveries', 'Webhooks'],
  ['/api-keys', 'API keys'],
  ['/investigations', 'Investigations'],
  ['/copilot', 'Ops Copilot'],
  ['/checkout', 'Test checkout'],
];
/** A viewer cannot use these (keys and test payments need write access), so a viewer is not shown them. */
const WRITERS = ['/api-keys', '/checkout'];
/** Only owners can use these, so only owners see them. */
const ownerLinks = [
  ['/team', 'Team'],
  ['/audit-log', 'Audit log'],
];

export function Layout() {
  const { user, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const live = useLiveUpdates();
  const { pathname } = useLocation();
  return (
    <div>
      <SessionEnded />
      <a
        href="#main"
        onClick={() => document.getElementById('main')?.focus()}
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-20 focus:rounded focus:bg-surface focus:p-2"
      >
        Skip to content
      </a>
      <header className="border-b border-line bg-surface">
        <nav
          aria-label="Main"
          className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-5 gap-y-2 p-3 text-sm"
          onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
        >
          <strong>AEGIS Lite</strong>
          <button
            type="button"
            className="ml-auto rounded border border-line px-3 py-1.5 lg:hidden"
            aria-expanded={open}
            aria-controls="primary-links"
            onClick={() => setOpen((o) => !o)}
          >
            Menu
          </button>
          <div
            id="primary-links"
            className={`${open ? 'flex' : 'hidden'} w-full flex-col gap-2 lg:flex lg:w-auto lg:flex-row lg:items-center lg:gap-5`}
          >
            {[
              ...links.filter(([to]) => user?.role !== 'viewer' || !WRITERS.includes(to)),
              ...(user?.role === 'owner' ? ownerLinks : []),
            ].map(([to, label]) => (
              <NavLink
                key={to}
                to={to}
                onClick={() => setOpen(false)}
                className={({ isActive }) =>
                  `py-1 ${isActive ? 'font-semibold underline' : 'text-muted'}`
                }
              >
                {label}
              </NavLink>
            ))}
          </div>
          <div className="flex w-full flex-wrap items-center gap-x-3 gap-y-2 lg:ml-auto lg:w-auto lg:flex-nowrap">
            <span className="break-all text-muted">
              <NavLink to="/account" className="inline-flex min-h-6 items-center underline">
                {user?.email}
              </NavLink>{' '}
              ({user?.role})
            </span>
            <LiveIndicator state={live} />
            <ThemeToggle />
            <button className="min-h-6 min-w-6 px-1 underline" onClick={logout}>
              Log out
            </button>
          </div>
        </nav>
      </header>
      <main id="main" tabIndex={-1} className="mx-auto max-w-5xl p-4 focus:outline-none">
        {/* Keyed by the address, so leaving a page that failed gives the next one a fresh start; the header and menu stay. */}
        <RouteBoundary key={pathname}>
          <Suspense fallback={<Skeleton label="Loading page…" />}>
            <Outlet />
          </Suspense>
        </RouteBoundary>
      </main>
    </div>
  );
}
