import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  KeyRound,
  Plus,
  Download,
  RefreshCw,
  ShieldCheck,
  ShieldAlert,
  Copy,
  Check,
  RotateCw,
  Power,
  Ban,
  Edit3,
  Activity,
  X,
  AlertTriangle,
} from 'lucide-react';
import {
  getApiKeyMeta,
  listApiKeys,
  createApiKey,
  updateApiKey,
  toggleApiKeyStatus,
  rotateApiKey,
  revokeApiKey,
  listApiKeyAuditLogs,
  downloadExternalOpenApiSpec,
  type ExternalApiKeyMeta,
  type ApiClientKeyRecord,
  type ApiClientAuditLogRow,
} from '../../services/api';
import { appAlert, appConfirm, appPrompt } from '../ui/AppAlert';

interface EditorState {
  id: number | null;
  clientName: string;
  description: string;
  boundDatabase: string;
  allowedEndpoints: string[];
  scopes: string[];
  allowedIps: string;
  rateLimitPerMin: number;
  dailyQuota: number;
  maxConcurrency: number;
  maxPageSize: number;
  maxDateRangeDays: number;
  minDocuDate: string;
  expiresAt: string;
}

const STATUS_BADGE: Record<ApiClientKeyRecord['status'], string> = {
  ACTIVE: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  DISABLED: 'bg-slate-100 text-slate-600 border-slate-300',
  EXPIRED: 'bg-amber-50 text-amber-700 border-amber-200',
  REVOKED: 'bg-rose-50 text-rose-700 border-rose-200',
};

function formatShortDt(iso: string | null) {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('th-TH', { dateStyle: 'short', timeStyle: 'short' });
}

