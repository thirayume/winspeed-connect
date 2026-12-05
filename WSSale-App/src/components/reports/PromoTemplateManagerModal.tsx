import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BookmarkPlus,
  Check,
  GripVertical,
  Plus,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { fetchGiveawayItems, req } from '../../services/api';
import type { GiveawayItem } from '../../types';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import {
  compareBagFormulaLabels,
  formatBagMasterLabel,
  formatPromoUnitPriceLabel,
  parsePromoUnitPrice,
  reorderList,
  type BudgetPromoTemplate,
  type PromoBagTemplateItem,
  type PromoBreakdownBagItem,
  type PromoBreakdownEventItem,
  type PromoCustomerTemplateItem,
} from '../../utils/budgetPlan';

const LOCAL_FALLBACK_KEY = 'wf_budget_promo_templates_v1';

interface PromoTemplateManagerModalProps {
  mode: 'BAG_SET' | 'CUSTOMER_SET';
  database?: string;
  regions: string[];
  currentBagItems: PromoBreakdownBagItem[];
  currentBagMeta: { bagSectionSubtitle: string; bagUnitPrice?: number; bagUnitPriceLabel: string };
  currentSalesEvents: PromoBreakdownEventItem[];
  onApplyBagTemplate: (
    items: PromoBagTemplateItem[],
    replaceMode: 'append' | 'replace',
    meta?: { bagSectionSubtitle?: string; bagUnitPrice?: number; bagUnitPriceLabel?: string },
  ) => void;
  onApplyCustomerTemplate: (
    items: PromoCustomerTemplateItem[],
    opts: { targetRegion: string; includeAmounts: boolean },
  ) => void;
  onClose: () => void;
}

function readLocalTemplates(type: 'BAG_SET' | 'CUSTOMER_SET'): BudgetPromoTemplate[] {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_FALLBACK_KEY) || '[]');
    if (!Array.isArray(raw)) return [];
    return raw.filter((t: any) => t && t.templateType === type);
  } catch {
    return [];
  }
}

function writeLocalTemplates(allForType: BudgetPromoTemplate[], type: 'BAG_SET' | 'CUSTOMER_SET') {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_FALLBACK_KEY) || '[]');
    const others = Array.isArray(raw) ? raw.filter((t: any) => t && t.templateType !== type) : [];
    localStorage.setItem(LOCAL_FALLBACK_KEY, JSON.stringify([...others, ...allForType]));
  } catch {
    /* ignore storage quota */
  }
}

