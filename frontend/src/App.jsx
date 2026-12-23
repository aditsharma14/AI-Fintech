// Routes: public auth pages, everything else behind a session check. Each signed-in page is its own chunk, loaded when first visited (F4).
import { lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth/AuthContext.jsx';
import { Layout } from './components/Layout.jsx';
import { LoginPage, RegisterPage } from './pages/AuthPages.jsx';

/** @param {() => Promise<Record<string, any>>} load @param {string} name */
const page = (load, name) => lazy(() => load().then((m) => ({ default: m[name] })));
const PaymentsPage = page(() => import('./pages/PaymentsPage.jsx'), 'PaymentsPage');
const PaymentDetailPage = page(() => import('./pages/PaymentDetailPage.jsx'), 'PaymentDetailPage');
const ReconciliationPage = page(
  () => import('./pages/ReconciliationPage.jsx'),
  'ReconciliationPage',
);
const LedgerPage = page(() => import('./pages/LedgerPage.jsx'), 'LedgerPage');
const DeliveriesPage = page(() => import('./pages/DeliveriesPage.jsx'), 'DeliveriesPage');
const ApiKeysPage = page(() => import('./pages/ApiKeysPage.jsx'), 'ApiKeysPage');
const InvestigationsPage = page(
  () => import('./pages/InvestigationsPage.jsx'),
  'InvestigationsPage',
);
const CopilotPage = page(() => import('./pages/CopilotPage.jsx'), 'CopilotPage');
const TestCheckoutPage = page(() => import('./pages/TestCheckoutPage.jsx'), 'TestCheckoutPage');

/** @param {{ children: import('react').ReactElement }} props */
function Protected({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <p className="p-6">Loading…</p>;
  return user ? children : <Navigate to="/login" replace />;
}

export function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route
        element={
          <Protected>
            <Layout />
          </Protected>
        }
      >
        <Route path="/payments" element={<PaymentsPage />} />
        <Route path="/payments/:id" element={<PaymentDetailPage />} />
        <Route path="/ledger" element={<LedgerPage />} />
        <Route path="/reconciliation" element={<ReconciliationPage />} />
        <Route path="/deliveries" element={<DeliveriesPage />} />
        <Route path="/api-keys" element={<ApiKeysPage />} />
        <Route path="/investigations" element={<InvestigationsPage />} />
        <Route path="/copilot" element={<CopilotPage />} />
        <Route path="/checkout" element={<TestCheckoutPage />} />
      </Route>
      <Route path="*" element={<Navigate to="/payments" replace />} />
    </Routes>
  );
}
