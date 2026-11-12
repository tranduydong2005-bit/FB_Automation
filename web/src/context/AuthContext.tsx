import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react';
import {
  authApi,
  getLastKnownDryRun,
  setInMemoryCsrfToken,
  subscribeDryRun,
  subscribeUnauthorized,
} from '../lib/api';
import type { UserProfile } from '../types/api';

interface AuthContextValue {
  user: UserProfile | null;
  loading: boolean;
  dryRun: boolean | null;
  login: (email: string, password: string) => Promise<UserProfile>;
  logout: () => Promise<void>;
  refreshMe: () => Promise<UserProfile | null>;
  clearLocalSession: () => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [dryRun, setDryRun] = useState<boolean | null>(() => getLastKnownDryRun());

  const clearLocalSession = useCallback(() => {
    setInMemoryCsrfToken(null);
    setUser(null);
  }, []);

  const refreshMe = useCallback(async () => {
    try {
      const res = await authApi.me();
      setUser(res.data.user);
      return res.data.user;
    } catch {
      setUser(null);
      setInMemoryCsrfToken(null);
      return null;
    }
  }, []);

  useEffect(() => {
    const unsubDryRun = subscribeDryRun(setDryRun);
    const unsubUnauth = subscribeUnauthorized(() => {
      setUser(null);
      setInMemoryCsrfToken(null);
    });

    let active = true;
    (async () => {
      try {
        const res = await authApi.me();
        if (active) {
          setUser(res.data.user);
        }
      } catch {
        if (active) {
          setUser(null);
          setInMemoryCsrfToken(null);
        }
      } finally {
        if (active) {
          setLoading(false);
        }
      }
    })();

    return () => {
      active = false;
      unsubDryRun();
      unsubUnauth();
    };
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    await authApi.login(email, password);
    const meRes = await authApi.me();
    setUser(meRes.data.user);
    return meRes.data.user;
  }, []);

  const logout = useCallback(async () => {
    try {
      await authApi.logout();
    } finally {
      setUser(null);
      setInMemoryCsrfToken(null);
    }
  }, []);

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        dryRun,
        login,
        logout,
        refreshMe,
        clearLocalSession,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth phải được dùng bên trong AuthProvider');
  }
  return ctx;
}
