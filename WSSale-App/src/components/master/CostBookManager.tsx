import { useEffect, useState, useCallback, useMemo } from 'react';
import {
  ShieldAlert, RefreshCw, Plus, Rocket, Archive,
  FileClock, Save, Search, Edit3, Lock, FileSpreadsheet, Send, RotateCcw,
} from 'lucide-react';
import {
  fetchCostBooks, fetchCostBook, createCostBook, updateCostBookHeader,
  setCostBookLines, upsertCostBookItem, costBookAction, fetchGoods, fetchPricingGovernance,
  fetchPriceBooks, fetchPriceBook,
  type CostBook, type CostBookLine, type CostBookAuditRow, type PricingGovernanceResponse,
} from '../../services/api';
import type { EMGood } from '../../types';
import { useAuthStore } from '../../store/auth-store';
import { useAppStore } from '../../store/app-store';
import { appAlert, appConfirm } from '../ui/AppAlert';
import { ThaiDatePicker } from '../ui/ThaiDatePicker';
import { SearchableSelect } from '../ui/SearchableSelect';
import { bangkokDate, formatThaiDate } from '../../utils/date';
import { formatMoney, formatYearMonthBe } from '../../utils/number';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';

const STATUS_COLOR: Record<string, string> = {
  DRAFT: 'bg-gray-100 text-gray-700',
  PENDING_APPROVAL: 'bg-amber-100 text-amber-800 border border-amber-200',
  APPROVED: 'bg-blue-100 text-blue-700',
  ACTIVE: 'bg-emerald-600 text-white',
  ARCHIVED: 'bg-gray-100 text-gray-400',
};

const STATUS_LABEL: Record<string, string> = {
  DRAFT: 'ฉบับร่าง',
  PENDING_APPROVAL: 'รออนุมัติ',
  APPROVED: 'อนุมัติแล้ว',
  ACTIVE: 'ประกาศใช้งาน',
  ARCHIVED: 'เก็บเข้าคลัง',
};

