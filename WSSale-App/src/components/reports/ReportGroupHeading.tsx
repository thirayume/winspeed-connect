import type {ReportData} from '../../services/api';
import {ECO_BW_PALETTE} from '../../utils/printTypography';
import {ThaiWrapText} from './ThaiWrapText';
export function reportGroupKey(data:ReportData,row:Record<string,unknown>){return JSON.stringify((data.meta?.groupBy||[]).map(k=>row[k]));}
interface GroupSummary{count:number;amount:number;qtyTon:number;docNos:string[]}
const cache=new WeakMap<ReportData,Map<string,GroupSummary>>();
function groups(data:ReportData){let all=cache.get(data);if(!all){all=new Map();for(const r of data.rows){const key=reportGroupKey(data,r),g=all.get(key)||{count:0,amount:0,qtyTon:0,docNos:[]};g.count++;g.amount+=Number(r.Amount)||0;g.qtyTon+=Number(r.QtyTon)||0;const docNo=String(r.DocuNo||'').trim();if(docNo&&!g.docNos.includes(docNo))g.docNos.push(docNo);all.set(key,g);}cache.set(data,all);}return all;}
export function ReportGroupHeading({data,row,previous,colSpan,compact=false,ecoBw=false,fontPt}:{data:ReportData;row:Record<string,unknown>;previous?:Record<string,unknown>;colSpan:number;compact?:boolean;ecoBw?:boolean;fontPt?:number}){
 const fields=data.meta?.groupBy;if(!fields?.length)return null;
 const key=reportGroupKey(data,row);if(previous&&reportGroupKey(data,previous)===key)return null;
 const summary=groups(data).get(key)!;
 const hasQtyTon=data.columns.some(c=>c.key==='QtyTon');
 const labelForField = (field: string, r: Record<string, unknown>) => {
  if (field === 'CustCode') return String(r.CustName || 'ไม่ระบุ');
  if (field === 'GoodCode') return String(r.GoodName || 'ไม่ระบุ');
  if (field === 'EmpCode') return String(r.SalesName || 'ไม่ระบุ');
  if (field === 'TripGroup') {
   const v = String(r.TripGroup ?? '').trim();
   if (!v || v === 'ไม่มี Sale Trip') return 'ไม่มี Sale Trip';
   if (v.startsWith('Sale Trip:') || v.startsWith('ทะเบียนรถ:') || v.startsWith('ใบสั่งจอง:')) return v;
   return `Sale Trip: ${v}`;
  }
  return String(r[field] ?? 'ไม่ระบุ');
 };
 const groupLabel = fields.map(k => labelForField(k, row)).join(' · ');
 let docNosText = '';
 if (data.type === 'unbilled-103-by-trip' && !groupLabel.startsWith('ใบสั่งจอง:') && summary.docNos.length > 0) {
  const listed = summary.docNos.length > 6
   ? `${summary.docNos.slice(0, 5).join(', ')} (+${summary.docNos.length - 5} ใบ)`
   : summary.docNos.join(', ');
  docNosText = ` · ใบสั่งจอง: ${listed}`;
 }
 const text = `${groupLabel}${docNosText} · ${summary.count} รายการ${hasQtyTon ? ` · ${summary.qtyTon.toLocaleString('th-TH',{minimumFractionDigits:3,maximumFractionDigits:3})} ตัน` : ''} · ยอดสุทธิ ${summary.amount.toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})} บาท${hasQtyTon && summary.qtyTon > 0 ? ` · เฉลี่ยสุทธิ ${(summary.amount / summary.qtyTon).toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2})} บาท/ตัน` : ''}`;
 if (ecoBw) {
  return (
   <tr
    data-testid="report-group"
    data-group-heading="true"
    style={{
     backgroundColor: ECO_BW_PALETTE.highlightBg,
     color: ECO_BW_PALETTE.textPrimary,
     borderTop: `1px solid ${ECO_BW_PALETTE.border}`,
     borderBottom: `1px solid ${ECO_BW_PALETTE.border}`,
    }}
   >
    <td
     colSpan={colSpan}
     className="report-thai-wrap font-semibold"
     style={{
      padding: '3px 5px',
      fontSize: `${fontPt ?? 10}pt`,
      lineHeight: 1.25,
      border: `1px solid ${ECO_BW_PALETTE.border}`,
     }}
    >
     <ThaiWrapText text={text} />
    </td>
   </tr>
  );
 }
 return <tr className="bg-blue-50 text-[#0C447C] border-y border-blue-200" data-testid="report-group" data-group-heading="true"><td colSpan={colSpan} className={compact ? 'py-0.5 px-1.5 text-[9px] font-bold leading-tight' : 'p-2 text-xs font-bold'}>{text}</td></tr>;
}
