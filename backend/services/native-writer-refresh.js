'use strict';
const {UAT,PRODUCTION}=require('./native-document-target');
const {payload,DECOUPLED_MODULE_HASH}=require('./native-writer-release');
const hooks=require('./coupon-bridge-hooks'),{EXPECTED}=require('./initial-invoice-metadata');
function copiedApproval({database,sourceRevision,contract,release,bridge,audit,native116,expectedDirect,expectedBridge}){
 const bridgeMode=audit?.bridgeEnabled===true;
 const direct=audit?.native116Policy?.enabled===true;
 if(!audit||typeof audit.bridgeEnabled!=='boolean'||(expectedBridge!==undefined&&expectedBridge!==bridgeMode)
  ||(audit.native116Policy&&typeof audit.native116Policy.enabled!=='boolean')
  ||(expectedDirect!==undefined&&expectedDirect!==direct)||(direct&&!bridgeMode))throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
 const expectedModuleHash=direct?require('./native-116-direct-hooks').moduleHash:bridgeMode?hooks.moduleHash:DECOUPLED_MODULE_HASH;
 if(database!==UAT||!contract||!release||Number(contract.IsEnabled)!==1||contract.MetadataHash!==EXPECTED
  ||release.Action!=='ENABLE'||release.DatabaseName!==PRODUCTION||release.ServerName!=='R740-SRV\\SQL2008'
  ||release.ModulesHash!==expectedModuleHash
  ||contract.ApprovedById!==release.ApprovedById||contract.ApprovedActorId!==release.ActorId
  ||!/^[a-f0-9-]{36}$/i.test(String(release.ReleaseId||''))||audit?.sourceRevision!==sourceRevision
  ||audit?.writerEnabled!==true)throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
 if(bridgeMode){
  if(!bridge||Number(bridge.Enabled)!==1||bridge.ModulesHash!==expectedModuleHash)throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
  if(direct&&(!native116||Number(native116.Enabled)!==1||native116.ModulesHash!==expectedModuleHash||Number(native116.HooksReady)!==1||native116.ProgramName!==audit.native116Policy.programName
   ||String(native116.LoginSidHex||'').toLowerCase()!==audit.native116Policy.loginSidHex
   ||Number(native116.ApprovedById)!==Number(release.ApprovedById)))throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
  if(!direct&&Number(native116?.Enabled)===1)throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
 }else{
  if(Number(bridge?.Enabled||0)!==0||Number(native116?.Enabled||0)!==0)throw Error('NATIVE_REFRESH_APPROVAL_UNAVAILABLE');
 }
 const p=payload({database,sourceRevision,action:'ENABLE',approverId:Number(release.ApprovedById),actorId:Number(release.ActorId),
  reason:'UAT restore rebind of copied approved Production release; current source and native metadata reverified',
  bridgeEnabled:bridgeMode,directNative116:direct,...(direct?{nativeProgramName:native116.ProgramName,nativeLoginSidHex:native116.LoginSidHex}: {})});
 return {...p,refreshParentReleaseId:release.ReleaseId};
}
module.exports={copiedApproval};
