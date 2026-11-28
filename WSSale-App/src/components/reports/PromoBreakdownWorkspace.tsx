import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookmarkPlus,
  Calculator,
  Check,
  FileSpreadsheet,
  Gift,
  GripVertical,
  Plus,
  Printer,
  Save,
  Search,
  Trash2,
  UserPlus,
  X,
} from 'lucide-react';
import {
  exportBudget,
  fetchGiveawayItems,
  req,
} from '../../services/api';
import type { GiveawayItem } from '../../types';
import {
  beYear,
  compareBagFormulaLabels,
  computePromoBreakdownSummary,
  formatBagMasterLabel,
  formatReportNumber,
  formatThaiMoney,
  normalizePromoBreakdown,
  reorderList,
  sortPromoAllocations,
  type PromoBagTemplateItem,
  type PromoBreakdownBagItem,
  type PromoBreakdownConfig,
  type PromoBreakdownEventItem,
  type PromoCustomerTemplateItem,
} from '../../utils/budgetPlan';
import { PromoBreakdownPrintModal } from './PromoBreakdownPrintModal';
import { PromoTemplateManagerModal } from './PromoTemplateManagerModal';

interface PromoBreakdownWorkspaceProps {
  plan: any;
  allocations: { Region: string; Amount: number }[];
  canEdit: boolean;
  database?: string;
  onSaved: (updatedPlan: any) => void;
}

function makeClientId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function ExcelCellInput({
  value,
  disabled,
  allowDecimals = true,
  className = '',
  ariaLabel,
  onChange,
}: {
  value: number;
  disabled?: boolean;
  allowDecimals?: boolean;
  className?: string;
  ariaLabel?: string;
  onChange: (next: number) => void;
}) {
  const [focused, setFocused] = useState(false);
  const [draft, setDraft] = useState('');

  const displayText = focused ? draft : formatReportNumber(value, '-');

  const commit = (raw: string) => {
    const cleaned = raw.replace(/,/g, '').trim();
    if (!cleaned || cleaned === '-') {
      onChange(0);
      return;
    }
    const n = Number(cleaned);
    if (!Number.isFinite(n) || n < 0) {
      return;
    }
    const rounded = allowDecimals ? Math.round(n * 100) / 100 : Math.round(n * 10000) / 10000;
    onChange(rounded);
  };

  if (disabled) {
    return (
      <div className={`px-2 py-1 text-right tabular-nums text-xs ${value === 0 ? 'text-slate-400' : 'text-slate-800'} ${className}`}>
        {formatReportNumber(value, '-')}
      </div>
    );
  }

  return (
    <input
      type="text"
      inputMode="decimal"
      aria-label={ariaLabel}
      value={displayText}
      onFocus={e => {
        setFocused(true);
        setDraft(value === 0 ? '' : String(value));
        setTimeout(() => e.target.select(), 0);
      }}
      onChange={e => {
        const v = e.target.value;
        if (/^[0-9,]*\.?[0-9]*$/.test(v) || v === '') {
          setDraft(v);
        }
      }}
      onBlur={() => {
        commit(draft);
        setFocused(false);
      }}
      onKeyDown={e => {
        if (e.key === 'Enter') {
          (e.target as HTMLInputElement).blur();
        }
      }}
      placeholder="-"
      className={`w-full bg-transparent px-2 py-1 text-right tabular-nums text-xs rounded border border-transparent hover:border-slate-300 focus:border-[#0C447C] focus:bg-white focus:outline-none ${
        value === 0 && !focused ? 'text-slate-400' : 'text-slate-900 font-medium'
      } ${className}`}
    />
  );
}