export function ApiKeysManager() {
  const [meta, setMeta] = useState<ExternalApiKeyMeta | null>(null);
  const [keys, setKeys] = useState<ApiClientKeyRecord[]>([]);
  const [logs, setLogs] = useState<ApiClientAuditLogRow[]>([]);
  const [subView, setSubView] = useState<'keys' | 'logs'>('keys');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [logKeyFilter, setLogKeyFilter] = useState<string>('');
  const [logDeniedOnly, setLogDeniedOnly] = useState(false);

  const [editor, setEditor] = useState<EditorState | null>(null);
  const [revealed, setRevealed] = useState<{
    clientName: string;
    plainTextKey: string;
    note?: string;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [m, k] = await Promise.all([getApiKeyMeta(), listApiKeys()]);
      setMeta(m);
      setKeys(k.items || []);
    } catch (e: any) {
      await appAlert(e?.message || 'โหลดข้อมูล API Keys ไม่สำเร็จ', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadLogs = useCallback(async () => {
    try {
      const res = await listApiKeyAuditLogs({
        keyId: logKeyFilter ? Number(logKeyFilter) : undefined,
        deniedOnly: logDeniedOnly,
        limit: 150,
      });
      setLogs(res.items || []);
    } catch (e: any) {
      await appAlert(e?.message || 'โหลด Audit Log ไม่สำเร็จ', 'error');
    }
  }, [logKeyFilter, logDeniedOnly]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    if (subView === 'logs') void loadLogs();
  }, [subView, loadLogs]);

  const openCreateModal = () => {
    if (!meta) return;
    const defaultEndpoints = meta.endpoints.filter(e => e.defaultEnabled).map(e => e.code);
    const defaultScopes = meta.scopes.filter(s => s.defaultEnabled).map(s => s.code);
    setEditor({
      id: null,
      clientName: '',
      description: '',
      boundDatabase: meta.boundDatabases[0] || '',
      allowedEndpoints: defaultEndpoints,
      scopes: defaultScopes,
      allowedIps: '',
      rateLimitPerMin: 60,
      dailyQuota: 5000,
      maxConcurrency: 3,
      maxPageSize: 100,
      maxDateRangeDays: 90,
      minDocuDate: '',
      expiresAt: '',
    });
  };

  const openEditModal = (item: ApiClientKeyRecord) => {
    setEditor({
      id: item.id,
      clientName: item.clientName,
      description: item.description || '',
      boundDatabase: item.boundDatabase,
      allowedEndpoints: [...item.allowedEndpoints],
      scopes: [...item.scopes],
      allowedIps: item.allowedIps || '',
      rateLimitPerMin: item.rateLimitPerMin,
      dailyQuota: item.dailyQuota,
      maxConcurrency: item.maxConcurrency,
      maxPageSize: item.maxPageSize,
      maxDateRangeDays: item.maxDateRangeDays,
      minDocuDate: item.minDocuDate || '',
      expiresAt: item.expiresAt ? item.expiresAt.slice(0, 10) : '',
    });
  };

  const scopeWarnings = useMemo(() => {
    if (!editor || !meta) return [];
    const warnings: string[] = [];
    for (const epCode of editor.allowedEndpoints) {
      const def = meta.endpoints.find(e => e.code === epCode);
      if (!def || def.requiredScopes.length === 0) continue;
      const hasAny = def.requiredScopes.some(s => editor.scopes.includes(s));
      if (!hasAny) {
        warnings.push(`Endpoint "${def.path}" ต้องมีอย่างน้อย 1 Scope: ${def.requiredScopes.join(' หรือ ')}`);
      }
    }
    return warnings;
  }, [editor, meta]);

  const toggleInList = (list: string[], code: string) =>
    list.includes(code) ? list.filter(x => x !== code) : [...list, code];

  const handleSave = async () => {
    if (!editor) return;
    if (!editor.clientName.trim()) {
      await appAlert('กรุณาระบุชื่อทีมหรือระบบผู้เชื่อมต่อ', 'warning');
      return;
    }
    if (!editor.scopes.includes('orders:103:read') && !editor.scopes.includes('orders:104:read')) {
      await appAlert('กรุณาเลือก Scope เอกสารอย่างน้อย 1 ประเภท (103 หรือ 104)', 'warning');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        clientName: editor.clientName.trim(),
        description: editor.description.trim() || null,
        boundDatabase: editor.boundDatabase,
        allowedEndpoints: editor.allowedEndpoints,
        scopes: editor.scopes,
        allowedIps: editor.allowedIps.trim() || null,
        rateLimitPerMin: Number(editor.rateLimitPerMin),
        dailyQuota: Number(editor.dailyQuota),
        maxConcurrency: Number(editor.maxConcurrency),
        maxPageSize: Number(editor.maxPageSize),
        maxDateRangeDays: Number(editor.maxDateRangeDays),
        minDocuDate: editor.minDocuDate || null,
        expiresAt: editor.expiresAt ? `${editor.expiresAt}T23:59:59Z` : null,
      };
      if (editor.id === null) {
        const res = await createApiKey(payload);
        setEditor(null);
        setRevealed({
          clientName: res.item.clientName,
          plainTextKey: res.plainTextKey,
          note: 'กรุณาคัดลอกและเก็บรักษา Key นี้ไว้ทันที ระบบจะไม่แสดง Key เต็มอีกหลังจากปิดหน้าต่างนี้',
        });
      } else {
        await updateApiKey(editor.id, payload);
        setEditor(null);
        await appAlert('อัปเดตสิทธิ์และนโยบาย API Key สำเร็จ', 'success');
      }
      await loadAll();
    } catch (e: any) {
      await appAlert(e?.message || 'บันทึก API Key ไม่สำเร็จ', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (item: ApiClientKeyRecord) => {
    const nextActive = !item.isActive;
    const ok = await appConfirm(
      nextActive
        ? `ต้องการเปิดใช้งาน API Key "${item.clientName}" (${item.keyPrefix}) อีกครั้งหรือไม่?`
        : `ต้องการปิดใช้งานชั่วคราว API Key "${item.clientName}" (${item.keyPrefix}) หรือไม่?`
    );
    if (!ok) return;
    try {
      await toggleApiKeyStatus(item.id, nextActive);
      await loadAll();
    } catch (e: any) {
      await appAlert(e?.message || 'เปลี่ยนสถานะไม่สำเร็จ', 'error');
    }
  };

  const handleRotate = async (item: ApiClientKeyRecord) => {
    const ok = await appConfirm(
      `ต้องการ Rotate สร้าง API Key ใหม่แทน "${item.clientName}" (${item.keyPrefix}) หรือไม่?\nคีย์เดิมจะยังมีเวลาผ่อนผัน 24 ชั่วโมงก่อนหมดอายุอัตโนมัติ`
    );
    if (!ok) return;
    try {
      const res = await rotateApiKey(item.id, 24);
      setRevealed({
        clientName: res.item.clientName,
        plainTextKey: res.plainTextKey,
        note: res.previousKeyExpiresAt
          ? `คีย์เดิมจะหมดอายุอัตโนมัติใน ${formatShortDt(res.previousKeyExpiresAt)}`
          : 'คีย์เดิมถูกเพิกถอนแล้ว',
      });
      await loadAll();
    } catch (e: any) {
      await appAlert(e?.message || 'Rotate API Key ไม่สำเร็จ', 'error');
    }
  };

  const handleRevoke = async (item: ApiClientKeyRecord) => {
    const ok = await appConfirm(
      `⚠️ ยืนยันเพิกถอนถาวร API Key "${item.clientName}" (${item.keyPrefix})?\nเมื่อเพิกถอนแล้วจะไม่สามารถเปิดใช้งานกลับมาได้อีก`
    );
    if (!ok) return;
    const reason = await appPrompt('ระบุเหตุผลการเพิกถอน (ถ้ามี):', '');
    if (reason === null) return;
    try {
      await revokeApiKey(item.id, reason);
      await loadAll();
    } catch (e: any) {
      await appAlert(e?.message || 'เพิกถอน API Key ไม่สำเร็จ', 'error');
    }
  };

  const curlSnippet = revealed
    ? `curl -sS "${window.location.origin}/api/v1/external/me" \\\n  -H "X-API-Key: ${revealed.plainTextKey}"`
    : '';

  return (
    <div className="space-y-4">
      {/* Header Card */}
      <div className="bg-white border border-gray-200 rounded-2xl p-4 sm:p-5 shadow-2xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base sm:text-lg font-extrabold text-[#0C447C] flex items-center gap-2">
              <KeyRound size={20} />
              จัดการ API Keys ภายนอก (Read-Only Orders API v1)
            </h2>
            {meta && (
              <span
                className={`text-xs font-bold px-2.5 py-0.5 rounded-full border ${
                  meta.environment === 'live'
                    ? 'bg-rose-50 text-rose-700 border-rose-200'
                    : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                }`}
              >
                ENV: {meta.environment.toUpperCase()}
              </span>
            )}
          </div>
          <p className="text-xs sm:text-sm text-gray-500">
            ควบคุมสิทธิ์ระดับ Endpoint, Scope ข้อมูลใบสั่งจอง (103) / ใบสั่งขาย (104), Rate Limit รายคีย์ และดาวน์โหลด OpenAPI 3.0.3 Spec
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void downloadExternalOpenApiSpec('yaml').catch(e => appAlert(e.message, 'error'))}
            className="px-3 py-2 rounded-xl text-xs font-bold border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 flex items-center gap-1.5"
          >
            <Download size={14} /> OpenAPI (.yaml)
          </button>
          <button
            type="button"
            onClick={() => void downloadExternalOpenApiSpec('json').catch(e => appAlert(e.message, 'error'))}
            className="px-3 py-2 rounded-xl text-xs font-bold border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 flex items-center gap-1.5"
          >
            <Download size={14} /> OpenAPI (.json)
          </button>
          <button
            type="button"
            onClick={openCreateModal}
            disabled={!meta}
            className="px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-[#0C447C] text-white hover:bg-[#093562] flex items-center gap-1.5 shadow-xs disabled:opacity-50"
          >
            <Plus size={16} /> สร้าง API Key ใหม่
          </button>
        </div>
      </div>

      {/* Sub-view switcher */}
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex bg-white border border-gray-200 rounded-xl p-1 gap-1">
          <button
            type="button"
            onClick={() => setSubView('keys')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${
              subView === 'keys' ? 'bg-[#0C447C] text-white' : 'text-gray-600 hover:bg-slate-100'
            }`}
          >
            <ShieldCheck size={14} /> รายการ API Keys ({keys.length})
          </button>
          <button
            type="button"
            onClick={() => setSubView('logs')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 ${
              subView === 'logs' ? 'bg-[#0C447C] text-white' : 'text-gray-600 hover:bg-slate-100'
            }`}
          >
            <Activity size={14} /> ประวัติการเรียกใช้งาน (Audit Logs)
          </button>
        </div>

        <button
          type="button"
          onClick={() => (subView === 'keys' ? void loadAll() : void loadLogs())}
          className="px-3 py-1.5 rounded-xl text-xs font-semibold bg-white border border-gray-200 text-gray-600 hover:bg-gray-50 flex items-center gap-1.5"
        >
          <RefreshCw size={13} /> รีเฟรช
        </button>
      </div>

      {/* Keys Table */}
      {subView === 'keys' && (
        <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden shadow-2xs">
          {loading ? (
            <div className="p-8 text-center text-sm text-gray-500">กำลังโหลดข้อมูล API Keys...</div>
          ) : keys.length === 0 ? (
            <div className="p-10 text-center space-y-2">
              <KeyRound className="w-8 h-8 text-gray-300 mx-auto" />
              <div className="text-sm font-bold text-gray-700">ยังไม่มี API Key ภายนอกในระบบ</div>
              <p className="text-xs text-gray-500">กด "สร้าง API Key ใหม่" เพื่อออกคีย์พร้อมกำหนด Endpoint และ Scope สำหรับทีมเชื่อมต่อ</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs sm:text-sm">
                <thead>
                  <tr className="bg-slate-50 border-b border-gray-200 text-[11px] uppercase tracking-wide text-gray-500">
                    <th className="py-3 px-4 font-bold">ผู้เชื่อมต่อ / Prefix</th>
                    <th className="py-3 px-3 font-bold">สถานะ</th>
                    <th className="py-3 px-3 font-bold">ฐานข้อมูล</th>
                    <th className="py-3 px-3 font-bold">Endpoints & Scopes</th>
                    <th className="py-3 px-3 font-bold">Rate Limit / Quota</th>
                    <th className="py-3 px-3 font-bold">ใช้งานล่าสุด</th>
                    <th className="py-3 px-4 font-bold text-right">จัดการ</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100">
                  {keys.map(k => (
                    <tr key={k.id} className="hover:bg-slate-50/70 align-top">
                      <td className="py-3 px-4">
                        <div className="font-bold text-gray-900">{k.clientName}</div>
                        <div className="font-mono text-xs text-[#0C447C] mt-0.5">{k.keyPrefix}••••••••</div>
                        {k.description && <div className="text-[11px] text-gray-500 mt-1 max-w-xs">{k.description}</div>}
                        {k.allowedIps && (
                          <div className="text-[11px] text-gray-500 mt-0.5 font-mono">IP: {k.allowedIps}</div>
                        )}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold border ${STATUS_BADGE[k.status]}`}>
                          {k.status}
                        </span>
                        {k.expiresAt && (
                          <div className="text-[11px] text-gray-500 mt-1">หมดอายุ: {formatShortDt(k.expiresAt)}</div>
                        )}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span className="font-mono text-xs bg-slate-100 px-2 py-0.5 rounded-md text-slate-700">
                          {k.boundDatabase}
                        </span>
                      </td>
                      <td className="py-3 px-3 max-w-xs">
                        <div className="text-[11px] font-semibold text-gray-700">
                          Endpoints ({k.allowedEndpoints.length}):{' '}
                          <span className="font-mono font-normal text-gray-600">{k.allowedEndpoints.join(', ')}</span>
                        </div>
                        <div className="flex flex-wrap gap-1 mt-1.5">
                          {k.scopes.map(s => (
                            <span
                              key={s}
                              className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-blue-50 text-[#0C447C] border border-blue-200"
                            >
                              {s}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs text-gray-700">
                        <div>{k.rateLimitPerMin} req/นาที</div>
                        <div className="text-[11px] text-gray-500">
                          {k.dailyQuota.toLocaleString()} / วัน · Conc {k.maxConcurrency}
                        </div>
                        <div className="text-[11px] text-gray-500">
                          Page ≤ {k.maxPageSize} · ≤ {k.maxDateRangeDays} วัน
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap text-xs text-gray-600">
                        <div>{formatShortDt(k.lastUsedAt)}</div>
                        {k.lastUsedIp && <div className="text-[11px] font-mono text-gray-400">{k.lastUsedIp}</div>}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap text-right">
                        {k.status !== 'REVOKED' ? (
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditModal(k)}
                              title="แก้ไขสิทธิ์และนโยบาย"
                              className="p-1.5 rounded-lg border border-gray-200 hover:bg-blue-50 text-gray-600 hover:text-[#0C447C]"
                            >
                              <Edit3 size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleToggleActive(k)}
                              title={k.isActive ? 'ปิดชั่วคราว' : 'เปิดใช้งาน'}
                              className="p-1.5 rounded-lg border border-gray-200 hover:bg-amber-50 text-gray-600 hover:text-amber-700"
                            >
                              <Power size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRotate(k)}
                              title="Rotate Key (สร้างคีย์ใหม่แทน)"
                              className="p-1.5 rounded-lg border border-gray-200 hover:bg-emerald-50 text-gray-600 hover:text-emerald-700"
                            >
                              <RotateCw size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleRevoke(k)}
                              title="เพิกถอนถาวร (Revoke)"
                              className="p-1.5 rounded-lg border border-gray-200 hover:bg-rose-50 text-gray-600 hover:text-rose-700"
                            >
                              <Ban size={14} />
                            </button>
                          </div>
                        ) : (
                          <span className="text-[11px] text-rose-600 font-semibold">
                            เพิกถอนแล้ว {k.revokedReason ? `(${k.revokedReason})` : ''}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Audit Logs View */}
      {subView === 'logs' && (
        <div className="bg-white border border-gray-200 rounded-2xl p-4 space-y-3 shadow-2xs">
          <div className="flex flex-wrap items-center gap-3">
            <select
              value={logKeyFilter}
              onChange={e => setLogKeyFilter(e.target.value)}
              className="border border-gray-300 rounded-xl px-3 py-1.5 text-xs bg-white"
            >
              <option value="">ทุก API Key</option>
              {keys.map(k => (
                <option key={k.id} value={String(k.id)}>
                  {k.clientName} ({k.keyPrefix})
                </option>
              ))}
            </select>
            <label className="inline-flex items-center gap-2 text-xs font-semibold text-gray-700 cursor-pointer">
              <input
                type="checkbox"
                checked={logDeniedOnly}
                onChange={e => setLogDeniedOnly(e.target.checked)}
                className="rounded border-gray-300"
              />
              แสดงเฉพาะคำขอที่ถูกปฏิเสธ (HTTP ≥ 400)
            </label>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50 border-b border-gray-200 text-[11px] text-gray-500">
                  <th className="py-2.5 px-3 font-bold">เวลา</th>
                  <th className="py-2.5 px-3 font-bold">Client / Prefix</th>
                  <th className="py-2.5 px-3 font-bold">Endpoint / Path</th>
                  <th className="py-2.5 px-3 font-bold">Status</th>
                  <th className="py-2.5 px-3 font-bold">Rows</th>
                  <th className="py-2.5 px-3 font-bold">Duration</th>
                  <th className="py-2.5 px-3 font-bold">IP / เหตุผล</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {logs.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-gray-500">
                      ยังไม่มีประวัติการเรียกใช้งาน
                    </td>
                  </tr>
                ) : (
                  logs.map(log => (
                    <tr key={log.id} className="hover:bg-slate-50/70">
                      <td className="py-2 px-3 whitespace-nowrap text-gray-600">{formatShortDt(log.createdAt)}</td>
                      <td className="py-2 px-3">
                        <div className="font-semibold text-gray-800">{log.clientName || '-'}</div>
                        <div className="font-mono text-[11px] text-gray-500">{log.keyPrefix || '-'}</div>
                      </td>
                      <td className="py-2 px-3 font-mono text-[11px] text-gray-700">
                        <span className="font-bold">{log.method}</span> {log.path}
                        {log.endpointCode && <span className="ml-1.5 text-[#0C447C]">({log.endpointCode})</span>}
                      </td>
                      <td className="py-2 px-3 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                            log.statusCode >= 400
                              ? 'bg-rose-50 text-rose-700 border border-rose-200'
                              : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                          }`}
                        >
                          {log.statusCode}
                        </span>
                      </td>
                      <td className="py-2 px-3 text-gray-700">{log.rowCount ?? '-'}</td>
                      <td className="py-2 px-3 text-gray-600">{log.durationMs} ms</td>
                      <td className="py-2 px-3">
                        <div className="font-mono text-[11px] text-gray-500">{log.ipAddress || '-'}</div>
                        {log.deniedReason && (
                          <div className="text-[11px] font-bold text-rose-600">{log.deniedReason}</div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Create / Edit Modal */}
      {editor && meta && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between bg-slate-50">
              <h3 className="text-base sm:text-lg font-extrabold text-[#0C447C] flex items-center gap-2">
                <KeyRound size={18} />
                {editor.id === null ? 'สร้าง API Key ใหม่และกำหนดสิทธิ์' : 'แก้ไขสิทธิ์และนโยบาย API Key'}
              </h3>
              <button type="button" onClick={() => setEditor(null)} className="p-1 rounded-lg hover:bg-gray-200 text-gray-500">
                <X size={18} />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-5 text-sm">
              {/* Basic */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">ชื่อทีม / ระบบผู้เชื่อมต่อ *</label>
                  <input
                    type="text"
                    value={editor.clientName}
                    onChange={e => setEditor({ ...editor, clientName: e.target.value })}
                    placeholder="เช่น Logistics Portal / BI Sync"
                    className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">ฐานข้อมูลที่ผูกตายตัว (Bound Database)</label>
                  <select
                    value={editor.boundDatabase}
                    onChange={e => setEditor({ ...editor, boundDatabase: e.target.value })}
                    className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm bg-white font-mono"
                  >
                    {meta.boundDatabases.map(dbName => (
                      <option key={dbName} value={dbName}>
                        {dbName}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-gray-700 mb-1">คำอธิบาย / วัตถุประสงค์การใช้งาน</label>
                  <input
                    type="text"
                    value={editor.description}
                    onChange={e => setEditor({ ...editor, description: e.target.value })}
                    placeholder="เช่น ใช้ดึงสถานะใบสั่งจอง 103 และใบสั่งขาย 104 ทุก 15 นาที"
                    className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">IP / CIDR Allowlist (เว้นว่าง = ทุก IP)</label>
                  <input
                    type="text"
                    value={editor.allowedIps}
                    onChange={e => setEditor({ ...editor, allowedIps: e.target.value })}
                    placeholder="เช่น 203.0.113.10, 172.16.0.0/16"
                    className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-gray-700 mb-1">วันหมดอายุของคีย์ (ไม่ระบุ = ไม่มีวันหมดอายุ)</label>
                  <input
                    type="date"
                    value={editor.expiresAt}
                    onChange={e => setEditor({ ...editor, expiresAt: e.target.value })}
                    className="w-full border border-gray-300 rounded-xl px-3 py-2 text-sm"
                  />
                </div>
              </div>

              {/* Presets */}
              <div className="bg-slate-50 border border-gray-200 rounded-xl p-3 flex flex-wrap items-center gap-2">
                <span className="text-xs font-bold text-gray-600 mr-1">ชุดสิทธิ์สำเร็จรูป:</span>
                {meta.presets.map(p => (
                  <button
                    key={p.code}
                    type="button"
                    onClick={() => setEditor({ ...editor, allowedEndpoints: [...p.endpoints], scopes: [...p.scopes] })}
                    className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-white border border-gray-300 hover:border-[#0C447C] hover:text-[#0C447C]"
                  >
                    {p.label}
                  </button>
                ))}
              </div>

              {/* Endpoint & Scope Matrix */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="border border-gray-200 rounded-xl p-3.5 space-y-2.5">
                  <div className="text-xs font-extrabold text-[#0C447C] uppercase">1. Endpoints ที่อนุญาตให้เรียก (GET Only)</div>
                  <div className="space-y-2">
                    {meta.endpoints.map(ep => {
                      const checked = editor.allowedEndpoints.includes(ep.code);
                      const locked = ep.code === 'me.read';
                      return (
                        <label
                          key={ep.code}
                          className={`flex items-start gap-2.5 p-2 rounded-lg border cursor-pointer ${
                            checked ? 'bg-blue-50/50 border-blue-200' : 'bg-white border-gray-200'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={locked}
                            onChange={() =>
                              setEditor({
                                ...editor,
                                allowedEndpoints: toggleInList(editor.allowedEndpoints, ep.code),
                              })
                            }
                            className="mt-0.5 rounded border-gray-300"
                          />
                          <div className="min-w-0">
                            <div className="font-mono text-xs font-bold text-gray-800">{ep.path}</div>
                            <div className="text-[11px] text-gray-500">{ep.label}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>

                <div className="border border-gray-200 rounded-xl p-3.5 space-y-2.5">
                  <div className="text-xs font-extrabold text-[#0C447C] uppercase">2. Scopes (สิทธิ์ระดับเอกสารและฟิลด์ข้อมูล)</div>
                  <div className="space-y-2">
                    {meta.scopes.map(sc => {
                      const checked = editor.scopes.includes(sc.code);
                      return (
                        <label
                          key={sc.code}
                          className={`flex items-start gap-2.5 p-2 rounded-lg border cursor-pointer ${
                            checked ? 'bg-emerald-50/50 border-emerald-200' : 'bg-white border-gray-200'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setEditor({
                                ...editor,
                                scopes: toggleInList(editor.scopes, sc.code),
                              })
                            }
                            className="mt-0.5 rounded border-gray-300"
                          />
                          <div className="min-w-0">
                            <div className="font-mono text-xs font-bold text-gray-800">{sc.code}</div>
                            <div className="text-xs font-semibold text-gray-700">{sc.label}</div>
                            <div className="text-[11px] text-gray-500">{sc.description}</div>
                          </div>
                        </label>
                      );
                    })}
                  </div>
                </div>
              </div>

              {scopeWarnings.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800 space-y-1">
                  <div className="font-bold flex items-center gap-1.5">
                    <AlertTriangle size={14} /> คำเตือนความสอดคล้องของสิทธิ์:
                  </div>
                  {scopeWarnings.map((w, idx) => (
                    <div key={idx}>• {w}</div>
                  ))}
                </div>
              )}

              {/* Rate Limit & Guardrails */}
              <div className="border border-gray-200 rounded-xl p-3.5 space-y-3">
                <div className="text-xs font-extrabold text-[#0C447C] uppercase">3. Rate Limit & SQL Guardrails</div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Rate Limit (req/นาที)</label>
                    <input
                      type="number"
                      min={1}
                      max={600}
                      value={editor.rateLimitPerMin}
                      onChange={e => setEditor({ ...editor, rateLimitPerMin: Number(e.target.value) })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">โควตาต่อวัน (req/วัน)</label>
                    <input
                      type="number"
                      min={1}
                      max={1000000}
                      value={editor.dailyQuota}
                      onChange={e => setEditor({ ...editor, dailyQuota: Number(e.target.value) })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Concurrent สูงสุด</label>
                    <input
                      type="number"
                      min={1}
                      max={20}
                      value={editor.maxConcurrency}
                      onChange={e => setEditor({ ...editor, maxConcurrency: Number(e.target.value) })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">Page Size สูงสุด (≤ 100)</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      value={editor.maxPageSize}
                      onChange={e => setEditor({ ...editor, maxPageSize: Number(e.target.value) })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">ช่วงวันที่สูงสุด (วัน ≤ 366)</label>
                    <input
                      type="number"
                      min={1}
                      max={366}
                      value={editor.maxDateRangeDays}
                      onChange={e => setEditor({ ...editor, maxDateRangeDays: Number(e.target.value) })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-bold text-gray-600 mb-1">วันที่เอกสารเก่าสุด (Min DocuDate)</label>
                    <input
                      type="date"
                      value={editor.minDocuDate}
                      onChange={e => setEditor({ ...editor, minDocuDate: e.target.value })}
                      className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-sm"
                    />
                  </div>
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-gray-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditor(null)}
                className="px-4 py-2 rounded-xl text-xs sm:text-sm font-bold text-gray-600 hover:bg-gray-200"
              >
                ยกเลิก
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSave()}
                className="px-5 py-2 rounded-xl text-xs sm:text-sm font-bold bg-[#0C447C] text-white hover:bg-[#093562] disabled:opacity-50"
              >
                {saving ? 'กำลังบันทึก...' : editor.id === null ? 'สร้าง API Key' : 'บันทึกการเปลี่ยนแปลง'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* One-Time Key Reveal Modal */}
      {revealed && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-2">
              <div>
                <h3 className="text-lg font-extrabold text-emerald-700 flex items-center gap-2">
                  <ShieldAlert size={20} /> API Key สำหรับ "{revealed.clientName}"
                </h3>
                <p className="text-xs text-rose-600 font-semibold mt-1">{revealed.note}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRevealed(null);
                  setCopiedKey(false);
                  setCopiedCurl(false);
                }}
                className="p-1 rounded-lg hover:bg-gray-100 text-gray-500"
              >
                <X size={18} />
              </button>
            </div>

            <div className="bg-slate-900 text-emerald-300 rounded-xl p-3 font-mono text-xs break-all flex items-center justify-between gap-2">
              <span>{revealed.plainTextKey}</span>
              <button
                type="button"
                onClick={() => {
                  void navigator.clipboard.writeText(revealed.plainTextKey);
                  setCopiedKey(true);
                  setTimeout(() => setCopiedKey(false), 2000);
                }}
                className="shrink-0 px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-xs font-sans font-bold flex items-center gap-1"
              >
                {copiedKey ? <Check size={14} /> : <Copy size={14} />}
                {copiedKey ? 'คัดลอกแล้ว' : 'คัดลอก Key'}
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-gray-600">ตัวอย่างคำสั่งทดสอบ (curl):</span>
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard.writeText(curlSnippet);
                    setCopiedCurl(true);
                    setTimeout(() => setCopiedCurl(false), 2000);
                  }}
                  className="text-xs font-bold text-[#0C447C] hover:underline flex items-center gap-1"
                >
                  {copiedCurl ? <Check size={12} /> : <Copy size={12} />}
                  {copiedCurl ? 'คัดลอกแล้ว' : 'คัดลอก curl'}
                </button>
              </div>
              <pre className="bg-slate-100 border border-gray-200 rounded-xl p-3 text-[11px] font-mono text-slate-800 overflow-x-auto">
                {curlSnippet}
              </pre>
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => {
                  setRevealed(null);
                  setCopiedKey(false);
                  setCopiedCurl(false);
                }}
                className="px-5 py-2 rounded-xl text-sm font-bold bg-[#0C447C] text-white hover:bg-[#093562]"
              >
                ปิดหน้าต่าง (บันทึก Key เรียบร้อยแล้ว)
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
