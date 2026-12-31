'use strict';
const bad=(message,status=400)=>Object.assign(Error(message),{status,code:status===409?'BUDGET_CONFLICT':'BUDGET_INVALID'});
const positive=n=>Number.isSafeInteger(Number(n))&&Number(n)>0?Number(n):null;
function year(value){let n=Number(value);if(n>=2400)n-=543;if(!Number.isInteger(n)||n<2000||n>2100)throw bad('ปีงบประมาณไม่ถูกต้อง');return n;}
function text(value,max,required=false){const s=String(value||'').trim();if(s.length>max||required&&!s)throw bad('กรอกข้อมูลรายการงบประมาณให้ครบ');return s;}
function validate(payload){
 const periodYear=year(payload.periodYear)+543,channel=String(payload.channel||'ทั่วไป');
 if(!['ทั่วไป','โรงงานน้ำตาล'].includes(channel))throw bad('ช่องทางไม่ถูกต้อง');
 if(!Array.isArray(payload.lines)||payload.lines.length>500)throw bad('รายการได้ไม่เกิน 500 บรรทัด');
 const document=require('./promotion-budget-document').validate(payload.document||{version:1,projects:[]},year(periodYear));
 const projectKeys=new Set(document.projects.map(p=>p.key));
 const lines=payload.lines.map((l,i)=>{
  if(!l||typeof l!=='object')throw bad('รายละเอียดประมาณการไม่ถูกต้อง');
  const amount=Number(l.amount),quantity=l.quantity==null||l.quantity===''?null:Number(l.quantity),unitPrice=l.unitPrice==null||l.unitPrice===''?null:Number(l.unitPrice);
  if(!Number.isFinite(amount)||amount<0||amount>999999999999||Math.abs(amount*100-Math.round(amount*100))>.0001)throw bad('จำนวนเงินต้องเป็นค่าบวกไม่เกินสองทศนิยม');
  if((quantity==null)!==(unitPrice==null)||quantity!=null&&(!Number.isFinite(quantity)||quantity<0||quantity>999999999||Math.abs(quantity*10000-Math.round(quantity*10000))>.0001||!Number.isFinite(unitPrice)||unitPrice<0||unitPrice>999999999||Math.abs(unitPrice*100-Math.round(unitPrice*100))>.0001||Math.abs(Math.round(quantity*unitPrice*100)-Math.round(amount*100))>0))throw bad('จำนวน × ราคาต้องตรงกับจำนวนเงิน และอยู่ในทศนิยมที่กำหนด');
  const projectKey=l.projectKey?text(l.projectKey,50,true):null;
  if(document.projects.length&&(!projectKey||!projectKeys.has(projectKey)))throw bad('ระบุโครงการให้ครบทุกรายการประมาณการ');
  if(!document.projects.length&&projectKey)throw bad('ไม่พบโครงการของประมาณการ');
  return {projectKey,sortOrder:i+1,region:text(l.region,100,true),category:text(l.category,100,true),itemName:text(l.itemName,200,true),amount,quantity,unitPrice,note:text(l.note,500)};
 });
 if(!Array.isArray(payload.allocations)||payload.allocations.length>100)throw bad('ระบุวงเงินรายภาค');
 const allocations=payload.allocations.map(a=>{if(!a||typeof a!=='object')throw bad('วงเงินรายภาคไม่ถูกต้อง');const region=text(a.region,100,true),amount=Number(a.amount);if(!Number.isFinite(amount)||amount<0||amount>999999999999||Math.abs(amount*100-Math.round(amount*100))>.0001)throw bad('วงเงินไม่ถูกต้อง');return {region,amount};});
 if(document.annualBudget&&allocations.length<1)throw bad('หมวด 1 ต้องมีวงเงินแยกภาค / หน่วยงานอย่างน้อย 1 แถว');
 if(document.promoBreakdown){
  document.promoBreakdown=require('./promotion-budget-document').validatePromoBreakdown(document.promoBreakdown,allocations);
 }
 if(new Set(allocations.map(a=>a.region)).size!==allocations.length)throw bad('ภาคในวงเงินรายปีซ้ำ');
 if([...lines,...allocations].reduce((s,l)=>s+Math.round(l.amount*100),0)>99999999999900)throw bad('วงเงินรวมเกินขอบเขต');
 const branchPositionCode=payload.branchPositionCode==null?null:text(payload.branchPositionCode,30,true);
 if(branchPositionCode&&!/^[A-Za-z0-9_-]+$/.test(branchPositionCode))throw bad('รหัสสายงานไม่ถูกต้อง');
 return {periodYear,channel,branchPositionCode,title:text(payload.title,200,true),note:text(payload.note,500),assignedReviewerId:positive(payload.assignedReviewerId),assignedApproverId:positive(payload.assignedApproverId),document,lines,allocations};
}
function actor(user){return require('./business-identity').businessIds(user);}
function formatResolvedPositionTitle(signer, fallbackTitle = '') {
 const posName = String(signer?.positionName || '').trim();
 const reqName = String(signer?.requestedPositionName || '').trim();
 if (signer?.usedFallback && posName && reqName) return `${posName} (แทน${reqName})`;
 return posName || String(fallbackTitle || '').trim();
}
function shiftDateYear(dateStr, targetCe) {
 const s = String(dateStr || '').trim();
 const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
 if (!m) return s;
 const y = Number(targetCe);
 const mm = m[2];
 let dd = m[3];
 const isLeap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
 if (mm === '02' && dd === '29' && !isLeap) dd = '28';
 return `${String(y).padStart(4, '0')}-${mm}-${dd}`;
}
function replaceYearInTitle(title, sourceBe, targetBe, fallback = '') {
 const s = String(title || '').trim();
 const from = String(sourceBe);
 const to = String(targetBe);
 if (s && from && s.includes(from)) return s.split(from).join(to);
 return String(fallback || s);
}
function zeroPromoBreakdownStructure(pb, regions = []) {
 if (!pb || typeof pb !== 'object') return undefined;
 const regionSet = new Set();
 for (const r of Array.isArray(regions) ? regions : []) {
  const name = typeof r === 'string' ? r : (r?.region ?? r?.Region ?? '');
  if (String(name).trim()) regionSet.add(String(name).trim());
 }
 for (const item of Array.isArray(pb.bagItems) ? pb.bagItems : []) {
  for (const k of Object.keys(item?.qtyByRegion || {})) if (k.trim()) regionSet.add(k.trim());
 }
 for (const map of [pb.shirtQtyByRegion, pb.bagAmountByRegion, pb.shirtAmountByRegion, pb.radioByRegion, pb.otherByRegion]) {
  for (const k of Object.keys(map || {})) if (k.trim()) regionSet.add(k.trim());
 }
 for (const ev of Array.isArray(pb.salesEvents) ? pb.salesEvents : []) {
  if (String(ev?.region || '').trim()) regionSet.add(String(ev.region).trim());
 }
 const zeroMap = () => {
  const out = {};
  for (const r of regionSet) out[r] = 0;
  return out;
 };
 return {
  bagSectionSubtitle: pb.bagSectionSubtitle ?? 'ขนาด 12x3x17',
  bagUnitPrice: pb.bagUnitPrice,
  bagUnitPriceLabel: pb.bagUnitPriceLabel,
  shirtUnitPrice: pb.shirtUnitPrice,
  shirtUnitPriceLabel: pb.shirtUnitPriceLabel,
  remark: pb.remark ?? '',
  bagItems: (Array.isArray(pb.bagItems) ? pb.bagItems : []).map(item => ({
   ...item,
   qtyByRegion: zeroMap(),
  })),
  salesEvents: (Array.isArray(pb.salesEvents) ? pb.salesEvents : []).map(ev => ({
   ...ev,
   amount: 0,
  })),
  shirtQtyByRegion: zeroMap(),
  bagAmountByRegion: zeroMap(),
  shirtAmountByRegion: zeroMap(),
  radioByRegion: zeroMap(),
  otherByRegion: zeroMap(),
 };
}
async function resolveAnnualSignersFull(q){
 // Sequential: called inside wfTransaction with `q = query(tx, db.sql)`.
 const posRes=await q(`SELECT PositionCode, PositionName, ReportsTo, Tier, OrgUnit, DefaultRole FROM wf.OrgPosition WITH (NOLOCK) WHERE IsActive = 1 AND Tier IN (1, 2, 3) ORDER BY Tier ASC, PositionName ASC, PositionCode ASC`);
 const userRes=await q(`SELECT u.Id, u.Username, u.DisplayName, u.Role, u.PositionCode, p.PositionName, p.Tier, p.OrgUnit FROM wf.AppUser u WITH (NOLOCK) JOIN wf.OrgPosition p WITH (NOLOCK) ON p.PositionCode = u.PositionCode WHERE u.IsActive = 1 AND p.IsActive = 1 AND p.Tier IN (1, 2, 3) ORDER BY p.Tier ASC, p.PositionName ASC, u.DisplayName ASC, u.Id ASC`);
 const positions=posRes?.recordset||[];
 const managers=userRes?.recordset||[];
 let getSettingValue=null;
 try{({getSettingValue}=require('./policy-contract'));}catch{}
 const safeSetting=async(key,fallback)=>{try{return (typeof getSettingValue==='function'?await getSettingValue(key):null)||fallback;}catch{return fallback;}};
 const reqPos=await safeSetting('BUDGET_SIGNER_REQUESTER_POSITION','AMD-MKT');
 const reqFallbackPos=await safeSetting('BUDGET_SIGNER_REQUESTER_FALLBACK_POSITION','');
 const appPos=await safeSetting('BUDGET_SIGNER_APPROVER_POSITION','EXEC-SALE');
 const appFallbackPos=await safeSetting('BUDGET_SIGNER_APPROVER_FALLBACK_POSITION','');
 const ackPos=await safeSetting('BUDGET_SIGNER_ACKNOWLEDGER_POSITION','EXEC');
 const ackFallbackPos=await safeSetting('BUDGET_SIGNER_ACKNOWLEDGER_FALLBACK_POSITION','EXEC-FIN-HR');
 const {resolvePositionWithFallback}=require('./org-position-resolver');
 const requester=resolvePositionWithFallback(reqPos,reqFallbackPos,positions,managers);
 const approver=resolvePositionWithFallback(appPos,appFallbackPos,positions,managers);
 const acknowledger=resolvePositionWithFallback(ackPos,ackFallbackPos,positions,managers);
 return {
  requester,
  approver,
  acknowledger,
  reviewerId:positive(requester?.holderUserId),
  approverId:positive(approver?.holderUserId),
 };
}
async function resolveAnnualSigners(q){
 const {reviewerId,approverId}=await resolveAnnualSignersFull(q);
 return {reviewerId,approverId};
}
function query(tx,sql){return async(s,values={})=>{const r=tx.request();for(const [k,v]of Object.entries(values))r.input(k,v.type,v.value);return r.query(s);};}
function params(sql,data){return Object.fromEntries(Object.entries(data).map(([k,v])=>[k,{type:typeof v==='number'?sql.Decimal(18,4):sql.NVarChar(sql.MAX),value:v}]));}
async function load(q,id,lock=false,includeDeleted=false){
 if(!positive(id))throw bad('เลขแผนไม่ถูกต้อง');
 const p=(await q(`SELECT * FROM wf.BudgetPlan ${lock?'WITH(UPDLOCK,HOLDLOCK)':''} WHERE PlanId=@id`,{id:{type:require('../db').sql.Int,value:id}})).recordset?.[0];
 if(!p||p.DeletedAt&&!includeDeleted)throw bad('ไม่พบแผน',404);
 const lines=(await q('SELECT * FROM wf.PromotionBudgetLine WHERE PlanId=@id ORDER BY SortOrder',{id:{type:require('../db').sql.Int,value:id}})).recordset||[];
 const allocations=(await q('SELECT Region,Amount FROM wf.PromotionBudgetAllocation WHERE PlanId=@id ORDER BY Region',{id:{type:require('../db').sql.Int,value:id}})).recordset||[];
 return {...p,document:require('./promotion-budget-document').parse(p.DocumentJson),lines,allocations};
}
function canRead(user,p){const ids=actor(user);
 if(p.BranchPositionCode&&!user.budgetRecordScopes)return false;
 if(user.budgetRecordScopes){
  if(!require('./budget-record-scope').visible(user.budgetRecordScopes,p))return false;
  if(p.BranchPositionCode)return require('./secondary-budget-report-access').mayUseBudget(user);
 }
 const allowed=id=>[p.PreparedBy,p.PreparedActorId,p.AssignedReviewerId,p.AssignedApproverId].map(Number).includes(id);
 return (user.budgetRecordScopes&&require('./secondary-budget-report-access').canReadAllBudget(user)||allowed(ids.effective))&&
 (!user.isImpersonating||user.budgetRecordScopes&&require('./secondary-budget-report-access').canReadAllBudget(require('./business-identity').actorPerspective(user))||allowed(ids.actor));
}
async function write(db,user,input,id,action,reason,ip){
 if(id!=null&&!positive(id))throw bad('เลขแผนไม่ถูกต้อง');
 const ids=actor(user);if(!ids.effective||!ids.actor)throw bad('ยืนยันผู้ทำรายการไม่ได้',401);
 if(ids.actor!==ids.effective){const context=require('./request-context');if(context.currentActorId()!==ids.actor||!await context.hasColumn(db.wfQuery,'wf.ChangeEvent','ActorUserId'))throw bad('ไม่สามารถบันทึกตัวตนผู้ทำแทนได้',503);}
 reason=text(reason,500,true);
 const body=action==='save'?validate(input):null;
 if(input.expectedDatabase!=null&&String(input.expectedDatabase).toLowerCase()!==String(db.getDbName?.()||require('./active-database').primaryDatabase()||'').toLowerCase())throw Object.assign(bad('ฐานข้อมูลเปลี่ยน กรุณาโหลดแผนใหม่',409),{code:'BUDGET_DATABASE_CHANGED'});
 const {businessDate}=await require('./global-data-window-store').readGlobalDataWindow();
 if(body&&year(body.periodYear)<Number(businessDate.slice(0,4)))throw bad('ปีอยู่ก่อนวันเริ่มข้อมูล');
 return db.wfTransaction(async tx=>{
  const q=query(tx,db.sql);
  const localScopes=[];
  for(const u of new Set([user,require('./business-identity').actorPerspective(user)])){
   localScopes.push(await require('./visible-scope').getVisibleScope(u,q,{includePositions:true}));
  }
  user={...user,budgetRecordScopes:[...(user.budgetRecordScopes||[]),...localScopes]};
  const before=id?await load(q,id,true,action==='restore'):null;
  if(before&&year(before.PeriodYear)<Number(businessDate.slice(0,4)))throw bad('แผนอยู่ก่อนวันเริ่มข้อมูล',404);
  if(before&&!canRead(user,before))throw bad('ไม่มีสิทธิ์ในแผนนี้',403);
  if(before&&Number(input.expectedVersion)!==Number(before.EditVersion))throw bad('แผนเปลี่ยนแล้ว กรุณาโหลดใหม่',409);
  const {hasPermission}=require('./secondary-budget-report-access'),perspective=require('./business-identity').actorPerspective;
  const requirePermission=key=>{if(!hasPermission(user,key)||user.isImpersonating&&!hasPermission(perspective(user),key))throw bad('ไม่มีสิทธิ์ดำเนินการขั้นนี้',403);};
  let submitReviewer=null,submitApprover=null;
  if(action==='save'){
   requirePermission('budget.plan.create');
   body.branchPositionCode=body.branchPositionCode||before?.BranchPositionCode||null;
   if(!body.branchPositionCode)throw bad('กรุณาเลือกสายงานเจ้าของแผน');
   if(before?.BranchPositionCode&&before.BranchPositionCode!==body.branchPositionCode)throw bad('เปลี่ยนสายงานเจ้าของแผนที่บันทึกแล้วไม่ได้',409);
   if(!require('./budget-record-scope').branchVisible(user.budgetRecordScopes,body.branchPositionCode))throw bad('สายงานเจ้าของแผนอยู่นอกสิทธิ์',403);
   const branch=(await q('SELECT PositionCode FROM wf.OrgPosition WITH(HOLDLOCK) WHERE PositionCode=@branch AND IsActive=1',{branch:{type:db.sql.VarChar(30),value:body.branchPositionCode}})).recordset;
   if(!branch?.length)throw bad('สายงานเจ้าของแผนไม่มีอยู่หรือปิดใช้งานแล้ว');
   if(before&&require('./promotion-budget-document').parse(before.DocumentJson).projects.length&&input.document===undefined)throw bad('กรุณาโหลดหน้าจอรุ่นใหม่ก่อนแก้แผนที่มีข้อมูลโครงการ',409);
   if(before&&!['DRAFT','REJECTED'].includes(before.Status))throw bad('แก้ได้เฉพาะร่างหรือแผนที่ส่งคืน',409);
   if(before&&![before.PreparedBy,before.PreparedActorId].map(Number).includes(ids.effective)&&!hasPermission(user,'settings.manage'))throw bad('แก้แผนของผู้จัดทำอื่นไม่ได้',403);
   const found=(await q('SELECT PlanId FROM wf.BudgetPlan WITH(UPDLOCK,HOLDLOCK) WHERE CASE WHEN PeriodYear>=2400 THEN PeriodYear-543 ELSE PeriodYear END=@year AND Channel=@channel AND BranchPositionCode=@branch AND (@id IS NULL OR PlanId<>@id)',{year:{type:db.sql.Int,value:year(body.periodYear)},channel:{type:db.sql.NVarChar(30),value:body.channel},branch:{type:db.sql.VarChar(30),value:body.branchPositionCode},id:{type:db.sql.Int,value:id}})).recordset;
   if(found?.length)throw bad('มีแผนของสายงาน ปี และช่องทางนี้แล้ว (รวมร่างที่ลบหรือยกเลิก)',409);
   if(body.document?.annualBudget?.sections?.length&&(!body.assignedReviewerId||!body.assignedApproverId)){
    const resolved=await resolveAnnualSigners(q);
    body.assignedReviewerId=body.assignedReviewerId||resolved.reviewerId;
    body.assignedApproverId=body.assignedApproverId||resolved.approverId;
   }
   if(!id){
    id=(await q(`INSERT INTO wf.BudgetPlan(PeriodYear,Channel,BranchPositionCode,Title,Status,PreparedBy,PreparedActorId,Note) OUTPUT INSERTED.PlanId VALUES(@periodYear,@channel,@branchPositionCode,@title,'DRAFT',@preparedBy,@preparedActorId,@note)`,params(db.sql,{...Object.fromEntries(['periodYear','channel','branchPositionCode','title','note'].map(k=>[k,body[k]])),preparedBy:ids.effective,preparedActorId:ids.actor}))).recordset[0].PlanId;
   }
   const values=params(db.sql,{id,title:body.title,note:body.note,periodYear:body.periodYear,channel:body.channel,branchPositionCode:body.branchPositionCode,reviewer:body.assignedReviewerId,approver:body.assignedApproverId,document:JSON.stringify(body.document)});
   await q(`UPDATE wf.BudgetPlan SET PeriodYear=@periodYear,Channel=@channel,BranchPositionCode=@branchPositionCode,Title=@title,Note=@note,DocumentJson=@document,AssignedReviewerId=@reviewer,AssignedApproverId=@approver,Status='DRAFT',ReviewedBy=NULL,ReviewedActorId=NULL,ReviewedAt=NULL,ApprovedBy=NULL,ApprovedActorId=NULL,ApprovedAt=NULL,RejectNote=NULL,EditVersion=EditVersion+1,UpdatedAt=GETUTCDATE() WHERE PlanId=@id`,values);
   await q('DELETE FROM wf.PromotionBudgetLine WHERE PlanId=@id',params(db.sql,{id}));
   await q('DELETE FROM wf.PromotionBudgetAllocation WHERE PlanId=@id',params(db.sql,{id}));
   for(const a of body.allocations)await q('INSERT INTO wf.PromotionBudgetAllocation(PlanId,Region,Amount) VALUES(@id,@region,@amount)',params(db.sql,{id,...a}));
   for(const l of body.lines)await q(`INSERT INTO wf.PromotionBudgetLine(PlanId,SortOrder,Region,Category,ItemName,Quantity,UnitPrice,Amount,Note,ProjectKey) VALUES(@id,@sortOrder,@region,@category,@itemName,@quantity,@unitPrice,@amount,@note,@projectKey)`,params(db.sql,{id,...l}));
  }else{
   if(!before)throw bad('ไม่พบแผน',404);
   const isAnnualBudget=Boolean(before.document?.annualBudget?.sections?.length);
   if(action==='submit'){
    requirePermission('budget.plan.create');
    if(!['DRAFT','REJECTED'].includes(before.Status)||(!isAnnualBudget&&!before.lines.length))throw bad('แผนยังไม่พร้อมยื่น',409);
    require('./promotion-budget-document').assertReady(before);
    if(!before.allocations.length||before.lines.some(l=>!before.allocations.some(a=>a.Region===l.Region)))throw bad('ระบุวงเงินให้ครบทุกภาคที่มีประมาณการ');
    if(![before.PreparedBy,before.PreparedActorId].map(Number).includes(ids.effective))throw bad('ให้ผู้จัดทำเป็นผู้ยื่น',403);
    const preparers=[before.PreparedBy,before.PreparedActorId].map(Number).filter(n=>n>0);
    let reviewerId=positive(before.AssignedReviewerId);
    let approverId=positive(before.AssignedApproverId);
    if(isAnnualBudget&&(!reviewerId||!approverId)){
     const resolved=await resolveAnnualSigners(q);
     reviewerId=reviewerId||resolved.reviewerId;
     approverId=approverId||resolved.approverId;
    }
    if(isAnnualBudget&&(!reviewerId||!approverId))throw bad('ไม่พบผู้ดำรงตำแหน่งผู้พิจารณาอนุมัติหรือผู้อนุมัติตามผังองค์กร กรุณาตรวจสอบการตั้งค่าตำแหน่งอนุมัติใน App Settings');
    if(!reviewerId||!approverId||Number(reviewerId)===Number(approverId)||preparers.includes(Number(reviewerId))||preparers.includes(Number(approverId)))throw bad('เลือกผู้จัดทำ ผู้ตรวจ และผู้อนุมัติคนละบัญชี');
    for(const [uid,permission]of[[reviewerId,'budget.plan.review'],[approverId,'budget.plan.approve']]){
     const ok=(await q(`SELECT Id FROM wf.AppUser WHERE Id=@uid AND IsActive=1 AND wf.fn_UserHasPermission(Id,@permission)=1`,{uid:{type:db.sql.Int,value:uid},permission:{type:db.sql.NVarChar(100),value:permission}})).recordset;
     if(!ok?.length)throw bad('ผู้พิจารณาไม่มีสิทธิ์หรือปิดใช้งานแล้ว');
    }
    if(isAnnualBudget){
     const orgApproval=require('./organization-approval');
     if(!await orgApproval.isSuperior(q,approverId,reviewerId))throw Object.assign(Error('ผู้อนุมัติต้องอยู่เหนือผู้ตรวจในสายบังคับบัญชา'),{status:403,code:'BUDGET_APPROVER_OUTSIDE_CHAIN'});
    }else{
     await require('./organization-approval').requireChain(q,[before.PreparedBy],reviewerId,approverId,before.BranchPositionCode);
    }
    submitReviewer=reviewerId;
    submitApprover=approverId;
   }else if(action==='review'||action==='approve'){
    requirePermission(action==='review'?'budget.plan.review':'budget.plan.approve');
    if(before.Status!=='PENDING'||action==='review'&&before.ReviewedAt||action==='approve'&&!before.ReviewedAt)throw bad('สถานะแผนเปลี่ยนแล้ว',409);
    const assigned=action==='review'?before.AssignedReviewerId:before.AssignedApproverId;
    if(ids.effective!==Number(assigned))throw bad('ไม่ใช่ผู้พิจารณาที่กำหนด',403);
    const prohibited=[before.PreparedBy,before.PreparedActorId,...(action==='approve'?[before.ReviewedBy,before.ReviewedActorId]:[])].map(Number);
    if(prohibited.includes(ids.effective)||prohibited.includes(ids.actor))throw bad('ผู้จัดทำ ผู้ตรวจ และผู้อนุมัติต้องแยกตัวตน',403);
    if(isAnnualBudget){
     const orgApproval=require('./organization-approval');
     if(!await orgApproval.isSuperior(q,before.AssignedApproverId,before.AssignedReviewerId))throw Object.assign(Error('ผู้อนุมัติต้องอยู่เหนือผู้ตรวจในสายบังคับบัญชา'),{status:403,code:'BUDGET_APPROVER_OUTSIDE_CHAIN'});
    }else{
     await require('./organization-approval').requireChain(q,[before.PreparedBy],before.AssignedReviewerId,before.AssignedApproverId,before.BranchPositionCode);
    }
   }else if(action==='reject'){
    const step=before.ReviewedAt?'approve':'review';requirePermission('budget.plan.'+step);
    if(before.Status!=='PENDING'||ids.effective!==Number(step==='review'?before.AssignedReviewerId:before.AssignedApproverId))throw bad('ไม่ใช่ผู้พิจารณาในขั้นนี้',403);
   }else if(action==='restore'){
    requirePermission('budget.plan.create');
    if(!before.DeletedAt||![before.PreparedBy,before.PreparedActorId].map(Number).includes(ids.effective)&&!hasPermission(user,'settings.manage'))throw bad('คืนแผนนี้ไม่ได้',409);
   }else if(action==='delete'){
    requirePermission('budget.plan.create');
    if(!['DRAFT','REJECTED'].includes(before.Status)||![before.PreparedBy,before.PreparedActorId].map(Number).includes(ids.effective)&&!hasPermission(user,'settings.manage'))throw bad('ลบได้เฉพาะร่างหรือแผนที่ส่งคืนของผู้จัดทำ',409);
   }else if(action==='cancel'){
    requirePermission('budget.plan.create');if(!['DRAFT','PENDING','REJECTED'].includes(before.Status)||ids.effective!==Number(before.PreparedBy))throw bad('ยกเลิกแผนนี้ไม่ได้',409);
   }else throw bad('ขั้นตอนไม่ถูกต้อง');
   const sets={submit:"Status='PENDING',AssignedReviewerId=@reviewer,AssignedApproverId=@approver,PreparedAt=GETUTCDATE(),ReviewedBy=NULL,ReviewedActorId=NULL,ReviewedAt=NULL,ApprovedBy=NULL,ApprovedActorId=NULL,ApprovedAt=NULL,RejectNote=NULL",review:'ReviewedBy=@uid,ReviewedActorId=@actor,ReviewedAt=GETUTCDATE()',approve:"Status='APPROVED',ApprovedBy=@uid,ApprovedActorId=@actor,ApprovedAt=GETUTCDATE()",reject:"Status='REJECTED',RejectNote=@reason",cancel:"Status='CLOSED'",delete:"DeletedAt=GETUTCDATE(),DeletedBy=@uid",restore:"DeletedAt=NULL,DeletedBy=NULL"};
   await q(`UPDATE wf.BudgetPlan SET ${sets[action]},EditVersion=EditVersion+1,UpdatedAt=GETUTCDATE() WHERE PlanId=@id`,params(db.sql,{id,uid:ids.effective,actor:ids.actor,reason,...(action==='submit'?{reviewer:submitReviewer??null,approver:submitApprover??null}:{})}));
  }
  const after=await load(q,id,false,action==='delete');
  await require('./policy-contract').logChangeEvent(tx,{entityType:'PROMOTION_BUDGET',entityId:id,action:action.toUpperCase(),beforeJson:before,afterJson:after,reasonCode:'BUDGET_'+action.toUpperCase(),reasonText:reason,userId:ids.effective,ipAddress:ip});
  return after;
 },{isolationLevel:db.sql.ISOLATION_LEVEL.SERIALIZABLE});
}