export function PromoTemplateManagerModal({
  mode,
  database,
  regions,
  currentBagItems,
  currentBagMeta,
  currentSalesEvents,
  onApplyBagTemplate,
  onApplyCustomerTemplate,
  onClose,
}: PromoTemplateManagerModalProps) {
  const [templates, setTemplates] = useState<BudgetPromoTemplate[]>([]);
  const [tableReady, setTableReady] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [selectedId, setSelectedId] = useState<string | number | null>(null);
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [metaSubtitle, setMetaSubtitle] = useState(currentBagMeta.bagSectionSubtitle || 'ขนาด 12x3x17');
  const [metaUnitPrice, setMetaUnitPrice] = useState<string>(() =>
    String(parsePromoUnitPrice(currentBagMeta.bagUnitPrice, currentBagMeta.bagUnitPriceLabel, 11)),
  );
  const [bagDraftItems, setBagDraftItems] = useState<PromoBagTemplateItem[]>([]);
  const [custDraftItems, setCustDraftItems] = useState<PromoCustomerTemplateItem[]>([]);
  const [dragIdx, setDragIdx] = useState<number | null>(null);

  // Snapshot filter when saving from current 1.3 events
  const [snapshotRegion, setSnapshotRegion] = useState<string>('ALL');
  // Target region when applying CUSTOMER_SET
  const [applyTargetRegion, setApplyTargetRegion] = useState<string>('KEEP');

  // Inline master adders
  const [showAdder, setShowAdder] = useState(false);
  const [giveawayCatalog, setGiveawayCatalog] = useState<GiveawayItem[]>([]);
  const [giveawaySearch, setGiveawaySearch] = useState('');
  const [pickedGoods, setPickedGoods] = useState<Set<number>>(new Set());

  const [custSearch, setCustSearch] = useState('');
  const [custResults, setCustResults] = useState<Array<{ CustID: number; CustCode: string; CustName: string }>>([]);
  const [custDefaultRegion, setCustDefaultRegion] = useState<string>(regions[0] || '');
  const [pickedCustMap, setPickedCustMap] = useState<Map<number, { CustID: number; CustCode: string; CustName: string }>>(new Map());

  const loadTemplateIntoEditor = (tpl: BudgetPromoTemplate | null) => {
    if (!tpl) {
      setSelectedId('NEW');
      setName('');
      setNote('');
      setMetaSubtitle(currentBagMeta.bagSectionSubtitle || 'ขนาด 12x3x17');
      setMetaUnitPrice(String(parsePromoUnitPrice(currentBagMeta.bagUnitPrice, currentBagMeta.bagUnitPriceLabel, 11)));
      setBagDraftItems([]);
      setCustDraftItems([]);
      return;
    }
    setSelectedId(tpl.templateId);
    setName(tpl.name || '');
    setNote(tpl.note || '');
    if (mode === 'BAG_SET') {
      setMetaSubtitle(tpl.meta?.bagSectionSubtitle || 'ขนาด 12x3x17');
      setMetaUnitPrice(String(parsePromoUnitPrice(tpl.meta?.bagUnitPrice, tpl.meta?.bagUnitPriceLabel, 11)));
      setBagDraftItems(((tpl.items || []) as PromoBagTemplateItem[]).map(i => ({ ...i })));
    } else {
      setCustDraftItems(((tpl.items || []) as PromoCustomerTemplateItem[]).map(i => ({ ...i })));
    }
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    req<{ data: BudgetPromoTemplate[]; tableReady: boolean }>(`/budget/promo-templates?type=${mode}`)
      .then(res => {
        if (!alive) return;
        const ready = res.tableReady !== false;
        setTableReady(ready);
        const list = ready ? (res.data || []) : readLocalTemplates(mode);
        setTemplates(list);
        loadTemplateIntoEditor(list[0] || null);
      })
      .catch(() => {
        if (!alive) return;
        setTableReady(false);
        const local = readLocalTemplates(mode);
        setTemplates(local);
        loadTemplateIntoEditor(local[0] || null);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [mode]);

  useEffect(() => {
    if (!showAdder || mode !== 'BAG_SET' || giveawayCatalog.length > 0) return;
    fetchGiveawayItems()
      .then(items => setGiveawayCatalog(Array.isArray(items) ? items : []))
      .catch(() => setGiveawayCatalog([]));
  }, [showAdder, mode, giveawayCatalog.length]);

  useEffect(() => {
    if (!showAdder || mode !== 'CUSTOMER_SET') return;
    const t = setTimeout(() => {
      req<any[]>(`/budget/customers?q=${encodeURIComponent(custSearch.trim())}`)
        .then(res => setCustResults(Array.isArray(res) ? res : []))
        .catch(() => setCustResults([]));
    }, 200);
    return () => clearTimeout(t);
  }, [showAdder, mode, custSearch]);

  const filteredGiveaways = useMemo(() => {
    const q = giveawaySearch.trim().toLowerCase();
    return giveawayCatalog.filter(g => {
      if (g.ItemType !== 'BAG' && !q) return false;
      if (!q) return true;
      return (
        String(g.GoodName || '').toLowerCase().includes(q) ||
        String(g.ItemName || '').toLowerCase().includes(q) ||
        String(g.GoodCode || '').toLowerCase().includes(q)
      );
    });
  }, [giveawayCatalog, giveawaySearch]);

  const handleCreateFromCurrent = () => {
    setSelectedId('NEW');
    setError('');
    setNotice('');
    if (mode === 'BAG_SET') {
      setName(`ชุดกระเป๋ามาตรฐาน (${currentBagItems.length} รายการ)`);
      setNote('');
      setMetaSubtitle(currentBagMeta.bagSectionSubtitle || 'ขนาด 12x3x17');
      setMetaUnitPrice(String(parsePromoUnitPrice(currentBagMeta.bagUnitPrice, currentBagMeta.bagUnitPriceLabel, 11)));
      setBagDraftItems(
        currentBagItems.map(it => ({
          goodId: it.goodId,
          goodCode: it.goodCode,
          brand: it.brand,
          label: it.label,
          isCustom: it.isCustom,
        })),
      );
    } else {
      const filtered = snapshotRegion === 'ALL'
        ? currentSalesEvents
        : currentSalesEvents.filter(ev => ev.region === snapshotRegion);
      const scopeLabel = snapshotRegion === 'ALL' ? 'ทุกภาค' : snapshotRegion;
      setName(`ชุดลูกค้าจัดงานขาย (${scopeLabel})`);
      setNote('');
      setCustDraftItems(
        filtered.map(ev => ({
          custId: ev.custId,
          custCode: ev.custCode,
          custName: ev.custName,
          region: ev.region,
          defaultAmount: Number(ev.amount || 0),
        })),
      );
    }
  };

  const handleSaveTemplate = async () => {
    if (!name.trim()) {
      setError('กรุณาระบุชื่อเทมเพลท');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    const parsedUnitPrice = parsePromoUnitPrice(metaUnitPrice, undefined, 11);
    const payload = mode === 'BAG_SET'
      ? {
          templateType: 'BAG_SET' as const,
          name: name.trim(),
          note: note.trim(),
          meta: {
            bagSectionSubtitle: metaSubtitle.trim(),
            bagUnitPrice: parsedUnitPrice,
            bagUnitPriceLabel: formatPromoUnitPriceLabel(parsedUnitPrice, 'ใบ'),
          },
          items: bagDraftItems,
        }
      : {
          templateType: 'CUSTOMER_SET' as const,
          name: name.trim(),
          note: note.trim(),
          items: custDraftItems,
        };

    const saveLocalFallback = () => {
      const isNew = selectedId === 'NEW' || selectedId == null;
      const saved: BudgetPromoTemplate = {
        templateId: isNew ? `local_${Date.now()}` : selectedId,
        ...payload,
        region: '',
        updatedAt: new Date().toISOString(),
        isLocalFallback: true,
      };
      const next = isNew
        ? [saved, ...templates]
        : templates.map(t => (t.templateId === selectedId ? saved : t));
      writeLocalTemplates(next, mode);
      setTemplates(next);
      setSelectedId(saved.templateId);
      setNotice('บันทึกเทมเพลทลงเบราว์เซอร์เรียบร้อย (แนะนำรัน Migration 296 เพื่อแชร์ข้ามเครื่อง)');
    };

    try {
      if (!tableReady || String(selectedId || '').startsWith('local_')) {
        saveLocalFallback();
        return;
      }
      const isNew = selectedId === 'NEW' || selectedId == null;
      const bodyJson = JSON.stringify({ ...payload, expectedDatabase: database });
      const saved = isNew
        ? await req<BudgetPromoTemplate>('/budget/promo-templates', {
            method: 'POST',
            body: bodyJson,
          })
        : await req<BudgetPromoTemplate>(`/budget/promo-templates/${selectedId}`, {
            method: 'PUT',
            body: bodyJson,
          });
      const next = isNew
        ? [saved, ...templates]
        : templates.map(t => (t.templateId === saved.templateId ? saved : t));
      setTemplates(next);
      setSelectedId(saved.templateId);
      setNotice('บันทึกเทมเพลทลงฐานข้อมูลเรียบร้อย');
    } catch (e: any) {
      if (e?.data?.code === 'MIGRATION_296_REQUIRED' || e?.status === 503) {
        setTableReady(false);
        saveLocalFallback();
      } else {
        setError(e?.message || 'บันทึกเทมเพลทไม่สำเร็จ');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteTemplate = async () => {
    if (!selectedId || selectedId === 'NEW') return;
    setSaving(true);
    setError('');
    try {
      if (!tableReady || String(selectedId).startsWith('local_')) {
        const next = templates.filter(t => t.templateId !== selectedId);
        writeLocalTemplates(next, mode);
        setTemplates(next);
        loadTemplateIntoEditor(next[0] || null);
        return;
      }
      await req(`/budget/promo-templates/${selectedId}`, {
        method: 'DELETE',
        body: JSON.stringify({ expectedDatabase: database }),
      });
      const next = templates.filter(t => t.templateId !== selectedId);
      setTemplates(next);
      loadTemplateIntoEditor(next[0] || null);
      setNotice('ลบเทมเพลทเรียบร้อยแล้ว');
    } catch (e) {
      setError((e as Error).message || 'ลบเทมเพลทไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  const handleAddPickedGoodsToTemplate = () => {
    const existingIds = new Set(bagDraftItems.map(i => i.goodId).filter((x): x is number => x != null));
    const additions: PromoBagTemplateItem[] = [];
    for (const g of giveawayCatalog) {
      const gid = Number(g.GoodID);
      if (!pickedGoods.has(gid) || existingIds.has(gid)) continue;
      additions.push({
        goodId: gid,
        goodCode: String(g.GoodCode || ''),
        brand: String(g.Brand || ''),
        label: formatBagMasterLabel(g),
        isCustom: false,
      });
    }
    if (additions.length > 0) {
      setBagDraftItems(prev => [...prev, ...additions]);
    }
    setPickedGoods(new Set());
    setShowAdder(false);
  };

  const handleAddPickedCustomersToTemplate = () => {
    if (pickedCustMap.size === 0) return;
    const targetRegion = custDefaultRegion || regions[0] || '';
    const additions: PromoCustomerTemplateItem[] = Array.from(pickedCustMap.values()).map(c => ({
      custId: Number(c.CustID),
      custCode: String(c.CustCode || ''),
      custName: String(c.CustName || ''),
      region: targetRegion,
      defaultAmount: 0,
    }));
    setCustDraftItems(prev => [...prev, ...additions]);
    setPickedCustMap(new Map());
    setShowAdder(false);
  };

  const itemCount = mode === 'BAG_SET' ? bagDraftItems.length : custDraftItems.length;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl shadow-2xl w-full max-w-5xl h-[88vh] flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b flex items-center justify-between bg-slate-50">
          <div>
            <h3 className="font-bold text-base text-[#0C447C]">
              {mode === 'BAG_SET'
                ? 'จัดการเทมเพลท 1.1 กระเป๋ากระสอบ (สร้าง / แก้ไข / จัดเรียง / ดึงใช้งาน)'
                : 'จัดการเทมเพลท 1.3 ชุดรายชื่อลูกค้าจัดงานขาย'}
            </h3>
            <p className="text-xs text-slate-500">
              บันทึกเป็นเทมเพลทมาตรฐานเพื่อนำกลับมาใช้, ปรับแก้ลำดับ, หรือต่อยอดในปีต่อๆ ไปได้อย่างรวดเร็ว
            </p>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200">
            <X size={18} />
          </button>
        </div>

        {!tableReady && (
          <div className="px-5 py-2 bg-amber-50 border-b border-amber-200 text-xs text-amber-900">
            หมายเหตุ: ฐานข้อมูลยังไม่ได้รัน Migration 296 (<code className="font-mono">wf.BudgetPromoTemplate</code>) ระบบบันทึกเทมเพลทชั่วคราวบนเบราว์เซอร์ให้ใช้งานต่อได้ทันที
          </div>
        )}

        <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
          {/* Left sidebar: list */}
          <div className="w-full md:w-72 border-b md:border-b-0 md:border-r bg-slate-50/70 p-3 flex flex-col gap-2.5 overflow-y-auto shrink-0">
            <button
              type="button"
              onClick={() => {
                loadTemplateIntoEditor(null);
                setError('');
                setNotice('');
              }}
              className="w-full px-3 py-2 rounded-lg bg-[#0C447C] text-white text-xs font-bold flex items-center justify-center gap-1.5 hover:opacity-95"
            >
              <Plus size={14} /> สร้างเทมเพลทใหม่
            </button>
            <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-2 space-y-1.5">
              {mode === 'CUSTOMER_SET' && (
                <select
                  value={snapshotRegion}
                  onChange={e => setSnapshotRegion(e.target.value)}
                  className="w-full rounded border border-blue-200 bg-white px-2 py-1 text-xs"
                >
                  <option value="ALL">ดึงลูกค้าจากทุกภาคในตาราง ({currentSalesEvents.length})</option>
                  {regions.map(r => (
                    <option key={r} value={r}>
                      เฉพาะ {r} ({currentSalesEvents.filter(e => e.region === r).length})
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={handleCreateFromCurrent}
                className="w-full px-2.5 py-1.5 rounded-lg border border-blue-300 bg-white text-[#0C447C] text-xs font-bold flex items-center justify-center gap-1 hover:bg-blue-100"
              >
                <BookmarkPlus size={14} /> ดึงชุดจากตารางปัจจุบันมาบันทึก
              </button>
            </div>

            <div className="text-[11px] font-bold text-slate-500 uppercase tracking-wide pt-1">
              เทมเพลทที่บันทึกไว้ ({templates.length})
            </div>
            {loading && <div className="text-xs text-slate-400 py-4 text-center">กำลังโหลด...</div>}
            {!loading && templates.length === 0 && (
              <div className="text-xs text-slate-400 py-4 text-center border rounded-lg bg-white">
                ยังไม่มีเทมเพลทที่บันทึกไว้
              </div>
            )}
            <div className="space-y-1.5">
              {templates.map(tpl => {
                const active = tpl.templateId === selectedId;
                return (
                  <button
                    key={String(tpl.templateId)}
                    type="button"
                    onClick={() => {
                      loadTemplateIntoEditor(tpl);
                      setError('');
                      setNotice('');
                    }}
                    className={`w-full text-left rounded-xl border p-2.5 transition-colors ${
                      active ? 'bg-blue-50 border-[#0C447C]' : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-bold text-xs text-slate-900 truncate">{tpl.name}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">
                      {(tpl.items || []).length} รายการ
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right pane: editor + apply */}
          <div className="flex-1 flex flex-col overflow-hidden">
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {error && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</div>}
              {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{notice}</div>}

              <div className="grid sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block font-bold text-slate-700 mb-1">ชื่อเทมเพลท *</label>
                  <input
                    type="text"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder={mode === 'BAG_SET' ? 'เช่น ชุดกระเป๋ามาตรฐาน ปี 2569' : 'เช่น ชุดลูกค้าจัดงานขาย ภาคเหนือ'}
                    className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 mb-1">หมายเหตุเทมเพลท</label>
                  <input
                    type="text"
                    value={note}
                    onChange={e => setNote(e.target.value)}
                    placeholder="คำอธิบายเพิ่มเติม (ไม่บังคับ)"
                    className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-sm"
                  />
                </div>
                {mode === 'BAG_SET' && (
                  <>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">หัวข้อย่อยขนาด (ใน 1.1)</label>
                      <input
                        type="text"
                        value={metaSubtitle}
                        onChange={e => setMetaSubtitle(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-bold text-slate-700 mb-1">ราคาต่อหน่วยกระเป๋า (บาท/ใบ)</label>
                      <ThaiNumberInput
                        decimals="auto"
                        maxDecimals={2}
                        min={0}
                        value={metaUnitPrice}
                        onChange={setMetaUnitPrice}
                        ariaLabel="ราคาต่อหน่วยกระเป๋า (บาท/ใบ)"
                        className="w-full rounded-lg border border-slate-300 px-3 py-1.5 text-xs"
                      />
                    </div>
                  </>
                )}
              </div>

              {/* Toolbar for items inside template */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t">
                <span className="text-xs font-bold text-slate-700">
                  รายการในเทมเพลท ({itemCount} รายการ) — ลากจับจุดหรือกด ↑ ↓ เพื่อจัดลำดับได้
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {mode === 'BAG_SET' && (
                    <button
                      type="button"
                      onClick={() =>
                        setBagDraftItems(prev => [...prev].sort((a, b) => compareBagFormulaLabels(a.label, b.label)))
                      }
                      className="px-2.5 py-1 rounded border border-slate-300 bg-white text-xs font-semibold text-slate-700 flex items-center gap-1 hover:bg-slate-50"
                    >
                      <ArrowUpDown size={12} /> เรียงตามสูตร (N-P-K)
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowAdder(v => !v)}
                    className="px-2.5 py-1 rounded border border-blue-300 bg-blue-50 text-xs font-bold text-[#0C447C] flex items-center gap-1 hover:bg-blue-100"
                  >
                    <Plus size={12} /> {mode === 'BAG_SET' ? 'เลือกเพิ่มจากของแถม' : 'เลือกลูกค้าหลายราย'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (mode === 'BAG_SET') {
                        setBagDraftItems(prev => [...prev, { goodId: null, goodCode: '', brand: '', label: 'รายการกระเป๋าอื่นๆ', isCustom: true }]);
                      } else {
                        setCustDraftItems(prev => [...prev, { custId: null, custCode: '', custName: 'ลูกค้าใหม่', region: regions[0] || '', defaultAmount: 0 }]);
                      }
                    }}
                    className="px-2.5 py-1 rounded border border-slate-300 bg-white text-xs font-semibold text-slate-700 flex items-center gap-1 hover:bg-slate-50"
                  >
                    <Plus size={12} /> เพิ่มรายการกำหนดเอง
                  </button>
                </div>
              </div>

              {/* Inline master adder */}
              {showAdder && mode === 'BAG_SET' && (
                <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <Search size={14} className="text-slate-400" />
                    <input
                      type="text"
                      value={giveawaySearch}
                      onChange={e => setGiveawaySearch(e.target.value)}
                      placeholder="ค้นหาสูตรกระเป๋าในข้อมูลหลัก..."
                      className="flex-1 rounded border border-slate-300 bg-white px-2.5 py-1 text-xs"
                    />
                    <button
                      type="button"
                      onClick={handleAddPickedGoodsToTemplate}
                      className="px-3 py-1 rounded bg-[#0C447C] text-white text-xs font-bold"
                    >
                      เพิ่มที่เลือก ({pickedGoods.size})
                    </button>
                  </div>
                  <div className="max-h-40 overflow-y-auto bg-white border rounded-lg divide-y">
                    {filteredGiveaways.map(g => {
                      const gid = Number(g.GoodID);
                      const checked = pickedGoods.has(gid);
                      return (
                        <label key={gid} className="flex items-center justify-between px-3 py-1.5 text-xs hover:bg-slate-50 cursor-pointer">
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setPickedGoods(prev => {
                                  const next = new Set(prev);
                                  if (next.has(gid)) next.delete(gid);
                                  else next.add(gid);
                                  return next;
                                })
                              }
                            />
                            <span className="font-medium">{formatBagMasterLabel(g)}</span>
                            <span className="text-slate-400">({g.GoodCode})</span>
                          </span>
                          <span className="text-[10px] text-[#0C447C]">{g.Brand}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {showAdder && mode === 'CUSTOMER_SET' && (
                <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={custDefaultRegion}
                      onChange={e => setCustDefaultRegion(e.target.value)}
                      className="rounded border border-slate-300 bg-white px-2 py-1 text-xs"
                    >
                      {regions.map(r => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                    <input
                      type="text"
                      value={custSearch}
                      onChange={e => setCustSearch(e.target.value)}
                      placeholder="ค้นหาชื่อร้าน / รหัสลูกค้า (ติ๊กได้หลายรายข้ามการค้นหา)..."
                      className="flex-1 min-w-[200px] rounded border border-slate-300 bg-white px-2.5 py-1 text-xs"
                    />
                    <button
                      type="button"
                      onClick={handleAddPickedCustomersToTemplate}
                      className="px-3 py-1 rounded bg-[#0C447C] text-white text-xs font-bold"
                    >
                      เพิ่มลูกค้าที่เลือก ({pickedCustMap.size})
                    </button>
                  </div>
                  <div className="max-h-40 overflow-y-auto bg-white border rounded-lg divide-y">
                    {custResults.map(c => {
                      const cid = Number(c.CustID);
                      const checked = pickedCustMap.has(cid);
                      return (
                        <label key={cid} className="flex items-center justify-between px-3 py-1.5 text-xs hover:bg-slate-50 cursor-pointer">
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setPickedCustMap(prev => {
                                  const next = new Map(prev);
                                  if (next.has(cid)) next.delete(cid);
                                  else next.set(cid, c);
                                  return next;
                                })
                              }
                            />
                            <span className="font-medium">{c.CustName}</span>
                          </span>
                          <span className="font-mono text-slate-400">{c.CustCode}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Reorderable items list */}
              <div className="border rounded-xl divide-y bg-white">
                {itemCount === 0 && (
                  <div className="p-6 text-center text-xs text-slate-400">
                    ยังไม่มีรายการในเทมเพลทนี้ กดปุ่มเพิ่มรายการด้านบน หรือดึงจากตารางปัจจุบัน
                  </div>
                )}
                {mode === 'BAG_SET' &&
                  bagDraftItems.map((it, idx) => (
                    <div
                      key={`${it.goodId ?? 'c'}_${idx}`}
                      draggable
                      onDragStart={() => setDragIdx(idx)}
                      onDragOver={e => e.preventDefault()}
                      onDrop={() => {
                        if (dragIdx != null && dragIdx !== idx) {
                          setBagDraftItems(prev => reorderList(prev, dragIdx, idx));
                        }
                        setDragIdx(null);
                      }}
                      className="flex items-center gap-2 px-2.5 py-1.5 hover:bg-slate-50 text-xs"
                    >
                      <GripVertical size={14} className="text-slate-400 cursor-grab shrink-0" />
                      <span className="w-6 text-slate-400 tabular-nums">{idx + 1}.</span>
                      <input
                        type="text"
                        value={it.label}
                        onChange={e =>
                          setBagDraftItems(prev =>
                            prev.map((row, rIdx) => (rIdx === idx ? { ...row, label: e.target.value } : row)),
                          )
                        }
                        className="flex-1 rounded border border-slate-200 px-2 py-1 text-xs"
                      />
                      <span className="text-[10px] text-slate-400 shrink-0 w-24 truncate text-right">
                        {it.brand || (it.isCustom ? 'กำหนดเอง' : '')}
                      </span>
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => setBagDraftItems(prev => reorderList(prev, idx, idx - 1))}
                          className="p-1 rounded hover:bg-slate-200 disabled:opacity-30"
                          title="เลื่อนขึ้น"
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={idx === bagDraftItems.length - 1}
                          onClick={() => setBagDraftItems(prev => reorderList(prev, idx, idx + 1))}
                          className="p-1 rounded hover:bg-slate-200 disabled:opacity-30"
                          title="เลื่อนลง"
                        >
                          <ArrowDown size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setBagDraftItems(prev => prev.filter((_, rIdx) => rIdx !== idx))}
                          className="p-1 rounded text-slate-400 hover:text-red-600"
                          title="ลบ"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
                {mode === 'CUSTOMER_SET' &&
                  custDraftItems.map((it, idx) => (
                    <div
                      key={`${it.custId ?? 'c'}_${idx}`}
                      draggable
                      onDragStart={() => setDragIdx(idx)}
                      onDragOver={e => e.preventDefault()}
                      onDrop={() => {
                        if (dragIdx != null && dragIdx !== idx) {
                          setCustDraftItems(prev => reorderList(prev, dragIdx, idx));
                        }
                        setDragIdx(null);
                      }}
                      className="flex flex-wrap sm:flex-nowrap items-center gap-2 px-2.5 py-1.5 hover:bg-slate-50 text-xs"
                    >
                      <GripVertical size={14} className="text-slate-400 cursor-grab shrink-0" />
                      <span className="w-6 text-slate-400 tabular-nums">{idx + 1}.</span>
                      <input
                        type="text"
                        value={it.custName}
                        onChange={e =>
                          setCustDraftItems(prev =>
                            prev.map((row, rIdx) => (rIdx === idx ? { ...row, custName: e.target.value } : row)),
                          )
                        }
                        className="flex-1 min-w-[140px] rounded border border-slate-200 px-2 py-1 text-xs"
                      />
                      <select
                        value={it.region}
                        onChange={e =>
                          setCustDraftItems(prev =>
                            prev.map((row, rIdx) => (rIdx === idx ? { ...row, region: e.target.value } : row)),
                          )
                        }
                        className="rounded border border-slate-200 px-2 py-1 text-xs"
                      >
                        {regions.map(r => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={it.defaultAmount}
                        onChange={val =>
                          setCustDraftItems(prev =>
                            prev.map((row, rIdx) =>
                              rIdx === idx ? { ...row, defaultAmount: Math.max(0, Number(val || 0)) } : row,
                            ),
                          )
                        }
                        placeholder="ยอดเริ่มต้น (บาท)"
                        className="w-28 rounded border border-slate-200 px-2 py-1 text-right tabular-nums text-xs"
                      />
                      <div className="flex items-center gap-0.5 shrink-0">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => setCustDraftItems(prev => reorderList(prev, idx, idx - 1))}
                          className="p-1 rounded hover:bg-slate-200 disabled:opacity-30"
                        >
                          <ArrowUp size={12} />
                        </button>
                        <button
                          type="button"
                          disabled={idx === custDraftItems.length - 1}
                          onClick={() => setCustDraftItems(prev => reorderList(prev, idx, idx + 1))}
                          className="p-1 rounded hover:bg-slate-200 disabled:opacity-30"
                        >
                          <ArrowDown size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setCustDraftItems(prev => prev.filter((_, rIdx) => rIdx !== idx))}
                          className="p-1 rounded text-slate-400 hover:text-red-600"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  ))}
              </div>
            </div>

            {/* Bottom Footer */}
            <div className="px-4 py-3 border-t bg-slate-50 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={handleSaveTemplate}
                  className="px-3.5 py-1.5 rounded-lg bg-[#0C447C] text-white text-xs font-bold flex items-center gap-1.5 hover:opacity-95 disabled:opacity-50"
                >
                  <Save size={14} /> บันทึกเทมเพลท
                </button>
                {selectedId && selectedId !== 'NEW' && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={handleDeleteTemplate}
                    className="px-2.5 py-1.5 rounded-lg border border-red-200 text-red-700 text-xs font-semibold hover:bg-red-50 disabled:opacity-50"
                  >
                    ลบเทมเพลท
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {mode === 'BAG_SET' ? (
                  <>
                    <button
                      type="button"
                      disabled={bagDraftItems.length === 0}
                      onClick={() => {
                        const numPrice = parsePromoUnitPrice(metaUnitPrice, undefined, 11);
                        onApplyBagTemplate(bagDraftItems, 'append', {
                          bagSectionSubtitle: metaSubtitle,
                          bagUnitPrice: numPrice,
                          bagUnitPriceLabel: formatPromoUnitPriceLabel(numPrice, 'ใบ'),
                        });
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-xs font-bold hover:bg-emerald-100 disabled:opacity-50"
                    >
                      <Check size={13} className="inline mr-1" /> นำเข้าแบบเพิ่มต่อท้าย 1.1
                    </button>
                    <button
                      type="button"
                      disabled={bagDraftItems.length === 0}
                      onClick={() => {
                        const numPrice = parsePromoUnitPrice(metaUnitPrice, undefined, 11);
                        onApplyBagTemplate(bagDraftItems, 'replace', {
                          bagSectionSubtitle: metaSubtitle,
                          bagUnitPrice: numPrice,
                          bagUnitPriceLabel: formatPromoUnitPriceLabel(numPrice, 'ใบ'),
                        });
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-50"
                    >
                      นำเข้าแทนที่ชุด 1.1 (เก็บยอดที่กรอกไว้)
                    </button>
                  </>
                ) : (
                  <>
                    <select
                      value={applyTargetRegion}
                      onChange={e => setApplyTargetRegion(e.target.value)}
                      className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs"
                    >
                      <option value="KEEP">ใช้ตามภาคเดิมในเทมเพลท</option>
                      {regions.map(r => (
                        <option key={r} value={r}>นำเข้าทั้งหมดไปที่: {r}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={custDraftItems.length === 0}
                      onClick={() => {
                        onApplyCustomerTemplate(custDraftItems, {
                          targetRegion: applyTargetRegion,
                          includeAmounts: false,
                        });
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-800 text-xs font-bold hover:bg-emerald-100 disabled:opacity-50"
                    >
                      นำเข้าเฉพาะรายชื่อ (ยอด 0)
                    </button>
                    <button
                      type="button"
                      disabled={custDraftItems.length === 0}
                      onClick={() => {
                        onApplyCustomerTemplate(custDraftItems, {
                          targetRegion: applyTargetRegion,
                          includeAmounts: true,
                        });
                        onClose();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 disabled:opacity-50"
                    >
                      นำเข้าพร้อมยอดเริ่มต้น
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
