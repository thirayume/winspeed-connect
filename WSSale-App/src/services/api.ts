/**
 * api.ts — WS-Sale-App API service
 * ──────────────────────────────────────────────────────────────
 * All writes go to wf schema (backend enforces dbo=READ-ONLY).
 * JWT token attached to every authenticated request.
 */
import type {
  EMCust, EMGood, EMGoodGroup, CurrentPrice, Employee,
  SalesOrder, SOStatus,
  RebatePool, RebateLedger, RebateClaim, RebateSummary,
  GiveawayRegion, GiveawayBudgetLine, GiveawayWithdrawal, GiveawayItem,
  GiveawayIcSyncResult, GiveawayStockReconcileResponse, GiveawayIcQuarantineResponse,
  GiveawayHandoutQueueResponse, NativeGiveaway703IssuePayload,
  NativeGiveaway703IssueResponse, NativeGiveaway703PrintData,
  Quotation, QuotationLine, PaperBoard,
  PaginatedResult, UnlockRequest, AppUser, AdminUser, AgingRow,
  TruckStats, TruckHistoryItem, CustomerFilterOptions, CustomerRequest, CustomerRequestStatus,
  CustomerCreditStatus, CompanyInfo, CustomerGroup,
} from '../types';


import { dbTargetHeader } from '../store/db-mode';
import { bangkokDate } from '../utils/date';
import {useOrgScopeStore} from '../store/org-scope-store';
import { deviceHeaders, getOrCreateDeviceId, type DeviceMetaPayload } from '../utils/deviceIdentity';
import { shouldInvalidateMasterCache } from '../utils/perfClientGuard';
import { clearIsoStampCache } from '../utils/isoStamp';

const API_BASE = import.meta.env.VITE_API_BASE_URL || 'http://localhost:3000/api';

// ── Auth token & cookie session storage ────────────────────────
const TOKEN_KEY = 'wssale_token';
const CSRF_COOKIE_NAME = 'wf_csrf';
let sessionGen = 0;
export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const markSessionActive = () => { sessionGen += 1; useOrgScopeStore.getState().setBranch(''); };
export const setToken = (t: string) => { sessionGen += 1; useOrgScopeStore.getState().setBranch(''); localStorage.setItem(TOKEN_KEY, t); };
export const clearToken = () => { sessionGen += 1; useOrgScopeStore.getState().setBranch(''); localStorage.removeItem(TOKEN_KEY); };

export function getCsrfToken(): string {
  if (typeof document === 'undefined' || !document.cookie) return '';
  for (const part of document.cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === CSRF_COOKIE_NAME) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); }
      catch { return part.slice(idx + 1).trim(); }
    }
  }
  return '';
}

export function csrfHeaders(method = 'GET'): Record<string, string> {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return {};
  const csrf = getCsrfToken();
  return csrf ? { 'X-CSRF-Token': csrf } : {};
}

function notifyAuthExpired(requestGen: number, requestToken: string | null) {
  // A response from the previous login/database must not revoke a newer session.
  if (requestGen !== sessionGen) return;
  if (requestToken && getToken() !== requestToken) return;
  clearToken();
  window.dispatchEvent(new CustomEvent('wssale:auth-expired'));
}

function authHeaders(): Record<string, string> {
  const t = getToken();
  const branch = useOrgScopeStore.getState().branch;
  return {
    ...(t ? { Authorization: `Bearer ${t}` } : {}),
    ...(branch ? { 'X-Org-Branch': branch } : {}),
  };
}

import { useAppStore } from '../store/app-store';

const pendingReads = new Map<string, Promise<unknown>>();
let readGeneration = 0;
// Reads the user can stop waiting for from the loader (owner, 17 Nov 2026: a 30 s read left screens feeling locked).
// Saves are never in this set: stopping the wait on a save would hide whether it was recorded.
const cancellableReads = new Set<() => void>();
export const READ_CANCELLED = 'REQUEST_CANCELLED';
export function cancelPendingReads(): number {
  const all = [...cancellableReads];
  all.forEach(cancel => cancel());
  return all.length;
}
type ApiOptions = RequestInit & { silent?: boolean; timeoutMs?: number };

export async function req<T>(path: string, init: ApiOptions = {}): Promise<T> {
  const { silent, timeoutMs, ...options } = init;
  const method = (options.method || 'GET').toUpperCase();
  const requestToken = getToken();
  const requestGen = sessionGen;
  const headers = new Headers({
    'Content-Type': 'application/json',
    ...authHeaders(),
    ...csrfHeaders(method),
    ...dbTargetHeader(),
    ...deviceHeaders(),
  });
  new Headers(options.headers).forEach((value, key) => headers.set(key, value));
  const isRead = method === 'GET';
  // Only coalesce concurrent reads, never replay writes or cache mutable query results.
  const key = isRead && !options.signal
    ? JSON.stringify([path, [...headers.entries()].sort(), readGeneration, timeoutMs, options.cache, options.credentials])
    : null;
  if (key && pendingReads.has(key)) return structuredClone(await pendingReads.get(key)) as T;
  const shouldClearMaster = !isRead && shouldInvalidateMasterCache(path);
  if (!isRead) { readGeneration++; if (shouldClearMaster) masterCache.clear(); }
  const pending = performRequest<T>(path, { ...options, headers }, silent, timeoutMs ?? (isRead ? 60000 : 120000), requestGen, requestToken);
  if (key) pendingReads.set(key, pending);
  try { return structuredClone(await pending); }
  finally {
    if (key && pendingReads.get(key) === pending) pendingReads.delete(key);
    if (!isRead) { readGeneration++; if (shouldClearMaster) masterCache.clear(); }
  }
}

async function performRequest<T>(path: string, options: RequestInit, silent: boolean | undefined, timeoutMs: number, requestGen: number, requestToken: string | null): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const abort = () => controller.abort();
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const isWrite = !!options.method && options.method.toUpperCase() !== 'GET';
  let cancelled = false;
  const cancel = () => { cancelled = true; controller.abort(); };
  if (!isWrite) cancellableReads.add(cancel);
  if (!silent) {
    useAppStore.getState().startLoading(isWrite);
  }

  try {
    const res = await fetch(`${API_BASE}${path}`, {
      ...options,
      credentials: options.credentials ?? 'include',
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ message: res.statusText }));
      if (res.status === 401) notifyAuthExpired(requestGen, requestToken);
      // Some routes (e.g. the Rebate Pool) send their Thai message as `error`; show it rather than a bare "Request failed".
      const text = typeof err?.message === 'string' && err.message ? err.message
        : typeof err?.error === 'string' && err.error ? err.error : 'Request failed';
      throw Object.assign(new Error(text), { status: res.status, data: err });
    }
    return await res.json();
  } catch (error) {
    if (cancelled && !timedOut) throw Object.assign(new Error('หยุดรอข้อมูลแล้ว ข้อมูลที่กรอกยังอยู่ กดโหลดใหม่ได้เมื่อพร้อม'), { code: READ_CANCELLED });
    if (timedOut) throw Object.assign(new Error(
      !options.method || options.method.toUpperCase() === 'GET'
        ? 'โหลดข้อมูลไม่ทันเวลา ข้อมูลที่กรอกยังอยู่ กรุณาลองโหลดใหม่'
        : 'ยังยืนยันผลการบันทึกไม่ได้ ข้อมูลที่กรอกยังอยู่ กรุณาตรวจรายการก่อนบันทึกซ้ำ'
    ), { code: 'REQUEST_TIMEOUT' });
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
    cancellableReads.delete(cancel);
    if (!silent) {
      useAppStore.getState().stopLoading(isWrite);
    }
  }
}

// ── Auth ──────────────────────────────────────────────────────
export const login = (username: string, password: string, deviceInfo?: DeviceMetaPayload) =>
  req<{ accessToken?: string; sessionExpiresAt?: number; sessionMode?: 'cookie' | 'hybrid'; user: AppUser }>('/auth/login', {
    method: 'POST', body: JSON.stringify(deviceInfo ? { username, password, deviceInfo } : { username, password }),
  });

export const getMe = () => req<AppUser>('/auth/me');

export const lineLoginUrl = () =>
  `${API_BASE}/auth/line/start?deviceId=${encodeURIComponent(getOrCreateDeviceId())}`;

export const linkLineLogin = (username: string, password: string, lineLinkToken: string, deviceInfo?: DeviceMetaPayload) =>
  req<{ accessToken?: string; sessionExpiresAt?: number; sessionMode?: 'cookie' | 'hybrid'; user: AppUser; linked: boolean }>('/auth/line/link', {
    method: 'POST',
    body: JSON.stringify(
      deviceInfo ? { username, password, lineLinkToken, deviceInfo } : { username, password, lineLinkToken }
    ),
  });

export const postLogoutAudit = () =>
  req<{ ok: boolean }>('/auth/logout', { method: 'POST', body: '{}', silent: true }).catch(() => ({ ok: false }));

export const listAccessAsCandidates = () =>
  req<AdminUser[]>('/auth/access-as/candidates', { silent: true });

export const startAccessAs = (userId: number) =>
  req<{ accessToken?: string; sessionExpiresAt?: number; sessionMode?: 'cookie' | 'hybrid'; user: AppUser }>('/auth/access-as', {
    method: 'POST', body: JSON.stringify({ userId }),
  });

export const stopAccessAs = () =>
  req<{ accessToken?: string; sessionExpiresAt?: number; sessionMode?: 'cookie' | 'hybrid'; user: AppUser }>('/auth/access-as/stop', { method: 'POST' });

// Database selection (owner 2026-10-25 & 2026-11-08)
export type DatabaseThemeColor = 'red' | 'yellow' | 'green' | 'blue' | 'slate';

export type DatabaseMeta = {
  name: string;
  color: DatabaseThemeColor;
  label: string;
  badge?: string;
  description?: string;
  restrictedRoles?: string[];
  isRestricted?: boolean;
  isAllowed?: boolean;
};

export type DatabaseThemeConfig = {
  color: DatabaseThemeColor;
  label: string;
  badge?: string;
  description?: string;
  restrictedRoles?: string[];
};

export type DatabaseInfo = {
  active: string;
  system: string;
  primary: string;
  list: string[];
  metaList?: DatabaseMeta[];
  themes?: Record<string, DatabaseThemeConfig>;
  canSwitch: boolean;
  canSetSystem: boolean;
  selectionBlocked?: boolean;
};
export const getDatabases = () =>
  cachedReq<DatabaseInfo>('databases', () => req<DatabaseInfo>('/auth/databases', { silent: true }));
export type DatabaseConnectionProfile = {
  server:string; port:number; database:string; username:string; expectedServerName:string;
  versionPrefix:string; encrypt:boolean; legacyTls:boolean; tdsVersion:string; passwordSet?:boolean;
};
export type DatabaseConnectionItem = {
  name:string; revision:number; draft:DatabaseConnectionProfile; active:DatabaseConnectionProfile|null;
  activeRevision:number|null; testedAt:string|null;
};
export type DatabaseConnectionsInfo = {configured:boolean; profiles:DatabaseConnectionItem[]; audit:{at:string;action:string;name:string;revision:number;actor:string}[]; auditUnavailable?:boolean};
export const getDatabaseConnections=()=>req<DatabaseConnectionsInfo>('/database-connections',{silent:true});
export const saveDatabaseConnection=(name:string,profile:DatabaseConnectionProfile & {password:string},revision:number)=>
  req<{revision:number}>(`/database-connections/${encodeURIComponent(name)}`,{method:'PUT',body:JSON.stringify({profile,revision}),silent:true});
export const testDatabaseConnection=(name:string,revision:number)=>
  req<{revision:number;testedAt:string}>(`/database-connections/${encodeURIComponent(name)}/test`,{method:'POST',body:JSON.stringify({revision}),silent:true,timeoutMs:25000});
export const switchDatabase = (database: string) =>
  req<{ accessToken?: string; sessionExpiresAt?: number; sessionMode?: 'cookie' | 'hybrid'; database: string; isDefault: boolean }>('/auth/switch-database', {
    method: 'POST', body: JSON.stringify({ database }),
  });
export const setSystemDatabase = (database: string) =>
  req<{ system: string }>('/auth/system-database', { method: 'PUT', body: JSON.stringify({ database }) });
export const saveDatabaseThemes = (themes: Record<string, DatabaseThemeConfig>) =>
  req<{ ok: boolean; themes: Record<string, DatabaseThemeConfig> }>('/auth/database-themes', {
    method: 'PUT', body: JSON.stringify({ themes }),
  });

export const createUser = (payload: {
  username: string; password: string; displayName: string;
  role?: string; roleCodes?: string[]; empId?: string; isActive?:boolean;
  address?:string|null;phone?:string|null;email?:string|null;idCardNo?:string|null;taxId?:string|null;
}) => req<AppUser>('/auth/users', { method: 'POST', body: JSON.stringify(payload) });

export const listUsers = (params?: { activeOnly?: boolean }) =>
  req<AdminUser[]>(`/auth/users${params?.activeOnly ? '?activeOnly=true' : ''}`);

export const updateUser = (id: number, patch: {
  expectedEmpId?:string|null;
  empId?: string | null; role?: string; roleCodes?: string[]; expectedRoleCodes?: string[]; displayName?: string; isActive?: boolean;
  password?: string; lineUserId?: string | null;
  address?: string | null; phone?: string | null; email?: string | null;
  idCardNo?: string | null; taxId?: string | null;
  /** รหัสตำแหน่งใน wf.OrgPosition · ส่ง null เพื่อถอดออก */
  positionCode?: string | null;
  expectedPositionCode?: string | null;
}) =>
  req<{ ok: boolean; id: number }>(`/auth/users/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const deleteUser = (id: number) =>
  req<{ ok: boolean }>(`/auth/users/${id}`, { method: 'DELETE' });

export interface SyncEmployeesResult {
  ok: boolean;
  createdCount: number;
  usedConfiguredDefaultPassword: boolean;
  created: Array<{
    id: number;
    username: string;
    displayName: string;
    empId: string;
    empCode: string;
    role: string;
    passwordMode: 'configured' | 'random';
    temporaryPassword?: string;
  }>;
}

export const syncWinSpeedEmployees = () =>
  req<SyncEmployeesResult>('/auth/users/sync-employees', { method: 'POST' });

export const fetchEmployees = async () =>
  cachedReq<Employee[]>('employees', async () =>
    (await req<Employee[]>('/master/employees', { silent: true })).map(e => ({ ...e, EmpID: String(e.EmpID) }))
  );

// ── ผังตำแหน่ง (wf.OrgPosition) — จากผังองค์กร 2568 ────────────
export type OrgPosition = {
  PositionCode: string; PositionName: string;
  ReportsTo: string | null; ReportsToName: string | null;
  OrgUnit: string; Tier: number;
  DefaultRole: string | null; CanApprove: boolean; IsActive: boolean;
  Note: string | null; AssignedCount: number;
  RecordScope?:'ORG'|'GLOBAL';
};
export const listOrgPositions = () => req<OrgPosition[]>('/auth/org-positions');

export interface CreateOrgPositionInput {
  recordScope?:'ORG'|'GLOBAL';
  positionCode: string;
  positionName: string;
  reportsTo?: string | null;
  orgUnit: string;
  tier: number;
  defaultRole?: string | null;
  canApprove?: boolean;
  note?: string | null;
}

export interface UpdateOrgPositionInput {
  recordScope?:'ORG'|'GLOBAL';
  positionName?: string;
  reportsTo?: string | null;
  orgUnit?: string;
  tier?: number;
  defaultRole?: string | null;
  canApprove?: boolean;
  isActive?: boolean;
  note?: string | null;
}

export const createOrgPosition = (data: CreateOrgPositionInput) =>
  req<{ ok: boolean; position: OrgPosition }>('/auth/org-positions', {
    method: 'POST',
    body: JSON.stringify(data)
  });

export const updateOrgPosition = (code: string, data: UpdateOrgPositionInput) =>
  req<{ ok: boolean; position: OrgPosition }>(`/auth/org-positions/${encodeURIComponent(code)}`, {
    method: 'PUT',
    body: JSON.stringify(data)
  });

export const deleteOrgPosition = (code: string) =>
  req<{ ok: boolean; code: string }>(`/auth/org-positions/${encodeURIComponent(code)}`, {
    method: 'DELETE'
  });

// ── Master data ───────────────────────────────────────────────
const MASTER_CACHE_TTL = 5 * 60 * 1000;
const masterCache = new Map<string, { expiresAt: number; promise: Promise<unknown> }>();

function cachedReq<T>(key: string, loader: () => Promise<T>, ttl = MASTER_CACHE_TTL): Promise<T> {
  key = JSON.stringify([sessionGen, getToken(), dbTargetHeader(), useOrgScopeStore.getState().branch, key]);
  const now = Date.now();
  const cached = masterCache.get(key);
  if (cached && cached.expiresAt > now) return cached.promise as Promise<T>;
  const promise = loader().catch(error => {
    if (masterCache.get(key)?.promise === promise) masterCache.delete(key);
    throw error;
  });
  for (const [oldKey, entry] of masterCache) if (entry.expiresAt <= now) masterCache.delete(oldKey);
  if (masterCache.size >= 128 && !masterCache.has(key)) masterCache.delete(masterCache.keys().next().value!);
  masterCache.set(key, { expiresAt: now + ttl, promise });
  return promise;
}

export const fetchCustomerFilters = () =>
  req<CustomerFilterOptions>('/master/customer-filters');

export const fetchCustomers = (params?: string | {
  q?: string;
  salesperson?: string;
  area?: string;
  group?: string;
  employee?: string;
  limit?: number;
}) => {
  const queryParams = typeof params === 'string' ? { q: params } : (params || {});
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(queryParams).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]))
  ).toString();
  const isUnfilteredReferenceRead = !queryParams.q && !queryParams.salesperson && !queryParams.area && !queryParams.group && !queryParams.employee;
  if (isUnfilteredReferenceRead) {
    return cachedReq<EMCust[]>(`customers:${qs}`, () => req<EMCust[]>(`/master/customers${qs ? `?${qs}` : ''}`, { silent: true }));
  }
  return req<EMCust[]>(`/master/customers${qs ? `?${qs}` : ''}`);
};

export const updateCustomer = (id: string, patch: Partial<EMCust>) =>
  req<{ ok: boolean }>(`/master/customers/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });

export interface BatchEditCustomersPayload {
  custIds: string[];
  salespersonUserId?: number;
  areaId?: string;
  groupId?: string;
  creditHold?: boolean;
  inactive?: boolean;
}

export const batchEditCustomers = (payload: BatchEditCustomersPayload) =>
  req<{ ok: boolean; count: number; message: string }>('/master/customers/batch-edit', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const fetchCustomerCreditStatus = (custId: string, amount: number = 0) =>
  req<CustomerCreditStatus>(`/credit/${encodeURIComponent(custId)}/status?amount=${encodeURIComponent(amount)}`);

export const fetchCompanyInfo = () =>
  cachedReq<CompanyInfo>('company-info', () => req<CompanyInfo>('/auth/company', { silent: true }));

export const fetchCustomerRequests = () =>
  req<CustomerRequest[]>('/master/customer-requests');

export const createCustomerRequest = (payload: Partial<CustomerRequest> & { CustName: string }) =>
  req<{ id: number }>('/master/customer-requests', { method: 'POST', body: JSON.stringify(payload) });

export const reviewCustomerRequest = (
  id: number,
  payload: { status: Exclude<CustomerRequestStatus, 'PENDING'>; winspeedCustId?: string; reviewNote?: string }
) =>
  req<{ ok: boolean }>(`/master/customer-requests/${id}/review`, { method: 'PATCH', body: JSON.stringify(payload) });

export const fetchCustomerGroups = () =>
  req<CustomerGroup[]>('/master/customer-groups');

export const createCustomerGroup = (data: { CustGroupCode?: string; CustGroupName: string; CustGroupNameEng?: string; Remark?: string }) =>
  req<{ ok: boolean; CustGroupID: number }>('/master/customer-groups', { method: 'POST', body: JSON.stringify(data) });

export const updateCustomerGroup = (id: number, data: { CustGroupCode?: string; CustGroupName?: string; CustGroupNameEng?: string; Remark?: string }) =>
  req<{ ok: boolean }>(`/master/customer-groups/${id}`, { method: 'PUT', body: JSON.stringify(data) });

export const deleteCustomerGroup = (id: number) =>
  req<{ ok: boolean }>(`/master/customer-groups/${id}`, { method: 'DELETE' });

export const fetchGoods = (params?: string | { q?: string; forSale?: boolean | string; groupId?: string | number; includeInactive?: boolean }) => {
  let qs = '';
  if (typeof params === 'string') {
    qs = params ? `?q=${encodeURIComponent(params)}` : '';
  } else if (params && typeof params === 'object') {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.forSale) sp.set('forSale', String(params.forSale));
    if (params.groupId) sp.set('groupId', String(params.groupId));
    if (params.includeInactive) sp.set('includeInactive', 'true');
    qs = sp.toString() ? `?${sp.toString()}` : '';
  }
  const target = dbTargetHeader()['X-DB-Target'] || '';
  return cachedReq<EMGood[]>(`goods:${target}:${qs}`, () => req<EMGood[]>(`/master/goods${qs}`, { silent: true }));
};

export const toggleGoodStatus = (id: string, inactive: 'A' | 'I') =>
  req<{ ok: boolean; status: string }>(`/master/goods/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ inactive })
  });

// ไม่แคช: โควต้าคงเหลือเปลี่ยนทุกครั้งที่มีบิลร่าง/ยืนยัน/ยืม (R11 U-7)
export const fetchGiveawayGoods = (salesUserId?: string, excludeSoId?: string) => {
  const params = new URLSearchParams();
  if (salesUserId) params.set('salesUserId', salesUserId);
  if (excludeSoId) params.set('excludeSoId', excludeSoId);
  const qs = params.toString() ? `?${params.toString()}` : '';
  return req<EMGood[]>(`/master/giveaway-goods${qs}`, { silent: true });
};

export const fetchBagGiveawayGoods = () => {
  const target = dbTargetHeader()['X-DB-Target'] || '';
  return cachedReq<EMGood[]>(`master:bag-giveaway-goods:${target}`, () => req<EMGood[]>('/master/bag-giveaway-goods', { silent: true }), 5 * 60_000);
};

export type PosTabSettingsResponse = {
  giveawayTabLabel: string;
  bagTabEnabled: boolean;
  bagTabLabel: string;
};

export const DEFAULT_POS_TAB_SETTINGS: PosTabSettingsResponse = {
  giveawayTabLabel: 'ของแถม',
  bagTabEnabled: true,
  bagTabLabel: 'กระสอบ (แถม)',
};

export const fetchPosTabSettings = async (): Promise<PosTabSettingsResponse> => {
  try {
    const target = dbTargetHeader()['X-DB-Target'] || '';
    const res = await cachedReq<Partial<PosTabSettingsResponse>>(
      `settings:pos-tabs:${target}`,
      () => req<Partial<PosTabSettingsResponse>>('/settings/pos-tabs', { silent: true }),
      5 * 60_000,
    );
    return {
      giveawayTabLabel: String(res?.giveawayTabLabel || DEFAULT_POS_TAB_SETTINGS.giveawayTabLabel).trim() || DEFAULT_POS_TAB_SETTINGS.giveawayTabLabel,
      bagTabEnabled: res?.bagTabEnabled !== false,
      bagTabLabel: String(res?.bagTabLabel || DEFAULT_POS_TAB_SETTINGS.bagTabLabel).trim() || DEFAULT_POS_TAB_SETTINGS.bagTabLabel,
    };
  } catch {
    return { ...DEFAULT_POS_TAB_SETTINGS };
  }
};

export const updateGood = (id: string, patch: Partial<EMGood>) =>
  req<{ ok: boolean }>(`/master/goods/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });

// WinSpeed goods, goods groups and giveaway goods (owner 18 Nov 2026). The server writes through the wf
// procedures of migration 248 only; see docs/sale-app/handover/WINSPEED-MASTER-DATA-RULES.md.
export type GoodUnit = { GoodUnitID: number; GoodUnitCode: string; GoodUnitName: string };
export const fetchGoodUnits = () => req<GoodUnit[]>('/master/good-units');
export const fetchGoodGroups = () => req<EMGoodGroup[]>('/master/good-groups');
export const createGoodGroup = (data: { GoodGroupCode?: string; GoodGroupName: string; GoodGroupNameEng?: string; Remark?: string }) =>
  req<{ GoodGroupID: number; GoodGroupCode: string; GoodGroupName: string }>('/master/good-groups', { method: 'POST', body: JSON.stringify(data) });
