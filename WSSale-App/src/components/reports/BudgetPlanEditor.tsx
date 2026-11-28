import { req } from '../../services/api';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X, Trash2, Save, Plus, AlertTriangle, RotateCcw, Users, FileText } from 'lucide-react';
import { useUnsavedChanges } from '../../hooks/useUnsavedChanges';
import { appConfirm } from '../ui/AppAlert';
import { ThaiMoneyInput } from '../ui/ThaiMoneyInput';
import {
  beYear,
  createDefaultAnnualBudget,
  DEFAULT_PROMO_REGIONS,
  formatResolvedPositionTitle,
  formatThaiMoney,
  type AnnualBudgetConfig,
  type AnnualBudgetSection,
  type BudgetForm,
  type BudgetOrgDirectory,
  type BudgetOrgManager,
  type BudgetSettingsDefaults,
} from '../../utils/budgetPlan';

const inputCls = 'min-w-0 w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm disabled:bg-slate-50';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-sm font-semibold text-slate-700 space-y-1">
      <span>{label}</span>
      {children}
    </label>
  );
}

type PreviousYearInfo = {
  found: boolean;
  periodYear: number;
  planId: number | null;
  status: string | null;
  sections: Record<string, number>;
  inspectorCoordAmount: number | null;
};

function SupervisorDropdown({
  value,
  managers,
  disabled,
  ariaLabel,
  onChange,
}: {
  value: string;
  managers: BudgetOrgManager[];
  disabled: boolean;
  ariaLabel: string;
  onChange: (nextValue: string) => void;
}) {
  const parts = value ? value.split('/').map(s => s.trim()).filter(Boolean) : [];
  const primary = parts[0] || '';
  const secondary = parts[1] || '';
  const [showSecond, setShowSecond] = useState(() => parts.length > 1);

  useEffect(() => {
    if (parts.length > 1) setShowSecond(true);
  }, [parts.length]);

  const emit = (p1: string, p2: string) => {
    const cleaned = [p1.trim(), p2.trim()].filter(Boolean);
    onChange(cleaned.join(' / '));
  };

  const renderSelect = (
    current: string,
    label: string,
    onSelect: (v: string) => void,
  ) => {
    const known = managers.some(m => m.DisplayName === current);
    return (
      <select
        aria-label={label}
        disabled={disabled}
        value={current}
        onChange={e => onSelect(e.target.value)}
        className={inputCls}
      >
        <option value="">-- เลือกผู้กำกับดูแล (Tier 1–3) --</option>
        {current && !known && <option value={current}>{current}</option>}
        {managers.map(m => (
          <option key={m.Id} value={m.DisplayName}>
            {m.DisplayName} (@{m.Username} · T{m.Tier} {m.PositionName})
          </option>
        ))}
      </select>
    );
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1">
        {renderSelect(primary, ariaLabel, v => emit(v, showSecond ? secondary : ''))}
        {!disabled && !showSecond && (
          <button
            type="button"
            title="เพิ่มผู้กำกับดูแลร่วม (คนที่ 2)"
            onClick={() => setShowSecond(true)}
            className="shrink-0 rounded-lg border border-slate-200 bg-slate-50 hover:bg-blue-50 px-2 py-2 text-[11px] font-bold text-[#0C447C]"
          >
            + ร่วม
          </button>
        )}
      </div>
      {showSecond && (
        <div className="flex items-center gap-1">
          {renderSelect(secondary, `${ariaLabel} (ร่วม)`, v => emit(primary, v))}
          {!disabled && (
            <button
              type="button"
              title="นำผู้กำกับดูแลคนที่ 2 ออก"
              onClick={() => {
                setShowSecond(false);
                emit(primary, '');
              }}
              className="shrink-0 rounded-lg border border-slate-200 bg-white hover:bg-red-50 p-2 text-slate-400 hover:text-red-500"
            >
              <X size={14} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function BudgetPlanEditor({
  initial,
  branches = [],
  budgetDefaults,
  orgDirectory,
  editable,
  isNew = false,
  onClose,
  onSave,
}: {
  initial: BudgetForm;
  branches?: { PositionCode: string; PositionName: string }[];
  branchLocked?: boolean;
  budgetDefaults?: BudgetSettingsDefaults;
  orgDirectory?: BudgetOrgDirectory | null;
  editable: boolean;
  isNew?: boolean;
  onClose: () => void;
  onSave: (form: BudgetForm, reason: string) => Promise<void>;
}) {
  const initialAnnual = initial.document.annualBudget || createDefaultAnnualBudget(initial.periodYear, budgetDefaults);
  const requesterPosCode = orgDirectory?.resolvedSigners?.requester?.positionCode;
  const preferredInitialBranch = requesterPosCode && branches.some(b => b.PositionCode === requesterPosCode)
    ? requesterPosCode
    : (branches[0]?.PositionCode || '');
  const initialBranch = initial.branchPositionCode || preferredInitialBranch;
  const initialAllocations = initial.allocations.length > 0
    ? initial.allocations
    : DEFAULT_PROMO_REGIONS.map(region => ({ region, amount: '0.00' }));

  const [form, setForm] = useState<BudgetForm>(() => ({
    ...initial,
    branchPositionCode: initialBranch,
    allocations: initialAllocations,
    document: {
      ...initial.document,
      annualBudget: initialAnnual,
    },
  }));
  const [baseline] = useState(() => JSON.stringify({
    ...initial,
    branchPositionCode: initialBranch,
    allocations: initialAllocations,
    document: { ...initial.document, annualBudget: initialAnnual },
  }));
  const [reason, setReason] = useState(isNew ? `ตั้งงบประมาณประจำปี พ.ศ. ${beYear(initial.periodYear)}` : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [prevYearInfo, setPrevYearInfo] = useState<PreviousYearInfo | null>(null);
  const [section3Touched, setSection3Touched] = useState(false);
  const [touchedSigners, setTouchedSigners] = useState<Record<string, boolean>>({});
  const dialog = useRef<HTMLDivElement>(null);

  const managers = orgDirectory?.managers || [];

  useEffect(() => {
    dialog.current?.querySelector<HTMLElement>('input:not(:disabled),button:not(:disabled)')?.focus();
  }, []);

  // Keep branchPositionCode silently auto-bound without showing it in UI
  useEffect(() => {
    if (!form.branchPositionCode && branches.length > 0) {
      setForm(f => (f.branchPositionCode ? f : { ...f, branchPositionCode: branches[0].PositionCode }));
    }
  }, [branches, form.branchPositionCode]);

  // Hydrate position-resolved signers when orgDirectory finishes loading for new plans (or empty signer names)
  useEffect(() => {
    const rs = orgDirectory?.resolvedSigners;
    if (!rs) return;
    setForm(f => {
      const ab = f.document.annualBudget;
      if (!ab) return f;
      const nextSigners = {
        requester: (!touchedSigners.requester && (isNew || !ab.signers.requester.name))
          ? {
              roleLabel: 'ผู้ขอพิจารณาอนุมัติ',
              name: rs.requester.holderName || ab.signers.requester.name,
              title: formatResolvedPositionTitle(rs.requester, ab.signers.requester.title),
            }
          : ab.signers.requester,
        approver: (!touchedSigners.approver && (isNew || !ab.signers.approver.name))
          ? {
              roleLabel: 'ผู้อนุมัติ',
              name: rs.approver.holderName || ab.signers.approver.name,
              title: formatResolvedPositionTitle(rs.approver, ab.signers.approver.title),
            }
          : ab.signers.approver,
        acknowledger: (!touchedSigners.acknowledger && (isNew || !ab.signers.acknowledger.name))
          ? {
              roleLabel: 'รับทราบ',
              name: rs.acknowledger.holderName || ab.signers.acknowledger.name,
              title: formatResolvedPositionTitle(rs.acknowledger, ab.signers.acknowledger.title),
            }
          : ab.signers.acknowledger,
      };
      return {
        ...f,
        document: {
          ...f.document,
          annualBudget: { ...ab, signers: nextSigners },
        },
      };
    });
  }, [orgDirectory, isNew, touchedSigners]);

  // Fetch previous year's budget plan so Section 3 can display & reuse last year's amount
  useEffect(() => {
    let active = true;
    const be = beYear(form.periodYear || 2569);
    const qs = new URLSearchParams({
      year: String(be),
      ...(form.branchPositionCode ? { branchPositionCode: form.branchPositionCode } : {}),
    });
    req<PreviousYearInfo>(`/budget/plans/previous-year?${qs}`)
      .then(res => {
        if (!active) return;
        setPrevYearInfo(res);
        setForm(f => {
          const ab = f.document.annualBudget;
          if (!ab) return f;
          const prevAmt = res.found && res.inspectorCoordAmount != null
            ? Number(res.inspectorCoordAmount).toFixed(2)
            : null;
          const nextSections = ab.sections.map(s => {
            if (s.key !== 'inspector_coord') return s;
            const shouldAutofill = isNew && !section3Touched && prevAmt !== null && Number(s.amount || 0) === 0;
            return {
              ...s,
              prevYearAmount: prevAmt,
              amount: shouldAutofill ? prevAmt : s.amount,
            };
          });
          return {
            ...f,
            document: {
              ...f.document,
              annualBudget: { ...ab, sections: nextSections },
            },
          };
        });
      })
      .catch(() => {
        if (active) setPrevYearInfo(null);
      });
    return () => { active = false; };
  }, [form.periodYear, form.branchPositionCode, isNew, section3Touched]);

  const dirty = editable && JSON.stringify(form) !== baseline;
  useUnsavedChanges(dirty);

  const annualBudget: AnnualBudgetConfig = form.document.annualBudget || createDefaultAnnualBudget(form.periodYear, budgetDefaults);

  const section1Total = form.allocations.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
  const effectiveSections = annualBudget.sections.map(s =>
    s.key === 'promo_gifts' ? { ...s, amount: section1Total.toFixed(2) } : s
  );
  const grandTotal = effectiveSections.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);

  const setField = <K extends keyof BudgetForm>(key: K, val: BudgetForm[K]) =>
    setForm(f => ({ ...f, [key]: val }));

  const updateAnnualBudget = (updater: (ab: AnnualBudgetConfig) => AnnualBudgetConfig) => {
    setForm(f => {
      const currentAb = f.document.annualBudget || createDefaultAnnualBudget(f.periodYear, budgetDefaults);
      return {
        ...f,
        document: {
          ...f.document,
          annualBudget: updater(currentAb),
        },
      };
    });
  };

  const updateSection = (key: string, patch: Partial<AnnualBudgetSection>) => {
    updateAnnualBudget(ab => ({
      ...ab,
      sections: ab.sections.map(s => (s.key === key ? { ...s, ...patch } : s)),
    }));
  };

  const updateSigner = (roleKey: 'requester' | 'approver' | 'acknowledger', name: string) => {
    setTouchedSigners(prev => ({ ...prev, [roleKey]: true }));
    updateAnnualBudget(ab => ({
      ...ab,
      signers: {
        ...ab.signers,
        [roleKey]: {
          ...ab.signers[roleKey],
          name,
        },
      },
    }));
  };

  const handleYearChange = (nextBe: number) => {
    const validBe = beYear(nextBe || 2569);
    setForm(f => {
      const ab = f.document.annualBudget || createDefaultAnnualBudget(validBe, budgetDefaults);
      const nextSections = ab.sections.map(s =>
        s.key === 'calendar_newyear'
          ? { ...s, title: `งบปฏิทินและของขวัญปีใหม่ (ประจำปี พ.ศ. ${validBe + 1})` }
          : s
      );
      return {
        ...f,
        periodYear: validBe,
        title: `แผนงบประมาณประจำปี พ.ศ. ${validBe}`,
        document: {
          ...f.document,
          annualBudget: { ...ab, sections: nextSections },
        },
      };
    });
    if (isNew) {
      setReason(`ตั้งงบประมาณประจำปี พ.ศ. ${validBe}`);
    }
  };

  async function close() {
    if (busy) return;
    if (dirty && !(await appConfirm('มีข้อมูลยังไม่บันทึก ต้องการปิดโดยไม่บันทึกหรือไม่?'))) return;
    onClose();
  }

  async function handleSave() {
    const cleanAllocations = form.allocations.map(a => ({
      region: String(a.region || '').trim(),
      amount: Number(a.amount || 0).toFixed(2),
    }));
    if (cleanAllocations.length < 1 || cleanAllocations.some(a => !a.region)) {
      setError('หมวด 1 ต้องระบุชื่อภาค / หน่วยงานให้ครบ และต้องมีอย่างน้อย 1 แถว');
      return;
    }
    if (new Set(cleanAllocations.map(a => a.region)).size !== cleanAllocations.length) {
      setError('พบชื่อภาค / หน่วยงานซ้ำกันในหมวด 1');
      return;
    }
    const cleanReason = reason.trim() || `ตั้งงบประมาณประจำปี พ.ศ. ${beYear(form.periodYear)}`;
    const requesterPos = orgDirectory?.resolvedSigners?.requester?.positionCode;
    const preferredBranch = requesterPos && branches.some(b => b.PositionCode === requesterPos)
      ? requesterPos
      : (branches[0]?.PositionCode || '');
    const resolvedReviewerId = orgDirectory?.resolvedSigners?.requester?.holderUserId
      ? String(orgDirectory.resolvedSigners.requester.holderUserId)
      : '';
    const resolvedApproverId = orgDirectory?.resolvedSigners?.approver?.holderUserId
      ? String(orgDirectory.resolvedSigners.approver.holderUserId)
      : '';
    const syncedPayload: BudgetForm = {
      ...form,
      periodYear: beYear(form.periodYear),
      channel: form.channel || 'ทั่วไป',
      branchPositionCode: form.branchPositionCode || preferredBranch,
      assignedReviewerId: form.assignedReviewerId || resolvedReviewerId,
      assignedApproverId: form.assignedApproverId || resolvedApproverId,
      title: form.title.trim() || `แผนงบประมาณประจำปี พ.ศ. ${beYear(form.periodYear)}`,
      allocations: cleanAllocations,
      document: {
        ...form.document,
        annualBudget: {
          ...annualBudget,
          sections: effectiveSections.map(s => ({
            ...s,
            amount: Number(s.amount || 0).toFixed(2),
            monthlyLimit: s.monthlyLimit == null || s.monthlyLimit === '' ? null : Number(s.monthlyLimit).toFixed(2),
            prevYearAmount: s.prevYearAmount == null || s.prevYearAmount === '' ? null : Number(s.prevYearAmount).toFixed(2),
          })),
        },
      },
    };

    setBusy(true);
    setError('');
    try {
      await onSave(syncedPayload, cleanReason);
    } catch (e: any) {
      setError(e?.message || 'บันทึกแผนงบประมาณไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  }

  const configuredMonthlyLimit = budgetDefaults?.inspectorMonthlyLimit ?? 30000;
  const resolvedSigners = orgDirectory?.resolvedSigners;

  const signerDefs: {
    key: 'requester' | 'approver' | 'acknowledger';
    heading: string;
    resolved?: BudgetOrgDirectory['resolvedSigners']['requester'];
  }[] = [
    { key: 'requester', heading: '1. ผู้ขอพิจารณาอนุมัติ', resolved: resolvedSigners?.requester },
    { key: 'approver', heading: '2. ผู้อนุมัติ', resolved: resolvedSigners?.approver },
    { key: 'acknowledger', heading: '3. รับทราบ', resolved: resolvedSigners?.acknowledger },
  ];

  return (
    <div
      ref={dialog}
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          void close();
        }
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="budget-editor-title"
      className="fixed inset-0 z-40 bg-slate-900/50 flex items-center justify-center p-2 sm:p-5"
    >
      <div className="w-full max-w-6xl max-h-[94vh] bg-white rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        <header className="px-5 py-4 border-b flex items-center justify-between gap-3 bg-white">
          <div>
            <h2 id="budget-editor-title" className="text-lg font-bold text-[#0C447C] flex items-center gap-2">
              <FileText size={20} />
              {editable ? 'ตั้งงบประมาณประจำปี (แผนรายปี)' : 'รายละเอียดงบประมาณประจำปี'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              ส่วนที่ 1: กำหนดกรอบงบประมาณรายปีทั้ง 8 หมวด และเอกสารลงนาม 3 ท่าน (ระบบบัญชีไทย แสดงคั่นหลักพันและทศนิยม 2 ตำแหน่ง)
            </p>
          </div>
          <button
            type="button"
            aria-label="ปิดรายละเอียดงบประมาณ"
            disabled={busy}
            onClick={close}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100"
          >
            <X size={20} />
          </button>
        </header>

        <div className="overflow-auto p-4 sm:p-6 space-y-5 bg-slate-50 flex-1 min-h-0">
          {error && (
            <p role="alert" className="p-3 text-sm text-red-800 bg-red-50 border border-red-200 rounded-xl">
              {error}
            </p>
          )}

          <fieldset disabled={!editable || busy} className="min-w-0 w-full space-y-5">
            {/* Top metadata: ปี พ.ศ. & หมายเหตุ เท่านั้น */}
            <section className="bg-white rounded-2xl border border-slate-200 p-4">
              <div className="grid sm:grid-cols-4 gap-4 items-start">
                <div className="sm:col-span-1">
                  <Field label="ปี พ.ศ.">
                    <input
                      aria-label="ปีงบประมาณ พ.ศ."
                      type="number"
                      min={2565}
                      max={2600}
                      className={`${inputCls} font-bold text-[#0C447C]`}
                      value={beYear(form.periodYear)}
                      onChange={e => handleYearChange(Number(e.target.value))}
                    />
                  </Field>
                </div>
                <div className="sm:col-span-3">
                  <Field label="หมายเหตุ">
                    <textarea
                      aria-label="หมายเหตุ"
                      rows={2}
                      maxLength={500}
                      placeholder="หมายเหตุเพิ่มเติมสำหรับแผนงบประมาณประจำปี..."
                      className={inputCls}
                      value={form.note}
                      onChange={e => setField('note', e.target.value)}
                    />
                  </Field>
                </div>
              </div>
            </section>

            {/* 8 Budget Sections */}
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-bold text-base text-[#0C447C]">รายการงบประมาณประจำปี (8 หมวด)</h3>
                <div className="text-sm font-bold text-[#0C447C] bg-blue-50 border border-blue-200 rounded-xl px-3.5 py-1.5 tabular-nums">
                  ยอดรวมทั้งสิ้น: {formatThaiMoney(grandTotal)} บาท
                </div>
              </div>

              {effectiveSections.map(sec => {
                if (sec.key === 'promo_gifts') {
                  return (
                    <div key={sec.key} className="bg-white rounded-2xl border border-blue-200 overflow-hidden shadow-xs">
                      <div className="px-4 py-3 bg-blue-50/80 border-b border-blue-100 flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-bold text-sm text-[#0C447C]">
                            1. {sec.title}
                          </div>
                          <p className="text-xs text-slate-600 mt-0.5">
                            กำหนดวงเงินรายปีแยกภาค / หน่วยงาน (สามารถเพิ่ม หรือนำออกได้ แต่ต้องคงเหลืออย่างน้อย 1 แถว)
                          </p>
                        </div>
                        <div className="text-right">
                          <span className="text-[11px] text-slate-500 block">รวมหมวด 1</span>
                          <span className="font-extrabold text-base text-[#0C447C] tabular-nums">
                            {formatThaiMoney(section1Total)} บาท
                          </span>
                        </div>
                      </div>

                      <div className="p-4 space-y-2.5">
                        <div className="text-xs font-bold text-slate-700 mb-1">วงเงินรายปีแยกภาค / หน่วยงาน</div>
                        {form.allocations.map((a, idx) => (
                          <div key={idx} className="grid grid-cols-[1fr_200px_auto] sm:grid-cols-[1fr_240px_auto] gap-2 items-center">
                            <input
                              aria-label={`ภาค / หน่วยงาน ${idx + 1}`}
                              placeholder="ชื่อภาค / หน่วยงาน"
                              maxLength={100}
                              className={inputCls}
                              value={a.region}
                              onChange={e =>
                                setField(
                                  'allocations',
                                  form.allocations.map((v, j) => (j === idx ? { ...v, region: e.target.value } : v))
                                )
                              }
                            />
                            <ThaiMoneyInput
                              ariaLabel={`วงเงิน ${a.region || idx + 1}`}
                              value={a.amount}
                              onChange={val =>
                                setField(
                                  'allocations',
                                  form.allocations.map((v, j) => (j === idx ? { ...v, amount: val } : v))
                                )
                              }
                            />
                            <button
                              type="button"
                              aria-label={`ลบหน่วยงาน ${idx + 1}`}
                              disabled={!editable || busy || form.allocations.length <= 1}
                              title={form.allocations.length <= 1 ? 'ต้องมีวงเงินแยกภาค / หน่วยงานอย่างน้อย 1 แถว' : 'ลบแถวนี้'}
                              onClick={() => {
                                if (form.allocations.length <= 1) return;
                                setField('allocations', form.allocations.filter((_, j) => j !== idx));
                              }}
                              className="p-2 rounded-lg text-red-500 hover:bg-red-50 disabled:opacity-30 disabled:cursor-not-allowed"
                            >
                              <Trash2 size={16} />
                            </button>
                          </div>
                        ))}
                        <div className="pt-1 flex flex-wrap items-center justify-between gap-2">
                          <button
                            type="button"
                            onClick={() => setField('allocations', [...form.allocations, { region: '', amount: '0.00' }])}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50/50 hover:bg-blue-100/70 px-3 py-1.5 text-xs font-bold text-[#0C447C]"
                          >
                            <Plus size={14} /> เพิ่มหน่วยงาน / ภาคอื่น
                          </button>
                          <div className="text-xs text-slate-500">
                            จำนวน {form.allocations.length} หน่วยงาน · รวม <span className="font-bold text-[#0C447C] tabular-nums">{formatThaiMoney(section1Total)}</span> บาท
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }

                const isSection3 = sec.key === 'inspector_coord';
                const isSection4 = sec.key === 'inspector_hospitality';
                const isSection5 = sec.key === 'local_police';
                const isSection6 = sec.key === 'calendar_newyear';
                const secMonthlyAvg = isSection4 ? Number(sec.amount || 0) / Math.max(1, Number(sec.months || 12)) : 0;
                const exceedsLimit = isSection4 && configuredMonthlyLimit > 0 && secMonthlyAvg > configuredMonthlyLimit + 0.005;

                return (
                  <div key={sec.key} className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3 shadow-xs">
                    <div className="grid sm:grid-cols-[1fr_270px_220px] gap-3 items-start">
                      <div>
                        <div className="font-bold text-sm text-slate-900">
                          {sec.sectionNo}. {isSection6 ? `งบปฏิทินและของขวัญปีใหม่ (ประจำปี พ.ศ. ${beYear(form.periodYear) + 1})` : sec.title}
                        </div>
                        {isSection3 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-slate-500">
                              ปกติขอใช้เท่ากับปีก่อนหน้าได้ · กรณีเพิ่มเติมขออนุมัติเป็นกรณีไป
                            </span>
                            {prevYearInfo?.found && prevYearInfo.inspectorCoordAmount != null ? (
                              <span className="inline-flex items-center gap-1.5 rounded-lg bg-blue-50 border border-blue-200 px-2.5 py-1 text-blue-900 font-semibold">
                                ปีก่อนหน้า (พ.ศ. {prevYearInfo.periodYear}):{' '}
                                <span className="tabular-nums font-bold">{formatThaiMoney(prevYearInfo.inspectorCoordAmount)} บาท</span>
                                {editable && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSection3Touched(true);
                                      updateSection('inspector_coord', {
                                        amount: Number(prevYearInfo.inspectorCoordAmount).toFixed(2),
                                        prevYearAmount: Number(prevYearInfo.inspectorCoordAmount).toFixed(2),
                                      });
                                    }}
                                    className="ml-1 inline-flex items-center gap-1 rounded-md bg-[#0C447C] text-white px-2 py-0.5 text-[11px] font-bold hover:bg-blue-800"
                                  >
                                    <RotateCcw size={10} /> ใช้ยอดเท่าปีก่อน
                                  </button>
                                )}
                              </span>
                            ) : (
                              <span className="text-[11px] text-slate-400">
                                (ยังไม่พบข้อมูลงบปีก่อนหน้า พ.ศ. {beYear(form.periodYear) - 1})
                              </span>
                            )}
                          </div>
                        )}
                        {isSection4 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                            <span className="text-slate-600">
                              ลิมิตมาตรฐานจาก App Settings:{' '}
                              <strong className="text-[#0C447C] tabular-nums">{formatThaiMoney(configuredMonthlyLimit)}</strong> บาท/เดือน
                            </span>
                            <label className="inline-flex items-center gap-1 text-slate-700 font-medium">
                              <span>จำนวนเดือน:</span>
                              <input
                                type="number"
                                min={1}
                                max={12}
                                className="w-14 rounded border border-slate-200 px-1.5 py-0.5 text-center text-xs font-bold"
                                value={sec.months ?? 12}
                                onChange={e => {
                                  const m = Math.max(1, Math.min(12, Math.round(Number(e.target.value) || 12)));
                                  const perMonth = Number(sec.monthlyLimit ?? configuredMonthlyLimit);
                                  updateSection('inspector_hospitality', {
                                    months: m,
                                    amount: (perMonth * m).toFixed(2),
                                  });
                                }}
                              />
                            </label>
                            {exceedsLimit && (
                              <span className="inline-flex items-center gap-1 rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                                <AlertTriangle size={12} /> เฉลี่ย {formatThaiMoney(secMonthlyAvg)} บาท/เดือน (เกินลิมิตที่ตั้งไว้)
                              </span>
                            )}
                          </div>
                        )}
                        {isSection5 && (
                          <p className="text-xs text-slate-500 mt-1">
                            ** ตัวเลขปรับเปลี่ยนได้ และตั้งค่าตั้งต้นได้ใน App Settings → งบประมาณ
                          </p>
                        )}
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                          ผู้กำกับดูแล (ระดับ Manager ขึ้นไป Tier 1–3)
                        </label>
                        <SupervisorDropdown
                          ariaLabel={`ผู้กำกับดูแลหมวด ${sec.sectionNo}`}
                          value={sec.supervisor}
                          managers={managers}
                          disabled={!editable || busy}
                          onChange={val => updateSection(sec.key, { supervisor: val })}
                        />
                      </div>

                      <div>
                        <label className="block text-[11px] font-semibold text-slate-500 mb-1 text-right">
                          งบประมาณ (บาท)
                        </label>
                        <ThaiMoneyInput
                          ariaLabel={`งบประมาณหมวด ${sec.sectionNo}`}
                          value={sec.amount}
                          onChange={val => {
                            if (isSection3) setSection3Touched(true);
                            updateSection(sec.key, { amount: val });
                          }}
                        />
                      </div>
                    </div>

                    <input
                      aria-label={`หมายเหตุหมวด ${sec.sectionNo}`}
                      placeholder="หมายเหตุประกอบหมวดงบประมาณ (ถ้ามี)"
                      maxLength={500}
                      className={`${inputCls} text-xs bg-slate-50/70`}
                      value={sec.note}
                      onChange={e => updateSection(sec.key, { note: e.target.value })}
                    />
                  </div>
                );
              })}

              {/* Grand Total Bar */}
              <div className="rounded-2xl bg-[#0C447C] text-white px-5 py-3.5 flex items-center justify-between shadow-sm">
                <span className="font-bold text-sm sm:text-base">รวมงบประมาณประจำปี พ.ศ. {beYear(form.periodYear)} ทั้งสิ้น</span>
                <span className="font-black text-lg sm:text-xl tabular-nums">{formatThaiMoney(grandTotal)} บาท</span>
              </div>
            </section>

            {/* 3 Signers resolved from Org Chart positions */}
            <section className="bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-bold text-sm text-[#0C447C] flex items-center gap-1.5">
                  <Users size={16} /> รายละเอียดผู้ลงนามในเอกสาร (3 ท่าน · อ้างอิงตำแหน่งจากผังองค์กร)
                </h3>
                <span className="text-[11px] text-slate-500">
                  ตั้งค่าตำแหน่งผู้ลงนามได้ที่ App Settings → งบประมาณ (Budget Plan)
                </span>
              </div>
              <div className="grid sm:grid-cols-3 gap-3">
                {signerDefs.map(({ key, heading, resolved }) => {
                  const s = annualBudget.signers[key];
                  const hasUnknownName = s.name && !managers.some(m => m.DisplayName === s.name);
                  return (
                    <div key={key} className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 space-y-2">
                      <div>
                        <div className="text-xs font-bold text-[#0C447C]">{heading}</div>
                        <div className="text-[11px] text-slate-600 mt-0.5">
                          ตำแหน่ง: <span className="font-semibold">{s.title || resolved?.positionName || '—'}</span>
                        </div>
                        {resolved?.usedFallback && (
                          <div className="text-[10px] text-amber-700 font-semibold mt-0.5">
                            * ตำแหน่ง "{resolved.requestedPositionName}" ว่าง จึงใช้ลำดับถัดมาแทนโดยอัตโนมัติ
                          </div>
                        )}
                      </div>
                      <select
                        aria-label={heading}
                        value={s.name}
                        onChange={e => updateSigner(key, e.target.value)}
                        className={inputCls}
                      >
                        <option value="">-- เลือกผู้ลงนามตามตำแหน่ง --</option>
                        {hasUnknownName && <option value={s.name}>{s.name}</option>}
                        {managers.map(m => (
                          <option key={m.Id} value={m.DisplayName}>
                            {m.DisplayName} (@{m.Username} · {m.PositionName})
                          </option>
                        ))}
                      </select>
                    </div>
                  );
                })}
              </div>
            </section>
          </fieldset>
        </div>

        <footer className="border-t px-5 py-3.5 space-y-2.5 bg-white">
          {editable && (
            <input
              aria-label="เหตุผลบันทึกงบประมาณ"
              className={inputCls}
              placeholder="เหตุผลการสร้าง / แก้ไขแผนงบประมาณ"
              maxLength={500}
              value={reason}
              disabled={busy}
              onChange={e => setReason(e.target.value)}
            />
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs text-slate-500 hidden sm:inline">
              หลังตั้งงบประมาณทั้ง 8 หมวดเสร็จแล้ว สามารถต่อยอดแตกรายละเอียดในส่วนที่ 2 ได้ในขั้นตอนถัดไป
            </span>
            <div className="flex justify-end gap-2 ml-auto">
              <button
                type="button"
                className="border border-slate-200 px-4 py-2 rounded-xl text-sm font-semibold text-slate-700 hover:bg-slate-50"
                disabled={busy}
                onClick={close}
              >
                ปิด
              </button>
              {editable && (
                <button
                  type="button"
                  className="bg-[#0C447C] hover:bg-blue-800 text-white px-5 py-2 rounded-xl text-sm font-bold flex items-center gap-2 disabled:opacity-50"
                  disabled={busy}
                  onClick={handleSave}
                >
                  <Save size={16} />
                  {busy ? 'กำลังบันทึก…' : 'บันทึกร่างงบประจำปี'}
                </button>
              )}
            </div>
          </div>
        </footer>
      </div>
    </div>
  );
}
