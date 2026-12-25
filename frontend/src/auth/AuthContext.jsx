// Auth state: restores the session from the refresh cookie on load; exposes login/register/logout and the role.
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api, refreshSession, setAccessToken, setOnAuthLost } from '../api/client.js';

const AuthContext = createContext(
  /** @type {{ user: {id: string, email: string, role: string} | null, loading: boolean, expired: boolean,
login: (body: object) => Promise<void>, register: (body: object) => Promise<void>,
adopt: (data: { accessToken: string, user: any }) => void, logout: () => Promise<void>, canWrite: boolean } | null} */ (
    null
  ),
);

/** @param {{ children?: import('react').ReactNode }} props */
export function AuthProvider({ children }) {
  const [user, setUser] = useState(
    /** @type {{ id: string, email: string, role: string, merchantId?: string } | null} */ (null),
  );
  const [loading, setLoading] = useState(true);
  // The session lapsed while someone was signed in: the page stays, and signing in again happens on top of it.
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    setOnAuthLost(() => setExpired(true));
    refreshSession().then((s) => {
      setUser(s?.user ?? null);
      setLoading(false);
    });
  }, []);

  const start = useCallback((/** @type {{ accessToken: string, user: any }} */ data) => {
    setAccessToken(data.accessToken);
    setUser(data.user);
    setExpired(false);
  }, []);

  const value = useMemo(
    () => ({
      user,
      loading,
      expired: expired && user !== null,
      // Owner and developer may create payments and refunds; viewers are read-only (mirrors the API's permission table).
      canWrite: user?.role === 'owner' || user?.role === 'developer',
      login: async (/** @type {object} */ body) =>
        start(await api('/auth/login', { method: 'POST', body: JSON.stringify(body) })),
      register: async (/** @type {object} */ body) =>
        start(await api('/auth/register', { method: 'POST', body: JSON.stringify(body) })),
      // A session the server just issued (invitation accepted, password changed): sign in with it.
      adopt: start,
      logout: async () => {
        await api('/auth/logout', { method: 'POST' }).catch(() => {});
        setAccessToken(null);
        setExpired(false);
        setUser(null);
      },
    }),
    [user, loading, expired, start],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
