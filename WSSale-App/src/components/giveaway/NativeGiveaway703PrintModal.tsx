import { useEffect, useState } from 'react';
import { Printer, X, AlertTriangle } from 'lucide-react';
import { fetchNativeGiveaway703Print } from '../../services/api';
import type { NativeGiveaway703PrintData } from '../../types';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import { ReportSignatoryBoxes } from '../reports/ReportSignatoryBoxes';
import { formatThaiDate } from '../../utils/date';
import { ECO_BW_PALETTE, KANIT_FONT_FAMILY } from '../../utils/printTypography';

export function NativeGiveaway703PrintModal({
  docuId,
  onClose,
}: {
  docuId: number | null;
  onClose: () => void;
}) {
  const catalogIsoStamp = useDocumentIsoStamp('giveaway-issue-703');
  const [data, setData] = useState<NativeGiveaway703PrintData | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!docuId) return;
    let alive = true;
    setLoading(true);
    setError('');
    setData(null);
    fetchNativeGiveaway703Print(docuId)
      .then(res => {
        if (alive) setData(res);
      })
      .catch(e => {
        if (alive) setError((e as Error).message || 'โหลดข้อมูลใบเบิก 703 ไม่สำเร็จ');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [docuId]);

  if (!docuId) return null;

  const isoStampLabel = catalogIsoStamp || data?.isoStamp || '';
  const isVoided = data?.status === 'VOIDED';
  const totalQty = (data?.lines || []).reduce((sum, l) => sum + Number(l.qty || 0), 0);

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-2 sm:p-4 print:static print:inset-auto print:bg-white print:p-0"
      onClick={onClose}
    >
      <style>{`
        @media print {
          body * { visibility: hidden; }
          #native-703-print-sheet, #native-703-print-sheet * { visibility: visible; }
          #native-703-print-sheet {
            position: fixed;
            inset: 0;
            width: 100%;
            margin: 0;
            padding: 12mm;
            background: #fff !important;
            box-shadow: none !important;
            border: none !important;
          }
          @page { size: A4 portrait; margin: 10mm; }
        }
      `}</style>

      <div
        role="dialog"
        aria-modal="true"
        aria-label="พิมพ์ใบเบิกของแถมส่งเสริมการขาย (IC 703)"
        className="w-full max-w-3xl max-h-[94vh] flex flex-col rounded-2xl bg-white shadow-2xl overflow-hidden print:max-h-none print:rounded-none print:shadow-none"
        onClick={e => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 bg-gray-50 print:hidden">
          <div className="text-sm font-bold text-[#0C447C]">
            ใบเบิกของแถมส่งเสริมการขาย (IC 703) {data?.docuNo ? `· ${data.docuNo}` : ''}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={!data || loading}
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#0C447C] px-3 py-1.5 text-xs font-bold text-white hover:bg-[#093561] disabled:opacity-40"
            >
              <Printer size={14} /> พิมพ์เอกสาร
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="ปิด"
              className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-200"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto bg-gray-100 p-4 print:bg-white print:p-0 print:overflow-visible">
          {loading ? (
            <div className="py-16 text-center text-sm text-gray-500">กำลังโหลดข้อมูลใบเบิก 703...</div>
          ) : error ? (
            <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700 flex items-center gap-2">
              <AlertTriangle size={16} /> {error}
            </div>
          ) : data ? (
            <div
              id="native-703-print-sheet"
              style={{
                fontFamily: KANIT_FONT_FAMILY,
                color: ECO_BW_PALETTE.textPrimary,
                borderColor: ECO_BW_PALETTE.borderStrong,
              }}
              className="relative mx-auto w-full max-w-[210mm] bg-white border p-6 sm:p-8 shadow-sm print:shadow-none print:border-0"
            >
              {isVoided && (
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden"
                >
                  <div
                    className="rotate-[-28deg] border-4 border-gray-400 px-8 py-2 text-5xl font-black tracking-[0.25em] text-gray-300 opacity-50"
                  >
                    VOIDED / ยกเลิก
                  </div>
                </div>
              )}

              {/* Header */}
              <div
                className="flex flex-wrap items-start justify-between gap-4 border-b-2 pb-3 mb-4"
                style={{ borderColor: ECO_BW_PALETTE.borderStrong }}
              >
                <div>
                  <div className="text-base font-bold">{data.company?.name || 'บริษัท เวิลด์ เฟอร์ติไลเซอร์ จำกัด'}</div>
                  {data.company?.taxId && (
                    <div className="text-[11px]" style={{ color: ECO_BW_PALETTE.textSecondary }}>
                      เลขประจำตัวผู้เสียภาษี: {data.company.taxId}
                    </div>
                  )}
                  <div className="mt-2 text-lg font-extrabold tracking-tight">
                    ใบเบิกของแถมส่งเสริมการขาย (IC 703)
                  </div>
                  <div className="text-[11px]" style={{ color: ECO_BW_PALETTE.textSecondary }}>
                    หมวดสินค้าส่งเสริมการขาย (Group 1005) · ประเภทเอกสาร 703/6
                  </div>
                </div>
                <div className="text-right text-xs space-y-1 min-w-[180px]">
                  <div
                    className="border px-3 py-1.5"
                    style={{ borderColor: ECO_BW_PALETTE.borderStrong, background: ECO_BW_PALETTE.subHeaderBg }}
                  >
                    <div className="text-[10px]" style={{ color: ECO_BW_PALETTE.textSecondary }}>เลขที่เอกสาร (DocuNo)</div>
                    <div className="font-mono text-sm font-black">{data.docuNo}</div>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>วันที่เบิก: </span>
                    <strong>{data.docuDate ? formatThaiDate(data.docuDate) : '-'}</strong>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>สถานะ: </span>
                    <strong>{isVoided ? 'ยกเลิกแล้ว (VOIDED)' : 'จ่ายออกแล้ว (ISSUED)'}</strong>
                  </div>
                </div>
              </div>

              {/* Meta Grid */}
              <div
                className="grid grid-cols-1 sm:grid-cols-2 gap-3 border p-3 mb-4 text-xs"
                style={{ borderColor: ECO_BW_PALETTE.border, background: ECO_BW_PALETTE.zebraBg }}
              >
                <div className="space-y-1">
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>ผู้เบิก / เจ้าของโควต้า (SaveEmpCode): </span>
                    <strong>
                      {data.owner?.empCode ? `[${data.owner.empCode}] ` : ''}
                      {data.owner?.name || '-'}
                    </strong>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>เขต / ภาค: </span>
                    <strong>{data.owner?.region || '-'}</strong>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>ที่มา: </span>
                    <strong>{data.sourceKind === 'SO_LINKED' ? 'ผูกใบสั่งจองขาย (SO)' : 'เบิกตรงไม่ผูกบิลขาย'}</strong>
                  </div>
                </div>
                <div className="space-y-1">
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>ผู้จ่ายออกคลัง (ReceEmpCode): </span>
                    <strong>
                      {data.issuer?.empCode ? `[${data.issuer.empCode}] ` : ''}
                      {data.issuer?.name || '-'}
                    </strong>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>อ้างอิงบิลขาย (WfRef): </span>
                    <strong className="font-mono">{data.wfRef || '-'}</strong>
                  </div>
                  <div>
                    <span style={{ color: ECO_BW_PALETTE.textSecondary }}>หมายเหตุ: </span>
                    <span>{data.remark || '-'}</span>
                  </div>
                </div>
              </div>

              {isVoided && data.voidInfo && (
                <div
                  className="mb-4 border p-2.5 text-xs"
                  style={{ borderColor: ECO_BW_PALETTE.borderStrong, background: ECO_BW_PALETTE.highlightBg }}
                >
                  <strong>ข้อมูลการยกเลิก (VOID):</strong>{' '}
                  {data.voidInfo.at ? formatThaiDate(data.voidInfo.at, true) : '-'}
                  {data.voidInfo.by ? ` · โดย ${data.voidInfo.by}` : ''}
                  {data.voidInfo.reason ? ` · เหตุผล: ${data.voidInfo.reason}` : ''}
                </div>
              )}

              {/* Lines Table */}
              <table className="w-full border-collapse text-xs mb-6">
                <thead>
                  <tr style={{ background: ECO_BW_PALETTE.primaryHeaderBg }}>
                    <th className="border px-2.5 py-2 text-center w-12" style={{ borderColor: ECO_BW_PALETTE.border }}>ลำดับ</th>
                    <th className="border px-2.5 py-2 text-left w-32" style={{ borderColor: ECO_BW_PALETTE.border }}>รหัสสินค้า</th>
                    <th className="border px-2.5 py-2 text-left" style={{ borderColor: ECO_BW_PALETTE.border }}>รายการของแถม</th>
                    <th className="border px-2.5 py-2 text-right w-24" style={{ borderColor: ECO_BW_PALETTE.border }}>จำนวน</th>
                    <th className="border px-2.5 py-2 text-center w-20" style={{ borderColor: ECO_BW_PALETTE.border }}>หน่วย</th>
                  </tr>
                </thead>
                <tbody>
                  {(data.lines || []).map((line, idx) => (
                    <tr key={`${line.listNo}-${idx}`} style={idx % 2 === 1 ? { background: ECO_BW_PALETTE.zebraBg } : undefined}>
                      <td className="border px-2.5 py-2 text-center tabular-nums" style={{ borderColor: ECO_BW_PALETTE.border }}>
                        {line.listNo || idx + 1}
                      </td>
                      <td className="border px-2.5 py-2 font-mono" style={{ borderColor: ECO_BW_PALETTE.border }}>
                        {line.goodCode || '-'}
                      </td>
                      <td className="border px-2.5 py-2" style={{ borderColor: ECO_BW_PALETTE.border }}>
                        {line.goodName || '-'}
                      </td>
                      <td className="border px-2.5 py-2 text-right font-bold tabular-nums" style={{ borderColor: ECO_BW_PALETTE.border }}>
                        {Number(line.qty || 0).toLocaleString()}
                      </td>
                      <td className="border px-2.5 py-2 text-center" style={{ borderColor: ECO_BW_PALETTE.border }}>
                        {line.unitName || 'ชิ้น'}
                      </td>
                    </tr>
                  ))}
                  <tr style={{ background: ECO_BW_PALETTE.grandTotalBg }}>
                    <td colSpan={3} className="border px-2.5 py-2 text-right font-bold" style={{ borderColor: ECO_BW_PALETTE.border }}>
                      รวมทั้งสิ้น ({(data.lines || []).length} รายการ)
                    </td>
                    <td className="border px-2.5 py-2 text-right font-black tabular-nums" style={{ borderColor: ECO_BW_PALETTE.border }}>
                      {totalQty.toLocaleString()}
                    </td>
                    <td className="border px-2.5 py-2 text-center font-semibold" style={{ borderColor: ECO_BW_PALETTE.border }}>
                      ชิ้น
                    </td>
                  </tr>
                </tbody>
              </table>

              {/* Signatories */}
              <div className="mt-8">
                <ReportSignatoryBoxes
                  items={[
                    { heading: 'ผู้เบิก / เจ้าของโควต้า', name: data.owner?.name || '', title: data.owner?.empCode ? `รหัส ${data.owner.empCode}` : 'ฝ่ายขาย / ส่งเสริมการขาย' },
                    { heading: 'ผู้จ่ายของแถม (คลัง)', name: data.issuer?.name || '', title: data.issuer?.empCode ? `รหัส ${data.issuer.empCode}` : 'เจ้าหน้าที่คลังสินค้า' },
                    { heading: 'ผู้อนุมัติ / ผู้ตรวจสอบ', name: '', title: 'ผู้จัดการคลัง / ผู้มีอำนาจ' },
                  ]}
                  fontPt={9.5}
                />
              </div>

              {/* ISO Stamp Footer */}
              <div
                className="mt-6 pt-2 border-t flex items-center justify-between text-[10px]"
                style={{ borderColor: ECO_BW_PALETTE.borderLight, color: ECO_BW_PALETTE.textSecondary }}
              >
                <span>เอกสารออกโดยระบบ World Fertilizer Sale-App (Native WinSpeed IC 703)</span>
                <span data-testid="doc-iso-stamp" className="font-mono font-semibold">
                  {isoStampLabel}
                </span>
              </div>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
