'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),h=require('./helpers/route-harness.cjs');
h.installDbStub(()=>[]);
const s=require('../services/invoice-register-report');
const window=async()=>({businessDate:'2026-01-01'});
const row=(extra={})=>({SOInvID:1,ListNo:1,DocuType:107,Sign:1,DocuNo:'J69-QA',DocuDate:'2026-11-01',CustCode:'0001',GoodCode:'0002',QtyTon:1,LineGross:100,NetAmnt:100,VATAmnt:0,BillDiscAmnt:0,...extra});
test('full and partial discounts allocate only once and preserve header totals including cents',()=>{
 for(const total of [0,70.01,100]){
  const a=s.normalize([row({ListNo:1,LineGross:50,NetAmnt:total,BillDiscAmnt:100-total}),row({ListNo:2,LineGross:50,NetAmnt:total,BillDiscAmnt:100-total})]);
  assert.equal(Math.round(a.reduce((n,r)=>n+r.Amount,0)*100),Math.round(total*100));
  assert.equal(Math.round(a.reduce((n,r)=>n+r.BillDiscount,0)*100),Math.round((100-total)*100));
 }
});
test('credit/return is deducted once and debit/cash included; monetary credit does not invent returned tons',()=>{
 const r=s.normalize([row(),row({SOInvID:2,DocuType:109,Sign:-1,ReturnType:'C',NetAmnt:10}),row({SOInvID:3,DocuType:109,Sign:-1,ReturnType:'G',NetAmnt:20,QtyTon:.2}),row({SOInvID:4,DocuType:110,NetAmnt:5}),row({SOInvID:5,DocuType:108,NetAmnt:10})]);
 assert.equal(r.reduce((n,x)=>n+x.Amount,0),85);assert.equal(r[1].QtyTon,0);assert.equal(r[2].QtyTon,-.2);assert.equal(r[3].QtyTon,0);
 assert.throws(()=>s.normalize([row({DocuType:202})]),/UNSUPPORTED/);
 assert.throws(()=>s.normalize([row({Sign:-1})]),/ทิศทาง/);
});
test('strict filters reject invalid dates, reversed range, unsupported books; keep exact identifiers',()=>{
 for(const p of [{from:'2026-02-30'},{from:'2026-02-02',to:'2026-01-01'},{book:'K'}])assert.throws(()=>s.filters(p));
 assert.equal(s.filters({custCode:'00001'}).custCode,'00001');
});
test('two slips per invoice line enrich references without multiplying sales or looking up source IDs as document numbers',async()=>{
 const calls=[];
 const queryFn=async(text,inputs)=>{
  calls.push({text,inputs});
  if(text.includes('WITH headers')){assert.match(text,/h\.DocuType IN \(107\)/);assert.match(text,/h\.DocuDate>=@globalStartDate/);assert.match(text,/h\.DocuDate<DATEADD\(day,1,@to\)/);return {recordset:[row()]};}
  if(text.includes('ICCostDetail'))return {recordset:[{SOInvID:1,ListNo:1,StockLineCount:2,CostedStockCount:2,CostAmount:40}]};
  if(text.includes('FROM dbo.WFRedemtionDT'))return {recordset:[{SOInvID:1,SOListNo:1,CouponID:7,CouponNo:'C-QA',SlipNo:'QA-1',SlipDate:'2026-11-01',CarLicense:'QA-TRUCK'},{SOInvID:1,SOListNo:1,CouponID:7,CouponNo:'C-QA',SlipNo:'QA-2',SlipDate:'2026-11-01',CarLicense:'QA-TRUCK'}]};
  assert.match(text,/CASE WHEN b\.DocuDate>=@globalStartDate THEN b\.DocuNo END/);
  return {recordset:[{CouponID:7,BookingNo:'QA-103',BookingDate:'2026-11-01',SaleNo:'QA-104',SaleDate:'2026-11-01'}]};
 };
 const result=await s.run('daily-invoice',{from:'2026-11-01',to:'2026-11-01',plate:'QA-TRUCK'},{queryFn,readGlobalDataWindow:window});
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].Amount,100);assert.equal(result.rows[0].CostAmount,40);assert.equal(result.rows[0].GrossProfit,60);assert.match(result.rows[0].SlipRefs,/QA-1.*QA-2/);assert.equal(result.rows[0].TraceState,'MATCHED');assert.equal(calls.length,4);
});
test('missing or partly posted stock cost stays unknown instead of generating fictitious profit',async()=>{
 for(const costing of [[],[{SOInvID:1,ListNo:1,StockLineCount:2,CostedStockCount:1,CostAmount:40}]]){
  const result=await s.run('daily-invoice',{}, {readGlobalDataWindow:window,queryFn:async text=>({recordset:text.includes('WITH headers')?[row()]:text.includes('ICCostDetail')?costing:[]})});
  assert.equal(result.rows[0].CostAmount,null);assert.equal(result.rows[0].GrossProfit,null);assert.equal(result.meta.costPendingCount,1);
  assert.ok(result.columns.filter(c=>['CostAmount','GrossProfit'].includes(c.key)).every(c=>!c.aggregation));
 }
});
test('adjustments follow their own document date and product filtering happens after bill discount allocation',async()=>{
 const result=await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',goodCode:'0002'},{readGlobalDataWindow:window,queryFn:async(text,inputs)=>{
  assert.match(text,/107,108,109,110/);assert.equal(inputs.from.value,'2026-11-01');
  return {recordset:[row({NetAmnt:90,LineGross:50}),row({ListNo:2,GoodCode:'other',NetAmnt:90,LineGross:50})]};
 }});
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].Amount,45);assert.equal(result.meta.dateBasis,'DOCUMENT_DATE');
});
test('preview cap counts documents and export expands the scope without dropping a multiline document',async()=>{
 const fixture=Array.from({length:10001},(_,i)=>row({SOInvID:i+1,DocuType:108,DocuNo:'QA-'+i}));
 fixture.splice(1,0,row({SOInvID:1,ListNo:2,DocuType:108,LineGross:100,DocuNo:'QA-0'}));
 const queryFn=async(text,inputs)=>{assert.match(text,/TOP \(@maxDocumentsPlusOne\)/);assert.ok([10001,50001].includes(inputs.maxDocumentsPlusOne.value));return {recordset:fixture};};
 const preview=await s.run('net-sales-detail',{}, {queryFn,readGlobalDataWindow:window});
 assert.equal(preview.meta.voucherCount,10000);assert.equal(preview.meta.isTruncated,true);assert.equal(preview.rows.filter(r=>r.SOInvID===1).length,2);
 const exported=await s.run('net-sales-detail',{exportAll:'true'},{queryFn,readGlobalDataWindow:window});
 assert.equal(exported.meta.voucherCount,10001);assert.equal(exported.meta.isTruncated,false);assert.equal(exported.rows.length,10002);
});
test('netColumns and dailyColumns omit code columns while keeping DocuNo/RefNo and computing per-ton adjustment details',async()=>{
 for(const cols of [s.netColumns,s.dailyColumns]){
  const keys=cols.map(c=>c.key);
  assert.equal(keys.includes('CustCode'),false);
  assert.equal(keys.includes('GoodCode'),false);
  assert.equal(keys.includes('EmpCode'),false);
  assert.equal(keys.includes('DocuNo'),true);
 }
 const netKeys=s.netColumns.map(c=>c.key);
 assert.equal(netKeys.includes('SalesName'),true);
 assert.equal(netKeys.includes('AmountPerTon'),true);
 assert.equal(netKeys.includes('CreditDocNo'),true);
 assert.equal(netKeys.includes('DebitDocNo'),true);
 assert.equal(netKeys.includes('CreditAmount'),false);
 assert.equal(netKeys.includes('DebitAmount'),false);
 assert.equal(netKeys.includes('RefNo'),true);
 const creditCol=s.netColumns.find(c=>c.key==='CreditDocNo');
 const debitCol=s.netColumns.find(c=>c.key==='DebitDocNo');
 assert.equal(creditCol.label,'ลดหนี้');assert.equal(creditCol.type,'identifier');assert.equal(creditCol.aggregation,undefined);
 assert.equal(debitCol.label,'เพิ่มหนี้');assert.equal(debitCol.type,'identifier');assert.equal(debitCol.aggregation,undefined);

 const rows=s.normalize([
  row({SOInvID:1,DocuNo:'J69-001',DocuType:107,Sign:1,QtyTon:10,PricePerTon:15000,NetAmnt:150000,SalesName:'สมชาย'}),
  row({SOInvID:2,DocuNo:'J69-002',DocuType:107,Sign:1,QtyTon:8,PricePerTon:15000,NetAmnt:120000,SalesName:'สมชาย'}),
  row({SOInvID:6,DocuNo:'N69-01629',SONo:'K69-01518',DocuType:107,Sign:1,QtyTon:5,PricePerTon:15000,NetAmnt:75000,SalesName:'สมชาย'}),
  row({SOInvID:3,DocuType:109,Sign:-1,ReturnType:'C',DocuNo:'CN69-001',RefSOID:1,RefNo:'J69-001',QtyTon:5,PricePerTon:500,NetAmnt:2500,SalesName:'สมชาย'}),
  row({SOInvID:4,DocuType:109,Sign:-1,ReturnType:'C',DocuNo:'CN69-002',RefSOID:1,RefNo:'J69-001',QtyTon:2,PricePerTon:500,NetAmnt:1000,SalesName:'สมชาย'}),
  row({SOInvID:5,DocuType:110,Sign:1,DocuNo:'DN69-001',RefSOID:1,RefNo:'J69-001',QtyTon:2,PricePerTon:300,NetAmnt:600,SalesName:'สมหญิง'}),
  row({SOInvID:7,DocuType:109,Sign:-1,ReturnType:'C',DocuNo:'CRK69-041',SONo:'K69-01518',RefNo:'K69-01518',QtyTon:1,PricePerTon:500,NetAmnt:500,SalesName:'สมชาย'}),
  row({SOInvID:8,DocuType:110,Sign:1,DocuNo:'DNK69-004',RefNo:'K69-01518',QtyTon:1,PricePerTon:300,NetAmnt:300,SalesName:'สมชาย'}),
 ]);
 assert.equal(rows[0].AmountPerTon,15000);
 assert.equal(rows[0].CreditDocNo,'CN69-001\nCN69-002');
 assert.equal(rows[0].DebitDocNo,'DN69-001');
 assert.equal(rows[1].CreditDocNo,'');
 assert.equal(rows[1].DebitDocNo,'');
 assert.equal(rows[2].CreditDocNo,'CRK69-041');
 assert.equal(rows[2].DebitDocNo,'DNK69-004');
 assert.equal(rows[3].CreditDocNo,'CN69-001');
 assert.equal(rows[3].DebitDocNo,'');
 assert.equal(rows[3].CreditRefNo,'J69-001');
 assert.equal(rows[3].CreditPerTon,500);
 assert.equal(rows[5].DebitDocNo,'DN69-001');
 assert.equal(rows[5].CreditDocNo,'');
 assert.equal(rows[5].DebitRefNo,'J69-001');
 assert.equal(rows[5].DebitPerTon,300);

 const filtered=await s.run('net-sales-detail',{custCode:'ร้านก',empCode:'สมชาย',goodCode:'สูตรพิเศษ'},{
  readGlobalDataWindow:window,
  queryFn:async(text,inputs)=>{
   assert.equal(inputs.custCode.value,'ร้านก');
   assert.equal(inputs.empCode.value,'สมชาย');
   assert.match(text,/adjDocs AS/i);
   assert.match(text,/FOR XML PATH\(''\),TYPE/i);
   assert.match(text,/AS CreditDocNo/i);
   assert.match(text,/AS DebitDocNo/i);
   return {recordset:[
    row({SOInvID:1,CustName:'ร้านก',SalesName:'สมชาย',GoodCode:'G1',GoodName:'ปุ๋ยสูตรพิเศษ',NetAmnt:100,LineGross:100}),
    row({SOInvID:2,CustName:'ร้านก',SalesName:'สมชาย',GoodCode:'G2',GoodName:'ปุ๋ยธรรมดา',NetAmnt:100,LineGross:100}),
   ]};
  },
 });
 assert.equal(filtered.rows.length,1);
 assert.equal(filtered.rows[0].GoodName,'ปุ๋ยสูตรพิเศษ');
 assert.equal(filtered.meta.salespersonName,'สมชาย');
});
test('goodGroupIds filter validates inputs, preserves bill-discount allocation, and populates selectedGoodGroupNames',async()=>{
 assert.deepEqual(s.filters({goodGroupIds:' 2, 1, 2, '}).goodGroupIds,['2','1']);
 assert.deepEqual(s.filters({goodGroupId:['3','1, 4']}).goodGroupIds,['3','1','4']);
 assert.deepEqual(s.filters({goodGroupIds:'01,1'}).goodGroupIds,['1']);
 assert.deepEqual(s.filters({}).goodGroupIds,[]);
 for(const bad of ['0','-1','abc','1.5','1,abc',Array.from({length:51},(_,i)=>i+1).join(',')]){
  assert.throws(()=>s.filters({goodGroupIds:bad}),err=>err.status===400&&/กลุ่มสินค้าไม่ถูกต้อง/.test(err.message));
 }

 // Single group filter on a 2-line invoice spanning 2 product groups keeps exact 50/50 allocated discount
 const singleRes=await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',goodGroupIds:'2'},{
  readGlobalDataWindow:window,
  queryFn:async(text)=>{
   assert.match(text,/LEFT JOIN dbo\.EMGoodGroup gg WITH \(NOLOCK\) ON gg\.GoodGroupID=g\.GoodGroupID/);
   assert.match(text,/g\.GoodGroupID AS GoodGroupId/);
   assert.doesNotMatch(text,/WHERE[^)]*GoodGroupID/);
   return {recordset:[
    row({ListNo:1,GoodCode:'G1',GoodGroupId:1,GoodGroupName:'กลุ่มปุ๋ยเคมี',LineGross:50,NetAmnt:90,BillDiscAmnt:10}),
    row({ListNo:2,GoodCode:'G2',GoodGroupId:2,GoodGroupName:'กลุ่มปุ๋ยอินทรีย์',LineGross:50,NetAmnt:90,BillDiscAmnt:10}),
   ]};
  },
 });
 assert.equal(singleRes.rows.length,1);
 assert.equal(singleRes.rows[0].GoodCode,'G2');
 assert.equal(singleRes.rows[0].Amount,45);
 assert.equal(singleRes.rows[0].BillDiscount,5);
 assert.equal(singleRes.meta.filters.goodGroupIds,'2');
 assert.deepEqual(singleRes.meta.selectedGoodGroupNames,['กลุ่มปุ๋ยอินทรีย์']);

 // Multi group filter preserves requested order and looks up missing ID names from EMGoodGroup
 const multiQueries=[];
 const multiRes=await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',goodGroupIds:['99','2','1']},{
  readGlobalDataWindow:window,
  queryFn:async(text,inputs)=>{
   multiQueries.push({text,inputs});
   if(text.includes('WITH headers')){
    return {recordset:[
     row({ListNo:1,GoodCode:'G1',GoodGroupId:1,GoodGroupName:'กลุ่มปุ๋ยเคมี',LineGross:50,NetAmnt:90,BillDiscAmnt:10}),
     row({ListNo:2,GoodCode:'G2',GoodGroupId:2,GoodGroupName:'กลุ่มปุ๋ยอินทรีย์',LineGross:50,NetAmnt:90,BillDiscAmnt:10}),
    ]};
   }
   if(text.includes('FROM dbo.EMGoodGroup')){
    assert.equal(inputs.gg0.value,99);
    return {recordset:[{GoodGroupID:99,GoodGroupName:'กลุ่มสารปรับปรุงดิน'}]};
   }
   return {recordset:[]};
  },
 });
 assert.equal(multiRes.rows.length,2);
 assert.equal(multiRes.meta.filters.goodGroupIds,'99,2,1');
 assert.deepEqual(multiRes.meta.selectedGoodGroupNames,['กลุ่มสารปรับปรุงดิน','กลุ่มปุ๋ยอินทรีย์','กลุ่มปุ๋ยเคมี']);
 assert.equal(multiQueries.filter(q=>q.text.includes('FROM dbo.EMGoodGroup')).length,1);

 // Graceful fallback if EMGoodGroup lookup fails in minimal stubs
 const fallbackRes=await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',goodGroupIds:'99,2'},{
  readGlobalDataWindow:window,
  queryFn:async(text)=>{
   if(text.includes('FROM dbo.EMGoodGroup'))throw new Error('NO_TABLE');
   return {recordset:[
    row({ListNo:1,GoodCode:'G2',GoodGroupId:2,GoodGroupName:'กลุ่มปุ๋ยอินทรีย์',LineGross:100,NetAmnt:100,BillDiscAmnt:0}),
   ]};
  },
 });
 assert.equal(fallbackRes.rows.length,1);
 assert.deepEqual(fallbackRes.meta.selectedGoodGroupNames,['กลุ่มปุ๋ยอินทรีย์']);
});
