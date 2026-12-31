import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchGiveawayItems,
  fetchGiveawayLoanOptions,
  fetchGiveawayQuotaLoanLenders,
  fetchGiveawayQuotaLoans,
  createGiveawayQuotaLoan,
  decideGiveawayQuotaLoan,
  repayGiveawayQuotaLoan,
  type GiveawayLoanCentralStock,
  type GiveawayLoanLenderRow,
  type GiveawayLoanOption,
  type GiveawayQuotaLoan,
} from '../../services/api';
import type { GiveawayItem } from '../../types';
import { useAuthStore } from '../../store/auth-store';
import { appConfirm, appPrompt } from '../ui/AppAlert';
import { ThaiNumberInput } from '../ui/ThaiNumberInput';
import { SearchableSelect, type SearchableSelectOption } from '../ui/SearchableSelect';
import { formatNumber } from '../../utils/number';

const lenderIdOf = (l: GiveawayLoanLenderRow) => Number(l.BudgetId ?? l.LenderBudgetId ?? 0);
const lenderQtyOf = (l: GiveawayLoanLenderRow) => Number(l.LendableQty ?? l.NetAvailable ?? l.RemainingQty ?? 0);

const labels: Record<string, string> = {
  PENDING: 'รอผู้ให้ยืม/หัวหน้าอนุมัติ',
  APPROVED: 'มีโควต้าค้างคืน',
  REJECTED: 'ไม่อนุมัติ',
  CANCELLED: 'ยกเลิก',
  RETURNED: 'คืนครบแล้ว',
};