export function PromoBreakdownWorkspace({
  plan,
  allocations,
  canEdit,
  database,
  onSaved,
}: PromoBreakdownWorkspaceProps) {
  const periodBe = beYear(Number(plan?.PeriodYear || 2569));
  const sortedAllocs = useMemo(
    () =>
      sortPromoAllocations(allocations || []).map(a => ({
        region: String(a.Region || ''),
        amount: Number(a.Amount || 0),
      })),
    [allocations],
  );
  const regions = useMemo(() => sortedAllocs.map(a => a.region), [sortedAllocs]);

  const [pb, setPb] = useState<PromoBreakdownConfig>(() =>
    normalizePromoBreakdown(plan?.document?.promoBreakdown, regions),
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [showPrint, setShowPrint] = useState(false);

  // Master Giveaway Bag Picker Modal
  const [bagPickerOpen, setBagPickerOpen] = useState(false);
  const [giveawayCatalog, setGiveawayCatalog] = useState<GiveawayItem[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogBrand, setCatalogBrand] = useState<string>('ทั้งหมด');
  const [catalogTypeFilter, setCatalogTypeFilter] = useState<'BAG' | 'ALL'>('BAG');
  const [catalogSearch, setCatalogSearch] = useState('');
  const [selectedGoodIds, setSelectedGoodIds] = useState<Set<number>>(new Set());

  // Multi-select Customer Sales Event Modal (1.3)
  const [eventModalOpen, setEventModalOpen] = useState(false);
  const [eventRegion, setEventRegion] = useState<string>(regions[0] || '');
  const [custQuery, setCustQuery] = useState('');
  const [custResults, setCustResults] = useState<Array<{ CustID: number; CustCode: string; CustName: string }>>([]);
  const [custLoading, setCustLoading] = useState(false);
  const [pendingCustomers, setPendingCustomers] = useState<
    Array<{ key: string; custId: number | null; custCode: string; custName: string; amount: string }>
  >([]);
  const [customCustName, setCustomCustName] = useState('');
  const [customCustAmount, setCustomCustAmount] = useState('');
  const [templateSaveName, setTemplateSaveName] = useState('');

  // Template Manager & Row Reordering
  const [templateModalMode, setTemplateModalMode] = useState<'BAG_SET' | 'CUSTOMER_SET' | null>(null);
  const [dragBagIdx, setDragBagIdx] = useState<number | null>(null);

  // Quick Value Calculator inputs
  const [calcOpen, setCalcOpen] = useState(false);
  const [bagRate, setBagRate] = useState('11');
  const [shirtRate, setShirtRate] = useState('37');

  useEffect(() => {
    setPb(normalizePromoBreakdown(plan?.document?.promoBreakdown, regions));
    setDirty(false);
    setError('');
    setNotice('');
  }, [plan?.PlanId, plan?.EditVersion, regions]);

  useEffect(() => {
    if (!regions.includes(eventRegion) && regions.length > 0) {
      setEventRegion(regions[0]);
    }
  }, [regions, eventRegion]);

  const summary = useMemo(
    () => computePromoBreakdownSummary(pb, sortedAllocs),
    [pb, sortedAllocs],
  );

  const isPlanClosed = Boolean(plan?.DeletedAt) || plan?.Status === 'CLOSED';
  const editable = canEdit && !isPlanClosed;

  const updatePb = (updater: (prev: PromoBreakdownConfig) => PromoBreakdownConfig) => {
    setPb(prev => updater(prev));
    setDirty(true);
    setError('');
    setNotice('');
  };

  const openBagPicker = async () => {
    setBagPickerOpen(true);
    setCatalogSearch('');
    setSelectedGoodIds(new Set());
    if (giveawayCatalog.length > 0) return;
    setCatalogLoading(true);
    try {
      const items = await fetchGiveawayItems();
      setGiveawayCatalog(Array.isArray(items) ? items : []);
    } catch (e) {
      setError((e as Error).message || 'โหลดรายการของแถมไม่สำเร็จ');
    } finally {
      setCatalogLoading(false);
    }
  };

  const existingBagGoodIds = useMemo(
    () => new Set(pb.bagItems.map(i => i.goodId).filter((id): id is number => id != null)),
    [pb.bagItems],
  );

  const filteredCatalog = useMemo(() => {
    const q = catalogSearch.trim().toLowerCase();
    return giveawayCatalog.filter(item => {
      if (catalogTypeFilter === 'BAG' && item.ItemType !== 'BAG') return false;
      if (catalogBrand !== 'ทั้งหมด' && item.Brand !== catalogBrand) return false;
      if (!q) return true;
      return (
        String(item.GoodName || '').toLowerCase().includes(q) ||
        String(item.ItemName || '').toLowerCase().includes(q) ||
        String(item.GoodCode || '').toLowerCase().includes(q)
      );
    });
  }, [giveawayCatalog, catalogTypeFilter, catalogBrand, catalogSearch]);

  const handleAddSelectedBags = () => {
    if (selectedGoodIds.size === 0) {
      setBagPickerOpen(false);
      return;
    }
    const zeroMap = Object.fromEntries(regions.map(r => [r, 0]));
    const newItems: PromoBreakdownBagItem[] = [];
    for (const item of giveawayCatalog) {
      const gid = Number(item.GoodID);
      if (!selectedGoodIds.has(gid) || existingBagGoodIds.has(gid)) continue;
      newItems.push({
        id: makeClientId('bag'),
        goodId: gid,
        goodCode: String(item.GoodCode || ''),
        brand: String(item.Brand || ''),
        label: formatBagMasterLabel(item),
        isCustom: false,
        qtyByRegion: { ...zeroMap },
      });
    }
    if (newItems.length > 0) {
      updatePb(prev => ({
        ...prev,
        bagItems: [...prev.bagItems, ...newItems],
      }));
    }
    setBagPickerOpen(false);
  };

  const handleAddCustomBag = () => {
    const zeroMap = Object.fromEntries(regions.map(r => [r, 0]));
    updatePb(prev => ({
      ...prev,
      bagItems: [
        ...prev.bagItems,
        {
          id: makeClientId('bagc'),
          goodId: null,
          goodCode: '',
          brand: '',
          label: 'รายการกระเป๋าอื่นๆ',
          isCustom: true,
          qtyByRegion: zeroMap,
        },
      ],
    }));
  };

  const openCustomerModal = async (targetRegion?: string) => {
    setEventRegion(targetRegion || regions[0] || '');
    setCustQuery('');
    setPendingCustomers([]);
    setCustomCustName('');
    setCustomCustAmount('');
    setTemplateSaveName('');
    setEventModalOpen(true);
    setCustLoading(true);
    try {
      const res = await req<any[]>('/budget/customers?q=');
      setCustResults(Array.isArray(res) ? res : []);
    } catch {
      setCustResults([]);
    } finally {
      setCustLoading(false);
    }
  };

  useEffect(() => {
    if (!eventModalOpen) return;
    const t = setTimeout(async () => {
      setCustLoading(true);
      try {
        const res = await req<any[]>(`/budget/customers?q=${encodeURIComponent(custQuery.trim())}`);
        setCustResults(Array.isArray(res) ? res : []);
      } catch {
        setCustResults([]);
      } finally {
        setCustLoading(false);
      }
    }, 250);
    return () => clearTimeout(t);
  }, [custQuery, eventModalOpen]);

  const toggleCustomerPick = (c: { CustID: number; CustCode: string; CustName: string }) => {
    const key = `id_${c.CustID}`;
    setPendingCustomers(prev => {
      if (prev.some(p => p.key === key)) return prev.filter(p => p.key !== key);
      return [...prev, { key, custId: Number(c.CustID), custCode: String(c.CustCode || ''), custName: String(c.CustName || ''), amount: '' }];
    });
  };

  const addCustomCustomerToBasket = () => {
    const trimmed = customCustName.trim();
    if (!trimmed) return;
    setPendingCustomers(prev => [
      ...prev,
      {
        key: makeClientId('cc'),
        custId: null,
        custCode: '',
        custName: trimmed,
        amount: customCustAmount,
      },
    ]);
    setCustomCustName('');
    setCustomCustAmount('');
  };

  const buildPendingEventItems = (): PromoBreakdownEventItem[] => {
    const list = [...pendingCustomers];
    if (customCustName.trim()) {
      list.push({
        key: makeClientId('cc'),
        custId: null,
        custCode: '',
        custName: customCustName.trim(),
        amount: customCustAmount,
      });
    }
    return list
      .filter(p => p.custName.trim() && eventRegion)
      .map(p => {
        const amt = Math.max(0, Math.round(Number(p.amount || 0) * 100) / 100);
        return {
          id: makeClientId('ev'),
          region: eventRegion,
          custId: p.custId,
          custCode: p.custCode,
          custName: p.custName.trim(),
          amount: Number.isFinite(amt) ? amt : 0,
          note: '',
        };
      });
  };

  const handleAddSalesEvents = () => {
    const additions = buildPendingEventItems();
    if (additions.length === 0) return;
    updatePb(prev => ({
      ...prev,
      salesEvents: [...prev.salesEvents, ...additions],
    }));
    setEventModalOpen(false);
  };

  const handleAddAndSaveCustomerTemplate = async () => {
    const additions = buildPendingEventItems();
    if (additions.length === 0) return;
    const tplName = (templateSaveName || `ชุดลูกค้าจัดงานขาย ${eventRegion} (${additions.length} ราย)`).trim();
    try {
      await req('/budget/promo-templates', {
        method: 'POST',
        body: JSON.stringify({
          expectedDatabase: database,
          templateType: 'CUSTOMER_SET',
          name: tplName,
          region: eventRegion,
          items: additions.map(ev => ({
            custId: ev.custId,
            custCode: ev.custCode,
            custName: ev.custName,
            region: ev.region,
            defaultAmount: ev.amount,
          })),
        }),
      });
      setNotice(`เพิ่มลูกค้า ${additions.length} ราย และบันทึกเทมเพลท "${tplName}" เรียบร้อย`);
    } catch {
      const localKey = 'wf_budget_promo_templates_v1';
      try {
        const cur = JSON.parse(localStorage.getItem(localKey) || '[]');
        const nextItem = {
          templateId: `local_${Date.now()}`,
          templateType: 'CUSTOMER_SET',
          name: tplName,
          region: eventRegion,
          note: '',
          items: additions.map(ev => ({
            custId: ev.custId,
            custCode: ev.custCode,
            custName: ev.custName,
            region: ev.region,
            defaultAmount: ev.amount,
          })),
          isLocalFallback: true,
        };
        localStorage.setItem(localKey, JSON.stringify([nextItem, ...(Array.isArray(cur) ? cur : [])]));
        setNotice(`เพิ่มลูกค้า ${additions.length} ราย และบันทึกเทมเพลท "${tplName}" บนเบราว์เซอร์เรียบร้อย`);
      } catch {
        /* ignore */
      }
    }
    updatePb(prev => ({
      ...prev,
      salesEvents: [...prev.salesEvents, ...additions],
    }));
    setEventModalOpen(false);
  };

  const moveRegionEvent = (region: string, id: string, delta: -1 | 1) => {
    updatePb(prev => {
      const indices: number[] = [];
      prev.salesEvents.forEach((ev, idx) => {
        if (ev.region === region) indices.push(idx);
      });
      const pos = indices.findIndex(idx => prev.salesEvents[idx].id === id);
      const nextPos = pos + delta;
      if (pos < 0 || nextPos < 0 || nextPos >= indices.length) return prev;
      const copy = [...prev.salesEvents];
      const a = indices[pos];
      const b = indices[nextPos];
      [copy[a], copy[b]] = [copy[b], copy[a]];
      return { ...prev, salesEvents: copy };
    });
  };

  const handleApplyBagTemplate = (
    items: PromoBagTemplateItem[],
    replaceMode: 'append' | 'replace',
    meta?: { bagSectionSubtitle?: string; bagUnitPriceLabel?: string },
  ) => {
    const zeroMap = Object.fromEntries(regions.map(r => [r, 0]));
    updatePb(prev => {
      const existingByGoodId = new Map<number, PromoBreakdownBagItem>();
      const existingByLabel = new Map<string, PromoBreakdownBagItem>();
      for (const b of prev.bagItems) {
        if (b.goodId != null) existingByGoodId.set(b.goodId, b);
        existingByLabel.set(b.label.trim(), b);
      }
      const mapped = items.map(it => {
        const matched =
          (it.goodId != null ? existingByGoodId.get(it.goodId) : undefined) ||
          existingByLabel.get(it.label.trim());
        return {
          id: matched?.id || makeClientId('bag'),
          goodId: it.goodId,
          goodCode: it.goodCode,
          brand: it.brand,
          label: it.label,
          isCustom: it.isCustom,
          qtyByRegion: matched ? { ...zeroMap, ...matched.qtyByRegion } : { ...zeroMap },
        };
      });
      let nextItems: PromoBreakdownBagItem[];
      if (replaceMode === 'replace') {
        nextItems = mapped;
      } else {
        const seenGoodIds = new Set(prev.bagItems.map(b => b.goodId).filter((x): x is number => x != null));
        const seenLabels = new Set(prev.bagItems.map(b => b.label.trim()));
        const additions = mapped.filter(m =>
          m.goodId != null ? !seenGoodIds.has(m.goodId) : !seenLabels.has(m.label.trim()),
        );
        nextItems = [...prev.bagItems, ...additions];
      }
      return {
        ...prev,
        ...(meta?.bagSectionSubtitle ? { bagSectionSubtitle: meta.bagSectionSubtitle } : {}),
        ...(meta?.bagUnitPriceLabel ? { bagUnitPriceLabel: meta.bagUnitPriceLabel } : {}),
        bagItems: nextItems,
      };
    });
  };

  const handleApplyCustomerTemplate = (
    items: PromoCustomerTemplateItem[],
    opts: { targetRegion: string; includeAmounts: boolean },
  ) => {
    const fallbackRegion = regions[0] || '';
    const additions: PromoBreakdownEventItem[] = items.map(it => {
      const resolvedRegion =
        opts.targetRegion === 'KEEP'
          ? (regions.includes(it.region) ? it.region : fallbackRegion)
          : opts.targetRegion;
      return {
        id: makeClientId('ev'),
        region: resolvedRegion,
        custId: it.custId,
        custCode: it.custCode,
        custName: it.custName,
        amount: opts.includeAmounts ? Number(it.defaultAmount || 0) : 0,
        note: '',
      };
    });
    if (additions.length > 0) {
      updatePb(prev => ({
        ...prev,
        salesEvents: [...prev.salesEvents, ...additions],
      }));
    }
  };

  const applyBagQuickCalc = () => {
    const rate = Number(bagRate);
    if (!Number.isFinite(rate) || rate < 0) return;
    updatePb(prev => {
      const nextMap = { ...prev.bagAmountByRegion };
      for (const r of regions) {
        nextMap[r] = Math.round((summary.byRegion[r]?.bagQty || 0) * rate * 100) / 100;
      }
      return { ...prev, bagAmountByRegion: nextMap };
    });
  };

  const applyShirtQuickCalc = () => {
    const rate = Number(shirtRate);
    if (!Number.isFinite(rate) || rate < 0) return;
    updatePb(prev => {
      const nextMap = { ...prev.shirtAmountByRegion };
      for (const r of regions) {
        nextMap[r] = Math.round(Number(prev.shirtQtyByRegion[r] || 0) * rate * 100) / 100;
      }
      return { ...prev, shirtAmountByRegion: nextMap };
    });
  };

  const handleSave = async () => {
    if (!editable || saving || summary.hasAnyOverBudget) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const updated = await req<any>(`/budget/plans/${plan.PlanId}/promo-breakdown`, {
        method: 'PUT',
        body: JSON.stringify({
          expectedDatabase: database,
          expectedVersion: plan.EditVersion,
          reason: `บันทึกตารางแตกยอดงบส่งเสริมการขาย ปี ${periodBe}`,
          promoBreakdown: pb,
        }),
      });
      setDirty(false);
      setNotice('บันทึกตารางแตกยอดงบส่งเสริมการขายเรียบร้อยแล้ว');
      onSaved(updated);
    } catch (e) {
      setError((e as Error).message || 'บันทึกตารางแตกยอดไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  const handleExportExcel = async () => {
    setError('');
    try {
      await exportBudget(`plans/${plan.PlanId}/promo-breakdown/export`, `promo-breakdown-${periodBe}.xlsx`);
    } catch (e) {
      setError((e as Error).message || 'ส่งออกไฟล์ Excel ไม่สำเร็จ');
    }
  };

  return (
    <div className="space-y-4">
      {/* Top KPI Cards */}
      <div className="grid sm:grid-cols-3 gap-3">
        <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3">
          <div className="text-xs text-slate-600">งบหมวด 1 ประจำปี พ.ศ. {periodBe} (เพดานรวม)</div>
          <div className="text-lg font-black text-[#0C447C] tabular-nums mt-0.5">
            {formatThaiMoney(summary.grand.cap)} บาท
          </div>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="text-xs text-slate-600">ยอดจัดสรรทั้งหมดในตารางละเอียด</div>
          <div className={`text-lg font-black tabular-nums mt-0.5 ${summary.grand.isOverBudget ? 'text-red-600' : 'text-slate-900'}`}>
            {formatThaiMoney(summary.grand.total)} บาท
          </div>
        </div>
        <div className={`rounded-xl border p-3 ${
          summary.hasAnyOverBudget ? 'border-red-300 bg-red-50' : 'border-emerald-200 bg-emerald-50/70'
        }`}>
          <div className="text-xs text-slate-600">คงเหลือรวมเทียบงบปี</div>
          <div className={`text-lg font-black tabular-nums mt-0.5 ${
            summary.grand.remaining < 0 ? 'text-red-700' : 'text-emerald-700'
          }`}>
            {formatThaiMoney(summary.grand.remaining)} บาท
          </div>
        </div>
      </div>

      {summary.hasAnyOverBudget && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 px-4 py-2.5 text-sm text-red-800 flex items-center gap-2">
          <AlertTriangle size={17} className="shrink-0 text-red-600" />
          <span>
            งบประมาณที่แตกยอดในภาค/หน่วยงาน <strong>{summary.overBudgetRegions.join(', ')}</strong> สูงเกินเพดานที่กำหนดไว้ในแผนประจำปี — กรุณาปรับยอดให้อยู่ภายในวงเงินก่อนบันทึก
          </span>
        </div>
      )}

      {error && (
        <div role="alert" className="rounded-xl border border-red-300 bg-red-50 px-4 py-2.5 text-sm text-red-800">
          {error}
        </div>
      )}
      {notice && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          {notice}
        </div>
      )}

      {/* Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {editable && (
            <>
              <button
                type="button"
                onClick={openBagPicker}
                className="px-3 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold flex items-center gap-1.5 hover:opacity-95"
              >
                <Gift size={14} /> + เลือกกระเป๋าจากของแถม (1.1)
              </button>
              <button
                type="button"
                onClick={() => setTemplateModalMode('BAG_SET')}
                className="px-2.5 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 text-indigo-800 text-xs font-semibold flex items-center gap-1 hover:bg-indigo-100"
                title="จัดการและดึงเทมเพลทสูตรกระเป๋ากระสอบ (1.1)"
              >
                <BookmarkPlus size={14} /> เทมเพลท 1.1
              </button>
              <button
                type="button"
                onClick={handleAddCustomBag}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold flex items-center gap-1 hover:bg-slate-100"
              >
                <Plus size={14} /> เพิ่มกระเป๋าอื่นๆ
              </button>
              <button
                type="button"
                onClick={() => openCustomerModal(regions[0])}
                className="px-2.5 py-1.5 rounded-lg border border-blue-300 bg-blue-50 text-[#0C447C] text-xs font-semibold flex items-center gap-1 hover:bg-blue-100"
              >
                <UserPlus size={14} /> + เพิ่มลูกค้าจัดงานขาย (1.3)
              </button>
              <button
                type="button"
                onClick={() => setTemplateModalMode('CUSTOMER_SET')}
                className="px-2.5 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 text-indigo-800 text-xs font-semibold flex items-center gap-1 hover:bg-indigo-100"
                title="จัดการและดึงเทมเพลทชุดรายชื่อลูกค้า (1.3)"
              >
                <BookmarkPlus size={14} /> เทมเพลทลูกค้า 1.3
              </button>
              <button
                type="button"
                onClick={() => setCalcOpen(v => !v)}
                className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold flex items-center gap-1 hover:bg-slate-100"
                title="ช่วยคำนวณมูลค่า (บาท) อัตโนมัติจากราคาต่อหน่วย แล้วปรับแก้เองภายหลังได้"
              >
                <Calculator size={14} /> ช่วยคำนวณมูลค่า
              </button>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowPrint(true)}
            className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 text-xs font-semibold flex items-center gap-1.5 hover:bg-slate-100"
          >
            <Printer size={14} /> พิมพ์รายงาน (2 หน้า)
          </button>
          <button
            type="button"
            onClick={handleExportExcel}
            className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-xs font-semibold flex items-center gap-1.5 hover:bg-emerald-100"
          >
            <FileSpreadsheet size={14} /> Export Excel
          </button>
          {editable && (
            <button
              type="button"
              disabled={!dirty || saving || summary.hasAnyOverBudget}
              onClick={handleSave}
              className="px-4 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5 hover:bg-emerald-700 disabled:opacity-50"
            >
              <Save size={14} /> {saving ? 'กำลังบันทึก...' : dirty ? 'บันทึกตารางแตกยอด *' : 'บันทึกแล้ว'}
            </button>
          )}
        </div>
      </div>

      {/* Optional Quick Value Calculator Bar */}
      {editable && calcOpen && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 flex flex-wrap items-center gap-4 text-xs">
          <div className="flex items-center gap-2">
            <span className="font-semibold text-amber-900">1.1 มูลค่ากระเป๋า = รวมใบ ×</span>
            <input
              type="number"
              min="0"
              step="0.5"
              value={bagRate}
              onChange={e => setBagRate(e.target.value)}
              className="w-20 rounded border border-amber-300 bg-white px-2 py-1 text-right tabular-nums"
            />
            <span>บาท/ใบ</span>
            <button
              type="button"
              onClick={applyBagQuickCalc}
              className="px-2.5 py-1 rounded bg-amber-600 text-white font-semibold hover:bg-amber-700"
            >
              คำนวณมูลค่า 1.1
            </button>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-semibold text-amber-900">1.2 มูลค่าเสื้อ = จำนวนตัว ×</span>
            <input
              type="number"
              min="0"
              step="1"
              value={shirtRate}
              onChange={e => setShirtRate(e.target.value)}
              className="w-20 rounded border border-amber-300 bg-white px-2 py-1 text-right tabular-nums"
            />
            <span>บาท/ตัว</span>
            <button
              type="button"
              onClick={applyShirtQuickCalc}
              className="px-2.5 py-1 rounded bg-amber-600 text-white font-semibold hover:bg-amber-700"
            >
              คำนวณมูลค่า 1.2
            </button>
          </div>
          <span className="text-[11px] text-amber-800">
            (ข้อความราคาในช่อง &ldquo;หน่วย (...)&rdquo; ใช้แสดงผลในรายงานเท่านั้น ไม่คำนวณอัตโนมัติ)
          </span>
        </div>
      )}

      {/* Excel-like Matrix Table */}
      <div className="border border-slate-300 rounded-xl overflow-x-auto bg-white shadow-xs">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-[#0C447C] text-white">
              <th className="sticky left-0 z-20 bg-[#0C447C] border-r border-blue-800 px-3 py-2.5 text-left min-w-[240px]">
                รายการ
              </th>
              {regions.map(r => (
                <th key={r} className="border-r border-blue-800 px-2 py-2.5 text-right min-w-[116px] whitespace-nowrap">
                  {r}
                </th>
              ))}
              <th className="sticky right-0 z-20 bg-[#0A3562] border-l border-blue-800 px-3 py-2.5 text-right min-w-[125px]">
                รวม
              </th>
            </tr>
            {/* Pinned Cap Row */}
            <tr className="bg-blue-50 border-b border-blue-200 font-bold text-[#0C447C]">
              <td className="sticky left-0 z-10 bg-blue-50 border-r border-blue-200 px-3 py-2">
                งบฯ ปี {periodBe} (เพดานรายภาค)
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-blue-100 px-2 py-2 text-right tabular-nums">
                  {formatReportNumber(summary.byRegion[r]?.cap || 0, '0')}
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-blue-100 border-l border-blue-200 px-3 py-2 text-right tabular-nums">
                {formatReportNumber(summary.grand.cap, '0')}
              </td>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {/* 1. ส่งเสริมการขาย */}
            <tr className="bg-amber-50/70 font-bold text-slate-900">
              <td colSpan={regions.length + 2} className="px-3 py-1.5">
                1. ส่งเสริมการขาย
              </td>
            </tr>
            <tr className="bg-slate-50 font-bold text-slate-800">
              <td className="sticky left-0 z-10 bg-slate-50 border-r px-3 py-1.5 pl-6 flex items-center justify-between gap-2">
                <span>1.1 กระเป๋ากระสอบ</span>
                {editable && (
                  <div className="flex items-center gap-2 shrink-0">
                    {pb.bagItems.length > 1 && (
                      <button
                        type="button"
                        onClick={() =>
                          updatePb(prev => ({
                            ...prev,
                            bagItems: [...prev.bagItems].sort((a, b) => compareBagFormulaLabels(a.label, b.label)),
                          }))
                        }
                        className="text-[11px] font-semibold text-slate-600 hover:text-[#0C447C] inline-flex items-center gap-0.5"
                        title="เรียงลำดับรายการกระเป๋าตามตัวเลขสูตร N-P-K (เช่น 12-..., 13-..., 15-...)"
                      >
                        <ArrowUpDown size={11} /> เรียงตามสูตร
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setTemplateModalMode('BAG_SET')}
                      className="text-[11px] font-semibold text-indigo-700 hover:underline"
                      title="เปิด/แก้ไข/ดึงเทมเพลทสูตรกระเป๋า 1.1"
                    >
                      เทมเพลท
                    </button>
                    <button
                      type="button"
                      onClick={openBagPicker}
                      className="text-[11px] font-semibold text-[#0C447C] hover:underline"
                    >
                      + เลือกสูตร
                    </button>
                  </div>
                )}
              </td>
              <td colSpan={regions.length + 1} className="px-3 py-1.5 text-[11px] text-slate-500">
                จำนวนกระเป๋า (ใบ) — กรอกจำนวนที่ต้องการจัดสรรต่อภาค (ลากหรือกด ↑↓ เพื่อจัดเรียง)
              </td>
            </tr>
            {/* Subtitle row (e.g. ขนาด 12x3x17) */}
            <tr className="bg-white">
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-1 pl-9">
                {editable ? (
                  <input
                    type="text"
                    value={pb.bagSectionSubtitle}
                    onChange={e => updatePb(prev => ({ ...prev, bagSectionSubtitle: e.target.value }))}
                    placeholder="ขนาด 12x3x17"
                    className="w-full rounded border border-slate-200 px-2 py-0.5 text-xs font-semibold text-slate-700 focus:border-[#0C447C] focus:outline-none"
                  />
                ) : (
                  <span className="font-semibold text-slate-700">{pb.bagSectionSubtitle}</span>
                )}
              </td>
              <td colSpan={regions.length + 1} className="bg-slate-50/40" />
            </tr>

            {/* Bag Items (0..N) */}
            {pb.bagItems.length === 0 ? (
              <tr>
                <td className="sticky left-0 z-10 bg-white border-r px-3 py-2 pl-9 text-slate-400 italic">
                  ยังไม่ได้เลือกสูตรกระเป๋า (0 รายการ — กด &ldquo;+ เลือกกระเป๋าจากของแถม&rdquo; ด้านบน)
                </td>
                <td colSpan={regions.length + 1} className="px-3 py-2 text-slate-400 text-center">
                  —
                </td>
              </tr>
            ) : (
              pb.bagItems.map((item, idx) => {
                const rowSum = regions.reduce((s, r) => s + Number(item.qtyByRegion[r] || 0), 0);
                return (
                  <tr
                    key={item.id}
                    draggable={editable}
                    onDragStart={() => editable && setDragBagIdx(idx)}
                    onDragOver={e => {
                      if (editable) e.preventDefault();
                    }}
                    onDrop={() => {
                      if (editable && dragBagIdx !== null && dragBagIdx !== idx) {
                        updatePb(prev => ({
                          ...prev,
                          bagItems: reorderList(prev.bagItems, dragBagIdx, idx),
                        }));
                      }
                      setDragBagIdx(null);
                    }}
                    onDragEnd={() => setDragBagIdx(null)}
                    className={`hover:bg-blue-50/30 ${dragBagIdx === idx ? 'opacity-60 bg-blue-50' : ''}`}
                  >
                    <td className="sticky left-0 z-10 bg-white border-r px-2 py-1 pl-4">
                      <div className="flex items-center gap-1">
                        {editable && (
                          <span
                            className="shrink-0 cursor-grab active:cursor-grabbing text-slate-300 hover:text-slate-500"
                            title="ลากเพื่อจัดลำดับ"
                          >
                            <GripVertical size={13} />
                          </span>
                        )}
                        {editable ? (
                          <input
                            type="text"
                            value={item.label}
                            onChange={e =>
                              updatePb(prev => ({
                                ...prev,
                                bagItems: prev.bagItems.map(b =>
                                  b.id === item.id ? { ...b, label: e.target.value } : b,
                                ),
                              }))
                            }
                            className="flex-1 min-w-0 rounded border border-transparent hover:border-slate-300 focus:border-[#0C447C] px-1.5 py-0.5 text-xs text-slate-800 focus:outline-none"
                          />
                        ) : (
                          <span className="flex-1 text-slate-800">{item.label}</span>
                        )}
                        {item.isCustom && (
                          <span className="shrink-0 rounded bg-slate-100 px-1 text-[10px] text-slate-500">อื่นๆ</span>
                        )}
                        {editable && (
                          <div className="shrink-0 flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() =>
                                updatePb(prev => ({
                                  ...prev,
                                  bagItems: reorderList(prev.bagItems, idx, idx - 1),
                                }))
                              }
                              className="p-0.5 text-slate-400 hover:text-[#0C447C] disabled:opacity-25"
                              title="เลื่อนขึ้น"
                            >
                              <ArrowUp size={11} />
                            </button>
                            <button
                              type="button"
                              disabled={idx === pb.bagItems.length - 1}
                              onClick={() =>
                                updatePb(prev => ({
                                  ...prev,
                                  bagItems: reorderList(prev.bagItems, idx, idx + 1),
                                }))
                              }
                              className="p-0.5 text-slate-400 hover:text-[#0C447C] disabled:opacity-25"
                              title="เลื่อนลง"
                            >
                              <ArrowDown size={11} />
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                updatePb(prev => ({
                                  ...prev,
                                  bagItems: prev.bagItems.filter(b => b.id !== item.id),
                                }))
                              }
                              className="p-0.5 text-slate-400 hover:text-red-600"
                              title="ลบรายการกระเป๋านี้"
                            >
                              <Trash2 size={12} />
                            </button>
                          </div>
                        )}
                      </div>
                    </td>
                    {regions.map(r => (
                      <td key={r} className="border-r border-slate-100 p-0.5">
                        <ExcelCellInput
                          value={Number(item.qtyByRegion[r] || 0)}
                          disabled={!editable}
                          allowDecimals={false}
                          ariaLabel={`${item.label} ${r}`}
                          onChange={next =>
                            updatePb(prev => ({
                              ...prev,
                              bagItems: prev.bagItems.map(b =>
                                b.id === item.id
                                  ? { ...b, qtyByRegion: { ...b.qtyByRegion, [r]: next } }
                                  : b,
                              ),
                            }))
                          }
                        />
                      </td>
                    ))}
                    <td className="sticky right-0 z-10 bg-slate-50 border-l px-3 py-1 text-right font-bold tabular-nums text-slate-800">
                      {formatReportNumber(rowSum, '-')}
                    </td>
                  </tr>
                );
              })
            )}

            {/* 1.1 Total Qty + Free-text Unit Price Label */}
            <tr className="bg-slate-100/80 font-bold border-t border-slate-300">
              <td className="sticky left-0 z-10 bg-slate-100 border-r px-3 py-1 pl-6">
                {editable ? (
                  <input
                    type="text"
                    value={pb.bagUnitPriceLabel}
                    onChange={e => updatePb(prev => ({ ...prev, bagUnitPriceLabel: e.target.value }))}
                    title="ข้อความแสดงราคาต่อหน่วย (ไม่มีผลต่อการคำนวณ)"
                    placeholder="หน่วย (11-11.5/ใบ)"
                    className="w-full rounded border border-slate-300 bg-white px-2 py-0.5 text-xs font-bold text-slate-800 focus:border-[#0C447C] focus:outline-none"
                  />
                ) : (
                  <span>{pb.bagUnitPriceLabel}</span>
                )}
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-slate-200 px-2 py-1.5 text-right tabular-nums text-slate-800">
                  {formatReportNumber(summary.byRegion[r]?.bagQty || 0, '-')}
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-slate-200/70 border-l px-3 py-1.5 text-right tabular-nums text-slate-900">
                {formatReportNumber(summary.grand.bagQty, '-')}
              </td>
            </tr>

            {/* 1.1 Value (Baht) */}
            <tr className="bg-blue-50/40 font-bold">
              <td className="sticky left-0 z-10 bg-blue-50 border-r px-3 py-1.5 pl-8 text-[#0C447C]">
                มูลค่ากระเป๋า (บาท)
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-blue-100 p-0.5">
                  <ExcelCellInput
                    value={Number(pb.bagAmountByRegion[r] || 0)}
                    disabled={!editable}
                    ariaLabel={`มูลค่ากระเป๋า ${r}`}
                    className="text-[#0C447C] font-bold"
                    onChange={next =>
                      updatePb(prev => ({
                        ...prev,
                        bagAmountByRegion: { ...prev.bagAmountByRegion, [r]: next },
                      }))
                    }
                  />
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-blue-100/70 border-l px-3 py-1.5 text-right tabular-nums text-[#0C447C]">
                {formatReportNumber(summary.grand.bagAmount, '0')}
              </td>
            </tr>

            {/* 1.2 เสื้อยืดแขนยาว */}
            <tr className="bg-slate-50 font-bold text-slate-800">
              <td colSpan={regions.length + 2} className="px-3 py-1.5 pl-6">
                1.2 เสื้อยืดแขนยาว
              </td>
            </tr>
            <tr className="hover:bg-blue-50/30">
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-1 pl-6">
                {editable ? (
                  <input
                    type="text"
                    value={pb.shirtUnitPriceLabel}
                    onChange={e => updatePb(prev => ({ ...prev, shirtUnitPriceLabel: e.target.value }))}
                    title="ข้อความแสดงราคาต่อหน่วย (ไม่มีผลต่อการคำนวณ)"
                    placeholder="หน่วย (37/ตัว)"
                    className="w-full rounded border border-slate-200 px-2 py-0.5 text-xs font-medium text-slate-700 focus:border-[#0C447C] focus:outline-none"
                  />
                ) : (
                  <span>{pb.shirtUnitPriceLabel}</span>
                )}
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-slate-100 p-0.5">
                  <ExcelCellInput
                    value={Number(pb.shirtQtyByRegion[r] || 0)}
                    disabled={!editable}
                    allowDecimals={false}
                    ariaLabel={`จำนวนเสื้อ ${r}`}
                    onChange={next =>
                      updatePb(prev => ({
                        ...prev,
                        shirtQtyByRegion: { ...prev.shirtQtyByRegion, [r]: next },
                      }))
                    }
                  />
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-slate-50 border-l px-3 py-1.5 text-right font-bold tabular-nums text-slate-800">
                {formatReportNumber(summary.grand.shirtQty, '-')}
              </td>
            </tr>
            <tr className="bg-blue-50/40 font-bold">
              <td className="sticky left-0 z-10 bg-blue-50 border-r px-3 py-1.5 pl-8 text-[#0C447C]">
                มูลค่าเสื้อยืด (บาท)
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-blue-100 p-0.5">
                  <ExcelCellInput
                    value={Number(pb.shirtAmountByRegion[r] || 0)}
                    disabled={!editable}
                    ariaLabel={`มูลค่าเสื้อ ${r}`}
                    className="text-[#0C447C] font-bold"
                    onChange={next =>
                      updatePb(prev => ({
                        ...prev,
                        shirtAmountByRegion: { ...prev.shirtAmountByRegion, [r]: next },
                      }))
                    }
                  />
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-blue-100/70 border-l px-3 py-1.5 text-right tabular-nums text-[#0C447C]">
                {formatReportNumber(summary.grand.shirtAmount, '0')}
              </td>
            </tr>

            {/* 1.3 จัดงานขายฯ (Customer rows per region) */}
            <tr className="bg-slate-50 font-bold text-slate-900">
              <td className="sticky left-0 z-10 bg-slate-50 border-r px-3 py-1.5 pl-6 flex items-center justify-between gap-2">
                <span>1.3 จัดงานขายฯ (รวมรายลูกค้า)</span>
                {editable && (
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setTemplateModalMode('CUSTOMER_SET')}
                      className="text-[11px] font-semibold text-indigo-700 hover:underline"
                      title="เปิด/แก้ไข/ดึงชุดรายชื่อลูกค้า 1.3"
                    >
                      เทมเพลทลูกค้า
                    </button>
                    <button
                      type="button"
                      onClick={() => openCustomerModal(regions[0])}
                      className="text-[11px] font-semibold text-[#0C447C] hover:underline"
                    >
                      + ลูกค้า
                    </button>
                  </div>
                )}
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-slate-200 px-2 py-1.5 text-right tabular-nums text-[#0C447C]">
                  {formatReportNumber(summary.byRegion[r]?.eventAmount || 0, '0')}
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-slate-100 border-l px-3 py-1.5 text-right tabular-nums text-[#0C447C]">
                {formatReportNumber(summary.grand.eventAmount, '0')}
              </td>
            </tr>
            <tr>
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-2 pl-8 align-top text-slate-600">
                <div>รายชื่อลูกค้า ({pb.salesEvents.length} รายการ)</div>
                <div className="text-[10px] text-slate-400 mt-0.5">แสดงแยกรายภาคตามคอลัมน์ (0 รายขึ้นไป)</div>
              </td>
              {regions.map(r => {
                const regionEvents = pb.salesEvents.filter(ev => ev.region === r);
                return (
                  <td key={r} className="border-r border-slate-100 p-1.5 align-top bg-slate-50/30">
                    <div className="space-y-1">
                      {regionEvents.map((ev, evIdx) => (
                        <div key={ev.id} className="rounded border border-slate-200 bg-white p-1 text-[11px] space-y-0.5">
                          <div className="flex items-start justify-between gap-1">
                            <span className="font-medium text-slate-800 leading-tight break-words" title={ev.custName}>
                              {ev.custName}
                            </span>
                            {editable && (
                              <div className="flex items-center gap-0.5 shrink-0">
                                <button
                                  type="button"
                                  disabled={evIdx === 0}
                                  onClick={() => moveRegionEvent(r, ev.id, -1)}
                                  className="text-slate-400 hover:text-[#0C447C] disabled:opacity-25"
                                  title="เลื่อนขึ้น"
                                >
                                  <ArrowUp size={10} />
                                </button>
                                <button
                                  type="button"
                                  disabled={evIdx === regionEvents.length - 1}
                                  onClick={() => moveRegionEvent(r, ev.id, 1)}
                                  className="text-slate-400 hover:text-[#0C447C] disabled:opacity-25"
                                  title="เลื่อนลง"
                                >
                                  <ArrowDown size={10} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updatePb(prev => ({
                                      ...prev,
                                      salesEvents: prev.salesEvents.filter(item => item.id !== ev.id),
                                    }))
                                  }
                                  className="text-slate-400 hover:text-red-600"
                                  title="ลบลูกค้า"
                                >
                                  <X size={11} />
                                </button>
                              </div>
                            )}
                          </div>
                          <ExcelCellInput
                            value={ev.amount}
                            disabled={!editable}
                            ariaLabel={`${ev.custName} ${r}`}
                            className="bg-slate-50 text-[11px]"
                            onChange={next =>
                              updatePb(prev => ({
                                ...prev,
                                salesEvents: prev.salesEvents.map(item =>
                                  item.id === ev.id ? { ...item, amount: next } : item,
                                ),
                              }))
                            }
                          />
                        </div>
                      ))}
                      {editable && (
                        <button
                          type="button"
                          onClick={() => openCustomerModal(r)}
                          className="w-full rounded border border-dashed border-slate-300 py-0.5 text-[10px] font-semibold text-slate-500 hover:border-[#0C447C] hover:text-[#0C447C]"
                        >
                          + เพิ่มลูกค้า
                        </button>
                      )}
                    </div>
                  </td>
                );
              })}
              <td className="sticky right-0 z-10 bg-slate-50 border-l" />
            </tr>

            {/* 2. โฆษณา/วิทยุ */}
            <tr className="hover:bg-blue-50/30">
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-1.5 font-bold text-slate-900">
                2. โฆษณา/วิทยุ (บาท)
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-slate-100 p-0.5">
                  <ExcelCellInput
                    value={Number(pb.radioByRegion[r] || 0)}
                    disabled={!editable}
                    ariaLabel={`โฆษณา/วิทยุ ${r}`}
                    onChange={next =>
                      updatePb(prev => ({
                        ...prev,
                        radioByRegion: { ...prev.radioByRegion, [r]: next },
                      }))
                    }
                  />
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-slate-50 border-l px-3 py-1.5 text-right font-bold tabular-nums text-slate-900">
                {formatReportNumber(summary.grand.radioAmount, '0')}
              </td>
            </tr>

            {/* 3. อื่นๆ */}
            <tr className="hover:bg-blue-50/30">
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-1.5 font-bold text-slate-900">
                3. อื่นๆ (บาท)
              </td>
              {regions.map(r => (
                <td key={r} className="border-r border-slate-100 p-0.5">
                  <ExcelCellInput
                    value={Number(pb.otherByRegion[r] || 0)}
                    disabled={!editable}
                    ariaLabel={`อื่นๆ ${r}`}
                    onChange={next =>
                      updatePb(prev => ({
                        ...prev,
                        otherByRegion: { ...prev.otherByRegion, [r]: next },
                      }))
                    }
                  />
                </td>
              ))}
              <td className="sticky right-0 z-10 bg-slate-50 border-l px-3 py-1.5 text-right font-bold tabular-nums text-slate-900">
                {formatReportNumber(summary.grand.otherAmount, '0')}
              </td>
            </tr>

            {/* Grand Total Row */}
            <tr className="bg-slate-100 font-black border-t-2 border-slate-400 text-sm">
              <td className="sticky left-0 z-10 bg-slate-100 border-r px-3 py-2 text-slate-900">
                รวมจัดสรรทั้งหมด (บาท)
              </td>
              {regions.map(r => {
                const rt = summary.byRegion[r];
                return (
                  <td
                    key={r}
                    className={`border-r border-slate-200 px-2 py-2 text-right tabular-nums underline decoration-double ${
                      rt?.isOverBudget ? 'text-red-700 bg-red-50' : 'text-[#0C447C]'
                    }`}
                  >
                    {formatReportNumber(rt?.total || 0, '0')}
                  </td>
                );
              })}
              <td
                className={`sticky right-0 z-10 border-l px-3 py-2 text-right tabular-nums underline decoration-double ${
                  summary.grand.isOverBudget ? 'text-red-700 bg-red-100' : 'text-[#0C447C] bg-blue-100'
                }`}
              >
                {formatReportNumber(summary.grand.total, '0')}
              </td>
            </tr>

            {/* Remaining vs Annual Cap Row */}
            <tr className="bg-white font-semibold">
              <td className="sticky left-0 z-10 bg-white border-r px-3 py-1.5 text-slate-600">
                คงเหลือเทียบงบฯ ปี {periodBe}
              </td>
              {regions.map(r => {
                const rem = summary.byRegion[r]?.remaining || 0;
                return (
                  <td
                    key={r}
                    className={`border-r border-slate-100 px-2 py-1.5 text-right tabular-nums ${
                      rem < 0 ? 'text-red-600 bg-red-50 font-bold' : rem === 0 ? 'text-emerald-700' : 'text-amber-700'
                    }`}
                  >
                    {formatReportNumber(rem, '0')}
                  </td>
                );
              })}
              <td
                className={`sticky right-0 z-10 bg-slate-50 border-l px-3 py-1.5 text-right tabular-nums ${
                  summary.grand.remaining < 0 ? 'text-red-600 font-bold' : 'text-emerald-700'
                }`}
              >
                {formatReportNumber(summary.grand.remaining, '0')}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Remark */}
      <div className="space-y-1">
        <label className="block text-xs font-bold text-slate-700">หมายเหตุท้ายรายงาน</label>
        <textarea
          rows={2}
          disabled={!editable}
          maxLength={1000}
          value={pb.remark}
          onChange={e => updatePb(prev => ({ ...prev, remark: e.target.value }))}
          placeholder="เช่น กระเป๋าที่ใช้คือทั้งใบ ราคา 11.5 บาท เช่น สูตร 30-0-0"
          className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm disabled:bg-slate-50"
        />
      </div>

      {/* Master Giveaway Bag Picker Modal */}
      {bagPickerOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden">
            <div className="px-4 py-3 border-b flex items-center justify-between bg-slate-50">
              <div>
                <h4 className="font-bold text-sm text-[#0C447C]">
                  เลือกรายการของแถม (ข้อมูลหลัก &gt; ของแถม)
                </h4>
                <p className="text-[11px] text-slate-500">
                  เลือกเฉพาะสูตรกระเป๋าที่ต้องการใส่ในหัวข้อ 1.1 (0 รายการขึ้นไป)
                </p>
              </div>
              <button type="button" onClick={() => setBagPickerOpen(false)} className="p-1 text-slate-500 hover:bg-slate-200 rounded">
                <X size={18} />
              </button>
            </div>
            <div className="p-3 border-b space-y-2">
              <div className="flex flex-wrap gap-2 items-center">
                <div className="inline-flex rounded-lg border bg-slate-100 p-0.5 text-xs font-semibold">
                  <button
                    type="button"
                    onClick={() => setCatalogTypeFilter('BAG')}
                    className={`px-2.5 py-1 rounded ${catalogTypeFilter === 'BAG' ? 'bg-[#0C447C] text-white' : 'text-slate-600'}`}
                  >
                    เฉพาะกระเป๋า (BAG)
                  </button>
                  <button
                    type="button"
                    onClick={() => setCatalogTypeFilter('ALL')}
                    className={`px-2.5 py-1 rounded ${catalogTypeFilter === 'ALL' ? 'bg-[#0C447C] text-white' : 'text-slate-600'}`}
                  >
                    ทั้งหมด
                  </button>
                </div>
                {['ทั้งหมด', 'ตราปุ๋ยเทพ', 'ตรารถเกษตร', 'ส่วนกลาง'].map(b => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => setCatalogBrand(b)}
                    className={`px-2.5 py-1 rounded-full text-xs font-medium border ${
                      catalogBrand === b ? 'bg-blue-50 border-[#0C447C] text-[#0C447C]' : 'bg-white border-slate-200 text-slate-600'
                    }`}
                  >
                    {b}
                  </button>
                ))}
              </div>
              <div className="relative">
                <Search size={15} className="absolute left-3 top-2.5 text-slate-400" />
                <input
                  type="text"
                  value={catalogSearch}
                  onChange={e => setCatalogSearch(e.target.value)}
                  placeholder="ค้นหาสูตรหรือรหัสสินค้า เช่น 13-3-23..."
                  className="w-full rounded-lg border border-slate-200 pl-9 pr-3 py-1.5 text-sm"
                />
              </div>
            </div>
            <div className="flex-1 overflow-y-auto divide-y">
              {catalogLoading && <div className="p-6 text-center text-sm text-slate-400">กำลังโหลดรายการของแถม...</div>}
              {!catalogLoading && filteredCatalog.length === 0 && (
                <div className="p-6 text-center text-sm text-slate-400">ไม่พบรายการที่ค้นหา</div>
              )}
              {!catalogLoading &&
                filteredCatalog.map(item => {
                  const gid = Number(item.GoodID);
                  const alreadyAdded = existingBagGoodIds.has(gid);
                  const checked = alreadyAdded || selectedGoodIds.has(gid);
                  return (
                    <label
                      key={gid}
                      className={`flex items-center justify-between gap-3 px-4 py-2 text-xs cursor-pointer ${
                        alreadyAdded ? 'bg-slate-50 text-slate-400 cursor-not-allowed' : 'hover:bg-blue-50/40'
                      }`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          disabled={alreadyAdded}
                          checked={checked}
                          onChange={() => {
                            setSelectedGoodIds(prev => {
                              const next = new Set(prev);
                              if (next.has(gid)) next.delete(gid);
                              else next.add(gid);
                              return next;
                            });
                          }}
                          className="w-4 h-4 rounded"
                        />
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-800 truncate">
                            {formatBagMasterLabel(item)}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate">
                            {item.GoodCode} · {item.GoodName}
                          </div>
                        </div>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="rounded bg-blue-50 text-[#0C447C] px-2 py-0.5 text-[10px] font-semibold">
                          {item.Brand}
                        </span>
                        {alreadyAdded && (
                          <span className="text-[10px] text-emerald-700 font-semibold flex items-center gap-0.5">
                            <Check size={11} /> เพิ่มแล้ว
                          </span>
                        )}
                      </div>
                    </label>
                  );
                })}
            </div>
            <div className="px-4 py-3 border-t flex items-center justify-between bg-slate-50">
              <span className="text-xs text-slate-600">เลือกใหม่ {selectedGoodIds.size} รายการ</span>
              <div className="flex gap-2">
                <button type="button" onClick={() => setBagPickerOpen(false)} className="px-3 py-1.5 rounded-lg border text-xs">
                  ยกเลิก
                </button>
                <button
                  type="button"
                  onClick={handleAddSelectedBags}
                  className="px-4 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold hover:opacity-95"
                >
                  เพิ่มลงตาราง 1.1
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Multi-Select Customer Sales Event Picker Modal (1.3) */}
      {eventModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-4 py-3 border-b flex items-center justify-between bg-slate-50">
              <div className="flex items-center gap-2">
                <h4 className="font-bold text-sm text-[#0C447C]">
                  เพิ่มรายชื่อลูกค้าจัดงานขาย (1.3 จัดงานขายฯ)
                </h4>
                {pendingCustomers.length > 0 && (
                  <span className="rounded-full bg-[#0C447C] text-white text-[11px] font-bold px-2 py-0.5">
                    เลือกแล้ว {pendingCustomers.length} ราย
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => setEventModalOpen(false)}
                className="p-1 text-slate-500 hover:bg-slate-200 rounded"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 space-y-3 text-xs overflow-y-auto flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">ภาค / หน่วยงานเป้าหมาย</label>
                  <select
                    value={eventRegion}
                    onChange={e => setEventRegion(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  >
                    {regions.map(r => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    ค้นหาลูกค้าในระบบ (ติ๊กเลือกได้หลายราย)
                  </label>
                  <input
                    type="text"
                    value={custQuery}
                    onChange={e => setCustQuery(e.target.value)}
                    placeholder="พิมพ์ชื่อร้านหรือรหัสลูกค้า..."
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  />
                </div>
              </div>

              <div className="max-h-40 overflow-y-auto rounded-lg border border-slate-200 divide-y">
                {custLoading && <div className="p-2 text-center text-slate-400">กำลังค้นหา...</div>}
                {!custLoading && custResults.length === 0 && (
                  <div className="p-2 text-center text-slate-400">ไม่พบลูกค้าที่ตรงคำค้น</div>
                )}
                {!custLoading &&
                  custResults.map(c => {
                    const key = `id_${c.CustID}`;
                    const active = pendingCustomers.some(p => p.key === key);
                    return (
                      <button
                        key={c.CustID}
                        type="button"
                        onClick={() => toggleCustomerPick(c)}
                        className={`w-full text-left px-3 py-1.5 flex items-center justify-between gap-2 ${
                          active ? 'bg-blue-50 text-[#0C447C] font-semibold' : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <input
                            type="checkbox"
                            readOnly
                            checked={active}
                            className="rounded border-slate-300 text-[#0C447C] pointer-events-none"
                          />
                          <span className="truncate">{c.CustName}</span>
                        </div>
                        <span className="font-mono text-slate-400 shrink-0">{c.CustCode}</span>
                      </button>
                    );
                  })}
              </div>

              {/* Manual custom customer entry */}
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-2.5 space-y-1.5">
                <div className="font-semibold text-slate-700">หรือเพิ่มชื่อลูกค้า/ร้านค้าเอง (นอกระบบ)</div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={customCustName}
                    onChange={e => setCustomCustName(e.target.value)}
                    placeholder="ชื่อร้าน / ชื่อลูกค้า"
                    className="flex-1 min-w-[180px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                  />
                  <input
                    type="number"
                    min="0"
                    step="100"
                    value={customCustAmount}
                    onChange={e => setCustomCustAmount(e.target.value)}
                    placeholder="งบ (บาท)"
                    className="w-28 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-right tabular-nums"
                  />
                  <button
                    type="button"
                    disabled={!customCustName.trim()}
                    onClick={addCustomCustomerToBasket}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 font-semibold hover:bg-slate-100 disabled:opacity-40"
                  >
                    + ใส่ตะกร้า
                  </button>
                </div>
              </div>

              {/* Selected Customer Basket */}
              {pendingCustomers.length > 0 && (
                <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-[#0C447C]">
                      รายชื่อที่เลือกไว้ ({pendingCustomers.length} ราย) — ระบุงบประมาณรายร้านได้
                    </span>
                    <button
                      type="button"
                      onClick={() => setPendingCustomers([])}
                      className="text-[11px] text-slate-500 hover:text-red-600"
                    >
                      ล้างทั้งหมด
                    </button>
                  </div>
                  <div className="max-h-36 overflow-y-auto space-y-1">
                    {pendingCustomers.map((p, idx) => (
                      <div
                        key={p.key}
                        className="flex items-center gap-2 bg-white rounded border border-slate-200 px-2 py-1"
                      >
                        <span className="text-slate-400 w-5 text-right shrink-0">{idx + 1}.</span>
                        <span className="flex-1 truncate font-medium text-slate-800" title={p.custName}>
                          {p.custName}
                        </span>
                        {p.custCode && (
                          <span className="font-mono text-[10px] text-slate-400 shrink-0">{p.custCode}</span>
                        )}
                        <input
                          type="number"
                          min="0"
                          step="100"
                          value={p.amount}
                          onChange={e => {
                            const val = e.target.value;
                            setPendingCustomers(prev =>
                              prev.map(item => (item.key === p.key ? { ...item, amount: val } : item)),
                            );
                          }}
                          placeholder="งบ (บาท)"
                          className="w-24 rounded border border-slate-300 px-1.5 py-0.5 text-right tabular-nums"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setPendingCustomers(prev => prev.filter(item => item.key !== p.key))
                          }
                          className="p-0.5 text-slate-400 hover:text-red-600 shrink-0"
                          title="เอาออก"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Optional template save name */}
              <div className="rounded-lg border border-indigo-200 bg-indigo-50/50 p-2.5 flex flex-wrap items-center gap-2">
                <BookmarkPlus size={14} className="text-indigo-700 shrink-0" />
                <input
                  type="text"
                  value={templateSaveName}
                  onChange={e => setTemplateSaveName(e.target.value)}
                  placeholder="ชื่อชุดเทมเพลทลูกค้า (ถ้าต้องการบันทึกไว้ใช้ซ้ำภายหลัง)"
                  className="flex-1 min-w-[220px] rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs"
                />
              </div>
            </div>

            <div className="px-4 py-3 border-t flex flex-wrap items-center justify-between gap-2 bg-slate-50">
              <button
                type="button"
                onClick={() => setTemplateModalMode('CUSTOMER_SET')}
                className="px-3 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 text-indigo-800 text-xs font-semibold hover:bg-indigo-100"
              >
                ดึงจากเทมเพลทลูกค้า
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setEventModalOpen(false)}
                  className="px-3 py-1.5 rounded-lg border text-xs"
                >
                  ยกเลิก
                </button>
                <button
                  type="button"
                  disabled={pendingCustomers.length === 0 && !customCustName.trim()}
                  onClick={handleAddAndSaveCustomerTemplate}
                  className="px-3 py-1.5 rounded-lg border border-indigo-600 bg-white text-indigo-700 text-xs font-bold hover:bg-indigo-50 disabled:opacity-50"
                  title="เพิ่มลูกค้าลงตารางและบันทึกชุดรายชื่อนี้เป็นเทมเพลทใช้ซ้ำ"
                >
                  เพิ่ม &amp; บันทึกเป็นเทมเพลท
                </button>
                <button
                  type="button"
                  disabled={pendingCustomers.length === 0 && !customCustName.trim()}
                  onClick={handleAddSalesEvents}
                  className="px-4 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold disabled:opacity-50"
                >
                  เพิ่มลูกค้า ({pendingCustomers.length + (customCustName.trim() ? 1 : 0)} ราย)
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {templateModalMode && (
        <PromoTemplateManagerModal
          mode={templateModalMode}
          database={database}
          regions={regions}
          currentBagItems={pb.bagItems}
          currentBagMeta={{ bagSectionSubtitle: pb.bagSectionSubtitle, bagUnitPriceLabel: pb.bagUnitPriceLabel }}
          currentSalesEvents={pb.salesEvents}
          onApplyBagTemplate={handleApplyBagTemplate}
          onApplyCustomerTemplate={handleApplyCustomerTemplate}
          onClose={() => setTemplateModalMode(null)}
        />
      )}

      {showPrint && (
        <PromoBreakdownPrintModal
          plan={plan}
          allocations={allocations}
          breakdown={pb}
          onClose={() => setShowPrint(false)}
        />
      )}
    </div>
  );
}
