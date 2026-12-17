import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Eye,
  Info,
  Laptop,
  Lock,
  Monitor,
  MonitorSmartphone,
  RefreshCw,
  Save,
  Search,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Tablet,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import {
  fetchDeviceAuditOverview,
  fetchDeviceForensicDetail,
  resolveDeviceAlert,
  saveDeviceAlertSettings,
  updateDeviceRegistry,
  type DeviceAuditOverviewResponse,
  type DeviceForensicDetailResponse,
  type DeviceRegistryItem,
  type DeviceSecurityAlertItem,
} from '../../services/api';
import { getDeviceTypeLabel } from '../../utils/deviceIdentity';
import { formatThaiDate } from '../../utils/date';
import { SearchableSelect } from '../ui/SearchableSelect';
import { appAlert, appConfirm } from '../ui/AppAlert';

type SubView = 'alerts' | 'users' | 'devices';

const TIME_PRESETS: Array<{ days: number; label: string }> = [
  { days: 7, label: '7 วัน' },
  { days: 30, label: '30 วัน' },
  { days: 90, label: '90 วัน' },
  { days: 0, label: 'ทั้งหมด' },
];

const ALERT_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  OPEN: { label: 'ยังไม่ปิดเคส (OPEN)', cls: 'bg-red-100 text-red-800 border-red-300' },
  ACKNOWLEDGED: { label: 'รับทราบแล้ว', cls: 'bg-amber-100 text-amber-800 border-amber-300' },
  RESOLVED: { label: 'ปิดเคสแล้ว', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  DISMISSED_KIOSK: { label: 'อนุญาตเป็น Kiosk', cls: 'bg-indigo-100 text-indigo-800 border-indigo-200' },
};

function DeviceTypeIcon({ type, size = 16 }: { type?: string | null; size?: number }) {
  switch (String(type || '').toUpperCase()) {
    case 'DESKTOP':
      return <Monitor size={size} className="text-[#0C447C] shrink-0" />;
    case 'TABLET':
      return <Tablet size={size} className="text-indigo-700 shrink-0" />;
    case 'MOBILE':
      return <Smartphone size={size} className="text-emerald-700 shrink-0" />;
    default:
      return <Laptop size={size} className="text-gray-500 shrink-0" />;
  }
}

function deviceDisplayName(d: {
  deviceLabel?: string | null;
  deviceModel?: string | null;
  osName?: string | null;
  browserName?: string | null;
  deviceId: string;
}): string {
  if (d.deviceLabel && d.deviceLabel.trim()) return d.deviceLabel.trim();
  if (d.deviceModel && d.deviceModel.trim()) {
    return d.browserName ? `${d.deviceModel} (${d.browserName})` : d.deviceModel;
  }
  const parts = [d.osName, d.browserName].filter(Boolean);
  if (parts.length > 0) return parts.join(' · ');
  return `อุปกรณ์ ${d.deviceId.slice(0, 8)}`;
}

interface Props {
  isAdmin: boolean;
  focusUserId?: number | null;
  onClearFocusUser?: () => void;
  onAlertsChanged?: () => void;
}

