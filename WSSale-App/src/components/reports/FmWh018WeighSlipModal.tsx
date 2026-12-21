/**
 * FmWh018WeighSlipModal.tsx — ใบชั่งน้ำหนัก / ใบส่งมอบสินค้า (FM-WH-018 Rev.00 (8/10/2569))
 * อ่านข้อมูลจาก dbo.WGHD / dbo.WGDT / dbo.EMDriver (READ-ONLY)
 * รองรับการพิมพ์ 1 ใบ หรือพิมพ์ทั้งหมด (1 ใบต่อหน้า A4 Portrait) สำหรับ Sale Trip ที่มีหลายใบชั่ง
 */
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Printer, X, AlertTriangle, Scale, RefreshCw } from 'lucide-react';
import { fetchTripWeighSlips, type FmWh018DisplayRow, type FmWh018Slip } from '../../services/api';
import { useCompanyStore } from '../../store/company-store';
import { formatNumber, formatQty } from '../../utils/number';
import { formatBuddhistDateOnly, formatBuddhistDateTime, resolveFmWh018DisplayRowQty } from '../../utils/weighSlipFormat';

export interface FmWh018WeighSlipModalProps {
  tripId?: number | string;
  tripCode?: string | null;
  slips?: FmWh018Slip[];
  initialSlipId?: number | null;
  onClose: () => void;
}

const PRINT_CSS = `
@media print {
  @page { size: A4 portrait; margin: 10mm; }
  body { margin: 0; padding: 0; background: white !important; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  body > :not(.fm-wh-018-print-root) { display: none !important; }
  .fm-wh-018-print-root {
    display: block !important;
    position: static !important;
    padding: 0 !important;
    background: none !important;
    overflow: visible !important;
    height: auto !important;
  }
  .fm-wh-018-no-print { display: none !important; }
  .fm-wh-018-print-root[data-print-mode="single"] .fm-wh-018-page[data-active="false"] {
    display: none !important;
  }
  .fm-wh-018-print-root[data-print-mode="all"] .fm-wh-018-page {
    display: block !important;
  }
  .fm-wh-018-page {
    width: 100% !important;
    max-width: none !important;
    min-height: auto !important;
    margin: 0 !important;
    padding: 4mm 2mm !important;
    box-shadow: none !important;
    border: 0 !important;
    border-radius: 0 !important;
    page-break-after: always;
    break-after: page;
  }
  .fm-wh-018-page:last-child {
    page-break-after: auto;
    break-after: auto;
  }
}`;

function formatWeightKg(v: number | null | undefined) {
  if (v == null || !Number.isFinite(Number(v))) {
    return <span className="text-gray-400 font-normal">ยังไม่ชั่ง</span>;
  }
  return <>{formatNumber(Number(v), 0)} กก.</>;
}