const LINE_STATUS_BADGE: Record<string, { label: string; style: string }> = {
  ACTIVE: { label: 'ปกติ', style: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  DISCONTINUING: { label: 'ใกล้หมด', style: 'bg-amber-50 text-amber-800 border-amber-200' },
  SUSPENDED: { label: 'งดขาย', style: 'bg-red-50 text-red-700 border-red-200' },
};

type CostDetail = CostBook & { lines: CostBookLine[]; audit: CostBookAuditRow[] };

export function CostBookManager() {
  const user = useAuthStore(s => s.user);
  const navigate = useAppStore(s => s.navigate);
  const actions = user?.capabilities?.actions;
  const role = user?.role || '';
  const canManageCost = actions ? actions.includes('cost.manage') : ['ADMIN', 'C_LEVEL', 'MANAGER', 'ACCOUNTING'].includes(role);

  const [books, setBooks] = useState<CostBook[]>([]);
  const [governance, setGovernance] = useState<PricingGovernanceResponse | null>(null);
  const [sel, setSel] = useState<CostDetail | null>(null);
  const [editableLines, setEditableLines] = useState<CostBookLine[]>([]);
  const [goods, setGoods] = useState<EMGood[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [rejectNote, setRejectNote] = useState('');

  const authority = governance?.authority;
  const canMakeHere = canManageCost && Boolean(authority?.canMake);
  const canApproveHere = canManageCost && Boolean(authority?.canApprove);

  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({
    name: '',
    effectiveFrom: bangkokDate(0),
    effectiveTo: bangkokDate(-7),
    seedFromCurrent: true,
    seedAllGoods: true,
    note: '',
  });

  const [editingHeader, setEditingHeader] = useState(false);
  const [headerDraft, setHeaderDraft] = useState({
    name: '',
    effectiveFrom: '',
    effectiveTo: '',
    note: '',
  });

  const [lineSearch, setLineSearch] = useState('');
  const [hideSuspended, setHideSuspended] = useState(false);
  const [priceLineMap, setPriceLineMap] = useState<Record<string, { lineStatus: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; price: number | null }>>({});
  const [addForm, setAddForm] = useState({ goodId: '', costPrice: '', note: '' });

  const open = useCallback(async (id: number) => {
    try {
      setRejecting(false);
      setRejectNote('');
      const b = await fetchCostBook(id);
      setSel(b);
      setEditableLines(b.lines || []);
      setHeaderDraft({
        name: b.Name || '',
        effectiveFrom: b.EffectiveFrom ? b.EffectiveFrom.slice(0, 10) : '',
        effectiveTo: b.EffectiveTo ? b.EffectiveTo.slice(0, 10) : '',
        note: b.Note || '',
      });
      setEditingHeader(false);
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    }
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [bookList, goodsList, gov, priceBookList] = await Promise.all([
        fetchCostBooks(),
        fetchGoods({ forSale: true }).catch(() => [] as EMGood[]),
        fetchPricingGovernance().catch(() => null),
        fetchPriceBooks().catch(() => []),
      ]);
      setBooks(bookList);
      setGoods(goodsList);
      if (gov) setGovernance(gov);

      const activePb = priceBookList.find(b => b.IsCurrentActive) || priceBookList.find(b => b.Status === 'ACTIVE');
      if (activePb && activePb.Id > 0) {
        const pbDetail = await fetchPriceBook(activePb.Id).catch(() => null);
        if (pbDetail?.lines) {
          const map: Record<string, { lineStatus: 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED'; price: number | null }> = {};
          for (const line of pbDetail.lines) {
            map[String(line.GoodId)] = {
              lineStatus: line.LineStatus || 'ACTIVE',
              price: line.Price ?? null,
            };
          }
          setPriceLineMap(map);
        } else {
          setPriceLineMap({});
        }
      } else {
        setPriceLineMap({});
      }

      if (bookList.length > 0 && !sel) {
        const activeBook = bookList.find(b => b.IsCurrentActive) || bookList.find(b => b.Status === 'ACTIVE') || bookList[0];
        if (activeBook) await open(activeBook.Id);
      }
    } catch (e: unknown) {
      await appAlert((e as Error).message || 'โหลด Costlist ไม่สำเร็จ', 'error');
    } finally {
      setLoading(false);
    }
  }, [sel, open]);

  useEffect(() => { load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function doCreate() {
    if (!form.name.trim()) {
      await appAlert('กรุณาระบุชื่อ Costlist', 'error');
      return;
    }
    setBusy(true);
    try {
      const r = await createCostBook({
        name: form.name.trim(),
        effectiveFrom: form.effectiveFrom,
        effectiveTo: form.effectiveTo,
        effectiveMonth: form.effectiveFrom.slice(0, 7),
        seedFromCurrent: form.seedFromCurrent,
        seedAllGoods: form.seedAllGoods,
        note: form.note.trim() || undefined,
      });
      setCreating(false);
      setForm({
        name: '',
        effectiveFrom: bangkokDate(0),
        effectiveTo: bangkokDate(-7),
        seedFromCurrent: true,
        seedAllGoods: true,
        note: '',
      });
      await load();
      await open(r.id);
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveHeader() {
    if (!sel) return;
    if (!headerDraft.name.trim()) {
      await appAlert('กรุณาระบุชื่อ Costlist', 'error');
      return;
    }
    setBusy(true);
    try {
      await updateCostBookHeader(sel.Id, {
        name: headerDraft.name.trim(),
        effectiveFrom: headerDraft.effectiveFrom || undefined,
        effectiveTo: headerDraft.effectiveTo || undefined,
        note: headerDraft.note.trim() || undefined,
      });
      setEditingHeader(false);
      await load();
      await open(sel.Id);
      await appAlert('บันทึกข้อมูลรอบ Costlist เรียบร้อย', 'success');
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function saveAllLines() {
    if (!sel) return;
    setBusy(true);
    try {
      await setCostBookLines(sel.Id, editableLines);
      await appAlert('บันทึกรายการราคาทุนเรียบร้อย', 'success');
      await load();
      await open(sel.Id);
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleAddFormula() {
    if (!sel || !addForm.goodId) return;
    const g = goods.find(x => String(x.GoodID) === String(addForm.goodId));
    const cp = addForm.costPrice.trim() ? Number(addForm.costPrice) : null;
    if (cp !== null && (!Number.isFinite(cp) || cp <= 0)) {
      await appAlert('ราคาทุนต้องมากกว่า 0', 'error');
      return;
    }
    setBusy(true);
    try {
      await upsertCostBookItem(sel.Id, {
        goodId: String(addForm.goodId),
        goodCode: g?.GoodCode || null,
        goodName: g?.GoodName || undefined,
        unit: 'ตัน',
        costPrice: cp,
        note: addForm.note.trim() || null,
      });
      setAddForm({ goodId: '', costPrice: '', note: '' });
      await open(sel.Id);
      await load();
      await appAlert('เพิ่ม/อัปเดตรายการราคาทุนเรียบร้อย', 'success');
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function act(action: 'submit' | 'reject' | 'approve' | 'activate' | 'archive', noteText?: string) {
    if (!sel) return;
    const label = {
      submit: 'ส่งขออนุมัติ',
      reject: canApproveHere ? 'ส่งกลับแก้ไข' : 'ดึงกลับเป็นฉบับร่าง',
      approve: 'อนุมัติ',
      activate: 'อนุมัติและประกาศใช้เป็นเกณฑ์ควบคุม (ACTIVE)',
      archive: 'เก็บเข้าคลัง',
    }[action];
    if (action !== 'reject' && !await appConfirm(`ยืนยัน${label} Costlist "${sel.Name}"?`)) return;
    setBusy(true);
    try {
      await costBookAction(sel.Id, action, noteText);
      setRejecting(false);
      setRejectNote('');
      await load();
      await open(sel.Id);
      if (action === 'submit') {
        await appAlert('ส่งขออนุมัติ Costlist เรียบร้อย', 'success');
      } else if (action === 'reject') {
        await appAlert('ส่ง Costlist กลับเป็นฉบับร่างเรียบร้อย', 'success');
      } else if (action === 'activate') {
        await appAlert('อนุมัติและประกาศใช้ Costlist เรียบร้อย', 'success');
      }
    } catch (e: unknown) {
      await appAlert((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  }

  const goodOptions = useMemo(() => (
    goods.map(g => ({
      value: String(g.GoodID),
      label: g.GoodName,
      sublabel: `${g.GoodCode}${g.GoodGroupName ? ` · ${g.GoodGroupName}` : ''}`,
      keywords: `${g.GoodID} ${g.GoodCode} ${g.GoodName} ${g.GoodGroupName || ''}`,
    }))
  ), [goods]);

  const hasPriceLineMap = useMemo(() => Object.keys(priceLineMap).length > 0, [priceLineMap]);

  const getPriceStatus = useCallback((goodId: string): 'ACTIVE' | 'DISCONTINUING' | 'SUSPENDED' => {
    const entry = priceLineMap[String(goodId)];
    if (entry) return entry.lineStatus;
    return hasPriceLineMap ? 'SUSPENDED' : 'ACTIVE';
  }, [priceLineMap, hasPriceLineMap]);

  const filteredLines = useMemo(() => {
    let list = [...editableLines];
    if (hideSuspended) {
      list = list.filter(l => getPriceStatus(l.GoodId) !== 'SUSPENDED');
    }
    const q = lineSearch.trim().toLowerCase();
    if (q) {
      list = list.filter(l =>
        String(l.GoodName || '').toLowerCase().includes(q) ||
        String(l.GoodCode || '').toLowerCase().includes(q) ||
        String(l.GoodId || '').toLowerCase().includes(q) ||
        String(l.GoodGroupName || '').toLowerCase().includes(q)
      );
    }
    // จัดเรียงลำดับเดียวกับ Pricelist: รายการปกติ/ใกล้หมดก่อน (เรียง ก-ฮ / A-Z) และงดขายไว้ท้ายลิสต์
    list.sort((a, b) => {
      const aSuspended = getPriceStatus(a.GoodId) === 'SUSPENDED' ? 1 : 0;
      const bSuspended = getPriceStatus(b.GoodId) === 'SUSPENDED' ? 1 : 0;
      if (aSuspended !== bSuspended) return aSuspended - bSuspended;
      return String(a.GoodName || '').localeCompare(String(b.GoodName || ''), 'th');
    });
    return list;
  }, [editableLines, lineSearch, hideSuspended, getPriceStatus]);

  const canEditSelected = Boolean(
    sel &&
    sel.Status !== 'ARCHIVED' &&
    sel.Status !== 'PENDING_APPROVAL' &&
    ((sel.Status === 'DRAFT' && canMakeHere) || (sel.Status === 'ACTIVE' && canApproveHere))
  );

  return (
    <div className="h-full flex flex-col bg-white">
      {/* Header Banner */}
      <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-3 bg-rose-50/40">
        <div>
          <h2 className="text-lg font-bold flex items-center gap-2 text-rose-900">
            <Lock size={18} className="text-rose-700" /> Cost Book (ตารางราคาทุน)
          </h2>
          <p className="text-xs text-rose-700/80 mt-0.5 flex items-center gap-1.5">
            <ShieldAlert size={13} />
            ข้อมูลลับ (จัดทำภายใน WF-SaleApp · WinSpeed ไม่มีตาราง Costlist): ใช้เป็นเส้นกำกับห้ามจำหน่ายต่ำกว่าราคาทุนทุกกรณี
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => navigate('reports')}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border border-rose-200 bg-white text-rose-800 hover:bg-rose-50"
          >
            <FileSpreadsheet size={14} /> รายงาน Costlist
          </button>
          {canMakeHere && (
            <button
              onClick={() => setCreating(v => !v)}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-rose-700 text-white hover:bg-rose-800"
            >
              <Plus size={15} /> สร้างรอบราคาทุน
            </button>
          )}
          <button
            onClick={load}
            className="p-1.5 flex items-center justify-center rounded-lg border border-gray-200 bg-white hover:bg-gray-50"
            title="รีเฟรช"
          >
            <RefreshCw size={16} className={loading ? 'animate-spin text-gray-400' : 'text-gray-500'} />
          </button>
        </div>
      </div>

      {governance?.config && (
        <div className="px-4 py-2 bg-rose-50/20 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-600">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <span>
              <strong className="text-rose-800">ผู้จัดทำ/ส่งขออนุมัติ:</strong> {governance.config.makerPositionName} ({governance.config.makerPositionCode})
              {governance.config.makerHolders.length > 0 && ` · ${governance.config.makerHolders.map(h => h.displayName).join(', ')}`}
              {governance.config.makerAssistant && ` · ผู้ช่วย: ${governance.config.makerAssistant.displayName}`}
            </span>
            <span>
              <strong className="text-emerald-800">ผู้อนุมัติ/ประกาศใช้:</strong> {governance.config.approverPositionName} ({governance.config.approverPositionCode})
              {governance.config.approverHolders.length > 0 && ` · ${governance.config.approverHolders.map(h => h.displayName).join(', ')}`}
              {governance.config.approverAssistant && ` · ผู้ช่วย: ${governance.config.approverAssistant.displayName}`}
            </span>
          </div>
          <div className="flex items-center gap-1.5 font-semibold">
            {authority?.isAdmin && <span className="px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800">สิทธิ์: ADMIN</span>}
            {!authority?.isAdmin && authority?.canMake && <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800">สิทธิ์ของคุณ: ผู้กำหนดราคาทุน</span>}
            {!authority?.isAdmin && authority?.canApprove && <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">สิทธิ์ของคุณ: ผู้อนุมัติ</span>}
            {!authority?.canMake && !authority?.canApprove && <span className="px-2 py-0.5 rounded-full bg-gray-200 text-gray-600">อ่านอย่างเดียว</span>}
          </div>
        </div>
      )}

      <div className="flex-1 overflow-hidden grid grid-cols-1 md:grid-cols-5 gap-0">
        {/* CostBook List */}
        <div className="md:col-span-2 border-r border-gray-200 overflow-y-auto p-4 space-y-2">
          {creating && canMakeHere && (
            <div className="bg-white rounded-xl border border-rose-200 shadow-sm p-3 space-y-2.5">
              <div className="text-xs font-bold text-rose-900">สร้างรอบราคาทุนใหม่ (DRAFT)</div>
              <input
                value={form.name}
                onChange={e => setForm({ ...form, name: e.target.value })}
                placeholder="เช่น ต้นทุนประจำสัปดาห์ที่ 46 (11-17 พ.ย. 69)"
                className="w-full border border-gray-200 rounded-lg px-2.5 py-2 text-sm"
              />
              <div className="grid grid-cols-2 gap-2 text-xs text-gray-600">
                <div>
                  <label className="block mb-1 font-medium">วันเริ่มต้น:</label>
                  <ThaiDatePicker
                    value={form.effectiveFrom}
                    onChange={v => setForm({ ...form, effectiveFrom: v })}
                    className="w-full border border-gray-200 rounded-lg py-1.5 text-xs"
                  />
                </div>
                <div>
                  <label className="block mb-1 font-medium">วันสิ้นสุด:</label>
                  <ThaiDatePicker
                    value={form.effectiveTo}
                    onChange={v => setForm({ ...form, effectiveTo: v })}
                    className="w-full border border-gray-200 rounded-lg py-1.5 text-xs"
                  />
                </div>
              </div>
              <label className="flex items-center gap-1.5 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={form.seedFromCurrent}
                  onChange={e => setForm({ ...form, seedFromCurrent: e.target.checked })}
                />
                คัดลอกรายการจาก Costlist ล่าสุด
              </label>
              <label className="flex items-center gap-1.5 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={form.seedAllGoods}
                  onChange={e => setForm({ ...form, seedAllGoods: e.target.checked })}
                />
                ดึงรายการปุ๋ยที่ใช้งานทั้งหมด (หากยังไม่มีรอบก่อนหน้า)
              </label>
              <button
                onClick={doCreate}
                disabled={busy}
                className="w-full px-3 py-2 rounded-lg text-sm font-semibold bg-rose-700 text-white hover:bg-rose-800 disabled:opacity-40"
              >
                สร้าง Costlist (DRAFT)
              </button>
            </div>
          )}

          {books.map(b => {
            const isCur = Boolean(b.IsCurrentActive || b.Status === 'ACTIVE');
            const isSel = sel?.Id === b.Id;
            return (
              <button
                key={b.Id}
                onClick={() => open(b.Id)}
                className={`w-full text-left rounded-xl border shadow-sm p-3 transition ${
                  isCur
                    ? `bg-emerald-50/50 border-emerald-500 ${isSel ? 'ring-2 ring-emerald-500' : 'hover:border-emerald-600'}`
                    : `bg-white ${isSel ? 'border-rose-700 ring-1 ring-rose-700' : 'border-gray-100 hover:border-rose-700'}`
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <span className={`font-semibold text-sm ${isCur ? 'text-emerald-950' : 'text-gray-800'}`}>{b.Name}</span>
                  <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${STATUS_COLOR[b.Status] || 'bg-gray-100 text-gray-600'}`}>
                    {isCur ? 'ใช้งานปัจจุบัน' : (STATUS_LABEL[b.Status] || b.Status)}
                  </span>
                </div>
                <div className="text-xs text-gray-500 mt-1">
                  {b.EffectiveFrom && b.EffectiveTo
                    ? `${formatThaiDate(b.EffectiveFrom)} ถึง ${formatThaiDate(b.EffectiveTo)}`
                    : b.EffectiveFrom
                      ? `ตั้งแต่ ${formatThaiDate(b.EffectiveFrom)}`
                      : `เดือน ${formatYearMonthBe(b.EffectiveMonth)}`}
                  {' · '}
                  {b.PricedCount ?? 0}/{b.LineCount ?? 0} รายการมีราคาทุน
                </div>
              </button>
            );
          })}

          {!loading && books.length === 0 && (
            <div className="rounded-xl border border-dashed border-gray-200 p-6 text-center space-y-2 bg-gray-50/50 text-sm text-gray-500">
              ยังไม่มีตารางราคาทุนในระบบ กด "สร้างรอบราคาทุน" เพื่อเริ่มต้นกำหนดเกณฑ์ราคา
            </div>
          )}
        </div>

        {/* CostBook Detail */}
        <div className="md:col-span-3 overflow-y-auto p-4 space-y-4">
          {!sel ? (
            <div className="text-center text-gray-400 text-sm py-16">เลือก Costlist เพื่อดูหรือแก้ไขราคาทุน</div>
          ) : (
            <>
              <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1">
                    {!editingHeader ? (
                      <>
                        <div className="text-lg font-bold text-gray-800 flex items-center gap-2">
                          <span>{sel.Name}</span>
                          {canEditSelected && (
                            <button
                              type="button"
                              onClick={() => setEditingHeader(true)}
                              className="p-1 text-gray-400 hover:text-rose-700 rounded"
                              title="แก้ไขชื่อและช่วงวันที่"
                            >
                              <Edit3 size={14} />
                            </button>
                          )}
                        </div>
                        <div className="text-xs text-gray-500 mt-0.5">
                          {sel.EffectiveFrom && sel.EffectiveTo
                            ? `ช่วงเวลา: ${formatThaiDate(sel.EffectiveFrom)} ถึง ${formatThaiDate(sel.EffectiveTo)}`
                            : `เดือน ${formatYearMonthBe(sel.EffectiveMonth)}`}
                          {' · '}
                          {editableLines.length} รายการสินค้า
                        </div>
                      </>
                    ) : (
                      <div className="space-y-2 bg-rose-50/40 p-3 rounded-xl border border-rose-100">
                        <input
                          value={headerDraft.name}
                          onChange={e => setHeaderDraft({ ...headerDraft, name: e.target.value })}
                          className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm font-semibold bg-white"
                        />
                        <div className="grid grid-cols-2 gap-2">
                          <ThaiDatePicker
                            value={headerDraft.effectiveFrom}
                            onChange={v => setHeaderDraft({ ...headerDraft, effectiveFrom: v })}
                            className="w-full border border-gray-300 rounded-lg py-1 text-xs bg-white"
                          />
                          <ThaiDatePicker
                            value={headerDraft.effectiveTo}
                            onChange={v => setHeaderDraft({ ...headerDraft, effectiveTo: v })}
                            className="w-full border border-gray-300 rounded-lg py-1 text-xs bg-white"
                          />
                        </div>
                        <div className="flex gap-2 justify-end">
                          <button
                            type="button"
                            onClick={() => setEditingHeader(false)}
                            className="px-2.5 py-1 text-xs rounded-lg border border-gray-200 bg-white text-gray-600"
                          >
                            ยกเลิก
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={saveHeader}
                            className="px-3 py-1 text-xs rounded-lg bg-rose-700 text-white font-semibold"
                          >
                            บันทึกหัวตาราง
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  <span className={`px-3 py-1 rounded-full text-xs font-bold shrink-0 ${STATUS_COLOR[sel.Status] || 'bg-gray-100 text-gray-600'}`}>
                    {STATUS_LABEL[sel.Status] || sel.Status}
                  </span>
                </div>

                {(sel.CreatedByName || sel.SubmittedByName || sel.ApprovedByName || sel.ActivatedByName) && (
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-gray-500">
                    {sel.CreatedByName && <span>จัดทำโดย: <strong className="text-gray-700">{sel.CreatedByName}</strong></span>}
                    {sel.SubmittedByName && <span>ส่งขออนุมัติโดย: <strong className="text-amber-700">{sel.SubmittedByName}</strong></span>}
                    {sel.ApprovedByName && <span>อนุมัติโดย: <strong className="text-emerald-700">{sel.ApprovedByName}</strong></span>}
                    {sel.ActivatedByName && <span>ประกาศใช้โดย: <strong className="text-emerald-800">{sel.ActivatedByName}</strong></span>}
                  </div>
                )}

                {sel.Status === 'PENDING_APPROVAL' && (
                  <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                    <strong>อยู่ระหว่างรออนุมัติ:</strong> ล็อกการแก้ไขชั่วคราวจนกว่าผู้อนุมัติจะประกาศใช้เป็นเกณฑ์ราคาทุน หรือส่งกลับเป็นฉบับร่าง
                  </div>
                )}

                {canManageCost && (
                  <div className="flex flex-wrap gap-2 mt-3">
                    {canMakeHere && sel.Status === 'DRAFT' && (
                      <button
                        onClick={() => act('submit')}
                        disabled={busy}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-40"
                      >
                        <Send size={15} /> ส่งขออนุมัติ
                      </button>
                    )}
                    {canApproveHere && sel.Status === 'PENDING_APPROVAL' && (
                      <>
                        <button
                          onClick={() => act('activate')}
                          disabled={busy}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"
                        >
                          <Rocket size={15} /> อนุมัติและประกาศใช้ (ACTIVE)
                        </button>
                        <button
                          onClick={() => setRejecting(v => !v)}
                          disabled={busy}
                          className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold border border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 disabled:opacity-40"
                        >
                          <RotateCcw size={15} /> ส่งกลับแก้ไข
                        </button>
                      </>
                    )}
                    {!canApproveHere && canMakeHere && sel.Status === 'PENDING_APPROVAL' && (
                      <button
                        onClick={() => act('reject', 'ผู้จัดทำดึงกลับฉบับร่างเพื่อแก้ไข')}
                        disabled={busy}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:opacity-40"
                      >
                        <RotateCcw size={15} /> ดึงกลับเป็นฉบับร่าง
                      </button>
                    )}
                    {canApproveHere && sel.Status === 'APPROVED' && (
                      <button
                        onClick={() => act('activate')}
                        disabled={busy}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"
                      >
                        <Rocket size={15} /> ประกาศใช้ (ACTIVE)
                      </button>
                    )}
                    {canApproveHere && authority?.isAdmin && sel.Status === 'DRAFT' && (
                      <button
                        onClick={() => act('activate')}
                        disabled={busy}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold bg-green-600 text-white hover:opacity-90 disabled:opacity-40"
                      >
                        <Rocket size={15} /> เปิดใช้งานทันที (ADMIN)
                      </button>
                    )}
                    {canApproveHere && sel.Status === 'ACTIVE' && (
                      <button
                        onClick={() => act('archive')}
                        disabled={busy}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-semibold border border-gray-300 text-gray-600 hover:bg-gray-50 disabled:opacity-40"
                      >
                        <Archive size={15} /> เก็บเข้าคลัง
                      </button>
                    )}
                  </div>
                )}

                {rejecting && canApproveHere && sel.Status === 'PENDING_APPROVAL' && (
                  <div className="mt-3 p-3 rounded-xl border border-amber-200 bg-amber-50/70 flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={rejectNote}
                      onChange={e => setRejectNote(e.target.value)}
                      placeholder="ระบุเหตุผลที่ส่งกลับแก้ไข..."
                      className="flex-1 min-w-[200px] border border-amber-300 rounded-lg px-2.5 py-1.5 text-xs bg-white"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => act('reject', rejectNote.trim() || 'ผู้อนุมัติส่งกลับแก้ไข')}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-40"
                    >
                      ยืนยันส่งกลับฉบับร่าง
                    </button>
                    <button
                      type="button"
                      onClick={() => { setRejecting(false); setRejectNote(''); }}
                      className="px-2.5 py-1.5 rounded-lg text-xs border border-gray-200 bg-white text-gray-600"
                    >
                      ยกเลิก
                    </button>
                  </div>
                )}
              </div>

              {/* Add Formula Row + Filter */}
              <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-100 flex flex-wrap items-center justify-between gap-2">
                  <div className="text-sm font-semibold text-gray-700">
                    รายการราคาทุนต่อตัน ({filteredLines.length}/{editableLines.length})
                  </div>
                  <div className="flex items-center gap-2">
                    <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer select-none px-2.5 py-1 bg-gray-50 hover:bg-gray-100 rounded-lg border border-gray-200 transition-colors">
                      <input
                        type="checkbox"
                        checked={hideSuspended}
                        onChange={e => setHideSuspended(e.target.checked)}
                        className="rounded text-rose-700 focus:ring-rose-500 h-3.5 w-3.5"
                      />
                      <span>ซ่อนงดขาย</span>
                    </label>
                    <div className="relative">
                      <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-gray-400" />
                      <input
                        type="text"
                        value={lineSearch}
                        onChange={e => setLineSearch(e.target.value)}
                        placeholder="กรองสูตร / รหัส..."
                        className="border border-gray-200 rounded-lg pl-8 pr-3 py-1 text-xs w-44"
                      />
                    </div>
                    {canEditSelected && (
                      <button
                        onClick={saveAllLines}
                        disabled={busy}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-700 text-white hover:bg-rose-800 disabled:opacity-40"
                      >
                        <Save size={14} /> บันทึกทั้งหมด
                      </button>
                    )}
                  </div>
                </div>

                {canEditSelected && (
                  <div className="px-4 py-2.5 bg-gray-50/70 border-b border-gray-100 grid grid-cols-1 sm:grid-cols-12 gap-2 items-center">
                    <div className="sm:col-span-5">
                      <SearchableSelect
                        options={goodOptions}
                        value={addForm.goodId}
                        onChange={val => setAddForm(prev => ({ ...prev, goodId: val }))}
                        placeholder="+ เพิ่มหรืออัปเดตสูตรปุ๋ย..."
                        searchPlaceholder="พิมพ์ชื่อสูตรหรือรหัสสินค้า..."
                        allowClear
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <ThaiNumberInput
                        decimals="auto"
                        maxDecimals={2}
                        placeholder="ราคาทุน (บาท/ตัน)"
                        value={addForm.costPrice}
                        onChange={val => setAddForm(prev => ({ ...prev, costPrice: val }))}
                        className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <input
                        type="text"
                        placeholder="หมายเหตุ"
                        value={addForm.note}
                        onChange={e => setAddForm(prev => ({ ...prev, note: e.target.value }))}
                        className="w-full border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <button
                        type="button"
                        disabled={busy || !addForm.goodId}
                        onClick={handleAddFormula}
                        className="w-full px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#0C447C] text-white disabled:opacity-40"
                      >
                        เพิ่มรายการ
                      </button>
                    </div>
                  </div>
                )}

                <div className="max-h-96 overflow-y-auto">
                  <table className="w-full text-sm">
                    <thead className="sticky top-0 z-10 whitespace-nowrap bg-gray-50 text-gray-500 text-xs uppercase">
                      <tr>
                        <th className="text-left px-3 py-2">สูตรสินค้า</th>
                        <th className="text-left px-3 py-2">สถานะ Pricelist</th>
                        <th className="text-right px-3 py-2 text-[#0C447C]">ราคาขาย (฿)</th>
                        <th className="text-right px-3 py-2">ราคาทุน/ตัน (฿)</th>
                        <th className="text-left px-3 py-2">หมายเหตุ</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {filteredLines.map(l => {
                        const actualIdx = editableLines.findIndex(x => x.GoodId === l.GoodId);
                        const refPrice = priceLineMap[String(l.GoodId)];
                        const statusKey = getPriceStatus(l.GoodId);
                        const badge = LINE_STATUS_BADGE[statusKey] || LINE_STATUS_BADGE.ACTIVE;
                        return (
                          <tr
                            key={`${l.Id || l.GoodId}`}
                            className={statusKey === 'SUSPENDED' ? 'bg-red-50/30' : statusKey === 'DISCONTINUING' ? 'bg-amber-50/20' : ''}
                          >
                            <td className="px-3 py-2">
                              <div className="font-semibold text-gray-800">{l.GoodName || l.GoodId}</div>
                              <div className="text-[11px] text-gray-400">
                                {l.GoodCode || l.GoodId}{l.GoodGroupName ? ` · ${l.GoodGroupName}` : ''}
                              </div>
                            </td>
                            <td className="px-3 py-2">
                              <span className={`px-2 py-0.5 rounded border text-[11px] font-semibold ${badge.style}`}>
                                {badge.label}
                              </span>
                            </td>
                            <td className="px-3 py-2 text-right text-xs font-mono text-[#0C447C]">
                              {statusKey === 'SUSPENDED'
                                ? <span className="text-red-500 font-sans font-semibold italic">งดขาย</span>
                                : (refPrice?.price != null ? `฿${formatMoney(refPrice.price)}` : '—')}
                            </td>
                            <td className="px-3 py-2 text-right">
                              {canEditSelected ? (
                                <ThaiNumberInput
                                  decimals="auto"
                                  maxDecimals={2}
                                  value={l.CostPrice ?? ''}
                                  placeholder="ยังไม่ระบุ"
                                  onValueChange={val => {
                                    const next = [...editableLines];
                                    if (actualIdx >= 0) {
                                      next[actualIdx] = { ...next[actualIdx], CostPrice: val };
                                      setEditableLines(next);
                                    }
                                  }}
                                  onChange={() => {}}
                                  className="w-28 border border-gray-200 rounded px-2 py-1 text-xs font-semibold text-rose-900 bg-white"
                                />
                              ) : (
                                <span className="font-semibold text-rose-900 tabular-nums">
                                  {l.CostPrice != null ? `฿${formatMoney(l.CostPrice)}` : '—'}
                                </span>
                              )}
                            </td>
                            <td className="px-3 py-2">
                              {canEditSelected ? (
                                <input
                                  type="text"
                                  value={l.Note || ''}
                                  placeholder="หมายเหตุ..."
                                  onChange={e => {
                                    const next = [...editableLines];
                                    if (actualIdx >= 0) {
                                      next[actualIdx] = { ...next[actualIdx], Note: e.target.value };
                                      setEditableLines(next);
                                    }
                                  }}
                                  className="w-full border border-gray-200 rounded px-2 py-1 text-xs text-gray-600"
                                />
                              ) : (
                                <span className="text-xs text-gray-500">{l.Note || '—'}</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                      {filteredLines.length === 0 && (
                        <tr>
                          <td colSpan={5} className="px-3 py-6 text-center text-xs text-gray-400">
                            ไม่พบรายการสินค้า
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Audit Trail */}
              <div className="bg-white rounded-2xl border border-gray-100 shadow-sm p-4">
                <div className="text-sm font-semibold text-gray-700 mb-2 flex items-center gap-1.5">
                  <FileClock size={15} /> ประวัติการแก้ไข (Audit)
                </div>
                <div className="space-y-1.5">
                  {sel.audit.map((a, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs text-gray-500">
                      <span className="font-semibold text-gray-700">{a.Action}</span>
                      {a.FromStatus && <span>{a.FromStatus}→{a.ToStatus}</span>}
                      <span>· {a.ByName || '—'}</span>
                      <span>· {formatThaiDate(a.At, true)}</span>
                      {a.Note && <span className="text-gray-400">· {a.Note}</span>}
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