export const updateGoodGroup = (id: number, data: { GoodGroupCode?: string; GoodGroupName: string; GoodGroupNameEng?: string; Remark?: string }) =>
  req<{ GoodGroupID: number }>(`/master/good-groups/${id}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteGoodGroup = (id: number) => req<{ ok: boolean }>(`/master/good-groups/${id}`, { method: 'DELETE' });
export type NewGoodInput = {
  GoodCode?: string; GoodName: string; GoodGroupID?: number; MainGoodUnitID?: number; TemplateGoodID?: number;
  GoodWeight?: number; BagPerTon?: number; WeightKgPerBag?: number; ImageUrl?: string;
};
export const createGood = (data: NewGoodInput & { GoodCode: string; GoodGroupID: number }) =>
  req<{ GoodID: number; GoodCode: string; GoodName: string; GoodGroupID: number }>('/master/goods', { method: 'POST', body: JSON.stringify(data) });
export const createGiveaway = (data: NewGoodInput & { Brand?: string }) =>
  req<{ GoodID: number; GoodCode: string; GoodName: string; GoodGroupID: number }>('/master/giveaways', { method: 'POST', body: JSON.stringify(data) });
export const deleteGoodPermanent = (id: string | number) => req<{ ok: boolean }>(`/master/goods/${id}/permanent`, { method: 'DELETE' });

export const fetchPrices = (params?: { custId?: string; goodId?: string; asOf?: string }) => {
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== ''))
  ).toString();
  return req<CurrentPrice[]>(`/master/prices${qs ? `?${qs}` : ''}`);
};

export const updatePrice = (payload: { SetPriceID: number; ListNo: number; GoodPriceNet: number; BeginDate?: string; EndDate?: string }) =>
  req<{ ok: boolean }>('/master/prices', { method: 'PATCH', body: JSON.stringify(payload) });

export const createPrice = (payload: { GoodID: string; CustID: string | null; GoodPriceNet: number; BeginDate: string; EndDate: string; startgoodqty: number; endgoodqty: number }) =>
  req<{ ok: boolean; SetPriceID: number }>('/master/prices', { method: 'POST', body: JSON.stringify(payload) });

export const bulkExtendPrices = (payloads: { GoodID: string; CustID: string | null; GoodPriceNet: number; BeginDate: string; EndDate: string; startgoodqty: number; endgoodqty: number }[]) =>
  req<{ ok: boolean; createdCount: number }>('/master/prices/bulk-extend', { method: 'POST', body: JSON.stringify({ items: payloads }) });

export interface ControlTicketPaginationEnvelope {
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  data: import('../types').ControlTicket[];
}

export const fetchControlTickets = (
  params?: string | {
    custId?: string;
    includeCompleted?: boolean;
    tab?: string;
    expiry?: string;
    q?: string;
    page?: number;
    pageSize?: number;
    paginated?: boolean;
  },
  includeCompleted?: boolean,
  init?: RequestInit,
) => {
  const qs = new URLSearchParams();
  if (typeof params === 'object' && params !== null) {
    if (params.custId) qs.set('custId', params.custId);
    if (params.includeCompleted) qs.set('includeCompleted', 'true');
    if (params.tab) qs.set('tab', params.tab);
    if (params.expiry) qs.set('expiry', params.expiry);
    if (params.q) qs.set('q', params.q);
    if (params.page !== undefined) qs.set('page', String(params.page));
    if (params.pageSize !== undefined) qs.set('pageSize', String(params.pageSize));
    if (params.paginated !== undefined) qs.set('paginated', String(params.paginated));
  } else {
    if (params) qs.set('custId', params);
    if (includeCompleted) qs.set('includeCompleted', 'true');
  }
  const str = qs.toString();
  return req<any>(`/master/control-tickets${str ? `?${str}` : ''}`, init);
};

export const fetchControlTicketDraws = (docuNo: string, params?: { exactId?: number; entityType?: string }) => {
  const query = new URLSearchParams();
  if (params?.exactId) query.set('exactId', String(params.exactId));
  if (params?.entityType) query.set('entityType', params.entityType);
  const qs = query.toString();
  return req<import('../types').ControlTicketDraw[]>(`/master/control-tickets/${encodeURIComponent(docuNo)}/draws${qs ? `?${qs}` : ''}`);
};

export const fetchControlTicketDetails = (docuNo: string, params?: { exactId?: number; entityType?: string }) => {
  const query = new URLSearchParams();
  if (params?.exactId) query.set('exactId', String(params.exactId));
  if (params?.entityType) query.set('entityType', params.entityType);
  const qs = query.toString();
  return req<{ ListNo: number; GoodID: string; GoodCode: string; GoodName: string; QtyTon: number; PricePerTon: number; NetPricePerTon: number; BagPerTon: number }[]>(`/master/control-tickets/${encodeURIComponent(docuNo)}${qs ? `?${qs}` : ''}`);
};

export const fetchControlTicketTrace = (docuNo: string, params?: { exactId?: number; entityType?: string }) => {
  const query = new URLSearchParams();
  if (params?.exactId) query.set('exactId', String(params.exactId));
  if (params?.entityType) query.set('entityType', params.entityType);
  const qs = query.toString();
  return req<any>(`/master/control-tickets/${encodeURIComponent(docuNo)}/trace${qs ? `?${qs}` : ''}`);
};

export const fetchControlTicketAlerts = () =>
  req<{ AlertId: number; DocuNo: string; AlertType: string; LeadDays: number; AlertDate: string; ExpiryDate: string; Status: string }[]>('/master/control-tickets/alerts');

export const updateControlTicketExpiry = (docuNo: string, params: {
  exactId?: number;
  expiryDate?: string | null;
  strictOverride?: boolean;
  reasonCode: string;
  reasonText?: string;
}) =>
  req<{ success: boolean; docuNo: string; expiryDate: string | null; strictOverride: boolean; alertsPending?: boolean }>(`/master/control-tickets/${encodeURIComponent(docuNo)}/expiry`, {
    method: 'PATCH',
    body: JSON.stringify(params),
  });

export interface CustomerTopGood {
  GoodID: string;
  GoodName: string;
  OrderCount: number;
  TotalQty: number;
  LastOrderDate?: string;
}

export const fetchCustomerTopGoods = (custId: string) =>
  req<CustomerTopGood[]>(`/master/customers/${encodeURIComponent(custId)}/top-goods`);

export const fetchTruckPlates = (custIdOrIds: string | string[]) => {
  if (Array.isArray(custIdOrIds)) {
    const clean = [...new Set(custIdOrIds.map(s => String(s || '').trim()).filter(Boolean))];
    if (clean.length === 0) return Promise.resolve([] as string[]);
    if (clean.length === 1) return req<string[]>(`/master/truck-plates?custId=${encodeURIComponent(clean[0])}`);
    return req<string[]>(`/master/truck-plates?custIds=${encodeURIComponent(clean.join(','))}`);
  }
  return req<string[]>(`/master/truck-plates?custId=${encodeURIComponent(custIdOrIds)}`);
};

export const fetchTruckStats = (q?: string) => 
  req<TruckStats[]>(`/master/trucks-stats${q ? `?q=${encodeURIComponent(q)}` : ''}`);

export const fetchTruckHistory = (plate: string) => 
  req<TruckHistoryItem[]>(`/master/trucks/${encodeURIComponent(plate)}/history`);

export const fetchTruckTypes = (params?: { includeInactive?: boolean }) =>
  cachedReq<import('../types').TruckType[]>(
    `truck-types:${params?.includeInactive ? 'all' : 'active'}`,
    () => req<import('../types').TruckType[]>(`/master/truck-types${params?.includeInactive ? '?includeInactive=true' : ''}`, { silent: true }),
  );
export const fetchTruckPlateProfiles = () =>
  cachedReq<import('../types').TruckPlateProfile[]>(
    'truck-plate-profiles',
    () => req<import('../types').TruckPlateProfile[]>('/master/truck-plate-profiles', { silent: true }),
  );
export const upsertTruckPlateProfile = (truckPlate: string, truckTypeId: string) =>
  req<import('../types').TruckPlateProfile>('/master/truck-plate-profiles', {
    method: 'PUT',
    body: JSON.stringify({ truckPlate, truckTypeId }),
  });
export const createTruckType = (data: Partial<import('../types').TruckType>) => req('/master/truck-types', { method: 'POST', body: JSON.stringify(data) });
export const updateTruckType = (id: string, data: Partial<import('../types').TruckType>) => req(`/master/truck-types/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteTruckType = (id: string) => req(`/master/truck-types/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const fetchInvoices = (params?: { custId?: string; dateFrom?: string; dateTo?: string }) => {
  const qs = new URLSearchParams(params as Record<string, string>).toString();
  return req<unknown[]>(`/master/invoices${qs ? `?${qs}` : ''}`);
};

export const fetchAgingOrders = (bust = false, init?: RequestInit) =>
  req<AgingRow[]>(`/master/aging${bust ? '?bust=1' : ''}`, { ...init, silent: true });

export const searchAgingOrders = (params: {
  q?: string; status?: string; page?: number; pageSize?: number; dateFrom?: string; dateTo?: string; minDays?: number; all?: boolean; export?: boolean;
}) => {
  const qs = new URLSearchParams();
  if (params.q)        qs.set('q',        params.q);
  if (params.status)   qs.set('status',   params.status);
  if (params.page)     qs.set('page',     String(params.page));
  if (params.pageSize) qs.set('pageSize', String(params.pageSize));
  if (params.dateFrom) qs.set('dateFrom', params.dateFrom);
  if (params.dateTo)   qs.set('dateTo',   params.dateTo);
  if (params.minDays)  qs.set('minDays',  String(params.minDays));
  if (params.all)      qs.set('all',      '1');
  if (params.export)   qs.set('export',   '1');
  return req<PaginatedResult<AgingRow> & { bills?: number; tons?: number; maxDays?: number }>(`/master/aging/search?${qs}`);
};

// ── Sales Orders ──────────────────────────────────────────────
export const fetchSalesOrders = (params?: {
  sortBy?:'docuDate'|'docuNo'|'docuType'|'status'|'deliveryDate';sortDirection?:'asc'|'desc';
  status?: string; custId?: string; search?: string; dateFrom?: string; dateTo?: string;
  plateFilter?: 'assigned' | 'unassigned' | 'ticket' | 'all'; includePlateCounts?: 1; hideHandedOff?: 1;
  page?: number; limit?: number; silent?: boolean; signal?: AbortSignal;
}) => {
  const { silent, signal, ...queryParams } = params || {};
  const qs = new URLSearchParams(
    Object.fromEntries(Object.entries(queryParams).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))
  ).toString();
  return req<PaginatedResult<SalesOrder> & { plateCounts?: { assigned: number; unassigned: number; ticket: number } }>(`/so${qs ? `?${qs}` : ''}`, { silent, signal });
};

export const fetchSalesOrder = (id: number | string) => req<SalesOrder>(`/so/${id}`);

export type TruckOnScaleMatch = {
  wghdId: number;
  status: string;
  carNo: string;
  spid: number | null;
  dateReg: string | null;
  dateIn: string | null;
};
export type TruckOnScaleCheckResult = {
  onScale: boolean;
  plate: string;
  matches: TruckOnScaleMatch[];
};
export const checkTruckOnScale = (plate: string) =>
  req<TruckOnScaleCheckResult>(`/so/truck-on-scale-check?plate=${encodeURIComponent(plate)}`, { silent: true });

export type SalesAttributionPreview = {
  custId: number | null;
  salesUserId: number | null;
  resolvedSalesUserId: number | null;
  resolvedEmpId: number | null;
  resolvedDeptId: number | null;
  resolvedEmpCode: string | null;
  resolvedSalesName: string | null;
  customerPrimaryEmpId: number | null;
  customerPrimarySalesUserId: number | null;
  customerPrimaryEmpCode: string | null;
  customerPrimarySalesName: string | null;
  customerPrimarySource: string | null;
  effectiveUserId: number | null;
  effectiveDisplayName: string | null;
  actorUserId: number | null;
  actorDisplayName: string | null;
  requestedSalesUserId: number | null;
  requestedSalesName: string | null;
  requestedEmpId: number | null;
  empIdSource: string;
  isAccessAs: boolean;
  isOnBehalf: boolean;
  isFallback: boolean;
  isOverAccessAs: boolean;
  isUnresolved: boolean;
  warningMessage: string | null;
};

export const getSalesAttributionPreview = (
  custId: string | number,
  salesUserId?: string | number | null,
) => {
  const sp = new URLSearchParams({ custId: String(custId) });
  if (salesUserId != null && String(salesUserId).trim() !== '') {
    sp.set('salesUserId', String(salesUserId));
  }
  return req<SalesAttributionPreview>(`/so/sales-attribution-preview?${sp.toString()}`, { silent: true });
};

export const fetchSoStats = (bust = false, init?: RequestInit) =>
  req<{ byStatus: Record<string, number>; total: number }>(`/so/stats${bust ? '?bust=1' : ''}`, init);

export const getRebateBalance = (custId: string) =>
  req<{ availableRebate: number; source?: 'legacy' | 'shipment' }>(`/so/rebate-balance/${custId}`, { silent: true });
export const getRebateAvailability = (custId: string) =>
  req<{hasAvailableRebate:boolean}>(`/so/rebate-availability/${encodeURIComponent(custId)}`, {silent:true});

export const fetchShippedToday = (params: string | { startDate?: string; endDate?: string; date?: string }) => {
  let qs = '';
  if (typeof params === 'string') {
    qs = `?date=${encodeURIComponent(params)}`;
  } else if (params) {
    const sp = new URLSearchParams();
    if (params.startDate) sp.set('startDate', params.startDate);
    if (params.endDate) sp.set('endDate', params.endDate);
    if (params.date) sp.set('date', params.date);
    qs = `?${sp.toString()}`;
  }
  return req<import('../types').ShippedRow[]>(`/so/shipped-today${qs}`);
};

export const fetchAccountingBillDetail = (id: number | string) =>
  req<import('../types').AccountingBillDetail>(`/so/${id}/accounting-detail`);

export const createSO = (payload: Record<string, unknown> | Record<string, unknown>[]) =>
  req<{ id?: number; ids?: number[]; wfRef?: string; wfRefs?: string[]; needsApproval: boolean;trip?:{tripId:number;tripCode:string;truckTypeId:string|null;truckCapacityTon:number|null}|null }>('/so', {
    method: 'POST', body: JSON.stringify(payload),
  });

export const updateSO = (id: number | string, payload: Record<string, unknown>) =>
  req<{ id: number; wfRef?: string; needsApproval: boolean; winspeedReapprovalRequired?: boolean; voidedApproval?: string | null }>(`/so/${id}`, {
    method: 'PUT', body: JSON.stringify(payload),
  });

export const confirmSO = (id: number | string) =>
  req<{ id: number; status: SOStatus }>(`/so/${id}/confirm`, { method: 'PATCH', body: '{}' });

export const approveGiveawayLine = (id: number | string, lineNum: number, note?: string) =>
  req<{ id: number | string; lineNum: number; status: 'APPROVED' }>(`/so/${id}/giveaway-lines/${lineNum}/approve`, {
    method: 'PATCH', body: JSON.stringify({ note }),
  });

export const moveToPicking = (id: number | string) =>
  req<{
    id: number;
    status: SOStatus;
    aiNo?: string | null;
    deliveryNo?: string | null;
    deliverySoid?: number | null;
    financeSoInvId?: number | null;
    alreadyIssued?: boolean;
  }>(`/so/${id}/picking`, { method: 'PATCH', body: '{}' });

export const confirmLoading = (
  id: number | string,
  sequences: { lineNum: number; seq: number }[],
  overloadReason?: string,
  options?: {
    truckTypeId?: string;
    lines?: Array<{
      lineNum: number;
      seq?: number;
      loadSequence?: number;
      masterQty?: number;
      childQty?: number;
    }>;
    resumeFromHold?: boolean;
    splitOverrideAcknowledged?: boolean;
    splitOverrideSummary?: string | null;
  },
) =>
  req<{ id: number | string; status: SOStatus; truckTypeId?: string | null }>(`/so/${id}/load`, {
    method: 'PATCH',
    body: JSON.stringify({
      sequences,
      overloadReason,
      ...(options?.truckTypeId ? { truckTypeId: options.truckTypeId } : {}),
      ...(options?.lines ? { lines: options.lines } : {}),
      ...(options?.resumeFromHold ? { resumeFromHold: true } : {}),
      ...(options?.splitOverrideAcknowledged ? { splitOverrideAcknowledged: true } : {}),
      ...(options?.splitOverrideSummary != null ? { splitOverrideSummary: options.splitOverrideSummary } : {}),
    }),
  });

export const confirmWghdPlate = (id: number | string, actualPlate: string) =>
  req<{ ok: boolean; id: string | number; truckPlate: string }>(`/so/${id}/confirm-wghd-plate`, {
    method: 'POST', body: JSON.stringify({ actualPlate }),
  });

export const unlockSO = (id: number, note?: string) =>
  req<{ id: number; status: SOStatus }>(`/so/${id}/unlock`, {
    method: 'PATCH', body: JSON.stringify({ note }),
  });

export const shipSO = (
  id: number | string,
  weighOutWeight?: number,
  opts?: {
    tareKg?: number;
    scaleNo?: number;
    movebill?: string;
    isManualOverride?: boolean;
    overrideReason?: string;
    overrideApprovedBy?: number;
    overrideApprovedByName?: string;
    evidencePhotoUrl?: string;
  }
) =>
  req<{ id: number; status: SOStatus; netKg?: number; importFilePath?: string; weightEval?: any }>(`/so/${id}/ship`, {
    method: 'PATCH', body: JSON.stringify({ weighOutWeight, ...(opts || {}) }),
  });

export const fetchWeighTicket = (soId: number | string) =>
  req<import('../types').WeighTicket | null>(`/so/${soId}/weigh`, { silent: true });

export const logItemWeighPass = (soId: number | string, data: { grossScaleKg: number; lineNum?: number; goodCode?: string; goodName?: string; note?: string; tareKg?: number }) =>
  req<{ ok: boolean; passNo: number; grossScaleKg: number; incrementalNetKg: number | null }>(`/so/${soId}/weigh-item`, { method: 'POST', body: JSON.stringify(data) });

export const fetchSoWeighHistory = (soId: number | string) =>
  req<{ ticket: import('../types').WeighTicket | null; itemLogs: any[]; weightEval: any }>(`/so/${soId}/weigh-history`);

export const fetchSystemSettings = () =>
  req<{
    ok: boolean;
    settings: Record<string, any>;
    raw: Record<string, string>;
    rows: any[];
    versions: any[];
    snapshots?: any[];
    currentRevision?: number;
    definitions: Record<string, any>;
  }>('/master/system-settings');

export const updateSystemSettings = (payload: {
  updates: Record<string, any>;
  expectedRevision?: number;
  effectiveFrom?: string;
  reasonCode?: string;
  reasonText?: string;
  reason?: string;
}) =>
  req<{
    ok: boolean;
    updatedKeys: string[];
    updatedCount: number;
    settings: Record<string, any>;
    versions: any[];
    snapshots?: any[];
    currentRevision?: number;
  }>('/master/system-settings', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });

export const syncImported = (id: number, docuNo: string) =>
  req<{ id: number; status: SOStatus }>(`/so/${id}/sync-imported`, {
    method: 'PATCH', body: JSON.stringify({ docuNo }),
  });

// FR-022 Verification Gate
export const verifySO = (id: number) =>
  req<{ id: number; verified: boolean }>(`/so/${id}/verify`, { method: 'PATCH', body: '{}' });

// FR-006/007 Unlock Request flow
export const createUnlockRequest = (soId: number | string, reason: string, reqType: 'UNLOCK' | 'EDIT' | 'CANCEL' = 'UNLOCK') =>
  req<{ id: string; ok: boolean }>(`/so/${soId}/unlock-request`, { method: 'POST', body: JSON.stringify({ reason, reqType }) });
export const listUnlockRequests = (status = 'PENDING', silent = false) =>
  req<import('../types').UnlockReq[]>(`/so/unlock-requests?status=${status}`, { silent });
export const listPendingGiveaways = (silent = false) =>
  req<import('../types').PendingGiveaway[]>('/so/giveaways/pending', { silent });
export const fetchUnlockReasons = (type: 'EDIT' | 'CANCEL') =>
  req<string[]>(`/so/unlock-reasons?type=${type}`);
export const resolveUnlockReq = (reqId: number, approve: boolean, note?: string) =>
  req<{ id: number; status: string }>(`/so/unlock-requests/${reqId}/resolve`, { method: 'PATCH', body: JSON.stringify({ approve, note }) });

export interface CancelOrDeleteSoParams {
  reasonCode: string;
  reasonText?: string;
}

export const cancelSO = (id: number | string, params: CancelOrDeleteSoParams) =>
  req<{ id: number; status: SOStatus }>(`/so/${id}/cancel`, {
    method: 'PATCH',
    body: JSON.stringify({
      reasonCode: params.reasonCode,
      reasonText: params.reasonText || '',
    }),
  });

export const deleteSO = (id: number | string, params: CancelOrDeleteSoParams) =>
  req<{ id: number; deleted: boolean }>(`/so/${id}`, {
    method: 'DELETE',
    body: JSON.stringify({
      reasonCode: params.reasonCode,
      reasonText: params.reasonText || '',
    }),
  });

export interface BulkCancelDeleteSoParams {
  soIds: (number | string)[];
  action?: 'CANCEL' | 'DELETE' | 'AUTO';
  reasonCode: string;
  reasonText?: string;
}

export const bulkCancelDeleteSO = (params: BulkCancelDeleteSoParams) =>
  req<{ success: boolean; processedCount: number; soIds: number[]; operations: { id: number; op: string }[] }>('/so/bulk-cancel-delete', {
    method: 'POST',
    body: JSON.stringify(params),
  });

// ── Rebate ────────────────────────────────────────────────────
export const fetchRebatePools = (params?: { userId?: number; year?: number; month?: number }) => {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))).toString();
  return req<RebatePool[]>(`/rebate/pools${qs ? `?${qs}` : ''}`);
};

export const fetchRebateLedger = (params?: { poolId?: number; soId?: number; custId?: string }) => {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))).toString();
  return req<RebateLedger[]>(`/rebate/ledger${qs ? `?${qs}` : ''}`);
};

export const fetchRebateClaims = (status?: string) =>
  req<RebateClaim[]>(`/rebate/claims${status ? `?status=${status}` : ''}`);

export const fetchRebateClaimDetail = (id: number) =>
  req<{
    claim: RebateClaim; lines: any[]; approvals: any[]; invoices: any[];
    totals?: any;
    /** เลขสาย RB ที่ใบนี้จะได้ — มีค่าเฉพาะตอนที่ยังไม่อนุมัติ (CnDocuNo ยังว่าง) */
    suggestedRbNo?: string | null;
  }>(`/rebate/claims/${id}`);

export const createRebateClaim = (payload: {
  /** ไม่บังคับแล้ว — ยอดสะสมอ่านจาก WINSpeed ส่วน pool คือ "งบที่จัดสรร" คนละเรื่อง */
  poolId?: number; claimAmt?: number; custId?: string; note?: string;
  lines?: any[]; invoices?: string[];
  customerRatio?: number; companyRatio?: number;
  customerAmount?: number; retainedAmount?: number;
  isSelfClaim?: boolean;
}) =>
  req<RebateClaim>('/rebate/claims', { method: 'POST', body: JSON.stringify(payload) });

// ── เอกสารคืนรีเบทของ WINSpeed (RB<รหัสผู้ขอ><ปี พ.ศ.>-<ลำดับ>) ──────────────
// WINSpeed ไม่ได้บันทึกว่าใครเป็นผู้ขอ (EmpID ว่างทุกใบ) อักษรในเลขที่เอกสาร
// จึงเป็นร่องรอยเดียว — ตั้งค่าที่บัญชีผู้ใช้ ดู migration 079

export type RebateDocCodeRow = {
  UserId: number; Username: string; DisplayName: string | null;
  EmpId: string | null; Role: string; RebateDocCode: string | null;
  /** the code automatic assignment would give (HISTORY = the WINSpeed series this person used, NAME = from the name) */
  suggested?: string | null;
  suggestedSource?: 'HISTORY' | 'NAME' | null;
};
export type RebateDocCodeEvidence = {
  SeriesCode: string; EmpCode: string; EmpName: string;
  DocCount: number; FirstDoc: string; LastDoc: string; TotalAmnt: number;
};

export const fetchRebateDocCodes = () =>
  req<{ assigned: RebateDocCodeRow[]; evidence: RebateDocCodeEvidence[] }>('/rebate/doc-codes');

// owner 2026-10-09: every salesperson and sales manager without a code gets one
export const autoAssignRebateDocCodes = () =>
  req<{ assigned: number; codes: { userId: number; code: string; source: string }[] }>('/rebate/doc-codes/auto-assign', { method: 'POST' });

export const setRebateDocCode = (userId: number, code: string | null) =>
  req<{ Id: number; Username: string; RebateDocCode: string | null }>(`/rebate/doc-codes/${userId}`, {
    method: 'PATCH', body: JSON.stringify({ code }),
  });

/** เลขที่ใบคืนรีเบทใบถัดไป อ่านลำดับล่าสุดจาก WINSpeed ไม่เก็บตัวนับของตัวเอง */
export const fetchNextRbNo = (userId?: number) => {
  const qs = userId ? `?userId=${userId}` : '';
  return req<{ docCode: string; beYear: string; lastDocuNo: string | null; suggested: string }>(`/rebate/next-rb-no${qs}`);
};

export const fetchRbReconciliation = (params: { from?: string; to?: string; onlyProblems?: boolean } = {}) => {
  const qs = new URLSearchParams();
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  if (params.onlyProblems) qs.set('onlyProblems', 'true');
  const suffix = qs.toString();
  return req<{ summary: Record<string, number>; rows: any[]; truncated: boolean }>(`/rebate/rb-reconciliation${suffix ? `?${suffix}` : ''}`);
};

export const approveRebateClaim = (id: number, docuNo?: string, note?: string) =>
  req<{ id: number; status: string; currentTier?: number; message?: string }>(`/rebate/claims/${id}/approve`, {
    method: 'POST', body: JSON.stringify({ docuNo, note }),
  });

export const rejectRebateClaim = (id: number, reason: string) =>
  req<{ id: number; status: string; message?: string }>(`/rebate/claims/${id}/reject`, {
    method: 'POST', body: JSON.stringify({ reason }),
  });

export const fetchRebateRegions = () =>
  req<{ regions: any[]; userAreas: any[] }>('/rebate/regions');

export const setUserRegion = (payload: { userId: number; regionCode: string; isPrimary?: boolean; expectedIsPrimary?: boolean | null }) =>
  req<{ success: boolean; message: string }>('/rebate/user-regions', { method: 'POST', body: JSON.stringify(payload) });

export const fetchRebateCandidates = () =>
  req<{ Id: number; Username: string; DisplayName: string; Role: string; IsActive: boolean; EmpCode?: string }[]>('/rebate/candidates');

export type RegionCoverage = {
  RegionCode: string; RegionName: string;
  UserId: number | null; Username: string | null; DisplayName: string | null;
  Role: string | null; IsActive: boolean | null; IsPrimary: boolean | null;
  Customers: number;
};

export const fetchRegionCoverage = () => req<RegionCoverage[]>('/rebate/regions/coverage');

export const createSaleRegion = (payload: { regionCode: string; regionName: string; description?: string }) =>
  req<{ ok: boolean; regionCode: string; regionName: string; message: string }>('/rebate/regions', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const updateSaleRegion = (code: string, payload: { regionName: string; description?: string; isActive?: boolean }) =>
  req<{ ok: boolean; regionCode: string; regionName: string; message: string }>(`/rebate/regions/${encodeURIComponent(code)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });

export const deleteSaleRegion = (code: string) =>
  req<{ ok: boolean; message: string }>(`/rebate/regions/${encodeURIComponent(code)}`, {
    method: 'DELETE',
  });

export const removeUserRegion = (userId: number, regionCode: string) =>
  req<{ ok: boolean }>(`/rebate/user-regions/${userId}/${encodeURIComponent(regionCode)}`, { method: 'DELETE' });

export const fetchRebateSummary = (init?: RequestInit) => req<RebateSummary[]>('/rebate/summary', init);

// ── Rebate Plan (FR-008/009) ──────────────────────────────────
export const fetchRebatePlans = (status?: string) =>
  req<import('../types').RebatePlan[]>(`/rebate/plans${status ? `?status=${status}` : ''}`);
export const createRebatePlan = (payload: {
  title?: string; refDoc?: string; goodCodePattern?: string; region?: string; returnType?: string;
  netPrice?: number; validFrom?: string; validTo?: string; allocatedAmount?: number; priority?: number; note?: string;
}) => req<import('../types').RebatePlan>('/rebate/plans', { method: 'POST', body: JSON.stringify(payload) });
export const updateRebatePlan = (id: number, patch: Record<string, unknown>) =>
  req<{ id: number; ok: boolean }>(`/rebate/plans/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
export const allocateRebatePlan = (id: number, payload: { salesUserId: number; amount: number; periodYear?: number; periodMonth?: number; note?: string }) =>
  req<{ ok: boolean; poolId: number; allocated: number }>(`/rebate/plans/${id}/allocate`, { method: 'POST', body: JSON.stringify(payload) });

// ── CN Rebate (dbo) ───────────────────────────────────────────
export const fetchCnRebateSummary = (params?: { year?: number; empId?: number }) => {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params || {}).filter(([,v]) => v !== undefined).map(([k,v])=>[k,String(v)]))).toString();
  return req<import('../types').CnRebateSummary[]>(`/rebate/cn-summary${qs ? `?${qs}` : ''}`);
};

export const fetchCnRebateList = (params?: { year?: number; empId?: number; custId?: string }) => {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params || {}).filter(([,v]) => v !== undefined).map(([k,v])=>[k,String(v)]))).toString();
  return req<import('../types').CnRebateRow[]>(`/rebate/cn-list${qs ? `?${qs}` : ''}`);
};

export const fetchCnRebateDetail = (soInvId: number) =>
  req<import('../types').CnRebateDetail[]>(`/rebate/cn-detail/${soInvId}`);

export const fetchVoucherSummary = () =>
  req<import('../types').VoucherSummary[]>('/rebate/voucher-summary');

export const fetchCouponCustomers = (params?: { empId?: number }) => {
  const qs = params?.empId ? `?empId=${params.empId}` : '';
  return req<import('../types').CouponCustomer[]>(`/rebate/coupons${qs}`);
};

export const fetchCouponDetail = (custId: string) =>
  req<import('../types').CouponRow[]>(`/rebate/coupons/${encodeURIComponent(custId)}`);

export const fetchCouponWorklist = (params?: { warningDays?: number }) => {
  const qs = params?.warningDays ? `?warningDays=${params.warningDays}` : '';
  return req<import('../types').CouponWorklistRow[]>(`/rebate/coupons-worklist${qs}`);
};

export const applyRebateClaimToBill = (claimId: number, targetSoId: number | string, discountAmt?: number) =>
  req<{ success: boolean; message: string; data: any }>(`/rebate/claims/${claimId}/apply-to-bill`, {
    method: 'POST',
    body: JSON.stringify({ soId: targetSoId, targetSoId, discountAmt })
  });

export interface CouponSettlementResult {
  settledCount: number;
  settlements: Array<{
    reservationId?: number;
    redemptionId: number;
    docuNo?: string;
    qty?: number;
    redemptionDocuNo?: string;
    nativeDocuNo?: string;
    matchedQty?: number;
    settledQty?: number;
    matchMethod?: string;
    couponId?: number;
    couponNo?: string;
  }>;
  ambiguous?: AmbiguousCut[];
  unmatched?: UnmatchedCut[];
  processedCoupons?: number;
  failedCoupons?: number;
  partial?: boolean;
  failures?: Array<{ code: string }>;
  note?: string;
  staleCleanup?: {
    cancelledWinSpeedCount?: number;
    expiredDraftCount?: number;
    totalCancelled?: number;
    cancelledWinspeed103?: number[];
    expiredDrafts?: number[];
  };
}

export interface CandidateReservation {
  id: string | number;
  carrierSoId?: string;
  carrierDocuNo?: string;
  plate?: string;
  reservedQty?: number;
  remainingReservedQty?: number;
  confirmDate?: string;
  createdAt?: string | null;
  beneficiaryCustId?: string;
  beneficiaryName?: string;
  beneficiaryCode?: string;
}

export interface AmbiguousCut {
  redemptionId?: number | string;
  couponId?: number;
  couponNo?: string;
  docuNo?: string;
  docuDate?: string;
  qty?: number;
  goodQty?: number;
  receiver?: string;
  plate?: string;
  reason?: string;
  candidateReservationIds?: Array<number | string>;
  candidateReservations?: CandidateReservation[];
  sourceDocumentHidden?: boolean;
  carrierDocumentsHidden?: boolean;
}

export interface UnmatchedCut {
  redemptionId: string | number;
  couponId?: number;
  couponNo?: string;
  docuNo: string;
  docuDate: string;
  goodQty: number;
  receiver?: string;
  plate?: string;
  reason: 'CUT_BEFORE_CONFIRM' | 'QTY_MISMATCH' | 'RECEIVER_MISMATCH' | 'NO_CANDIDATE' | 'AUTHORITATIVE_LINK_REQUIRED' | string;
  candidateReservations: CandidateReservation[];
}

export interface StaleDraftReservation {
  id: number;
  couponId: number;
  couponNo?: string | null;
  goodName?: string | null;
  carrierSoId: string | null;
  carrierDocuNo?: string | null;
  tripId?: number | null;
  tripNo?: string | null;
  tripPlate?: string | null;
  reservedQty: number;
  consumedQty?: number;
  remainingReservedQty?: number;
  beneficiaryCustId?: string | null;
  beneficiaryName?: string | null;
  createdAt?: string | null;
  expiresAt?: string | null;
  ageHours?: number | null;
  ageMinutes?: number | null;
  isExpired?: boolean;
  isOrphanDraft?: boolean;
}

export interface CouponSettlementQueueResult {
  unmatched: UnmatchedCut[];
  ambiguous: AmbiguousCut[];
  autoMatchableCount: number;
  staleDraftReservations: StaleDraftReservation[];
  checkedCoupons: number;
}

// R12 K-F4 — account books (read-only)
export type ActiveBooks = {
  books: { runCode: string; label: string; runFormat: string; lastNo: string; activeBook: 'I' | 'K' | null; activeAccount: 1 | 2 | null }[];
  cutsAwaitingInvoice: { account1: number; account2: number };
  note: string;
};
export type AccountMismatch = {
  RedemtionID: number; CutNo: string; CutDate: string; CouponNo: string; CouponSoNo: string;
  SOInvID: number; InvoiceNo: string; InvoiceDate: string; NetAmnt: number;
  book: 'I' | 'K'; account: 1 | 2; expectedInvoiceSeries: string; actualInvoiceSeries: string; message: string;
};
export const fetchActiveBooks = () => req<ActiveBooks>('/recon/active-books');
export const fetchAccountMismatches = (days = 60) =>
  req<{ days: number; count: number; data: AccountMismatch[] }>(`/recon/account-mismatches?days=${days}`);

export const fetchCouponSettlementQueue = (params?: { couponNo?: string }, init?: { silent?: boolean }) => {
  const qs = new URLSearchParams();
  if (params?.couponNo && params.couponNo.trim()) qs.set('couponNo', params.couponNo.trim());
  const str = qs.toString();
  return req<CouponSettlementQueueResult>(`/coupons/settlement-queue${str ? `?${str}` : ''}`, { silent: init?.silent ?? true });
};

export const settleCouponCuts = (couponId?: number) =>
  req<CouponSettlementResult>('/coupons/settle-cuts', {
    method: 'POST',
    body: JSON.stringify(couponId ? { couponId } : {}),
  });

export type NativeEditTarget = { redemptionId: number; lines: Array<{ couponId: number; qtyBefore: string }> };
export const verifyRedemptionDocument = (docNo: string, forEdit = false) =>
  req<{ status: 'PRESENT'; lineCount: number; editTarget?: NativeEditTarget } | { status: 'NOT_VERIFIED' }>(
    `/coupons/verify-redemption?docNo=${encodeURIComponent(docNo)}${forEdit ? '&forEdit=1' : ''}`,
  );
export const approveNativeEdit = (id: number, request: {
  operation: 'reduce' | 'cancel'; reason: string; items?: Array<{ couponId: number; qtyAfter: string }>;
}) => req<{ editId: string; operation: 'reduce' | 'cancel'; lineCount: number }>(
  `/coupons/native-edits/${id}/approval`, { method: 'POST', body: JSON.stringify(request) },
);

export const manualSettleCouponCut = (payload: {
  reservationId: string | number;
  redemptionId: string | number;
  reason: string;
  qty?: number;
  beneficiaryCustId?: string;
  overridePlate?: boolean;
  overrideBeneficiary?: boolean;
  overrideBeneficiaryReason?: string;
}) =>
  req<{
    success: boolean;
    settledQty: number;
    reservationId: string | number;
    redemptionId: string | number;
    status: string;
  }>('/coupons/manual-settle', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const manualSettleCouponDocument = (payload: {
  redemptionId: string | number;
  reason: string;
  items: Array<{ reservationId: string | number; couponId: number; qty: number; overridePlate?: boolean }>;
}) => req<{ success: boolean; redemptionId: number; settlements: Array<{ reservationId: number; couponId: number; settledQty: number; status: string }> }>(
  '/coupons/manual-settle-document', { method: 'POST', body: JSON.stringify(payload) },
);

export const fetchCouponReconcile = (couponId: number) =>
  req<any>(`/coupons/reconcile/${couponId}`);

export type NativeCutReviewItem = {
  authorizationId: number; code: string; docuNo: string | null; sourceHidden: boolean;
  releaseId?: string;
  resumeId?: string;
  recovery?: { restoredQty: string; settledAfter: string; openingSourceRestored: string };
};
export const fetchNativeCutReview = (cursor?: string) =>
  req<{ items: NativeCutReviewItem[]; nextCursor: string | null }>(
    `/coupons/native-review${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`, { silent: true },
  );
export const recordNativeCutHoldReview = (id: number, expectedCode: string, note: string) =>
  req<{ authorizationId: number; code: string; hold: 'UNCHANGED' }>(`/coupons/native-review/${id}/hold`, {
    method: 'POST', body: JSON.stringify({ expectedCode, note }), silent: true,
  });
export const releaseNativeEdit = (id: string, reason: string) =>
  req<{ editId: string; released: boolean }>(`/coupons/native-edits/${encodeURIComponent(id)}/release`, {
    method: 'POST', body: JSON.stringify({ reason }), silent: true,
  });
export const resumeNativeEdit = (id: string, reason: string) =>
  req<{ editId: string; resumed: boolean }>(`/coupons/native-edits/${encodeURIComponent(id)}/resume`, {
    method: 'POST', body: JSON.stringify({ reason }), silent: true,
  });

export const fetchCouponExpiry = (couponId: number) =>
  req<{
    couponId: number;
    docuDate: string;
    expiryDate: string;
    daysRemaining: number;
    isExpired: boolean;
    isWarning: boolean;
    isPolicyOverridden?: boolean;
    remainingTon: number;
  }>(`/coupons/${couponId}/expiry`);

// ── Giveaway (qty model + Org hierarchy + 98 master goods CRUD) ─
export const fetchGiveawayOrgRoster = () =>
  req<import('../types').GiveawayOrgRoster>('/giveaway/org-roster');

export const fetchGiveawayRegions = (year?: number) =>
  req<GiveawayRegion[]>(`/giveaway/regions${year ? `?year=${year}` : ''}`);

export const fetchGiveawayBudgetLines = (
  region: string,
  year?: number,
  options?: { salesUserId?: number | null; regionCode?: string | null; includeShared?: boolean }
) => {
  const qs = new URLSearchParams();
  if (region) qs.set('region', region);
  if (year) qs.set('year', String(year));
  if (options?.salesUserId != null) qs.set('salesUserId', String(options.salesUserId));
  if (options?.regionCode) qs.set('regionCode', options.regionCode);
  if (options?.includeShared === false) qs.set('includeShared', 'false');
  return req<GiveawayBudgetLine[]>(`/giveaway/budget-lines?${qs.toString()}`);
};

export const fetchGiveawayWithdrawals = (region?: string, year?: number, salesUserId?: number | null) => {
  const qs = new URLSearchParams();
  if (region) qs.set('region', region);
  if (year) qs.set('year', String(year));
  if (salesUserId != null) qs.set('salesUserId', String(salesUserId));
  return req<GiveawayWithdrawal[]>(`/giveaway/withdrawals${qs.toString() ? `?${qs}` : ''}`);
};

export const fetchGiveawayWithdrawalsDateReview = (region?: string, year?: number, salesUserId?: number | null) => {
  const qs = new URLSearchParams();
  if (region) qs.set('region', region);
  if (year) qs.set('year', String(year));
  if (salesUserId != null) qs.set('salesUserId', String(salesUserId));
  return req<GiveawayWithdrawal[]>(`/giveaway/withdrawals/date-review${qs.toString() ? `?${qs}` : ''}`);
};

export const syncGiveawayWinSpeedIc = () =>
  req<GiveawayIcSyncResult>('/giveaway/sync-winspeed-ic', { method: 'POST' });

export const fetchGiveawayStockReconcile = (year?: number) =>
  req<GiveawayStockReconcileResponse>(`/giveaway/stock-reconcile${year ? `?year=${year}` : ''}`);

export const fetchGiveawayIcQuarantine = (params?: { year?: number; status?: string }) => {
  const qs = new URLSearchParams();
  if (params?.year) qs.set('year', String(params.year));
  if (params?.status) qs.set('status', params.status);
  return req<GiveawayIcQuarantineResponse>(`/giveaway/ic-quarantine${qs.toString() ? `?${qs}` : ''}`);
};

export const resolveGiveawayIcQuarantine = (
  withdrawalId: number,
  payload: { action: 'APPLY_TO_QUOTA' | 'REASSIGN_USER' | 'ACK_SOURCE_CANCELLED'; targetUserId?: number; note: string }
) =>
  req<{ ok: boolean; status?: string; message?: string }>(`/giveaway/ic-quarantine/${withdrawalId}/resolve`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const fetchGiveawayHandoutQueue = (params?: { tab?: 'PENDING' | 'ISSUED' | 'VOIDED'; soId?: number | string; year?: number }) => {
  const qs = new URLSearchParams();
  if (params?.tab) qs.set('tab', params.tab);
  if (params?.soId != null && String(params.soId) !== '') qs.set('soId', String(params.soId));
  if (params?.year) qs.set('year', String(params.year));
  return req<GiveawayHandoutQueueResponse>(`/giveaway/handout-queue${qs.toString() ? `?${qs}` : ''}`);
};

export const issueNativeGiveaway703 = (payload: NativeGiveaway703IssuePayload) =>
  req<NativeGiveaway703IssueResponse>('/giveaway/native-703/issue', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const voidNativeGiveaway703 = (docuId: number, payload: { reason: string }) =>
  req<{ ok: boolean; docuId: number; docuNo: string; status: string }>(`/giveaway/native-703/${docuId}/void`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const fetchNativeGiveaway703Print = (docuId: number) =>
  req<NativeGiveaway703PrintData>(`/giveaway/native-703/${docuId}/print`);

export const fetchGiveawayItems = (params?: string | { brand?: string; includeInactive?: boolean }) => {
  const sp = new URLSearchParams();
  if (typeof params === 'string') {
    if (params) sp.set('brand', params);
  } else if (params) {
    if (params.brand) sp.set('brand', params.brand);
    if (params.includeInactive) sp.set('includeInactive', 'true');
  }
  const qs = sp.toString() ? `?${sp.toString()}` : '';
  return req<GiveawayItem[]>(`/giveaway/items${qs}`);
};

export type GiveawayLoanOption = { Id:number; SalesUserId:number; Region:string; DisplayName:string; GoodId:string;
  GoodName:string; ItemName:string; RemainingQty:number; canBorrowInto:boolean; GoodCode?:string|null;
  PositionCode?:string|null; PositionName?:string|null; OpenDraftQty?:number; LendableQty?:number;
  CentralNetStock?:number|null; PeriodYear?:number; BudgetQty?:number; WithdrawnQty?:number; EmpCode?:string|null; EmpName?:string|null; RegionCode?:string|null };
export type GiveawayLoanCentralStock = {
  wsStock: number;
  unmatchedApp: number;
  openDraftsAllUsers: number;
  centralNetAvailable: number;
  stockVerified: boolean;
};
export type GiveawayLoanLenderRow = {
  BudgetId?: number;
  LenderBudgetId?: number;
  SalesUserId: number;
  EmpCode?: string | null;
  DisplayName: string;
  EmpName?: string | null;
  PositionCode?: string | null;
  PositionName?: string | null;
  Region: string;
  RegionCode?: string | null;
  GoodId: string;
  GoodCode?: string | null;
  GoodName?: string | null;
  PeriodYear: number;
  BudgetQty?: number;
  WithdrawnQty?: number;
  RemainingQty: number;
  OpenDraftQty: number;
  LendableQty?: number;
  NetAvailable?: number;
};
export type GiveawayQuotaLoan = { id:number; status:string; revision:number; quantity:number; returnedQty:number;
  outstanding:number; lenderName:string; borrowerName:string; goodName:string; reason:string|null; isOpening:boolean;
  canDecide:boolean; canCancel:boolean; canRepay:boolean; borrowerBudgetId?:number|null; goodCode?:string|null };
export const fetchGiveawayLoanOptions = (year:number,borrowerBudgetId?:number) =>
  req<{database:string;items:GiveawayLoanOption[]}>(`/giveaway/quota-loans/options?year=${year}${borrowerBudgetId?`&borrowerBudgetId=${borrowerBudgetId}`:''}`);
export const fetchGiveawayQuotaLoanLenders = (params: { goodId: string | number; periodYear: number; excludeUserId?: number | null }) => {
  const qs = new URLSearchParams();
  qs.set('goodId', String(params.goodId));
  qs.set('periodYear', String(params.periodYear));
  if (params.excludeUserId != null) qs.set('excludeUserId', String(params.excludeUserId));
  return req<{ database?: string; centralStock: GiveawayLoanCentralStock; lenders: GiveawayLoanLenderRow[] }>(`/giveaway/quota-loans/lenders?${qs.toString()}`);
};
export const fetchGiveawayQuotaLoans = (before?:number) => req<{database:string;items:GiveawayQuotaLoan[];nextCursor?:number|null}>(`/giveaway/quota-loans${before?`?before=${before}`:''}`);
export const createGiveawayQuotaLoan = (input:{requestId:string;expectedDatabase:string;lenderBudgetId:number;borrowerBudgetId?:number|null;borrowerUserId?:number;quantity:string|number;reason:string}) =>
  req<{Id:number;replayed:boolean}>('/giveaway/quota-loans/requests',{method:'POST',body:JSON.stringify(input)});
export const decideGiveawayQuotaLoan = (id:number,input:{expectedDatabase:string;revision:number;action:'approve'|'reject'|'cancel';reason:string}) =>
  req(`/giveaway/quota-loans/${id}/decision`,{method:'POST',body:JSON.stringify(input)});
export const repayGiveawayQuotaLoan = (id:number,input:{requestId:string;expectedDatabase:string;quantity:string;reason:string}) =>
  req(`/giveaway/quota-loans/${id}/repay`,{method:'POST',body:JSON.stringify(input)});

export const createGiveawayWithdrawal = (payload: {
  region: string; brand?: string; itemName?: string; goodId?: string; goodCode?: string; goodName?: string;
  salesUserId?: number | null; qty: number; issueMonth?: number; periodYear?: number; custId?: string; note?: string;
}) => req<{ ok: boolean; status: GiveawayBudgetLine | null; isOverBudget: boolean }>(
  '/giveaway/withdrawals', { method: 'POST', body: JSON.stringify(payload) });

export const setGiveawayBudgetLine = (payload: {
  region: string; regionCode?: string | null; salesUserId?: number | null;
  brand?: string; itemName?: string; goodId?: string | null; goodCode?: string | null; goodName?: string | null;
  budgetQty: number; periodYear?: number; empId?: string | null; empCode?: string | null; reason?: string;
}) => req<{ ok: boolean; id?: number; warning?: string | null }>('/giveaway/budgets', { method: 'POST', body: JSON.stringify(payload) });

export const updateGiveawayBudgetLine = (
  id: number,
  payload: {
    expectedToken: string;
    region?: string; regionCode?: string | null; salesUserId?: number | null;
    brand?: string; itemName?: string; goodId?: string | null; goodCode?: string | null; goodName?: string | null;
    budgetQty?: number; empId?: string | null; empCode?: string | null; reason?: string;
  }
) => req<{ ok: boolean; id: number; warning?: string | null }>(`/giveaway/budgets/${id}`, {
  method: 'PUT',
  body: JSON.stringify(payload),
});

export const deleteGiveawayBudgetLine = (id: number, options: { expectedToken: string; force?: boolean; reason?: string }) => {
  const qs = new URLSearchParams();
  if (options?.force) qs.set('force', 'true');
  if (options?.reason) qs.set('reason', options.reason);
  const queryStr = qs.toString() ? `?${qs.toString()}` : '';
  return req<{ ok: boolean; id: number }>(`/giveaway/budgets/${id}${queryStr}`, { method: 'DELETE', body: JSON.stringify({ expectedToken: options.expectedToken }) });
};

// ── New Rebate Pool (FIFO Ledger + Manager Approval + Nov 1 Conversion) ──
/** Discount limits in force (App Settings REBATE_STANDARD_LIMIT_PER_TON / REBATE_MAX_LIMIT_PER_TON). */
export const fetchRebatePoolLimits = () => req<{ standard: number; max: number; step: number }>('/rebate-pool/limits');

// Owner, 22 Nov 2026: a customer's usable Rebate tickets, for a price-0 ticket line in a bill.
export type UsableRebateTicket = { id: number; ticketNo: string; goodId: number; goodCode: string; goodName: string;
  issuedTon: string; remainingTon: string; issuedDate: string; expiryDate: string; status: string };
export const fetchUsableRebateTickets = (custId: string) =>
  req<{ custId: number; tickets: UsableRebateTicket[] }>(`/rebate-pool/tickets/usable?custId=${encodeURIComponent(custId)}`);

export const calculateRebatePoolOrder = (payload: {
  basePrice: number;
  sellingPrice: number;
  qtyTons: number;
  isCashDiscount?: boolean;
}) => req<import('../types').RebateCalculationResult>('/rebate-pool/calculate', {
  method: 'POST',
  body: JSON.stringify(payload),
});

export const fetchRebatePoolLedger = (params?: {
  custId?: number | string;
  approvalStatus?: string;
  status?: string;
  limit?: number;
}) => {
  const qs = new URLSearchParams();
  if (params?.custId) qs.set('custId', String(params.custId));
  if (params?.approvalStatus) qs.set('approvalStatus', params.approvalStatus);
  if (params?.status) qs.set('status', params.status);
  if (params?.limit) qs.set('limit', String(params.limit));
  return req<import('../types').RebatePoolLedgerEntry[]>(`/rebate-pool/ledger${qs.toString() ? `?${qs}` : ''}`);
};

export const createRebatePoolLedger = (payload: {
  custId: number;
  custCode?: string;
  custName?: string;
  goodId?: number;
  goodCode?: string;
  goodName?: string;
  qtyTons: number;
  basePrice: number;
  sellingPrice: number;
  isCashDiscount?: boolean;
  earnedDate?: string;
  docNo?: string;
  soId?: number;
  soLineId?: number;
}) => req<{ calculation: import('../types').RebateCalculationResult; ledger: import('../types').RebatePoolLedgerEntry }>('/rebate-pool/ledger', {
  method: 'POST',
  body: JSON.stringify(payload),
});

export const approveRebatePoolLedger = (id: number, note?: string) =>
  req<import('../types').RebatePoolLedgerEntry>(`/rebate-pool/ledger/${id}/approve`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  });

export const rejectRebatePoolLedger = (id: number, note: string) =>
  req<import('../types').RebatePoolLedgerEntry>(`/rebate-pool/ledger/${id}/reject`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  });

export const fetchRebatePoolCustomerQueue = (custId: number | string, asOfDate?: string) =>
  req<import('../types').RebateCustomerQueue>(`/rebate-pool/queue/${custId}${asOfDate ? `?asOfDate=${encodeURIComponent(asOfDate)}` : ''}`);

export type RebateCustomerOverview = { asOfDate: string; nextAfter: number | null; items: Array<{
  custId: number; custCode: string | null; custName: string | null; status: 'ready' | 'needs_review';
  balance: number | null; openingBalance: number | null;
}> };
export const fetchRebateCustomerOverview = (after: number, search: string) => {
  const qs = new URLSearchParams({ after: String(after), limit: '10', search });
  return req<RebateCustomerOverview>(`/rebate-pool/customers?${qs}`, { silent: true });
};
export type RebateConversionRequestItem = { id:number; custId:number; custCode:string|null; custName:string|null;
  goodName:string|null; status:string; createdAtUtc:string; canCancel:boolean; canDecide:boolean; amount?:number; tons?:number };
export const fetchRebateConversionRequests = () => req<{items:RebateConversionRequestItem[];limit:number;database:string}>('/rebate-pool/conversion-requests', {silent:true});
export const submitRebateConversionRequest = (payload:{requestId:string;expectedDatabase:string;custId:number;goodId:number;standingYear:number;
  note:string;requestedTons?:number;convertAllEligible?:boolean;expiryDate?:string}) =>
  req<{id:number;status:string;replayed:boolean}>('/rebate-pool/conversion-requests', {method:'POST',body:JSON.stringify(payload),silent:true});
export const decideRebateConversionRequest = (id:number,action:'approve'|'reject'|'cancel',reason:string,expectedDatabase:string) =>
  req<{id:number;status:string;replayed:boolean}>(`/rebate-pool/conversion-requests/${id}/${action}`,
    {method:'POST',body:JSON.stringify({reason,expectedDatabase}),silent:true});

export const fetchRebatePoolAlerts = (year?: number) =>
  req<import('../types').RebateConversionAlertItem[]>(`/rebate-pool/alerts${year ? `?year=${year}` : ''}`);

export const triggerRebatePoolNovemberCheck = (payload?: { asOfDate?: string; force?: boolean }) =>
  req<{ triggered: boolean; reason?: string; asOfDate: string; promotedCount: number; alertsCreated: number; alerts: any[] }>(
    '/rebate-pool/alerts/check',
    { method: 'POST', body: JSON.stringify(payload || {}) }
  );

export const fetchOct31StandingPrices = (year?: number) =>
  req<{ standingYear: number; items: import('../types').Oct31StandingPriceItem[] }>(
    `/rebate-pool/oct31-prices${year ? `?year=${year}` : ''}`
  );

export const snapshotOct31StandingPrices = (payload: {
  standingYear?: number;
  entries?: { goodId: number; goodCode?: string; goodName?: string; basePrice: number; note?: string }[];
}) => req<{ standingYear: number; count: number; items: import('../types').Oct31StandingPriceItem[];
  skipped?: { goodId: number; goodCode: string; reason: string }[] }>(
  '/rebate-pool/oct31-prices/snapshot',
  { method: 'POST', body: JSON.stringify(payload) }
);

export const fetchRebateConversions = (custId?: number | string, limit?: number) => {
  const qs = new URLSearchParams();
  if (custId) qs.set('custId', String(custId));
  if (limit) qs.set('limit', String(limit));
  return req<import('../types').RebateConversionRecord[]>(`/rebate-pool/conversions${qs.toString() ? `?${qs}` : ''}`);
};

export const executeManualRebateConversion = (payload: {
  requestId: string;
  custId: number;
  goodId: number;
  standingYear?: number;
  requestedAmountBaht?: number;
  requestedTons?: number;
  convertAllEligible?: boolean;
  maturedOnly?: boolean;
  expiryDate?: string;
  executionMode: 'MANUAL';
  note: string;
}) => req<{ conversion: import('../types').RebateConversionRecord; ticket: { id: number; expiryDate: string }; replayed: boolean }>(
  '/rebate-pool/conversions/execute',
  { method: 'POST', body: JSON.stringify(payload) }
);

// R12 item 8 — quota settings audit trail
export type GiveawayBudgetHistory = {
  changes: { Id: number; EntityId: string; Action: string; BeforeJson: string | null; AfterJson: string | null; ReasonText: string | null; UserId: string; UserName?: string; CreatedAt: string }[];
  borrows: { Id: number; Status: string; Brand: string; ItemName: string; Qty: number; RequestedAt: string; RequesterName: string; LenderName: string }[];
};
export const fetchGiveawayBudgetHistory = (region: string, year?: number) =>
  req<GiveawayBudgetHistory>(`/giveaway/budget-history?region=${encodeURIComponent(region)}${year ? `&year=${year}` : ''}`);

// ── Quotation ─────────────────────────────────────────────────
export const fetchQuotations = (status?: string) =>
  req<Quotation[]>(`/quotation${status ? `?status=${status}` : ''}`);

export const fetchQuotation = (id: number) => req<Quotation>(`/quotation/${id}`);

export const fetchQuotationPriceCoverage = (lines: { goodId: string; goodCode?: string; pricePerTon: number; isGiveaway?: boolean }[]) =>
  req<{ missingCostLineIndexes: number[] }>('/quotation/price-coverage', { method: 'POST', body: JSON.stringify({ lines }) });

export const createQuotation = (payload: {
  custId: string; custName: string; validUntil?: string; validDays?: number; remark?: string;
  soPrefix?: 'I' | 'K';
  /** ADMIN/MANAGER/C_LEVEL/COUNTER_SALES: create the quotation on behalf of another sales user */
  salesUserId?: number;
  lines: { goodId: string; goodCode: string; goodName: string; qtyTon: number; pricePerTon: number; netPricePerTon: number }[];
}) => req<{
  id: number;
  quoteNo: string;
  missingCost?: boolean;
  winspeedQuoteSoid?: number;
  winspeedQuoteNo?: string;
  winspeedEstimateId?: number;
  winspeedEstimateNo?: string;
}>('/quotation', { method: 'POST', body: JSON.stringify(payload) });

export const updateQuotationStatus = (id: number, status: string) =>
  req<{ id: number; status: string; sourceSoCount?: number }>(`/quotation/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) });