export function GiveawayQuotaLoansPanel({
  onChanged,
  initialYear,
  initialGoodId,
  initialRequiredQty,
  borrowerUserId,
  hideHeader = false,
}: {
  onChanged?: () => void;
  initialYear?: number;
  initialGoodId?: string | number | null;
  initialRequiredQty?: number | null;
  borrowerUserId?: number | null;
  hideHeader?: boolean;
}) {
  const user = useAuthStore(s => s.user);
  const effectiveBorrowerUserId = borrowerUserId ?? user?.id ?? null;
  const [year, setYear] = useState(initialYear || new Date().getFullYear() + 543);
  const [items, setItems] = useState<GiveawayQuotaLoan[]>([]);
  const [masterItems, setMasterItems] = useState<GiveawayItem[]>([]);
  const [own, setOwn] = useState<GiveawayLoanOption[]>([]);
  const [lenders, setLenders] = useState<GiveawayLoanLenderRow[]>([]);
  const [centralStock, setCentralStock] = useState<GiveawayLoanCentralStock | null>(null);
  const [loadingLenders, setLoadingLenders] = useState(false);
  const [database, setDatabase] = useState('');
  const [selectedGoodId, setSelectedGoodId] = useState(initialGoodId != null ? String(initialGoodId) : '');
  const [lenderBudgetId, setLenderBudgetId] = useState('');
  const [quantity, setQuantity] = useState(initialRequiredQty && initialRequiredQty > 0 ? String(initialRequiredQty) : '');
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState('');
  const [nextCursor, setNextCursor] = useState<number | null>(null);
  const sequence = useRef(0);
  const lenderSequence = useRef(0);

  const refresh = useCallback(async () => {
    const seq = ++sequence.current;
    setLoading(true);
    setError('');
    try {
      const [list, options, catalog] = await Promise.all([
        fetchGiveawayQuotaLoans(),
        fetchGiveawayLoanOptions(year).catch(() => ({ database: '', items: [] as GiveawayLoanOption[] })),
        fetchGiveawayItems().catch(() => [] as GiveawayItem[]),
      ]);
      if (seq !== sequence.current) return;
      if (!list.database) throw Error('ไม่สามารถระบุฐานข้อมูลได้ กรุณาโหลดใหม่');
      if (options.database && list.database !== options.database) {
        throw Error('ฐานข้อมูลเปลี่ยน กรุณาโหลดใหม่');
      }
      setDatabase(list.database);
      setItems(list.items);
      setOwn(options.items);
      setMasterItems(Array.isArray(catalog) ? catalog : []);
      setNextCursor(list.nextCursor ?? null);
    } catch (e) {
      if (seq === sequence.current) {
        setDatabase('');
        setItems([]);
        setOwn([]);
        setNextCursor(null);
        setError((e as Error).message);
      }
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  }, [year]);

  useEffect(() => {
    setLenderBudgetId('');
    setLenders([]);
    setCentralStock(null);
    if (initialGoodId != null) setSelectedGoodId(String(initialGoodId));
    if (initialRequiredQty && initialRequiredQty > 0) setQuantity(String(initialRequiredQty));
    void refresh();
    return () => {
      sequence.current++;
      lenderSequence.current++;
    };
  }, [refresh, user?.id, user?.actorId, initialGoodId, initialRequiredQty]);

  useEffect(() => {
    const seq = ++lenderSequence.current;
    setLenderBudgetId('');
    setLenders([]);
    setCentralStock(null);
    if (!selectedGoodId || !database) return;
    setLoadingLenders(true);
    fetchGiveawayQuotaLoanLenders({
      goodId: selectedGoodId,
      periodYear: year,
      excludeUserId: effectiveBorrowerUserId ?? undefined,
    })
      .then(res => {
        if (seq !== lenderSequence.current) return;
        if (res.database && res.database !== database) {
          throw Error('ฐานข้อมูลเปลี่ยน กรุณาโหลดใหม่');
        }
        setCentralStock(res.centralStock || null);
        setLenders(Array.isArray(res.lenders) ? res.lenders : []);
      })
      .catch(e => {
        if (seq === lenderSequence.current) {
          setCentralStock(null);
          setLenders([]);
          setError((e as Error).message);
        }
      })
      .finally(() => {
        if (seq === lenderSequence.current) setLoadingLenders(false);
      });
    return () => {
      lenderSequence.current++;
    };
  }, [selectedGoodId, year, database, effectiveBorrowerUserId]);

  const matchedBorrowerBudget = useMemo(() => {
    if (!selectedGoodId) return null;
    return (
      own.find(
        r =>
          String(r.GoodId) === String(selectedGoodId) &&
          (effectiveBorrowerUserId == null || Number(r.SalesUserId) === Number(effectiveBorrowerUserId))
      ) || null
    );
  }, [own, selectedGoodId, effectiveBorrowerUserId]);

  const goodOptions: SearchableSelectOption[] = useMemo(() => {
    const seen = new Set<string>();
    const opts: SearchableSelectOption[] = [];
    for (const o of own) {
      const gid = String(o.GoodId);
      if (seen.has(gid)) continue;
      seen.add(gid);
      opts.push({
        value: gid,
        label: o.GoodCode ? `[${o.GoodCode}] ${o.GoodName || o.ItemName}` : (o.GoodName || o.ItemName),
        sublabel: `มีแถวโควต้าแล้ว · คงเหลือ ${Number(o.RemainingQty || 0).toLocaleString()} ชิ้น`,
        badge: o.Region || undefined,
        keywords: `${o.GoodCode || ''} ${o.GoodName || ''} ${o.ItemName || ''}`,
      });
    }
    for (const m of masterItems) {
      const gid = String(m.GoodID || m.Id);
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      const name = m.GoodName || m.ItemName;
      opts.push({
        value: gid,
        label: m.GoodCode ? `[${m.GoodCode}] ${name}` : name,
        sublabel: `ยังไม่มีแถวโควต้า · ระบบจะสร้างให้เมื่ออนุมัติ · ตรา ${m.Brand}`,
        badge: m.Brand || undefined,
        keywords: `${m.GoodCode || ''} ${name} ${m.ItemName || ''} ${m.Brand || ''}`,
      });
    }
    return opts;
  }, [own, masterItems]);

  const selectedLender = useMemo(
    () => lenders.find(l => String(lenderIdOf(l)) === lenderBudgetId) || null,
    [lenders, lenderBudgetId]
  );

  const requestedQtyNum = Number(quantity) || 0;
  const centralStockShort =
    centralStock != null && requestedQtyNum > 0 && centralStock.centralNetAvailable < requestedQtyNum;
  const centralStockEmpty = centralStock != null && centralStock.centralNetAvailable <= 0;
  const lenderShort =
    selectedLender != null && requestedQtyNum > 0 && lenderQtyOf(selectedLender) < requestedQtyNum;

  const more = async () => {
    if (!nextCursor || loading || busy) return;
    const seq = sequence.current;
    setLoading(true);
    setError('');
    try {
      const page = await fetchGiveawayQuotaLoans(nextCursor);
      if (seq !== sequence.current) return;
      if (page.database !== database) throw Error('ฐานข้อมูลเปลี่ยน กรุณาโหลดใหม่');
      setItems(current => [...current, ...page.items.filter(row => !current.some(old => old.id === row.id))]);
      setNextCursor(page.nextCursor ?? null);
    } catch (e) {
      if (seq === sequence.current) setError((e as Error).message);
    } finally {
      if (seq === sequence.current) setLoading(false);
    }
  };

  const requestKey = async (kind: string, payload: unknown) => {
    const bytes = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(
        JSON.stringify({ kind, database, user: user?.id, actor: user?.actorId || user?.id, payload })
      )
    );
    const key = `wf-quota-loan:${Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')}`;
    let id = sessionStorage.getItem(key);
    if (!id) {
      id = crypto.randomUUID();
      sessionStorage.setItem(key, id);
    }
    return { key, id };
  };

  const complete = async () => {
    onChanged?.();
    await refresh();
  };

  const submit = async () => {
    if (
      !selectedGoodId ||
      !lenderBudgetId ||
      !/^\d+(?:\.\d{1,2})?$/.test(quantity) ||
      !Number.isFinite(requestedQtyNum) ||
      requestedQtyNum <= 0 ||
      requestedQtyNum > 9999999999.99 ||
      !reason.trim()
    ) {
      setError('กรุณาเลือกสินค้า ผู้ให้ยืม จำนวน และเหตุผลให้ครบ');
      return;
    }
    if (centralStockShort || centralStockEmpty) {
      setError(
        `สต็อคกลางคงเหลือสุทธิไม่พอ (เหลือ ${Math.max(0, centralStock?.centralNetAvailable ?? 0).toLocaleString()} ชิ้น) — ไม่สามารถขอยืมโควต้าได้`
      );
      return;
    }
    if (lenderShort) {
      setError(
        `โควต้าที่ผู้ให้ยืมให้ยืมได้ไม่พอ (ให้ยืมได้ ${selectedLender ? lenderQtyOf(selectedLender).toLocaleString() : '0'} ชิ้น)`
      );
      return;
    }
    if (!(await appConfirm('ยื่นคำขอยืมโควต้า ผู้ให้ยืมหรือผู้มีสิทธิ์อนุมัติต้องอนุมัติก่อนจึงจะนำมาใช้ได้ ใช่หรือไม่?'))) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const payload = {
        expectedDatabase: database,
        borrowerBudgetId: matchedBorrowerBudget ? matchedBorrowerBudget.Id : null,
        borrowerUserId: effectiveBorrowerUserId ?? undefined,
        lenderBudgetId: Number(lenderBudgetId),
        quantity: requestedQtyNum.toFixed(2),
        reason: reason.trim(),
      };
      const token = await requestKey('request', payload);
      await createGiveawayQuotaLoan({ ...payload, requestId: token.id });
      sessionStorage.removeItem(token.key);
      setQuantity('');
      setReason('');
      setLenderBudgetId('');
      setNotice('ยื่นคำขอแล้ว รอผู้ให้ยืมหรือผู้มีสิทธิ์อนุมัติ');
      await complete();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const decide = async (row: GiveawayQuotaLoan, action: 'approve' | 'reject' | 'cancel') => {
    const note = await appPrompt('ระบุเหตุผลการพิจารณาคำขอยืมโควต้า');
    if (!note?.trim()) return;
    if (
      !(await appConfirm(
        `ยืนยัน${action === 'approve' ? 'อนุมัติ' : action === 'reject' ? 'ไม่อนุมัติ' : 'ยกเลิก'}คำขอ #${row.id}?`
      ))
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await decideGiveawayQuotaLoan(row.id, {
        expectedDatabase: database,
        revision: row.revision,
        action,
        reason: note.trim(),
      });
      await complete();
      setNotice('บันทึกผลพิจารณาแล้ว');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const repay = async (row: GiveawayQuotaLoan) => {
    const qty = await appPrompt(`จำนวนโควต้าที่คืน (ค้าง ${row.outstanding} ชิ้น)`, String(row.outstanding));
    if (!qty || !/^\d+(?:\.\d{1,2})?$/.test(qty) || Number(qty) <= 0 || Number(qty) > row.outstanding) return;
    const note = await appPrompt('ระบุเหตุผลการคืนโควต้า');
    if (!note?.trim()) return;
    if (!(await appConfirm(`คืนโควต้า ${qty} ชิ้นให้ผู้ให้ยืม? ระบบจะตรวจว่าผู้ยืมมีโควต้าเหลือพอคืน`))) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const payload = { expectedDatabase: database, quantity: Number(qty).toFixed(2), reason: note.trim() };
      const token = await requestKey(`return:${row.id}`, payload);
      await repayGiveawayQuotaLoan(row.id, { ...payload, requestId: token.id });
      sessionStorage.removeItem(token.key);
      await complete();
      setNotice('คืนโควต้าแล้ว');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={hideHeader ? 'space-y-4 p-0' : 'space-y-4 p-2 sm:p-4'}>
      {!hideHeader && (
        <div>
          <h2 className="font-bold text-[#0C447C]">ยืม/คืนโควต้าของแถม (ขาย & ส่งเสริมการขาย)</h2>
          <p className="text-xs sm:text-sm text-gray-600">
            ยืมได้ทั้งในภาคเดียวกัน ต่างภาค และข้ามทีมขาย/ส่งเสริมการขาย — ผู้ยืมไม่จำเป็นต้องมีแถวโควต้าเดิมล่วงหน้า โดยต้องมีสต็อคกลางคงเหลือสุทธิเพียงพอ
          </p>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <label className="text-xs sm:text-sm font-medium text-gray-700">
          ปีงบ (พ.ศ.)
          <input
            type="number"
            value={year}
            disabled={busy || loading}
            onChange={e => setYear(Number(e.target.value))}
            className="ml-2 w-24 rounded-lg border border-gray-300 p-1.5 text-sm"
          />
        </label>
        <button
          type="button"
          disabled={busy || loading}
          onClick={refresh}
          className="rounded-lg border border-gray-300 bg-white px-3 py-1.5 text-xs sm:text-sm hover:bg-gray-50 disabled:opacity-50"
        >
          รีเฟรชโควต้า
        </button>
      </div>

      {loading && <p role="status" className="text-xs text-gray-500">กำลังตรวจโควต้า...</p>}
      {error && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">{error}</p>}
      {notice && <p role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-700">{notice}</p>}

      <fieldset
        disabled={busy || loading || !database}
        className="space-y-3 rounded-xl border border-gray-200 bg-slate-50/50 p-3.5 disabled:opacity-50"
      >
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-semibold text-gray-700">รายการของแถมที่ต้องการยืม *</label>
            <SearchableSelect
              options={goodOptions}
              value={selectedGoodId}
              onChange={val => {
                setSelectedGoodId(val);
                setError('');
              }}
              placeholder="-- เลือกสินค้าของแถม --"
              searchPlaceholder="ค้นหารหัสหรือชื่อสินค้า..."
              allowClear
            />
            {selectedGoodId && (
              <div className="mt-1 text-[11px]">
                {matchedBorrowerBudget ? (
                  <span className="text-emerald-700">
                    มีแถวโควต้าแล้ว (คงเหลือ {Number(matchedBorrowerBudget.RemainingQty || 0).toLocaleString()} ชิ้น)
                  </span>
                ) : (
                  <span className="text-blue-700">
                    ยังไม่มีแถวโควต้าสำหรับรายการนี้ — ระบบจะสร้างแถวใหม่ให้เมื่ออนุมัติ
                  </span>
                )}
              </div>
            )}
          </div>

          <div>
            <label className="mb-1 block text-xs font-semibold text-gray-700">
              ผู้ให้ยืม (ฝ่ายขาย & ส่งเสริมการขายทุกภาค) *
            </label>
            <select
              className="block w-full rounded-lg border border-gray-300 bg-white p-2 text-xs sm:text-sm"
              value={lenderBudgetId}
              disabled={!selectedGoodId || loadingLenders}
              onChange={e => {
                setLenderBudgetId(e.target.value);
                setError('');
              }}
            >
              <option value="">
                {!selectedGoodId
                  ? '-- เลือกสินค้าก่อน --'
                  : loadingLenders
                    ? 'กำลังโหลดรายชื่อผู้ให้ยืม...'
                    : lenders.length === 0
                      ? '-- ไม่พบผู้ให้ยืมที่มีโควต้า --'
                      : '-- เลือกผู้ให้ยืม --'}
              </option>
              {lenders.map(l => {
                const bid = lenderIdOf(l);
                const lendable = lenderQtyOf(l);
                return (
                <option key={bid} value={bid} disabled={lendable <= 0}>
                  {l.DisplayName || l.EmpName} · {l.PositionName ? `${l.PositionName} · ` : ''}{l.Region} · ให้ยืมได้{' '}
                  {lendable.toLocaleString()} (คงเหลือ {Number(l.RemainingQty).toLocaleString()}
                  {Number(l.OpenDraftQty) > 0 ? ` · Draft ${Number(l.OpenDraftQty).toLocaleString()}` : ''})
                </option>
                );
              })}
            </select>
          </div>
        </div>

        {centralStock && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2 ${
              centralStockEmpty || centralStockShort
                ? 'border-red-300 bg-red-50 text-red-800'
                : 'border-emerald-200 bg-emerald-50 text-emerald-900'
            }`}
          >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                <strong>สต็อคกลางสุทธิ:</strong>{' '}
                <span className="font-black tabular-nums">{Number(centralStock.centralNetAvailable).toLocaleString()}</span> ชิ้น
              </span>
              <span className="text-[11px] opacity-80">
                (WinSpeed {Number(centralStock.wsStock).toLocaleString()} − APP รอตัด{' '}
                {Number(centralStock.unmatchedApp).toLocaleString()} − Draft ค้าง{' '}
                {Number(centralStock.openDraftsAllUsers).toLocaleString()})
              </span>
            </div>
            {!centralStock.stockVerified && (
              <span className="rounded bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">
                ยังไม่ยืนยันสต็อคคลังสด
              </span>
            )}
          </div>
        )}

        {(centralStockShort || centralStockEmpty) && (
          <p role="alert" className="text-xs font-bold text-red-700">
            สต็อคกลางคงเหลือสุทธิไม่พอ (เหลือ {Math.max(0, centralStock?.centralNetAvailable ?? 0).toLocaleString()} ชิ้น) — ไม่สามารถเบิกหรือขอยืมได้
          </p>
        )}

        {lenderShort && !centralStockShort && (
          <p role="alert" className="text-xs font-bold text-amber-700">
            โควต้าที่ผู้ให้ยืมให้ยืมได้ไม่พอ (ให้ยืมได้ {selectedLender ? lenderQtyOf(selectedLender).toLocaleString() : '0'} ชิ้น)
          </p>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <label className="text-xs font-semibold text-gray-700">
            จำนวนที่ขอยืม *
            <ThaiNumberInput
              decimals="auto"
              maxDecimals={2}
              min={0.01}
              className="mt-1 block w-full rounded-lg border border-gray-300 bg-white p-2 text-right text-sm tabular-nums"
              value={quantity}
              onChange={setQuantity}
            />
          </label>
          <label className="text-xs font-semibold text-gray-700">
            เหตุผลการยืม *
            <input
              maxLength={500}
              className="mt-1 block w-full rounded-lg border border-gray-300 bg-white p-2 text-sm"
              value={reason}
              onChange={e => setReason(e.target.value)}
            />
          </label>
        </div>

        <button
          type="button"
          onClick={submit}
          disabled={centralStockEmpty || centralStockShort || lenderShort || loadingLenders}
          className="rounded-lg bg-[#0C447C] px-4 py-2 text-xs sm:text-sm font-bold text-white hover:bg-[#093561] disabled:cursor-not-allowed disabled:opacity-40"
        >
          ยื่นขอยืมโควต้า
        </button>
      </fieldset>

      {!loading && !error && !items.length && (
        <p className="text-sm text-gray-500">ไม่มีคำขอที่แสดงได้</p>
      )}
      {items.map(row => (
        <article key={row.id} className="space-y-2 rounded-xl border border-gray-200 bg-white p-3 text-sm">
          <p className="font-semibold text-gray-800">
            #{row.id} · {row.borrowerName} ยืมจาก {row.lenderName} · {row.goodName}
          </p>
          <p className="text-xs text-gray-600">
            <span className="font-semibold">{labels[row.status] || row.status}</span> · ยืม{' '}
            <span className="tabular-nums">{formatNumber(row.quantity, 0)}</span> · คืนแล้ว{' '}
            <span className="tabular-nums">{formatNumber(row.returnedQty, 0)}</span> · ค้าง{' '}
            <span className="tabular-nums">{formatNumber(row.status === 'APPROVED' ? row.outstanding : 0, 0)}</span> ชิ้น
          </p>
          <p className="text-xs text-gray-500">
            {row.isOpening ? 'ยอดยืมยกมาจากก่อนวันเริ่มข้อมูล' : row.reason}
          </p>
          <div className="flex flex-wrap gap-3 text-xs font-semibold">
            {row.canDecide && (
              <>
                <button disabled={busy} onClick={() => decide(row, 'approve')} className="text-green-700 underline">
                  อนุมัติยืม
                </button>
                <button disabled={busy} onClick={() => decide(row, 'reject')} className="text-red-700 underline">
                  ไม่อนุมัติ
                </button>
              </>
            )}
            {row.canCancel && (
              <button disabled={busy} onClick={() => decide(row, 'cancel')} className="text-gray-600 underline">
                ยกเลิกคำขอ
              </button>
            )}
            {row.canRepay && (
              <button disabled={busy} onClick={() => repay(row)} className="text-blue-700 underline">
                คืนโควต้า
              </button>
            )}
          </div>
        </article>
      ))}
      {nextCursor && (
        <button
          type="button"
          disabled={loading || busy}
          onClick={more}
          className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-semibold"
        >
          ดูรายการก่อนหน้า
        </button>
      )}
    </section>
  );
}