async function savePromoBreakdown(db,user,id,input={},ip){
 if(!positive(id))throw bad('เลขแผนไม่ถูกต้อง');
 const ids=actor(user);if(!ids.effective||!ids.actor)throw bad('ยืนยันผู้ทำรายการไม่ได้',401);
 if(ids.actor!==ids.effective){const context=require('./request-context');if(context.currentActorId()!==ids.actor||!await context.hasColumn(db.wfQuery,'wf.ChangeEvent','ActorUserId'))throw bad('ไม่สามารถบันทึกตัวตนผู้ทำแทนได้',503);}
 const reasonText=text(input.reason||'บันทึกตารางแตกยอดงบส่งเสริมการขาย',500,true);
 if(input.expectedDatabase!=null&&String(input.expectedDatabase).toLowerCase()!==String(db.getDbName?.()||require('./active-database').primaryDatabase()||'').toLowerCase())throw Object.assign(bad('ฐานข้อมูลเปลี่ยน กรุณาโหลดแผนใหม่',409),{code:'BUDGET_DATABASE_CHANGED'});
 const {businessDate}=await require('./global-data-window-store').readGlobalDataWindow();
 return db.wfTransaction(async tx=>{
  const q=query(tx,db.sql);
  const localScopes=[];
  for(const u of new Set([user,require('./business-identity').actorPerspective(user)])){
   localScopes.push(await require('./visible-scope').getVisibleScope(u,q,{includePositions:true}));
  }
  user={...user,budgetRecordScopes:[...(user.budgetRecordScopes||[]),...localScopes]};
  const before=await load(q,id,true,false);
  if(year(before.PeriodYear)<Number(businessDate.slice(0,4)))throw bad('แผนอยู่ก่อนวันเริ่มข้อมูล',404);
  if(!canRead(user,before))throw bad('ไม่มีสิทธิ์ในแผนนี้',403);
  const {hasPermission}=require('./secondary-budget-report-access'),perspective=require('./business-identity').actorPerspective;
  const requirePermission=key=>{if(!hasPermission(user,key)||user.isImpersonating&&!hasPermission(perspective(user),key))throw bad('ไม่มีสิทธิ์ดำเนินการขั้นนี้',403);};
  requirePermission('budget.plan.create');
  if(before.Status==='CLOSED'||before.DeletedAt)throw bad('แผนถูกยกเลิกหรือปิดแล้ว ไม่สามารถแก้ไขรายละเอียดได้',409);
  if(Number(input.expectedVersion)!==Number(before.EditVersion))throw bad('แผนเปลี่ยนแล้ว กรุณาโหลดใหม่',409);
  const docSvc=require('./promotion-budget-document');
  const validatedPb=docSvc.validatePromoBreakdown(input.promoBreakdown,before.allocations);
  const nextDoc={...(before.document||{version:1,projects:[]}),promoBreakdown:validatedPb};
  const docJson=JSON.stringify(nextDoc);
  if(Buffer.byteLength(docJson,'utf8')>500000)throw bad('รายละเอียดแผนมีขนาดใหญ่เกินกำหนด');
  await q(`UPDATE wf.BudgetPlan SET DocumentJson=@document,EditVersion=EditVersion+1,UpdatedAt=GETUTCDATE() WHERE PlanId=@id`,params(db.sql,{id,document:docJson}));
  const after=await load(q,id,false,false);
  await require('./policy-contract').logChangeEvent(tx,{entityType:'PROMOTION_BUDGET',entityId:id,action:'PROMO_BREAKDOWN_SAVE',beforeJson:before,afterJson:after,reasonCode:'BUDGET_PROMO_BREAKDOWN',reasonText,userId:ids.effective,ipAddress:ip});
  return after;
 },{isolationLevel:db.sql.ISOLATION_LEVEL.SERIALIZABLE});
}

