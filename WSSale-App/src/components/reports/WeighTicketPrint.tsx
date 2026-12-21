/**
 * WeighTicketPrint.tsx — ใบชั่งเข้า–ชั่งออก (อัปเกรดใช้เทมเพลต A4 FM-WH-018 Rev.00 (8/10/2569))
 * อ่านจาก `GET /api/weighing/tickets/:id` และแปลงเป็น FmWh018Slip (ใช้ ticket.fmWh018 เป็นหลัก พร้อม fallback จากฟิลด์เดิม)
 */
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, RefreshCw, X } from 'lucide-react';
import { fetchWeighingTicket, type FmWh018DisplayRow, type FmWh018Slip, type WeighingTicket } from '../../services/api';
import { FmWh018WeighSlipModal } from './FmWh018WeighSlipModal';

function buildFallbackFmWh018Slip(t: WeighingTicket): FmWh018Slip {
  const displayRows: FmWh018DisplayRow[] = [];
  for (const item of t.items || []) {
    const sto1 = String(item.STOCode || item.StoreCode || '').trim() || null;
    const sto2 = String(item.STOCode2 || item.StoreCode2 || '').trim() || null;
    const ton2 = Number(item.GoodTon2 || 0);
    const weight = Number(item.GoodWeight || 50) || 50;
    const soDoc = item.SoDocuNo || t.SODocuNo || t.DocuNo || null;

    if (sto2 && ton2 > 0) {
      const k1 = Number(item.GoodKasob1 ?? item.GoodKasob ?? 0);
      const t1 = Number(item.GoodTon1 ?? item.GoodTon ?? 0);
      const k2 = Number(item.GoodKasob2 ?? 0);
      displayRows.push({
        rowKey: `${item.Id}-1`,
        listNo: item.ListNo,
        goodId: item.GoodID,
        goodName: item.GoodName,
        goodWeight: weight,
        kasob: k1,
        ton: t1,
        goodKasob: k1,
        goodTon: t1,
        soDocuNo: soDoc,
        couponNo: item.CouponNo || null,
        stoCode: sto1,
        stoName: item.StoreName || null,
        stoLabel: item.StoreName || null,
        splitPart: 1,
        isSplitSubRow: false,
      });
      displayRows.push({
        rowKey: `${item.Id}-2`,
        listNo: item.ListNo,
        goodId: item.GoodID,
        goodName: item.GoodName,
        goodWeight: weight,
        kasob: k2,
        ton: ton2,
        goodKasob: k2,
        goodTon: ton2,
        soDocuNo: soDoc,
        couponNo: item.CouponNo || null,
        stoCode: sto2,
        stoName: item.StoreName2 || null,
        stoLabel: item.StoreName2 || null,
        splitPart: 2,
        isSplitSubRow: true,
      });
    } else {
      const k = Number(item.GoodKasob || 0);
      const tonVal = Number(item.GoodTon || 0);
      displayRows.push({
        rowKey: `${item.Id}`,
        listNo: item.ListNo,
        goodId: item.GoodID,
        goodName: item.GoodName,
        goodWeight: weight,
        kasob: k,
        ton: tonVal,
        goodKasob: k,
        goodTon: tonVal,
        soDocuNo: soDoc,
        couponNo: item.CouponNo || null,
        stoCode: sto1,
        stoName: item.StoreName || null,
        stoLabel: item.StoreName || null,
        splitPart: null,
        isSplitSubRow: false,
      });
    }
  }

  return {
    id: t.Id,
    moveBill: t.MoveBill,
    wgType: t.WGType,
    status: t.Status,
    statusText: t.StatusText,
    customerCode: t.CVCode,
    customerName: t.CVName,
    truckPlate: t.CarNo,
    docuNo: t.SODocuNo || t.DocuNo,
    spid: t.SPID,
    driverName: t.DriverName,
    driverAddress: t.DriverAddress || null,
    driverTel: t.DriverTel || null,
    dateReg: t.DateReg,
    dateInText: t.DateInFull || t.DateInText,
    dateOutText: t.DateOutFull || t.DateOutText,
    weightIn: t.WeightIn,
    weightOut: t.WeightOut,
    weightNet: t.WeightNet,
    totalKasob: Number(t.TotalKasob ?? t.totals?.kasob ?? 0),
    totalTon: Number(t.TotalTon ?? t.totals?.ton ?? 0),
    remark: t.Remark || null,
    isoStamp: t.fmWh018?.isoStamp !== undefined ? t.fmWh018.isoStamp : undefined,
    formCode: t.fmWh018?.formCode !== undefined ? t.fmWh018.formCode : 'FM-WH-018 Rev.00 (8/10/2569)',
    items: (t.items || []).map(i => ({
      id: i.Id,
      listNo: i.ListNo,
      goodId: i.GoodID,
      goodName: i.GoodName,
      goodWeight: Number(i.GoodWeight || 50) || 50,
      goodKasob: Number(i.GoodKasob || 0),
      goodTon: Number(i.GoodTon || 0),
      soDocuNo: i.SoDocuNo || t.SODocuNo || t.DocuNo || null,
      couponNo: i.CouponNo || null,
      stoCode: i.STOCode || i.StoreCode || null,
      stoCode2: i.STOCode2 || i.StoreCode2 || null,
      goodKasob1: i.GoodKasob1 ?? null,
      goodKasob2: i.GoodKasob2 ?? null,
      goodTon1: i.GoodTon1 ?? null,
      goodTon2: i.GoodTon2 ?? null,
    })),
    displayRows,
  };
}

export function WeighTicketPrint({ id, onClose }: { id: number; onClose: () => void }) {
  const [slip, setSlip] = useState<FmWh018Slip | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setSlip(null);
    setError(null);
    fetchWeighingTicket(id)
      .then(d => {
        if (!alive) return;
        setSlip(d.fmWh018 || buildFallbackFmWh018Slip(d));
      })
      .catch(e => {
        if (!alive) return;
        setError(e?.message || 'โหลดข้อมูลไม่สำเร็จ');
      });
    return () => { alive = false; };
  }, [id]);

  if (slip) {
    return <FmWh018WeighSlipModal slips={[slip]} initialSlipId={slip.id} onClose={onClose} />;
  }

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl text-center space-y-3" onClick={e => e.stopPropagation()}>
        <div className="flex justify-end">
          <button type="button" onClick={onClose} className="rounded-lg border p-1 text-gray-500 hover:bg-gray-100">
            <X size={16} />
          </button>
        </div>
        {error ? (
          <>
            <AlertTriangle size={28} className="mx-auto text-red-500" />
            <p className="text-sm font-bold text-red-700">เกิดข้อผิดพลาด: {error}</p>
          </>
        ) : (
          <>
            <RefreshCw size={24} className="mx-auto animate-spin text-[#0C447C]" />
            <p className="text-sm text-gray-600">กำลังโหลดข้อมูลใบชั่ง #{id}...</p>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
