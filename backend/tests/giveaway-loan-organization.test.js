'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const {counterpartyScopes,requireCounterparty,requireSuperiorOverride}=require('../services/giveaway-loan-organization');
const users={1:'A-SALE',2:'A-SALE',3:'B-SALE',4:'PROMO-STAFF',10:'A-MGR',20:'B-MGR'};
const eligibleLoanUsers=[1,2,3,4,10,20];
const q=async(text,inputs={})=>{
 const p=Object.fromEntries(Object.entries(inputs).map(([k,v])=>[k,v?.value??v]));
 if(text.includes('SELECT DISTINCT u.Id'))return {recordset:eligibleLoanUsers.map(Id=>({Id}))};
 if(text.includes('SELECT Id, EmpId, PositionCode'))return {recordset:[{Id:p.id,PositionCode:users[p.id],EmpId:null}]};
 if(text.includes('SELECT PositionCode,ReportsTo,RecordScope'))return {recordset:[{PositionCode:p.pos,ReportsTo:p.pos.endsWith('SALE')?p.pos.replace('SALE','MGR'):null,RecordScope:'ORG',IsActive:1}]};
 if(text.includes(';WITH tree AS'))return {recordset:(Number(p.id)===10?[10,1,2]:Number(p.id)===20?[20,3]:[p.id]).map(Id=>({Id}))};
 if(text.includes('fn_IsOrganizationSuperior'))return {recordset:[{Allowed:Number(p.supervisor)===10&&[1,2].includes(Number(p.employee))?1:0}]};
 throw Error('Unexpected QA SQL');
};
test('unified cross-branch loan directory admits all active Sale, Promo, Counter, Manager, Approver, C_LEVEL, Admin users',async()=>{
 const sales={sub:1,role:'SALES'};
 assert.deepEqual((await counterpartyScopes(q,sales))[0].userIds,eligibleLoanUsers);
 await requireCounterparty(q,sales,2);
 await requireCounterparty(q,sales,3);
 await requireCounterparty(q,sales,4);
 // Inactive/non-eligible user outside directory is rejected
 await assert.rejects(requireCounterparty(q,sales,999),{code:'QUOTA_LOAN_COUNTERPARTY_OUTSIDE_BRANCH'});
});
test('Access As dual-identity check denies cross-branch trade if actual actor is not eligible',async()=>{
 const ineligibleActor={sub:1,role:'SALES',actorSub:555,actorRole:'WAREHOUSE',actorRoles:['WAREHOUSE'],isImpersonating:true};
 await assert.rejects(requireCounterparty(q,ineligibleActor,3),{code:'QUOTA_LOAN_COUNTERPARTY_OUTSIDE_BRANCH'});
});
test('lender consent stays personal, while a manager override must be above both quota owners',async()=>{
 await requireSuperiorOverride(q,{sub:1,role:'SALES'},1,2);
 await requireSuperiorOverride(q,{sub:10,role:'MANAGER'},1,2);
 await assert.rejects(requireSuperiorOverride(q,{sub:10,role:'MANAGER'},1,3),{code:'QUOTA_LOAN_APPROVER_OUTSIDE_CHAIN'});
 await requireSuperiorOverride(q,{sub:99,role:'ADMIN'},1,3);
});