async function clonePlan(db,user,sourceId,input={},ip){
 sourceId=positive(sourceId);if(!sourceId)throw bad('เลขแผนไม่ถูกต้อง');
 const ids=actor(user);if(!ids.effective||!ids.actor)throw bad('ยืนยันผู้ทำรายการไม่ได้',401);
 if(ids.actor!==ids.effective){const context=require('./request-context');if(context.currentActorId()!==ids.actor||!await context.hasColumn(db.wfQuery,'wf.ChangeEvent','ActorUserId'))throw bad('ไม่สามารถบันทึกตัวตนผู้ทำแทนได้',503);}
 if(input.expectedDatabase!=null&&String(input.expectedDatabase).toLowerCase()!==String(db.getDbName?.()||require('./active-database').primaryDatabase()||'').toLowerCase())throw Object.assign(bad('ฐานข้อมูลเปลี่ยน กรุณาโหลดแผนใหม่',409),{code:'BUDGET_DATABASE_CHANGED'});
 const targetCe=year(input.periodYear);
 const targetBe=targetCe+543;
 const {businessDate}=await require('./global-data-window-store').readGlobalDataWindow();
 if(targetCe<Number(businessDate.slice(0,4)))throw bad('ปีอยู่ก่อนวันเริ่มข้อมูล');
 const copyAmounts=input.copyAmounts!==false;
 const requestedPbMode=['full','structure','none'].includes(input.promoBreakdownMode)?input.promoBreakdownMode:'full';
 const promoBreakdownMode=(!copyAmounts&&requestedPbMode==='full')?'structure':requestedPbMode;
 const includeProjects=input.includeProjects!==false;
 return db.wfTransaction(async tx=>{
  const q=query(tx,db.sql);
  const localScopes=[];
  for(const u of new Set([user,require('./business-identity').actorPerspective(user)])){
   localScopes.push(await require('./visible-scope').getVisibleScope(u,q,{includePositions:true}));
  }
  user={...user,budgetRecordScopes:[...(user.budgetRecordScopes||[]),...localScopes]};
  const {hasPermission}=require('./secondary-budget-report-access'),perspective=require('./business-identity').actorPerspective;
  const requirePermission=key=>{if(!hasPermission(user,key)||user.isImpersonating&&!hasPermission(perspective(user),key))throw bad('ไม่มีสิทธิ์ดำเนินการขั้นนี้',403);};
  requirePermission('budget.plan.create');
  const source=await load(q,sourceId,false,false);
  if(year(source.PeriodYear)<Number(businessDate.slice(0,4)))throw bad('แผนอยู่ก่อนวันเริ่มข้อมูล',404);
  if(!canRead(user,source))throw bad('ไม่มีสิทธิ์ในแผนนี้',403);
  const sourceBe=year(source.PeriodYear)+543;
  const targetChannel=String(input.channel||source.Channel||'ทั่วไป');
  const targetBranch=input.branchPositionCode!=null&&String(input.branchPositionCode).trim()!==''?text(input.branchPositionCode,30,true):(source.BranchPositionCode||null);
  if(!targetBranch)throw bad('กรุณาเลือกสายงานเจ้าของแผน');
  if(!/^[A-Za-z0-9_-]+$/.test(targetBranch))throw bad('รหัสสายงานไม่ถูกต้อง');
  if(!require('./budget-record-scope').branchVisible(user.budgetRecordScopes,targetBranch))throw bad('สายงานเจ้าของแผนอยู่นอกสิทธิ์',403);
  const branch=(await q('SELECT PositionCode FROM wf.OrgPosition WITH(HOLDLOCK) WHERE PositionCode=@branch AND IsActive=1',{branch:{type:db.sql.VarChar(30),value:targetBranch}})).recordset;
  if(!branch?.length)throw bad('สายงานเจ้าของแผนไม่มีอยู่หรือปิดใช้งานแล้ว');
  const found=(await q('SELECT PlanId FROM wf.BudgetPlan WITH(UPDLOCK,HOLDLOCK) WHERE CASE WHEN PeriodYear>=2400 THEN PeriodYear-543 ELSE PeriodYear END=@year AND Channel=@channel AND BranchPositionCode=@branch',{year:{type:db.sql.Int,value:targetCe},channel:{type:db.sql.NVarChar(30),value:targetChannel},branch:{type:db.sql.VarChar(30),value:targetBranch}})).recordset;
  if(found?.length)throw bad('มีแผนของสายงาน ปี และช่องทางนี้แล้ว (รวมร่างที่ลบหรือยกเลิก)',409);
  const targetTitle=input.title&&String(input.title).trim()?text(input.title,200,true):replaceYearInTitle(source.Title,sourceBe,targetBe,'แผนงบประมาณประจำปี พ.ศ. '+targetBe);
  const targetNote=input.note!==undefined?text(input.note,500):text(source.Note,500);
  const reasonText=text(input.reason||`คัดลอกแผนจากแผน #${source.PlanId} (ปี พ.ศ. ${sourceBe}) ไปยังปี พ.ศ. ${targetBe}`,500,true);
  const allocations=(source.allocations||[]).map(a=>({
   region:a.Region,
   amount:copyAmounts?Number(a.Amount||0):0,
  }));
  const srcDoc=source.document||{version:1,projects:[]};
  let resolvedSigners=null;
  let annualBudget;
  if(srcDoc.annualBudget?.sections?.length){
   resolvedSigners=await resolveAnnualSignersFull(q);
   const srcSigners=srcDoc.annualBudget.signers||{};
   const buildSigner=(slot,defaultRoleLabel)=>{
    const prev=srcSigners[slot]||{};
    const resolved=resolvedSigners[slot];
    if(resolved&&String(resolved.holderName||'').trim()){
     return {
      roleLabel:prev.roleLabel||defaultRoleLabel,
      name:resolved.holderName,
      title:formatResolvedPositionTitle(resolved,prev.title||''),
     };
    }
    return {
     roleLabel:prev.roleLabel||defaultRoleLabel,
     name:prev.name||'',
     title:prev.title||'',
    };
   };
   annualBudget={
    signers:{
     requester:buildSigner('requester','ผู้ขอพิจารณาอนุมัติ'),
     approver:buildSigner('approver','ผู้อนุมัติ กรรมการบริหารฝ่ายขาย'),
     acknowledger:buildSigner('acknowledger','รับทราบ กรรมการบริหารบัญชีและการเงิน'),
    },
    sections:srcDoc.annualBudget.sections.map(sec=>{
     const nextTitle=sec.key==='calendar_newyear'
      ?(String(sec.title||'').includes(`พ.ศ. ${sourceBe+1}`)
        ?String(sec.title).split(`พ.ศ. ${sourceBe+1}`).join(`พ.ศ. ${targetBe+1}`)
        :String(sec.title||'').replace(/พ\.ศ\.\s*\d{4}/g,`พ.ศ. ${targetBe+1}`))
      :sec.title;
     return {
      sectionNo:sec.sectionNo,
      key:sec.key,
      title:nextTitle,
      supervisor:sec.supervisor??'',
      note:sec.note??'',
      monthlyLimit:sec.monthlyLimit??null,
      months:sec.months??null,
      prevYearAmount:Number(sec.amount||0),
      amount:copyAmounts?Number(sec.amount||0):0,
     };
    }),
   };
  }
  let promoBreakdown;
  if(promoBreakdownMode!=='none'&&srcDoc.promoBreakdown){
   promoBreakdown=promoBreakdownMode==='structure'
    ?zeroPromoBreakdownStructure(srcDoc.promoBreakdown,allocations)
    :JSON.parse(JSON.stringify(srcDoc.promoBreakdown));
  }
  const hasProjects=includeProjects&&Array.isArray(srcDoc.projects)&&srcDoc.projects.length>0;
  const projects=hasProjects
   ?srcDoc.projects.map(p=>({
     ...p,
     validFrom:shiftDateYear(p.validFrom,targetCe),
     validTo:shiftDateYear(p.validTo,targetCe),
     budgetAmount:copyAmounts?Number(p.budgetAmount||0):0,
    }))
   :[];
  const lines=(hasProjects||(includeProjects&&Array.isArray(source.lines)&&source.lines.length>0&&!(srcDoc.projects||[]).length))
   ?(source.lines||[]).map(l=>({
     projectKey:hasProjects?(l.ProjectKey||null):null,
     region:l.Region,
     category:l.Category,
     itemName:l.ItemName,
     amount:copyAmounts?Number(l.Amount||0):0,
     quantity:l.Quantity==null?null:(copyAmounts?Number(l.Quantity):0),
     unitPrice:l.UnitPrice==null?null:(copyAmounts?Number(l.UnitPrice):0),
     note:l.Note||'',
    }))
   :[];
  const clonedDoc={
   version:1,
   projects,
   ...(annualBudget?{annualBudget}:{}),
   ...(promoBreakdown?{promoBreakdown}:{}),
  };
  const body=validate({
   periodYear:targetBe,
   channel:targetChannel,
   branchPositionCode:targetBranch,
   title:targetTitle,
   note:targetNote,
   assignedReviewerId:annualBudget?(resolvedSigners?.reviewerId||null):null,
   assignedApproverId:annualBudget?(resolvedSigners?.approverId||null):null,
   document:clonedDoc,
   lines,
   allocations,
  });
  const newId=(await q(`INSERT INTO wf.BudgetPlan(PeriodYear,Channel,BranchPositionCode,Title,Status,PreparedBy,PreparedActorId,Note) OUTPUT INSERTED.PlanId VALUES(@periodYear,@channel,@branchPositionCode,@title,'DRAFT',@preparedBy,@preparedActorId,@note)`,params(db.sql,{periodYear:body.periodYear,channel:body.channel,branchPositionCode:body.branchPositionCode,title:body.title,note:body.note,preparedBy:ids.effective,preparedActorId:ids.actor}))).recordset[0].PlanId;
  const values=params(db.sql,{id:newId,title:body.title,note:body.note,periodYear:body.periodYear,channel:body.channel,branchPositionCode:body.branchPositionCode,reviewer:body.assignedReviewerId,approver:body.assignedApproverId,document:JSON.stringify(body.document)});
  await q(`UPDATE wf.BudgetPlan SET PeriodYear=@periodYear,Channel=@channel,BranchPositionCode=@branchPositionCode,Title=@title,Note=@note,DocumentJson=@document,AssignedReviewerId=@reviewer,AssignedApproverId=@approver,Status='DRAFT',ReviewedBy=NULL,ReviewedActorId=NULL,ReviewedAt=NULL,ApprovedBy=NULL,ApprovedActorId=NULL,ApprovedAt=NULL,RejectNote=NULL,EditVersion=EditVersion+1,UpdatedAt=GETUTCDATE() WHERE PlanId=@id`,values);
  for(const a of body.allocations)await q('INSERT INTO wf.PromotionBudgetAllocation(PlanId,Region,Amount) VALUES(@id,@region,@amount)',params(db.sql,{id:newId,...a}));
  for(const l of body.lines)await q(`INSERT INTO wf.PromotionBudgetLine(PlanId,SortOrder,Region,Category,ItemName,Quantity,UnitPrice,Amount,Note,ProjectKey) VALUES(@id,@sortOrder,@region,@category,@itemName,@quantity,@unitPrice,@amount,@note,@projectKey)`,params(db.sql,{id:newId,...l}));
  const after=await load(q,newId,false,false);
  await require('./policy-contract').logChangeEvent(tx,{
   entityType:'PROMOTION_BUDGET',
   entityId:newId,
   action:'CLONE',
   beforeJson:{
    clonedFromPlanId:source.PlanId,
    clonedFromPeriodYear:sourceBe,
    clonedFromBranchPositionCode:source.BranchPositionCode,
    clonedFromStatus:source.Status,
    options:{copyAmounts,promoBreakdownMode,includeProjects},
   },
   afterJson:after,
   reasonCode:'BUDGET_CLONE',
   reasonText,
   userId:ids.effective,
   ipAddress:ip,
  });
  return {...after,clonedFromPlanId:source.PlanId};
 },{isolationLevel:db.sql.ISOLATION_LEVEL.SERIALIZABLE});
}

module.exports={year,validate,load,query,write,clonePlan,savePromoBreakdown,canRead,bad,resolveAnnualSignersFull,formatResolvedPositionTitle,shiftDateYear,replaceYearInTitle,zeroPromoBreakdownStructure};
