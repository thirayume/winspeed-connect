import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { unsavedMessage } from '../../utils/unsaved-changes';
import { appConfirm } from '../ui/AppAlert';
import {ThaiDatePicker} from '../ui/ThaiDatePicker';
import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Search,
  ArrowUp,
  ArrowDown,
  ChevronsUp,
  ChevronsDown,
  RotateCcw,
  Save,
  CheckCircle2,
  AlertCircle,
  Eye,
  EyeOff,
  SlidersHorizontal,
  FileSpreadsheet,
  ListOrdered,
  Shield,
  Lock,
  Printer,
} from 'lucide-react';
import { formatIsoStampLabel } from '../../utils/isoStamp';
import {
  fetchReportCatalogConfig,
  saveReportCatalogConfig,
  fetchReportAccessRules,
  saveReportAccessRules,
  type ReportCatalogConfigItem,
  type ReportAccessMode,
  type CostlistPositionDirectoryItem,
} from '../../services/api';

interface AdminReportCatalogModalProps {
  isOpen: boolean;
  embedded?: boolean;
  onClose?: () => void;
  onCatalogUpdated?: () => void;
}

const CATEGORY_NAMES: Record<string, string> = {
  all: 'ทั้งหมด',
  sales: 'งานขาย',
  logistics: 'คลัง/เอกสาร',
  weighing: 'การชั่ง',
  rebate: 'รีเบท',
  finance: 'การเงิน/บัญชี',
  accounting: 'ต้นทุน/บัญชี',
  audit: 'ตรวจสอบ/Audit',
  ops: 'ปฏิบัติการ',
  general: 'ทั่วไป'
};

const SOURCE_GROUP_META: Array<{ key: string; label: string }> = [
  { key: 'sales-trip', label: 'หน้าขาย & Sale Trip' },
  { key: 'quotation', label: 'หน้าใบเสนอราคา' },
  { key: 'warehouse-scale', label: 'คลังสินค้า & ตราชั่ง' },
  { key: 'giveaway', label: 'ของแถม / คลัง' },
  { key: 'budget', label: 'งบประมาณ (Budget Plan)' },
  { key: 'accounting-rebate', label: 'บัญชี & รีเบท' },
  { key: 'native-winspeed', label: 'เอกสาร WinSpeed Native' },
  { key: 'admin', label: 'ผู้ดูแลระบบ' },
];

const SOURCE_GROUP_LABEL_BY_KEY: Record<string, string> = Object.fromEntries(
  SOURCE_GROUP_META.map(g => [g.key, g.label]),
);

const isPrintFormItem = (item: ReportCatalogConfigItem): boolean =>
  Boolean(item.isPrintForm || item.hideFromReportCenter);

const resolveSourceGroupKey = (item: ReportCatalogConfigItem): string =>
  item.sourceGroup || 'other';

const resolveSourcePageLabel = (item: ReportCatalogConfigItem): string =>
  item.sourcePageLabel || SOURCE_GROUP_LABEL_BY_KEY[resolveSourceGroupKey(item)] || 'เอกสารพิมพ์อื่น ๆ';

const FALLBACK_ROLES: Array<{ code: string; name: string }> = [
  { code: 'ADMIN', name: 'ผู้ดูแลระบบ (ADMIN)' },
  { code: 'C_LEVEL', name: 'ผู้บริหาร (C_LEVEL)' },
  { code: 'MANAGER', name: 'ผู้จัดการ (MANAGER)' },
  { code: 'ACCOUNTING', name: 'บัญชี (ACCOUNTING)' },
  { code: 'APPROVER', name: 'ผู้อนุมัติ (APPROVER)' },
  { code: 'SALES', name: 'พนักงานขาย (SALES)' },
  { code: 'COUNTER_SALES', name: 'เคาน์เตอร์เซลล์ (COUNTER_SALES)' },
  { code: 'WAREHOUSE', name: 'คลังสินค้า (WAREHOUSE)' },
  { code: 'WEIGHBRIDGE', name: 'ตาชั่ง (WEIGHBRIDGE)' },
];

type AccessRuleEntry = {
  accessMode: ReportAccessMode;
  allowedRoles: string[];
  allowedPositions: string[];
};

const DEFAULT_RULE: AccessRuleEntry = {
  accessMode: 'DEFAULT',
  allowedRoles: [],
  allowedPositions: [],
};

