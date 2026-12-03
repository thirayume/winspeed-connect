import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  approveRebateBookingPricing,
  fetchPendingRebateBookingPricing,
  previewRebateBookingPricing,
  type PendingRebateBookingApproval,
  type RebateBookingPricePreview,
} from '../../services/api';

/** Approval binds to the server's exact prices, date and draft revision. */
export function RebateBookingApproval({ onApproved }: { onApproved?: () => void } = {}) {
  const [enabled, setEnabled] = useState(true);
  const [pendingList, setPendingList] = useState<PendingRebateBookingApproval[]>([]);
  const [loadingPending, setLoadingPending] = useState(true);
  const [pendingErr, setPendingErr] = useState('');
  const [reasonByKey, setReasonByKey] = useState<Record<string, string>>({});

  const [draft, setDraft] = useState('');
  const [preview, setPreview] = useState<RebateBookingPricePreview | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [approved, setApproved] = useState<number[]>([]);

  const loadPending = useCallback(async () => {
    setLoadingPending(true);
    setPendingErr('');
    try {
      const res = await fetchPendingRebateBookingPricing();
      setEnabled(res.enabled);
      setPendingList(res.data || []);
    } catch (e: unknown) {
      setPendingErr(e instanceof Error ? e.message : 'โหลดรายการอนุมัติราคา Rebate ไม่สำเร็จ');
    } finally {
      setLoadingPending(false);
    }
  }, []);

  useEffect(() => {
    void loadPending();
  }, [loadPending]);

  const approvePendingLine = async (
    item: PendingRebateBookingApproval,
    line: PendingRebateBookingApproval['lines'][number]
  ) => {
    const key = `${item.draftId}-${line.lineNo}`;
    const note = (reasonByKey[key] ?? '').trim();
    if (note.length < 5) {
      setMessage('กรุณาระบุเหตุผลการอนุมัติอย่างน้อย 5 ตัวอักษร');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      await approveRebateBookingPricing(item.draftId, {
        lineNo: line.lineNo,
        expectedRevision: item.revision,
        expectedFingerprint: line.fingerprint,
        reason: note,
      });
      setMessage(`อนุมัติราคา Rebate บิล ${item.wfRef || `#${item.draftId}`} รายการที่ ${line.lineNo} เรียบร้อยแล้ว`);
      await loadPending();
      onApproved?.();
    } catch (e: unknown) {
      setMessage(e instanceof Error ? e.message : 'อนุมัติไม่สำเร็จ กรุณารีเฟรชข้อมูล');
    } finally {
      setBusy(false);
    }
  };

  const load = async () => {
    const id = Number(draft);
    if (!/^\d+$/.test(draft) || !Number.isSafeInteger(id) || id < 1 || id > 2147483647) {
      setMessage('กรุณากรอกเลข ID บิลร่างที่ถูกต้อง');
      return;
    }
    setBusy(true);
    setMessage('');
    setPreview(null);
    setApproved([]);
    try {
      setPreview(await previewRebateBookingPricing(id));
    } catch (e: unknown) {
      setMessage(e instanceof Error ? e.message : 'โหลดราคาที่จะอนุมัติไม่สำเร็จ');
    } finally {
      setBusy(false);
    }
  };

  const approve = async (line: RebateBookingPricePreview['lines'][number]) => {
    if (!preview || reason.trim().length < 5) {
      setMessage('กรุณาระบุเหตุผลอย่างน้อย 5 ตัวอักษร');
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      await approveRebateBookingPricing(preview.draftId, {
        lineNo: line.lineNo,
        expectedRevision: preview.revision,
        expectedFingerprint: line.fingerprint,
        reason: reason.trim(),
      });
      setApproved(prev => [...prev, line.lineNo]);
      setMessage('บันทึกอนุมัติแล้ว หากข้อมูลบิลหรือราคาเปลี่ยน ต้องตรวจและอนุมัติใหม่');
      await loadPending();
      onApproved?.();
    } catch (e: unknown) {
      setPreview(null);
      setMessage(e instanceof Error ? e.message : 'อนุมัติไม่สำเร็จ กรุณาโหลดข้อมูลใหม่');
    } finally {
      setBusy(false);
    }
  };

  if (!enabled && !loadingPending) {
    return null;
  }

  return (
    <section className="rounded-lg border border-blue-200 bg-white p-4 space-y-3" aria-label="อนุมัติราคา Rebate ก่อนออก 103">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 className="font-bold text-[#0C447C]">ตรวจและอนุมัติราคา Rebate ก่อนออกใบจอง 103</h3>
          <p className="mt-0.5 text-xs text-gray-600">
            รายการบิลร่างที่ราคาขายต่ำกว่าเกณฑ์มาตรฐานในระบบ Rebate Pool (อนุมัติแล้วจึงยืนยันออกใบจอง 103 ได้)
          </p>
        </div>
        <button
          type="button"
          onClick={() => { void loadPending(); }}
          disabled={loadingPending || busy}
          className="inline-flex items-center gap-1 rounded border border-gray-200 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
        >
          <RefreshCw size={12} className={loadingPending ? 'animate-spin' : ''} /> รีเฟรช
        </button>
      </div>

      {pendingErr && (
        <p className="rounded bg-red-50 px-3 py-2 text-xs text-red-700">{pendingErr}</p>
      )}
      {message && (
        <p role="status" className="rounded bg-blue-50 px-3 py-2 text-xs font-medium text-[#0C447C]">
          {message}
        </p>
      )}

      {loadingPending ? (
        <p className="text-xs text-gray-500">กำลังตรวจสอบบิลร่างที่รออนุมัติราคา Rebate...</p>
      ) : pendingList.length === 0 ? (
        <p className="text-xs text-gray-500">ไม่มีบิลร่างที่ค้างอนุมัติราคา Rebate ในขณะนี้</p>
      ) : (
        <div className="space-y-2.5">
          {pendingList.map(item => (
            <div key={item.draftId} className="rounded-lg border border-amber-200 bg-amber-50/40 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-bold text-[#0C447C]">
                    {item.wfRef || `บิล #${item.draftId}`}
                  </span>
                  <span className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] text-gray-600 border border-gray-200">
                    ID #{item.draftId} · rev {item.revision}
                  </span>
                  {item.custName && <span className="font-semibold text-gray-800">{item.custName}</span>}
                  {item.truckPlate && <span className="text-gray-600">รถ {item.truckPlate}</span>}
                </div>
                <span className="text-[11px] text-gray-500">
                  {item.salesName ? `ผู้ขาย: ${item.salesName} · ` : ''}วันที่ใช้ราคา {item.saleDate}
                </span>
              </div>

              {item.lines.map(line => {
                const key = `${item.draftId}-${line.lineNo}`;
                const val = reasonByKey[key] ?? '';
                return (
                  <div key={key} className="rounded border border-gray-200 bg-white p-2.5 text-xs space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-gray-900">
                        รายการ {line.lineNo} · {line.goodName || `สินค้า #${line.goodId}`} · {line.quantityTon} ตัน
                      </span>
                      <span className="font-mono text-gray-700">
                        ราคากลาง {line.basePrice} · ราคาขาย {line.sellingPrice} · ออกบิล {line.invoicePrice} · Rebate {line.rebatePerTon} บ./ตัน
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        maxLength={500}
                        value={val}
                        disabled={busy}
                        onChange={e => setReasonByKey(prev => ({ ...prev, [key]: e.target.value }))}
                        placeholder="ระบุเหตุผลการอนุมัติ (อย่างน้อย 5 ตัวอักษร)..."
                        className="min-w-[220px] flex-1 rounded border border-gray-300 px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => { void approvePendingLine(item, line); }}
                        className="rounded bg-emerald-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-50"
                      >
                        อนุมัติรายการนี้
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      <details className="pt-1 text-xs text-gray-600">
        <summary className="cursor-pointer font-medium hover:text-[#0C447C]">
          ค้นหาด้วยเลข ID บิลร่างโดยตรง
        </summary>
        <div className="mt-2 flex flex-wrap gap-2">
          <label className="sr-only" htmlFor="rebate-draft-id">ID บิลร่าง</label>
          <input
            id="rebate-draft-id"
            inputMode="numeric"
            value={draft}
            disabled={busy}
            placeholder="ID บิลร่าง"
            onChange={e => { setDraft(e.target.value); setPreview(null); setApproved([]); setMessage(''); }}
            className="rounded border border-gray-300 px-3 py-1.5 text-xs"
          />
          <button
            type="button"
            onClick={load}
            disabled={busy}
            className="rounded bg-[#0C447C] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
          >
            ตรวจราคา
          </button>
        </div>
        {preview && (
          <div className="mt-2 space-y-2">
            <p className="text-xs text-gray-600">บิลร่าง #{preview.draftId} · รุ่น {preview.revision} · วันที่ใช้ราคา {preview.saleDate}</p>
            {preview.lines.map(line => (
              <div key={line.lineNo} className="rounded border border-gray-200 p-2.5 text-xs">
                <p className="font-semibold">รายการ {line.lineNo} · สินค้า #{line.goodId} · {line.quantityTon} ตัน</p>
                <p>ราคากลาง {line.basePrice} · ราคาขาย {line.sellingPrice} · ราคาออกบิล {line.invoicePrice} · Rebate {line.rebatePerTon} บาท/ตัน</p>
                {line.requiresManagerApproval ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      id={`rebate-reason-${line.lineNo}`}
                      maxLength={500}
                      value={reason}
                      disabled={busy}
                      placeholder="เหตุผลการอนุมัติ (อย่างน้อย 5 ตัวอักษร)"
                      onChange={e => setReason(e.target.value)}
                      className="flex-1 rounded border border-gray-300 px-2 py-1 text-xs"
                    />
                    <button
                      type="button"
                      disabled={busy || approved.includes(line.lineNo)}
                      onClick={() => approve(line)}
                      className="rounded bg-emerald-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-50"
                    >
                      {approved.includes(line.lineNo) ? 'อนุมัติแล้ว' : 'อนุมัติรายการนี้'}
                    </button>
                  </div>
                ) : (
                  <p className="mt-1 text-emerald-700">ไม่ต้องอนุมัติเกินเกณฑ์</p>
                )}
              </div>
            ))}
          </div>
        )}
      </details>
    </section>
  );
}