export const createQuotationFromSoTrip = (payload: {
  soIds: Array<number | string>;
  sourceRefs?: string[];
  validDays?: number;
  validUntil?: string;
  remark?: string;
  salesUserId?: number | string;
}) =>
  req<{
    id: number;
    quoteNo: string;
    sourceSoIds: number[];
    sourceWfRefs: string[];
    lineCount: number;
    missingCost?: boolean;
    validUntil: string;
    winspeedQuoteSoid?: number;
    winspeedQuoteNo?: string;
    winspeedEstimateId?: number;
    winspeedEstimateNo?: string;
  }>('/quotation/from-so-trip', { method: 'POST', body: JSON.stringify(payload) });

export interface QuotationExtendPreviewLine extends QuotationLine {
  CurrentAnnouncedPrice?: number | null;
  PriceDiff?: number | null;
  PriceStatus?: string;
  MissingCost?: boolean;
}

export interface QuotationExtendPreview {
  id: number;
  quoteNo: string;
  custId: string;
  custName: string;
  status: string;
  currentValidUntil: string | null;
  today: string;
  hasMaePui: boolean;
  maxValidDays: number | null;
  maePuiMaxValidDays: number;
  maxValidUntil: string | null;
  requiresPriceReview: boolean;
  lines: QuotationExtendPreviewLine[];
}

