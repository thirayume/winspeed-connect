import { useCallback, useEffect, useMemo, useState } from 'react';
import { X, Save, RefreshCw, Calculator, CheckCircle2 } from 'lucide-react';
import {
  fetchProductProfitExpenses,
  saveProductProfitExpense,
  type ProductProfitExpenseMonth,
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
  sellingExpenseAmt: string;
  adminExpenseAmt: string;
  otherExpenseAmt: string;
  producedTonsSource: 'AUTO_705_BAGGED' | 'AUTO_705_ALL' | 'MANUAL';
  producedTonsManual: string;
  baggedTons: number;
  allTons: number;
  note: string;
  updatedAt: string | null;
  updatedByName: string | null;
  dirty: boolean;
};

function fmtNum(n: number, dec = 2) {
  return Number(n || 0).toLocaleString('th-TH', {
    minimumFractionDigits: dec,
    maximumFractionDigits: dec,
  });
}

function effectiveTonsOf(r: DraftRow) {
  if (r.producedTonsSource === 'MANUAL') {
    return Number(r.producedTonsManual || 0);
  }
  return r.producedTonsSource === 'AUTO_705_ALL' ? r.allTons : r.baggedTons;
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
  const [savingMonth, setSavingMonth] = useState<number | null>(null);
  const [savingAll, setSavingAll] = useState(false);
  const [savedMonth, setSavedMonth] = useState<number | null>(null);

  const load = useCallback(async (yr: number) => {
    setLoading(true);
    try {
      const res = await fetchProductProfitExpenses(yr);
      setRows(
        (res.months || []).map((m: ProductProfitExpenseMonth) => ({
          month: m.month,
          sellingExpenseAmt: m.sellingExpenseAmt ? String(m.sellingExpenseAmt) : '0',
          adminExpenseAmt: m.adminExpenseAmt ? String(m.adminExpenseAmt) : '0',
          otherExpenseAmt: m.otherExpenseAmt ? String(m.otherExpenseAmt) : '0',
          producedTonsSource: m.producedTonsSource || 'AUTO_705_BAGGED',
          producedTonsManual: m.producedTonsManual != null ? String(m.producedTonsManual) : '',
          baggedTons: Number(m.baggedTons || 0),
          allTons: Number(m.allTons || 0),
          note: m.note || '',
          updatedAt: m.updatedAt,
          updatedByName: m.updatedByName,
          dirty: false,
        }))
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
    }
  }, [isOpen, initialYear]);

  useEffect(() => {
    if (isOpen) {
      void load(year);
    }
  }, [isOpen, year, load]);

  const dirtyRows = useMemo(() => rows.filter(r => r.dirty), [rows]);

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
    setRows(prev => prev.map(r => (r.month === month ? { ...r, ...patch, dirty: true } : r)));
  };

  const handleSave = async (r: DraftRow) => {
    setSavingMonth(r.month);
    setSavedMonth(null);
    try {
      await saveProductProfitExpense({
        periodYear: year,
        periodMonth: r.month,
        sellingExpenseAmt: Number(r.sellingExpenseAmt || 0),
        adminExpenseAmt: Number(r.adminExpenseAmt || 0),
        otherExpenseAmt: Number(r.otherExpenseAmt || 0),
        producedTonsSource: r.producedTonsSource,
        producedTonsManual: r.producedTonsSource === 'MANUAL' ? Number(r.producedTonsManual || 0) : null,
        note: r.note,
      });
      setRows(prev => prev.map(x => (x.month === r.month ? { ...x, dirty: false } : x)));
      setSavedMonth(r.month);
      onSaved();
    } catch (e) {
      void appAlert((e as Error).message || 'บันทึกค่าใช้จ่ายไม่สำเร็จ', 'error');
    } finally {
      setSavingMonth(null);
    }
  };

  const handleSaveAll = async () => {
    if (dirtyRows.length === 0 || savingAll) return;
    setSavingAll(true);
    setSavedMonth(null);
    try {
      for (const r of dirtyRows) {
        await saveProductProfitExpense({
          periodYear: year,
          periodMonth: r.month,
          sellingExpenseAmt: Number(r.sellingExpenseAmt || 0),
          adminExpenseAmt: Number(r.adminExpenseAmt || 0),
          otherExpenseAmt: Number(r.otherExpenseAmt || 0),
          producedTonsSource: r.producedTonsSource,
          producedTonsManual: r.producedTonsSource === 'MANUAL' ? Number(r.producedTonsManual || 0) : null,
          note: r.note,
        });
        setRows(prev => prev.map(x => (x.month === r.month ? { ...x, dirty: false } : x)));
      }
      onSaved();
    } catch (e) {
      void appAlert((e as Error).message || 'บันทึกค่าใช้จ่ายทั้งหมดไม่สำเร็จ', 'error');
    } finally {
      setSavingAll(false);
    }
  };

  const yearOptions = Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - 2 + i);
  const yearSelectOptions = yearOptions.map(y => ({
    value: String(y),
    label: `${y + 543} (${y})`,
  }));

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-xs flex items-center justify-center p-1 sm:p-2">
      <div className="bg-white rounded-xl shadow-2xl border border-gray-200 w-full h-full max-w-none max-h-none flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-gray-200 flex flex-wrap items-center justify-between gap-3 bg-gradient-to-r from-[#0C447C] to-blue-800 text-white shrink-0">
          <div className="flex items-center gap-2.5">
            <Calculator size={20} />
            <div>
              <h3 className="font-bold text-base">ตั้งค่าค่าใช้จ่ายรายงวด (สำหรับคำนวณกำไรสุทธิใน App-So)</h3>
              <p className="text-xs text-blue-100">
                กรอกค่าใช้จ่ายรายเดือน ระบบจะหารด้วยจำนวนตันที่ผลิตจาก WinSpeed เพื่อคิดเป็น บาท/ตัน
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {dirtyRows.length > 0 && (
              <button
                type="button"
                disabled={savingAll || savingMonth !== null}
                onClick={() => void handleSaveAll()}
                className="px-3.5 py-1.5 rounded-lg bg-amber-400 hover:bg-amber-300 text-amber-950 font-bold text-xs flex items-center gap-1.5 shadow-xs cursor-pointer disabled:opacity-60"
              >
                <Save size={14} />
                {savingAll ? 'กำลังบันทึกทั้งหมด...' : `บันทึกทั้งหมด (${dirtyRows.length})`}
              </button>
            )}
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
              className="p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white cursor-pointer"
              title="รีเฟรช"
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

        <div className="flex-1 overflow-auto p-4 pb-28 custom-scrollbar">
          <table className="w-full text-xs border-collapse min-w-[960px]">
            <thead>
              <tr className="bg-gray-100 text-gray-700 border-b border-gray-300">
                <th className="px-2.5 py-2.5 text-left">เดือน</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายในการขาย (บาท)</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายในการบริหาร (บาท)</th>
                <th className="px-2.5 py-2.5 text-right bg-amber-50">ค่าใช้จ่ายอื่น (บาท)</th>
                <th className="px-2.5 py-2.5 text-left">แหล่งตันที่ผลิต</th>
                <th className="px-2.5 py-2.5 text-right">ตันผลิตที่ใช้หาร</th>
                <th className="px-2.5 py-2.5 text-right">รวมอัตรา (บาท/ตัน)</th>
                <th className="px-2.5 py-2.5 text-left">หมายเหตุ</th>
                <th className="px-2.5 py-2.5 text-center">บันทึก</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-200">
              {rows.map(r => {
                const effTons = effectiveTonsOf(r);
                const sumExp =
                  Number(r.sellingExpenseAmt || 0) +
                  Number(r.adminExpenseAmt || 0) +
                  Number(r.otherExpenseAmt || 0);
                const totalRate = effTons > 0 ? sumExp / effTons : 0;
                const isSaving = savingMonth === r.month;
                const isJustSaved = savedMonth === r.month && !r.dirty;

                return (
                  <tr key={r.month} className="hover:bg-blue-50/30">
                    <td className="px-2.5 py-2 font-semibold text-gray-800 whitespace-nowrap">
                      {THAI_MONTHS[r.month - 1]}
                      {r.updatedAt && (
                        <div className="text-[10px] text-gray-400 font-normal">
                          ล่าสุด: {r.updatedByName || 'ADMIN'}
                        </div>
                      )}
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.sellingExpenseAmt}
                        onChange={val => updateRow(r.month, { sellingExpenseAmt: val })}
                        className="w-36 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white"
                      />
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.adminExpenseAmt}
                        onChange={val => updateRow(r.month, { adminExpenseAmt: val })}
                        className="w-36 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white"
                      />
                    </td>
                    <td className="px-2 py-2 bg-amber-50/40">
                      <ThaiNumberInput
                        decimals={2}
                        min={0}
                        value={r.otherExpenseAmt}
                        onChange={val => updateRow(r.month, { otherExpenseAmt: val })}
                        className="w-32 border border-gray-300 rounded-lg px-2 py-1.5 text-right tabular-nums bg-white"
                      />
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
                        className="w-48"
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
                        className="w-full min-w-[160px] border border-gray-300 rounded-lg px-2 py-1.5 text-xs bg-white"
                      />
                    </td>
                    <td className="px-2.5 py-2 text-center whitespace-nowrap">
                      <button
                        type="button"
                        disabled={isSaving || savingAll}
                        onClick={() => void handleSave(r)}
                        className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer transition-colors ${
                          r.dirty
                            ? 'bg-[#0C447C] text-white hover:bg-blue-900'
                            : isJustSaved
                              ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                              : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                        }`}
                      >
                        {isJustSaved ? <CheckCircle2 size={13} /> : <Save size={13} />}
                        {isSaving ? 'กำลังบันทึก...' : isJustSaved ? 'บันทึกแล้ว' : 'บันทึก'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            {rows.length > 0 && (
              <tfoot className="bg-amber-100/80 border-t-2 border-amber-400 font-bold text-gray-900">
                <tr>
                  <td className="px-2.5 py-2.5 whitespace-nowrap">รวมทั้งปี (12 เดือน)</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.selling)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.admin)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.other)}</td>
                  <td className="px-2 py-2.5 text-left text-gray-600 font-normal">รวมทั้งปี</td>
                  <td className="px-2.5 py-2.5 text-right tabular-nums">{fmtNum(yearTotals.tons)} ตัน</td>
                  <td className="px-2.5 py-2.5 text-right tabular-nums text-[#0C447C]">{fmtNum(yearTotals.overallRate)}</td>
                  <td colSpan={2} className="px-2.5 py-2.5 text-right text-[11px] font-normal text-gray-600">
                    {dirtyRows.length > 0 ? `ยังไม่บันทึก ${dirtyRows.length} เดือน` : 'ข้อมูลเป็นปัจจุบัน'}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        <div className="px-5 py-3 border-t border-gray-200 bg-gray-50 flex items-center justify-between text-xs text-gray-600 shrink-0">
          <span>ค่าใช้จ่ายจะถูกบันทึกพร้อมประวัติการเปลี่ยนแปลงต่อเดือน</span>
          <div className="flex items-center gap-2">
            {dirtyRows.length > 0 && (
              <button
                type="button"
                disabled={savingAll || savingMonth !== null}
                onClick={() => void handleSaveAll()}
                className="px-4 py-1.5 rounded-lg bg-[#0C447C] hover:bg-blue-900 text-white font-semibold cursor-pointer disabled:opacity-60"
              >
                {savingAll ? 'กำลังบันทึกทั้งหมด...' : `บันทึกทั้งหมด (${dirtyRows.length})`}
              </button>
            )}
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
