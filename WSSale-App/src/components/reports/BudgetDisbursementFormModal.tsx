import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Plus, Receipt, Trash2, X } from 'lucide-react';
import { req } from '../../services/api';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { ThaiMoneyInput } from '../ui/ThaiMoneyInput';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import {
  ANNUAL_BUDGET_SECTION_DEFS,
  formatReportNumber,
  normalizePromoBreakdown,
  sortPromoAllocations,
} from '../../utils/budgetPlan';
import {
  DESCRIPTION_PRESETS,
  DISBURSEMENT_SCOPE_DEFS,
  PROMO_CATEGORY_DEFS,
  THAI_MONTHS_FULL,
  computeDisbursementRollup,
  type BudgetDisbursement,
  type DisbursementScopeType,
} from '../../utils/budgetDisbursement';

interface DraftLine {
  targetKey: string;
  targetLabel: string;
  region: string;
  custId: number | null;
  custCode: string;
  goodId: number | null;
  plannedBudget: number | null;
  plannedQty: number | null;
  alreadySpent: number;
  quantity: string;
  amount: string;
  note: string;
  isCustomRow?: boolean;
}

interface BudgetDisbursementFormModalProps {
  plan: any;
  allocations: { Region: string; Amount: number }[];
  existingDisbursements: BudgetDisbursement[];
  database?: string;
  initialEdit?: BudgetDisbursement | null;
  initialPreset?: {
    scopeType?: DisbursementScopeType;
    region?: string;
    targetKey?: string;
    description?: string;
    disburseMonth?: number;
  } | null;
  onSaved: () => void;
  onClose: () => void;
}