export const fetchQuotationExtendPreview = (id: number) =>
  req<QuotationExtendPreview>(`/quotation/${id}/extend-preview`);

export const extendQuotationValidity = (
  id: number,
  payload: {
    validDays?: number;
    validUntil?: string;
    priceReviewed?: boolean;
    lines?: Array<{ lineNum?: number; id?: number; goodId: string; pricePerTon: number }>;
  }
) =>
  req<{
    id: number;
    validUntil: string;
    hasMaePui?: boolean;
    priceReviewed?: boolean;
    updatedPriceCount?: number;
    missingCost?: boolean;
  }>(`/quotation/${id}/valid-until`, { method: 'PATCH', body: JSON.stringify(payload) });

// ── TruckScale (MySQL) ถูกลบออกถาวรเมื่อ 04/09/2569 ───────────
// เดิมมี pingTruckScale · fetchTruckScaleWeigh · fetchTruckScaleDetail ·
// fetchTruckScaleForSO · fetchTsSyncStatus · runTsSync · fetchWeighInbox ·
// matchWeighInbox — ทั้งหมดเรียก /api/truckscale ซึ่งไม่มีอยู่แล้ว
// แหล่งข้อมูลการชั่งเดียวคือ dbo.WGHD อ่านผ่าน fetchWeighingReport / fetchWeighLive

export interface PaginatedResponse<T> {
  data: T[];
  pagination: { page: number; limit: number; total: number; totalPages: number };
}

// ── Reconciliation Workbench (FR-027) ─────────────────────────
export type ReconCheck = 'WEIGH' | 'INVOICE';
export interface ReconResolutionInfo { status: 'RESOLVED' | 'IGNORED'; note: string | null; }
export interface ReconInvoiceItem {
  soInvId: number;
  docuNo: string;
  docuDate: string | null;
  docuType: number;
  docuStatus: string;
  postGL: string | null;
  postGLDate: string | null;
  postId: string | null;
  lineQty: number | null;
  lineAmnt: number | null;
  provenance: string;
}

export interface ReconCase {
  soId: string; wfRef: string | null; custName: string; truckPlate: string | null;
  shipDate: string; wsDocuNo: string | null; soDocuNo: string | null; wsInvoiceNo: string | null;
  wsInvoiceId: number | null; wsInvoiceDate: string | null;
  wsInvoiceType: string | null; wsPostId: number | string | null;

  // 1. Fulfillment
  fulfillmentStatus: 'SHIPPED' | 'NOT_SHIPPED' | 'CANCELLED' | 'UNKNOWN';
  netApp: number | null; netTs: number | null; variance: number | null;
  tsMatchBy: string | null; tsFallbackMovebill: string | null;
  movebill: string | null; scaleNo: number | null;
  weigh: 'MATCHED' | 'VARIANCE' | 'NO_WEIGH' | 'UNLINKED' | 'TS_NOT_FOUND' | 'TS_UNAVAILABLE' | 'CANDIDATE_MATCH';

  // 2. Invoices
  invoiceStatus: 'INVOICE_FOUND' | 'PARTIAL_INVOICED' | 'NO_INVOICE' | 'CANCELLED' | 'CANDIDATE_INVOICE';
  invoices: ReconInvoiceItem[];
  invoiceCount: number;
  totalOrderedQty?: number;
  totalInvoicedQty: number;
  totalInvoicedAmount: number;

  // 3. GL
  nativeGlPostingFlag: 'Y' | 'N' | 'MIXED' | null;
  verifiedGlStatus: 'VERIFIED_GL' | 'UNPOSTED_GL' | 'FLAGGED_BUT_NO_GL' | 'INCONSISTENT' | 'NO_GL' | 'PARTIAL_GL';
  glDocuNo: string | null;
  glDocuDate: string | null;
  glJourId: string | null;
  glTotalAmnt: number | null;

  // 4. Operational & Posting Readiness
  operationalReadiness: 'QUALIFIED' | 'BLOCKED';
  readinessReasons: string[];
  nativePostingReadiness: 'UNVERIFIED_CONTRACT';

  // Resolutions & Overall
  weighResolution: ReconResolutionInfo | null;
  invoiceResolution: ReconResolutionInfo | null;
  overall: 'OK' | 'EXCEPTION' | 'RESOLVED' | 'AMBIGUOUS';
  tsAvailable: boolean;

  // Legacy compatibility fields
  postInvoiceStatus: 'READY' | 'POSTED' | 'UNVERIFIED';
  readyForPostInvoice: boolean;
  invoice: 'MATCHED' | 'PENDING' | 'CANCELLED';
}

export interface ReconSummary {
  total: number;
  ok: number;
  exception: number;
  resolved: number;
  ambiguous: number;
  operationallyQualified: number;
  operationallyBlocked: number;
  invoiceFound: number;
  partialInvoiced?: number;
  noInvoice: number;
  glVerified: number;
  glUnposted: number;
  glInconsistent: number;
  tsAvailable: boolean;
  // Legacy compatibility:
  readyForPostInvoice: number;
  postedInvoice: number;
}
// fresh: read WinSpeed again instead of the list shared for a minute (the refresh button).
export const fetchReconSummary = (days = 7, fresh = false) =>
  req<ReconSummary>(`/recon/summary?days=${days}${fresh ? '&fresh=1' : ''}`, { silent: true });
export const fetchReconCases = (days = 7, status?: string, fresh = false) =>
  req<ReconCase[]>(`/recon/cases?days=${days}${status ? `&status=${status}` : ''}${fresh ? '&fresh=1' : ''}`);
export const resolveReconCase = (
  soId: string,
  body: { checkType: ReconCheck; action: 'RESOLVE' | 'IGNORE'; note?: string; wfRef?: string | null },
) => req<{ soId: string; checkType: string; status: string }>(`/recon/${encodeURIComponent(soId)}/resolve`, {
  method: 'POST', body: JSON.stringify(body),
});

// ── Ops / Observability (FR-030) ──────────────────────────────
export interface OpsStatus {
  version: string; env: string; startedAt: string; uptimeSec: number;
  requests: number; errors: number; lastErrorAt: string | null;
  byStatus: Record<string, number>; alertConfigured: boolean;
  openDeviceAlerts?: number;
  db: { sqlserver: string; weighing?: string };
  performance?: {
    activeRequests: number; peakRequests: number;
    timings: { operation: string; count: number; averageMs: number; maxMs: number; slowCount: number; p95UpperBoundMs: number | string }[];
  };
}
export interface OpsError {
  Id?: number; OccurredAt?: string; at?: string;
  Level?: string; level?: string; Source?: string; source?: string;
  Message?: string; message?: string; ReqMethod?: string; method?: string;
  ReqPath?: string; path?: string; StatusCode?: number; status?: number; AppVersion?: string;
}
export const fetchOpsStatus = () => req<OpsStatus>('/ops/status', { silent: true });
export const fetchOpsErrors = (limit = 50) => req<{ source: string; errors: OpsError[] }>(`/ops/errors?limit=${limit}`);
export const testOpsAlert = () => req<{ ok: boolean; message: string }>('/ops/test-alert', { method: 'POST', body: '{}' });

export interface UserActivitySlotSummary {
  slot: number;
  time: string;
  activeUsers: number;
  totalRequests: number;
}
export interface UserActivityItem {
  userId: number;
  username: string;
  displayName: string;
  role: string;
  activeSlotsCount: number;
  totalRequests: number;
  firstActiveTime: string;
  lastActiveTime: string;
  lastActiveAt: string;
  deviceSummary?: {
    totalDevices: number;
    sharedAlertCount: number;
    hasSharedAlert: boolean;
    primaryDeviceLabel: string | null;
  };
}
export interface UserActivityResponse {
  date: string;
  currentSlot: number;
  activeNowCount: number;
  totalActiveUsersToday: number;
  peakConcurrency: number;
  totalRequestsToday: number;
  slots: UserActivitySlotSummary[];
  users: UserActivityItem[];
}

export const fetchUserActivity = (date?: string) =>
  req<UserActivityResponse>(`/ops/user-activity${date ? `?date=${encodeURIComponent(date)}` : ''}`);
export const clearOpsErrors = () =>
  req<{ ok: boolean; message: string }>('/ops/errors/clear', { method: 'POST', body: '{}' });
export const syncDatabaseUsers = (targetDb: string) =>
  req<{ ok: boolean; message: string; synced?: { users: number; roles: number; permissions: number; memberships: number } }>('/ops/sync-users', {
    method: 'POST',
    body: JSON.stringify({ targetDb }),
  });

// ── Device Audit Trail & Shared-Device Detection (Migration 320) ──
export type DeviceAlertStatus = 'OPEN' | 'ACKNOWLEDGED' | 'RESOLVED' | 'DISMISSED_KIOSK';

export interface DeviceAuditUserBinding {
  userId: number;
  username: string;
  displayName: string;
  role: string;
  positionName?: string | null;
  loginCount: number;
  requestCount: number;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  lastLoginAt?: string | null;
  lastIpAddress?: string | null;
  lastAuthMethod?: string | null;
  isAdmin?: boolean;
}

export interface DeviceRegistryItem {
  deviceId: string;
  signatureHash?: string | null;
  deviceType: string;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  gpuRenderer?: string | null;
  screenSpec?: string | null;
  lastIpAddress?: string | null;
  lastUserAgent?: string | null;
  deviceLabel?: string | null;
  assignedOwnerUserId?: number | null;
  assignedOwnerName?: string | null;
  assignedOwnerUsername?: string | null;
  assetTag?: string | null;
  companySimPhone?: string | null;
  isAllowedShared: boolean;
  sharedReason?: string | null;
  adminNotes?: string | null;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  totalRequests: number;
  isOnline?: boolean;
  userCount?: number;
  nonAdminUserCount?: number;
  hasOpenAlert?: boolean;
  users?: DeviceAuditUserBinding[];
}

export interface DeviceSecurityAlertItem {
  alertId: number;
  deviceId: string;
  severity: string;
  alertType: string;
  status: DeviceAlertStatus;
  userIdsCsv?: string;
  userCount: number;
  triggerUserId?: number;
  previousUserId?: number | null;
  summary: string;
  firstDetectedAt?: string | null;
  lastDetectedAt?: string | null;
  occurrenceCount?: number;
  resolvedBy?: number | null;
  resolvedByName?: string | null;
  resolvedAt?: string | null;
  resolutionNote?: string | null;
  deviceLabel?: string | null;
  deviceType?: string | null;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  gpuRenderer?: string | null;
  lastIpAddress?: string | null;
  assignedOwnerUserId?: number | null;
  assignedOwnerName?: string | null;
  isAllowedShared?: boolean;
  users?: DeviceAuditUserBinding[];
}

export interface DeviceSoftSignatureHint {
  signatureHash: string;
  ipAddress: string;
  deviceIds: string[];
  deviceCount: number;
  userCount: number;
  users: Array<{ userId: number; username: string; displayName: string; role?: string }>;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  lastSeenAt?: string | null;
}

export interface DeviceUserProfileDevice {
  deviceId: string;
  deviceLabel?: string | null;
  deviceType?: string | null;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  lastIpAddress?: string | null;
  isAllowedShared?: boolean;
  isOwner?: boolean;
  isPrimary?: boolean;
  isOnline?: boolean;
  hasOpenAlert?: boolean;
  usagePct?: number;
  loginCount: number;
  requestCount: number;
  firstSeenAt?: string | null;
  lastSeenAt?: string | null;
  lastLoginAt?: string | null;
  lastAuthMethod?: string | null;
}

export interface DeviceUserProfileItem {
  userId: number;
  username: string;
  displayName: string;
  role: string;
  positionName?: string | null;
  totalDevices: number;
  totalRequests: number;
  isOnline?: boolean;
  hasSharedAlert?: boolean;
  sharedAlertCount?: number;
  lastSeenAt?: string | null;
  primaryDevice?: DeviceUserProfileDevice | null;
  devices: DeviceUserProfileDevice[];
}

export interface DeviceAuditOverviewResponse {
  days: number;
  canManage: boolean;
  linePushEnabled: boolean;
  kpis: {
    openCriticalAlerts: number;
    totalDevices: number;
    onlineDevices: number;
    allowedSharedDevices: number;
    usersTracked: number;
    softSignatureHints: number;
  };
  alerts: DeviceSecurityAlertItem[];
  softHints: DeviceSoftSignatureHint[];
  users: DeviceUserProfileItem[];
  devices: DeviceRegistryItem[];
  allUsers?: Array<{ id: number; username: string; displayName: string; role?: string; positionName?: string | null }>;
}

export interface DeviceForensicActionRow {
  id: number;
  createdAt: string;
  actorUserId: number;
  actorUsername?: string | null;
  actorDisplayName?: string | null;
  actorRole?: string | null;
  effectiveUserId?: number | null;
  effectiveUsername?: string | null;
  effectiveDisplayName?: string | null;
  isAccessAs?: boolean;
  method: string;
  path: string;
  actionLabel: string;
  statusCode: number;
  durationMs?: number | null;
  ipAddress?: string | null;
}

export interface DeviceForensicDetailResponse {
  device: DeviceRegistryItem;
  users: DeviceAuditUserBinding[];
  actions: DeviceForensicActionRow[];
  ips: Array<{ ipAddress: string; hitCount: number; lastSeenAt?: string | null }>;
}

export const fetchDeviceAuditOverview = (params?: {
  days?: number;
  search?: string;
  onlyShared?: boolean;
  onlyOpenAlerts?: boolean;
}) => {
  const qs = new URLSearchParams();
  if (params?.days !== undefined) qs.set('days', String(params.days));
  if (params?.search && params.search.trim()) qs.set('search', params.search.trim());
  if (params?.onlyShared) qs.set('onlyShared', 'true');
  if (params?.onlyOpenAlerts) qs.set('onlyOpenAlerts', 'true');
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return req<DeviceAuditOverviewResponse>(`/ops/devices/overview${suffix}`);
};

export const fetchDeviceForensicDetail = (
  deviceId: string,
  params?: { days?: number; userId?: number; limit?: number }
) => {
  const qs = new URLSearchParams();
  if (params?.days !== undefined) qs.set('days', String(params.days));
  if (params?.userId !== undefined) qs.set('userId', String(params.userId));
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return req<DeviceForensicDetailResponse>(`/ops/devices/${encodeURIComponent(deviceId)}/detail${suffix}`);
};

