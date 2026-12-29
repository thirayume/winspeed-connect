import type {ReportData} from '../../services/api';
import {formatThaiDate} from '../../utils/date';
export function ReportContext({
  data,
  hideSalesFilter = false,
  filterLabels,
  compact = false,
}: {
  data: ReportData;
  hideSalesFilter?: boolean;
  filterLabels?: Record<string, string>;
  compact?: boolean;
}) {
  const meta = data.meta;
  const visibleFilters = Object.entries(meta?.filters || {}).filter(
    ([k, v]) =>
      Boolean(v)
      && !(hideSalesFilter && (k === 'sales' || k === 'empCode'))
      && !((k === 'stockEffect' || k === 'refOriginalInv') && String(v).trim() === 'all')
  );
  const filterLabelsMap: Record<string, string> = {
    from: 'เริ่ม',
    to: 'ถึง',
    asOfDate: 'ณ วันที่',
    book: 'ชุด',
    docNo: 'เลขที่ D/O',
    docFrom: 'เลขเริ่ม',
    docTo: 'เลขถึง',
    custCode: 'ลูกค้า',
    empCode: 'ฝ่ายขาย',
    sales: 'พนักงานขาย',
    orgGroup: 'สายงาน / ทีม',
    customerSearch: 'ค้นหาลูกค้า',
    goodCode: 'สินค้า',
    goodGroupIds: 'กลุ่มสินค้า',
    viewMode: 'รูปแบบการนับยอด',
    includeAccountingAdjustments: 'ขอบเขตเอกสาร',
    trip: 'Sale Trip',
    plate: 'ทะเบียน',
    chequeNo: 'เลขเช็ค',
    bankCode: 'ธนาคาร',
    status: 'สถานะ',
    receiptType: 'ชนิดรับชำระ',
    reportOption: 'รูปแบบ',
    dateOption: 'อ้างอิงวันที่',
    tradeDiscount: 'ส่วนลดการค้า',
    stockEffect: 'ผลต่อสต็อค',
    refOriginalInv: 'อ้างอิงใบกำกับเดิม',
    custFrom: 'จากลูกค้า',
    custTo: 'ถึงลูกค้า',
    goodFrom: 'จากสินค้า',
    goodTo: 'ถึงสินค้า',
    inveFrom: 'จากคลังสินค้า',
    inveTo: 'ถึงคลังสินค้า',
    goodTypeFrom: 'จากประเภทสินค้า',
    goodTypeTo: 'ถึงประเภทสินค้า',
    goodCateFrom: 'จากหมวดสินค้า',
    goodCateTo: 'ถึงหมวดสินค้า',
    goodGroupFrom: 'จากกลุ่มสินค้า',
    goodGroupTo: 'ถึงกลุ่มสินค้า',
    goodBrandFrom: 'จากยี่ห้อสินค้า',
    goodBrandTo: 'ถึงยี่ห้อสินค้า',
    empFrom: 'จากพนักงานขาย',
    empTo: 'ถึงพนักงานขาย',
  };
  const dateOptionLabelMap: Record<string, string> = {
    docu_date: 'วันที่เอกสาร',
    inv_date: 'วันที่ใบกำกับ',
    ship_date: 'วันที่ส่งสินค้า',
  };
  const tradeDiscountLabelMap: Record<string, string> = {
    include: 'หักส่วนลด',
    exclude: 'ไม่หักส่วนลด',
  };
  const stockEffectLabelMap: Record<string, string> = {
    yes: 'มีผล',
    no: 'ไม่มีผล',
    all: 'ทั้งหมด',
  };
  const refOriginalInvLabelMap: Record<string, string> = {
    yes: 'อ้างอิง',
    no: 'ไม่อ้างอิง',
    all: 'ทั้งหมด',
  };
  const viewModeLabelMap: Record<string, string> = {
    'document-date': 'ตามวันที่เอกสาร',
    'matched-invoice': 'จับคู่สุทธิตามบิลอ้างอิง',
  };
  const hasContent = Boolean(
    meta?.notes?.length ||
    meta?.costBasis === 'POSTED_STOCK_PAY_AMOUNT' ||
    meta?.costPendingCount ||
    meta?.isTruncated ||
    meta?.missingDetailCount ||
    meta?.missingPlanDetailsCount ||
    meta?.dateBasis === 'DOCUMENT_DATE' ||
    meta?.dateBasis === 'MATCHED_INVOICE' ||
    visibleFilters.length > 0 ||
    meta?.periodFrom ||
    meta?.budgetSummary?.length ||
    meta?.branchSummary?.length ||
    meta?.signatures
  );
  if (!hasContent) return null;

  const formatFilterValue = (k: string, v: unknown): unknown => {
    const rawStr = String(v).trim();
    const mapped = filterLabels?.[k]?.trim();
    if (mapped) return mapped;
    if (k === 'goodGroupIds') {
      const names = (meta as { selectedGoodGroupNames?: unknown } | undefined)?.selectedGoodGroupNames;
      if (Array.isArray(names) && names.length > 0) {
        return names.join(', ');
      }
      return rawStr;
    }
    if (k === 'reportOption') {
      return String(meta?.reportOptionLabel || rawStr).replace(/รหัส/g, '').trim();
    }
    if (k === 'dateOption') {
      return dateOptionLabelMap[rawStr] || rawStr;
    }
    if (k === 'tradeDiscount') {
      return tradeDiscountLabelMap[rawStr] || rawStr;
    }
    if (k === 'stockEffect') {
      return stockEffectLabelMap[rawStr] || rawStr;
    }
    if (k === 'refOriginalInv') {
      return refOriginalInvLabelMap[rawStr] || rawStr;
    }
    if (k === 'viewMode') {
      return viewModeLabelMap[rawStr] || rawStr;
    }
    if (k === 'includeAccountingAdjustments') {
      return 'รวมคืนตั๋วปุ๋ย (CRI/CRK) และเพิ่มหนี้บัญชี';
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(rawStr)) {
      return formatThaiDate(v as string) || v;
    }
    return v;
  };

  const formattedFiltersText = visibleFilters
    .map(([k, v]) => `${filterLabelsMap[k] || k}: ${formatFilterValue(k, v)}`)
    .join(' · ');

  if (compact) {
    const inlineParts: string[] = [];
    if (formattedFiltersText) inlineParts.push(formattedFiltersText);
    if (meta?.dateBasis === 'DOCUMENT_DATE') inlineParts.push('อิงวันที่เอกสาร');
    if (meta?.dateBasis === 'MATCHED_INVOICE') inlineParts.push('จับคู่สุทธิตามบิลขายต้นทาง (รวมข้ามเดือน)');
    if (meta?.costBasis === 'POSTED_STOCK_PAY_AMOUNT') inlineParts.push('กำไร = สุทธิ − ต้นทุน WinSpeed');
    if (meta?.notes?.length) {
      meta.notes.forEach(note => {
        const clean = String(note || '').trim();
        if (clean) inlineParts.push(clean);
      });
    }
    if (meta?.periodFrom) {
      inlineParts.push(
        `รอบปี ${formatThaiDate(meta.periodFrom)}–${formatThaiDate(meta.periodTo || '')}`,
      );
    }
    const hasAlerts = Boolean(
      meta?.costPendingCount ||
      meta?.isTruncated ||
      meta?.missingDetailCount ||
      meta?.missingPlanDetailsCount,
    );
    const hasTables = Boolean(
      meta?.budgetSummary?.length ||
      meta?.branchSummary?.length ||
      meta?.signatures,
    );

    return (
      <div className="mb-1 text-[9px] leading-tight text-gray-700 space-y-0.5">
        {inlineParts.length > 0 && (
          <div className="truncate whitespace-normal">{inlineParts.join(' · ')}</div>
        )}
        {hasAlerts && (
          <div className="text-amber-800 space-x-2">
            {!!meta?.costPendingCount && (
              <span role="alert">ต้นทุนยังไม่ครบ {meta.costPendingCount} บรรทัด</span>
            )}
            {meta?.isTruncated && (
              <span role="alert">ข้อมูลบางส่วน (ไม่เกิน {meta.voucherLimit?.toLocaleString('th-TH')} เอกสาร)</span>
            )}
            {!!meta?.missingDetailCount && (
              <span role="alert">ไม่มีบรรทัดรายละเอียด {meta.missingDetailCount} เอกสาร</span>
            )}
            {!!meta?.missingPlanDetailsCount && (
              <span role="alert">แผนไม่มีรายละเอียด {meta.missingPlanDetailsCount} แผน</span>
            )}
          </div>
        )}
        {hasTables && (
          <div className="space-y-1 pt-0.5">
            {!!meta?.budgetSummary?.length && <table className="w-full border-collapse border text-[9px]"><thead><tr className="bg-slate-100"><th className="border px-1 py-0.5 text-left">ภาค / หน่วยงาน</th><th className="border px-1 py-0.5">วงเงินรายปี</th><th className="border px-1 py-0.5">ประมาณการ</th><th className="border px-1 py-0.5">วงเงินเหลือหลังประมาณการ</th></tr></thead><tbody>{meta.budgetSummary.map(s=><tr key={s.region}><td className="border px-1 py-0.5">{s.region}</td>{[s.allocatedAmount,s.estimatedAmount,s.allocatedAmount-s.estimatedAmount].map((v,i)=><td key={i} className={`border px-1 py-0.5 text-right ${v<0?'text-red-700':''}`}>{v.toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})}</td>)}</tr>)}</tbody></table>}
            {!!meta?.branchSummary?.length && <table className="w-full border-collapse border text-[9px]"><thead><tr className="bg-slate-100"><th className="border px-1 py-0.5 text-left">สายงานเจ้าของแผน</th><th className="border px-1 py-0.5">ประมาณการรวม (บาท)</th></tr></thead><tbody>{meta.branchSummary.map(b=><tr key={b.branchPositionCode}><td className="border px-1 py-0.5">{b.branchName} {b.branchPositionCode&&`(${b.branchPositionCode})`}</td><td className="border px-1 py-0.5 text-right">{b.estimatedAmount.toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})}</td></tr>)}</tbody></table>}
            {meta?.signatures && <div className="grid grid-cols-3 gap-2 pt-1">{[['prepared','ผู้จัดทำ'],['reviewed','ผู้ตรวจสอบ'],['approved','ผู้อนุมัติ']].map(([k,label])=><div key={k} className="border-t pt-1 text-center"><div>{label}</div><strong>{meta.signatures?.[k as 'prepared'|'reviewed'|'approved']||'รอดำเนินการ'}</strong><div>{meta.signatures?.[(k+'At') as 'preparedAt'|'reviewedAt'|'approvedAt']?formatThaiDate(meta.signatures[(k+'At') as 'preparedAt'],true):''}</div></div>)}</div>}
          </div>
        )}
      </div>
    );
  }

  return <div className="space-y-2 text-xs mb-3">
  {meta?.notes?.map((note,i)=><p key={i} className="text-slate-600">{note}</p>)}
  {meta?.costBasis==='POSTED_STOCK_PAY_AMOUNT'&&<p>กำไร = ยอดสุทธิหลังส่วนลด − ต้นทุนตัดสต็อกจาก WinSpeed (ICCostDetail.PayAmnt)</p>}
  {!!meta?.costPendingCount&&<p role="alert" className="text-amber-800">มี {meta.costPendingCount} บรรทัดที่ต้นทุนยังไม่ครบ เว้นต้นทุนและกำไรเป็นค่าว่าง และไม่แสดงยอดรวมสองช่องนี้จนกว่าจะครบ</p>}
  {meta?.isTruncated&&<p role="alert" className="text-amber-800 border border-amber-200 p-2">ข้อมูลบางส่วน: แสดงไม่เกิน {meta.voucherLimit?.toLocaleString('th-TH')} เอกสารในช่วงที่เลือก กรุณาลดช่วงเวลา หรือส่งออก Excel ซึ่งรองรับขอบเขตมากกว่าหน้าจอ</p>}
  {!!meta?.missingDetailCount&&<p role="alert" className="text-amber-800">พบ {meta.missingDetailCount} เอกสารที่ไม่มีบรรทัดรายละเอียด กรุณาตรวจต้นทางก่อนใช้รายงาน</p>}
  {!!meta?.missingPlanDetailsCount&&<p role="alert" className="text-amber-800 bg-amber-50 border border-amber-200 p-2">ข้อมูลไม่ครบ: แผนเดิม {meta.missingPlanDetailsCount} แผนยังไม่มีรายละเอียดประมาณการ กรุณาตรวจและจัดทำรายละเอียดก่อนใช้ยอดรวม รายการที่ขาดไม่ได้ถือเป็นศูนย์</p>}
  {meta?.dateBasis==='DOCUMENT_DATE'&&<p>นับตามวันที่เอกสารแต่ละฉบับ</p>}
  {meta?.dateBasis==='MATCHED_INVOICE'&&<p>จับคู่สุทธิตามบิลขายต้นทาง (ดึงใบลดหนี้/รับคืน/เพิ่มหนี้ข้ามเดือนมาหัก/บวกสุทธิบนบิลขายเดิม)</p>}
  {visibleFilters.length > 0 && (
    <p className="text-slate-600">
      เงื่อนไข: {formattedFiltersText}
    </p>
  )}
  {meta?.periodFrom&&<p>รอบปี {formatThaiDate(meta.periodFrom)} – {formatThaiDate(meta.periodTo||'')} · ประมาณการจากแผน{meta.basis==='APPROVED_PLANS_ONLY'?'ที่อนุมัติแล้ว':meta.basis==='SELECTED_STATUS'?'ตามสถานะที่เลือก':'ที่เลือก'} ไม่ใช่ค่าใช้จ่ายจริง</p>}
  {!!meta?.budgetSummary?.length&&<table className="w-full border-collapse border text-xs"><thead><tr className="bg-slate-100"><th className="border p-1 text-left">ภาค / หน่วยงาน</th><th className="border p-1">วงเงินรายปี</th><th className="border p-1">ประมาณการ</th><th className="border p-1">วงเงินเหลือหลังประมาณการ</th></tr></thead><tbody>{meta.budgetSummary.map(s=><tr key={s.region}><td className="border p-1">{s.region}</td>{[s.allocatedAmount,s.estimatedAmount,s.allocatedAmount-s.estimatedAmount].map((v,i)=><td key={i} className={`border p-1 text-right ${v<0?'text-red-700':''}`}>{v.toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})}</td>)}</tr>)}</tbody></table>}
  {!!meta?.branchSummary?.length&&<table className="w-full border-collapse border text-xs"><thead><tr className="bg-slate-100"><th className="border p-1 text-left">สายงานเจ้าของแผน</th><th className="border p-1">ประมาณการรวม (บาท)</th></tr></thead><tbody>{meta.branchSummary.map(b=><tr key={b.branchPositionCode}><td className="border p-1">{b.branchName} {b.branchPositionCode&&`(${b.branchPositionCode})`}</td><td className="border p-1 text-right">{b.estimatedAmount.toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})}</td></tr>)}</tbody></table>}
  {meta?.signatures&&<div className="grid grid-cols-3 gap-3 pt-3">{[['prepared','ผู้จัดทำ'],['reviewed','ผู้ตรวจสอบ'],['approved','ผู้อนุมัติ']].map(([k,label])=><div key={k} className="border-t pt-2 text-center"><div>{label}</div><strong>{meta.signatures?.[k as 'prepared'|'reviewed'|'approved']||'รอดำเนินการ'}</strong><div>{meta.signatures?.[(k+'At') as 'preparedAt'|'reviewedAt'|'approvedAt']?formatThaiDate(meta.signatures[(k+'At') as 'preparedAt'],true):''}</div></div>)}</div>}
 </div>;
}
