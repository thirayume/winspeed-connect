import { create } from 'zustand';
import type { AppUser } from '../types';
import { getToken, setToken, clearToken, markSessionActive, csrfHeaders } from '../services/api';
import { deviceHeaders } from '../utils/deviceIdentity';

const USER_KEY = 'wssale_user';
const SESSION_EXP_KEY = 'wssale_session_exp';

function getStoredUser(): AppUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AppUser & Record<string, unknown>;
    return {
      ...parsed,
      id: Number(parsed.id ?? parsed.Id),
      username: String(parsed.username ?? parsed.Username ?? ''),
      displayName: String(parsed.displayName ?? parsed.DisplayName ?? ''),
      role: (parsed.role ?? parsed.Role) as AppUser['role'],
      empId: (parsed.empId ?? parsed.EmpId ?? null) as string | null,
      positionCode: (parsed.positionCode ?? parsed.PositionCode ?? null) as string | null,
      positionName: (parsed.positionName ?? parsed.PositionName ?? null) as string | null,
      positionTier: parsed.positionTier != null ? Number(parsed.positionTier) : (parsed.PositionTier != null ? Number(parsed.PositionTier) : null),
      isActive: parsed.isActive === undefined && parsed.IsActive === undefined ? true : Boolean(parsed.isActive ?? parsed.IsActive),
      address: (parsed.address ?? parsed.Address ?? null) as string | null,
      phone: (parsed.phone ?? parsed.Phone ?? null) as string | null,
      email: (parsed.email ?? parsed.Email ?? null) as string | null,
      idCardNo: (parsed.idCardNo ?? parsed.IdCardNo ?? null) as string | null,
      taxId: (parsed.taxId ?? parsed.TaxId ?? null) as string | null,
      signatureFile: (parsed.signatureFile ?? parsed.SignatureFile ?? null) as string | null,
      lineUserId: (parsed.lineUserId ?? parsed.LineUserId ?? null) as string | null,
      lineDisplayName: (parsed.lineDisplayName ?? parsed.LineDisplayName ?? null) as string | null,
      lineLinkedAt: (parsed.lineLinkedAt ?? parsed.LineLinkedAt ?? null) as string | null,
      mustChangePassword: Boolean(parsed.mustChangePassword ?? parsed.MustChangePassword ?? false),
    } as AppUser;
  } catch {
    localStorage.removeItem(USER_KEY);
    return null;
  }
}

function setStoredUser(user: AppUser) {
  localStorage.setItem(USER_KEY, JSON.stringify(user));
}

function clearStoredUser() {
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(SESSION_EXP_KEY);
}

function getStoredSessionExp(): number {
  try {
    const raw = Number(localStorage.getItem(SESSION_EXP_KEY) || 0);
    return Number.isFinite(raw) ? raw : 0;
  } catch {
    return 0;
  }
}

function isJwtExpired(token: string | null) {
  if (!token) return true;
  try {
    const body = (token.split('.')[1] || '').replace(/-/g, '+').replace(/_/g, '/');
    const padded = body.padEnd(Math.ceil(body.length / 4) * 4, '=');
    const payload = JSON.parse(atob(padded));
    return typeof payload.exp === 'number' && payload.exp * 1000 <= Date.now();
  } catch {
    return true;
  }
}

type AuthState = {
  user: AppUser | null;
  token: string | null;
  isAuthenticated: boolean;
  sessionRevision: number;
  login: (token: string | null | undefined, user: AppUser, sessionExpiresAt?: number) => void;
  hydrateUser: (user: AppUser) => void;
  logout: () => void;
};

const storedToken = getToken();
const storedUser = getStoredUser();
const storedExp = getStoredSessionExp();
const hasValidCookieSession = !storedToken && !!storedUser && storedExp > Date.now();
const hasValidTokenSession = !!storedToken && !isJwtExpired(storedToken);
const initialAuthenticated = hasValidTokenSession || hasValidCookieSession;

if (!initialAuthenticated) {
  clearToken();
  clearStoredUser();
}
const initialToken = hasValidTokenSession ? storedToken : null;
const initialUser = initialAuthenticated ? storedUser : null;

export const useAuthStore = create<AuthState>((set, get) => ({
  user: initialUser,
  token: initialToken,
  isAuthenticated: initialAuthenticated,
  sessionRevision: initialAuthenticated ? 1 : 0,

  login: (token, user, sessionExpiresAt) => {
    const cleanToken = typeof token === 'string' && token.trim() ? token.trim() : null;
    if (cleanToken) {
      setToken(cleanToken);
    } else {
      // Production cookie mode: never store JWT in localStorage.
      clearToken();
      markSessionActive();
    }
    const exp = sessionExpiresAt && Number.isFinite(sessionExpiresAt)
      ? sessionExpiresAt
      : Date.now() + 8 * 3600 * 1000;
    localStorage.setItem(SESSION_EXP_KEY, String(exp));
    setStoredUser(user);
    set({ token: cleanToken, user, isAuthenticated: true, sessionRevision: get().sessionRevision + 1 });
  },

  hydrateUser: (user) => {
    setStoredUser(user);
    set({ user });
  },

  logout: () => {
    // End an open Access As session and log out on the server (cookie + optional dev bearer).
    // Preserve wf_device_id across logouts so multi-user device sharing is reliably caught.
    const current = get().user as { isImpersonating?: boolean } | null;
    const token = get().token;
    const wasAuth = get().isAuthenticated;
    if (wasAuth || token) {
      const base = (import.meta.env.VITE_API_BASE_URL as string | undefined) || 'http://localhost:3000/api';
      const headers: Record<string, string> = {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...csrfHeaders('POST'),
        ...deviceHeaders(),
      };
      if (current?.isImpersonating) {
        fetch(`${base}/auth/access-as/stop`, { method: 'POST', credentials: 'include', headers }).catch(() => {});
      }
      fetch(`${base}/auth/logout`, { method: 'POST', credentials: 'include', headers }).catch(() => {});
    }
    clearToken();
    clearStoredUser();
    set({ token: null, user: null, isAuthenticated: false, sessionRevision: get().sessionRevision + 1 });
  },
}));
