// Frontend entry point: providers for data fetching, routing and auth.
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext.jsx';
import { App } from './App.jsx';
import { ToastProvider, applyTheme } from './components/kit/index.js';
import { RouteBoundary } from './components/RouteBoundary.jsx';
import './index.css';

applyTheme(localStorage.getItem('aegis-theme') ?? 'system'); // before first paint, so a stored dark choice does not flash light

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

// import.meta.env.VITE_DEMO is replaced at build time, so a normal build drops this branch and never bundles ./demo or msw.
if (import.meta.env.VITE_DEMO === 'true') {
  const { startDemo } = await import('./demo/start.js');
  await startDemo();
}

// A chunk that cannot be fetched (offline, or replaced by a new build) must not leave a blank page: the boundary shows a reload.
window.addEventListener('vite:preloadError', (e) => e.preventDefault());

createRoot(/** @type {HTMLElement} */ (document.getElementById('root'))).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter basename={import.meta.env.BASE_URL.replace(/\/$/, '') || undefined}>
        <AuthProvider>
          <ToastProvider>
            <RouteBoundary>
              <App />
            </RouteBoundary>
          </ToastProvider>
        </AuthProvider>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
