import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Save, RefreshCw, Calculator, CheckCircle2, Download } from 'lucide-react';
import {
  fetchProductProfitExpenses,
  fetchProductProfitGlValues,
  saveProductProfitExpensesBatch,
  type ProductProfitExpenseMonth,
  type ProductProfitExpenseSaveItem,
  type ProductProfitGlMonth,
} from '../../services/api';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { SearchableSelect } from '../ui/SearchableSelect';
import { appAlert } from '../ui/AppAlert';

const THAI_MONTHS = [
  'มกราคม', 'กุมภาพันธ์', 'มีนาคม', 'เมษายน', 'พฤษภาคม', 'มิถุนายน',
  'กรกฎาคม', 'สิงหาคม', 'กันยายน', 'ตุลาคม', 'พฤศจิกายน', 'ธันวาคม',
];

const SOURCE_OPTIONS: Array<{ value: 'AUTO_705_BAGGED' | 'AUTO_705_ALL' | 'MANUAL'; label: string }> = [
  { value: 'AUTO_705_BAGGED', label: 'อัตโนมัติ (ปุ๋ยบรรจุ)' },
  { value: 'AUTO_705_ALL', label: 'อัตโนมัติ (ทุกกลุ่ม)' },
  { value: 'MANUAL', label: 'กรอกตันผลิตเอง' },
];

type DraftRow = {
  month: number;
  excludeRebateGl: boolean;
  includeFinanceCostGl: boolean;
  sellingExpenseAmt: string;
  adminExpenseAmt: string;
  otherExpenseAmt: string;
  glSellingAll: number;
  glSellingExclRebate: number;
  glRebate536201: number;
  glAdmin: number;
  glOther55: number;
  glFinance56: number;
  producedTonsSource: 'AUTO_705_BAGGED' | 'AUTO_705_ALL' | 'MANUAL';
  producedTonsManual: string;
  baggedTons: number;
  allTons: number;
  note: string;
  updatedAt: string | null;
  updatedByName: string | null;
  prefilledFromGl: boolean;
  dirty: boolean;
};

