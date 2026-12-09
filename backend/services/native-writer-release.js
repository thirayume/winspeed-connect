'use strict';
// Builds a credential-free, exact-source release plan for the official R740 wrapper.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const metadata=require('./native-document-metadata.json'),hooks=require('./coupon-bridge-hooks');
const digest=s=>crypto.createHash('sha256').update(s.replace(/\r\n/g,'\n')).digest('hex');
const DECOUPLED_MODULE_HASH=digest('NATIVE-DOCUMENTS-v3-DECOUPLED-ZERO-DBO-TRIGGERS-v1');
const ORIGINAL_DISABLED_HOOKS=new Map([
 ['wfcoupon|wf_couponnativeconsume','b887f2aab239cdf782873d1e2a22e2a04b400a23ab58a0ea14e18c73e86722c8'],
 ['wfcoupon|wf_couponreservationguard','c95bfc8d7e1737d0797020957d906d464f59acf4534248d2846f3864e5827026'],
 ['wfredemtionhd|wf_couponnativeeditheadhook','0229ce490f7812512f1e35217b2f2a23c7bb0fbaabe7f32fa8aff4f366444c55'],
 ['wfredemtiondt|wf_couponnativeeditdetailhook','e56dc96b1272d8f1a4445a3e8b9adf097ac18ff048753bee001696d94c12f127'],
]);
function literal(source,prefix){
 let n=source.indexOf("EXEC(N'"+prefix);if(n<0)throw Error('NATIVE_BASELINE_SOURCE_MISSING');n+=7;let out='';
 for(;n<source.length;n++){if(source[n]!=="'"){out+=source[n];continue;}if(source[n+1]==="'"){out+="'";n++;}else return out;}
 throw Error('NATIVE_BASELINE_LITERAL_INVALID');
}
function originals(){
 const root=path.join(__dirname,'../migrations');
 const values=[
  literal(fs.readFileSync(path.join(root,'230_coupon_native_consume.sql'),'utf8'),'CREATE TRIGGER dbo.WF_CouponNativeConsume'),
  literal(fs.readFileSync(path.join(root,'224_coupon_guard_durable_evidence.sql'),'utf8'),'ALTER TRIGGER dbo.WF_CouponReservationGuard'),
 ];
 const source=fs.readFileSync(path.join(root,'234_coupon_native_edit_hooks.sql'),'utf8').replace(/\r\n/g,'\n');
 for(const name of ['WF_CouponNativeEditHeadHook','WF_CouponNativeEditDetailHook']){
  const start=source.indexOf('CREATE TRIGGER dbo.'+name),end=source.indexOf('\nGO',start);
  if(start<0||end<0)throw Error('NATIVE_BASELINE_SOURCE_MISSING');values.push(source.slice(start,end));
 }
 return hooks.definitions.map((h,i)=>{
  const expectedHash=ORIGINAL_DISABLED_HOOKS.get(h.table.toLowerCase()+'|'+h.name.toLowerCase());
  let text=values[i].replace(/^ALTER TRIGGER /,'CREATE TRIGGER ').replace(/\r\n/g,'\n');
  text=['','\n','\n\n'].flatMap(p=>[text,text.trimEnd(),text.trimEnd()+'\n',text.trimEnd()+'\n\n'].map(t=>p+t)).find(v=>digest(v)===expectedHash);
  if(!text)throw Error('NATIVE_BASELINE_BYTES_MISMATCH_'+h.name);
  return {...h,sql:text.replace(/CREATE TRIGGER /,'ALTER TRIGGER '),disabled:1};
 });
}
function payload({database,action='ENABLE',approverId,actorId,reason,sourceRevision,bridgeEnabled,directNative116=false,nativeProgramName='Prosoft WINSpeed',nativeLoginSidHex}){
 if(!['dbwins_worldfert9','dbwins_worldfert9_uat','dbwins_worldfert9_uat_v3'].includes(database))throw Error('NATIVE_RELEASE_TARGET_INVALID');
 if(!['ENABLE','DISABLE'].includes(action)||![approverId,actorId].every(n=>Number.isSafeInteger(n)&&n>0)
  ||typeof reason!=='string'||reason.trim().length<20||reason.length>500||!/^([a-f0-9]{40}|QA-WORKTREE)$/.test(sourceRevision||''))throw Error('NATIVE_RELEASE_APPROVAL_REQUIRED');
 if(sourceRevision==='QA-WORKTREE'&&database!=='dbwins_worldfert9_uat_v3')throw Error('NATIVE_RELEASE_REVISION_REQUIRED');
 if(typeof directNative116!=='boolean'||(directNative116&&(typeof nativeProgramName!=='string'||!nativeProgramName.trim()||nativeProgramName.length>128
  ||/[\u0000-\u001f]/.test(nativeProgramName)||!/^0x(?:[a-f0-9]{2}){1,85}$/i.test(nativeLoginSidHex||''))))throw Error('NATIVE_RELEASE_NATIVE_POLICY_REQUIRED');
 if(directNative116&&bridgeEnabled===false)throw Error('NATIVE_RELEASE_BRIDGE_REQUIRED_FOR_DIRECT');
 const useBridge=directNative116?true:bridgeEnabled===true;
 const dir=path.join(__dirname,'../migrations'),pattern=useBridge?/^(26[3-9]|27[0-7]|281|28[3-9])_.*\.sql$/:/^(26[3-9]|27[0-7]|281|28[3-9]|310)_.*\.sql$/;
 const files=fs.readdirSync(dir).filter(f=>pattern.test(f)).sort();
 if(files.length!==(useBridge?23:24))throw Error('NATIVE_RELEASE_MIGRATIONS_MISSING');
 const migrations=files.map(file=>({file,hash:crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,file))).digest('hex')}));
 const reader=fs.readFileSync(path.join(dir,'286_native_116_metadata_scope.sql'),'utf8');
 const start=reader.indexOf('ALTER PROCEDURE'),readerSql=reader.slice(start,reader.indexOf('\nGO',start));
 const native116={enabled:directNative116,...(directNative116?{programName:nativeProgramName.trim(),loginSidHex:nativeLoginSidHex.toLowerCase()}: {})};
 const protocol=directNative116?require('./native-116-direct-hooks'):useBridge?hooks:null;
 const moduleHash=protocol?protocol.moduleHash:DECOUPLED_MODULE_HASH;
 const expected=protocol?protocol.expectedTriggers(metadata.triggers):metadata.triggers;
 const originalHooks=useBridge?originals():[];
 const orders=protocol?.orders||[];
 const sourceHash=digest(JSON.stringify({migrations,baseline:metadata.triggers,expected,module:moduleHash,bridgeEnabled:useBridge,native116,orders}));
 return {server:'R740-SRV\\SQL2008',database,action,approverId,actorId,reason:reason.trim(),sourceRevision,sourceHash,
  policy:'NATIVE-DOCUMENTS-v3',metadataHash:require('./initial-invoice-metadata').EXPECTED,moduleHash,bridgeEnabled:useBridge,
  migrations,baseline:metadata.triggers,expected,hooks:protocol?protocol.definitions:[],originalHooks,native116,orders,
  priorExpected:directNative116?hooks.expectedTriggers(metadata.triggers):null,priorModuleHash:directNative116?hooks.moduleHash:null,
  priorDirectExpected:directNative116?protocol.previous.expectedTriggers(metadata.triggers):null,priorDirectModuleHash:directNative116?protocol.previous.moduleHash:null,
  readerSql,
  metadataQuery:"SELECT OBJECT_NAME(t.parent_id) AS TableName,t.name,t.is_disabled,m.definition,CONVERT(int,OBJECTPROPERTY(t.object_id,'ExecIsFirstDeleteTrigger')) FirstDelete,CONVERT(int,OBJECTPROPERTY(t.object_id,'ExecIsLastInsertTrigger')) LastInsert,CONVERT(int,OBJECTPROPERTY(t.object_id,'ExecIsFirstUpdateTrigger')) FirstUpdate FROM sys.triggers t LEFT JOIN sys.sql_modules m ON m.object_id=t.object_id WHERE t.parent_id IN("+metadata.tables.map(t=>"OBJECT_ID('dbo."+t+"')").join(',')+') ORDER BY OBJECT_NAME(t.parent_id),t.name'};
}
module.exports={payload,originals,digest,DECOUPLED_MODULE_HASH};
