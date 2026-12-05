'use strict';
// SQL Server 2008 has no JSON operators. Validate the document in Node and keep
// its project keys on normalized estimate lines for deterministic reporting.
const invalid=message=>Object.assign(Error(message),{status:400,code:'BUDGET_INVALID'});
const text=(v,n,required=false)=>{if(v!=null&&!['string','number'].includes(typeof v))throw invalid('ชนิดข้อมูลโครงการไม่ถูกต้อง');const s=String(v??'').trim();if(s.length>n||(required&&!s))throw invalid('ข้อมูลโครงการหรือผู้มีส่วนร่วมไม่ครบ / ยาวเกินกำหนด');return s;};
function money(v){const n=Number(v);if(v==null||v===''||!Number.isFinite(n)||n<0||n>999999999999||Math.abs(n*100-Math.round(n*100))>0.0001)throw invalid('วงเงินโครงการต้องเป็นจำนวนเงินไม่ติดลบ ไม่เกินสองทศนิยม');return Math.round(n*100)/100;}
function optionalMoney(v){return v==null||v===''?null:money(v);}
function optionalMonths(v){if(v==null||v==='')return null;const n=Number(v);if(!Number.isInteger(n)||n<1||n>12)throw invalid('จำนวนเดือนต้องอยู่ระหว่าง 1 ถึง 12 เดือน');return n;}
function qty(v){if(v==null||v==='')return 0;const n=Number(v);if(!Number.isFinite(n)||n<0||n>999999999||Math.abs(n*10000-Math.round(n*10000))>0.0001)throw invalid('จำนวนต้องเป็นเลขไม่ติดลบ ไม่เกินสี่ทศนิยม');return Math.round(n*10000)/10000;}
function unitPrice(v,label){
 if(v==null||v===''||typeof v==='boolean')throw invalid(`${label}ต้องเป็นตัวเลขราคาเดียวไม่ติดลบ ไม่เกินสองทศนิยม`);
 if(typeof v==='string'&&v.trim()==='')throw invalid(`${label}ต้องเป็นตัวเลขราคาเดียวไม่ติดลบ ไม่เกินสองทศนิยม`);
 const n=typeof v==='number'?v:Number(String(v).replace(/,/g,'').trim());
 if(!Number.isFinite(n)||n<0||n>999999999||Math.abs(n*100-Math.round(n*100))>0.0001){
  throw invalid(`${label}ต้องเป็นตัวเลขราคาเดียวไม่ติดลบ ไม่เกินสองทศนิยม`);
 }
 return Math.round(n*100)/100;
}
function resolveUnitPrice(rawPrice,legacyLabel,fallback,label='ราคาต่อหน่วย'){
 if(rawPrice!==undefined&&rawPrice!==null&&rawPrice!==''){
  return unitPrice(rawPrice,label);
 }
 if(typeof legacyLabel==='string'&&legacyLabel.trim()){
  const m=legacyLabel.replace(/,/g,'').match(/(\d+(?:\.\d{1,2})?)/);
  if(m){
   const n=Number(m[1]);
   if(Number.isFinite(n)&&n>=0&&n<=999999999)return Math.round(n*100)/100;
  }
 }
 return fallback;
}
function formatUnitPriceLabel(price,unit){
 const safe=Number.isFinite(Number(price))&&Number(price)>=0?Math.round(Number(price)*100)/100:0;
 const formatted=safe.toLocaleString('th-TH',{minimumFractionDigits:0,maximumFractionDigits:2});
 return `ราคาต่อหน่วย (${formatted} บาท/${unit})`;
}
function optionalPositiveInt(v){if(v==null||v==='')return null;const n=Number(v);if(!Number.isSafeInteger(n)||n<=0)throw invalid('รหัสอ้างอิงไม่ถูกต้อง');return n;}
function regionMap(raw,valFn){
 if(raw==null)return {};
 if(typeof raw!=='object'||Array.isArray(raw))throw invalid('รูปแบบยอดแยกภาคไม่ถูกต้อง');
 const entries=Object.entries(raw);
 if(entries.length>100)throw invalid('จำนวนภาคในรายการเกินกำหนด');
 const out={};
 for(const [k,v]of entries){const rk=text(k,100,true);out[rk]=valFn(v);}
 return out;
}
function validatePromoBreakdown(rawPb,allocations=null){
 if(rawPb==null)return undefined;
 if(typeof rawPb!=='object'||Array.isArray(rawPb))throw invalid('รูปแบบรายละเอียดงบส่งเสริมการขายไม่ถูกต้อง');
 if(!Array.isArray(rawPb.bagItems||[])||(rawPb.bagItems||[]).length>200)throw invalid('รายการกระเป๋ากระสอบได้ 0 ถึง 200 รายการ');
 const bagItems=(rawPb.bagItems||[]).map((item,idx)=>{
  if(!item||typeof item!=='object'||Array.isArray(item))throw invalid(`รายการกระเป๋าแถวที่ ${idx+1} ไม่ถูกต้อง`);
  return {
   id:text(item.id,60,true),
   goodId:optionalPositiveInt(item.goodId),
   goodCode:text(item.goodCode??'',50),
   brand:text(item.brand??'',100),
   label:text(item.label,200,true),
   isCustom:Boolean(item.isCustom),
   qtyByRegion:regionMap(item.qtyByRegion,qty),
  };
 });
 if(new Set(bagItems.map(i=>i.id)).size!==bagItems.length)throw invalid('รหัสรายการกระเป๋าซ้ำ');
 if(!Array.isArray(rawPb.salesEvents||[])||(rawPb.salesEvents||[]).length>500)throw invalid('รายการลูกค้าจัดงานขายได้ 0 ถึง 500 รายการ');
 const salesEvents=(rawPb.salesEvents||[]).map((ev,idx)=>{
  if(!ev||typeof ev!=='object'||Array.isArray(ev))throw invalid(`รายการจัดงานขายแถวที่ ${idx+1} ไม่ถูกต้อง`);
  return {
   id:text(ev.id,60,true),
   region:text(ev.region,100,true),
   custId:optionalPositiveInt(ev.custId),
   custCode:text(ev.custCode??'',50),
   custName:text(ev.custName,200,true),
   amount:money(ev.amount==null||ev.amount===''?0:ev.amount),
   note:text(ev.note??'',300),
  };
 });
 if(new Set(salesEvents.map(i=>i.id)).size!==salesEvents.length)throw invalid('รหัสรายการลูกค้าจัดงานขายซ้ำ');
 const bagUnitPrice=resolveUnitPrice(rawPb.bagUnitPrice,rawPb.bagUnitPriceLabel,11,'ราคาต่อหน่วยกระเป๋า');
 const shirtUnitPrice=resolveUnitPrice(rawPb.shirtUnitPrice,rawPb.shirtUnitPriceLabel,37,'ราคาต่อหน่วยเสื้อยืด');
 const shirtQtyByRegion=regionMap(rawPb.shirtQtyByRegion,qty);
 const radioByRegion=regionMap(rawPb.radioByRegion,v=>money(v==null||v===''?0:v));
 const otherByRegion=regionMap(rawPb.otherByRegion,v=>money(v==null||v===''?0:v));
 const rawBagAmountKeys=rawPb.bagAmountByRegion&&typeof rawPb.bagAmountByRegion==='object'&&!Array.isArray(rawPb.bagAmountByRegion)?Object.keys(rawPb.bagAmountByRegion):[];
 const rawShirtAmountKeys=rawPb.shirtAmountByRegion&&typeof rawPb.shirtAmountByRegion==='object'&&!Array.isArray(rawPb.shirtAmountByRegion)?Object.keys(rawPb.shirtAmountByRegion):[];
 const regionKeys=new Set([
  ...(Array.isArray(allocations)?allocations.map(a=>text(a.Region??a.region,100,true)):[]),
  ...bagItems.flatMap(i=>Object.keys(i.qtyByRegion||{})),
  ...Object.keys(shirtQtyByRegion),
  ...Object.keys(radioByRegion),
  ...Object.keys(otherByRegion),
  ...salesEvents.map(e=>e.region),
  ...rawBagAmountKeys,
  ...rawShirtAmountKeys,
 ]);
 const bagAmountByRegion={};
 const shirtAmountByRegion={};
 for(const r of regionKeys){
  const bagQty=bagItems.reduce((s,it)=>s+Number(it.qtyByRegion[r]||0),0);
  bagAmountByRegion[r]=Math.round(bagQty*bagUnitPrice*100)/100;
  shirtAmountByRegion[r]=Math.round(Number(shirtQtyByRegion[r]||0)*shirtUnitPrice*100)/100;
 }
 const pb={
  bagSectionSubtitle:text(rawPb.bagSectionSubtitle??'ขนาด 12x3x17',100),
  bagUnitPrice,
  bagUnitPriceLabel:formatUnitPriceLabel(bagUnitPrice,'ใบ'),
  bagAmountByRegion,
  shirtUnitPrice,
  shirtUnitPriceLabel:formatUnitPriceLabel(shirtUnitPrice,'ตัว'),
  shirtQtyByRegion,
  shirtAmountByRegion,
  bagItems,
  salesEvents,
  radioByRegion,
  otherByRegion,
  remark:text(rawPb.remark??'',1000),
 };
 if(Array.isArray(allocations)&&allocations.length>0){
  const capByRegion=new Map();
  for(const a of allocations){
   const rName=text(a.Region??a.region,100,true);
   capByRegion.set(rName,Math.round(Number(a.Amount??a.amount??0)*100));
  }
  const satang=v=>Math.round(Number(v||0)*100);
  const allRegions=new Set([
   ...capByRegion.keys(),
   ...Object.keys(pb.bagAmountByRegion),
   ...Object.keys(pb.shirtAmountByRegion),
   ...Object.keys(pb.radioByRegion),
   ...Object.keys(pb.otherByRegion),
   ...pb.salesEvents.map(e=>e.region),
  ]);
  for(const region of allRegions){
   const eventSum=pb.salesEvents.filter(e=>e.region===region).reduce((s,e)=>s+satang(e.amount),0);
   const totalSatang=satang(pb.bagAmountByRegion[region])+satang(pb.shirtAmountByRegion[region])+eventSum+satang(pb.radioByRegion[region])+satang(pb.otherByRegion[region]);
   const capSatang=capByRegion.get(region)??0;
   if(totalSatang>capSatang){
    const fmt=n=>(n/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
    throw invalid(`งบส่งเสริมการขายของ "${region}" (${fmt(totalSatang)}) เกินวงเงินประจำปี (${fmt(capSatang)})`);
   }
  }
 }
 return pb;
}
function validateAnnualBudget(rawAb){
 if(rawAb==null)return undefined;
 if(typeof rawAb!=='object'||Array.isArray(rawAb))throw invalid('รูปแบบงบประมาณรายปีไม่ถูกต้อง');
 const rawSigners=rawAb.signers&&typeof rawAb.signers==='object'&&!Array.isArray(rawAb.signers)?rawAb.signers:{};
 const cleanSigner=(s,defaultRole)=>{
  const src=s&&typeof s==='object'&&!Array.isArray(s)?s:{};
  return {roleLabel:text(src.roleLabel??defaultRole,150),name:text(src.name??'',150),title:text(src.title??'',150)};
 };
 const signers={
  requester:cleanSigner(rawSigners.requester,'ผู้ขอพิจารณาอนุมัติ'),
  approver:cleanSigner(rawSigners.approver,'ผู้อนุมัติ กรรมการบริหารฝ่ายขาย'),
  acknowledger:cleanSigner(rawSigners.acknowledger,'รับทราบ กรรมการบริหารบัญชีและการเงิน'),
 };
 if(!Array.isArray(rawAb.sections)||rawAb.sections.length<1||rawAb.sections.length>20)throw invalid('งบประมาณรายปีต้องมีหมวดงบประมาณระหว่าง 1 ถึง 20 หมวด');
 const sections=rawAb.sections.map((s,idx)=>{
  if(!s||typeof s!=='object'||Array.isArray(s))throw invalid('ข้อมูลหมวดงบประมาณไม่ถูกต้อง');
  const sectionNo=s.sectionNo==null?idx+1:Number(s.sectionNo);
  if(!Number.isInteger(sectionNo)||sectionNo<1||sectionNo>20)throw invalid('เลขลำดับหมวดงบประมาณไม่ถูกต้อง');
  const key=text(s.key,50,true);
  if(!/^[A-Za-z0-9_-]+$/.test(key))throw invalid('รหัสหมวดงบประมาณไม่ถูกต้อง');
  return {
   sectionNo,
   key,
   title:text(s.title,250,true),
   supervisor:text(s.supervisor??'',150),
   amount:money(s.amount==null||s.amount===''?0:s.amount),
   monthlyLimit:optionalMoney(s.monthlyLimit),
   months:optionalMonths(s.months),
   prevYearAmount:optionalMoney(s.prevYearAmount),
   note:text(s.note??'',500),
  };
 });
 if(new Set(sections.map(s=>s.key)).size!==sections.length)throw invalid('รหัสหมวดงบประมาณซ้ำ');
 return {signers,sections};
}
function parse(raw){if(raw==null||raw==='')return {version:1,projects:[]};let d;try{d=typeof raw==='string'?JSON.parse(raw):raw;}catch{throw Object.assign(Error('รายละเอียดแผนไม่ถูกต้อง กรุณาตรวจข้อมูลต้นทาง'),{status:409,code:'BUDGET_DOCUMENT_INVALID'});}if(!d||d.version!==1||!Array.isArray(d.projects))throw Object.assign(Error('รูปแบบรายละเอียดแผนไม่รองรับ'),{status:409,code:'BUDGET_DOCUMENT_INVALID'});return d;}
function validate(raw,ce){
 let d;try{d=parse(raw);}catch{throw invalid('รูปแบบรายละเอียดโครงการไม่ถูกต้อง');}if(d.projects.length>100)throw invalid('เพิ่มโครงการได้ไม่เกิน 100 โครงการ');
 const dates=require('./so-pickup-policy');
 const projects=d.projects.map(p=>{
  if(!p||typeof p!=='object'||Array.isArray(p))throw invalid('ข้อมูลโครงการไม่ถูกต้อง');
  const key=text(p.key,50,true);if(!/^[A-Za-z0-9_-]+$/.test(key))throw invalid('รหัสโครงการไม่ถูกต้อง');
  const validFrom=text(p.validFrom,10,true),validTo=text(p.validTo,10,true);
  if(!dates.isValidDateString(validFrom)||!dates.isValidDateString(validTo)||!/^\d{4}-\d{2}-\d{2}$/.test(validFrom)||!/^\d{4}-\d{2}-\d{2}$/.test(validTo)||validFrom>validTo||!validFrom.startsWith(String(ce)+'-')||!validTo.startsWith(String(ce)+'-'))throw invalid('วันเริ่ม–สิ้นสุดโครงการต้องอยู่ในปีงบประมาณเดียวกัน');
  const returnType=text(p.returnType||'REBATE',20);if(!['REBATE','PRICEDIFF','NONE'].includes(returnType))throw invalid('ประเภทสิทธิประโยชน์ไม่ถูกต้อง');
  const participants=(list,external)=>{if(!Array.isArray(list)||list.length>500)throw invalid('ผู้มีส่วนร่วมได้ไม่เกิน 500 รายต่อประเภท');return list.map(v=>{if(!v||typeof v!=='object'||Array.isArray(v))throw invalid('ข้อมูลผู้มีส่วนร่วมไม่ถูกต้อง');return external?{custCode:text(v.custCode,100),custName:text(v.custName,200,true),note:text(v.note,500)}:{name:text(v.name,200,true),role:text(v.role,100),dept:text(v.dept,100)};});};
  return {key,title:text(p.title,200,true),category:text(p.category,100,true),refDoc:text(p.refDoc,100),region:text(p.region||'ALL',100,true),validFrom,validTo,budgetAmount:money(p.budgetAmount),objective:text(p.objective,2000),goodCodePattern:text(p.goodCodePattern,100),returnType,netPrice:p.netPrice==null||p.netPrice===''?null:money(p.netPrice),note:text(p.note,500),internalParticipants:participants(p.internalParticipants||[],false),externalParticipants:participants(p.externalParticipants||[],true)};
 });
 if(new Set(projects.map(p=>p.key)).size!==projects.length)throw invalid('รหัสโครงการซ้ำ');
 const annualBudget=validateAnnualBudget(d.annualBudget);
 const promoBreakdown=validatePromoBreakdown(d.promoBreakdown);
 const result={version:1,projects,...(annualBudget?{annualBudget}:{}),...(promoBreakdown?{promoBreakdown}:{})};
 if(Buffer.byteLength(JSON.stringify(result),'utf8')>500000)throw invalid('รายละเอียดแผนมีขนาดใหญ่เกินกำหนด');
 return result;
}
function assertReady(plan){
 const d=parse(plan.DocumentJson),lines=plan.lines||[],allocations=plan.allocations||[];
 for(const a of allocations){const estimate=lines.filter(l=>l.Region===a.Region).reduce((s,l)=>s+Math.round(Number(l.Amount)*100),0);if(estimate>Math.round(Number(a.Amount)*100))throw invalid('ประมาณการเกินวงเงินรายภาค: '+a.Region);}
 const cap=allocations.reduce((s,a)=>s+Math.round(Number(a.Amount)*100),0);
 if(d.projects.reduce((s,p)=>s+Math.round(p.budgetAmount*100),0)>cap)throw invalid('วงเงินโครงการรวมเกินวงเงินแผนรายปี');
 for(const a of allocations)if(d.projects.filter(p=>p.region===a.Region).reduce((s,p)=>s+Math.round(p.budgetAmount*100),0)>Math.round(Number(a.Amount)*100))throw invalid('วงเงินโครงการเกินวงเงินรายภาค: '+a.Region);
 for(const p of d.projects){const estimates=lines.filter(l=>l.ProjectKey===p.key);if(!estimates.length)throw invalid('ทุกโครงการต้องมีรายการประมาณการก่อนยื่นตรวจสอบ');if(estimates.some(l=>p.region!=='ALL'&&l.Region!==p.region))throw invalid('ภาคของประมาณการต้องตรงกับโครงการ');if(estimates.reduce((s,l)=>s+Math.round(Number(l.Amount)*100),0)>Math.round(p.budgetAmount*100))throw invalid('ประมาณการเกินวงเงินโครงการ: '+p.title);}
}
module.exports={parse,validate,assertReady,validatePromoBreakdown,resolveUnitPrice,formatUnitPriceLabel};
