import {toThaiDateInputFormat} from '../../utils/date';
export function DocumentDate({date,draftDate,isDraft=false,inline=false}:{date?:string|null;draftDate?:string|null;isDraft?:boolean;inline?:boolean}){
 const actual=date?toThaiDateInputFormat(date.slice(0,10)):'';
 return <span className={`${inline?'inline':'block'} text-[11px] text-slate-500`}>{actual?actual:isDraft?`ยังไม่ออกเอกสาร${draftDate?' · ร่าง '+toThaiDateInputFormat(draftDate.slice(0,10)):''}`:'ไม่พบวันที่เอกสาร'}</span>;
}