export function BudgetDisbursementFormModal({
  plan,
  allocations,
  existingDisbursements,
  database,
  initialEdit,
  initialPreset,
  onSaved,
  onClose,
}: BudgetDisbursementFormModalProps) {
  const sortedAllocs = useMemo(() => sortPromoAllocations(allocations || []), [allocations]);
  const regions = useMemo(() => sortedAllocs.map(a => String(a.Region)).filter(Boolean), [sortedAllocs]);
  const pb = useMemo(() => normalizePromoBreakdown(plan?.document?.promoBreakdown, regions), [plan, regions]);

  const defaultRegion = useMemo(() => {
    if (initialEdit?.region && regions.includes(initialEdit.region)) return initialEdit.region;
    if (initialPreset?.region && regions.includes(initialPreset.region)) return initialPreset.region;
    const firstWithEvents = regions.find(r => pb.salesEvents.some(e => e.region === r));
    return firstWithEvents || regions[0] || '';
  }, [initialEdit, initialPreset, regions, pb.salesEvents]);

  const currentMonth = Number(new Date().getMonth() + 1) || 1;
  const initialScope: DisbursementScopeType =
    initialEdit?.scopeType || initialPreset?.scopeType || 'PROMO_CUSTOMER';

  const [disburseMonth, setDisburseMonth] = useState<number>(
    initialEdit?.disburseMonth || initialPreset?.disburseMonth || currentMonth,
  );
  const [disburseDate, setDisburseDate] = useState<string>(initialEdit?.disburseDate || '');
  const [pvNumber, setPvNumber] = useState<string>(initialEdit?.pvNumber || '');
  const [scopeType, setScopeType] = useState<DisbursementScopeType>(initialScope);
  const [region, setRegion] = useState<string>(defaultRegion);
  const [description, setDescription] = useState<string>(
    initialEdit?.description ?? initialPreset?.description ?? (initialScope === 'PROMO_CUSTOMER' ? 'จัดงานขาย' : ''),
  );
  const [remark, setRemark] = useState<string>(initialEdit?.remark || '');
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [customCustInput, setCustomCustInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const presetRowRef = useRef<HTMLTableRowElement | null>(null);
  const scrolledPresetRef = useRef(false);

  useEffect(() => {
    if (scrolledPresetRef.current || !initialPreset?.targetKey || !presetRowRef.current) return;
    scrolledPresetRef.current = true;
    presetRowRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [lines, initialPreset?.targetKey]);

  // Exclude the item being edited from "already spent" so user sees true remaining
  const rollupWithoutSelf = useMemo(() => {
    const others = initialEdit
      ? existingDisbursements.filter(d => d.disbursementId !== initialEdit.disbursementId)
      : existingDisbursements;
    return computeDisbursementRollup(plan, sortedAllocs, others);
  }, [plan, sortedAllocs, existingDisbursements, initialEdit]);

  // Build line grid whenever scope or region changes
  useEffect(() => {
    const existingByTarget = new Map<string, BudgetDisbursement['items'][number]>();
    if (initialEdit && initialEdit.scopeType === scopeType) {
      for (const it of initialEdit.items || []) {
        const itRegion = String(it.region || initialEdit.region || '');
        if (!['PROMO_CUSTOMER', 'PROMO_BAG_ITEM', 'PROMO_CATEGORY'].includes(scopeType) || itRegion === region) {
          existingByTarget.set(String(it.targetKey), it);
        }
      }
    }

    if (scopeType === 'PROMO_CUSTOMER') {
      const evs = pb.salesEvents.filter(e => e.region === region);
      const next: DraftLine[] = [];
      let hasOther = false;
      for (const ev of evs) {
        const isOther = ev.custName.trim() === 'อื่นๆ';
        if (isOther) hasOther = true;
        const tKey = isOther ? 'OTHER' : ev.id;
        const match = existingByTarget.get(tKey) || existingByTarget.get(ev.id);
        const stat = rollupWithoutSelf.byCustomer[`${region}::${ev.id}`] || {
          plannedBudget: Number(ev.amount || 0),
          spent: 0,
        };
        next.push({
          targetKey: tKey,
          targetLabel: ev.custName,
          region,
          custId: ev.custId,
          custCode: ev.custCode,
          goodId: null,
          plannedBudget: Number(ev.amount || 0),
          plannedQty: null,
          alreadySpent: stat.spent,
          quantity: '',
          amount: match ? String(match.amount) : '',
          note: match?.note || '',
        });
      }
      if (!hasOther) {
        const matchOther = existingByTarget.get('OTHER');
        const otherStat = rollupWithoutSelf.byCustomer[`${region}::OTHER`] || { spent: 0 };
        next.push({
          targetKey: 'OTHER',
          targetLabel: 'อื่นๆ (นอกรายชื่อ / โอนงบ)',
          region,
          custId: null,
          custCode: '',
          goodId: null,
          plannedBudget: 0,
          plannedQty: null,
          alreadySpent: otherStat.spent,
          quantity: '',
          amount: matchOther ? String(matchOther.amount) : '',
          note: matchOther?.note || '',
        });
      }
      // Re-attach any custom ad-hoc customer lines from initialEdit
      for (const [k, it] of existingByTarget.entries()) {
        if (!next.some(l => l.targetKey === k)) {
          next.push({
            targetKey: k,
            targetLabel: it.targetLabel,
            region,
            custId: it.custId ?? null,
            custCode: it.custCode || '',
            goodId: null,
            plannedBudget: null,
            plannedQty: null,
            alreadySpent: 0,
            quantity: '',
            amount: String(it.amount),
            note: it.note || '',
            isCustomRow: true,
          });
        }
      }
      setLines(next);
      return;
    }

    if (scopeType === 'PROMO_BAG_ITEM') {
      const next: DraftLine[] = pb.bagItems.map(b => {
        const match = existingByTarget.get(b.id);
        const stat = rollupWithoutSelf.byBagItem[`${region}::${b.id}`] || { spentAmount: 0, spentQty: 0 };
        return {
          targetKey: b.id,
          targetLabel: b.label,
          region,
          custId: null,
          custCode: '',
          goodId: b.goodId,
          plannedBudget: null,
          plannedQty: Number(b.qtyByRegion?.[region] || 0),
          alreadySpent: stat.spentAmount,
          quantity: match?.quantity != null ? String(match.quantity) : '',
          amount: match ? String(match.amount) : '',
          note: match?.note || '',
        };
      });
      const matchOther = existingByTarget.get('OTHER');
      const otherStat = rollupWithoutSelf.byBagItem[`${region}::OTHER`] || { spentAmount: 0 };
      next.push({
        targetKey: 'OTHER',
        targetLabel: 'อื่นๆ / เหมาจ่ายค่ากระเป๋า',
        region,
        custId: null,
        custCode: '',
        goodId: null,
        plannedBudget: Number(pb.bagAmountByRegion?.[region] || 0),
        plannedQty: null,
        alreadySpent: otherStat.spentAmount,
        quantity: matchOther?.quantity != null ? String(matchOther.quantity) : '',
        amount: matchOther ? String(matchOther.amount) : '',
        note: matchOther?.note || '',
      });
      setLines(next);
      return;
    }

    if (scopeType === 'PROMO_CATEGORY') {
      const next: DraftLine[] = PROMO_CATEGORY_DEFS.map(def => {
        const match = existingByTarget.get(def.key);
        const stat = rollupWithoutSelf.byRegionCategory[`${region}::${def.key}`] || {
          plannedBudget: 0,
          spent: 0,
        };
        return {
          targetKey: def.key,
          targetLabel: def.title,
          region,
          custId: null,
          custCode: '',
          goodId: null,
          plannedBudget: stat.plannedBudget,
          plannedQty: null,
          alreadySpent: stat.spent,
          quantity: '',
          amount: match ? String(match.amount) : '',
          note: match?.note || '',
        };
      });
      setLines(next);
      return;
    }

    // ANNUAL_SECTION
    const sections: any[] = Array.isArray(plan?.document?.annualBudget?.sections)
      ? plan.document.annualBudget.sections
      : ANNUAL_BUDGET_SECTION_DEFS.map(s => ({ ...s, amount: 0 }));
    const next: DraftLine[] = sections.map(sec => {
      const key = String(sec.key);
      const match = existingByTarget.get(key);
      const stat = rollupWithoutSelf.bySection[key] || { budget: Number(sec.amount || 0), spent: 0 };
      return {
        targetKey: key,
        targetLabel: `${sec.sectionNo}. ${sec.title}`,
        region: key === 'promo_gifts' ? region : '',
        custId: null,
        custCode: '',
        goodId: null,
        plannedBudget: stat.budget,
        plannedQty: null,
        alreadySpent: stat.spent,
        quantity: '',
        amount: match ? String(match.amount) : '',
        note: match?.note || '',
      };
    });
    setLines(next);
  }, [scopeType, region, pb, plan, rollupWithoutSelf, initialEdit]);

  const handleAddCustomCustomerLine = () => {
    const trimmed = customCustInput.trim();
    if (!trimmed) return;
    setLines(prev => [
      ...prev,
      {
        targetKey: `custom_${Date.now()}`,
        targetLabel: trimmed,
        region,
        custId: null,
        custCode: '',
        goodId: null,
        plannedBudget: 0,
        plannedQty: null,
        alreadySpent: 0,
        quantity: '',
        amount: '',
        note: '',
        isCustomRow: true,
      },
    ]);
    setCustomCustInput('');
  };

  const activeItems = useMemo(
    () => lines.filter(l => Number(l.amount) > 0),
    [lines],
  );

  const totalSatang = useMemo(
    () => activeItems.reduce((s, l) => s + Math.round(Number(l.amount || 0) * 100), 0),
    [activeItems],
  );

  const overBudgetWarnings = useMemo(() => {
    const list: string[] = [];
    for (const l of activeItems) {
      if (l.plannedBudget != null && l.plannedBudget > 0) {
        const after = l.alreadySpent + Number(l.amount || 0);
        if (after > l.plannedBudget + 0.005) {
          list.push(
            `${l.targetLabel}: ตัดรวม ${formatReportNumber(after)} เกินงบตั้งไว้ ${formatReportNumber(l.plannedBudget)}`,
          );
        }
      }
    }
    return list;
  }, [activeItems]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (!description.trim()) {
      setError('กรุณาระบุชื่อรายการ');
      return;
    }
    if (activeItems.length === 0) {
      setError('กรุณากรอกจำนวนเงินอย่างน้อย 1 รายการ (มากกว่า 0 บาท)');
      return;
    }
    setSaving(true);
    setError('');
    try {
      const payload = {
        expectedDatabase: database,
        disburseMonth,
        disburseDate: disburseDate.trim() || null,
        pvNumber: pvNumber.trim() || null,
        scopeType,
        sectionKey:
          scopeType === 'ANNUAL_SECTION'
            ? activeItems.length === 1
              ? activeItems[0].targetKey
              : null
            : 'promo_gifts',
        region: scopeType === 'ANNUAL_SECTION' ? (region || null) : region,
        description: description.trim(),
        remark: remark.trim() || null,
        items: activeItems.map(l => ({
          targetKey: l.targetKey,
          targetLabel: l.targetLabel,
          region: l.region || null,
          custId: l.custId,
          custCode: l.custCode || null,
          goodId: l.goodId,
          quantity: l.quantity.trim() === '' ? null : Number(l.quantity),
          amount: Math.round(Number(l.amount) * 100) / 100,
          note: l.note.trim() || null,
        })),
      };
      if (initialEdit) {
        await req(`/budget/plans/${plan.PlanId}/disbursements/${initialEdit.disbursementId}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
      } else {
        await req(`/budget/plans/${plan.PlanId}/disbursements`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      onSaved();
    } catch (err) {
      setError((err as Error).message || 'บันทึกรายการตัดคุมงบไม่สำเร็จ');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-3 sm:p-4">
      <form
        onSubmit={handleSubmit}
        className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[92vh] flex flex-col overflow-hidden"
      >
        <div className="px-5 py-3.5 border-b flex items-center justify-between bg-slate-50">
          <div className="flex items-center gap-2">
            <Receipt size={18} className="text-[#0C447C]" />
            <h3 className="font-bold text-base text-[#0C447C]">
              {initialEdit ? `แก้ไขเอกสารตัดคุมงบ #${initialEdit.disbursementId}` : 'บันทึกรายการตัดคุมงบ / ตัดใช้ (PV)'}
            </h3>
          </div>
          <button type="button" onClick={onClose} className="p-1.5 text-slate-500 hover:bg-slate-200 rounded-lg">
            <X size={18} />
          </button>
        </div>

        <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1 text-xs">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-red-700 font-medium">
              {error}
            </div>
          )}

          {/* Header metadata */}
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">เดือนที่ตัดงบ *</label>
              <select
                value={disburseMonth}
                onChange={e => setDisburseMonth(Number(e.target.value))}
                className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm bg-white"
              >
                {THAI_MONTHS_FULL.map((mName, idx) => (
                  <option key={idx + 1} value={idx + 1}>
                    {idx + 1}. {mName}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">วันที่เอกสาร (ถ้ามี)</label>
              <ThaiDatePicker
                value={disburseDate}
                onChange={val => {
                  setDisburseDate(val);
                  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(val);
                  if (m) setDisburseMonth(Number(m[2]));
                }}
                placeholder="วว/ดด/ปปปป"
                ariaLabel="วันที่เอกสาร"
                className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-[#0C447C]"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">
                หมายเลข PV / เอกสารอ้างอิง <span className="text-slate-400 font-normal">(แสดงในช่องหมายเหตุรายงาน)</span>
              </label>
              <input
                type="text"
                value={pvNumber}
                onChange={e => setPvNumber(e.target.value)}
                placeholder="เช่น PV6902-079"
                maxLength={100}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">ชื่อรายการ *</label>
              <input
                type="text"
                value={description}
                onChange={e => setDescription(e.target.value)}
                placeholder="เช่น จัดงานขาย, ตัดงบจัดทำเสื้อและกระเป๋า"
                maxLength={300}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
              <div className="flex flex-wrap gap-1 mt-1.5">
                {DESCRIPTION_PRESETS.map(p => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setDescription(p)}
                    className={`px-2 py-0.5 rounded-full border text-[11px] ${
                      description === p
                        ? 'bg-[#0C447C] text-white border-[#0C447C]'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">หมายเหตุเพิ่มเติม</label>
              <input
                type="text"
                value={remark}
                onChange={e => setRemark(e.target.value)}
                placeholder="คำอธิบายเพิ่มเติม (ถ้ามี)"
                maxLength={500}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
          </div>

          {/* 4-Way Scope Picker */}
          <div className="space-y-1.5">
            <label className="block font-semibold text-slate-700">เลือกประเภทงบประมาณที่ต้องการตัด *</label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {DISBURSEMENT_SCOPE_DEFS.map(def => {
                const active = scopeType === def.key;
                return (
                  <button
                    key={def.key}
                    type="button"
                    onClick={() => setScopeType(def.key)}
                    className={`text-left rounded-xl border p-2.5 transition-colors ${
                      active
                        ? 'border-[#0C447C] bg-blue-50/70 ring-1 ring-[#0C447C]'
                        : 'border-slate-200 bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className={`font-bold text-xs ${active ? 'text-[#0C447C]' : 'text-slate-800'}`}>
                      {def.label}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5 leading-snug">{def.hint}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Region Selector when applicable */}
          {scopeType !== 'ANNUAL_SECTION' && (
            <div className="flex flex-wrap items-center gap-3 bg-slate-50 border border-slate-200 rounded-xl p-3">
              <label className="font-bold text-slate-700">ภาค / หน่วยงาน:</label>
              <select
                value={region}
                onChange={e => setRegion(e.target.value)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-semibold text-[#0C447C]"
              >
                {regions.map(r => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
              {rollupWithoutSelf.byRegion[region] && (
                <span className="text-slate-600 ml-auto tabular-nums">
                  วงเงินภาค {region}:{' '}
                  <strong className="text-[#0C447C]">
                    {formatReportNumber(rollupWithoutSelf.byRegion[region].budget)}
                  </strong>{' '}
                  · คงเหลือก่อนรายการนี้:{' '}
                  <strong
                    className={
                      rollupWithoutSelf.byRegion[region].remaining < 0 ? 'text-red-600' : 'text-emerald-700'
                    }
                  >
                    {formatReportNumber(rollupWithoutSelf.byRegion[region].remaining)}
                  </strong>{' '}
                  บาท
                </span>
              )}
            </div>
          )}

          {/* Target Allocation Grid */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-3 py-2 bg-slate-100 border-b flex items-center justify-between">
              <span className="font-bold text-slate-700">
                ระบุยอดตัดใช้ตามรายการเป้าหมาย (กรอกเฉพาะแถวที่ต้องการตัดในใบนี้ — บิลเดียวตัดหลายรายพร้อมกันได้)
              </span>
              <span className="font-bold text-[#0C447C] tabular-nums">
                รวม {(totalSatang / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท
              </span>
            </div>
            <div className="max-h-72 overflow-y-auto">
              <table className="w-full text-xs border-collapse">
                <thead className="bg-slate-50 text-slate-600 border-b sticky top-0">
                  <tr>
                    <th className="p-2 text-left">รายการเป้าหมาย</th>
                    <th className="p-2 text-right w-28">
                      {scopeType === 'PROMO_BAG_ITEM' ? 'แผน (ใบ)' : 'งบตั้งไว้'}
                    </th>
                    <th className="p-2 text-right w-28">ตัดใช้แล้ว</th>
                    <th className="p-2 text-right w-28">คงเหลือ</th>
                    {scopeType === 'PROMO_BAG_ITEM' && (
                      <th className="p-2 text-right w-28">จำนวนตัด (ใบ)</th>
                    )}
                    <th className="p-2 text-right w-36">ตัดใช้ครั้งนี้ (บาท)</th>
                    <th className="p-2 text-left w-36">หมายเหตุย่อย</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {lines.length === 0 ? (
                    <tr>
                      <td colSpan={scopeType === 'PROMO_BAG_ITEM' ? 7 : 6} className="p-4 text-center text-slate-400">
                        ยังไม่มีรายการในหมวดนี้ (ยังสามารถเพิ่มรายชื่อ หรือตัดลง "อื่นๆ" ได้)
                      </td>
                    </tr>
                  ) : (
                    lines.map((l, idx) => {
                      const amt = Number(l.amount || 0);
                      const remBefore = l.plannedBudget != null ? l.plannedBudget - l.alreadySpent : null;
                      const remAfter = remBefore != null ? remBefore - amt : null;
                      const isOver = remAfter != null && remAfter < -0.005 && amt > 0;
                      const isPresetTarget = Boolean(initialPreset?.targetKey && l.targetKey === initialPreset.targetKey);
                      return (
                        <tr
                          key={l.targetKey}
                          ref={isPresetTarget ? presetRowRef : undefined}
                          className={
                            isPresetTarget
                              ? 'bg-blue-100/70 ring-1 ring-inset ring-[#0C447C]'
                              : amt > 0
                                ? 'bg-blue-50/40'
                                : 'hover:bg-slate-50'
                          }
                        >
                          <td className="p-2 font-medium text-slate-800">
                            <div className="flex items-center justify-between gap-1">
                              <span>{l.targetLabel}</span>
                              {l.isCustomRow && (
                                <button
                                  type="button"
                                  onClick={() => setLines(prev => prev.filter((_, i) => i !== idx))}
                                  className="text-slate-400 hover:text-red-600"
                                  title="ลบแถว"
                                >
                                  <Trash2 size={12} />
                                </button>
                              )}
                            </div>
                          </td>
                          <td className="p-2 text-right tabular-nums text-slate-600">
                            {scopeType === 'PROMO_BAG_ITEM'
                              ? l.plannedQty != null && l.plannedQty > 0
                                ? formatReportNumber(l.plannedQty, '-')
                                : l.plannedBudget
                                  ? `${formatReportNumber(l.plannedBudget)} บ.`
                                  : '-'
                              : l.plannedBudget != null
                                ? formatReportNumber(l.plannedBudget, '0')
                                : '-'}
                          </td>
                          <td className="p-2 text-right tabular-nums text-slate-600">
                            {formatReportNumber(l.alreadySpent, '-')}
                          </td>
                          <td
                            className={`p-2 text-right tabular-nums font-semibold ${
                              remBefore != null && remBefore < 0 ? 'text-red-600' : 'text-emerald-700'
                            }`}
                          >
                            {remBefore != null ? formatReportNumber(remBefore, '0') : '-'}
                          </td>
                          {scopeType === 'PROMO_BAG_ITEM' && (
                            <td className="p-1.5">
                              <ThaiNumberInput
                                decimals="auto"
                                maxDecimals={2}
                                min={0}
                                value={l.quantity}
                                onChange={v => {
                                  setLines(prev =>
                                    prev.map((row, i) => (i === idx ? { ...row, quantity: v } : row)),
                                  );
                                }}
                                placeholder="0"
                                className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-right tabular-nums"
                              />
                            </td>
                          )}
                          <td className="p-1.5">
                            <ThaiMoneyInput
                              value={l.amount}
                              onChange={v => {
                                setLines(prev =>
                                  prev.map((row, i) => (i === idx ? { ...row, amount: v } : row)),
                                );
                              }}
                              ariaLabel={`ตัดใช้ ${l.targetLabel}`}
                              placeholder="0.00"
                              className={`w-full rounded border px-2 py-1 text-right tabular-nums font-semibold ${
                                isOver
                                  ? 'border-amber-400 bg-amber-50 text-amber-900'
                                  : amt > 0
                                    ? 'border-[#0C447C] bg-white text-[#0C447C]'
                                    : 'border-slate-300 bg-white'
                              }`}
                            />
                          </td>
                          <td className="p-1.5">
                            <input
                              type="text"
                              value={l.note}
                              onChange={e => {
                                const v = e.target.value;
                                setLines(prev =>
                                  prev.map((row, i) => (i === idx ? { ...row, note: v } : row)),
                                );
                              }}
                              placeholder="หมายเหตุ"
                              maxLength={300}
                              className="w-full rounded border border-slate-200 bg-white px-2 py-1"
                            />
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>

            {scopeType === 'PROMO_CUSTOMER' && (
              <div className="p-2.5 bg-slate-50 border-t flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={customCustInput}
                  onChange={e => setCustomCustInput(e.target.value)}
                  placeholder="เพิ่มชื่อร้าน/ลูกค้าเพิ่มเติม (ถ้าไม่อยู่ในรายการ)"
                  className="flex-1 min-w-[200px] rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                />
                <button
                  type="button"
                  disabled={!customCustInput.trim()}
                  onClick={handleAddCustomCustomerLine}
                  className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-slate-700 font-semibold hover:bg-slate-100 disabled:opacity-40 inline-flex items-center gap-1"
                >
                  <Plus size={13} /> เพิ่มรายชื่อ
                </button>
              </div>
            )}
          </div>

          {overBudgetWarnings.length > 0 && (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-amber-900 flex items-start gap-2">
              <AlertTriangle size={16} className="shrink-0 mt-0.5 text-amber-600" />
              <div>
                <div className="font-bold">แจ้งเตือนยอดตัดใช้เกินงบที่ตั้งไว้ (ยังสามารถบันทึกคุมยอดจริงได้):</div>
                <ul className="list-disc pl-4 mt-0.5 space-y-0.5 text-[11px]">
                  {overBudgetWarnings.map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t bg-slate-50 flex items-center justify-between gap-3">
          <div className="text-xs text-slate-600">
            เลือกรายการแล้ว <strong className="text-[#0C447C]">{activeItems.length}</strong> รายการ · ยอดรวม{' '}
            <strong className="text-[#0C447C] tabular-nums">
              {(totalSatang / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </strong>{' '}
            บาท
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-100"
            >
              ยกเลิก
            </button>
            <button
              type="submit"
              disabled={saving || activeItems.length === 0}
              className="px-4 py-2 rounded-lg bg-[#0C447C] text-white text-xs font-bold hover:opacity-95 disabled:opacity-50"
            >
              {saving ? 'กำลังบันทึก...' : initialEdit ? 'บันทึกการแก้ไข' : 'บันทึกตัดคุมงบ'}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