export const updateDeviceRegistry = (
  deviceId: string,
  payload: {
    deviceLabel?: string | null;
    assignedOwnerUserId?: number | null;
    assetTag?: string | null;
    companySimPhone?: string | null;
    isAllowedShared?: boolean;
    sharedReason?: string | null;
    adminNotes?: string | null;
  }
) =>
  req<{ ok: boolean; device?: DeviceRegistryItem }>(`/ops/devices/${encodeURIComponent(deviceId)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });

export const resolveDeviceAlert = (
  alertId: number,
  payload: {
    status: 'ACKNOWLEDGED' | 'RESOLVED' | 'DISMISSED_KIOSK';
    note?: string;
    markAllowedShared?: boolean;
  }
) =>
  req<{ ok: boolean; alert?: DeviceSecurityAlertItem }>(`/ops/devices/alerts/${alertId}/resolve`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });

export const fetchDeviceAlertSettings = () =>
  req<{ linePushEnabled: boolean }>('/ops/devices/settings');

export const saveDeviceAlertSettings = (linePushEnabled: boolean) =>
  req<{ ok: boolean; linePushEnabled: boolean }>('/ops/devices/settings', {
    method: 'PUT',
    body: JSON.stringify({ linePushEnabled }),
  });

// ── Approval Policy (FR-028) ──────────────────────────────────
export interface ApprovalPolicy {
  Id: number; CaseType: string; MinAmount: number | null; MaxAmount: number | null;
  RequiredRole: string; EffectiveFrom: string; EffectiveTo: string | null;
  IsActive: boolean; Note: string | null; CreatedByName?: string;
}
export const fetchPolicies = () => req<ApprovalPolicy[]>('/policy');
export const createPolicy = (b: Partial<ApprovalPolicy> & { caseType: string; requiredRole: string; minAmount?: number | null; maxAmount?: number | null; note?: string }) =>
  req<{ id: number }>('/policy', { method: 'POST', body: JSON.stringify(b) });
export const updatePolicy = (id: number, b: Record<string, unknown>) =>
  req<{ ok: boolean }>(`/policy/${id}`, { method: 'PUT', body: JSON.stringify(b) });
export const deletePolicy = (id: number) => req<{ ok: boolean }>(`/policy/${id}`, { method: 'DELETE' });

// ── Price Book (FR-023) ───────────────────────────────────────
export interface PriceBook {
  Id: number; Name: string; EffectiveMonth: string;
  Status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ACTIVE' | 'ARCHIVED' | 'WINSPEED_HISTORY';
  EffectiveFrom?: string | null; EffectiveTo?: string | null;
  SourceSetPriceIds?: string | null; WinSpeedSyncAt?: string | null; LastSyncedByName?: string | null;
  Note?: string; LineCount?: number;
  CreatedByName?: string; SubmittedByName?: string | null; ApprovedByName?: string; ActivatedByName?: string;
  CreatedAt?: string; SubmittedAt?: string | null; ApprovedAt?: string | null; ActivatedAt?: string | null;
  IsCurrentActive?: boolean; ReadOnly?: boolean; Source?: string; HistoryKey?: string; DocuNos?: string[];
}
export interface PricingGovernanceHolder {
  id: number;
  username: string;
  displayName: string;
  role?: string | null;
  positionCode?: string | null;
  positionName?: string | null;
}
export interface PricingGovernanceResponse {
  authority: {
    canMake: boolean;
    canApprove: boolean;
    isAdmin: boolean;
    makerReason?: string | null;
    approverReason?: string | null;
  };
  config: {
    makerPositionCode: string;
    makerPositionName: string;
    makerHolders: PricingGovernanceHolder[];
    makerAssistantUserId: number | null;
    makerAssistant: PricingGovernanceHolder | null;
    approverPositionCode: string;
    approverPositionName: string;
    approverHolders: PricingGovernanceHolder[];
    approverAssistantUserId: number | null;
    approverAssistant: PricingGovernanceHolder | null;
  };
}
export interface PriceBookLine {
  Id?: number; GoodId: string; GoodCode?: string | null; GoodName?: string; GoodGroupId?: number | null; GoodGroupName?: string | null;
  Unit?: string; Price: number | null;
  LineStatus?: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; Note?: string | null;
  WinSpeedSetPriceId?: number | null; WinSpeedListNo?: number | null;
}
export interface PriceBookAuditRow { Action: string; FromStatus: string | null; ToStatus: string | null; ByName: string | null; Note: string | null; At: string; }
export interface PriceBookSpecialPrice {
  Id: number; PriceBookId: number; CustId: string; CustName?: string; GoodId?: string; GoodName?: string;
  RequestedPrice?: number; ApprovedPrice?: number; Note?: string; RequestedBy?: number; RequestedByName?: string;
  ApprovedBy?: number; ApprovedByName?: string; ApprovedAt?: string; CreatedAt?: string;
}
export interface EffectivePriceRow {
  GoodId: string; GoodName: string; Unit: string; LineStatus: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED';
  StandardPrice: number | null; SpecialPrice: number | null; EffectivePrice: number | null; Sellable: 0 | 1;
}

export const fetchPricingGovernance = () => req<PricingGovernanceResponse>('/pricebook/governance');
export const fetchPriceBooks = (opts?: { includeWinSpeedHistory?: boolean }) =>
  req<PriceBook[]>(`/pricebook${opts?.includeWinSpeedHistory ? '?includeWinSpeedHistory=1' : ''}`);
export const fetchWinSpeedPricePeriod = (setPriceIds: string) =>
  req<PriceBook & { lines: PriceBookLine[]; audit: PriceBookAuditRow[] }>(
    `/pricebook/winspeed-period?setPriceIds=${encodeURIComponent(setPriceIds)}`
  );
export const fetchPriceBook = (id: number) => req<PriceBook & { lines: PriceBookLine[]; audit: PriceBookAuditRow[] }>(`/pricebook/${id}`);
export const createPriceBook = (b: {
  name: string;
  effectiveMonth?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
  note?: string;
  seedFromCurrent?: boolean;
  status?: 'DRAFT' | 'ACTIVE';
}) =>
  req<{ id: number; status?: string; winSpeedSynced?: boolean; docuNo?: string | null }>('/pricebook', { method: 'POST', body: JSON.stringify(b) });
export const updatePriceBookHeader = (id: number, b: { name?: string; effectiveFrom?: string; effectiveTo?: string; note?: string }) =>
  req<{ ok: boolean; winSpeedSynced?: boolean }>(`/pricebook/${id}`, { method: 'PUT', body: JSON.stringify(b) });
/** POST /pricebook/:id/lines reads camelCase; GET returns PascalCase. Convert at the boundary. */
export interface PriceBookLineInput {
  goodId: string; goodCode?: string | null; goodName?: string; unit?: string; price: number | null;
  lineStatus?: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; note?: string | null;
}
export const toPriceBookLineInput = (l: PriceBookLine): PriceBookLineInput => ({
  goodId: l.GoodId, goodCode: l.GoodCode, goodName: l.GoodName, unit: l.Unit, price: l.Price,
  lineStatus: l.LineStatus, note: l.Note,
});
export const setPriceBookLines = (id: number, lines: PriceBookLine[]) =>
  req<{ ok: boolean; count: number; winSpeedSynced?: boolean }>(`/pricebook/${id}/lines`, {
    method: 'POST',
    body: JSON.stringify({ lines: lines.map(toPriceBookLineInput) }),
  });
export const updatePriceBookLine = (bookId: number, lineId: number, payload: { price?: number | null; lineStatus?: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; note?: string | null; syncToWinSpeed?: boolean }) =>
  req<{ ok: boolean; lineId: number; price: number | null; lineStatus: string; winSpeedSynced?: boolean }>(`/pricebook/${bookId}/lines/${lineId}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
export const upsertPriceBookItem = (bookId: number, payload: { goodId: string; goodCode?: string | null; goodName?: string; unit?: string; price?: number | null; lineStatus?: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; note?: string | null }) =>
  req<{ ok: boolean; winSpeedSynced?: boolean }>(`/pricebook/${bookId}/lines/item`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
export const syncPriceBookToWinSpeed = (bookId: number) =>
  req<{ ok: boolean; synced: boolean; upserted: number; removed: number; setIds: number[] }>(`/pricebook/${bookId}/sync-to-winspeed`, {
    method: 'POST',
  });
export const priceBookAction = (
  id: number,
  action: 'submit' | 'reject' | 'approve' | 'activate' | 'archive',
  note?: string,
) =>
  req<{
    ok: boolean;
    status: string;
    winSpeedSynced?: boolean;
    docuNo?: string | null;
    adjustedPreviousBooks?: Array<{ id: number; name: string; previousEnd: string; newEnd: string }>;
  }>(`/pricebook/${id}/${action}`, { method: 'POST', body: JSON.stringify({ note }) });
export const fetchPriceBookSpecial = (id: number) => req<PriceBookSpecialPrice[]>(`/pricebook/${id}/special`);
export const requestPriceBookSpecial = (id: number, data: { custId: string; custName?: string; goodId?: string; goodName?: string; requestedPrice?: number; note?: string }) =>
  req<{ id: number }>(`/pricebook/${id}/special`, { method: 'POST', body: JSON.stringify(data) });
export const approvePriceBookSpecial = (spId: number, approvedPrice: number) =>
  req<{ id: number; approvedPrice: number; winSpeedSynced?: boolean }>(`/pricebook/special/${spId}`, { method: 'PATCH', body: JSON.stringify({ approvedPrice }) });
// price colour per bill line (owner 2026-10-09): RED / YELLOW below the announced price, GREEN above, no amounts
export type PriceLevel = 'RED' | 'YELLOW' | 'EXEC_APPROVAL' | 'GREEN' | 'EQUAL' | 'NONE' | 'SKIP' | 'BELOW_STANDARD' | 'OFF_STEP';
export const fetchPriceIndicator = (payload: { custId: string; deliveryDate?: string; rebateDiscountAmt?: number; isPromoZeroControlTicket?: boolean; soPrefix?: string; truckPlate?: string; lines: { key: string; goodId: string; goodCode?: string; pricePerTon: number; qtyTon?: number; isGiveaway?: boolean; isCouponDrawn?: boolean; isRebateTicket?: boolean; isControlTicketDrawn?: boolean }[] }) =>
  req<{ lines: { key: string; level: PriceLevel; belowThreshold?: boolean; missingCost?: boolean }[]; belowThreshold?: boolean; priceStep?: number }>('/so/price-indicator', { method: 'POST', body: JSON.stringify(payload) });
export const fetchEffectivePrices = (priceBookId: number, custId?: string) =>
  req<EffectivePriceRow[]>(`/pricebook/${priceBookId}/effective${custId ? `?custId=${encodeURIComponent(custId)}` : ''}`);

// ── Cost Book (Confidential Costlist) ─────────────────────────
export interface CostBook {
  Id: number; Name: string; EffectiveMonth: string;
  Status: 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'ACTIVE' | 'ARCHIVED';
  EffectiveFrom?: string | null; EffectiveTo?: string | null;
  Note?: string | null; LineCount?: number; PricedCount?: number;
  CreatedByName?: string | null; SubmittedByName?: string | null; ApprovedByName?: string | null; ActivatedByName?: string | null;
  CreatedAt?: string; SubmittedAt?: string | null; ApprovedAt?: string | null; ActivatedAt?: string | null; UpdatedAt?: string | null;
  IsCurrentActive?: boolean;
}
export interface CostBookLine {
  Id?: number; CostBookId?: number; GoodId: string; GoodCode?: string | null; GoodName?: string;
  GoodGroupId?: number | null; GoodGroupName?: string | null;
  Unit?: string; CostPrice: number | null; Note?: string | null; UpdatedAt?: string | null;
}
export interface CostBookAuditRow { Action: string; FromStatus: string | null; ToStatus: string | null; ByName: string | null; Note: string | null; At: string; }

export const fetchCostBooks = () => req<CostBook[]>('/costbook');
export const fetchCostBook = (id: number) => req<CostBook & { lines: CostBookLine[]; audit: CostBookAuditRow[] }>(`/costbook/${id}`);
export const fetchActiveCostMap = (asOfDate?: string) =>
  req<{ costBook: CostBook | null; items: Record<string, number> }>(`/costbook/active-map${asOfDate ? `?asOfDate=${encodeURIComponent(asOfDate)}` : ''}`);
export const createCostBook = (b: { name: string; effectiveMonth?: string; effectiveFrom?: string; effectiveTo?: string; note?: string; seedFromCurrent?: boolean; seedAllGoods?: boolean; seedFromBookId?: number | null }) =>
  req<{ id: number }>('/costbook', { method: 'POST', body: JSON.stringify(b) });
export const updateCostBookHeader = (id: number, b: { name?: string; effectiveFrom?: string; effectiveTo?: string; note?: string }) =>
  req<{ ok: boolean }>(`/costbook/${id}`, { method: 'PUT', body: JSON.stringify(b) });
export const setCostBookLines = (id: number, lines: CostBookLine[]) =>
  req<{ ok: boolean; count: number }>(`/costbook/${id}/lines`, {
    method: 'POST',
    body: JSON.stringify({
      lines: lines.map(l => ({
        goodId: l.GoodId, goodCode: l.GoodCode, goodName: l.GoodName,
        goodGroupId: l.GoodGroupId, goodGroupName: l.GoodGroupName,
        unit: l.Unit, costPrice: l.CostPrice, note: l.Note,
      })),
    }),
  });
export const updateCostBookLine = (bookId: number, lineId: number, payload: { costPrice: number | null; note?: string | null }) =>
  req<{ ok: boolean; costPrice: number | null }>(`/costbook/${bookId}/lines/${lineId}`, { method: 'PATCH', body: JSON.stringify(payload) });
export const upsertCostBookItem = (bookId: number, payload: { goodId: string; goodCode?: string | null; goodName?: string; unit?: string; costPrice: number | null; note?: string | null }) =>
  req<{ ok: boolean }>(`/costbook/${bookId}/lines/item`, { method: 'POST', body: JSON.stringify(payload) });
export const costBookAction = (id: number, action: 'submit' | 'reject' | 'approve' | 'activate' | 'archive', note?: string) =>
  req<{ ok: boolean; status: string }>(`/costbook/${id}/${action}`, { method: 'POST', body: JSON.stringify({ note }) });

// ── WinSpeed Pricelist sets (dbo.EMSetPriceHD / DT) ────────────
export interface WinSpeedPriceSet {
  SetPriceID: number;
  DocuNo: string;
  DocuDate: string;
  BeginDate: string;
  EndDate: string;
  CustID?: string | null;
  CustName?: string | null;
  Remark1?: string | null;
  LineCount: number;
  IsActivePeriod: number;
}

export interface WinSpeedPriceSetLine {
  SetPriceID: number;
  ListNo: number;
  GoodID: string;
  GoodCode: string;
  GoodName: string;
  GoodGroupName?: string | null;
  Unit: string;
  Price: number;
  Remark?: string | null;
}

export const fetchWinSpeedPriceSets = () =>
  req<WinSpeedPriceSet[]>('/pricebook/winspeed-sets');

export const fetchWinSpeedPriceSetLines = (id: number) =>
  req<WinSpeedPriceSetLine[]>(`/pricebook/winspeed-sets/${id}/lines`);

export const syncWinSpeedPriceSets = (payload?: {
  setPriceIds?: number[];
  name?: string;
  status?: 'DRAFT' | 'ACTIVE';
  effectiveFrom?: string;
  effectiveTo?: string;
  note?: string;
}) =>
  req<{ ok: boolean; priceBookId: number; lineCount: number; status: string; name: string }>('/pricebook/sync-from-winspeed', {
    method: 'POST',
    body: JSON.stringify(payload || {})
  });

// ── Ops outbox (FR-029) ───────────────────────────────────────
export interface OutboxRow { Id: number; EventType: string; AggregateId: string | null; Status: string; RetryCount: number; LastError: string | null; CreatedAt: string; ProcessedAt: string | null; }
export const fetchOpsOutbox = () => req<{ summary: { Status: string; n: number }[]; recent: OutboxRow[] }>('/ops/outbox');

// ── Credit master (FR-003) ────────────────────────────────────
export interface CreditInfo { CustId: string; CustName?: string; CreditLimit: number | null; CreditHold: boolean; Note?: string; UpdatedByName?: string; UpdatedAt?: string; }
export const fetchCredits = () => req<CreditInfo[]>('/credit');
export const setCredit = (custId: string, b: { custName?: string; creditLimit?: number | null; creditHold?: boolean; note?: string }) =>
  req<{ ok: boolean }>(`/credit/${encodeURIComponent(custId)}`, { method: 'PUT', body: JSON.stringify(b) });

// ── Operational stock (DG-04) ─────────────────────────────────
export interface StockRow { GoodId: string; WarehouseId: string; GoodName?: string; QtyOnHand: number; Unit?: string; Source?: string; AsOf?: string; UpdatedByName?: string; }
export interface AtpStockRow {
  goodCode: string; goodName?: string; unit?: string; source?: string; asOf?: string;
  totalOnHand: number; confirmedReserved: number; draftReserved: number; unallocatedDemand: number; totalAvailable: number;
  state: 'FULLY_READY' | 'PARTIALLY_READY' | 'SHORTAGE' | 'OUT_OF_STOCK' | 'UNKNOWN'; stateReason?: string | null;
  freshness: 'FRESH' | 'STALE' | 'UNKNOWN'; isStale: boolean;
}
export const fetchStock = () => req<StockRow[]>('/stock');
export const syncStockFromWinSpeed = () => req<{ affected: number }>('/stock/sync-winspeed', { method: 'POST', body: '{}' });
export const fetchAtpStock = (excludeSoId?: string) =>
  req<{ data: AtpStockRow[] }>(`/stock/atp${excludeSoId ? `?excludeSoId=${encodeURIComponent(excludeSoId)}` : ''}`, { silent: true });
export const setStock = (b: { goodId: string; warehouseId?: string; goodName?: string; qtyOnHand: number; unit?: string; source?: string }) =>
  req<{ ok: boolean }>('/stock', { method: 'PUT', body: JSON.stringify(b) });

// ── PDPA retention / DSAR (FR-032) ────────────────────────────
export interface RetentionPolicy { Id: number; DataClass: string; RetentionDays: number; Note?: string; UpdatedAt?: string; }
export interface DsarRow { Id: number; SubjectType: string; SubjectId: string; Action: string; Status: string; ByName?: string; RequestedAt: string; Note?: string; }
export const fetchRetentionPolicies = () => req<RetentionPolicy[]>('/pdpa/policies');
export const updateRetentionPolicy = (id: number, retentionDays: number, note?: string) =>
  req<{ ok: boolean }>(`/pdpa/policies/${id}`, { method: 'PUT', body: JSON.stringify({ retentionDays, note }) });
export const fetchDsarLog = () => req<DsarRow[]>('/pdpa/dsar');
export const dsarExport = (subjectType: 'CUSTOMER' | 'USER', subjectId: string) =>
  req<{ subjectType: string; subjectId: string; exportedAt: string; data: Record<string, unknown> }>('/pdpa/dsar/export', { method: 'POST', body: JSON.stringify({ subjectType, subjectId }) });
export const runRetention = () => req<{ ok: boolean; ranAt: string; result: Record<string, number> }>('/pdpa/retention/run', { method: 'POST', body: '{}' });

// ── LINE (FR-016) ─────────────────────────────────────────────
export const fetchLineStatus = () => req<{ webhookConfigured: boolean; pushConfigured: boolean }>('/line/status', { silent: true });

// ── Reports (FR-017 / SO-10) ───────────────────────────────────
export type ColumnType = 'identifier' | 'text' | 'date' | 'datetime' | 'money' | 'quantity' | 'integer' | 'percent';

export type ReportColumn = {
  key: string;
  label: string;
  type?: ColumnType;
  unit?: string;
  precision?: number;
  nullable?: boolean;
  aggregation?: 'sum' | 'avg' | 'count' | 'none';
  periodKey?: string;
  groupKey?: string;
  groupLabel?: string;
  groupHeader?: string;
  accent?: string;
  subLabel?: string;
  isCurrent?: boolean;
  isAverage?: boolean;
};

export type ReportTypeItem = {
  key: string;
  title: string;
  category?: string;
  available?: boolean;
  unavailableReason?: string | null;
  enabled?: boolean;
  orderIndex?: number;
};

export type ReportCatalogConfigItem = {
  key: string;
  title: string;
  category: string;
  available: boolean;
  enabled: boolean;
  orderIndex: number;
  isoStamp?: ReportIsoStamp | null;
  hideFromReportCenter?: boolean;
  isPrintForm?: boolean;
  sourceGroup?: string;
  sourcePageLabel?: string;
  defaultIsoStamp?: ReportIsoStamp | null;
};

export type ReportIsoStamp = { code: string; revision: string; effectiveDate: string };

export type ReportCatalogConfigResponse = {
  config: {
    order: string[];
    visibility: Record<string, boolean>;
    isoStamps?: Record<string, ReportIsoStamp | null>;
  };
  reports: ReportCatalogConfigItem[];
  defaultOrder?: string[];
};

export interface ReportPeriodItem {
  key: string;
  id: number;
  bookIds: number[];
  books?: Array<{
    key: string;
    id: number;
    name: string;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
    status: string;
    label: string;
    shortLabel: string;
  }>;
  name: string;
  effectiveMonth?: string | null;
  effectiveFrom?: string | null;
  effectiveTo?: string | null;
  status: string;
  label: string;
  shortLabel: string;
  offset: number;
  isCurrent: boolean;
  offsetLabel: string;
  selected?: boolean;
}

export interface SelectablePeriodsResponse {
  kind: 'pricelist' | 'costlist';
  granularity: 'week' | 'month';
  currentKey: string | null;
  maxComparePeriods?: number;
  periods: ReportPeriodItem[];
}

export interface SheetLayoutLineEntry {
  no: number;
  goodId: string;
  goodCode: string;
  goodName: string;
  price: number;
  displayPrice: string;
  lineStatus: string;
  marker: string;
  remark: string;
  groupType: 'COMPOUND' | 'SINGLE';
  goodGroupName?: string;
}

export interface SheetLayoutPair {
  left: SheetLayoutLineEntry | null;
  right: SheetLayoutLineEntry | null;
}

export interface SheetSpecialPriceEntry {
  custId: string;
  custName: string;
  goodName: string;
  price: number;
  status: string;
  reasonText: string;
}

export interface SheetComparePeriodCell {
  price: number;
  displayPrice: string;
  lineStatus: string;
  marker: string;
  remark: string;
}

export interface SheetMonthGroupColumn {
  key: string;
  bookId?: number;
  periodKey: string;
  label: string;
  fullLabel: string;
  isAverage: boolean;
  isCurrent: boolean;
}

export interface SheetMonthGroup {
  periodKey: string;
  label: string;
  shortLabel: string;
  offset: number;
  offsetLabel: string;
  isCurrent: boolean;
  bookCount: number;
  columns: SheetMonthGroupColumn[];
}

export interface SheetCompareProduct {
  groupType: 'COMPOUND' | 'SINGLE';
  goodGroupName?: string;
  goodId: string;
  goodCode: string;
  goodName: string;
  byPeriod: Record<string, SheetComparePeriodCell>;
  byColumn?: Record<string, SheetComparePeriodCell & { isAverage?: boolean; sampleCount?: number }>;
}

export interface SheetLayout {
  mode: 'current' | 'compare';
  granularity?: 'week' | 'month';
  kind: 'pricelist' | 'costlist';
  title: string;
  periodSubtitle: string;
  generatedAt: string;
  priceHeaderLabel?: string;
  compoundPairs?: SheetLayoutPair[];
  singlePairs?: SheetLayoutPair[];
  selectedPeriods?: ReportPeriodItem[];
  monthGroups?: SheetMonthGroup[];
  products?: SheetCompareProduct[];
  specialPrices: SheetSpecialPriceEntry[];
  signatures: {
    leftLabel?: string;
    rightLabel?: string;
    leftName?: string;
    rightName?: string;
    leftPositionCode?: string;
    rightPositionCode?: string;
    leftPositionName?: string;
    rightPositionName?: string;
    showPositionTitle?: boolean;
    count?: number;
  };
  footnote?: string;
}

export interface UnifiedSalesMetrics {
  InvoiceCount: number;
  ActualTon: number;
  ActualBag: number;
  ActualAmt: number;
  SoCount: number;
  SoTon: number;
  SoBag: number;
  SoAmt: number;
  TargetAmt?: number | null;
  AchievedPct?: number | null;
  TargetState?: string | null;
}

export interface UnifiedSalesTargetSummary {
  mode: 'EXACT_PERIOD' | 'PRORATED' | 'NO_TARGET' | string;
  label: string;
  coveredDays: number;
  totalDays: number;
  periodCount: number;
}

export interface UnifiedSalesScope {
  seesAll: boolean;
  isSelfOnly?: boolean;
  scopeLabel: string;
  viewerPositionCode?: string | null;
  viewerPositionName?: string | null;
}

export interface UnifiedSalesFilterOptions {
  orgGroups: Array<{ code: string; name: string; tier?: number | null }>;
  salespeople: Array<{
    empId?: string | number | null;
    empCode: string;
    salesName: string;
    orgGroupCode: string;
    positionCode?: string | null;
    positionName?: string | null;
  }>;
}

export interface UnifiedSalesGroup {
  groupKey: string;
  groupName: string;
  headPositionCode?: string | null;
  tier?: number | null;
  rowCount: number;
  salespersonCount?: number;
  hasUnassigned?: boolean;
  subtotal: UnifiedSalesMetrics;
}

export interface UnifiedSalesCustomerRow {
  CustId?: string | number | null;
  CustCode?: string | null;
  CustName: string;
  InvoiceCount: number;
  ActualTon: number;
  ActualBag: number;
  ActualAmt: number;
  SoCount: number;
  SoTon: number;
  SoBag: number;
  SoAmt: number;
}

export interface UnifiedSalesPersonPage {
  empId?: string | number | null;
  empCode: string;
  salesName: string;
  orgGroupKey: string;
  orgGroupName: string;
  positionCode?: string | null;
  positionName?: string | null;
  isUnassigned?: boolean;
  unassignedNote?: string | null;
  summary: UnifiedSalesMetrics;
  customers: UnifiedSalesCustomerRow[];
}

export type ReportMeta = {
  notes?: string[];
  groupBy?: string[];
  dateBasis?: string;
  amountBasis?: string;
  filters?: Record<string,string>;
  salespersonName?: string;
  from?: string;
  to?: string;
  defaultDays?: number;
  orientation?: 'portrait' | 'landscape';
  targetSummary?: UnifiedSalesTargetSummary;
  filterOptions?: UnifiedSalesFilterOptions;
  salespersonPages?: UnifiedSalesPersonPage[];
  salespersonCount?: number;
  unassignedRowCount?: number;
  periodFrom?: string;
  periodTo?: string;
  basis?: string;
  projects?: import('../utils/budgetPlan').BudgetReportProject[];
  budgetSummary?: {region:string;allocatedAmount:number;estimatedAmount:number}[];
  branchSummary?: {branchPositionCode:string;branchName:string;estimatedAmount:number}[];
  missingPlanDetailsCount?: number;
  costPendingCount?: number;
  costBasis?: string;
  signatures?: {prepared:string|null;preparedAt:string|null;reviewed:string|null;reviewedAt:string|null;approved:string|null;approvedAt:string|null}|null;
  page?: number;
  offset?: number;
  voucherLimit?: number;
  voucherCount?: number;
  totalMatchingVouchers?: number;
  rowCount?: number;
  totalPages?: number;
  hasPrev?: boolean;
  hasMore?: boolean;
  isTruncated?: boolean;
  isCompleteScope?: boolean;
  isPartialScope?: boolean;
  scope?: string | UnifiedSalesScope;
  missingDetailCount?: number;
  missingDetailVouchers?: Array<{
    GLID: number;
    JournalNo: string;
    DocuDate: string;
  }>;
  jourId?: string;
  fromFlag?: string;
  status?: string;
  kind?: 'pricelist' | 'costlist';
  mode?: 'current' | 'compare';
  granularity?: 'week' | 'month';
  periods?: ReportPeriodItem[];
  selectedPeriods?: ReportPeriodItem[];
  sheetLayout?: SheetLayout;
  groups?: Array<{
    id?: string;
    name?: string;
    key?: string;
    code?: string;
    title?: string;
    itemCount?: number;
    totals?: Record<string, number>;
    groupKey?: string;
    groupName?: string;
    headPositionCode?: string | null;
    tier?: number | null;
    rowCount?: number;
    subtotal?: UnifiedSalesMetrics;
  }>;
  grandTotal?: {
    groupCount?: number;
    itemCount?: number;
    summaryCount?: number;
    totals?: Record<string, number>;
    InvoiceCount?: number;
    ActualTon?: number;
    ActualBag?: number;
    ActualAmt?: number;
    SoCount?: number;
    SoTon?: number;
    SoBag?: number;
    SoAmt?: number;
    TargetAmt?: number | null;
    AchievedPct?: number | null;
  };
  profitExpenseSummary?: {
    totalSellingExpense: number;
    totalAdminExpense: number;
    totalOtherExpense: number;
    totalProducedTons: number;
    sellingPerTon: number;
    adminPerTon: number;
    otherPerTon: number;
    expenseSyncMode?: 'MANUAL';
    months?: Array<{
      year: number;
      month: number;
      sellingExpenseAmt: number;
      adminExpenseAmt: number;
      otherExpenseAmt: number;
      isSaved?: boolean;
      expenseSource?: 'MANUAL';
      excludeRebateGl?: boolean;
      includeFinanceCostGl?: boolean;
      glSellingAll?: number;
      glSellingExclRebate?: number;
      glRebate536201?: number;
      glAdmin?: number;
      glOther55?: number;
      glFinance56?: number;
      glSellingEffective?: number;
      glAdminEffective?: number;
      glOtherEffective?: number;
      producedTonsSource: string;
      baggedTons: number;
      allTons: number;
      effectiveProducedTons: number;
    }>;
  };
  reportOptionLabel?: string;
  dateOptionLabel?: string;
  comparisonNotice?: string | null;
  selectedGoodGroupNames?: string[];
};

export type ReportData = {
  type: string;
  title: string;
  category?: string;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
  meta?: ReportMeta;
  isoStamp?: ReportIsoStamp | null;
};

// ใบจ่ายสินค้าของ TruckScale — แทน RptSaYPan.rpt ของโปรแกรมชั่ง
// หัวเอกสารมาจาก tblscale · บรรทัดสินค้ามาจาก tblproduct_detail (ผูกกันด้วย one_num)
export type DeliveryNoteItem = {
  Id: number; GoodCode: string; GoodName: string; Brand: string;
  Bag: number; KgPerBag: number; Ton: number;
  // Godown แยกว่าใบนี้ตรงกับรายงานต้นฉบับใบไหน (สายพาน / คลัง / โกดัง1-6 / อื่น ๆ)
  // GodownType = ประเภทโกดัง (เชิงผสม · แฮนแพ็ค · เทกอง · ห้องกระสอบ · ท่าน้ำ)
  IssueNo: string; Destination: string; Godown: string; GodownType: string;
};
export type DeliveryNote = {
  Sequence: string; Movebill: string; Plate: string; CustName: string;
  DateIn: string; TimeIn: string; DateOut: string; TimeOut: string;
  WeightIn: number; WeightOut: number; WeightNet: number;
  OneNum: number; Note: string;
  issueNo: string | null; issueNoAll: string[];
  items: DeliveryNoteItem[];
  totals: { bag: number; ton: number };
};
export const fetchDeliveryNote = (sequence: string) =>
  req<DeliveryNote>(`/truckscale/delivery-note/${encodeURIComponent(sequence)}`);

export const fetchReportTypes = () => req<ReportTypeItem[]>('/reports/types');
export interface ProductProfitOptionsResponse {
  reportOptions: Array<{ key: string; label: string }>;
  dateOptions: Array<{ key: string; label: string }>;
  warehouses: Array<{ code: string; name: string }>;
  goodTypes: Array<{ code: string; name: string }>;
  goodCategories: Array<{ code: string; name: string }>;
  goodGroups: Array<{ code: string; name: string }>;
  goodBrands: Array<{ code: string; name: string }>;
}
export interface ProductProfitExpenseMonth {
  year: number;
  month: number;
  sellingExpenseAmt: number;
  adminExpenseAmt: number;
  otherExpenseAmt: number;
  savedSellingExpenseAmt?: number;
  savedAdminExpenseAmt?: number;
  savedOtherExpenseAmt?: number;
  isSaved?: boolean;
  expenseSource?: 'MANUAL';
  excludeRebateGl?: boolean;
  includeFinanceCostGl?: boolean;
  glSellingAll?: number;
  glSellingExclRebate?: number;
  glRebate536201?: number;
  glAdmin?: number;
  glOther55?: number;
  glFinance56?: number;
  glSellingEffective?: number;
  glAdminEffective?: number;
  glOtherEffective?: number;
  producedTonsSource: 'AUTO_705_BAGGED' | 'AUTO_705_ALL' | 'MANUAL';
  producedTonsManual: number | null;
  baggedTons: number;
  allTons: number;
  effectiveProducedTons: number;
  note: string;
  updatedAt: string | null;
  updatedByName: string | null;
}
export interface ProductProfitGlMonth {
  year: number;
  month: number;
  glSellingAll: number;
  glSellingExclRebate: number;
  glRebate536201: number;
  glAdmin: number;
  glOther55: number;
  glFinance56: number;
}
export interface ProductProfitExpenseSaveItem {
  periodYear: number;
  periodMonth: number;
  sellingExpenseAmt: number;
  adminExpenseAmt: number;
  otherExpenseAmt: number;
  expenseSource?: 'MANUAL';
  excludeRebateGl?: boolean;
  includeFinanceCostGl?: boolean;
  producedTonsSource: 'AUTO_705_BAGGED' | 'AUTO_705_ALL' | 'MANUAL';
  producedTonsManual?: number | null;
  note?: string;
}
export const fetchProductProfitOptions = () =>
  req<ProductProfitOptionsResponse>('/reports/product-profit-analysis/options');
export const fetchProductProfitExpenses = (year: number) =>
  req<{ year: number; months: ProductProfitExpenseMonth[] }>(`/reports/product-profit-analysis/expenses?year=${encodeURIComponent(String(year))}`);
export const fetchProductProfitGlValues = (year: number, month?: number) => {
  const qs = month != null
    ? `year=${encodeURIComponent(String(year))}&month=${encodeURIComponent(String(month))}`
    : `year=${encodeURIComponent(String(year))}`;
  return req<{ year: number; month: number | null; months: ProductProfitGlMonth[] }>(`/reports/product-profit-analysis/expenses/gl?${qs}`);
};
export const saveProductProfitExpense = (payload: ProductProfitExpenseSaveItem) =>
  req<{ ok: boolean; row: unknown }>('/reports/product-profit-analysis/expenses', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
export const saveProductProfitExpensesBatch = (payload: {
  periodYear: number;
  months: ProductProfitExpenseSaveItem[];
}) =>
  req<{ ok: boolean; periodYear: number; savedCount: number; rows: unknown[] }>('/reports/product-profit-analysis/expenses/batch', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
export const fetchReportPeriods = (kind: 'pricelist' | 'costlist', granularity: 'week' | 'month' = 'week') =>
  req<SelectablePeriodsResponse>(`/reports/${kind}-periods?granularity=${encodeURIComponent(granularity)}`);
export const fetchReportCatalogConfig = () => req<ReportCatalogConfigResponse>('/reports/catalog-config');
export const fetchReportIsoStamps = async (): Promise<Record<string, ReportIsoStamp | null>> => {
  const res = await req<{ isoStamps?: Record<string, ReportIsoStamp | null> }>('/reports/iso-stamps');
  return res?.isoStamps || {};
};
export const saveReportCatalogConfig = async (payload: { order: string[]; visibility: Record<string, boolean>; isoStamps?: Record<string, ReportIsoStamp | null> }) => {
  const res = await req<{ ok: boolean; message: string; config: { order: string[]; visibility: Record<string, boolean> } }>('/reports/catalog-config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  clearIsoStampCache();
  return res;
};

// ── Costlist Org-Position Access Policy & Per-Report Access Rules ───────
export interface CostlistPositionDirectoryItem {
  positionCode: string;
  positionName: string;
  tier?: number | null;
  orgUnit?: string | null;
  defaultRole?: string | null;
  isActive?: boolean;
  activeUserCount?: number;
}

export interface CostlistAccessDirectoryResponse {
  allowedPositions: string[];
  defaultPositions: string[];
  allPositions: CostlistPositionDirectoryItem[];
}

export const fetchCostlistAccess = () =>
  req<CostlistAccessDirectoryResponse>('/settings/costlist-access');

export const saveCostlistAccess = (allowedPositions: string[]) =>
  req<{ ok: boolean; allowedPositions: string[] }>('/settings/costlist-access', {
    method: 'PUT',
    body: JSON.stringify({ allowedPositions }),
  });

export type ReportAccessMode = 'DEFAULT' | 'RESTRICTED' | 'COSTLIST_POLICY';

export interface ReportAccessRuleItem {
  reportKey: string;
  accessMode: ReportAccessMode;
  allowedRoles: string[];
  allowedPositions: string[];
  updatedAt?: string | null;
}

export interface ReportAccessRulesResponse {
  rules?: Record<string, { accessMode: ReportAccessMode; allowedRoles: string[]; allowedPositions: string[]; updatedAt?: string | null }> | ReportAccessRuleItem[];
  reports?: Array<{
    key: string;
    name?: string;
    category?: string;
    order?: number;
    enabled?: boolean;
    accessMode: ReportAccessMode;
    allowedRoles: string[];
    allowedPositions: string[];
    defaultSummary?: string;
  }>;
  roles?: Array<{ code: string; name: string; baseRole?: string }>;
  availableRoles?: Array<{ roleCode: string; roleName: string }>;
  positions?: CostlistPositionDirectoryItem[];
  availablePositions?: CostlistPositionDirectoryItem[];
  costlistAllowedPositions?: string[];
}

export const fetchReportAccessRules = () =>
  req<ReportAccessRulesResponse>('/reports/admin/access-rules');

export const saveReportAccessRules = (rules: ReportAccessRuleItem | ReportAccessRuleItem[]) =>
  req<{ ok: boolean; rules?: unknown }>('/reports/admin/access-rules', {
    method: 'PUT',
    body: JSON.stringify(Array.isArray(rules) ? { rules } : { rules: [rules] }),
  });

// รายงานบางตัว (เช่น customer-dispatch, sales-performance) รับช่วงวันและพารามิเตอร์กรอง (รวม orgGroup, customerSearch)
export const fetchReport = (type: string, params?: Record<string, string>, init?: RequestInit) => {
  const clean: Record<string, string> = {};
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') clean[k] = String(v).trim();
    }
  }
  const qs = Object.keys(clean).length ? '?' + new URLSearchParams(clean).toString() : '';
  return req<ReportData>(`/reports/${type}${qs}`, init);
};
export const fetchReportData = fetchReport;
export async function exportReport(type: string, params?: Record<string, string>) {
  const clean: Record<string, string> = {};
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') clean[k] = String(v).trim();
    }
  }
  const qs = Object.keys(clean).length ? '?' + new URLSearchParams(clean).toString() : '';
  const res = await fetch(`${API_BASE}/reports/${type}/export${qs}`, {
    credentials: 'include',
    headers: { ...authHeaders(), ...dbTargetHeader(), ...deviceHeaders() },
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => null) as { message?: string } | null;
    throw new Error(errBody?.message || 'Export ล้มเหลว');
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `${type}_${bangkokDate()}.xlsx`;
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}
export const exportReportExcel = exportReport;

// ── SO-10 Report Templates & Admin Header Masters ──────────────
export interface ReportHeaderMasterItem {
  HeaderId: number;
  HeaderCode: string;
  HeaderName: string;
  CompanyNameTh: string;
  CompanyNameEn: string;
  BranchNameTh?: string;
  BranchCode?: string;
  AddressTh: string;
  Tel?: string;
  Fax?: string;
  TaxId: string;
  LogoUrl?: string;
  FooterNote?: string;
  TermsAndConditions?: string;
  Version: number;
  IsActive: boolean;
  CreatedBy: string;
  CreatedAt: string;
  UpdatedBy: string;
  UpdatedAt: string;
}

export interface ReportTemplateItem {
  TemplateId: number;
  TemplateCode: string;
  TemplateName: string;
  HeaderId: number;
  ReportCategory?: string;
  Orientation: 'portrait' | 'landscape';
  PaperSize: string;
  ShowPageNumber: boolean;
  ShowSignatures: boolean;
  SignatureSalesLabel?: string;
  SignatureApprovedLabel?: string;
  SignatureWarehouseLabel?: string;
  CustomCss?: string;
  Version: number;
  IsActive: boolean;
  HeaderCode?: string;
  HeaderName?: string;
  CompanyNameTh?: string;
  TaxId?: string;
  header?: Partial<ReportHeaderMasterItem>;
}

export interface ReportAssignmentItem {
  AssignmentId: number;
  ReportKey: string;
  TemplateId: number;
  Version: number;
  IsActive: boolean;
  UpdatedBy: string;
  UpdatedAt: string;
  TemplateCode?: string;
  TemplateName?: string;
  Orientation?: 'portrait' | 'landscape';
  PaperSize?: string;
  HeaderId?: number;
  HeaderCode?: string;
  HeaderName?: string;
  CompanyNameTh?: string;
}

export interface ResolvedReportHeaderDto {
  headerId: number;
  headerCode: string;
  headerName: string;
  companyNameTh: string;
  companyNameEn: string;
  branchNameTh?: string;
  branchCode?: string;
  addressTh: string;
  tel?: string;
  fax?: string;
  taxId: string;
  logoUrl?: string | null;
  footerNote?: string;
  termsAndConditions?: string;
  version: number;
}

export interface PricelistSignatorySide {
  side: 'left' | 'right';
  positionCode: string;
  positionName: string;
  overrideName: string;
  resolvedName: string;
  source: 'OVERRIDE' | 'POSITION' | 'EMPTY';
  holders: Array<{ id: number; username: string; displayName: string; positionCode: string }>;
}

export interface PricelistSignatoriesDto {
  showPositionTitle: boolean;
  left: PricelistSignatorySide;
  right: PricelistSignatorySide;
}

export interface PricelistSignatorySettingsResponse {
  signatories: PricelistSignatoriesDto;
  positions: Array<{ PositionCode: string; PositionName: string; Tier?: number; DefaultRole?: string }>;
}

export interface ResolvedReportTemplateDto {
  assignmentType: 'DIRECT' | 'SYSTEM_DEFAULT' | 'FALLBACK_ACTIVE_MASTER';
  assignmentId?: number | null;
  assignmentVersion?: number | null;
  templateId: number;
  templateCode: string;
  templateName: string;
  reportCategory?: string;
  orientation: 'portrait' | 'landscape';
  paperSize: string;
  showPageNumber: boolean;
  showSignatures: boolean;
  signatureSalesLabel?: string;
  signatureApprovedLabel?: string;
  signatureWarehouseLabel?: string;
  pricelistSignatories?: PricelistSignatoriesDto | null;
  customCss?: string | null;
  version: number;
  header: ResolvedReportHeaderDto;
}

export interface ReportTemplateResponse {
  reportKey: string;
  reportTitle: string;
  category: string;
  template: ResolvedReportTemplateDto;
}

export function normalizeResolvedTemplate(raw: any): ResolvedReportTemplateDto {
  if (!raw) {
    throw new Error('ไม่พบข้อมูลแม่แบบรายงาน');
  }
  const h = raw.header || {};
  return {
    assignmentType: raw.assignmentType || 'DIRECT',
    assignmentId: raw.assignmentId ?? null,
    assignmentVersion: raw.assignmentVersion ?? null,
    templateId: Number(raw.templateId ?? raw.TemplateId ?? 0),
    templateCode: String(raw.templateCode ?? raw.TemplateCode ?? ''),
    templateName: String(raw.templateName ?? raw.TemplateName ?? ''),
    reportCategory: raw.reportCategory ?? raw.ReportCategory ?? undefined,
    orientation: (raw.orientation ?? raw.Orientation) === 'landscape' ? 'landscape' : 'portrait',
    paperSize: String(raw.paperSize ?? raw.PaperSize ?? 'A4'),
    showPageNumber: typeof raw.showPageNumber === 'boolean' ? raw.showPageNumber : (raw.ShowPageNumber !== false),
    showSignatures: typeof raw.showSignatures === 'boolean' ? raw.showSignatures : (raw.ShowSignatures !== false),
    signatureSalesLabel: raw.signatureSalesLabel ?? raw.SignatureSalesLabel ?? '',
    signatureApprovedLabel: raw.signatureApprovedLabel ?? raw.SignatureApprovedLabel ?? '',
    signatureWarehouseLabel: raw.signatureWarehouseLabel ?? raw.SignatureWarehouseLabel ?? '',
    pricelistSignatories: raw.pricelistSignatories ?? null,
    customCss: raw.customCss ?? raw.CustomCss ?? null,
    version: Number(raw.version ?? raw.Version ?? 1),
    header: {
      headerId: Number(h.headerId ?? h.HeaderId ?? 0),
      headerCode: String(h.headerCode ?? h.HeaderCode ?? ''),
      headerName: String(h.headerName ?? h.HeaderName ?? ''),
      companyNameTh: String(h.companyNameTh ?? h.CompanyNameTh ?? ''),
      companyNameEn: String(h.companyNameEn ?? h.CompanyNameEn ?? ''),
      branchNameTh: h.branchNameTh !== undefined ? (h.branchNameTh ?? '') : (h.BranchNameTh ?? ''),
      branchCode: h.branchCode !== undefined ? (h.branchCode ?? '') : (h.BranchCode ?? ''),
      addressTh: String(h.addressTh ?? h.AddressTh ?? ''),
      tel: h.tel !== undefined ? (h.tel ?? '') : (h.Tel ?? ''),
      fax: h.fax !== undefined ? (h.fax ?? '') : (h.Fax ?? ''),
      taxId: String(h.taxId ?? h.TaxId ?? ''),
      logoUrl: h.logoUrl !== undefined ? h.logoUrl : (h.LogoUrl ?? null),
      footerNote: h.footerNote !== undefined ? (h.footerNote ?? '') : (h.FooterNote ?? ''),
      termsAndConditions: h.termsAndConditions !== undefined ? (h.termsAndConditions ?? '') : (h.TermsAndConditions ?? ''),
      version: Number(h.version ?? h.Version ?? 1),
    }
  };
}

export interface ReportAuditEventItem {
  EventId: number;
  EntityType: string;
  EntityId: string;
  Action: string;
  ReasonCode?: string;
  ReasonText?: string;
  UserId: string;
  IpAddress?: string;
  CreatedAt: string;
  BeforeJson?: string;
  AfterJson?: string;
}

export const fetchReportTemplate = async (type: string): Promise<ReportTemplateResponse> => {
  const res = await req<any>(`/reports/${type}/template`);
  return {
    ...res,
    template: normalizeResolvedTemplate(res.template)
  };
};

export const fetchAdminReportHeaders = () =>
  req<ReportHeaderMasterItem[]>('/admin/reports/headers');

export const createAdminReportHeader = (data: Partial<ReportHeaderMasterItem> & { reason: string }) =>
  req<ReportHeaderMasterItem>('/admin/reports/headers', { method: 'POST', body: JSON.stringify(data) });

export const updateAdminReportHeader = (id: number, data: Partial<ReportHeaderMasterItem> & { expectedVersion: number; reason: string }) =>
  req<ReportHeaderMasterItem>(`/admin/reports/headers/${id}`, { method: 'PUT', body: JSON.stringify(data) });

export const fetchAdminReportTemplates = () =>
  req<ReportTemplateItem[]>('/admin/reports/templates');

export const createAdminReportTemplate = (data: Partial<ReportTemplateItem> & { reason: string }) => {
  const payload = {
    ...data,
    headerId: data.HeaderId ?? (data as any).headerId,
    templateCode: data.TemplateCode ?? (data as any).templateCode,
    templateName: data.TemplateName ?? (data as any).templateName,
  };
  return req<ReportTemplateItem>('/admin/reports/templates', { method: 'POST', body: JSON.stringify(payload) });
};

export const updateAdminReportTemplate = (id: number, data: Partial<ReportTemplateItem> & { expectedVersion: number; reason: string }) => {
  const payload = {
    ...data,
    headerId: data.HeaderId ?? (data as any).headerId,
    templateName: data.TemplateName ?? (data as any).templateName,
  };
  return req<ReportTemplateItem>(`/admin/reports/templates/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
};

export const fetchAdminReportAssignments = () =>
  req<ReportAssignmentItem[]>('/admin/reports/assignments');

export const updateAdminReportAssignment = (reportKey: string, data: { templateId: number; isActive?: boolean; expectedVersion?: number; reason: string }) =>
  req<ReportAssignmentItem>(`/admin/reports/assignments/${reportKey}`, { method: 'PUT', body: JSON.stringify(data) });

export const fetchAdminReportAudit = (limit = 100) =>
  req<ReportAuditEventItem[]>(`/admin/reports/audit?limit=${limit}`);

export const fetchPricelistSignatorySettings = () =>
  req<PricelistSignatorySettingsResponse>('/admin/reports/pricelist-signatories');

export const updatePricelistSignatorySettings = (payload: {
  leftPositionCode: string;
  leftNameOverride: string;
  rightPositionCode: string;
  rightNameOverride: string;
  reason: string;
}) =>
  req<{ ok: boolean; signatories: PricelistSignatoriesDto }>('/admin/reports/pricelist-signatories', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });


export interface ApprovalCountsResponse {
  unlockRequests: number;
  pendingGiveaways: number;
  editRequests: number;
  priceApprovals: number;
  tripApprovals: number;
  nativeCreditRequests: number;
  rebateBookingPricing: number;
  total: number;
}

export const fetchApprovalCounts = (init?: RequestInit) =>
  req<ApprovalCountsResponse>('/approvals/counts', { ...init, silent: true });

// ── Paper Trail ───────────────────────────────────────────────
export const fetchPaperBoard = (params?: { pickupFrom?: string; pickupTo?: string; docDateFrom?: string; fresh?: boolean }, init?: RequestInit) => {
  const q = new URLSearchParams();
  if (params?.pickupFrom) q.set('pickupFrom', params.pickupFrom);
  if (params?.pickupTo) q.set('pickupTo', params.pickupTo);
  if (params?.docDateFrom) q.set('docDateFrom', params.docDateFrom);
  if (params?.fresh) q.set('fresh', '1');
  const qs = q.toString();
  return req<PaperBoard>(`/papertrail/board${qs ? `?${qs}` : ''}`, init);
};

// Paper Trail v2 — เอกสาร 4 สี + QR + scan
export const fetchPaperDocument = (soId: string | number) =>
  req<import('../types').PaperDocument>(`/papertrail/document/${soId}`);
export const fetchPaperCopies = (soId: string | number) =>
  req<import('../types').PaperCopy[]>(`/papertrail/${soId}/copies`);
export const printPaperCopies = (soId: string | number, docType = 'ISSUE') =>
  req<{ soId: string; docType: string; copies: import('../types').PrintedCopy[] }>(
    `/papertrail/${soId}/print`, { method: 'POST', body: JSON.stringify({ docType }) });
export const scanPaper = (qrNonce: string, action: string, opts?: { note?: string; location?: string }) =>
  req<{ qrNonce: string; color: string; soId: string; status: string }>(
    '/papertrail/scan', { method: 'POST', body: JSON.stringify({ qrNonce, action, ...(opts || {}) }) });
export const fetchPaperHistory = (qrNonce: string) =>
  req<{ copy: import('../types').PaperCopy; history: import('../types').PaperScanRow[] }>(
    `/papertrail/scan/${encodeURIComponent(qrNonce)}`);
export const fetchLostPapers = () =>
  req<import('../types').PaperCopy[]>('/papertrail/lost');

// ── Unlock Requests (in-memory approximation via SO unlock endpoint) ─
export const fetchUnlockRequests = (): Promise<UnlockRequest[]> =>
  fetchSalesOrders({ status: 'PICKING', silent: true }).then(r =>
    r.data.map(so => ({
      id: String(so.id),
      SOID: String(so.id),
      wfRef: so.wfRef,
      createdAt: so.createdAt || '',
      resolved: false,
    }))
  );

export const requestUnlock = (soId: number | string, note?: string) =>
  req<{ ok: boolean }>(`/so/${soId}/unlock`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const resolveUnlockRequest = (id: string) =>
  req<{ ok: boolean }>(`/so/${id}/unlock`, { method: 'PATCH', body: '{}' });

export const apiFetch = req;

export const fetchTransports = () => req<{ TranspID: number; TranspName: string }[]>('/master/transports');

export const fetchWfRebateTrailSummary = (params?: { year?: number }) => {
  const qs = new URLSearchParams();
  if (params?.year) qs.set('year', String(params.year));
  const suffix = qs.toString();
  return req<import('../types').WfRebateTrailSummary[]>(`/rebate/wf-trail-summary${suffix ? `?${suffix}` : ''}`);
};

// ยอดสะสมรีเบท — อ่านจาก WINSpeed โดยตรง ไม่มีสำเนาในแอป (ดู migration 076)
export const fetchRebateAccrual = (params: { custId?: string; empId?: number; from?: string; to?: string } = {}) => {
  const qs = new URLSearchParams();
  if (params.custId) qs.set('custId', params.custId);
  if (params.empId) qs.set('empId', String(params.empId));
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  const suffix = qs.toString();
  return req<import('../types').RebateAccrualSummary[]>(`/rebate/accrual${suffix ? `?${suffix}` : ''}`);
};

// ล็อตของลูกค้ารายนี้ เรียงเก่าก่อน — เป็นลำดับเดียวกับที่เซิร์ฟเวอร์ตัด FIFO
export const fetchRebateAccrualLots = (
  custId: string,
  params: { lineType?: 'REBATE' | 'DIFF'; goodCode?: string; from?: string; to?: string } = {}
) => {
  const qs = new URLSearchParams();
  if (params.lineType) qs.set('lineType', params.lineType);
  if (params.goodCode) qs.set('goodCode', params.goodCode);
  if (params.from) qs.set('from', params.from);
  if (params.to) qs.set('to', params.to);
  const suffix = qs.toString();
  return req<import('../types').RebateAccrualLot[]>(`/rebate/accrual/${encodeURIComponent(custId)}${suffix ? `?${suffix}` : ''}`);
};

export const fetchRebateOpeningBalances = (custId: string) =>
  req<import('../types').RebateOpeningBalance[]>(`/rebate/accrual/${encodeURIComponent(custId)}/opening`);

export const fetchWfRebateTrailList = (params: { year?: number; empId?: number; custId?: string; q?: string }) => {
  const qs = new URLSearchParams();
  if (params.year) qs.set('year', String(params.year));
  if (params.empId != null) qs.set('empId', String(params.empId));
  if (params.custId) qs.set('custId', params.custId);
  if (params.q) qs.set('q', params.q);
  return req<import('../types').WfRebateTrailRow[]>(`/rebate/wf-trail-list?${qs}`);
};

export const fetchWfRebateTrailDetail = (orderId: number | string) =>
  req<import('../types').WfRebateTrailDetail>(`/rebate/wf-trail-detail/${orderId}`);

// รายงานเครื่องชั่ง (T6-02) — แทน Crystal Reports เดิม
/**
 * @deprecated อ่าน MySQL ของ TruckScale — เลิกใช้แล้ว 02/09/2569
 * เส้นทาง `/scale-reports` ถูกปิดที่ backend (ดู server.js) ใช้ `fetchWeighingReport` แทน
 * ไม่ลบทิ้งเพื่อให้ถอยกลับได้ถ้าจำเป็น
 */
/**
 * @deprecated เลิกใช้ 03/09/2569 — `/api/scale-reports` ถูกปิดใน server.js พร้อมกับ
 * การยกเลิก MySQL TruckScale ทั้งหมด · เรียกแล้วจะได้ 404 · ใช้ `fetchWeighingReport` แทน
 * ไม่ลบทิ้งตามคำสั่งเจ้าของระบบ เผื่อต้องถอยกลับ
 */
export const fetchScaleReport = (report: string, from: string, to: string, filterParam?: string, filterValue?: string) => {
  const q = new URLSearchParams({ from, to });
  if (filterParam && filterValue) q.set(filterParam, filterValue);
  return req<{ rows: any[]; count: number; from: number; to: number }>(`/scale-reports/${report}?${q}`);
};

// ── สถานะการชั่งรถ อ่านจาก WINSpeed (WGHD/WGDT) — อ่านอย่างเดียว ─────
// แอปไม่เขียนสามตารางนี้เลย เครื่องชั่งเป็นผู้เขียน เราอ่านมาแสดงสถานะ
export type WgType = 'SO' | 'PO' | 'MO';

export type WeighCoverage = {
  Registered: number; Waiting: number; WeighedIn: number; WeighedOut: number;
  TypeSO: number; TypePO: number; TypeMO: number; WithNetWeight: number;
  FirstDate: string | null; LastDate: string | null; LastWeighOut: string | null;
  DetailRows: number; WithCoupon: number;
};
export const fetchWeighCoverage = () => req<WeighCoverage>('/weighing/coverage');

/** หนึ่งคันในคิวชั่ง · `Status` มาเป็นสตริงจากฐาน จึงประกาศเป็น number|string */
export type WeighLiveRow = {
  Id: number; WGType: WgType | null; Status: number | string; StatusText: string;
  MoveBill: string | null; Plate: string | null; DriverName: string | null;
  CVCode: string | null; PartyName: string | null;
  DateReg: string | null; DateIn: string | null; DateOut: string | null;
  WeightIn: number | null; WeightOut: number | null; WeightNet: number | null;
  TotalTon: number | null; TotalKasob: number | null;
  SPID: number | null; SODocuNo: string | null; SODocuType: number | string | null;
  SODate: string | null; AppvDocuNo: string | null; CouponFlag: string | null; clearflag: string | null;
  SoStage: 'WAITING' | 'LOADING' | 'SHIPPED' | null;
  Lines: number; CouponLines: number;
};
export type WeighTally = { waiting: number; weighedIn: number; weighedOut: number; unknown: number };

export const fetchWeighLive = (type?: WgType, sinceHours = 24) => {
  const q = new URLSearchParams({ sinceHours: String(sinceHours) });
  if (type) q.set('type', type);
  return req<{ rows: WeighLiveRow[]; count: number; tally: WeighTally; sinceHours: number; serverTime: string }>(
    `/weighing/live?${q}`);
};

export const fetchWeighAnomalies = () =>
  req<{ rows: any[]; count: number }>('/weighing/anomalies');

export const fetchWeighingReport = (
  report: string,
  from: string,
  to: string,
  type?: WgType,
  opts?: { status?: string; search?: string },
) => {
  const q = new URLSearchParams({ from, to });
  if (type) q.set('type', type);
  if (opts?.status) q.set('status', opts.status);
  if (opts?.search) q.set('search', opts.search);
  return req<{ rows: any[]; count: number; from: string; to: string }>(`/weighing/${report}?${q}`);
};

export type WeighingTicketItem = {
  Id: number; ListNo: number; GoodID: number; GoodName: string;
  GoodQty2: number | null; GoodTon: number | null; GoodKasob: number | null; GoodKG: number | null;
  GoodWeight?: number | null;
  SoDocuNo?: string | null;
  StoreCode: string | null; StoreName: string | null;
  StoreCode2: string | null; StoreName2: string | null;
  STOCode?: string | null;
  STOCode2?: string | null;
  GoodKasob1?: number | null;
  GoodKasob2?: number | null;
  GoodTon1?: number | null;
  GoodTon2?: number | null;
  CouponNo: string | null; RefNo: string | null;
};

export interface FmWh018DisplayRow {
  rowKey?: string;
  listNo: number;
  goodId?: number | null;
  goodName: string;
  goodWeight: number;
  kasob?: number;
  ton?: number;
  goodKasob?: number;
  goodTon?: number;
  soDocuNo: string | null;
  couponNo: string | null;
  stoCode: string | null;
  stoName?: string | null;
  stoLabel?: string | null;
  splitPart?: number | null;
  isSplitSubRow?: boolean;
}

export interface FmWh018SlipItem {
  id?: number;
  listNo: number;
  goodId?: number | null;
  goodName: string;
  goodWeight: number;
  goodKasob: number;
  goodTon: number;
  soDocuNo: string | null;
  couponNo: string | null;
  stoCode: string | null;
  stoCode2?: string | null;
  goodKasob1?: number | null;
  goodKasob2?: number | null;
  goodTon1?: number | null;
  goodTon2?: number | null;
}

export interface FmWh018Slip {
  id: number;
  moveBill: string | null;
  wgType: string | null;
  status: string | number | null;
  statusText: string | null;
  customerCode: string | null;
  customerName: string | null;
  truckPlate: string | null;
  docuNo: string | null;
  spid: number | null;
  driverId?: number | null;
  driverName: string | null;
  driverAddress: string | null;
  driverTel?: string | null;
  dateReg?: string | null;
  dateInText: string | null;
  dateOutText: string | null;
  weightIn: number | null;
  weightOut: number | null;
  weightNet: number | null;
  totalKasob: number;
  totalTon: number;
  remark?: string | null;
  isoStamp?: ReportIsoStamp | null;
  formCode: string;
  items: FmWh018SlipItem[];
  displayRows: FmWh018DisplayRow[];
}

export interface TripWeighSlipsResponse {
  ok: boolean;
  tripId: number | string;
  tripCode?: string | null;
  truckPlate?: string | null;
  slips: FmWh018Slip[];
}

/** ใบชั่งของ WINSpeed (dbo.WGHD) — คนละตัวกับ `WeighTicket` ใน ../types ซึ่งเป็นใบชั่งของแอปเอง */
export type WeighingTicket = {
  Id: number; WGType: WgType | null; Status: number | string; StatusText: string;
  MoveBill: string | null; CarNo: string | null; DriverName: string | null;
  DriverAddress?: string | null; DriverTel?: string | null;
  CVCode: string | null; CVName: string | null; SPID: number | null; DocuNo: string | null;
  DateReg: string | null;
  DateInText: string | null; DateInFull?: string | null; WeightIn: number | null;
  DateOutText: string | null; DateOutFull?: string | null; WeightOut: number | null; WeightNet: number | null;
  TotalTon: number | null; TotalKasob: number | null;
  SODocuNo: string | null; SODocuType: number | string | null; SODate: string | null;
  AppvDocuNo: string | null; CouponFlag: string | null; SOPlate: string | null;
  Remark?: string | null;
  items: WeighingTicketItem[];
  totals: { ton: number; kasob: number; kgFromSacks: number };
  fmWh018?: FmWh018Slip;
};
export const fetchWeighingTicket = (id: number) => req<WeighingTicket>(`/weighing/tickets/${id}`);
export const fetchTripWeighSlips = (tripId: number | string) =>
  req<TripWeighSlipsResponse>(`/trips/${encodeURIComponent(String(tripId))}/weigh-slips`);

/**
 * Resolve native 103/104 rows to actual WGHD evidence.  This is read-only:
 * a scale plate is displayed as observed evidence and does not rewrite the
 * vehicle printed on an issued WinSpeed document.
 */
export type SalesOrderWeighingLink = {
  linkStatus: 'LINKED' | 'AMBIGUOUS' | 'UNLINKED';
  bookingSoid: number | null;
  weighingCount: number;
  waitingCount: number;
  weighedInCount: number;
  weighedOutCount: number;
  vehicleStatus: 'NO_WEIGHING' | 'SINGLE_VEHICLE' | 'MULTIPLE_VEHICLES' | 'PLATE_MISSING';
  actualPlate: string | null;
  lastWeighing: {
    id: number; status: number; statusText: string; plate: string | null; moveBill: string | null;
    dateReg: string | null; dateIn: string | null; dateOut: string | null;
    weightNet: number | null; totalTon: number | null;
  } | null;
};

export const fetchSalesOrderWeighingLinks = (documents: Array<{ soid: number; docuType: 103 | 104 }>) => {
  const joined = documents.map(d => `${d.soid}:${d.docuType}`).join(',');
  return req<{ data: Record<string, SalesOrderWeighingLink> }>(`/weighing/sales-links?documents=${encodeURIComponent(joined)}`, { silent: true });
};

// W2: พิมพ์เอกสาร WinSpeed จาก Sale-App (ใบ 116 ใบขน/ใบตัดตั๋ว · ใบ 107 ใบส่งของ) — อ่านอย่างเดียว
export type NativeSlipItem = {
  Listno: number; CouponNo: string | null; GoodCode: string | null; GoodName: string | null;
  InveName: string | null; LocaName: string | null; GoodQty: number; RemaQty: number; PostInv: string | null;
  DeliveryNo: string | null; CustName: string | null; CustCode: string | null; InvoiceNo: string | null; BookingNo: string | null;
};
export type NativeSlipDoc = {
  type: 116; RedemtionID: number; DocuNo: string; DocuDate: string; Receiver: string | null; Plate: string | null;
  SumGoodQty: number; DocuStatus: string | null; IsCheckAll: string | null;
  RecorderCode: string | null; RecorderName: string | null; NativeApproverCode: string | null; NativeApproverName: string | null;
  items: NativeSlipItem[];
  scale: { Id: number; CarNo: string | null; WeightIn: number | null; WeightOut: number | null; WeightNet: number | null; Status: string | null; DateIn: string | null; DateOut: string | null } | null;
  appApproval: { ApproverCode: string | null; ApproverName: string | null; SlipSource: 'SCALE' | 'MANUAL' | null; ExceptionRequired: boolean | null; SelfApproval: boolean | null } | null;
};
export type NativeInvoiceItem = {
  ListNo: number; GoodCode: string | null; GoodName: string | null; GoodQty2: number; UnitName: string | null;
  GoodPrice2: number; GoodDiscFormula: string | null; GoodAmnt: number; RefDocuNo: string | null; InveName: string | null;
};
// ช่องข้อมูลตามฟอร์ม WinSpeed "ใบส่งของ" (dr_so_saleorder_tax_worldfart)
export type NativeInvoiceDoc = {
  type: 107; SOInvID: number; DocuNo: string; DocuDate: string; CustCode: string | null; CustName: string | null;
  CustAddr1: string | null; CustAddr2: string | null; ShipAddr1: string | null; ShipAddr2: string | null;
  Tel: string | null; Fax: string | null; ContactName: string | null;
  InvNo: string | null; InvDate: string | null; CustPONo: string | null; SONo: string | null;
  CreditDays: number | null; DueDate: string | null; SendDate: string | null;
  SumGoodAmnt: number; BillDiscFormula: string | null; BillDiscAmnt: number | null; BillAftrDiscAmnt: number | null;
  AdvnAmnt: number | null; AftrAdvnAmnt: number | null;
  VATType: number | string | null; VATRate: number | null; VATAmnt: number | null; NetAmnt: number;
  DocuStatus: string | null; PostGL: string | null; CouponFlag: string | null;
  SalesCode: string | null; SalesName: string | null; BrchName: string | null;
  Remark1: string | null; Remark2: string | null; Remark3: string | null;
  items: NativeInvoiceItem[]; slips: string[]; coupons: string[]; plates: string[];
  company: { companyNameTh?: string | null; companyNameEn?: string | null; addressTh?: string | null; tel?: string | null; fax?: string | null; taxId?: string | null; branchNameTh?: string | null; branchCode?: string | null } | null;
};
// ช่องข้อมูลตามฟอร์มกระดาษพิมพ์หัวของ WinSpeed "ใบสั่งจ่ายสินค้า" (dr_so_delivery_order_pre)
export type NativeDeliveryOrderItem = {
  ListNo: number; GoodQty2: number; UnitName: string | null; GoodCode: string | null; GoodName: string | null; GoodPrice2: number; GoodAmnt: number;
};
export type NativeDeliveryOrderDoc = {
  type: 104; SOID: number; DocuNo: string; DocuDate: string; CustCode: string | null; CustName: string | null;
  Address1: string | null; Address2: string | null; ShipToAddress1: string | null; ShipToAddress2: string | null; ContTel: string | null;
  CustPONo: string | null; EmpName: string | null; CreditDays: number | null; ShipDate: string | null; RefNo: string | null; RefDate: string | null;
  SumGoodAmnt: number; NetAmnt: number; DocuStatus: string | null;
  Remark1: string | null; Remark2: string | null; Remark3: string | null; Define1: string | null; CarLicense: string | null; CouponNo: string | null;
  items: NativeDeliveryOrderItem[];
};
// ทุกใบแนบประวัติการพิมพ์จาก Sale-App มาด้วย (null = อ่านประวัติไม่ได้ ไม่ขวางการพิมพ์)
export type NativePrintLog = { count: number; lastAt: string | null };
type WithPrintLog<T> = T & { printLog?: NativePrintLog | null };
export const fetchNativeDeliveryOrderPrint = (docuNo: string) => req<WithPrintLog<NativeDeliveryOrderDoc>>(`/native-print/104/${encodeURIComponent(docuNo)}`);
export const fetchNativeSlipPrint = (docuNo: string) => req<WithPrintLog<NativeSlipDoc>>(`/native-print/116/${encodeURIComponent(docuNo)}`);
export const fetchNativeInvoicePrint = (docuNo: string) => req<WithPrintLog<NativeInvoiceDoc>>(`/native-print/107/${encodeURIComponent(docuNo)}`);
/** กดพิมพ์หนึ่งครั้ง = บันทึกหนึ่งแถวใน wf.NativePrintLog */
export const logNativePrint = (type: 104 | 116 | 107, docuNo: string) =>
  req<{ ok: boolean; printLog: NativePrintLog | null }>(`/native-print/${type}/${encodeURIComponent(docuNo)}/printed`, { method: 'POST', silent: true });

// สายอนุมัติของแบบขออนุมัติรายการส่งเสริมการขาย (ชั้น 3 = ผู้จัดการฝ่ายขาย)
export const fetchRebatePlanApprovals = (planId: number) =>
  req<any[]>(`/rebate/plans/${planId}/approvals`);

export const submitRebatePlan = (planId: number) =>
  req<{ id: number; status: string; currentTier?: number; message?: string }>(
    `/rebate/plans/${planId}/submit`, { method: 'POST', body: '{}' });

export const approveRebatePlan = (planId: number, note?: string) =>
  req<{ id: number; status: string; currentTier?: number; message?: string }>(
    `/rebate/plans/${planId}/approve`, { method: 'POST', body: JSON.stringify({ note }) });

export const rejectRebatePlan = (planId: number, reason: string) =>
  req<{ id: number; status: string; message?: string }>(
    `/rebate/plans/${planId}/reject`, { method: 'POST', body: JSON.stringify({ reason }) });

// ── Sale Trip Board (เฟส 4) ───────────────────────────────────
// ลำดับชั้น เที่ยวรถ → ลูกค้า → ใบจอง → รายการสินค้า
// ทุกอย่างเป็นการอ่านอย่างเดียว ไม่มีการเขียน dbo
export type TripLine = {
  memberKind: 'DRAFT' | 'CONFIRMED';
  memberId: string;
  listNo: number;
  goodId?: number | string | null;
  goodCode: string | null;
  goodName: string | null;
  qtyTon: number | null;
  qtyBag: number | null;
  pricePerTon: number | null;
  netPricePerTon: number | null;
  lineAmount: number | null;
  isGiveaway: boolean | number;
  loadSequence: number | null;
  masterQty: number | null;
  childQty: number | null;
  salesMasterQty?: number | null;
  salesChildQty?: number | null;
  splitSpecified?: boolean;
  refControlTicketNo: string | null;
  isControlTicketDrawn: boolean | number | null;
  giveawayApprovalStatus: string | null;
};

export type TripWeighRow = {
  id: number; carNo: string | null; dateReg: string | null;
  status: number | string; wgType: string | null;
  weightIn: number | null; weightOut: number | null; weightNet: number | null;
  tONNet: number | null; docuNo: string | null; moveBill: string | null;
};

export type TripPendingRequest = {
  id: number | string;
  memberId: string;
  stageAtRequest: string;
  requestType?: string | null;
  reasonCode: string;
  reasonText: string | null;
  reasonDetail: string | null;
  holdTruck: boolean | number;
  requestedByName: string | null;
  requestedAt: string;
};

export type TripBooking = {
  memberKind: 'DRAFT' | 'CONFIRMED';
  memberId: string;
  custId?: string | null;
  custCode?: string | null;
  custName?: string | null;
  docuNo: string | null;
  docuDate: string | null;
  docuType: number | null;
  salesUserId?: number | null;
  salesName?: string | null;
  salesEmpCode?: string | null;
  customerPrimaryEmpId?: number | null;
  customerPrimarySalesUserId?: number | null;
  customerPrimarySalesName?: string | null;
  resolvedEmpId?: number | null;
  empIdSource?: string | null;
  enteredByUserId?: number | null;
  createdByUserId?: number | null;
  createdBy?: number | null;
  createdByName?: string | null;
  createdByActorUserId?: number | null;
  createdByActorName?: string | null;
  createdAt: string | null;
  updatedByUserId?: number | null;
  updatedBy?: number | null;
  updatedByName?: string | null;
  updatedByActorUserId?: number | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
  soPrefix: string | null;
  status: string | null;
  soid: number | null;
  deliveryDate: string | null;
  pkgStatus?: string | null;
  isLoaded?: boolean;
  aiNo?: string | null;
  deliveryNo?: string | null;
  deliverySoid?: number | null;
  splitSpecified?: boolean;
  truckTypeId?: string | null;
  truckTypeName?: string | null;
  isTrailerTruck?: boolean;
  workflowStatus?: 'PENDING_APPROVAL' | 'CONFIRMED' | 'PICKING' | 'LOADED';
  totalTon: number;
  totalAmt?: number;
  weighing: TripWeighRow[];
  pendingRequests: TripPendingRequest[];
  lines: TripLine[];
};

export type TripCustomer = { custId: string | null; custCode?: string | null; custName: string | null; bookings: TripBooking[] };

export type TripBoardRow = {
  tripId: number | string;
  tripCode: string;
  transRegistration: string | null;
  driverName: string | null;
  status: string | null;
  pickupDueDate: string | null;
  preSlingRequired: boolean | number;
  tripRemark: string | null;
  saleOwners?: import('../types').SaleOwnerSummary[];
  createdBy?: number | null;
  createdByUserId?: number | null;
  createdByName: string | null;
  createdByActorUserId?: number | null;
  createdByActorName?: string | null;
  createdAt?: string | null;
  updatedBy?: number | null;
  updatedByUserId?: number | null;
  updatedByName?: string | null;
  updatedByActorUserId?: number | null;
  updatedByActorName?: string | null;
  updatedAt?: string | null;
  orderCount: number;
  totalAmt?: number;
  isStandalone?: boolean;
  capacity: {
    capacityTon: number; tolerancePct: number; maxTon: number;
    plannedTon: number; giveawayTon: number;
    remainingTon: number | null; usedPct: number | null; over: boolean;
  };
  weighing: {
    phase: 'PLANNED' | 'REGISTERED' | 'LOADING' | 'SHIPPED' | 'PARTIAL';
    label: string;
    rows: TripWeighRow[];
  };
  hold: { held: boolean; pendingCount: number; requests: TripPendingRequest[] };
  multiCustApproval?: MultiCustTripApprovalSummary;
  customers: TripCustomer[];
  loadPlanStatus?: string | null;
  loadPlanRevision?: number | null;
  warehouseAckAt?: string | null;
  truckTypeId?: string | null;
  truckTypeName?: string | null;
  maxWeightMain?: number | null;
  maxWeightTrailer?: number | null;
  isTrailerTruck?: boolean;
  truckTypeVerifiedByWarehouse?: boolean;
  anySplitSpecified?: boolean;
};

export type MultiCustTripCustomerInfo = {
  custId: string;
  custName: string;
  orderCount: number;
  docuNos: string[];
};

export type TripMultiCustApprovalRow = {
  id: number;
  tripId: number;
  tripCode: string | null;
  tripRevision: number;
  minCustomersSetting: number;
  customerCount: number;
  customerIds: string[];
  customerSummary: string | null;
  customerFingerprint: string;
  orderCount: number;
  totalTon: number;
  totalAmount: number;
  reasonText: string | null;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED' | 'CANCELLED';
  requestedBy: number;
  requestedByName?: string | null;
  approvedBy: number | null;
  approvedByName?: string | null;
  approvedAt: string | null;
  approvalNote: string | null;
  createdAt: string;
  updatedAt: string | null;
  transRegistration?: string | null;
  driverName?: string | null;
  pickupDueDate?: string | null;
  tripStatus?: string | null;
  currentTripRevision?: number | null;
  approvalTier?: 'MANAGER' | 'EXECUTIVE';
  requiredPositions?: string | null;
  canApprove?: boolean;
  blockReason?: string | null;
};

export type MultiCustTripApprovalSummary = {
  minCustomers: number;
  customerCount: number;
  customerIds: string[];
  customerFingerprint: string;
  customers: MultiCustTripCustomerInfo[];
  customerSummary: string;
  requiresApproval: boolean;
  approvalStatus: 'NOT_REQUIRED' | 'REQUIRED' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  isApproved: boolean;
  isStale: boolean;
  latestApproval: TripMultiCustApprovalRow | null;
  approvalHistoryHidden?: boolean;
};

// ── เหตุการณ์ผิดกฎ ──────────────────────────────────────────
export type TriageTier = 'MANUAL_REVIEW' | 'AUTO_VERIFY' | 'STAT_ONLY';
export type ResolutionCode =
  | 'MANUAL_ACK'
  | 'AUTO_VERIFIED_DOC_FLOW'
  | 'RESOLVED_BEFORE_WEIGH'
  | 'AUTO_CONFIRMED_VIOLATION'
  | 'AUTO_RECORDED_STAT'
  | 'CANCELLED_DOC'
  | 'FALSE_POSITIVE'
  | 'CUTOVER_LEGACY'
  | 'COMPLETED_HISTORY';
export type OriginSource = 'SALE_APP_CONFIRMED' | 'SALE_APP_UNCONFIRMED_DRAFT' | 'WINSPEED_DIRECT';
export type MyIncidentActionItem = {
  tripId: number;
  tripCode: string;
  truckPlate: string | null;
  soCount: number;
  docuNos: string[];
  custNames: string[];
  confirmedAt: string | null;
  incidentIds: number[];
  isMine: boolean;
};
export type IncidentGroupSummaryItem = {
  type: string;
  label: string;
  triageTier: TriageTier;
  openCount: number;
  totalCount: number;
};
export type IncidentAutoVerifyRunSummary = {
  repairedNullSoid: number;
  dedupedDuplicates: number;
  reclassifiedFalsePositive990000005: number;
  backfilledOriginSource: number;
  autoVerify: {
    checked: number;
    closedCount: number;
    byRule: Record<string, number>;
  };
};
export type SalesComplianceRow = {
  empId: number | null;
  empCode: string;
  salesName: string;
  regionName: string;
  totalBookings: number;
  totalViolations: number;
  violationRatePct: number;
  missingPickupViolationCount: number;
  missingPickupFixedInTimeCount: number;
  shortLeadTimeCount: number;
  afterArrivalCount: number;
  draftBypassCount: number;
  priceViolationCount: number;
  otherViolationCount: number;
  byWeek?: Array<{ key: string; label: string; count: number }>;
  byMonth?: Array<{ key: string; label: string; count: number }>;
};
export type IncidentType = { type: string; label: string; severity: string; triageTier?: TriageTier };
export type IncidentRow = {
  Id: number; IncidentType: string; TypeLabel: string; Severity: string; SOID: number | null; DocuNo: string | null;
  WghdId: number | null; Detail: string | null; OccurredAt: string | null; Status: 'OPEN' | 'ACK';
  AckAt: string | null; AckNote: string | null; AckByName?: string | null; CustName?: string | null; SalesName?: string | null;
  SourceHidden?: boolean;
  TriageTier?: TriageTier;
  ResolutionCode?: ResolutionCode | null;
  OriginSource?: OriginSource | null;
};
export type IncidentStep = { at: string | null; step: string; who: string | null; doc: string | null; note: string | null };
export type IncidentDetail = IncidentRow & {
  timeline: {
    booking: { DocuNo: string | null; AppvDocuNo: string | null; CustName: string | null; SalesName: string | null; ApproverName: string | null } | null;
    deliveries: { DocuNo: string; SOID: number }[];
    invoices: { DocuNo: string; Docutype: number }[];
    steps: IncidentStep[];
  };
};
export type IncidentPagedResponse = {
  rows: IncidentRow[];
  totalCount: number;
  page: number;
  limit: number;
  countsByStatus: { open: number; ack: number; total: number };
  countsByTier?: { manualOpen: number; autoOpen: number; statTotal: number; allOpen: number };
  groupSummary?: IncidentGroupSummaryItem[];
};
export type BulkAckResponse = {
  ok: boolean;
  ackedCount: number;
  ackedIds: number[];
  skippedReconcileRequired: number;
  skippedAlreadyAcked?: number;
  skippedOutOfScope?: number;
  skippedCount: number;
};
export type BulkAckOptions = {
  resolutionCode?: 'MANUAL_ACK' | 'FALSE_POSITIVE' | 'CUTOVER_LEGACY';
  selectAllByType?: boolean;
  incidentType?: string;
};
export const fetchIncidentTypes = () => req<IncidentType[]>('/incidents/types', { silent: true });
export const fetchIncidents = (params?: {
  status?: string; type?: string; severity?: string; sales?: string; search?: string; from?: string; to?: string;
  tier?: string; resolutionCode?: string; originSource?: string;
}) => {
  const qs = new URLSearchParams(Object.fromEntries(Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== '') as [string, string][])).toString();
  return req<IncidentRow[]>(`/incidents${qs ? `?${qs}` : ''}`);
};
export const fetchIncidentsPaged = (params?: {
  status?: string; type?: string; severity?: string; sales?: string; search?: string; from?: string; to?: string;
  tier?: string; resolutionCode?: string; originSource?: string;
  page?: number; limit?: number;
}) => {
  const entries = Object.entries({ ...(params || {}), paged: '1' })
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => [k, String(v)]);
  const qs = new URLSearchParams(entries).toString();
  return req<IncidentPagedResponse>(`/incidents?${qs}`);
};
export const fetchIncident = (id: number) => req<IncidentDetail>(`/incidents/${id}`);
export const ackIncident = (id: number, note: string) =>
  req<{ id: number; status: string }>(`/incidents/${id}/ack`, { method: 'PATCH', body: JSON.stringify({ note }) });
export const bulkAckIncidents = (ids: number[], note: string, options?: BulkAckOptions) =>
  req<BulkAckResponse>('/incidents/bulk-ack', {
    method: 'POST',
    body: JSON.stringify({ ids, note, ...(options || {}) }),
  });
export const fetchMyIncidentActionItems = () =>
  req<{ items: MyIncidentActionItem[] }>('/incidents/my-action-items', { silent: true });
export const setTripPickupDate = (tripId: number | string, pickupDueDate: string) =>
  req<{ ok: boolean; tripId: number; pickupDueDate: string; resolvedIncidentCount: number }>(
    `/trips/${tripId}/pickup-date`,
    { method: 'PATCH', body: JSON.stringify({ pickupDueDate }) },
  );
export const runIncidentAutoVerify = (dryRun = false) =>
  req<IncidentAutoVerifyRunSummary>('/incidents/auto-verify/run', {
    method: 'POST',
    body: JSON.stringify({ dryRun }),
  });
export type WeeklyIncidentAlertStatus = {
  triggered: boolean;
  threshold: number;
  lineEnabled?: boolean;
  weekKey: string;
  todayBkk: string;
  weekStartBkkDate: string;
  weeklyNetCount: number;
  weeklyOpenCount: number;
  weeklyHighCount: number;
  totalOpenCount: number;
  totalHighOpenCount: number;
  autoVerifiedWeeklyCount?: number;
  statOnlyWeeklyCount?: number;
  resolvedBeforeWeighWeeklyCount?: number;
  autoOpenCount?: number;
  weeklyAllOperationalCount?: number;
  topTypes: Array<{ type: string; label: string; count: number; openCount: number }>;
  lastSentWeekKey?: string | null;
  lastSentDateBkk?: string | null;
  lastSentAt?: string | null;
};
export const fetchWeeklyIncidentAlert = () =>
  req<WeeklyIncidentAlertStatus>('/incidents/weekly-alert', { silent: true });

export type BookingReconcileLine = {
  lineNo: number;
  goodId: number;
  goodCode: string;
  goodName: string;
  isNonCommercial: boolean;
  quantityTon: number;
  invoicePrice: number;
  basePrice: number | null;
  sellingPrice: number;
  mode: 'POOL' | 'CASH' | null;
  rebatePerTon: number | null;
  totalRebate: number | null;
  matchedFromPriorGood: boolean;
  ambiguousPoolDiscount: boolean;
  priorSellingPrice: number | null;
  priorRebatePerTon: number | null;
  priorLineNo?: number | null;
  priorLineGoodId?: number | null;
  priorLineQtyTon?: number | null;
  priorLineInvoicePrice?: number | null;
  priorLineRebatePerTon?: number | null;
  standardLimitPerTon?: number;
  maxLimitPerTon?: number;
  status?: 'ADDED' | 'CHANGED' | 'UNCHANGED' | 'TICKET_OR_ZERO';
  error?: string;
};

export type BookingReconcilePreview = {
  booking: {
    soId: number;
    docuNo: string;
    wfRef: string | null;
    docuStatus: string;
    custId: number;
    custName: string;
    empId: number | null;
    salesUserId: number | null;
    saleDate: string | null;
    appvDocuNo: string | null;
    appvFlag: string | null;
  };
  canReconcile: boolean;
  blockReason: string | null;
  priorSnapshotRevision: number | null;
  nextSnapshotRevision: number | null;
  hasSnapshotDrift: boolean;
  hasLineExtDrift: boolean;
  hasDocuNoDrift: boolean;
  accrualCount: number;
  priorLines: Array<{
    lineNo: number;
    goodId: number;
    quantityTon: number;
    basePrice: number;
    sellingPrice: number;
    invoicePrice: number;
    mode: 'POOL' | 'CASH';
    rebatePerTon: number;
    totalRebate: number;
    revisionSource: string;
  }>;
  proposedLines: BookingReconcileLine[];
  openIncidents: Array<{ id: number; incidentType: string; severity: string; detail: string; occurredAt: string | null }>;
};

export type BookingReconcileResult = {
  soId: number;
  docuNo: string;
  priorSnapshotRevision: number | null;
  newSnapshotRevision: number | null;
  snapshotCreated: boolean;
  lineExtSynced: boolean;
  wfRefUpdated: boolean;
  ackedIncidentIds: number[];
};

export const fetchBookingReconcilePreview = (soId: number) =>
  req<BookingReconcilePreview>(`/incidents/booking-reconcile/${soId}/preview`);

export const reconcileBookingSnapshot = (
  soId: number,
  body: { reason: string; lineOverrides?: Record<number, { mode: 'POOL' | 'CASH'; sellingPrice?: number }> },
) =>
  req<BookingReconcileResult>(`/incidents/booking-reconcile/${soId}`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const fetchTripBoard = (
  params?: { status?: string; search?: string; dateFrom?: string; dateTo?: string; docDateFrom?: string; includeStandalone103?: boolean; warehouseQueue?: boolean },
  init?: RequestInit,
) => {
  const q = new URLSearchParams();
  if (params?.status) q.set('status', params.status);
  if (params?.search) q.set('search', params.search);
  if (params?.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params?.dateTo) q.set('dateTo', params.dateTo);
  if (params?.docDateFrom) q.set('docDateFrom', params.docDateFrom);
  if (params?.includeStandalone103) q.set('includeStandalone103', '1');
  if (params?.warehouseQueue) q.set('warehouseQueue', '1');
  const qs = q.toString();
  return req<{ data: TripBoardRow[] }>(`/trips/board${qs ? `?${qs}` : ''}`, init);
};

export type LoadingPlanRow = TripLine & {
  qtyPiece?: number;
  step: number;
  soid?: number | string | null;
  docuNo: string | null;
  deliveryNo?: string | null;
  workflowStatus?: string | null;
  soPrefix: string | null;
  custId: string | null;
  custName: string | null;
  preSling: boolean;
  truckRemark: string | null;
  remark: string | null;
  split: { masterQty: number; childQty: number } | null;
  splitSpecified?: boolean;
  salesMasterQty?: number | null;
  salesChildQty?: number | null;
};

export type LoadingPlanMember = {
  memberKind: 'DRAFT' | 'CONFIRMED';
  memberId: string;
  soid?: number | string | null;
  docuNo: string | null;
  deliveryNo?: string | null;
  deliverySoid?: number | null;
  isLoaded?: boolean;
  workflowStatus?: string | null;
  custId?: string | null;
  custName?: string | null;
  soPrefix?: string | null;
  status?: string | null;
};

export type LoadingPlan = {
  trip: TripBoardRow & {
    effectiveLoadPlanStatus?: string | null;
    truckTypeId?: string | null;
    anySplitSpecified?: boolean;
  };
  capacityInfo?: {
    truckTypeId?: string | null;
    truckTypeName?: string | null;
    maxWeightMain?: number | null;
    maxWeightTrailer?: number | null;
    status?: string | null;
    plateProfileVerified?: boolean;
    truckTypeVerifiedByWarehouse?: boolean;
    isTrailerTruck?: boolean;
    [key: string]: any;
  };
  totals: {
    totalTon: number;
    excludedControlTicketTon?: number;
    excludedControlTicketBills?: number;
    capacityTon: number;
    tolerancePct: number;
    maxTon: number;
    over: boolean;
    lineCount: number;
  };
  weighing?: {
    phase: 'PLANNED' | 'REGISTERED' | 'LOADING' | 'SHIPPED' | 'PARTIAL';
    label: string;
    locked: boolean;
    records: Array<{
      id: number;
      spid: number;
      carNo?: string | null;
      status: string;
      weightIn?: number | null;
      weightOut?: number | null;
      weightNet?: number | null;
      tonNet?: number | null;
      docuNo?: string | null;
      moveBill?: string | null;
      dateIn?: string | null;
      dateOut?: string | null;
    }>;
  };
  hold?: {
    held: boolean;
    pendingCount: number;
    awaitingResume: boolean;
    requests: Array<{
      id: number;
      soid?: string | null;
      requestType?: 'EDIT' | 'CANCEL' | string;
      stageAtRequest?: string | null;
      reasonCode?: string | null;
      reasonText?: string | null;
      reasonDetail?: string | null;
      status?: string | null;
      holdTruck?: boolean | number;
      requestedByName?: string | null;
      reviewedByName?: string | null;
    }>;
  };
  members?: LoadingPlanMember[];
  alerts: { level: 'info' | 'warn' | 'error'; text: string }[];
  plan: LoadingPlanRow[];
};

export const fetchLoadingPlan = (tripId: number | string) =>
  req<LoadingPlan>(`/trips/${tripId}/loading-plan`);

export const warehouseConfirmLoadPlan = (tripId: number | string, data: {
  truckTypeId: string;
  sequences?: Array<{
    memberKind: 'DRAFT' | 'CONFIRMED';
    memberId: string;
    lineNum: number;
    loadSequence: number;
    masterQty?: number;
    childQty?: number;
  }>;
  overloadReason?: string;
  resumeFromHold?: boolean;
  markLoaded?: boolean;
  note?: string;
  splitOverrideAcknowledged?: boolean;
  splitOverrideSummary?: string | null;
}) => req<{
  tripId: number;
  loadPlanStatus: string;
  loadPlanRevision: number;
  truckTypeId: string;
  truckCapacityTon: number;
  updatedLines: number;
  markedLoadedCount: number;
  warehouseAckAt: string;
  warehouseAckBy: number;
  message: string;
}>(`/trips/${tripId}/load-plan/warehouse-confirm`, { method: 'POST', body: JSON.stringify(data) });

// ── คำขอแก้ไขหลังยืนยัน + Hold รถ (เฟส 5) ─────────────────────
export type EditStage = 'CONFIRMED' | 'REGISTERED' | 'LOADING' | 'SHIPPED' | 'POLICY' | 'SO_CANCEL' | 'SO_DELETE';

export type EditReason = {
  reasonCode: string;
  reasonText: string;
  appliesTo: string;
  requiresHold: boolean | number;
  sortOrder: number;
};

export type EditRequestRow = {
  id: number | string;
  soid: string | null;
  tripId: number | string | null;
  requestType?: 'EDIT' | 'CANCEL' | 'UNLOCK' | string;
  stageAtRequest: EditStage;
  reasonCode: string;
  reasonText: string | null;
  reasonDetail: string | null;
  holdTruck: boolean | number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  requestedBy: number | string;
  requestedByName: string | null;
  requestedAt: string;
  reviewedByName: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  docuNo: string | null;
  issuedDeliveryNo?: string | null;
  custName: string | null;
  tripCode: string | null;
  transRegistration: string | null;
  truckPlate?: string | null;
};

export type EditStageInfo = {
  soid: string;
  docuNo: string | null;
  docuType?: number;
  aiNo?: string | null;
  issuedDeliveryNo?: string | null;
  issuedDeliverySoid?: number | null;
  custName: string | null;
  tripId: number | string | null;
  tripCode: string | null;
  transRegistration: string | null;
  stage: EditStage;
  stageLabel: string;
  editable: boolean;
  weighRows: number;
  pendingRequest: {
    id: number | string;
    reasonCode: string;
    reasonText?: string | null;
    reasonDetail?: string | null;
    requestType?: string | null;
    holdTruck: boolean | number;
  } | null;
};

export const fetchEditReasons = (stage?: EditStage | string) =>
  req<{ data: EditReason[] }>(`/edit-requests/reasons${stage ? `?stage=${stage}` : ''}`);

export const fetchEditStage = (soid: string | number) =>
  req<EditStageInfo>(`/edit-requests/stage/${soid}`);

export const fetchEditRequests = (
  params?: { status?: string; soid?: string; tripId?: number | string; mine?: boolean },
  init?: RequestInit,
) => {
  const q = new URLSearchParams();
  if (params?.status) q.set('status', params.status);
  if (params?.soid) q.set('soid', String(params.soid));
  if (params?.tripId) q.set('tripId', String(params.tripId));
  if (params?.mine) q.set('mine', '1');
  const qs = q.toString();
  return req<{ data: EditRequestRow[] }>(`/edit-requests${qs ? `?${qs}` : ''}`, init);
};

export const createEditRequest = (body: {
  soid: string | number;
  reasonCode: string;
  reasonDetail?: string;
  requestType?: 'EDIT' | 'CANCEL';
}) =>
  req<{
    id: number;
    requestType?: string;
    stage: EditStage;
    stageLabel: string;
    holdTruck: boolean;
    issuedDeliveryNo?: string | null;
    message: string;
    holdWarning?: string | null;
  }>('/edit-requests', { method: 'POST', body: JSON.stringify(body) });

export const approveEditRequest = (id: number | string, note?: string) =>
  req<{
    id: number;
    status: string;
    unlocked: boolean;
    winspeedActionRequired?: boolean;
    deliveryNo?: string | null;
    message: string;
    holdReleaseWarning?: string | null;
  }>(`/edit-requests/${id}/approve`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const rejectEditRequest = (id: number | string, note: string) =>
  req<{ id: number; status: string; message: string; holdReleaseWarning?: string | null }>(
    `/edit-requests/${id}/reject`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const cancelEditRequest = (id: number | string, note?: string) =>
  req<{ id: number; status: string; message: string; holdReleaseWarning?: string | null }>(
    `/edit-requests/${id}/cancel`, { method: 'PATCH', body: JSON.stringify({ note }) });

// ── Price Approvals (P0) ──────────────────────────────────────
export type RebateBookingPricePreview = {
  draftId: number;
  revision: number;
  saleDate: string;
  lines: Array<{
    lineNo: number;
    goodId: number;
    quantityTon: string;
    basePrice: string;
    sellingPrice: string;
    invoicePrice: number;
    rebatePerTon: number;
    requiresManagerApproval: boolean;
    fingerprint: string;
  }>;
};

export const previewRebateBookingPricing = (draftId: number) =>
  req<RebateBookingPricePreview>(`/so/${draftId}/rebate-pricing-preview`);

export type PendingRebateBookingApproval = {
  draftId: number;
  wfRef: string | null;
  custId: string | null;
  custName: string | null;
  truckPlate: string | null;
  tripId: number | null;
  salesUserId: number;
  salesName: string | null;
  revision: number;
  saleDate: string;
  lines: Array<{
    lineNo: number;
    goodId: number;
    goodName?: string | null;
    quantityTon: string;
    basePrice: string;
    sellingPrice: string;
    invoicePrice: number;
    rebatePerTon: number;
    requiresManagerApproval: boolean;
    fingerprint: string;
  }>;
};

export const fetchPendingRebateBookingPricing = () =>
  req<{ enabled: boolean; data: PendingRebateBookingApproval[] }>('/so/rebate-pricing-pending');

export const approveRebateBookingPricing = (draftId: number, input: {
  lineNo: number; expectedRevision: number; expectedFingerprint: string; reason: string;
}) => req<{ id: number; fingerprint: string; saleDate: string; replayed: boolean }>(
  `/so/${draftId}/rebate-pricing-approval`, { method: 'POST', body: JSON.stringify(input) });

export type RebateShipmentEvidence = {
  Id: number; RedemptionId: number | null; RedemptionListNo: number | null; Revision: number;
  DocuNo: string | null; DocuDate: string | null; IsOpeningSource: number; Status: string; HoldReason: string;
  QuantityTon: number | null; SourceSOID: number | null; SourceListNo: number | null; GoodId: number | null;
};
export const fetchRebateShipmentEvidence = () =>
  req<{data: RebateShipmentEvidence[]}>('/rebate-pool/shipment-evidence');
export const stageRebateShipmentEvidence = (redemptionId: number, listNo: number) =>
  req<{id: number; status: string; replayed: boolean}>('/rebate-pool/shipment-evidence/stage',
    {method:'POST', body:JSON.stringify({redemptionId,listNo})});
export const reviewRebateShipmentEvidence = (id: number, input: {
  expectedRevision: number; decision: 'VERIFY' | 'REJECT'; occurredAtUtc?: string; reason: string;
}) => req<{id:number;status:string}>(`/rebate-pool/shipment-evidence/${id}/review`,
  {method:'POST', body:JSON.stringify(input)});

export type PriceApprovalRow = {
  id: number;
  soId: number;
  wfRef: string | null;
  docuNo: string | null;
  soDocuNo: string | null;
  custId: string;
  custName: string | null;
  goodId: string;
  goodCode: string;
  goodName: string | null;
  qtyTon: number;
  announcedPrice: number;
  requestedPrice: number;
  priceDeviationPerTon: number;
  totalDeviationAmt: number;
  priceSource: string;
  documentRevision: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUPERSEDED';
  requestedBy: number;
  requestedByName?: string;
  reasonText: string | null;
  approvedBy: number | null;
  approvedByName?: string;
  approvedAt: string | null;
  approvalNote: string | null;
  createdAt: string;
  updatedAt: string;
  approvalTier?: 'MANAGER' | 'EXECUTIVE';
  requiredPositions?: string | null;
  missingCostFlag?: boolean;
  missingCostForApprover?: boolean;
  belowCostForApprover?: boolean;
  canApprove?: boolean;
  blockReason?: string | null;
};

export const fetchPriceApprovals = (params?: { status?: string; soId?: number | string; custId?: string; mine?: boolean }) => {
  const q = new URLSearchParams();
  if (params?.status) q.set('status', params.status);
  if (params?.soId) q.set('soId', String(params.soId));
  if (params?.custId) q.set('custId', params.custId);
  if (params?.mine) q.set('mine', '1');
  const qs = q.toString();
  return req<{ data: PriceApprovalRow[] }>(`/edit-requests/price-approvals${qs ? `?${qs}` : ''}`);
};

export const approvePriceApproval = (id: number | string, note?: string) =>
  req<{ id: number; status: string; message: string }>(
    `/edit-requests/price-approvals/${id}/approve`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const rejectPriceApproval = (id: number | string, note: string) =>
  req<{ id: number; status: string; message: string }>(
    `/edit-requests/price-approvals/${id}/reject`, { method: 'PATCH', body: JSON.stringify({ note }) });

// ── Sale Trip Confirm & Residual Split (SO-05) ────────────────
export const createTrip = (data: {
  pSling?: boolean;
  remark?: string;
  tripCode?: string;
  transRegistration?: string | null;
  driverName?: string | null;
  truckCapacityTon?: number;
  truckTypeId?: string | null;
  orderIds?: (number | string)[];
  scheduledDate?: string;
  deliveryDate?: string;
}) => req<{
  message: string;
  tripId: number;
  tripCode: string;
  warning?: string | null;
}>('/trips', { method: 'POST', body: JSON.stringify(data) });

export const fetchTrip = (id: number | string) =>
  req<{
    tripId: number; tripCode: string; transRegistration: string | null;
    status?: string | null;
    tripRemark: string | null; preSlingRequired: boolean; documentRevision: number;
    pickupDueDate: string | null;
    weighSlipCount?: number;
    saleOwners?: import('../types').SaleOwnerSummary[];
    createdBy?: number | null;
    createdByUserId?: number | null;
    createdByName?: string | null;
    createdByActorUserId?: number | null;
    createdByActorName?: string | null;
    createdAt?: string | null;
    updatedBy?: number | null;
    updatedByUserId?: number | null;
    updatedByName?: string | null;
    updatedByActorUserId?: number | null;
    updatedByActorName?: string | null;
    updatedAt?: string | null;
    multiCustApproval?: MultiCustTripApprovalSummary;
    orders: {
      id: number | string;
      custId?: string | number;
      custCode?: string | null;
      custName?: string | null;
      status: string;
      reservedSoid?: number | null;
      wghdStatus?: number | null;
      wghdStatusText?: string | null;
      wghdMoveBill?: string | null;
      docStage?: import('../types').DocStage | null;
      salesUserId?: number | null;
      salesName?: string | null;
      salesEmpCode?: string | null;
      enteredByUserId?: number | null;
      createdByUserId?: number | null;
      createdByName?: string | null;
      createdByActorUserId?: number | null;
      createdByActorName?: string | null;
      createdAt?: string | null;
      updatedByUserId?: number | null;
      updatedByName?: string | null;
      updatedByActorUserId?: number | null;
      updatedByActorName?: string | null;
      updatedAt?: string | null;
    }[];
  }>(`/trips/${id}`);

export const requestTripMultiCustApproval = (tripId: number | string, data?: { reason?: string; orderIds?: (number | string)[] }) =>
  req<{
    alreadyApproved: boolean;
    id: number;
    tripId: number;
    tripCode?: string | null;
    status: string;
    minCustomers: number;
    customerCount: number;
    customerIds: string[];
    customerSummary: string;
    message: string;
  }>(`/trips/${tripId}/multi-cust-approval`, { method: 'POST', body: JSON.stringify(data || {}) });

export const cancelTripMultiCustApproval = (tripId: number | string, approvalId: number | string) =>
  req<{ id: number; tripId: number; status: string; message: string }>(
    `/trips/${tripId}/multi-cust-approval/${approvalId}/cancel`, { method: 'PATCH' });

export const fetchTripApprovals = (params?: { status?: string; tripId?: number | string; mine?: boolean }) => {
  const q = new URLSearchParams();
  if (params?.status) q.set('status', params.status);
  if (params?.tripId) q.set('tripId', String(params.tripId));
  if (params?.mine) q.set('mine', '1');
  const qs = q.toString();
  return req<{ data: TripMultiCustApprovalRow[]; requiredRole?: string; canApproveRole?: boolean }>(
    `/edit-requests/trip-approvals${qs ? `?${qs}` : ''}`);
};

export const approveTripApproval = (id: number | string, note?: string) =>
  req<{ id: number; tripId: number; status: string; message: string }>(
    `/edit-requests/trip-approvals/${id}/approve`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const rejectTripApproval = (id: number | string, note: string) =>
  req<{ id: number; tripId: number; status: string; message: string }>(
    `/edit-requests/trip-approvals/${id}/reject`, { method: 'PATCH', body: JSON.stringify({ note }) });

export const confirmTrip = (tripId: number | string, data: {
  confirmedOrderIds: (number | string)[];
  transRegistration: string | null;
  driverName?: string;
  pickupDueDate?: string | null;
  allowMissingPickupDate?: boolean;
  idempotencyKey?: string;
  expectedRevision?: number;
}) => req<{
  message: string;
  tripId: number;
  confirmedOrderCount: number;
  residualTripId: number | null;
  residualTripCode: string | null;
  residualOrderCount: number;
  warning?: string | null;
}>(`/trips/${tripId}/confirm`, { method: 'POST', body: JSON.stringify(data) });

export const submitTripPlan = (tripId: number | string) =>
  req<{
    tripId: number;
    loadPlanStatus: string;
    loadPlanRevision: number;
    message: string;
  }>(`/trips/${tripId}/submit-plan`, { method: 'POST' });

export const deleteTrip = (tripId: number | string) =>
  req<{ message: string; tripId: number }>(`/trips/${tripId}`, { method: 'DELETE' });

// ── Transactional Load Plan & Acknowledgements (SO-07) ────────
export const updateLoadPlan = (tripId: number | string, data: {
  expectedPlanRevision?: number;
  truckTypeId?: string;
  lines: Array<{
    memberKind: 'DRAFT' | 'CONFIRMED';
    memberId: string;
    lineNum: number;
    loadSequence: number;
    masterQty?: number;
    childQty?: number;
  }>;
  reason?: string;
}) => req<{
  tripId: number;
  loadPlanStatus: string;
  loadPlanRevision: number;
  linesCount: number;
  message: string;
}>(`/trips/${tripId}/load-plan`, { method: 'PUT', body: JSON.stringify(data) });

export const acknowledgeLoadPlan = (tripId: number | string, data: {
  expectedPlanRevision: number;
  truckTypeId?: string | null;
  note?: string;
}) => req<{
  tripId: number;
  loadPlanStatus: string;
  loadPlanRevision: number;
  warehouseAckAt: string;
  warehouseAckBy: number;
  message: string;
}>(`/trips/${tripId}/load-plan/ack`, { method: 'POST', body: JSON.stringify(data) });

// ── Master Settings: รายการเหตุผลการขอแก้ไข ────────────────────
export type EditReasonAdmin = EditReason & {
  isActive: boolean | number;
  createdAt: string;
  usageCount: number;
  pendingCount: number;
};

export const fetchEditReasonsAdmin = () =>
  req<{ data: EditReasonAdmin[]; validStages: EditStage[] }>('/edit-requests/admin/reasons');

export type EditReasonInput = {
  reasonCode: string;
  reasonText: string;
  appliesTo: string[];
  requiresHold: boolean;
  sortOrder: number;
  isActive: boolean;
};

export const createEditReason = (body: EditReasonInput) =>
  req<{ reasonCode: string; message: string }>(
    '/edit-requests/admin/reasons', { method: 'POST', body: JSON.stringify(body) });

export const updateEditReason = (code: string, body: Omit<EditReasonInput, 'reasonCode'>) =>
  req<{ reasonCode: string; message: string }>(
    `/edit-requests/admin/reasons/${encodeURIComponent(code)}`, { method: 'PUT', body: JSON.stringify(body) });

// Master Data — รายชื่อผู้อนุมัติเอกสาร WinSpeed (wf.NativeApproverEmployee, migration 160)
export type NativeApprover = {
  empId: number;
  empCode: string;
  empName: string;
  empType: string;
  empStatus: string;
  listed: boolean;
  enabled: boolean;
  note: string | null;
  updatedAt: string | null;
  approvalCount: number;
  appUserCount: number;
};

export const fetchNativeApprovers = () =>
  req<{ data: NativeApprover[] }>('/master/native-approvers');

export const updateNativeApprover = (empId: number, body: { enabled: boolean; note?: string; expectedEnabled?: boolean }) =>
  req<{ empId: number; enabled: boolean; message: string }>(
    `/master/native-approvers/${empId}`, { method: 'PUT', body: JSON.stringify(body) });

export const batchToggleNativeApprovers = (body: { empIds: number[]; enabled: boolean; note?: string }) =>
  req<{ ok: boolean; count: number; enabled: boolean; message: string }>(
    '/master/native-approvers/batch-toggle', { method: 'POST', body: JSON.stringify(body) });

export const fetchNativeApproverHistory = () =>
  req<{ data: {
    Id: number; EmpID: number; EmpCode: string; EmpName: string;
    IsEnabled: boolean; Note: string | null; CreatedAt: string;
    ChangedByName: string | null; ChangedByUsername: string | null;
    ChangedByActorName: string | null; ChangedByActorUsername: string | null;
  }[] }>('/master/native-approvers/history');

export const deleteEditReason = (code: string) =>
  req<{ reasonCode: string; message: string }>(
    `/edit-requests/admin/reasons/${encodeURIComponent(code)}`, { method: 'DELETE' });

// ── ตัวช่วยจับคู่ผู้ใช้ ↔ ตำแหน่ง (อ่านอย่างเดียว) ──────────────
// ⚠ เป็น "ตัวช่วยกรอง" ไม่ใช่การระบุตำแหน่ง — ระบบไม่รู้ว่าใครถือตำแหน่งไหน
export type OrgHintUser = {
  id: number;
  username: string;
  displayName: string;
  role: string;
  positionCode: string | null;
  winspeed: { dept: string | null; post: string | null; unitHint: string | null };
  candidates: {
    positionCode: string; positionName: string;
    orgUnit: string | null; tier: number; canApprove: boolean | number;
  }[];
};

export const fetchOrgHints = () =>
  req<{
    data: OrgHintUser[];
    summary: {
      activeUsers: number; assigned: number;
      winspeedDeptKnown: number; winspeedPostKnown: number; note: string;
    };
  }>('/auth/org-hints');

// ── สถานะกลไก Hold รถ ─────────────────────────────────────────
// หน้าจอต้องใช้ค่านี้พูด ไม่ใช่สมมติเองว่า "Hold" แปลว่ารถหยุดแล้ว
// 🔴 winspeedFieldIsRead เป็น false เสมอ — ทีม TruckScale ยืนยัน 5 ก.ย. 2569
//    ว่าไม่ได้อ่าน dbo.SOHD.OnHold ซึ่งเป็นคันโยกเดียวที่เรามี
//    verifiedOnRealTruck จึงเลิกใช้แล้ว เก็บไว้เพื่อความเข้ากันได้ของ payload เท่านั้น
export type HoldCapability = {
  writesToWinspeed: boolean;
  verifiedOnRealTruck: boolean;
  winspeedFieldIsRead: boolean;
  label: string;
};

export const fetchHoldCapability = () => req<HoldCapability>('/edit-requests/hold-capability');

/**
 * ใบชั่งของใบสั่งขายใบเดียว — ใช้ตอนคลังกดชั่งออกเพื่อดึงน้ำหนักมาเติม
 * แทน fetchTruckScaleForSO เดิมที่อ่าน MySQL (ลบออกถาวร 04/09/2569)
 */
export type WeighCandidate = {
  Id: number; MoveBill: string | null; Plate: string | null;
  WGType: string | null; Status: number | string; StatusText: string;
  WeightIn: number | null; WeightOut: number | null; WeightNet: number | null;
  TotalTon: number | null; TotalKasob: number | null;
  DateIn: string | null; DateOut: string | null; ScaleNo: string | null;
};

export const fetchWeighCandidatesForSO = (soid: number | string) =>
  req<{ soid: number; candidates: WeighCandidate[]; count: number }>(`/weighing/for-so/${soid}`);

// ── SO-08 Coupon Engine ───────────────────────────────────────
export interface CouponActiveReservationSummary {
  id: number;
  carrierSoId: string | number | null;
  carrierDocuNo: string | null;
  tripId: number | null;
  tripNo?: string | null;
  tripPlate: string | null;
  reservedQty: number;
  consumedQty: number;
  remainingReservedQty: number;
  createdAt: string | null;
  soStatus?: string | null;
  isOrphanDraft?: boolean;
}

export type AvailableCoupon = {
  couponId: number;
  couponNo: string;
  sourceDocuNo: string;
  docuDate: string;
  goodId: number;
  goodCode: string;
  goodName: string;
  nativeRemainingQty: number;
  activeReservedQty: number;
  availableQty: number;
  redeemedQty?: number;
  consumedQty?: number;
  activeReservations?: CouponActiveReservationSummary[];
  ownerCustId: string;
  ownerCustName: string;
  isOwner: boolean;
  isBeneficiary: boolean;
};

export type CouponReservationResult = {
  id: number;
  couponId: number;
  carrierSoId: string;
  beneficiaryCustId: string;
  reservedQty: number;
  status: string;
  idempotent?: boolean;
};

export type CouponReconcileReservation = {
  id: number;
  couponId: number;
  carrierSoId: string | number | null;
  carrierDocuNo: string | null;
  tripId: number | null;
  tripNo?: string | null;
  reservedQty: number;
  consumedQty: number;
  remainingReservedQty: number;
  tripPlate: string | null;
  beneficiaryCustId: string | null;
  beneficiaryName: string | null;
  beneficiaryCode: string | null;
  createdAt: string | null;
  soStatus?: string | null;
  isOrphanDraft?: boolean;
  carrierDocumentHidden?: boolean;
};

export type CouponNativeMovement = {
  type: 'CREDIT_NOTE_RETURN' | 'COUPON_CLEAR' | 'REDEMPTION_116' | string;
  label: string;
  docuId: number | null;
  docuNo: string | null;
  docuDate: string | null;
  qty: number;
  documentHidden?: boolean;
};

export type CouponReconcileResult = {
  couponId: number;
  couponNo?: string;
  sourceDocuNo?: string;
  nativeRemaQty?: number;
  nativeRemainingQty?: number;
  activeReservedQty: number;
  nativeRedeemedQty?: number;
  availableQty: number;
  adjustedAvailableQty?: number;
  sourceConflict?: boolean;
  hasConflict: boolean;
  hasShortfall?: boolean;
  shortfallQty?: number;
  hasDoubleCount?: boolean;
  doubleCountedQty?: number;
  overcutNotice?: string | null;
  conflictDetails?: string | null;
  reservations?: any[];
  activeReservations?: CouponReconcileReservation[];
  nativeMovements?: CouponNativeMovement[];
};

export const fetchAvailableCoupons = (custId: string, goodId?: number) => {
  const qs = new URLSearchParams({ customerId: custId });
  if (goodId) qs.set('goodId', String(goodId));
  return req<{ data: AvailableCoupon[]; count: number }>(`/coupons?${qs.toString()}`).then(r => r.data || []);
};

export const reserveCoupon = (payload: {
  couponId: number;
  carrierSoId: string;
  beneficiaryCustId: string;
  reservedQty: number;
  idempotencyKey?: string;
}) => req<CouponReservationResult>('/coupons/reserve', { method: 'POST', body: JSON.stringify(payload) });

export const cancelCouponReservation = (reservationId: number, reason?: string) =>
  req<{ ok: boolean; status: string; idempotent: boolean }>('/coupons/cancel', {
    method: 'POST',
    body: JSON.stringify({ reservationId, reason }),
  });

export const reconcileCoupon = (couponId: number) =>
  req<CouponReconcileResult>(`/coupons/reconcile/${couponId}`);

export const fetchCouponBeneficiaries = (ownerCustId?: string) => {
  const qs = ownerCustId ? `?ownerCustId=${encodeURIComponent(ownerCustId)}` : '';
  return req<any[]>(`/coupons/beneficiaries${qs}`);
};

export const grantCouponBeneficiary = (payload: {
  ownerCustId: string;
  beneficiaryCustId: string;
  reason?: string;
  effectiveFrom?: string;
  effectiveTo?: string;
}) => req<any>('/coupons/beneficiaries', { method: 'POST', body: JSON.stringify(payload) });

export const revokeCouponBeneficiary = (id: number, reason?: string) =>
  req<any>(`/coupons/beneficiaries/${id}`, { method: 'DELETE', body: JSON.stringify({ reason }) });

export const postNativeCoupon = (payload: {
  reservationId: number;
  deliveryDocuNo?: string;
  docuNo?: string;
  carLicense?: string;
  expectedRevision?: number;
}) => req<{ id: number; status: string; nativeDocuNo: string; nativeRedemptionId: number; idempotent: boolean }>('/coupons/post-native', {
  method: 'POST',
  body: JSON.stringify(payload),
});

export const postNativeDelivery = (payload: {
  deliveryDocuNo: string;
  reservationIds: number[];
  carLicense?: string;
}) => req<{ success: boolean; deliveryDocuNo: string; redemptionId: number; postedReservations: number[]; idempotent: boolean }>('/coupons/post-native-delivery', {
  method: 'POST',
  body: JSON.stringify(payload),
});


export const updateTrip = (tripId: number, data: {
  transRegistration: string | null; deliveryDate?: string; pickupDueDate?: string | null; truckTypeId?: string | null; pSling: boolean;
  loadInOrder: boolean; remark: string; expectedRevision: number;
}) => req<{ tripId: number; tripCode: string; documentRevision: number; pickupDueDate?: string | null; warning?: string | null }>(
  `/trips/${tripId}`, { method: 'PUT', body: JSON.stringify(data) });

// Budget downloads keep authentication and the selected database, like report exports.
export async function exportBudget(path:string,filename:string){
 const res=await fetch(`${API_BASE}/budget/${path}`,{credentials:'include',headers:{...authHeaders(),...dbTargetHeader(),...deviceHeaders()}});
 if(!res.ok){const e=await res.json().catch(()=>null);throw Error(e?.message||'ดาวน์โหลดงบประมาณไม่สำเร็จ');}
 const url=URL.createObjectURL(await res.blob()),a=document.createElement('a');a.href=url;a.download=filename;
 document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);
}

// ── External API Keys Management (Admin + EXTERNAL_API_ENABLED) ──
export interface ExternalEndpointDef {
  code: string;
  method: string;
  path: string;
  label: string;
  requiredScopes: string[];
  defaultEnabled: boolean;
}

export interface ExternalScopeDef {
  code: string;
  label: string;
  description: string;
  defaultEnabled: boolean;
}

export interface ExternalPresetDef {
  code: string;
  label: string;
  endpoints: string[];
  scopes: string[];
}

export interface ExternalApiKeyMeta {
  environment: 'uat' | 'live';
  endpoints: ExternalEndpointDef[];
  scopes: ExternalScopeDef[];
  presets: ExternalPresetDef[];
  boundDatabases: string[];
}

export interface ApiClientKeyRecord {
  id: number;
  keyPrefix: string;
  clientName: string;
  description: string | null;
  allowedEndpoints: string[];
  scopes: string[];
  boundDatabase: string;
  allowedIps: string | null;
  rateLimitPerMin: number;
  dailyQuota: number;
  maxConcurrency: number;
  maxPageSize: number;
  maxDateRangeDays: number;
  minDocuDate: string | null;
  isActive: boolean;
  status: 'ACTIVE' | 'DISABLED' | 'EXPIRED' | 'REVOKED';
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
  rotatedFromId: number | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface ApiClientKeyPayload {
  clientName: string;
  description?: string | null;
  allowedEndpoints: string[];
  scopes: string[];
  boundDatabase?: string;
  allowedIps?: string | null;
  rateLimitPerMin?: number;
  dailyQuota?: number;
  maxConcurrency?: number;
  maxPageSize?: number;
  maxDateRangeDays?: number;
  minDocuDate?: string | null;
  expiresAt?: string | null;
}

export interface ApiClientAuditLogRow {
  id: number;
  keyId: number | null;
  keyPrefix: string | null;
  clientName: string | null;
  endpointCode: string | null;
  method: string;
  path: string;
  boundDatabase: string | null;
  statusCode: number;
  rowCount: number | null;
  durationMs: number;
  ipAddress: string | null;
  userAgent: string | null;
  deniedReason: string | null;
  createdAt: string | null;
}

export const getApiKeyMeta = () => req<ExternalApiKeyMeta>('/admin/api-keys/meta');
export const listApiKeys = () => req<{ items: ApiClientKeyRecord[] }>('/admin/api-keys');
export const createApiKey = (payload: ApiClientKeyPayload) =>
  req<{ item: ApiClientKeyRecord; plainTextKey: string }>('/admin/api-keys', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
export const updateApiKey = (id: number, payload: Partial<ApiClientKeyPayload>) =>
  req<{ item: ApiClientKeyRecord }>(`/admin/api-keys/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
export const toggleApiKeyStatus = (id: number, isActive: boolean) =>
  req<{ item: ApiClientKeyRecord }>(`/admin/api-keys/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ isActive }),
  });
export const rotateApiKey = (id: number, graceHours = 24) =>
  req<{ item: ApiClientKeyRecord; plainTextKey: string; previousKeyExpiresAt: string | null }>(
    `/admin/api-keys/${id}/rotate`,
    { method: 'POST', body: JSON.stringify({ graceHours }) }
  );
export const revokeApiKey = (id: number, reason?: string) =>
  req<{ item: ApiClientKeyRecord }>(`/admin/api-keys/${id}/revoke`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
export const listApiKeyAuditLogs = (params?: { keyId?: number; deniedOnly?: boolean; limit?: number }) => {
  const qs = new URLSearchParams();
  if (params?.keyId) qs.set('keyId', String(params.keyId));
  if (params?.deniedOnly) qs.set('deniedOnly', 'true');
  if (params?.limit) qs.set('limit', String(params.limit));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return req<{ items: ApiClientAuditLogRow[] }>(`/admin/api-keys/audit-logs${suffix}`);
};

export async function downloadExternalOpenApiSpec(format: 'yaml' | 'json' = 'yaml') {
  const res = await fetch(`${API_BASE}/admin/api-keys/openapi?format=${format}`, {
    credentials: 'include',
    headers: { ...authHeaders(), ...dbTargetHeader(), ...deviceHeaders() },
  });
  if (!res.ok) {
    const e = await res.json().catch(() => null);
    throw Error(e?.message || 'ดาวน์โหลด OpenAPI Spec ไม่สำเร็จ');
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = format === 'json' ? 'external-orders-v1.openapi.json' : 'external-orders-v1.openapi.yaml';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
