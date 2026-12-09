// Routes: public auth pages, everything else behind a session check.
import { Navigate, Route, Routes } from 'react-router-dom';
import { useAuth } from './auth/AuthContext.jsx';
import { Layout } from './components/Layout.jsx';
import { LoginPage, RegisterPage } from './pages/AuthPages.jsx';
import { PaymentsPage } from './pages/PaymentsPage.jsx';
import { PaymentDetailPage } from './pages/PaymentDetailPage.jsx';
import { ReconciliationPage } from './pages/ReconciliationPage.jsx';
import { LedgerPage } from './pages/LedgerPage.jsx';
import { DeliveriesPage } from './pages/DeliveriesPage.jsx';
import { ApiKeysPage } from './pages/ApiKeysPage.jsx';
import { InvestigationsPage } from './pages/InvestigationsPage.jsx';
import { CopilotPage } from './pages/CopilotPage.jsx';
import { TestCheckoutPage } from './pages/TestCheckoutPage.jsx';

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
