// App frame: navigation, signed-in user and logout.
import { NavLink, Outlet } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.jsx';

const links = [
  ['/payments', 'Payments'],
  ['/ledger', 'Ledger'],
  ['/reconciliation', 'Reconciliation'],
  ['/deliveries', 'Webhooks'],
  ['/api-keys', 'API keys'],
  ['/checkout', 'Test checkout'],
];

export function Layout() {
  const { user, logout } = useAuth();
  return (
    <div>
      <header className="border-b bg-white">
        <nav className="mx-auto flex max-w-5xl items-center gap-5 p-3 text-sm">
          <strong>AEGIS Lite</strong>
          {links.map(([to, label]) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                isActive ? 'font-semibold underline' : 'text-slate-600'
              }
            >
              {label}
            </NavLink>
          ))}
          <span className="ml-auto text-slate-500">
            {user?.email} ({user?.role})
          </span>
          <button className="underline" onClick={logout}>
            Log out
          </button>
        </nav>
      </header>
      <main className="mx-auto max-w-5xl p-4">
        <Outlet />
      </main>
    </div>
  );
}
