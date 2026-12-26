import { X, Printer } from 'lucide-react';
import { formatThaiDate } from '../../utils/date';
import { formatNumber, formatQty } from '../../utils/number';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import type { ShippedRow } from '../../types';

interface Props {
  startDate: string;
  endDate: string;
  rows: ShippedRow[];
  onClose: () => void;
}

export function AccountingPrintModal({ startDate, endDate, rows, onClose }: Props) {
  const isoStampLabel = useDocumentIsoStamp('accounting-summary-print');
  const handlePrint = () => {
    window.print();
  };

  const totalTons = rows.reduce((s, r) => s + (Number(r.TotalTon) || 0), 0);
  const totalScaleKg = rows.reduce((s, r) => s + (Number(r.WeightNet) || 0), 0);
  const uniqueTrips = new Set(rows.map(r => r.TripCode || r.TripId).filter(Boolean)).size;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-2 sm:p-6 print:p-0 print:bg-white print:static">
      <style>{'@page { size: A4 landscape; margin: 6mm; }'}</style>
      <div className="bg-white rounded-2xl w-[98vw] max-w-6xl h-[94vh] shadow-2xl flex flex-col overflow-hidden print:w-full print:h-auto print:shadow-none print:rounded-none">
        
        {/* Modal Controls (Hidden in Print) */}
        <div className="px-6 py-3 bg-gray-100 border-b border-gray-200 flex items-center justify-between shrink-0 print:hidden">
          <div className="text-xs font-semibold text-gray-700">
            พิมพ์รายงานสรุปบัญชีและการจ่ายสินค้า ({rows.length} รายการ)
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handlePrint}
              className="px-4 py-1.5 bg-[#0C447C] hover:bg-blue-900 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5 shadow-xs transition"
            >
              <Printer size={15} /> สั่งพิมพ์ (Print)
            </button>
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-200 transition"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* Printable Document Body */}
        <div className="flex-1 overflow-y-auto p-4 print:p-0 print:overflow-visible text-gray-900 font-sans">
          
          {/* Compact Top Band: Header + 4-Stat Summary (<=12% height) */}
          <div className="pb-1.5 mb-2 border-b-2 border-gray-800 space-y-1">
            <div className="flex items-baseline justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <h1 className="text-[13px] font-bold leading-tight inline">บริษัท เวิลด์เฟอร์ติไลเซอร์ จำกัด</h1>
                <span className="mx-1.5 text-gray-400">·</span>
                <h2 className="text-[11.5px] font-semibold text-gray-800 leading-tight inline">
                  รายงานสรุปการจ่ายสินค้าและการออกเอกสารบัญชี (Accounting & Dispatch Summary)
                </h2>
              </div>
              <p className="text-[9px] text-gray-600 whitespace-nowrap shrink-0">
                ช่วงวันที่: <span className="font-semibold">{formatThaiDate(startDate)}</span>–<span className="font-semibold">{formatThaiDate(endDate)}</span> · พิมพ์: {formatThaiDate(new Date(), true)}
              </p>
            </div>
            <div className="grid grid-cols-4 gap-2 text-[9.5px] leading-tight px-2 py-1 bg-gray-50 border border-gray-200 rounded print:border-gray-400">
              <div className="flex items-baseline justify-between gap-1">
                <span className="text-gray-500">จำนวนบิล</span>
                <span className="font-bold text-gray-800 tabular-nums">{rows.length} บิล</span>
              </div>
              <div className="flex items-baseline justify-between gap-1">
                <span className="text-gray-500">Sale Trip</span>
                <span className="font-bold text-[#0C447C] tabular-nums">{uniqueTrips} เที่ยว</span>
              </div>
              <div className="flex items-baseline justify-between gap-1">
                <span className="text-gray-500">ยอดจอง (ตัน)</span>
                <span className="font-bold text-emerald-700 tabular-nums">{formatQty(totalTons, 2)} ตัน</span>
              </div>
              <div className="flex items-baseline justify-between gap-1">
                <span className="text-gray-500">ชั่งสุทธิโรงงาน</span>
                <span className="font-bold text-gray-800 tabular-nums">{formatQty(totalScaleKg / 1000, 2)} ตัน</span>
              </div>
            </div>
          </div>

          {/* Table */}
          <div className="overflow-x-auto">
            <table className="w-full text-[9.5px] leading-tight text-left border-collapse border border-gray-300">
              <thead className="bg-gray-100 text-gray-700 font-bold border-b border-gray-300 uppercase">
                <tr>
                  <th className="py-1 px-1 border border-gray-300 text-center w-7">#</th>
                  <th className="py-1 px-1 border border-gray-300">วันที่</th>
                  <th className="py-1 px-1 border border-gray-300">Sale Trip</th>
                  <th className="py-1 px-1 border border-gray-300">ทะเบียนรถ</th>
                  <th className="py-1 px-1 border border-gray-300">ลูกค้า</th>
                  <th className="py-1 px-1 border border-gray-300">เลขที่บิล (103)</th>
                  <th className="py-1 px-1 border border-gray-300 text-right">ตัน</th>
                  <th className="py-1 px-1 border border-gray-300 text-center">ใบชั่ง (WGHD)</th>
                  <th className="py-1 px-1 border border-gray-300 text-right">ชั่งสุทธิ (กก.)</th>
                  <th className="py-1 px-1 border border-gray-300">ใบสั่งขาย (104)</th>
                  <th className="py-1 px-1 border border-gray-300">ใบขน (116)</th>
                  <th className="py-1 px-1 border border-gray-300">ใบส่งของ (107)</th>
                  <th className="py-1 px-1 border border-gray-300 text-center">สถานะ</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <tr key={r.Id || i} className="hover:bg-gray-50 print:hover:bg-white">
                    <td className="py-0.5 px-1 border border-gray-300 text-center text-gray-500">{i + 1}</td>
                    <td className="py-0.5 px-1 border border-gray-300 whitespace-nowrap">{formatThaiDate(r.DocuDate)}</td>
                    <td className="py-0.5 px-1 border border-gray-300 font-mono font-semibold text-[#0C447C] whitespace-nowrap">{r.TripCode || '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 whitespace-nowrap">{r.TruckPlate || r.TripPlate || '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 max-w-[140px] truncate" title={r.CustName}>{r.CustName}</td>
                    <td className="py-0.5 px-1 border border-gray-300 font-mono font-semibold text-gray-800 whitespace-nowrap">{r.WfRef}</td>
                    <td className="py-0.5 px-1 border border-gray-300 text-right tabular-nums font-semibold">{formatQty(r.TotalTon, 2)}</td>
                    <td className="py-0.5 px-1 border border-gray-300 text-center font-mono">{r.MoveBill || '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 text-right tabular-nums">{r.WeightNet ? formatNumber(r.WeightNet, 0) : '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 font-mono">{r.Delivery104No || '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 font-mono">{r.Slip116No || '-'}</td>
                    <td className="py-0.5 px-1 border border-gray-300 font-mono">
                      {r.Invoice107No ? (
                        <span className={r.Invoice107No.startsWith('J') ? 'text-blue-800 font-semibold' : 'text-purple-800 font-semibold'}>
                          {r.Invoice107No}
                        </span>
                      ) : '-'}
                    </td>
                    <td className="py-0.5 px-1 border border-gray-300 text-center whitespace-nowrap">
                      {r.DocuStatus === 'Y' ? 'ปิดงาน' : r.DocuStatus === 'C' ? 'ยกเลิก' : 'ส่งของ'}
                    </td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="bg-gray-100 font-bold border-t border-gray-400">
                <tr>
                  <td colSpan={6} className="py-1 px-1.5 border border-gray-300 text-right">ยอดรวมทั้งหมด</td>
                  <td className="py-1 px-1 border border-gray-300 text-right tabular-nums">{formatQty(totalTons, 2)}</td>
                  <td className="py-1 px-1 border border-gray-300"></td>
                  <td className="py-1 px-1 border border-gray-300 text-right tabular-nums">{totalScaleKg ? formatNumber(totalScaleKg, 0) : '-'}</td>
                  <td colSpan={4} className="py-1 px-1 border border-gray-300"></td>
                </tr>
              </tfoot>
            </table>
          </div>

          {/* Sign-off Blocks */}
          <div className="grid grid-cols-3 gap-6 mt-4 pt-2 text-[10px] text-center border-t border-gray-300">
            <div>
              <p className="font-semibold text-gray-700 mb-4">ผู้จัดทำรายงาน</p>
              <div className="border-b border-gray-400 mx-6 mb-0.5"></div>
              <p className="text-gray-500">(........................................................)</p>
              <p className="text-gray-400 text-[9px] mt-0.5">วันที่ ......../......../............</p>
            </div>
            <div>
              <p className="font-semibold text-gray-700 mb-4">ผู้ตรวจสอบฝ่ายบัญชี</p>
              <div className="border-b border-gray-400 mx-6 mb-0.5"></div>
              <p className="text-gray-500">(........................................................)</p>
              <p className="text-gray-400 text-[9px] mt-0.5">วันที่ ......../......../............</p>
            </div>
            <div>
              <p className="font-semibold text-gray-700 mb-4">ผู้จัดการฝ่ายบัญชีและการเงิน</p>
              <div className="border-b border-gray-400 mx-6 mb-0.5"></div>
              <p className="text-gray-500">(........................................................)</p>
              <p className="text-gray-400 text-[9px] mt-0.5">วันที่ ......../......../............</p>
            </div>
          </div>

          {isoStampLabel && (
            <div
              data-testid="doc-iso-stamp"
              className="mt-2 text-right text-[9px] font-mono text-gray-500"
            >
              {isoStampLabel}
            </div>
          )}

        </div>
      </div>
    </div>
  );
}
