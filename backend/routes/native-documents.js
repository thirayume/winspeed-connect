'use strict';
const router=require('express').Router();
const {requireAuth}=require('../middleware/auth');
const {nativeDocument,httpError}=require('../services/native-document-service');
const {isManagerOrAbove,readApprovalEscalationSettings,canApproveTier}=require('../services/approval-authority');
router.use(requireAuth);
router.use((_req,res,next)=>{res.set('Cache-Control','no-store');next();});
router.get('/native116/queue',async(req,res)=>{
 try{res.json(await require('../services/native-116-recovery').native116Recovery({operation:'queue',user:req.user}));}
 catch(e){const r=httpError(e);res.status(r.status).json({...r,message:r.code});}
});
for(const operation of ['inspect','restore'])router.post('/native116/'+operation,async(req,res)=>{
 try{res.json(await require('../services/native-116-recovery').native116Recovery({operation,user:req.user,
  stageId:req.body?.stageId,fingerprint:req.body?.fingerprint,reason:req.body?.reason}));}
 catch(e){const r=httpError(e);res.status(r.status).json({...r,message:r.code});}
});
router.get('/bridge/queue',async(req,res)=>{
 try{res.json(await require('../services/coupon-bridge-service').bridgeOperation({operation:'queue',user:req.user}));}
 catch(e){const r=require('../services/coupon-bridge-service').httpError(e);res.status(r.status).json({...r,message:r.code});}
});
for(const operation of ['inspect','publish','adopt','release','withdraw','recover'])router.post('/bridge/'+operation,async(req,res)=>{
 try{
  const body=req.body||{};
  res.json(await require('../services/coupon-bridge-service').bridgeOperation({operation,user:req.user,nativeId:body.nativeId,docuNo:body.docuNo,custId:body.custId,
   requestId:body.requestId,permitId:body.permitId,operationType:body.operationType,lines:body.lines,data:body.data,fingerprint:body.fingerprint,reason:body.reason}));
 }catch(e){const r=require('../services/coupon-bridge-service').httpError(e);res.status(r.status).json({...r,message:r.code});}
});
router.get('/credit-requests',async(req,res)=>{
 try{
  if(!isManagerOrAbove(req.user)){
   return res.status(403).json({
    status:403,
    code:'ND_ACTOR_FORBIDDEN',
    message:'การดูและอนุมัติคำขอเกินวงเงินเครดิตสงวนสิทธิ์เฉพาะ MANAGER, C_LEVEL หรือ ADMIN เท่านั้น',
   });
  }
  const rows=await require('../services/native-document-context').listCreditRequests(req.user);
  const esc=await readApprovalEscalationSettings();
  const dataWindow=await require('../services/global-data-window-store').readGlobalDataWindow();
  const {checkCustomerCreditAndAging}=require('../services/credit-service');
  const db=require('../db');
  const readQ=typeof db.wfReadQuery==='function'?db.wfReadQuery:db.wfQuery;
  const fmt=v=>Number(v).toLocaleString('th-TH',{minimumFractionDigits:2,maximumFractionDigits:2});
  const enriched=[];
  for(const row of (rows||[])){
   let overLimitAmount=Number(row.overLimitAmount??row.creditExcessAmount??NaN);
   if(!Number.isFinite(overLimitAmount)&&esc.creditManagerMaxOverLimitAmt>0&&row.soid!=null){
    try{
     const soRes=await readQ(
      `SELECT TOP 1 CustID AS custId, NetAmnt AS net FROM dbo.SOHD WITH (NOLOCK) WHERE SOID = @soid AND DocuType = 103 AND DocuDate >= @globalStartDate`,
      {soid:{type:db.sql.Int,value:Number(row.soid)},globalStartDate:{type:db.sql.Date,value:dataWindow.businessDate}}
     );
     const soRow=soRes?.recordset?.[0];
     if(soRow?.custId!=null){
      const summary=await checkCustomerCreditAndAging(String(soRow.custId),Number(row.amount??soRow.net??0));
      overLimitAmount=Number(summary?.creditExcessAmount??0);
     }
    }catch(_){
     overLimitAmount=0;
    }
   }
   if(!Number.isFinite(overLimitAmount)||overLimitAmount<0)overLimitAmount=0;
   const needsExecutive=esc.creditManagerMaxOverLimitAmt>0&&overLimitAmount>esc.creditManagerMaxOverLimitAmt;
   const approvalTier=needsExecutive?'EXECUTIVE':'MANAGER';
   const requiredPositions=needsExecutive?esc.executivePositions.join(','):null;
   const canApprove=canApproveTier(req.user,approvalTier,esc.executivePositions);
   const blockReason=canApprove
    ?null
    :(needsExecutive
     ?`ยอดเกินวงเงินเครดิต (${fmt(overLimitAmount)} บาท) เกินสิทธิ์ผู้อนุมัติระดับผู้จัดการ (${fmt(esc.creditManagerMaxOverLimitAmt)} บาท) ต้องได้รับอนุมัติจากผู้บริหาร (${esc.executivePositions.join(', ')}) หรือ ADMIN`
     :'ต้องเป็น MANAGER, C_LEVEL หรือ ADMIN เท่านั้น');
   enriched.push({...row,overLimitAmount,approvalTier,requiredPositions,canApprove,blockReason});
  }
  res.json(enriched);
 }catch(e){const result=httpError(e);res.status(result.status).json({...result,message:e.publicMessage||result.code});}
});
router.get('/booking/:id',async(req,res)=>{
 try{res.json(await require('../services/native-document-context').inspectBooking({soid:req.params.id,user:req.user,couponNo:req.query.couponNo||''}));}
 catch(e){const result=httpError(e);res.status(result.status).json({...result,message:result.code});}
});
for(const operation of ['preview','request','approve','reject','cancel','apply']){
 router.post('/:type/:sourceId/'+operation,async(req,res)=>{
  try{
   const result=await nativeDocument({operation,type:Number(req.params.type),sourceId:req.params.sourceId,user:req.user,
    requestId:req.body?.requestId,fingerprint:req.body?.fingerprint,reason:req.body?.reason,lines:req.body?.lines,data:req.body?.data});
   if(operation==='apply'&&!result.replayed)require('../services/socket').broadcast('so_updated',{
    action:'native_document_applied',docuType:result.docuType,nativeId:result.nativeId});
   res.json(result);
  }catch(e){const result=httpError(e);res.status(result.status).json({...result,message:e.publicMessage||result.code});}
 });
}
module.exports=router;