export function DeviceAuditTab({
  isAdmin,
  focusUserId = null,
  onClearFocusUser,
  onAlertsChanged,
}: Props) {
  const [days, setDays] = useState<number>(30);
  const [search, setSearch] = useState<string>('');
  const [onlySharedDevices, setOnlySharedDevices] = useState<boolean>(false);
  const [showClosedAlerts, setShowClosedAlerts] = useState<boolean>(false);

  const [overview, setOverview] = useState<DeviceAuditOverviewResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [subView, setSubView] = useState<SubView>(focusUserId ? 'users' : 'alerts');
  const initialViewPickedRef = useRef<boolean>(Boolean(focusUserId));

  const [linePushSaving, setLinePushSaving] = useState<boolean>(false);
  const [expandedUserIds, setExpandedUserIds] = useState<Record<number, boolean>>({});
  const userRowRefs = useRef<Record<number, HTMLTableRowElement | null>>({});

  // Alert resolution inline state
  const [resolvingAlertId, setResolvingAlertId] = useState<number | null>(null);
  const [resolutionNote, setResolutionNote] = useState<string>('');
  const [alertBusyId, setAlertBusyId] = useState<number | null>(null);

  // Forensic Drill-Down Modal state
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [forensic, setForensic] = useState<DeviceForensicDetailResponse | null>(null);
  const [forensicLoading, setForensicLoading] = useState<boolean>(false);
  const [forensicError, setForensicError] = useState<string | null>(null);
  const [forensicFilterUserId, setForensicFilterUserId] = useState<number | undefined>(undefined);

  // Admin Device Registry Form state
  const [regForm, setRegForm] = useState({
    deviceLabel: '',
    assignedOwnerUserId: '',
    assetTag: '',
    companySimPhone: '',
    isAllowedShared: false,
    sharedReason: '',
    adminNotes: '',
  });
  const [regSaving, setRegSaving] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<boolean>(false);

  const canManage = isAdmin && (overview?.canManage !== false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDeviceAuditOverview({ days });
      setOverview(res);
      if (!initialViewPickedRef.current) {
        initialViewPickedRef.current = true;
        setSubView((res.kpis?.openCriticalAlerts || 0) > 0 ? 'alerts' : 'users');
      }
    } catch (err: unknown) {
      setError((err as Error)?.message || 'ไม่สามารถโหลดข้อมูลการตรวจสอบอุปกรณ์ได้');
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  // Handle cross-link focusUserId from HR Analytics tab
  useEffect(() => {
    if (!focusUserId) return;
    setSubView('users');
    setExpandedUserIds(prev => ({ ...prev, [focusUserId]: true }));
    const timer = window.setTimeout(() => {
      const row = userRowRefs.current[focusUserId];
      if (row) row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [focusUserId, overview]);

  const loadForensic = useCallback(
    async (deviceId: string, filterUid?: number) => {
      setForensicLoading(true);
      setForensicError(null);
      try {
        const detail = await fetchDeviceForensicDetail(deviceId, {
          days,
          userId: filterUid,
          limit: 200,
        });
        setForensic(detail);
        const d = detail.device;
        setRegForm({
          deviceLabel: d.deviceLabel || '',
          assignedOwnerUserId: d.assignedOwnerUserId ? String(d.assignedOwnerUserId) : '',
          assetTag: d.assetTag || '',
          companySimPhone: d.companySimPhone || '',
          isAllowedShared: Boolean(d.isAllowedShared),
          sharedReason: d.sharedReason || '',
          adminNotes: d.adminNotes || '',
        });
      } catch (err: unknown) {
        setForensicError((err as Error)?.message || 'ไม่สามารถโหลดข้อมูลเชิงลึกของอุปกรณ์ได้');
      } finally {
        setForensicLoading(false);
      }
    },
    [days]
  );

  const openForensicModal = (deviceId: string) => {
    setSelectedDeviceId(deviceId);
    setForensicFilterUserId(undefined);
    setForensic(null);
    setCopiedId(false);
    void loadForensic(deviceId, undefined);
  };

  const closeForensicModal = () => {
    setSelectedDeviceId(null);
    setForensic(null);
    setForensicFilterUserId(undefined);
    setForensicError(null);
  };

  const handleToggleLinePush = async () => {
    if (!canManage || linePushSaving || !overview) return;
    const nextVal = !overview.linePushEnabled;
    setLinePushSaving(true);
    try {
      const res = await saveDeviceAlertSettings(nextVal);
      setOverview(prev => (prev ? { ...prev, linePushEnabled: res.linePushEnabled } : prev));
    } catch (err: unknown) {
      void appAlert((err as Error)?.message || 'บันทึกการตั้งค่าแจ้งเตือน LINE OA ไม่สำเร็จ', 'error');
    } finally {
      setLinePushSaving(false);
    }
  };

  const handleResolveAlert = async (
    alert: DeviceSecurityAlertItem,
    status: 'ACKNOWLEDGED' | 'RESOLVED' | 'DISMISSED_KIOSK',
    markAllowedShared = false
  ) => {
    if (!canManage || alertBusyId !== null) return;
    if (markAllowedShared) {
      const ok = await appConfirm(
        `ยืนยันกำหนดเครื่อง "${deviceDisplayName({
          deviceLabel: alert.deviceLabel,
          deviceModel: alert.deviceModel,
          osName: alert.osName,
          browserName: alert.browserName,
          deviceId: alert.deviceId,
        })}" เป็นเครื่องส่วนกลาง (Allowed Shared Kiosk) หรือไม่? ระบบจะไม่แจ้งเตือน Critical สำหรับเครื่องนี้อีก แต่ยังคงบันทึก Audit Trail ของผู้ใช้ทุกคนตามปกติ`
      );
      if (!ok) return;
    }
    setAlertBusyId(alert.alertId);
    try {
      await resolveDeviceAlert(alert.alertId, {
        status,
        note: resolutionNote.trim() || (markAllowedShared ? 'กำหนดเป็นเครื่องส่วนกลาง (Kiosk)' : undefined),
        markAllowedShared,
      });
      setResolvingAlertId(null);
      setResolutionNote('');
      await loadOverview();
      onAlertsChanged?.();
    } catch (err: unknown) {
      void appAlert((err as Error)?.message || 'อัปเดตสถานะการแจ้งเตือนไม่สำเร็จ', 'error');
    } finally {
      setAlertBusyId(null);
    }
  };

  const handleSaveRegistry = async () => {
    if (!canManage || !selectedDeviceId || regSaving) return;
    setRegSaving(true);
    try {
      await updateDeviceRegistry(selectedDeviceId, {
        deviceLabel: regForm.deviceLabel.trim() || null,
        assignedOwnerUserId: regForm.assignedOwnerUserId ? Number(regForm.assignedOwnerUserId) : null,
        assetTag: regForm.assetTag.trim() || null,
        companySimPhone: regForm.companySimPhone.trim() || null,
        isAllowedShared: regForm.isAllowedShared,
        sharedReason: regForm.sharedReason.trim() || null,
        adminNotes: regForm.adminNotes.trim() || null,
      });
      await Promise.all([loadOverview(), loadForensic(selectedDeviceId, forensicFilterUserId)]);
      onAlertsChanged?.();
      void appAlert('บันทึกข้อมูลทะเบียนอุปกรณ์เรียบร้อยแล้ว', 'success');
    } catch (err: unknown) {
      void appAlert((err as Error)?.message || 'บันทึกข้อมูลอุปกรณ์ไม่สำเร็จ', 'error');
    } finally {
      setRegSaving(false);
    }
  };

  const ownerOptions = useMemo(() => {
    const list = Array.isArray(overview?.allUsers) ? overview.allUsers : [];
    return list.map(u => ({
      value: String(u.id),
      label: u.displayName || u.username,
      sublabel: `@${u.username}${u.positionName ? ` · ${u.positionName}` : u.role ? ` · ${u.role}` : ''}`,
      keywords: `${u.displayName} ${u.username} ${u.role || ''} ${u.positionName || ''}`,
    }));
  }, [overview?.allUsers]);

  const query = search.trim().toLowerCase();

  const filteredAlerts = useMemo(() => {
    const list = Array.isArray(overview?.alerts) ? overview.alerts : [];
    return list.filter(a => {
      if (!showClosedAlerts && (a.status === 'RESOLVED' || a.status === 'DISMISSED_KIOSK')) return false;
      if (!query) return true;
      const userBlob = (a.users || []).map(u => `${u.displayName} ${u.username} ${u.role}`).join(' ');
      const hay = `${a.deviceLabel || ''} ${a.deviceModel || ''} ${a.osName || ''} ${a.browserName || ''} ${a.lastIpAddress || ''} ${a.deviceId} ${a.assignedOwnerName || ''} ${a.summary || ''} ${userBlob}`.toLowerCase();
      return hay.includes(query);
    });
  }, [overview?.alerts, showClosedAlerts, query]);

  const filteredSoftHints = useMemo(() => {
    const list = Array.isArray(overview?.softHints) ? overview.softHints : [];
    if (!query) return list;
    return list.filter(h => {
      const userBlob = (h.users || []).map(u => `${u.displayName} ${u.username}`).join(' ');
      const hay = `${h.ipAddress} ${h.deviceModel || ''} ${h.osName || ''} ${h.browserName || ''} ${userBlob}`.toLowerCase();
      return hay.includes(query);
    });
  }, [overview?.softHints, query]);

  const filteredUsers = useMemo(() => {
    const list = Array.isArray(overview?.users) ? overview.users : [];
    return list.filter(u => {
      if (focusUserId && u.userId !== focusUserId) return false;
      if (!query) return true;
      const devBlob = (u.devices || [])
        .map(d => `${d.deviceLabel || ''} ${d.deviceModel || ''} ${d.lastIpAddress || ''} ${d.deviceId}`)
        .join(' ');
      const hay = `${u.displayName} ${u.username} ${u.role} ${u.positionName || ''} ${devBlob}`.toLowerCase();
      return hay.includes(query);
    });
  }, [overview?.users, focusUserId, query]);

  const filteredDevices = useMemo(() => {
    const list = Array.isArray(overview?.devices) ? overview.devices : [];
    return list.filter(d => {
      if (onlySharedDevices && (d.userCount || 0) <= 1 && !d.hasOpenAlert && !d.isAllowedShared) return false;
      if (!query) return true;
      const userBlob = (d.users || []).map(u => `${u.displayName} ${u.username}`).join(' ');
      const hay = `${d.deviceLabel || ''} ${d.deviceModel || ''} ${d.osName || ''} ${d.browserName || ''} ${d.assetTag || ''} ${d.companySimPhone || ''} ${d.lastIpAddress || ''} ${d.assignedOwnerName || ''} ${d.deviceId} ${userBlob}`.toLowerCase();
      return hay.includes(query);
    });
  }, [overview?.devices, onlySharedDevices, query]);

  const kpis = overview?.kpis || {
    openCriticalAlerts: 0,
    totalDevices: 0,
    onlineDevices: 0,
    allowedSharedDevices: 0,
    usersTracked: 0,
    softSignatureHints: 0,
  };

  return (
    <div className="flex-1 overflow-y-auto p-3 sm:p-6 space-y-4 sm:space-y-5">
      {/* Top Controls Bar */}
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-3.5 sm:p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-xl bg-slate-100 p-1 border border-slate-200">
            {TIME_PRESETS.map(p => (
              <button
                key={p.days}
                type="button"
                onClick={() => setDays(p.days)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer ${
                  days === p.days ? 'bg-[#0C447C] text-white shadow-xs' : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>

          <div className="relative min-w-[220px] flex-1 sm:flex-initial sm:w-72">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              aria-label="ค้นหาผู้ใช้ ชื่อเครื่อง รุ่น IP หรือ Asset Tag"
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="ค้นหาผู้ใช้ / ชื่อเครื่อง / รุ่น / IP / Asset..."
              className="w-full h-9 pl-8 pr-3 rounded-xl border border-gray-200 bg-white text-xs text-gray-800 focus:outline-none focus:ring-2 focus:ring-[#0C447C]/30"
            />
          </div>

          <button
            type="button"
            onClick={() => void loadOverview()}
            disabled={loading}
            className="h-9 px-3 rounded-xl border border-gray-200 bg-white hover:bg-gray-50 text-xs font-semibold text-gray-700 flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw size={14} className={loading ? 'animate-spin text-[#0C447C]' : 'text-gray-500'} />
            <span>รีเฟรช</span>
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManage ? (
            <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl border border-emerald-200 bg-emerald-50/60 text-xs font-semibold text-emerald-950 cursor-pointer select-none">
              <Bell size={14} className="text-emerald-700 shrink-0" />
              <span>แจ้งเตือน LINE OA เมื่อพบใช้เครื่องร่วม</span>
              <input
                type="checkbox"
                checked={Boolean(overview?.linePushEnabled)}
                disabled={linePushSaving || !overview}
                onChange={() => void handleToggleLinePush()}
                className="h-4 w-4 accent-[#0C447C] rounded cursor-pointer"
              />
            </label>
          ) : (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-blue-200 bg-blue-50 text-xs font-semibold text-[#0C447C]">
              <Eye size={14} /> โหมดอ่านอย่างเดียว (เฉพาะ ADMIN แก้ไขทะเบียนเครื่องและปิดเคสได้)
            </span>
          )}
        </div>
      </div>

      {/* 4 KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <div
          onClick={() => setSubView('alerts')}
          className={`bg-white rounded-2xl border shadow-sm p-4 flex items-center gap-3 cursor-pointer transition-all ${
            kpis.openCriticalAlerts > 0
              ? 'border-red-300 ring-1 ring-red-200 hover:bg-red-50/30'
              : 'border-gray-100 hover:border-gray-200'
          }`}
        >
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              kpis.openCriticalAlerts > 0 ? 'bg-red-100 text-red-600' : 'bg-gray-100 text-gray-400'
            }`}
          >
            <ShieldAlert size={20} />
          </div>
          <div className="min-w-0">
            <div className="text-xs text-gray-500">แจ้งเตือนใช้เครื่องร่วม (Critical)</div>
            <div className={`text-xl font-black tabular-nums ${kpis.openCriticalAlerts > 0 ? 'text-red-600' : 'text-gray-800'}`}>
              {kpis.openCriticalAlerts.toLocaleString('th-TH')}
            </div>
          </div>
        </div>

        <div
          onClick={() => setSubView('devices')}
          className="bg-white rounded-2xl border border-gray-100 hover:border-blue-200 shadow-sm p-4 flex items-center gap-3 cursor-pointer transition-all"
        >
          <div className="w-10 h-10 rounded-xl bg-blue-50 text-[#0C447C] flex items-center justify-center shrink-0">
            <MonitorSmartphone size={20} />
          </div>
          <div className="min-w-0">
            <div className="text-xs text-gray-500">อุปกรณ์ที่พบทั้งหมด</div>
            <div className="text-xl font-black text-gray-800 tabular-nums">
              {kpis.totalDevices.toLocaleString('th-TH')}
            </div>
          </div>
        </div>

        <div
          onClick={() => setSubView('devices')}
          className="bg-white rounded-2xl border border-gray-100 hover:border-emerald-200 shadow-sm p-4 flex items-center gap-3 cursor-pointer transition-all"
        >
          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center shrink-0">
            <CheckCircle2 size={20} />
          </div>
          <div className="min-w-0">
            <div className="text-xs text-gray-500">ออนไลน์ขณะนี้ (&lt;15 นาที)</div>
            <div className="text-xl font-black text-emerald-700 tabular-nums">
              {kpis.onlineDevices.toLocaleString('th-TH')}
            </div>
          </div>
        </div>

        <div
          onClick={() => setSubView('devices')}
          className="bg-white rounded-2xl border border-gray-100 hover:border-indigo-200 shadow-sm p-4 flex items-center gap-3 cursor-pointer transition-all"
        >
          <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-700 flex items-center justify-center shrink-0">
            <ShieldCheck size={20} />
          </div>
          <div className="min-w-0">
            <div className="text-xs text-gray-500">เครื่องส่วนกลางที่อนุญาต (Kiosk)</div>
            <div className="text-xl font-black text-indigo-800 tabular-nums">
              {kpis.allowedSharedDevices.toLocaleString('th-TH')}
            </div>
          </div>
        </div>
      </div>

      {/* Sub-View Selector */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap gap-1.5 bg-white p-1.5 rounded-2xl border border-gray-200 shadow-2xs">
          <button
            type="button"
            onClick={() => setSubView('alerts')}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
              subView === 'alerts'
                ? 'bg-[#0C447C] text-white shadow-xs'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            <ShieldAlert size={14} />
            <span>แจ้งเตือนเครื่องใช้ร่วม (Critical)</span>
            {kpis.openCriticalAlerts > 0 && (
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10px] font-black ${
                  subView === 'alerts' ? 'bg-red-500 text-white' : 'bg-red-100 text-red-700'
                }`}
              >
                {kpis.openCriticalAlerts}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => setSubView('users')}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
              subView === 'users'
                ? 'bg-[#0C447C] text-white shadow-xs'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            <Users size={14} />
            <span>โปรไฟล์อุปกรณ์รายผู้ใช้ ({overview?.users?.length || 0})</span>
          </button>

          <button
            type="button"
            onClick={() => setSubView('devices')}
            className={`px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer ${
              subView === 'devices'
                ? 'bg-[#0C447C] text-white shadow-xs'
                : 'text-gray-600 hover:bg-gray-100'
            }`}
          >
            <MonitorSmartphone size={14} />
            <span>ทะเบียนอุปกรณ์ทั้งหมด &amp; Audit Trail ({overview?.devices?.length || 0})</span>
          </button>
        </div>

        {subView === 'alerts' && (
          <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 bg-white px-3 py-1.5 rounded-xl border border-gray-200 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showClosedAlerts}
              onChange={e => setShowClosedAlerts(e.target.checked)}
              className="accent-[#0C447C] rounded"
            />
            <span>แสดงเคสที่ปิดแล้ว / อนุญาต Kiosk แล้ว</span>
          </label>
        )}

        {subView === 'devices' && (
          <label className="inline-flex items-center gap-1.5 text-xs text-gray-600 bg-white px-3 py-1.5 rounded-xl border border-gray-200 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={onlySharedDevices}
              onChange={e => setOnlySharedDevices(e.target.checked)}
              className="accent-[#0C447C] rounded"
            />
            <span>เฉพาะเครื่องที่มีผู้ใช้ &gt;1 คน / Kiosk</span>
          </label>
        )}
      </div>

      {/* Error / Loading states */}
      {error && (
        <div className="bg-red-50 border border-red-200 text-red-700 rounded-2xl p-4 text-sm flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertTriangle size={18} className="shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadOverview()}
            className="px-3 py-1.5 rounded-lg bg-red-600 text-white text-xs font-bold hover:bg-red-700"
          >
            ลองใหม่
          </button>
        </div>
      )}

      {loading && !overview ? (
        <div className="bg-white rounded-2xl border border-gray-100 py-20 flex flex-col items-center justify-center gap-3 text-gray-400">
          <RefreshCw size={28} className="animate-spin text-[#0C447C]" />
          <span className="text-xs font-medium">กำลังโหลดข้อมูลอุปกรณ์และประวัติความปลอดภัย...</span>
        </div>
      ) : subView === 'alerts' ? (
        /* ── Sub-view 1: Critical Shared-Device Alerts + Soft Signature Hints ── */
        <div className="space-y-4">
          <div className="bg-blue-50/70 border border-blue-200 rounded-2xl px-4 py-2.5 text-xs text-blue-950 flex items-start gap-2">
            <Info size={15} className="text-[#0C447C] shrink-0 mt-0.5" />
            <div>
              <strong>กติกาการตรวจจับ:</strong> ระบบแจ้งเตือนระดับ <strong>CRITICAL</strong> เมื่อพบผู้ใช้ที่ไม่ใช่ ADMIN ตั้งแต่ 2 บัญชีขึ้นไปล็อกอินหรือใช้งานบน <code>DeviceId</code> เดียวกันในช่วง 30 วัน (ยกเว้นเครื่องที่กำหนดเป็น <strong>Allowed Shared Kiosk</strong> · การทำรายการแทนผ่าน <strong>Access-As</strong> ยึดบัญชีผู้กดจริงจึงไม่เกิดแจ้งเตือนผิดพลาด)
            </div>
          </div>

          {filteredAlerts.length === 0 ? (
            <div className="bg-white rounded-2xl border border-emerald-200 p-10 text-center space-y-2 shadow-sm">
              <ShieldCheck size={36} className="mx-auto text-emerald-600" />
              <div className="text-base font-bold text-gray-800">ไม่พบการแจ้งเตือนใช้เครื่องร่วมกัน</div>
              <p className="text-xs text-gray-500">
                ในช่วงเวลาที่เลือกยังไม่พบอุปกรณ์ที่มีผู้ใช้หลายคนสลับล็อกอินร่วมกันโดยไม่ได้รับอนุญาต
              </p>
            </div>
          ) : (
            <div className="space-y-3">
              {filteredAlerts.map(alert => {
                const badge = ALERT_STATUS_BADGE[alert.status] || ALERT_STATUS_BADGE.OPEN;
                const isOpenOrAck = alert.status === 'OPEN' || alert.status === 'ACKNOWLEDGED';
                const devTitle = deviceDisplayName({
                  deviceLabel: alert.deviceLabel,
                  deviceModel: alert.deviceModel,
                  osName: alert.osName,
                  browserName: alert.browserName,
                  deviceId: alert.deviceId,
                });
                const isResolving = resolvingAlertId === alert.alertId;

                return (
                  <div
                    key={alert.alertId}
                    className={`bg-white rounded-2xl border shadow-sm overflow-hidden ${
                      alert.status === 'OPEN'
                        ? 'border-red-300 ring-1 ring-red-100'
                        : 'border-gray-200'
                    }`}
                  >
                    <div
                      className={`px-4 py-3 border-b flex flex-wrap items-center justify-between gap-2 ${
                        alert.status === 'OPEN' ? 'bg-red-50/70 border-red-200' : 'bg-gray-50 border-gray-200'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`h-9 w-9 rounded-xl flex items-center justify-center shrink-0 ${
                            alert.status === 'OPEN' ? 'bg-red-600 text-white' : 'bg-gray-200 text-gray-600'
                          }`}
                        >
                          <ShieldAlert size={18} />
                        </div>
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-bold text-gray-900">{devTitle}</span>
                            <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${badge.cls}`}>
                              {badge.label}
                            </span>
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-600 text-white">
                              {alert.userCount} บัญชีใช้ร่วมกัน
                            </span>
                          </div>
                          <div className="text-[11px] text-gray-600 mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                            <span>{getDeviceTypeLabel(alert.deviceType)}</span>
                            {alert.osName && <span>· {alert.osName}</span>}
                            {alert.browserName && <span>· {alert.browserName}</span>}
                            {alert.lastIpAddress && <span className="font-mono">· IP {alert.lastIpAddress}</span>}
                            {alert.assignedOwnerName && (
                              <span className="font-semibold text-[#0C447C]">· เจ้าของเครื่อง: {alert.assignedOwnerName}</span>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="text-right text-[11px] text-gray-500 shrink-0">
                        <div>ตรวจพบล่าสุด: <strong className="text-gray-800">{formatThaiDate(alert.lastDetectedAt, true)}</strong></div>
                        {alert.occurrenceCount && alert.occurrenceCount > 1 && (
                          <div>เกิดซ้ำ {alert.occurrenceCount} ครั้ง · ครั้งแรก {formatThaiDate(alert.firstDetectedAt, true)}</div>
                        )}
                      </div>
                    </div>

                    <div className="p-4 space-y-3">
                      <p className="text-xs text-gray-700 leading-relaxed">{alert.summary}</p>

                      {alert.gpuRenderer && (
                        <div className="text-[11px] text-gray-500 flex items-center gap-1.5">
                          <Cpu size={12} className="text-gray-400" />
                          <span>GPU: <code className="font-mono">{alert.gpuRenderer}</code></span>
                        </div>
                      )}

                      {/* Distinct Users on this Shared Device */}
                      {(alert.users || []).length > 0 && (
                        <div className="rounded-xl border border-gray-200 overflow-hidden">
                          <table className="w-full text-xs">
                            <thead className="bg-gray-50 text-gray-500 border-b border-gray-200">
                              <tr>
                                <th className="text-left px-3 py-2">ผู้ใช้งาน</th>
                                <th className="text-center px-3 py-2">บทบาท</th>
                                <th className="text-right px-3 py-2">ล็อกอิน</th>
                                <th className="text-right px-3 py-2">คำขอ (Actions)</th>
                                <th className="text-right px-3 py-2">ใช้งานล่าสุดบนเครื่องนี้</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-gray-100">
                              {(alert.users || []).map(u => (
                                <tr key={u.userId} className="hover:bg-gray-50/60">
                                  <td className="px-3 py-2">
                                    <span className="font-semibold text-gray-900">{u.displayName}</span>
                                    <span className="ml-1.5 text-[11px] text-gray-400 font-mono">@{u.username}</span>
                                  </td>
                                  <td className="px-3 py-2 text-center">
                                    <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-[#0C447C]">
                                      {u.role}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums">{u.loginCount}</td>
                                  <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">{u.requestCount.toLocaleString('th-TH')}</td>
                                  <td className="px-3 py-2 text-right font-mono text-[11px] text-gray-600">
                                    {formatThaiDate(u.lastSeenAt, true)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}

                      {alert.resolutionNote && (
                        <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-[11px] text-slate-700">
                          <strong>บันทึกการดำเนินการ:</strong> {alert.resolutionNote}
                          {alert.resolvedByName && ` (โดย ${alert.resolvedByName} · ${formatThaiDate(alert.resolvedAt, true)})`}
                        </div>
                      )}

                      {/* Action Buttons */}
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => openForensicModal(alert.deviceId)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-[#0C447C] text-white hover:bg-[#093560] cursor-pointer"
                        >
                          <Eye size={14} /> ดูรายการที่ทำในเครื่องนี้ (Forensic)
                        </button>

                        {canManage && isOpenOrAck && (
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={alertBusyId === alert.alertId}
                              onClick={() => {
                                if (isResolving) {
                                  setResolvingAlertId(null);
                                  setResolutionNote('');
                                } else {
                                  setResolvingAlertId(alert.alertId);
                                  setResolutionNote('');
                                }
                              }}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                            >
                              <CheckCircle2 size={14} /> รับทราบ / ปิดเคส
                            </button>
                            <button
                              type="button"
                              disabled={alertBusyId === alert.alertId}
                              onClick={() => void handleResolveAlert(alert, 'DISMISSED_KIOSK', true)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-semibold border border-indigo-300 bg-indigo-50 text-indigo-800 hover:bg-indigo-100 cursor-pointer"
                            >
                              <ShieldCheck size={14} /> อนุญาตเป็นเครื่องส่วนกลาง (Kiosk)
                            </button>
                          </div>
                        )}
                      </div>

                      {canManage && isResolving && (
                        <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={resolutionNote}
                            onChange={e => setResolutionNote(e.target.value)}
                            placeholder="ระบุหมายเหตุการตรวจสอบ เช่น แจ้งเปลี่ยนรหัสผ่านแล้ว / เครื่องสำรองชั่วคราว..."
                            className="flex-1 min-w-[220px] border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white"
                          />
                          <button
                            type="button"
                            disabled={alertBusyId === alert.alertId}
                            onClick={() => void handleResolveAlert(alert, 'ACKNOWLEDGED', false)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-40 cursor-pointer"
                          >
                            รับทราบ (Acknowledge)
                          </button>
                          <button
                            type="button"
                            disabled={alertBusyId === alert.alertId}
                            onClick={() => void handleResolveAlert(alert, 'RESOLVED', false)}
                            className="px-3 py-1.5 rounded-lg text-xs font-bold bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40 cursor-pointer"
                          >
                            ปิดเคส (Resolve)
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Soft Signature Hints Section (Informational Only) */}
          {filteredSoftHints.length > 0 && (
            <div className="bg-amber-50/70 rounded-2xl border border-amber-200 p-4 space-y-3">
              <div className="flex items-start gap-2">
                <AlertTriangle size={16} className="text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <h3 className="text-sm font-bold text-amber-950">
                    คำใบ้ความคล้ายคลึงอุปกรณ์ (Soft Signature Hints — กรณี Incognito / ล้างแคช) ({filteredSoftHints.length})
                  </h3>
                  <p className="text-xs text-amber-900/80 mt-0.5">
                    ข้อมูลอ้างอิงเท่านั้น (ไม่ใช่ Critical Alert): พบหลาย DeviceId ที่มีลายเซ็นฮาร์ดแวร์และ IP เดียวกันในช่วงเวลานี้ ซึ่งอาจเกิดจากแท็บเล็ตรุ่นเดียวกันใน Wi-Fi สำนักงาน หรือการเปิดโหมดไม่ระบุตัวตนบนเครื่องเดียวกัน
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {filteredSoftHints.map((hint, idx) => (
                  <div key={`${hint.signatureHash}_${hint.ipAddress}_${idx}`} className="bg-white rounded-xl border border-amber-200 p-3 text-xs space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-gray-800">
                        {hint.deviceModel || hint.osName || 'อุปกรณ์รุ่นเดียวกัน'} {hint.browserName ? `(${hint.browserName})` : ''}
                      </span>
                      <span className="font-mono text-[11px] text-amber-900 bg-amber-100 px-2 py-0.5 rounded">
                        IP {hint.ipAddress}
                      </span>
                    </div>
                    <div className="text-[11px] text-gray-600">
                      พบ {hint.deviceCount} DeviceId · {hint.userCount} ผู้ใช้:{' '}
                      <strong>{(hint.users || []).map(u => `${u.displayName} (@${u.username})`).join(', ')}</strong>
                    </div>
                    <div className="flex flex-wrap gap-1 pt-0.5">
                      {(hint.deviceIds || []).slice(0, 4).map(did => (
                        <button
                          key={did}
                          type="button"
                          onClick={() => openForensicModal(did)}
                          className="text-[10px] font-mono px-2 py-0.5 rounded bg-slate-100 hover:bg-blue-100 text-[#0C447C] cursor-pointer"
                        >
                          ตรวจ {did.slice(0, 8)}…
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : subView === 'users' ? (
        /* ── Sub-view 2: Per-User Device Profiles ── */
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
          {focusUserId && (
            <div className="px-4 py-2.5 bg-blue-50 border-b border-blue-200 flex items-center justify-between gap-2 text-xs text-blue-950">
              <span>กำลังโฟกัสโปรไฟล์อุปกรณ์ของผู้ใช้ที่เลือกจากหน้า HR Analytics</span>
              <button
                type="button"
                onClick={() => onClearFocusUser?.()}
                className="px-2.5 py-1 rounded-lg bg-white border border-blue-300 text-[#0C447C] font-bold hover:bg-blue-100 cursor-pointer"
              >
                แสดงผู้ใช้ทั้งหมด
              </button>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-xs min-w-[880px]">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200 font-semibold">
                <tr>
                  <th className="w-8 px-3 py-3" />
                  <th className="text-left px-3 py-3">ผู้ใช้งาน</th>
                  <th className="text-left px-3 py-3">เครื่องหลัก (Primary Device)</th>
                  <th className="text-center px-3 py-3">จำนวนเครื่องที่เคยใช้</th>
                  <th className="text-center px-3 py-3">สถานะความปลอดภัย</th>
                  <th className="text-right px-4 py-3">ใช้งานล่าสุด</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredUsers.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="py-12 text-center text-gray-400">
                      ไม่พบข้อมูลโปรไฟล์อุปกรณ์ของผู้ใช้ในช่วงเวลาที่เลือก
                    </td>
                  </tr>
                ) : (
                  filteredUsers.map(u => {
                    const expanded = Boolean(expandedUserIds[u.userId]);
                    const pd = u.primaryDevice;
                    const devList = Array.isArray(u.devices) ? u.devices : [];
                    return (
                      <Fragment key={u.userId}>
                        <tr
                          ref={el => { userRowRefs.current[u.userId] = el; }}
                          onClick={() => setExpandedUserIds(prev => ({ ...prev, [u.userId]: !prev[u.userId] }))}
                          className={`cursor-pointer transition-colors ${
                            focusUserId === u.userId
                              ? 'bg-blue-50/70'
                              : u.hasSharedAlert
                                ? 'bg-red-50/30 hover:bg-red-50/60'
                                : 'hover:bg-gray-50/80'
                          }`}
                        >
                          <td className="px-3 py-3 text-gray-400 text-center">
                            {expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                          </td>
                          <td className="px-3 py-3">
                            <div className="flex items-center gap-2">
                              <span
                                className={`h-2 w-2 rounded-full shrink-0 ${u.isOnline ? 'bg-emerald-500' : 'bg-gray-300'}`}
                                title={u.isOnline ? 'ออนไลน์ขณะนี้ (<15 นาที)' : 'ออฟไลน์'}
                              />
                              <div>
                                <div className="font-bold text-gray-900">
                                  {u.displayName}
                                  <span className="ml-1.5 text-[11px] font-mono font-normal text-gray-400">@{u.username}</span>
                                </div>
                                <div className="text-[11px] text-gray-500">
                                  {u.role}{u.positionName ? ` · ${u.positionName}` : ''}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td className="px-3 py-3">
                            {pd ? (
                              <div className="flex items-center gap-2">
                                <DeviceTypeIcon type={pd.deviceType} size={15} />
                                <div className="min-w-0">
                                  <div className="font-semibold text-gray-800 flex items-center gap-1.5 flex-wrap">
                                    <span>{deviceDisplayName(pd)}</span>
                                    {pd.isOwner && (
                                      <span className="px-1.5 py-0.5 rounded bg-blue-100 text-[#0C447C] text-[10px] font-bold">
                                        เจ้าของเครื่อง
                                      </span>
                                    )}
                                    {pd.usagePct != null && (
                                      <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-mono font-bold">
                                        {pd.usagePct}%
                                      </span>
                                    )}
                                  </div>
                                  <div className="text-[10px] text-gray-400 font-mono">
                                    {pd.osName || ''} {pd.lastIpAddress ? `· IP ${pd.lastIpAddress}` : ''}
                                  </div>
                                </div>
                              </div>
                            ) : (
                              <span className="text-gray-400">—</span>
                            )}
                          </td>
                          <td className="px-3 py-3 text-center">
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-100 text-slate-800 font-bold">
                              <MonitorSmartphone size={12} /> {u.totalDevices} เครื่อง
                            </span>
                          </td>
                          <td className="px-3 py-3 text-center">
                            {u.hasSharedAlert ? (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-red-100 text-red-800 border border-red-300 font-bold">
                                <ShieldAlert size={12} /> ใช้เครื่องร่วม ({u.sharedAlertCount || 1})
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-semibold">
                                <ShieldCheck size={12} /> ปกติ
                              </span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-right font-mono text-[11px] text-gray-600">
                            {formatThaiDate(u.lastSeenAt, true)}
                          </td>
                        </tr>

                        {expanded && (
                          <tr className="bg-slate-50/70">
                            <td colSpan={6} className="px-6 py-3">
                              <div className="text-[11px] font-bold text-[#0C447C] mb-2">
                                อุปกรณ์ทั้งหมดที่ {u.displayName} เคยใช้งาน ({devList.length} เครื่อง) — คลิกที่เครื่องเพื่อดู Audit Trail
                              </div>
                              <div className="rounded-xl border border-gray-200 bg-white overflow-hidden">
                                <table className="w-full text-xs">
                                  <thead className="bg-gray-50 text-gray-500 border-b border-gray-200">
                                    <tr>
                                      <th className="text-left px-3 py-2">อุปกรณ์</th>
                                      <th className="text-left px-3 py-2">OS / Browser</th>
                                      <th className="text-right px-3 py-2">สัดส่วน</th>
                                      <th className="text-right px-3 py-2">ล็อกอิน / คำขอ</th>
                                      <th className="text-left px-3 py-2">IP ล่าสุด</th>
                                      <th className="text-right px-3 py-2">ใช้งานล่าสุด</th>
                                      <th className="text-right px-3 py-2">ตรวจสอบ</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-gray-100">
                                    {devList.map(d => (
                                      <tr key={d.deviceId} className="hover:bg-blue-50/40">
                                        <td className="px-3 py-2">
                                          <div className="flex items-center gap-2">
                                            <DeviceTypeIcon type={d.deviceType} size={14} />
                                            <div>
                                              <div className="font-semibold text-gray-900 flex items-center gap-1.5 flex-wrap">
                                                <span>{deviceDisplayName(d)}</span>
                                                {d.isPrimary && (
                                                  <span className="px-1.5 py-0.5 rounded bg-blue-100 text-[#0C447C] text-[10px] font-bold">
                                                    เครื่องหลัก
                                                  </span>
                                                )}
                                                {d.isAllowedShared && (
                                                  <span className="px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-800 text-[10px] font-bold">
                                                    Kiosk
                                                  </span>
                                                )}
                                                {d.hasOpenAlert && (
                                                  <span className="px-1.5 py-0.5 rounded bg-red-100 text-red-700 text-[10px] font-bold">
                                                    แชร์เครื่อง!
                                                  </span>
                                                )}
                                              </div>
                                              <div className="text-[10px] text-gray-400 font-mono">{d.deviceId.slice(0, 12)}…</div>
                                            </div>
                                          </div>
                                        </td>
                                        <td className="px-3 py-2 text-gray-600">
                                          {[d.osName, d.browserName].filter(Boolean).join(' · ') || '—'}
                                        </td>
                                        <td className="px-3 py-2 text-right font-mono font-semibold text-gray-700">
                                          {d.usagePct != null ? `${d.usagePct}%` : '—'}
                                        </td>
                                        <td className="px-3 py-2 text-right font-mono text-gray-700">
                                          {d.loginCount} / {d.requestCount.toLocaleString('th-TH')}
                                        </td>
                                        <td className="px-3 py-2 font-mono text-[11px] text-gray-600">
                                          {d.lastIpAddress || '—'}
                                        </td>
                                        <td className="px-3 py-2 text-right font-mono text-[11px] text-gray-600">
                                          {formatThaiDate(d.lastSeenAt, true)}
                                        </td>
                                        <td className="px-3 py-2 text-right">
                                          <button
                                            type="button"
                                            onClick={e => {
                                              e.stopPropagation();
                                              openForensicModal(d.deviceId);
                                            }}
                                            className="px-2.5 py-1 rounded-lg bg-[#0C447C] text-white text-[11px] font-semibold hover:bg-[#093560] cursor-pointer"
                                          >
                                            ดู Audit
                                          </button>
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        /* ── Sub-view 3: All Devices Registry & Audit Trail ── */
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-xs min-w-[960px]">
              <thead className="bg-gray-50 text-gray-600 border-b border-gray-200 font-semibold">
                <tr>
                  <th className="text-left px-4 py-3">อุปกรณ์ / ชื่อเรียก</th>
                  <th className="text-left px-3 py-3">OS / Browser</th>
                  <th className="text-left px-3 py-3">เจ้าของเครื่อง / Asset</th>
                  <th className="text-center px-3 py-3">จำนวนผู้ใช้</th>
                  <th className="text-center px-3 py-3">สถานะ</th>
                  <th className="text-right px-3 py-3">ล่าสุด / IP</th>
                  <th className="text-right px-4 py-3">จัดการ / ตรวจสอบ</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {filteredDevices.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-12 text-center text-gray-400">
                      ไม่พบอุปกรณ์ที่ตรงกับเงื่อนไข
                    </td>
                  </tr>
                ) : (
                  filteredDevices.map((d: DeviceRegistryItem) => (
                    <tr
                      key={d.deviceId}
                      onClick={() => openForensicModal(d.deviceId)}
                      className={`cursor-pointer transition-colors ${
                        d.hasOpenAlert ? 'bg-red-50/30 hover:bg-red-50/60' : 'hover:bg-blue-50/30'
                      }`}
                    >
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-2.5">
                          <DeviceTypeIcon type={d.deviceType} size={18} />
                          <div className="min-w-0">
                            <div className="font-bold text-gray-900 flex items-center gap-1.5">
                              {d.isOnline && <span className="h-2 w-2 rounded-full bg-emerald-500 shrink-0" title="ออนไลน์ขณะนี้" />}
                              <span className="truncate">{deviceDisplayName(d)}</span>
                            </div>
                            <div className="text-[10px] text-gray-400 font-mono">
                              {getDeviceTypeLabel(d.deviceType)} · {d.deviceId.slice(0, 12)}…
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-3 text-gray-700">
                        <div>{d.osName || '—'}</div>
                        <div className="text-[11px] text-gray-500">{d.browserName || '—'}</div>
                      </td>
                      <td className="px-3 py-3">
                        <div className="font-semibold text-gray-800">
                          {d.assignedOwnerName || <span className="text-gray-400 font-normal">ยังไม่ระบุเจ้าของ</span>}
                        </div>
                        {(d.assetTag || d.companySimPhone) && (
                          <div className="text-[10px] text-gray-500 font-mono">
                            {d.assetTag ? `Asset: ${d.assetTag}` : ''}
                            {d.assetTag && d.companySimPhone ? ' · ' : ''}
                            {d.companySimPhone ? `SIM: ${d.companySimPhone}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span
                          className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full font-bold ${
                            d.hasOpenAlert
                              ? 'bg-red-100 text-red-800 border border-red-300'
                              : (d.userCount || 0) > 1
                                ? 'bg-amber-100 text-amber-800'
                                : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          <Users size={11} /> {d.userCount || 0} คน
                        </span>
                      </td>
                      <td className="px-3 py-3 text-center">
                        {d.hasOpenAlert ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-600 text-white">
                            CRITICAL แชร์เครื่อง
                          </span>
                        ) : d.isAllowedShared ? (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-100 text-indigo-800 border border-indigo-200">
                            Kiosk อนุญาตแล้ว
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            ปกติ
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right font-mono text-[11px]">
                        <div className="text-gray-800">{formatThaiDate(d.lastSeenAt, true)}</div>
                        <div className="text-gray-400">{d.lastIpAddress || '—'}</div>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={e => {
                            e.stopPropagation();
                            openForensicModal(d.deviceId);
                          }}
                          className="px-3 py-1.5 rounded-xl bg-[#0C447C] text-white text-xs font-semibold hover:bg-[#093560] cursor-pointer"
                        >
                          เจาะลึก / จัดการ
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ── Forensic Drill-Down & Admin Registry Modal ── */}
      {selectedDeviceId && (
        <div
          className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5"
          onClick={closeForensicModal}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden"
            onClick={e => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="px-5 py-4 bg-gradient-to-r from-blue-950 to-[#0C447C] text-white flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h2 className="text-base sm:text-lg font-bold truncate">
                    {forensic ? deviceDisplayName(forensic.device) : 'กำลังโหลดข้อมูลอุปกรณ์...'}
                  </h2>
                  {forensic?.device?.isOnline && (
                    <span className="px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[10px] font-bold">
                      ออนไลน์ขณะนี้
                    </span>
                  )}
                  {forensic?.device?.isAllowedShared && (
                    <span className="px-2 py-0.5 rounded-full bg-indigo-400 text-indigo-950 text-[10px] font-bold">
                      Allowed Kiosk
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 mt-1 text-[11px] text-blue-100/90 font-mono">
                  <span>DeviceId: {selectedDeviceId}</span>
                  <button
                    type="button"
                    onClick={() => {
                      void navigator.clipboard?.writeText(selectedDeviceId);
                      setCopiedId(true);
                      window.setTimeout(() => setCopiedId(false), 1800);
                    }}
                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-white/15 hover:bg-white/25 text-white text-[10px] cursor-pointer"
                  >
                    <Copy size={10} /> {copiedId ? 'คัดลอกแล้ว' : 'คัดลอก'}
                  </button>
                </div>
              </div>
              <button
                type="button"
                onClick={closeForensicModal}
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-5 space-y-5 bg-slate-50/40">
              {forensicLoading && !forensic ? (
                <div className="py-20 flex flex-col items-center justify-center gap-2 text-gray-400">
                  <RefreshCw size={28} className="animate-spin text-[#0C447C]" />
                  <span className="text-xs">กำลังโหลดรายละเอียดฮาร์ดแวร์และประวัติการใช้งาน...</span>
                </div>
              ) : forensicError ? (
                <div className="p-4 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs">{forensicError}</div>
              ) : forensic && (
                <>
                  {/* 1. Hardware & Network Specs */}
                  <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
                    <h3 className="text-xs font-bold text-[#0C447C] uppercase tracking-wide flex items-center gap-1.5">
                      <Cpu size={14} /> ข้อมูลฮาร์ดแวร์และเครือข่าย (Hardware &amp; Network Fingerprint)
                    </h3>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-gray-500">ประเภท / รุ่น</div>
                        <div className="font-bold text-gray-900 mt-0.5">
                          {getDeviceTypeLabel(forensic.device.deviceType)} · {forensic.device.deviceModel || '—'}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-gray-500">ระบบปฏิบัติการ / เบราว์เซอร์</div>
                        <div className="font-bold text-gray-900 mt-0.5">
                          {forensic.device.osName || '—'} · {forensic.device.browserName || '—'}
                        </div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-gray-500">หน้าจอ / คำขอรวม</div>
                        <div className="font-bold text-gray-900 font-mono mt-0.5">
                          {forensic.device.screenSpec || '—'} · {(forensic.device.totalRequests || 0).toLocaleString('th-TH')} req
                        </div>
                      </div>
                      <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-100">
                        <div className="text-[10px] text-gray-500">พบครั้งแรก / ล่าสุด</div>
                        <div className="font-semibold text-gray-800 font-mono text-[11px] mt-0.5">
                          {formatThaiDate(forensic.device.firstSeenAt, false)} → {formatThaiDate(forensic.device.lastSeenAt, true)}
                        </div>
                      </div>
                    </div>

                    {forensic.device.gpuRenderer && (
                      <div className="text-[11px] text-gray-600 bg-slate-50 rounded-lg px-3 py-1.5 border border-slate-100">
                        <strong>WebGL GPU:</strong> <code className="font-mono">{forensic.device.gpuRenderer}</code>
                      </div>
                    )}

                    {(forensic.ips || []).length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                        <span className="text-gray-500 font-semibold">ประวัติ IP:</span>
                        {(forensic.ips || []).slice(0, 8).map(ip => (
                          <span
                            key={ip.ipAddress}
                            className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 font-mono text-gray-700"
                          >
                            {ip.ipAddress} ({ip.hitCount})
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* 2. Admin Device Registry Form */}
                  <div className="bg-white rounded-2xl border border-gray-200 p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-bold text-[#0C447C] uppercase tracking-wide flex items-center gap-1.5">
                        <Lock size={14} /> ทะเบียนอุปกรณ์และสิทธิ์เครื่องส่วนกลาง (Device Registry)
                      </h3>
                      {!canManage && (
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                          อ่านอย่างเดียว (เฉพาะ ADMIN)
                        </span>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                      <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">ชื่อเรียกเครื่อง (Device Label)</label>
                        <input
                          type="text"
                          disabled={!canManage || regSaving}
                          value={regForm.deviceLabel}
                          onChange={e => setRegForm(f => ({ ...f, deviceLabel: e.target.value }))}
                          placeholder="เช่น แท็บเล็ตฝ่ายขายภาคอีสาน #1"
                          className="w-full border border-gray-300 rounded-xl px-2.5 py-2 text-xs bg-white disabled:bg-gray-50"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">เจ้าของเครื่อง (Assigned Owner)</label>
                        <SearchableSelect
                          options={ownerOptions}
                          value={regForm.assignedOwnerUserId}
                          disabled={!canManage || regSaving}
                          onChange={val => setRegForm(f => ({ ...f, assignedOwnerUserId: val }))}
                          placeholder="ยังไม่ระบุเจ้าของ"
                          searchPlaceholder="ค้นหาชื่อพนักงาน..."
                          allowClear
                          className="h-9 text-xs"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">รหัสทรัพย์สิน (Asset Tag)</label>
                        <input
                          type="text"
                          disabled={!canManage || regSaving}
                          value={regForm.assetTag}
                          onChange={e => setRegForm(f => ({ ...f, assetTag: e.target.value }))}
                          placeholder="เช่น WF-TAB-014"
                          className="w-full border border-gray-300 rounded-xl px-2.5 py-2 text-xs bg-white disabled:bg-gray-50"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">เบอร์ซิมบริษัท (บันทึกอ้างอิง)</label>
                        <input
                          type="text"
                          disabled={!canManage || regSaving}
                          value={regForm.companySimPhone}
                          onChange={e => setRegForm(f => ({ ...f, companySimPhone: e.target.value }))}
                          placeholder="เช่น 08X-XXX-XXXX"
                          className="w-full border border-gray-300 rounded-xl px-2.5 py-2 text-xs bg-white disabled:bg-gray-50"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs pt-1">
                      <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 space-y-2">
                        <label className="flex items-center gap-2 font-bold text-indigo-950 cursor-pointer">
                          <input
                            type="checkbox"
                            disabled={!canManage || regSaving}
                            checked={regForm.isAllowedShared}
                            onChange={e => setRegForm(f => ({ ...f, isAllowedShared: e.target.checked }))}
                            className="h-4 w-4 accent-indigo-700 rounded"
                          />
                          <span>อนุญาตเป็นเครื่องส่วนกลาง / Kiosk (งดแจ้งเตือน Critical)</span>
                        </label>
                        <input
                          type="text"
                          disabled={!canManage || regSaving || !regForm.isAllowedShared}
                          value={regForm.sharedReason}
                          onChange={e => setRegForm(f => ({ ...f, sharedReason: e.target.value }))}
                          placeholder="ระบุเหตุผล เช่น เครื่องเคาน์เตอร์ขายหน้าร้าน / เครื่องชั่งรถผลัดกะ"
                          className="w-full border border-indigo-200 rounded-lg px-2.5 py-1.5 text-xs bg-white disabled:bg-gray-100"
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-gray-600 mb-1">หมายเหตุผู้ดูแล (Admin Notes)</label>
                        <textarea
                          rows={2}
                          disabled={!canManage || regSaving}
                          value={regForm.adminNotes}
                          onChange={e => setRegForm(f => ({ ...f, adminNotes: e.target.value }))}
                          placeholder="หมายเหตุเพิ่มเติมเกี่ยวกับเครื่องนี้..."
                          className="w-full border border-gray-300 rounded-xl px-2.5 py-1.5 text-xs bg-white disabled:bg-gray-50"
                        />
                      </div>
                    </div>

                    {canManage && (
                      <div className="flex justify-end">
                        <button
                          type="button"
                          disabled={regSaving}
                          onClick={() => void handleSaveRegistry()}
                          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#0C447C] hover:bg-[#093560] text-white text-xs font-bold disabled:opacity-50 cursor-pointer"
                        >
                          <Save size={14} /> {regSaving ? 'กำลังบันทึก...' : 'บันทึกทะเบียนอุปกรณ์'}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* 3. Users on this Device */}
                  <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                    <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-bold text-[#0C447C] flex items-center gap-1.5">
                        <UserCheck size={14} /> ผู้ใช้งานที่เคยเข้าใช้งานบนเครื่องนี้ ({(forensic.users || []).length} คน)
                      </h3>
                      <span className="text-[11px] text-gray-500">
                        คลิกที่ชื่อผู้ใช้เพื่อกรองประวัติการกระทำด้านล่าง
                      </span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="bg-gray-50 text-gray-500 border-b border-gray-200">
                          <tr>
                            <th className="text-left px-4 py-2">ผู้ใช้งาน</th>
                            <th className="text-center px-3 py-2">บทบาท</th>
                            <th className="text-center px-3 py-2">วิธีเข้าสู่ระบบล่าสุด</th>
                            <th className="text-right px-3 py-2">ล็อกอิน</th>
                            <th className="text-right px-3 py-2">คำขอรวม</th>
                            <th className="text-right px-4 py-2">ใช้งานล่าสุด</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {(forensic.users || []).map(u => {
                            const isSelected = forensicFilterUserId === u.userId;
                            return (
                              <tr
                                key={u.userId}
                                onClick={() => {
                                  const nextUid = isSelected ? undefined : u.userId;
                                  setForensicFilterUserId(nextUid);
                                  void loadForensic(selectedDeviceId, nextUid);
                                }}
                                className={`cursor-pointer transition-colors ${
                                  isSelected ? 'bg-blue-100/70 font-semibold' : 'hover:bg-blue-50/40'
                                }`}
                              >
                                <td className="px-4 py-2">
                                  <span className="font-semibold text-gray-900">{u.displayName}</span>
                                  <span className="ml-1.5 text-[11px] font-mono text-gray-400">@{u.username}</span>
                                  {u.isAdmin && (
                                    <span className="ml-1.5 px-1.5 py-0.5 rounded bg-purple-100 text-purple-800 text-[10px] font-bold">
                                      ADMIN (ยกเว้น Alert)
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2 text-center">
                                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-[#0C447C]">
                                    {u.role}
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-center font-mono text-[11px] text-gray-600">
                                  {u.lastAuthMethod || '—'}
                                </td>
                                <td className="px-3 py-2 text-right font-mono">{u.loginCount}</td>
                                <td className="px-3 py-2 text-right font-mono font-bold">{u.requestCount.toLocaleString('th-TH')}</td>
                                <td className="px-4 py-2 text-right font-mono text-[11px] text-gray-600">
                                  {formatThaiDate(u.lastSeenAt, true)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {/* 4. Action Audit Trail on this Device */}
                  <div className="bg-white rounded-2xl border border-gray-200 overflow-hidden">
                    <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-bold text-[#0C447C]">
                        ประวัติการทำรายการบนเครื่องนี้ (Action Audit Trail) — {(forensic.actions || []).length} รายการล่าสุด
                      </h3>
                      {forensicFilterUserId && (
                        <button
                          type="button"
                          onClick={() => {
                            setForensicFilterUserId(undefined);
                            void loadForensic(selectedDeviceId, undefined);
                          }}
                          className="text-[11px] font-semibold text-[#0C447C] hover:underline cursor-pointer"
                        >
                          ล้างตัวกรองผู้ใช้ (แสดงทุกคน)
                        </button>
                      )}
                    </div>
                    <div className="overflow-x-auto max-h-80">
                      <table className="w-full text-xs">
                        <thead className="bg-gray-50 text-gray-500 border-b border-gray-200 sticky top-0">
                          <tr>
                            <th className="text-left px-3 py-2">วัน-เวลา</th>
                            <th className="text-left px-3 py-2">ผู้ดำเนินการ (Actor)</th>
                            <th className="text-left px-3 py-2">การกระทำ / Endpoint</th>
                            <th className="text-center px-3 py-2">HTTP</th>
                            <th className="text-right px-3 py-2">IP</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {(forensic.actions || []).length === 0 ? (
                            <tr>
                              <td colSpan={5} className="py-8 text-center text-gray-400">
                                ยังไม่พบประวัติการทำรายการที่บันทึกใน ApiAuditLog บนเครื่องนี้
                              </td>
                            </tr>
                          ) : (
                            (forensic.actions || []).map(act => (
                              <tr key={act.id} className="hover:bg-gray-50/70">
                                <td className="px-3 py-2 font-mono text-[11px] text-gray-600 whitespace-nowrap">
                                  {formatThaiDate(act.createdAt, true)}
                                </td>
                                <td className="px-3 py-2">
                                  <div className="font-semibold text-gray-900">
                                    {act.actorDisplayName || act.actorUsername || `User #${act.actorUserId}`}
                                  </div>
                                  {act.isAccessAs && (
                                    <span className="inline-block mt-0.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                                      Access-As แทน: {act.effectiveDisplayName || act.effectiveUsername || `#${act.effectiveUserId}`}
                                    </span>
                                  )}
                                </td>
                                <td className="px-3 py-2">
                                  <div className="font-semibold text-gray-800">{act.actionLabel}</div>
                                  <div className="text-[10px] font-mono text-gray-400 truncate max-w-md">
                                    {act.method} {act.path}
                                  </div>
                                </td>
                                <td className="px-3 py-2 text-center">
                                  <span
                                    className={`px-2 py-0.5 rounded font-mono text-[10px] font-bold ${
                                      act.statusCode >= 500
                                        ? 'bg-red-100 text-red-700'
                                        : act.statusCode >= 400
                                          ? 'bg-amber-100 text-amber-800'
                                          : 'bg-emerald-100 text-emerald-700'
                                    }`}
                                  >
                                    {act.statusCode}
                                  </span>
                                </td>
                                <td className="px-3 py-2 text-right font-mono text-[11px] text-gray-500 whitespace-nowrap">
                                  {act.ipAddress || '—'}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