function FmWh018SlipSheet({
  slip,
  isActive,
  companyName,
  companyNameEng,
  companyAddr,
  companyTel,
  companyTaxId,
}: {
  slip: FmWh018Slip;
  isActive: boolean;
  companyName: string;
  companyNameEng?: string | null;
  companyAddr: string;
  companyTel?: string | null;
  companyTaxId?: string | null;
}) {
  const isWeighingInOnly = String(slip.status ?? '').trim() === '2' || slip.weightOut == null;
  const rows: FmWh018DisplayRow[] = slip.displayRows && slip.displayRows.length > 0
    ? slip.displayRows
    : (slip.items || []).map(it => ({
        rowKey: `${it.listNo}`,
        listNo: it.listNo,
        goodId: it.goodId,
        goodName: it.goodName,
        goodWeight: it.goodWeight || 50,
        kasob: it.goodKasob,
        ton: it.goodTon,
        goodKasob: it.goodKasob,
        goodTon: it.goodTon,
        soDocuNo: it.soDocuNo,
        couponNo: it.couponNo,
        stoCode: it.stoCode,
        isSplitSubRow: false,
      }));
  const netKg = slip.weightNet != null && Number.isFinite(Number(slip.weightNet)) ? Math.abs(Number(slip.weightNet)) : null;
  const resolvedFormCode = slip.formCode !== undefined ? slip.formCode : 'FM-WH-018 Rev.00 (8/10/2569)';

  return (
    <article
      className={`fm-wh-018-page mx-auto max-w-[210mm] bg-white p-6 sm:p-8 shadow-lg rounded-xl border border-gray-200 text-black ${
        isActive ? 'block' : 'hidden'
      }`}
      data-active={isActive ? 'true' : 'false'}
      style={{ fontFamily: '"Sarabun","TH Sarabun New",sans-serif' }}
    >
      {/* Top Company & Document Header */}
      <div className="flex items-start justify-between gap-4 border-b-2 border-black pb-3">
        <div className="min-w-0 flex-1">
          <div className="text-base font-extrabold leading-tight text-black">{companyName}</div>
          {companyNameEng && <div className="text-[11px] font-semibold text-gray-700 leading-tight">{companyNameEng}</div>}
          {companyAddr && <div className="text-[11px] text-gray-700 mt-0.5 leading-snug">{companyAddr}</div>}
          <div className="text-[11px] text-gray-600 flex flex-wrap gap-x-3">
            {companyTel && <span>โทร. {companyTel}</span>}
            {companyTaxId && <span>เลขประจำตัวผู้เสียภาษี {companyTaxId}</span>}
          </div>
        </div>
        <div className="shrink-0 text-right space-y-1">
          <div className="inline-block border-2 border-black rounded px-3 py-1 bg-gray-50">
            <div className="text-[10px] font-bold text-gray-600 uppercase tracking-wide">เลขที่ใบขน (MoveBill)</div>
            <div className="text-xl font-black font-mono leading-tight text-black tracking-wide">
              {slip.moveBill || '-'}
            </div>
          </div>
          {resolvedFormCode && (
            <div className="text-[10px] font-bold text-gray-600 font-mono">
              {resolvedFormCode}
            </div>
          )}
        </div>
      </div>

      {/* Title Bar */}
      <div className="my-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h1 className="text-lg font-black text-black">ใบชั่งน้ำหนัก / ใบส่งมอบสินค้า (Truckscale)</h1>
          {isWeighingInOnly && (
            <span className="inline-flex items-center gap-1 rounded border border-amber-500 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-900">
              <AlertTriangle size={12} /> กำลังชั่ง (ยังไม่ชั่งออก)
            </span>
          )}
        </div>
        <div className="text-xs text-gray-700 font-medium">
          วันที่ชั่ง: <strong className="font-mono text-black">{formatBuddhistDateOnly(slip.dateInText || slip.dateReg)}</strong>
        </div>
      </div>

      {/* Customer & Truck Info Box */}
      <div className="grid grid-cols-12 gap-2 border border-black rounded p-2.5 text-xs mb-3 bg-gray-50/40">
        <div className="col-span-8 space-y-1">
          <div className="flex gap-1.5">
            <span className="font-bold text-gray-700 w-20 shrink-0">ชื่อลูกค้า:</span>
            <span className="font-bold text-black text-[13px]">{slip.customerName || '-'}</span>
          </div>
          <div className="flex gap-1.5">
            <span className="font-bold text-gray-700 w-20 shrink-0">รหัสลูกค้า:</span>
            <span className="font-mono font-semibold text-black">{slip.customerCode || '-'}</span>
          </div>
        </div>
        <div className="col-span-4 space-y-1 border-l border-gray-300 pl-2.5">
          <div className="flex justify-between gap-1">
            <span className="font-bold text-gray-700 shrink-0">ทะเบียนรถ:</span>
            <span className="font-mono font-black text-black text-[13px]">{slip.truckPlate || '-'}</span>
          </div>
          <div className="flex justify-between gap-1">
            <span className="font-bold text-gray-700 shrink-0">ใบสั่งจองหลัก:</span>
            <span className="font-mono font-semibold text-black">{slip.docuNo || '-'}</span>
          </div>
        </div>
      </div>

      {/* Full-Bordered Line Items Table */}
      <div className="border border-black rounded overflow-hidden mb-2">
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="bg-gray-100 border-b border-black text-black font-bold text-center">
              <th className="py-1.5 px-1.5 border-r border-black w-10">ลำดับ</th>
              <th className="py-1.5 px-2 border-r border-black text-left">รายการสินค้า</th>
              <th className="py-1.5 px-1.5 border-r border-black w-16">กก./กระสอบ</th>
              <th className="py-1.5 px-1.5 border-r border-black w-20">จำนวน (กระสอบ)</th>
              <th className="py-1.5 px-1.5 border-r border-black w-20">น้ำหนัก (ตัน)</th>
              <th className="py-1.5 px-1.5 border-r border-black w-24">เลขที่ใบสั่งจอง (SO)</th>
              <th className="py-1.5 px-1.5 border-r border-black w-24">เลขที่ตั๋ว</th>
              <th className="py-1.5 px-1.5 w-20">จุดจ่าย (ส./ค.)</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-300">
            {rows.length > 0 ? (
              rows.map((row, idx) => {
                const { kasob, ton } = resolveFmWh018DisplayRowQty(row);
                const stoTooltip = row.stoLabel || row.stoName || undefined;
                return (
                <tr key={row.rowKey || `${row.listNo}-${idx}`} className={row.isSplitSubRow ? 'bg-gray-50/50' : ''}>
                  <td className="py-1.5 px-1.5 border-r border-black text-center font-mono">
                    {row.isSplitSubRow ? '' : row.listNo}
                  </td>
                  <td className="py-1.5 px-2 border-r border-black font-medium text-black">
                    {row.isSplitSubRow ? (
                      <span className="pl-3 text-gray-700">↳ {row.goodName} (จุดจ่ายที่ 2)</span>
                    ) : (
                      row.goodName || '-'
                    )}
                  </td>
                  <td className="py-1.5 px-1.5 border-r border-black text-right font-mono tabular-nums">
                    {formatNumber(row.goodWeight || 50, 0)}
                  </td>
                  <td className="py-1.5 px-1.5 border-r border-black text-right font-mono font-semibold tabular-nums">
                    {formatNumber(kasob, 0)}
                  </td>
                  <td className="py-1.5 px-1.5 border-r border-black text-right font-mono font-bold tabular-nums">
                    {formatQty(ton, 2)}
                  </td>
                  <td className="py-1.5 px-1.5 border-r border-black text-center font-mono text-[11px]">
                    {row.soDocuNo || '-'}
                  </td>
                  <td className="py-1.5 px-1.5 border-r border-black text-center font-mono text-[11px]">
                    {row.couponNo || '-'}
                  </td>
                  <td className="py-1.5 px-1.5 text-center font-bold text-black" title={stoTooltip}>
                    {row.stoCode || '-'}
                  </td>
                </tr>
                );
              })
            ) : (
              <tr>
                <td colSpan={8} className="py-4 text-center text-gray-500">
                  ไม่มีรายการสินค้าในใบชั่ง
                </td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-black bg-gray-100 font-bold text-black">
              <td colSpan={3} className="py-1.5 px-2 border-r border-black text-right font-black">
                รวมทั้งหมด
              </td>
              <td className="py-1.5 px-1.5 border-r border-black text-right font-mono font-black tabular-nums">
                {formatNumber(slip.totalKasob || 0, 0)}
              </td>
              <td className="py-1.5 px-1.5 border-r border-black text-right font-mono font-black tabular-nums">
                {formatQty(slip.totalTon || 0, 2)}
              </td>
              <td colSpan={3} className="py-1.5 px-2 text-left text-[11px] font-normal text-gray-700">
                กระสอบ / ตัน
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {/* Legend & Remark */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-700 mb-3">
        <span>
          <strong>หมายเหตุจุดจ่าย:</strong> ส. = สายพาน, ค. = คลัง (B = B/B, H = H/P)
        </span>
        {slip.remark && (
          <span>
            <strong>หมายเหตุ:</strong> {slip.remark}
          </span>
        )}
      </div>

      {/* Bottom Split: Left = Driver Info + Signatures, Right = Weigh-In / Weigh-Out / Net Weight */}
      <div className="grid grid-cols-12 gap-3 items-stretch">
        <div className="col-span-6 flex flex-col justify-between gap-3">
          <div className="border border-black rounded p-2.5 text-xs space-y-1 flex-1">
            <div className="font-black text-black border-b border-gray-300 pb-1 mb-1">ข้อมูลพนักงานขับรถ</div>
            <div className="flex gap-1.5">
              <span className="font-bold text-gray-700 w-24 shrink-0">พนักงานขับรถ:</span>
              <span className="font-semibold text-black">{slip.driverName || '-'}</span>
            </div>
            <div className="flex gap-1.5">
              <span className="font-bold text-gray-700 w-24 shrink-0">ที่อยู่:</span>
              <span className="text-black leading-snug">{slip.driverAddress || '-'}</span>
            </div>
            {slip.driverTel && (
              <div className="flex gap-1.5">
                <span className="font-bold text-gray-700 w-24 shrink-0">โทรศัพท์:</span>
                <span className="font-mono text-black">{slip.driverTel}</span>
              </div>
            )}
          </div>
        </div>

        <div className="col-span-6">
          <div className="border border-black rounded overflow-hidden h-full flex flex-col">
            <div className="bg-gray-100 border-b border-black px-2.5 py-1 text-xs font-black text-black">
              สรุปเวลาและน้ำหนักชั่ง (กก.)
            </div>
            <table className="w-full text-xs border-collapse flex-1">
              <tbody className="divide-y divide-gray-300">
                <tr>
                  <td className="py-1.5 px-2 font-bold text-gray-800 whitespace-nowrap">ชั่งเข้า (Tare)</td>
                  <td className="py-1.5 px-2 font-mono text-[11px] text-gray-700 whitespace-nowrap">
                    {formatBuddhistDateTime(slip.dateInText)}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono font-bold text-black whitespace-nowrap tabular-nums">
                    {formatWeightKg(slip.weightIn)}
                  </td>
                </tr>
                <tr>
                  <td className="py-1.5 px-2 font-bold text-gray-800 whitespace-nowrap">ชั่งออก (Gross)</td>
                  <td className="py-1.5 px-2 font-mono text-[11px] text-gray-700 whitespace-nowrap">
                    {formatBuddhistDateTime(slip.dateOutText)}
                  </td>
                  <td className="py-1.5 px-2 text-right font-mono font-bold text-black whitespace-nowrap tabular-nums">
                    {formatWeightKg(slip.weightOut)}
                  </td>
                </tr>
                <tr className="bg-gray-100 border-t-2 border-black">
                  <td className="py-2 px-2 font-black text-black whitespace-nowrap">น้ำหนักสุทธิ (Net)</td>
                  <td className="py-2 px-2 text-[11px] text-gray-700 whitespace-nowrap">
                    {netKg != null ? `= ${formatQty(netKg / 1000, 2)} ตัน` : ''}
                  </td>
                  <td className="py-2 px-2 text-right font-mono font-black text-sm text-black whitespace-nowrap tabular-nums">
                    {formatWeightKg(slip.weightNet)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Signatures */}
      <div className="mt-8 grid grid-cols-3 gap-6 text-center text-xs">
        {['ผู้ชั่ง', 'พนักงานขับรถ', 'ผู้ตรวจสอบ'].map(role => (
          <div key={role} className="pt-6">
            <div className="border-b border-dotted border-black mx-2" />
            <div className="mt-1 font-bold text-black">{role}</div>
            <div className="text-[10px] text-gray-600 mt-0.5">วันที่ ____/____/______</div>
          </div>
        ))}
      </div>

      {/* Form Footer */}
      <div className="mt-5 pt-2 border-t border-gray-300 flex items-center justify-between text-[10px] text-gray-600 font-mono">
        <span>WGHD #{slip.id} · SPID {slip.spid ?? '-'} · แหล่งข้อมูล Truckscale (dbo.WGHD / dbo.WGDT)</span>
        {resolvedFormCode && <span className="font-bold text-black">{resolvedFormCode}</span>}
      </div>
    </article>
  );
}

export function FmWh018WeighSlipModal({
  tripId,
  tripCode,
  slips: providedSlips,
  initialSlipId,
  onClose,
}: FmWh018WeighSlipModalProps) {
  const companyInfo = useCompanyStore(s => s.companyInfo);
  const fetchCompanyInfo = useCompanyStore(s => s.fetchCompanyInfo);
  const [slips, setSlips] = useState<FmWh018Slip[]>(providedSlips || []);
  const [resolvedTripCode, setResolvedTripCode] = useState<string | null>(tripCode || null);
  const [loading, setLoading] = useState<boolean>(!providedSlips && tripId != null);
  const [error, setError] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void fetchCompanyInfo();
  }, [fetchCompanyInfo]);

  useEffect(() => {
    if (providedSlips) {
      setSlips(providedSlips);
      setLoading(false);
      setError(null);
      if (initialSlipId != null) {
        const idx = providedSlips.findIndex(s => s.id === initialSlipId);
        setSelectedIndex(idx >= 0 ? idx : 0);
      } else {
        setSelectedIndex(0);
      }
      return;
    }
    if (tripId == null) {
      setSlips([]);
      setLoading(false);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    fetchTripWeighSlips(tripId)
      .then(res => {
        if (!alive) return;
        const list = Array.isArray(res?.slips) ? res.slips : [];
        setSlips(list);
        if (res?.tripCode) setResolvedTripCode(res.tripCode);
        if (initialSlipId != null) {
          const idx = list.findIndex(s => s.id === initialSlipId);
          setSelectedIndex(idx >= 0 ? idx : 0);
        } else {
          setSelectedIndex(0);
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setError((err as Error)?.message || 'ไม่สามารถโหลดข้อมูลใบชั่งน้ำหนักได้');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [tripId, providedSlips, initialSlipId]);

  function handlePrint(mode: 'single' | 'all') {
    if (!rootRef.current || slips.length === 0) return;
    rootRef.current.dataset.printMode = mode;
    const prevTitle = document.title;
    const activeSlip = slips[selectedIndex] || slips[0];
    const isoPrefix = activeSlip?.isoStamp?.code || 'FM-WH-018';
    document.title = mode === 'all' && slips.length > 1
      ? `${isoPrefix}_${resolvedTripCode || tripId || 'Trip'}_${slips.length}slips`
      : `${isoPrefix}_${activeSlip?.moveBill || activeSlip?.id || 'WeighSlip'}`;
    window.print();
    document.title = prevTitle;
  }

  const companyName = companyInfo?.compName || 'บริษัท เวิลด์ เฟอท จำกัด';
  const companyAddr = [companyInfo?.addr1, companyInfo?.addr2, companyInfo?.addr3].filter(Boolean).join(' ');
  const activeIsoCode = slips[selectedIndex]?.isoStamp?.code || (slips[0]?.isoStamp?.code) || '';
  const activeIsoLabel = slips[selectedIndex]?.formCode || slips[0]?.formCode || '';

  const modal = (
    <div
      ref={rootRef}
      data-print-mode="single"
      className="fm-wh-018-print-root fixed inset-0 z-50 overflow-auto bg-black/60 backdrop-blur-xs p-3 sm:p-5"
      onClick={onClose}
    >
      <style>{PRINT_CSS}</style>

      {/* Toolbar (hidden when printing) */}
      <div
        className="fm-wh-018-no-print mx-auto mb-3 max-w-[210mm] rounded-xl bg-white px-4 py-3 shadow-lg border border-gray-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 min-w-0">
          <Scale size={18} className="text-[#0C447C] shrink-0" />
          <div className="min-w-0">
            <div className="font-bold text-sm text-gray-900 truncate">
              พิมพ์ใบชั่งน้ำหนัก{activeIsoCode ? ` (${activeIsoCode})` : ''}
              {resolvedTripCode ? ` · ${resolvedTripCode}` : ''}
            </div>
            {slips.length > 0 && (
              <div className="text-[11px] text-gray-500">
                พบ {slips.length} ใบชั่ง
                {slips[selectedIndex]?.moveBill ? ` · กำลังดู MoveBill ${slips[selectedIndex].moveBill}` : ''}
                {activeIsoLabel ? ` · ${activeIsoLabel}` : ''}
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap justify-end">
          <button
            type="button"
            disabled={loading || slips.length === 0}
            onClick={() => handlePrint('single')}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#0C447C] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-blue-900 disabled:opacity-40 cursor-pointer"
            data-testid="btn-print-fm-wh-018-single"
          >
            <Printer size={14} /> พิมพ์ใบนี้
          </button>
          {slips.length > 1 && (
            <button
              type="button"
              disabled={loading}
              onClick={() => handlePrint('all')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#0C447C] bg-blue-50 px-3.5 py-1.5 text-xs font-bold text-[#0C447C] hover:bg-blue-100 disabled:opacity-40 cursor-pointer"
              data-testid="btn-print-fm-wh-018-all"
            >
              <Printer size={14} /> พิมพ์ทั้งหมด ({slips.length} ใบ)
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            aria-label="ปิดหน้าต่างพิมพ์ใบชั่ง"
            className="rounded-lg border border-gray-200 p-1.5 text-gray-500 hover:bg-gray-100 cursor-pointer"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {/* Multi-slip selector pills (hidden when printing) */}
      {slips.length > 1 && (
        <div
          className="fm-wh-018-no-print mx-auto mb-3 max-w-[210mm] flex flex-wrap gap-2"
          onClick={e => e.stopPropagation()}
        >
          {slips.map((s, idx) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSelectedIndex(idx)}
              className={`rounded-lg px-3 py-1.5 text-xs font-bold border transition cursor-pointer ${
                idx === selectedIndex
                  ? 'bg-[#0C447C] text-white border-[#0C447C] shadow-xs'
                  : 'bg-white text-gray-700 border-gray-300 hover:bg-gray-50'
              }`}
            >
              ใบที่ {idx + 1}: {s.moveBill || `#${s.id}`}
              {s.docuNo ? ` (${s.docuNo})` : ''}
              {s.totalTon > 0 ? ` · ${formatQty(s.totalTon, 2)} ตัน` : ''}
            </button>
          ))}
        </div>
      )}

      {/* Content Area */}
      <div onClick={e => e.stopPropagation()}>
        {loading ? (
          <div className="mx-auto max-w-[210mm] rounded-xl bg-white p-12 text-center shadow-lg">
            <RefreshCw size={28} className="mx-auto mb-2 animate-spin text-[#0C447C]" />
            <p className="text-sm text-gray-600">กำลังโหลดข้อมูลใบชั่งน้ำหนักจาก Truckscale (WGHD)...</p>
          </div>
        ) : error ? (
          <div className="mx-auto max-w-[210mm] rounded-xl bg-white p-8 text-center shadow-lg border border-red-200">
            <AlertTriangle size={28} className="mx-auto mb-2 text-red-500" />
            <p className="text-sm font-bold text-red-700">{error}</p>
          </div>
        ) : slips.length === 0 ? (
          <div className="mx-auto max-w-[210mm] rounded-xl bg-white p-10 text-center shadow-lg border border-amber-200">
            <Scale size={32} className="mx-auto mb-2 text-amber-500" />
            <p className="text-sm font-bold text-gray-800">
              ยังไม่พบข้อมูลชั่งน้ำหนักจาก Truckscale (WGHD) สำหรับทริปนี้
            </p>
            <p className="text-xs text-gray-500 mt-1">
              เมื่อรถเข้าชั่งน้ำหนักที่ตราชั่งโรงงานแล้ว ระบบจะแสดงใบชั่ง FM-WH-018 ที่นี่โดยอัตโนมัติ
            </p>
          </div>
        ) : (
          slips.map((slip, idx) => (
            <FmWh018SlipSheet
              key={slip.id}
              slip={slip}
              isActive={idx === selectedIndex}
              companyName={companyName}
              companyNameEng={companyInfo?.compNameEng}
              companyAddr={companyAddr}
              companyTel={companyInfo?.tel}
              companyTaxId={companyInfo?.taxId13 || companyInfo?.taxId}
            />
          ))
        )}
      </div>
    </div>
  );

  return createPortal(modal, document.body);
}