function fmtNum(n: number, dec = 2) {
  return Number(n || 0).toLocaleString('th-TH', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
}

function fmtSignedDiff(diff: number) {
  const rounded = Math.round(diff * 100) / 100;
  if (rounded === 0) return 'ตรงกับ GL';
  return `ต่าง ${rounded > 0 ? '+' : ''}${fmtNum(rounded)} บ.`;
}

function effectiveTonsOf(r: DraftRow) {
  if (r.producedTonsSource === 'MANUAL') {
    return Number(r.producedTonsManual || 0);
  }
  return r.producedTonsSource === 'AUTO_705_ALL' ? r.allTons : r.baggedTons;
}

function liveGlAmountsOf(r: DraftRow) {
  const selling = Math.round((r.excludeRebateGl ? r.glSellingExclRebate : r.glSellingAll) * 100) / 100;
  const admin = Math.round(r.glAdmin * 100) / 100;
  const other = Math.round((r.glOther55 + (r.includeFinanceCostGl ? r.glFinance56 : 0)) * 100) / 100;
  return { selling, admin, other };
}

function applyGlToRow(r: DraftRow, glData: ProductProfitGlMonth): DraftRow {
  const next: DraftRow = {
    ...r,
    glSellingAll: Number(glData.glSellingAll || 0),
    glSellingExclRebate: Number(glData.glSellingExclRebate || 0),
    glRebate536201: Number(glData.glRebate536201 || 0),
    glAdmin: Number(glData.glAdmin || 0),
    glOther55: Number(glData.glOther55 || 0),
    glFinance56: Number(glData.glFinance56 || 0),
    prefilledFromGl: false,
    dirty: true,
  };
  const gl = liveGlAmountsOf(next);
  return {
    ...next,
    sellingExpenseAmt: String(gl.selling),
    adminExpenseAmt: String(gl.admin),
    otherExpenseAmt: String(gl.other),
  };
}

export function ProductProfitExpenseModal({
  isOpen,
  initialYear,
  onClose,
  onSaved,
}: {
  isOpen: boolean;
  initialYear: number;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [year, setYear] = useState<number>(initialYear || new Date().getFullYear());
  const [rows, setRows] = useState<DraftRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [fetchingGlMonth, setFetchingGlMonth] = useState<number | null>(null);
  const [fetchingGlAll, setFetchingGlAll] = useState(false);
  const [savingAll, setSavingAll] = useState(false);
  const [savedBanner, setSavedBanner] = useState(false);

  const load = useCallback(async (yr: number) => {
    setLoading(true);
    try {
      const res = await fetchProductProfitExpenses(yr);
      setRows(
        (res.months || []).map((m: ProductProfitExpenseMonth) => {
          const excludeRebateGl = m.excludeRebateGl == null ? true : Boolean(m.excludeRebateGl);
          const includeFinanceCostGl = m.includeFinanceCostGl == null ? true : Boolean(m.includeFinanceCostGl);
          const glSellingAll = Number(m.glSellingAll || 0);
          const glSellingExclRebate = Number(m.glSellingExclRebate || 0);
          const glAdmin = Number(m.glAdmin || 0);
          const glOther55 = Number(m.glOther55 || 0);
          const glFinance56 = Number(m.glFinance56 || 0);

          const isSaved = m.isSaved !== undefined ? Boolean(m.isSaved) : Boolean(m.updatedAt);
          const glSell = m.glSellingEffective ?? Math.round((excludeRebateGl ? glSellingExclRebate : glSellingAll) * 100) / 100;
          const glAdm = m.glAdminEffective ?? Math.round(glAdmin * 100) / 100;
          const glOth = m.glOtherEffective ?? Math.round((glOther55 + (includeFinanceCostGl ? glFinance56 : 0)) * 100) / 100;
          const hasGlValue = glSell !== 0 || glAdm !== 0 || glOth !== 0;

          return {
            month: m.month,
            excludeRebateGl,
            includeFinanceCostGl,
            sellingExpenseAmt: isSaved ? String(m.savedSellingExpenseAmt ?? m.sellingExpenseAmt ?? 0) : String(glSell),
            adminExpenseAmt: isSaved ? String(m.savedAdminExpenseAmt ?? m.adminExpenseAmt ?? 0) : String(glAdm),
            otherExpenseAmt: isSaved ? String(m.savedOtherExpenseAmt ?? m.otherExpenseAmt ?? 0) : String(glOth),
            glSellingAll,
            glSellingExclRebate,
            glRebate536201: Number(m.glRebate536201 || 0),
            glAdmin,
            glOther55,
            glFinance56,
            producedTonsSource: m.producedTonsSource || 'AUTO_705_BAGGED',
            producedTonsManual: m.producedTonsManual != null ? String(m.producedTonsManual) : '',
            baggedTons: Number(m.baggedTons || 0),
            allTons: Number(m.allTons || 0),
            note: m.note || '',
            updatedAt: m.updatedAt,
            updatedByName: m.updatedByName,
            prefilledFromGl: !isSaved && hasGlValue,
            dirty: !isSaved && hasGlValue,
          };
        })
      );
    } catch (e) {
      void appAlert((e as Error).message || 'โหลดข้อมูลค่าใช้จ่ายไม่สำเร็จ', 'error');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      setYear(initialYear || new Date().getFullYear());
      setSavedBanner(false);
    }
  }, [isOpen, initialYear]);

  useEffect(() => {
    if (isOpen) {
      setSavedBanner(false);
      void load(year);
    }
  }, [isOpen, year, load]);

  const dirtyRows = useMemo(() => rows.filter(r => r.dirty), [rows]);
  const allExcludeRebate = useMemo(
    () => (rows.length > 0 ? rows.every(r => r.excludeRebateGl) : true),
    [rows]
  );
  const allIncludeFinance = useMemo(
    () => (rows.length > 0 ? rows.every(r => r.includeFinanceCostGl) : true),
    [rows]
  );

  const yearTotals = useMemo(() => {
    let selling = 0;
    let admin = 0;
    let other = 0;
    let tons = 0;
    for (const r of rows) {
      selling += Number(r.sellingExpenseAmt || 0);
      admin += Number(r.adminExpenseAmt || 0);
      other += Number(r.otherExpenseAmt || 0);
      tons += effectiveTonsOf(r);
    }
    const overallRate = tons > 0 ? (selling + admin + other) / tons : 0;
    return { selling, admin, other, tons, overallRate };
  }, [rows]);

  if (!isOpen) return null;

  const updateRow = (month: number, patch: Partial<DraftRow>) => {
    setSavedBanner(false);
    const editedAmount =
      'sellingExpenseAmt' in patch || 'adminExpenseAmt' in patch || 'otherExpenseAmt' in patch;
    setRows(prev =>
      prev.map(r =>
        r.month === month
          ? {
              ...r,
              ...patch,
              prefilledFromGl: editedAmount ? false : r.prefilledFromGl,
              dirty: true,
            }
          : r
      )
    );
  };

  const toggleAllExcludeRebate = (checked: boolean) => {
    setSavedBanner(false);
    setRows(prev =>
      prev.map(r => {
        const next: DraftRow = { ...r, excludeRebateGl: checked, dirty: true };
        if (!r.prefilledFromGl) return next;
        const gl = liveGlAmountsOf(next);
        return { ...next, sellingExpenseAmt: String(gl.selling) };
      })
    );
  };

  const toggleAllIncludeFinance = (checked: boolean) => {
    setSavedBanner(false);
    setRows(prev =>
      prev.map(r => {
        const next: DraftRow = { ...r, includeFinanceCostGl: checked, dirty: true };
        if (!r.prefilledFromGl) return next;
        const gl = liveGlAmountsOf(next);
        return { ...next, otherExpenseAmt: String(gl.other) };
      })
    );
  };

  const handleManualGetGlMonth = async (month: number) => {
    if (fetchingGlMonth !== null || fetchingGlAll || savingAll) return;
    setFetchingGlMonth(month);
    setSavedBanner(false);
    try {
      const res = await fetchProductProfitGlValues(year, month);
      const glRow = (res.months || []).find(m => m.month === month);
      if (glRow) {
        setRows(prev => prev.map(r => (r.month === month ? applyGlToRow(r, glRow) : r)));
      }
    } catch (e) {
      void appAlert((e as Error).message || 'ดึงยอด WinSpeed GL ไม่สำเร็จ', 'error');
    } finally {
      setFetchingGlMonth(null);
    }
  };

  const handleManualGetGlAll = async () => {
    if (fetchingGlMonth !== null || fetchingGlAll || savingAll) return;
    setFetchingGlAll(true);
    setSavedBanner(false);
    try {
      const res = await fetchProductProfitGlValues(year);
      const glMap = new Map((res.months || []).map(m => [m.month, m]));
      setRows(prev =>
        prev.map(r => {
          const glRow = glMap.get(r.month);
          return glRow ? applyGlToRow(r, glRow) : r;
        })
      );
    } catch (e) {
      void appAlert((e as Error).message || 'ดึงยอด WinSpeed GL ทุกเดือนไม่สำเร็จ', 'error');
    } finally {
      setFetchingGlAll(false);
    }
  };

  const payloadForRow = (r: DraftRow): ProductProfitExpenseSaveItem => ({
    periodYear: year,
    periodMonth: r.month,
    sellingExpenseAmt: Number(r.sellingExpenseAmt || 0),
    adminExpenseAmt: Number(r.adminExpenseAmt || 0),
    otherExpenseAmt: Number(r.otherExpenseAmt || 0),
    expenseSource: 'MANUAL',
    excludeRebateGl: r.excludeRebateGl,
    includeFinanceCostGl: r.includeFinanceCostGl,
    producedTonsSource: r.producedTonsSource,
    producedTonsManual: r.producedTonsSource === 'MANUAL' ? Number(r.producedTonsManual || 0) : null,
    note: r.note,
  });

  const handleSaveTable = async () => {
    if (savingAll || loading || fetchingGlAll || fetchingGlMonth !== null || rows.length === 0) return;
    setSavingAll(true);
    setSavedBanner(false);
    try {
      await saveProductProfitExpensesBatch({
        periodYear: year,
        months: rows.map(payloadForRow),
      });
      await load(year);
      setSavedBanner(true);
      onSaved();
    } catch (e) {
      void appAlert((e as Error).message || 'บันทึกค่าใช้จ่ายทั้งตารางไม่สำเร็จ', 'error');
    } finally {
      setSavingAll(false);
    }
  };

  const yearOptions = Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - 2 + i);
  const yearSelectOptions = yearOptions.map(y => ({
    value: String(y),
    label: `${y + 543} (${y})`,
  }));

  const isBusyGl = fetchingGlAll || fetchingGlMonth !== null;

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-1 sm:p-2">
      <div className="bg-white rounded-xl shadow-2xl border border-gray-200 w-full h-full max-w-none max-h-none flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-[#0C447C] to-blue-800 text-white shrink-0">
          <div className="flex items-center gap-2.5">
            <Calculator size={20} />
            <div>
              <h3 className="font-bold text-base">ตั้งค่าค่าใช้จ่ายรายงวด (กำหนดเองใน App-So)</h3>
              <p className="text-xs text-blue-100">
                กำหนดค่าใช้จ่ายรายงวดเองใน App-So เท่านั้น และหารด้วยจำนวนตันที่ผลิตเพื่อคิดเป็น บาท/ตัน (ไม่บันทึกกลับเข้า WinSpeed GL)
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs text-blue-100">
              <span>ปี พ.ศ.</span>
              <SearchableSelect
                ariaLabel="ปี พ.ศ."
                options={yearSelectOptions}
                value={String(year)}
                onChange={v => { if (v) setYear(Number(v)); }}
                searchPlaceholder="ค้นหาปี..."
                allowClear={false}
                className="w-36 text-gray-900"
                dropdownClassName="right-0 left-auto"
              />
            </div>
            <button
              type="button"
              onClick={() => void load(year)}
              disabled={loading || savingAll}
              className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer disabled:opacity-60"
              title="โหลดข้อมูลที่บันทึกไว้ใน App-So ใหม่"
            >
              <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              title="ปิด"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* App-So Manual Mode & Read-Only Get WinSpeed GL Toolbar */}
        <div className="px-5 py-2.5 bg-blue-50/80 border-b border-blue-200 flex flex-wrap items-center justify-between gap-3 text-xs shrink-0">
          <div className="flex items-center gap-2 text-blue-950 font-medium">
            <span className="inline-block w-2 h-2 rounded-full bg-[#0C447C]" />
            <span>โหมดข้อมูล: กำหนดเองใน App-So เท่านั้น · กดดึงยอด WinSpeed GL (อ่านอย่างเดียว) มาเป็นค่าตั้งต้นแล้วแก้ไขได้</span>
          </div>
          <div className="flex flex-wrap items-center gap-4 text-gray-800">
            <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={allExcludeRebate}
                onChange={e => toggleAllExcludeRebate(e.target.checked)}
              />
              <span>หักบัญชีส่วนลด-รีเบท (536201) ออกจากค่าใช้จ่ายขาย</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer font-medium">
              <input
                type="checkbox"
                checked={allIncludeFinance}
                onChange={e => toggleAllIncludeFinance(e.target.checked)}
              />
              <span>รวมต้นทุนทางการเงิน/ดอกเบี้ย (56xxxx) ในค่าใช้จ่ายอื่น</span>
            </label>
            <button
              type="button"
              disabled={loading || savingAll || isBusyGl || rows.length === 0}
              onClick={() => void handleManualGetGlAll()}
              className="px-3 py-1.5 rounded-lg bg-white border border-blue-300 hover:bg-blue-100 text-[#0C447C] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
              title="ดึงยอดจริงจาก WinSpeed GL ทั้ง 12 เดือนมาใส่เป็นค่าตั้งต้น (ไม่บันทึกกลับ WinSpeed และยังไม่บันทึกจนกว่าจะกดบันทึกทั้งตาราง)"
            >
              <Download size={13} />
              {fetchingGlAll ? 'กำลังดึงยอด GL ทั้งปี...' : 'ดึงยอด WinSpeed GL ทุกเดือน'}
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-auto p-4 pb-28 custom-scrollbar">
          <table className="w-full text-xs border-collapse min-w-[1120px]">
            <thead>
              <tr className="bg-gray-100 text-gray-700 border-b border-gray-300">
                <th className="px-2.5 py-2.5 text-left">เดือน</th>
                <th className="px-2.5 py-2.5 text-center">ดึงค่าตั้งต้น GL</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายในการขาย (บาท)</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายในการบริหาร (บาท)</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายอื่น (บาท)</th>
                <th className="px-2.5 py-2.5 text-left">แหล่งตันที่ผลิต</th>
                <th className="px-2.5 py-2.5 text-right">ตันผลิตที่ใช้หาร</th>
                <th className="px-2.5 py-2.5 text-right">รวมอัตรา (บาท/ตัน)</th>
                <th className="px-2.5 py-2.5 text-left">หมายเหตุ</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {rows.map(r => {
                const effTons = effectiveTonsOf(r);
                const gl = liveGlAmountsOf(r);
                const sellingNum = Number(r.sellingExpenseAmt || 0);
                const adminNum = Number(r.adminExpenseAmt || 0);
                const otherNum = Number(r.otherExpenseAmt || 0);
                const sumExp = sellingNum + adminNum + otherNum;
                const totalRate = effTons > 0 ? sumExp / effTons : 0;
                const isFetchingRow = fetchingGlMonth === r.month;

                return (
                  <tr key={r.month} className="hover:bg-blue-50/30">
                    <td className="px-2.5 py-2 font-semibold text-gray-800 whitespace-nowrap">
                      <div className="flex items-center gap-1.5">
                        <span>{THAI_MONTHS[r.month - 1]}</span>
                        {r.dirty && (
                          <span
                            className="inline-block w-2 h-2 rounded-full bg-amber-500"
                            title="มีการแก้ไขที่ยังไม่บันทึก"
                          />
                        )}
                      </div>
                      {r.prefilledFromGl && (
                        <div className="mt-0.5 inline-block px-1.5 py-0.2 rounded bg-blue-100 text-[#0C447C] text-[10px] font-medium">
                          ตั้งต้นจาก GL (รอบันทึก)
                        </div>
                      )}
                      {r.updatedAt && (
                        <div className="text-[10px] text-gray-400 font-normal">
                          ล่าสุด: {r.updatedByName || 'ADMIN'}
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-2 text-center whitespace-nowrap">
                      <button
                        type="button"
                        disabled={loading || savingAll || isBusyGl}
                        onClick={() => void handleManualGetGlMonth(r.month)}
                        title="ดึงยอดจริงจาก WinSpeed GL ของเดือนนี้มาเป็นค่าตั้งต้น (อ่านอย่างเดียว ไม่เขียนกลับ GL)"
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-blue-50 hover:bg-blue-100 text-[#0C447C] border border-blue-200 text-xs font-semibold cursor-pointer disabled:opacity-60"
                      >
                        <Download size={12} />
                        {isFetchingRow ? 'กำลังดึง...' : 'ดึงยอด GL'}
                      </button>
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40 align-top">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.sellingExpenseAmt}
                        onChange={val => updateRow(r.month, { sellingExpenseAmt: val })}
                        className="w-36 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white ml-auto"
                      />
                      <div className="text-[10px] text-gray-500 mt-0.5 text-right tabular-nums whitespace-nowrap">
                        WinSpeed GL: {fmtNum(gl.selling)} บ. ({fmtSignedDiff(sellingNum - gl.selling)})
                      </div>
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40 align-top">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.adminExpenseAmt}
                        onChange={val => updateRow(r.month, { adminExpenseAmt: val })}
                        className="w-36 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white ml-auto"
                      />
                      <div className="text-[10px] text-gray-500 mt-0.5 text-right tabular-nums whitespace-nowrap">
                        WinSpeed GL: {fmtNum(gl.admin)} บ. ({fmtSignedDiff(adminNum - gl.admin)})
                      </div>
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40 align-top">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.otherExpenseAmt}
                        onChange={val => updateRow(r.month, { otherExpenseAmt: val })}
                        className="w-32 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white ml-auto"
                      />
                      <div className="text-[10px] text-gray-500 mt-0.5 text-right tabular-nums whitespace-nowrap">
                        WinSpeed GL: {fmtNum(gl.other)} บ. ({fmtSignedDiff(otherNum - gl.other)})
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      <SearchableSelect
                        ariaLabel={`แหล่งตันที่ผลิต ${THAI_MONTHS[r.month - 1]}`}
                        options={SOURCE_OPTIONS}
                        value={r.producedTonsSource}
                        onChange={val => {
                          if (val) {
                            updateRow(r.month, {
                              producedTonsSource: val as DraftRow['producedTonsSource'],
                            });
                          }
                        }}
                        searchPlaceholder="ค้นหา..."
                        allowClear={false}
                        className="w-44"
                        dropdownClassName="w-56"
                      />
                      <div className="text-[10px] text-gray-500 mt-0.5 tabular-nums">
                        ปุ๋ยบรรจุ: {fmtNum(r.baggedTons)} ตัน · ทั้งหมด: {fmtNum(r.allTons)} ตัน
                      </div>
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums font-semibold">
                      {r.producedTonsSource === 'MANUAL' ? (
                        <ThaiNumberInput
                          decimals={2}
                          min={0}
                          value={r.producedTonsManual}
                          onChange={val => updateRow(r.month, { producedTonsManual: val })}
                          placeholder="ระบุตัน"
                          className="w-32 border border-blue-400 rounded-lg px-2 py-1.5 text-right tabular-nums bg-blue-50/30"
                        />
                      ) : (
                        <span>{fmtNum(effTons)} ตัน</span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 text-right tabular-nums font-bold text-[#0C447C]">
                      {fmtNum(totalRate)}
                    </td>
                    <td className="px-2 py-2">
                      <input
                        type="text"
                        maxLength={500}
                        value={r.note}
                        onChange={e => updateRow(r.month, { note: e.target.value })}
                        placeholder="หมายเหตุ..."
                        className="w-full min-w-[140px] border border-gray-300 rounded-lg px-2 py-1.5 text-xs bg-white"
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="bg-amber-100/80 border-t-2 border-amber-400 font-bold text-gray-900">
                <tr>
                  <td colSpan={2} className="px-2.5 py-2.5 whitespace-nowrap">รวมทั้งปี (12 เดือน)</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.selling)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.admin)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.other)}</td>
                  <td className="px-2 py-2.5 text-left text-gray-600 font-normal">รวมทั้งปี</td>
                  <td className="px-2.5 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.tons)} ตัน</td>
                  <td className="px-2.5 py-2.5 text-right tabular-nums text-[#0C447C]">{fmtNum(yearTotals.overallRate)}</td>
                  <td className="px-2.5 py-2.5 text-right text-[11px] font-normal text-gray-600">
                    {dirtyRows.length > 0 ? `แก้ไขแล้ว ${dirtyRows.length} เดือน (รอการบันทึก)` : 'ข้อมูลเป็นปัจจุบัน'}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-600 shrink-0">
          <div className="flex items-center gap-2">
            {savedBanner && dirtyRows.length === 0 ? (
              <span className="inline-flex items-center gap-1.5 text-emerald-700 font-semibold">
                <CheckCircle2 size={14} /> บันทึกทั้งตารางเรียบร้อยแล้ว
              </span>
            ) : (
              <span>
                ค่าใช้จ่ายทั้งหมดถูกเก็บใน App-So เท่านั้น และจะถูกบันทึกพร้อมกันทั้ง 12 เดือนเมื่อกดปุ่มบันทึกทั้งตาราง
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={savingAll || loading || isBusyGl || rows.length === 0}
              onClick={() => void handleSaveTable()}
              className="px-4 py-1.5 rounded-lg bg-[#0C447C] hover:bg-blue-900 text-white font-semibold inline-flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-60"
            >
              <Save size={14} />
              {savingAll
                ? 'กำลังบันทึกทั้งตาราง...'
                : dirtyRows.length > 0
                  ? `บันทึกทั้งตาราง (แก้ไข ${dirtyRows.length} เดือน)`
                  : 'บันทึกทั้งตาราง'}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg bg-white border border-gray-300 text-gray-700 font-semibold hover:bg-gray-100 cursor-pointer"
            >
              ปิดหน้าต่าง
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