export const AdminReportCatalogModal: React.FC<AdminReportCatalogModalProps> = ({
  isOpen,
  embedded = false,
  onClose = () => {},
  onCatalogUpdated = () => {},
}) => {
  const [items, setItems] = useState<ReportCatalogConfigItem[]>([]);
  const [defaultOrder, setDefaultOrder] = useState<string[]>([]);
  const [baseline, setBaseline] = useState('');
  const signature = (rows: ReportCatalogConfigItem[]) => JSON.stringify(rows.map(r => [r.key, r.enabled, r.isoStamp]));
  const dirty = Boolean(baseline && baseline !== signature(items));
  useUnsavedChanges(isOpen && dirty);
  const requestClose = async () => { if (!saving && (!dirty || await appConfirm(unsavedMessage))) onClose(); };
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [activeTab, setActiveTab] = useState<'report_center' | 'print_forms'>('report_center');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [selectedSourceGroup, setSelectedSourceGroup] = useState('all');

  // Per-Report Access Policy state
  const [accessRules, setAccessRules] = useState<Record<string, AccessRuleEntry>>({});
  const [roleOptions, setRoleOptions] = useState<Array<{ code: string; name: string }>>(FALLBACK_ROLES);
  const [positionOptions, setPositionOptions] = useState<CostlistPositionDirectoryItem[]>([]);
  const [costlistPositionsCount, setCostlistPositionsCount] = useState<number | null>(null);
  const [editingAccessKey, setEditingAccessKey] = useState<string | null>(null);
  const [accessDraft, setAccessDraft] = useState<AccessRuleEntry>(DEFAULT_RULE);
  const [accessPosSearch, setAccessPosSearch] = useState('');
  const [accessSaving, setAccessSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    loadCatalog();
  }, [isOpen]);

  async function loadCatalog() {
    setLoading(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const [res, rulesRes] = await Promise.all([
        fetchReportCatalogConfig(),
        fetchReportAccessRules().catch(() => null),
      ]);
      setItems(res.reports || []);
      setDefaultOrder(Array.isArray(res.defaultOrder) ? res.defaultOrder : []);
      setBaseline(signature(res.reports || []));

      if (rulesRes) {
        const normalized: Record<string, AccessRuleEntry> = {};
        if (Array.isArray(rulesRes.reports)) {
          for (const r of rulesRes.reports) {
            normalized[r.key] = {
              accessMode: r.accessMode || 'DEFAULT',
              allowedRoles: Array.isArray(r.allowedRoles) ? r.allowedRoles : [],
              allowedPositions: Array.isArray(r.allowedPositions) ? r.allowedPositions : [],
            };
          }
        } else if (Array.isArray(rulesRes.rules)) {
          for (const r of rulesRes.rules) {
            normalized[r.reportKey] = {
              accessMode: r.accessMode || 'DEFAULT',
              allowedRoles: Array.isArray(r.allowedRoles) ? r.allowedRoles : [],
              allowedPositions: Array.isArray(r.allowedPositions) ? r.allowedPositions : [],
            };
          }
        } else if (rulesRes.rules && typeof rulesRes.rules === 'object') {
          for (const [k, v] of Object.entries(rulesRes.rules)) {
            normalized[k] = {
              accessMode: v?.accessMode || 'DEFAULT',
              allowedRoles: Array.isArray(v?.allowedRoles) ? v.allowedRoles : [],
              allowedPositions: Array.isArray(v?.allowedPositions) ? v.allowedPositions : [],
            };
          }
        }
        setAccessRules(normalized);
        if (Array.isArray(rulesRes.availableRoles) && rulesRes.availableRoles.length > 0) {
          setRoleOptions(rulesRes.availableRoles.map(r => ({ code: r.roleCode, name: r.roleName || r.roleCode })));
        } else if (Array.isArray(rulesRes.roles) && rulesRes.roles.length > 0) {
          setRoleOptions(rulesRes.roles);
        }
        if (Array.isArray(rulesRes.availablePositions)) {
          setPositionOptions(rulesRes.availablePositions);
        } else if (Array.isArray(rulesRes.positions)) {
          setPositionOptions(rulesRes.positions);
        }
        if (Array.isArray(rulesRes.costlistAllowedPositions)) {
          setCostlistPositionsCount(rulesRes.costlistAllowedPositions.length);
        }
      }
    } catch (err: any) {
      console.error('Failed to load report catalog config:', err);
      setError(err?.message || 'ไม่สามารถโหลดข้อมูลแคตตาล็อกรายงานได้');
    } finally {
      setLoading(false);
    }
  }

  const getRuleForKey = (key: string): AccessRuleEntry => {
    if (key === 'costlist_sheet') {
      return { accessMode: 'COSTLIST_POLICY', allowedRoles: [], allowedPositions: [] };
    }
    return accessRules[key] || DEFAULT_RULE;
  };

  const openAccessEditor = (key: string) => {
    const cur = getRuleForKey(key);
    setEditingAccessKey(key);
    setAccessDraft({
      accessMode: cur.accessMode,
      allowedRoles: [...cur.allowedRoles],
      allowedPositions: [...cur.allowedPositions],
    });
    setAccessPosSearch('');
  };

  const handleSaveAccessRule = async () => {
    if (!editingAccessKey || accessSaving) return;
    if (accessDraft.accessMode === 'RESTRICTED' && accessDraft.allowedRoles.length === 0 && accessDraft.allowedPositions.length === 0) {
      setError('กรุณาเลือกอย่างน้อย 1 บทบาท (Role) หรือ 1 ตำแหน่ง (Org Position) สำหรับโหมดกำหนดสิทธิ์เฉพาะ');
      return;
    }
    setAccessSaving(true);
    setError(null);
    try {
      await saveReportAccessRules({
        reportKey: editingAccessKey,
        accessMode: accessDraft.accessMode,
        allowedRoles: accessDraft.accessMode === 'RESTRICTED' ? accessDraft.allowedRoles : [],
        allowedPositions: accessDraft.accessMode === 'RESTRICTED' ? accessDraft.allowedPositions : [],
      });
      setAccessRules(prev => ({
        ...prev,
        [editingAccessKey]: {
          accessMode: accessDraft.accessMode,
          allowedRoles: accessDraft.accessMode === 'RESTRICTED' ? [...accessDraft.allowedRoles] : [],
          allowedPositions: accessDraft.accessMode === 'RESTRICTED' ? [...accessDraft.allowedPositions] : [],
        },
      }));
      setEditingAccessKey(null);
      setSuccessMsg(`บันทึกสิทธิ์การเข้าถึงรายงาน ${editingAccessKey} เรียบร้อยแล้ว`);
      onCatalogUpdated();
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err?.message || 'บันทึกสิทธิ์การเข้าถึงรายงานไม่สำเร็จ');
    } finally {
      setAccessSaving(false);
    }
  };

  // Move item in array (scoped to Report Center items so hidden print forms don't block reordering)
  const moveItem = (index: number, direction: 'up' | 'down' | 'top' | 'bottom') => {
    setItems(prev => {
      const next = [...prev];
      const rcIndices = next.reduce<number[]>((acc, it, idx) => {
        if (!isPrintFormItem(it)) acc.push(idx);
        return acc;
      }, []);
      const pos = rcIndices.indexOf(index);
      if (pos === -1) return prev;

      if (direction === 'top' && pos > 0) {
        const target = rcIndices[0];
        const [moved] = next.splice(index, 1);
        next.splice(target, 0, moved);
      } else if (direction === 'bottom' && pos < rcIndices.length - 1) {
        const target = rcIndices[rcIndices.length - 1];
        const [moved] = next.splice(index, 1);
        next.splice(target, 0, moved);
      } else if (direction === 'up' && pos > 0) {
        const prevIdx = rcIndices[pos - 1];
        const temp = next[prevIdx];
        next[prevIdx] = next[index];
        next[index] = temp;
      } else if (direction === 'down' && pos < rcIndices.length - 1) {
        const nextIdx = rcIndices[pos + 1];
        const temp = next[nextIdx];
        next[nextIdx] = next[index];
        next[index] = temp;
      }
      return next;
    });
  };

  // Toggle visibility of item
  const toggleVisibility = (key: string) => {
    setItems(prev =>
      prev.map(item =>
        item.key === key ? { ...item, enabled: !item.enabled } : item
      )
    );
  };

  // Reset to recommended default order
  const handleReset = async () => {
    if (!await appConfirm('ต้องการรีเซ็ตลำดับรายงานและเปิดการแสดงผลทั้งหมดเป็นค่าเริ่มต้นใช่หรือไม่?')) return;
    setItems(prev =>
      [...prev]
        .sort((a, b) => {
          const ia = defaultOrder.indexOf(a.key);
          const ib = defaultOrder.indexOf(b.key);
          const ra = ia >= 0 ? ia : 9999;
          const rb = ib >= 0 ? ib : 9999;
          return ra !== rb ? ra - rb : a.title.localeCompare(b.title, 'th');
        })
        .map((i, idx) => ({ ...i, enabled: true, orderIndex: idx }))
    );
  };

  // Save changes to backend
  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const order = items.map(i => i.key);
      const visibility: Record<string, boolean> = {};
      items.forEach(i => {
        visibility[i.key] = i.enabled;
      });

      const isoStamps = Object.fromEntries(items.map(i=>[i.key,i.isoStamp?.code.trim() ? i.isoStamp : null]));
      await saveReportCatalogConfig({ order, visibility, isoStamps });
      setSuccessMsg('บันทึกการตั้งค่าแค็ตตาล็อกรายงานและรหัส ISO เรียบร้อยแล้ว');
      setBaseline(signature(items));
      onCatalogUpdated();
      setTimeout(() => {
        setSuccessMsg(null);
      }, 3000);
    } catch (err: any) {
      console.error('Failed to save report catalog config:', err);
      setError(err?.message || 'บันทึกไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  const reportCenterItems = useMemo(() => items.filter(i => !isPrintFormItem(i)), [items]);
  const printFormItems = useMemo(() => items.filter(isPrintFormItem), [items]);

  const normalizedQuery = searchTerm.trim().toLowerCase();

  const matchesSearch = (item: ReportCatalogConfigItem) => {
    if (!normalizedQuery) return true;
    return (
      item.title.toLowerCase().includes(normalizedQuery) ||
      item.key.toLowerCase().includes(normalizedQuery) ||
      resolveSourcePageLabel(item).toLowerCase().includes(normalizedQuery) ||
      (item.isoStamp?.code || '').toLowerCase().includes(normalizedQuery)
    );
  };

  // Report Center match counts & display indices
  const reportCenterMatchCount = useMemo(
    () => reportCenterItems.filter(matchesSearch).length,
    [reportCenterItems, normalizedQuery],
  );
  const printFormMatchCount = useMemo(
    () => printFormItems.filter(matchesSearch).length,
    [printFormItems, normalizedQuery],
  );

  // Ordered Report Center display list with positions within Report Center
  const reportCenterDisplayRows = useMemo(() => {
    const rows: Array<{ item: ReportCatalogConfigItem; itemIndex: number; rcPosition: number }> = [];
    let rcPosition = 0;
    items.forEach((item, itemIndex) => {
      if (isPrintFormItem(item)) return;
      const currentRcPos = rcPosition++;
      const matchCat =
        selectedCategory === 'all' || (item.category || 'general') === selectedCategory;
      if (matchesSearch(item) && matchCat) {
        rows.push({ item, itemIndex, rcPosition: currentRcPos });
      }
    });
    return rows;
  }, [items, normalizedQuery, selectedCategory]);

  // Source groups for Print Forms tab (canonical order + any dynamic fallback groups)
  const sourceGroupTabs = useMemo(() => {
    const counts = new Map<string, { key: string; label: string; count: number }>();
    for (const meta of SOURCE_GROUP_META) {
      counts.set(meta.key, { key: meta.key, label: meta.label, count: 0 });
    }
    for (const item of printFormItems) {
      if (!matchesSearch(item)) continue;
      const gKey = resolveSourceGroupKey(item);
      const existing = counts.get(gKey);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(gKey, { key: gKey, label: resolveSourcePageLabel(item), count: 1 });
      }
    }
    return Array.from(counts.values()).filter(g => g.count > 0);
  }, [printFormItems, normalizedQuery]);

  // Grouped Print Form sections
  const groupedPrintFormSections = useMemo(() => {
    const buckets = new Map<string, { key: string; label: string; items: ReportCatalogConfigItem[] }>();
    for (const meta of SOURCE_GROUP_META) {
      buckets.set(meta.key, { key: meta.key, label: meta.label, items: [] });
    }
    for (const item of printFormItems) {
      if (!matchesSearch(item)) continue;
      const gKey = resolveSourceGroupKey(item);
      if (selectedSourceGroup !== 'all' && gKey !== selectedSourceGroup) continue;
      const existing = buckets.get(gKey);
      if (existing) {
        existing.items.push(item);
      } else {
        buckets.set(gKey, { key: gKey, label: resolveSourcePageLabel(item), items: [item] });
      }
    }
    return Array.from(buckets.values()).filter(sec => sec.items.length > 0);
  }, [printFormItems, normalizedQuery, selectedSourceGroup]);

  const enabledCount = useMemo(() => reportCenterItems.filter(i => i.enabled).length, [reportCenterItems]);
  const disabledCount = reportCenterItems.length - enabledCount;
  const printFormsConfiguredCount = useMemo(
    () => printFormItems.filter(i => Boolean(i.isoStamp?.code?.trim())).length,
    [printFormItems],
  );

  if (!isOpen) return null;

  const editingItem = editingAccessKey ? items.find(i => i.key === editingAccessKey) : null;
  const filteredAccessPositions = positionOptions.filter(p => {
    const q = accessPosSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      p.positionCode.toLowerCase().includes(q) ||
      p.positionName.toLowerCase().includes(q) ||
      (p.orgUnit || '').toLowerCase().includes(q)
    );
  });

  const panelBody = (
      <div inert={saving} className={embedded ? 'bg-white rounded-2xl border border-gray-200 shadow-xs w-full flex flex-col overflow-hidden' : 'bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-5xl max-h-[92vh] flex flex-col overflow-hidden animate-in zoom-in-95 duration-200'}>
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-200 bg-gradient-to-r from-blue-900 to-[#0C447C] text-white flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-xl bg-white/10 backdrop-blur-md">
              <SlidersHorizontal className="h-6 w-6 text-white" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-lg font-bold">จัดการสิทธิ์ &amp; แค็ตตาล็อกรายงาน (Report Catalog &amp; Access)</h2>
                <span className="text-[10px] bg-amber-400 text-amber-950 font-black px-2 py-0.5 rounded-full uppercase tracking-wider">
                  Admin Only
                </span>
              </div>
              <p className="text-xs text-blue-100/80 mt-0.5">
                จัดเรียงลำดับ เปิด/ปิดรายงาน และกำหนดสิทธิ์การเข้าถึงแยกรายรายงานตาม Role / ตำแหน่ง (มีผลทันที)
              </p>
            </div>
          </div>
          {!embedded && (
            <button
              onClick={requestClose}
              className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/10 transition-colors"
            >
              <X size={20} />
            </button>
          )}
        </div>

        {/* Segmented Tab Switcher + Toolbar & Stats Bar */}
        <div className="px-4 pt-3 pb-3 border-b border-gray-200 bg-gray-50 flex flex-col gap-3 shrink-0">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex items-center bg-gray-200/80 p-1 rounded-xl gap-1" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'report_center'}
                data-testid="catalog-tab-report-center"
                onClick={() => setActiveTab('report_center')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  activeTab === 'report_center'
                    ? 'bg-white text-[#0C447C] shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <FileSpreadsheet size={14} />
                <span>รายงานในคลังรายงาน</span>
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                  activeTab === 'report_center' ? 'bg-blue-50 text-[#0C447C]' : 'bg-gray-300/60 text-gray-700'
                }`}>
                  {reportCenterMatchCount}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'print_forms'}
                data-testid="catalog-tab-print-forms"
                onClick={() => setActiveTab('print_forms')}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                  activeTab === 'print_forms'
                    ? 'bg-white text-[#0C447C] shadow-xs'
                    : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                <Printer size={14} />
                <span>แบบฟอร์มเอกสารพิมพ์กระดาษ</span>
                <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-mono ${
                  activeTab === 'print_forms' ? 'bg-blue-50 text-[#0C447C]' : 'bg-gray-300/60 text-gray-700'
                }`}>
                  {printFormMatchCount}
                </span>
              </button>
            </div>

            {activeTab === 'report_center' ? (
              <div className="flex items-center gap-2.5 text-xs font-medium">
                <span className="text-gray-500">
                  คลังรายงาน: <b className="text-gray-900">{reportCenterItems.length}</b>
                </span>
                <span className="text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md border border-emerald-200">
                  เปิด: <b>{enabledCount}</b>
                </span>
                <span className="text-rose-700 bg-rose-50 px-2 py-0.5 rounded-md border border-rose-200">
                  ปิด: <b>{disabledCount}</b>
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2.5 text-xs font-medium">
                <span className="text-gray-500">
                  แบบฟอร์มทั้งหมด: <b className="text-gray-900">{printFormItems.length}</b>
                </span>
                <span className="text-blue-800 bg-blue-50 px-2 py-0.5 rounded-md border border-blue-200">
                  ตั้งค่ารหัส ISO แล้ว: <b>{printFormsConfiguredCount}/{printFormItems.length}</b>
                </span>
              </div>
            )}
          </div>

          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-1">
              <div className="relative flex-1 sm:max-w-xs">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={15} />
                <input
                  type="text"
                  placeholder="ค้นหารายงาน, คีย์, แหล่งที่มา หรือรหัส ISO..."
                  value={searchTerm}
                  onChange={e => setSearchTerm(e.target.value)}
                  className="w-full pl-9 pr-3 py-1.5 text-xs bg-white border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                />
              </div>
              {activeTab === 'report_center' && (
                <select
                  value={selectedCategory}
                  onChange={e => setSelectedCategory(e.target.value)}
                  className="text-xs bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
                >
                  {Object.entries(CATEGORY_NAMES).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              )}
            </div>
          </div>

          {activeTab === 'print_forms' && sourceGroupTabs.length > 0 && (
            <div className="flex items-center gap-1.5 flex-wrap">
              <button
                type="button"
                onClick={() => setSelectedSourceGroup('all')}
                className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer ${
                  selectedSourceGroup === 'all'
                    ? 'bg-[#0C447C] text-white border-[#0C447C]'
                    : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-100'
                }`}
              >
                ทุกหน้า ({printFormMatchCount})
              </button>
              {sourceGroupTabs.map(group => (
                <button
                  key={group.key}
                  type="button"
                  onClick={() => setSelectedSourceGroup(group.key)}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors cursor-pointer ${
                    selectedSourceGroup === group.key
                      ? 'bg-[#0C447C] text-white border-[#0C447C]'
                      : 'bg-white text-gray-600 border-gray-200 hover:bg-gray-100'
                  }`}
                >
                  {group.label} ({group.count})
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Status Alerts */}
        {error && (
          <div className="mx-6 mt-3 p-3 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center gap-2">
            <AlertCircle size={16} className="shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {successMsg && (
          <div className="mx-6 mt-3 p-3 bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs rounded-xl flex items-center gap-2">
            <CheckCircle2 size={16} className="shrink-0" />
            <span>{successMsg}</span>
          </div>
        )}

        {/* Content Table / List */}
        <div className="flex-1 overflow-y-auto p-4 space-y-2">
          {loading ? (
            <div className="py-20 text-center text-gray-400 text-sm">กำลังโหลดข้อมูลแคตตาล็อกรายงาน...</div>
          ) : activeTab === 'report_center' ? (
            reportCenterDisplayRows.length === 0 ? (
              <div className="py-20 text-center text-gray-400 text-sm">ไม่พบรายงานที่ตรงกับคำค้นหา</div>
            ) : (
              reportCenterDisplayRows.map(({ item, itemIndex, rcPosition }) => {
                const isFirst = rcPosition === 0;
                const isLast = rcPosition === reportCenterItems.length - 1;

                return (
                  <div
                    key={item.key}
                    className={`flex items-center justify-between p-3 rounded-xl border transition-all ${
                      item.enabled
                        ? 'bg-white border-gray-200 hover:border-blue-300 shadow-2xs'
                        : 'bg-gray-50 border-gray-200 opacity-60'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1 mr-3">
                      {/* Index Badge */}
                      <div className="h-7 w-7 rounded-lg bg-blue-50 text-[#0C447C] font-mono text-xs font-bold flex items-center justify-center shrink-0 border border-blue-100">
                        {rcPosition + 1}
                      </div>

                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-gray-900 truncate">
                          {item.title}
                        </span>
                        {!item.available && (
                          <span className="text-[10px] bg-gray-200 text-gray-600 px-1.5 py-0.5 rounded font-medium">
                            ยังไม่มี native code
                          </span>
                        )}
                        <span className="text-[10px] bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded font-mono">
                          {CATEGORY_NAMES[item.category] || item.category}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 flex-wrap mt-1">
                        <span className="text-[11px] text-gray-400 font-mono truncate">{item.key}</span>
                        {(() => {
                          const rule = getRuleForKey(item.key);
                          if (item.key === 'costlist_sheet' || rule.accessMode === 'COSTLIST_POLICY') {
                            return (
                              <span
                                className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200"
                                title="ผูกกับสิทธิ์ตำแหน่ง Costlist ที่ App Settings → ขาย · ราคา · เครดิต"
                              >
                                <Lock size={10} />
                                ผูกสิทธิ์ตำแหน่ง Costlist{costlistPositionsCount != null ? ` (${costlistPositionsCount} ตำแหน่ง)` : ''}
                              </span>
                            );
                          }
                          if (rule.accessMode === 'RESTRICTED') {
                            return (
                              <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200">
                                <Shield size={10} />
                                กำหนดเฉพาะ: {rule.allowedRoles.length} Role / {rule.allowedPositions.length} ตำแหน่ง
                              </span>
                            );
                          }
                          return (
                            <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                              ค่าเริ่มต้น
                            </span>
                          );
                        })()}
                      </div>
                    </div>
                  </div>

                  {/* Right side controls */}
                  <div className="flex items-center gap-2 shrink-0 flex-wrap justify-end">
                    {/* Access Policy Button */}
                    <button
                      type="button"
                      onClick={() => openAccessEditor(item.key)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                        item.key === 'costlist_sheet'
                          ? 'bg-rose-50/70 text-rose-800 border-rose-200 hover:bg-rose-100'
                          : getRuleForKey(item.key).accessMode === 'RESTRICTED'
                            ? 'bg-indigo-50 text-indigo-800 border-indigo-200 hover:bg-indigo-100'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <Shield size={13} />
                      <span>ตั้งค่าสิทธิ์</span>
                    </button>
                    {/* Move buttons */}
                    <div className="flex items-center bg-gray-100 rounded-lg p-0.5 border border-gray-200">
                      <button
                        type="button"
                        onClick={() => moveItem(itemIndex, 'top')}
                        disabled={isFirst}
                        title="ย้ายไปบนสุด"
                        className="p-1 text-gray-600 hover:text-[#0C447C] hover:bg-white rounded disabled:opacity-30 disabled:hover:bg-transparent"
                      >
                        <ChevronsUp size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(itemIndex, 'up')}
                        disabled={isFirst}
                        title="ย้ายขึ้น 1 ลำดับ"
                        className="p-1 text-gray-600 hover:text-[#0C447C] hover:bg-white rounded disabled:opacity-30 disabled:hover:bg-transparent"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(itemIndex, 'down')}
                        disabled={isLast}
                        title="ย้ายลง 1 ลำดับ"
                        className="p-1 text-gray-600 hover:text-[#0C447C] hover:bg-white rounded disabled:opacity-30 disabled:hover:bg-transparent"
                      >
                        <ArrowDown size={14} />
                      </button>
                      <button
                        type="button"
                        onClick={() => moveItem(itemIndex, 'bottom')}
                        disabled={isLast}
                        title="ย้ายไปล่างสุด"
                        className="p-1 text-gray-600 hover:text-[#0C447C] hover:bg-white rounded disabled:opacity-30 disabled:hover:bg-transparent"
                      >
                        <ChevronsDown size={14} />
                      </button>
                    </div>

                    {/* ISO control is per report, independent of the shared print template. */}
                    <div className="flex flex-col gap-1 w-44">
                      <input aria-label={`ISO code ${item.key}`} placeholder="ISO เช่น FM-SA-006" maxLength={60} value={item.isoStamp?.code || ''}
                        onChange={e=>setItems(rows=>rows.map(r=>r.key===item.key?{...r,isoStamp:{...(r.isoStamp || {code:'',revision:'',effectiveDate:''}),code:e.target.value}}:r))} className="border rounded px-2 py-1 text-xs" />
                      <input aria-label={`ISO revision ${item.key}`} placeholder="Revision เช่น 00" maxLength={30} value={item.isoStamp?.revision || ''}
                        onChange={e=>setItems(rows=>rows.map(r=>r.key===item.key?{...r,isoStamp:{...(r.isoStamp || {code:'',revision:'',effectiveDate:''}),revision:e.target.value}}:r))} className="border rounded px-2 py-1 text-xs" />
                      <ThaiDatePicker ariaLabel={`ISO effective date ${item.key}`} value={item.isoStamp?.effectiveDate || ''}
                        onChange={value=>setItems(rows=>rows.map(r=>r.key===item.key?{...r,isoStamp:{...(r.isoStamp || {code:'',revision:'',effectiveDate:''}),effectiveDate:value}}:r))} className="border rounded px-2 py-1 text-xs w-full" />
                    </div>
                    {/* Enable / Disable toggle switch */}
                    <button
                      type="button"
                      onClick={() => toggleVisibility(item.key)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-all border ${
                        item.enabled
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                          : 'bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100'
                      }`}
                    >
                      {item.enabled ? (
                        <>
                          <Eye size={13} />
                          <span>เปิดใช้งาน</span>
                        </>
                      ) : (
                        <>
                          <EyeOff size={13} />
                          <span>ปิดการแสดงผล</span>
                        </>
                      )}
                    </button>
                  </div>
                  </div>
                );
              })
            )
          ) : groupedPrintFormSections.length === 0 ? (
            <div className="py-20 text-center text-gray-400 text-sm">ไม่พบแบบฟอร์มเอกสารพิมพ์ที่ตรงกับคำค้นหา</div>
          ) : (
            <div className="space-y-4">
              {groupedPrintFormSections.map(section => (
                <div key={section.key} className="space-y-2">
                  <div className="flex items-center justify-between px-2 py-1 border-b border-gray-200">
                    <h3 className="text-xs font-bold text-[#0C447C] flex items-center gap-1.5">
                      <Printer size={13} />
                      <span>{section.label}</span>
                    </h3>
                    <span className="text-[11px] font-semibold text-gray-500">
                      {section.items.length} แบบฟอร์ม
                    </span>
                  </div>
                  {section.items.map(item => {
                    const formattedPreview = formatIsoStampLabel(item.isoStamp);
                    const sourceLabel = resolveSourcePageLabel(item);
                    return (
                      <div
                        key={item.key}
                        data-testid={`print-form-row-${item.key}`}
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-xl border bg-white border-gray-200 hover:border-blue-300 shadow-2xs transition-all"
                      >
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                          <div className="h-8 w-8 rounded-lg bg-slate-100 text-[#0C447C] flex items-center justify-center shrink-0 border border-slate-200 mt-0.5">
                            <Printer size={15} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="text-sm font-semibold text-gray-900">
                                {item.title}
                              </span>
                              <span className="text-[10px] font-semibold bg-blue-50 text-[#0C447C] border border-blue-200 px-2 py-0.5 rounded-full">
                                แหล่งที่มา: {sourceLabel}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 flex-wrap mt-1">
                              <span className="text-[11px] text-gray-400 font-mono">{item.key}</span>
                              {formattedPreview ? (
                                <span className="text-[10px] font-mono font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded">
                                  แสดงบนเอกสาร: {formattedPreview}
                                </span>
                              ) : (
                                <span className="text-[10px] text-gray-400">
                                  ยังไม่กำหนดรหัส ISO (ไม่พิมพ์รหัสมุมล่างขวา)
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="flex flex-col gap-1 w-full sm:w-52 shrink-0">
                          <input
                            aria-label={`ISO code ${item.key}`}
                            placeholder="ISO เช่น FM-WH-018"
                            maxLength={60}
                            value={item.isoStamp?.code || ''}
                            onChange={e =>
                              setItems(rows =>
                                rows.map(r =>
                                  r.key === item.key
                                    ? {
                                        ...r,
                                        isoStamp: {
                                          ...(r.isoStamp || { code: '', revision: '', effectiveDate: '' }),
                                          code: e.target.value,
                                        },
                                      }
                                    : r,
                                ),
                              )
                            }
                            className="border rounded px-2 py-1 text-xs"
                          />
                          <input
                            aria-label={`ISO revision ${item.key}`}
                            placeholder="Revision เช่น 00"
                            maxLength={30}
                            value={item.isoStamp?.revision || ''}
                            onChange={e =>
                              setItems(rows =>
                                rows.map(r =>
                                  r.key === item.key
                                    ? {
                                        ...r,
                                        isoStamp: {
                                          ...(r.isoStamp || { code: '', revision: '', effectiveDate: '' }),
                                          revision: e.target.value,
                                        },
                                      }
                                    : r,
                                ),
                              )
                            }
                            className="border rounded px-2 py-1 text-xs"
                          />
                          <ThaiDatePicker
                            ariaLabel={`ISO effective date ${item.key}`}
                            value={item.isoStamp?.effectiveDate || ''}
                            onChange={value =>
                              setItems(rows =>
                                rows.map(r =>
                                  r.key === item.key
                                    ? {
                                        ...r,
                                        isoStamp: {
                                          ...(r.isoStamp || { code: '', revision: '', effectiveDate: '' }),
                                          effectiveDate: value,
                                        },
                                      }
                                    : r,
                                ),
                              )
                            }
                            className="border rounded px-2 py-1 text-xs w-full"
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-200 bg-gray-50 flex flex-col sm:flex-row items-center justify-between gap-3 shrink-0">
          <button
            type="button"
            onClick={handleReset}
            disabled={saving || loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-gray-600 hover:text-gray-900 hover:bg-gray-200/80 rounded-lg transition-colors"
          >
            <RotateCcw size={14} />
            <span>รีเซ็ตเป็นค่าเริ่มต้น</span>
          </button>

          <div className="flex items-center gap-2">
            {!embedded && (
              <button
                type="button"
                onClick={requestClose}
                disabled={saving}
                className="px-4 py-2 text-xs font-semibold text-gray-600 hover:bg-gray-200 rounded-lg transition-colors"
              >
                ยกเลิก
              </button>
            )}
            <button
              type="button"
              onClick={handleSave}
              disabled={saving || loading}
              className="inline-flex items-center gap-2 px-5 py-2 text-xs font-bold text-white bg-[#0C447C] hover:bg-[#0a3866] rounded-lg transition-all shadow-sm disabled:opacity-50"
            >
              <Save size={14} />
              <span>{saving ? 'กำลังบันทึก...' : 'บันทึกการตั้งค่าทั้งหมด'}</span>
            </button>
          </div>
        </div>
      </div>
  );

  const accessModal = editingAccessKey && (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
      onClick={() => !accessSaving && setEditingAccessKey(null)}
    >
      <div
        className="bg-white rounded-2xl shadow-2xl border border-gray-200 w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        <div className="px-5 py-3.5 border-b border-gray-200 bg-slate-50 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-bold text-[#0C447C] flex items-center gap-2">
              <Shield size={16} />
              ตั้งค่าสิทธิ์การเข้าถึงรายงาน
            </h3>
            <p className="text-xs text-gray-600 mt-0.5">
              {editingItem?.title || editingAccessKey} <span className="font-mono text-gray-400">({editingAccessKey})</span>
            </p>
          </div>
          <button
            type="button"
            disabled={accessSaving}
            onClick={() => setEditingAccessKey(null)}
            className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-200"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3 text-blue-950 font-medium">
            เงื่อนไข OR: ตรง Role <strong>หรือ</strong> ตรงตำแหน่ง = เข้าดูได้ · <strong>ADMIN เข้าดูได้เสมอ</strong>
          </div>

          {editingAccessKey === 'costlist_sheet' ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-rose-950 space-y-1.5">
              <div className="font-bold flex items-center gap-1.5 text-rose-900">
                <Lock size={15} /> ผูกสิทธิ์ตำแหน่ง Costlist (COSTLIST_POLICY)
              </div>
              <p className="leading-relaxed">
                รายงานตารางราคาทุน (<code>costlist_sheet</code>) ถูกล็อกให้ใช้กติกาตำแหน่ง Costlist ชุดเดียวกันทั้งระบบ
                กรุณาปรับรายชื่อตำแหน่งที่อนุญาตได้ที่ <strong>App Settings → ขาย · ราคา · เครดิต → ตำแหน่งที่มีสิทธิ์เข้าถึงตารางราคาทุน (Costlist)</strong>
              </p>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => setAccessDraft(d => ({ ...d, accessMode: 'DEFAULT' }))}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    accessDraft.accessMode === 'DEFAULT'
                      ? 'border-[#0C447C] bg-blue-50/60 ring-1 ring-[#0C447C]'
                      : 'border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <div className="font-bold text-gray-900">ค่าเริ่มต้น (Default)</div>
                  <div className="text-[11px] text-gray-500 mt-0.5">
                    ค่าเริ่มต้นระบบ (บทบาท SALES เห็นตารางราคาขายและรายงานสรุปยอดขายฯ เฉพาะข้อมูลตนเอง; บทบาทอื่นเข้าถึงได้ตามผังองค์กร)
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setAccessDraft(d => ({ ...d, accessMode: 'RESTRICTED' }))}
                  className={`p-3 rounded-xl border text-left transition-all cursor-pointer ${
                    accessDraft.accessMode === 'RESTRICTED'
                      ? 'border-indigo-600 bg-indigo-50/60 ring-1 ring-indigo-600'
                      : 'border-gray-200 hover:bg-gray-50'
                  }`}
                >
                  <div className="font-bold text-indigo-950">กำหนดสิทธิ์เฉพาะ (Restricted)</div>
                  <div className="text-[11px] text-gray-500 mt-0.5">
                    อนุญาตเฉพาะบทบาท (Role) และ/หรือ ตำแหน่ง (Org Position) ที่เลือกด้านล่าง
                  </div>
                </button>
              </div>

              {accessDraft.accessMode === 'RESTRICTED' && (
                <div className="space-y-4">
                  {/* Roles picker */}
                  <div className="space-y-2">
                    <div className="font-bold text-gray-800">
                      บทบาทที่อนุญาต (Roles) — เลือกแล้ว {accessDraft.allowedRoles.length}
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {roleOptions.map(roleOpt => {
                        const checked = accessDraft.allowedRoles.includes(roleOpt.code);
                        return (
                          <label
                            key={roleOpt.code}
                            className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 cursor-pointer transition-colors ${
                              checked
                                ? 'bg-indigo-50 border-indigo-300 text-indigo-950 font-semibold'
                                : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setAccessDraft(d => ({
                                  ...d,
                                  allowedRoles: checked
                                    ? d.allowedRoles.filter(c => c !== roleOpt.code)
                                    : [...d.allowedRoles, roleOpt.code],
                                }))
                              }
                              className="accent-indigo-700 rounded"
                            />
                            <span className="truncate">{roleOpt.name || roleOpt.code}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  {/* Org Positions picker */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="font-bold text-gray-800">
                        ตำแหน่งในผังองค์กรที่อนุญาต (Org Positions) — เลือกแล้ว {accessDraft.allowedPositions.length}
                      </div>
                      <input
                        type="text"
                        value={accessPosSearch}
                        onChange={e => setAccessPosSearch(e.target.value)}
                        placeholder="ค้นหาตำแหน่ง..."
                        className="border border-gray-200 rounded-lg px-2.5 py-1 text-xs w-44"
                      />
                    </div>
                    <div className="max-h-52 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 gap-1.5 border border-gray-200 rounded-xl p-2.5 bg-slate-50/40">
                      {filteredAccessPositions.length === 0 ? (
                        <div className="col-span-full py-4 text-center text-gray-400">ไม่พบตำแหน่ง</div>
                      ) : (
                        filteredAccessPositions.map(pos => {
                          const checked = accessDraft.allowedPositions.includes(pos.positionCode);
                          return (
                            <label
                              key={pos.positionCode}
                              className={`flex items-start gap-2 rounded-lg border px-2.5 py-1.5 cursor-pointer transition-colors ${
                                checked
                                  ? 'bg-indigo-50 border-indigo-300 text-indigo-950'
                                  : 'bg-white border-gray-200 text-gray-700 hover:bg-gray-50'
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setAccessDraft(d => ({
                                    ...d,
                                    allowedPositions: checked
                                      ? d.allowedPositions.filter(c => c !== pos.positionCode)
                                      : [...d.allowedPositions, pos.positionCode],
                                  }))
                                }
                                className="mt-0.5 accent-indigo-700 rounded"
                              />
                              <div className="min-w-0">
                                <div className="font-semibold truncate">{pos.positionName}</div>
                                <div className="text-[10px] text-gray-400 font-mono">
                                  {pos.positionCode}{pos.orgUnit ? ` · ${pos.orgUnit}` : ''}
                                </div>
                              </div>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={accessSaving}
            onClick={() => setEditingAccessKey(null)}
            className="px-4 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-200 rounded-lg"
          >
            ปิด
          </button>
          {editingAccessKey !== 'costlist_sheet' && (
            <button
              type="button"
              disabled={accessSaving}
              onClick={handleSaveAccessRule}
              className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-bold text-white bg-[#0C447C] hover:bg-[#0a3866] rounded-lg disabled:opacity-50 cursor-pointer"
            >
              <Save size={14} />
              <span>{accessSaving ? 'กำลังบันทึก...' : 'บันทึกสิทธิ์รายงาน'}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );

  if (embedded) {
    return (
      <>
        {panelBody}
        {accessModal}
      </>
    );
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 animate-in fade-in duration-200">
      {panelBody}
      {accessModal}
    </div>
  );
};
