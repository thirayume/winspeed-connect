'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),h=require('./helpers/route-harness.cjs');
h.installDbStub(()=>[]);
const s=require('../services/invoice-register-report');
const window=async()=>({businessDate:'2026-01-01'});
const row=(extra={})=>({SOInvID:1,ListNo:1,DocuType:107,Sign:1,StockEffc:'Y',DocuNo:'J69-QA',DocuDate:'2026-11-01',CustID:1,CustCode:'0001',GoodID:2,GoodCode:'0002',QtyTon:1,LineGross:100,NetAmnt:100,VATAmnt:0,BillDiscAmnt:0,...extra});
test('full and partial discounts allocate only once and preserve header totals including cents',()=>{
 for(const total of [0,70.01,100]){
  const a=s.normalize([row({ListNo:1,LineGross:50,NetAmnt:total,BillDiscAmnt:100-total}),row({ListNo:2,LineGross:50,NetAmnt:total,BillDiscAmnt:100-total})]);
  assert.equal(Math.round(a.reduce((n,r)=>n+r.Amount,0)*100),Math.round(total*100));
  assert.equal(Math.round(a.reduce((n,r)=>n+r.BillDiscount,0)*100),Math.round((100-total)*100));
 }
});
test('credit/return is deducted once and debit/cash included; only ReturnType=G with StockEffc=Y reduces QtyTon',()=>{
 const r=s.normalize([
  row(),
  row({SOInvID:2,DocuType:109,Sign:-1,ReturnType:'C',StockEffc:'N',NetAmnt:10,QtyTon:0.5}),
  row({SOInvID:3,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'Y',NetAmnt:20,QtyTon:.2}),
  row({SOInvID:4,DocuType:110,StockEffc:'N',NetAmnt:5,RefNo:'J69-QA'}),
  row({SOInvID:5,DocuType:108,NetAmnt:10}),
  row({SOInvID:6,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'N',NetAmnt:500,QtyTon:5,PricePerTon:100}),
 ]);
 assert.equal(r.reduce((n,x)=>n+x.Amount,0),-415);
 assert.equal(r[1].QtyTon,0);assert.equal(r[1].CreditAmount,10);assert.equal(r[1].ReturnAmount,0);assert.equal(r[1].DocumentKind,'ลดหนี้ (คืนตั๋วปุ๋ย)');
 assert.equal(r[2].QtyTon,-.2);assert.equal(r[2].ReturnAmount,20);assert.equal(r[2].CreditAmount,0);assert.equal(r[2].DocumentKind,'รับคืนสินค้า');
 assert.equal(r[3].QtyTon,0);assert.equal(r[3].DebitAmount,5);assert.equal(r[3].DocumentKind,'เพิ่มหนี้ (ปรับราคา)');
 assert.equal(r[5].QtyTon,0);assert.equal(r[5].CreditAmount,500);assert.equal(r[5].ReturnAmount,0);assert.equal(r[5].AmountPerTon,-100);assert.equal(r[5].DocumentKind,'ลดหนี้ (ปรับราคา)');
 assert.throws(()=>s.normalize([row({DocuType:202})]),/UNSUPPORTED/);
 assert.throws(()=>s.normalize([row({Sign:-1})]),/ทิศทาง/);
});
test('strict filters reject invalid dates, reversed range, unsupported books or viewMode; keep exact identifiers',()=>{
 for(const p of [{from:'2026-02-30'},{from:'2026-02-02',to:'2026-01-01'},{book:'K'},{viewMode:'bogus'}])assert.throws(()=>s.filters(p));
 assert.equal(s.filters({custCode:'00001'}).custCode,'00001');
 assert.equal(s.filters({}).viewMode,'document-date');
 assert.equal(s.filters({}).includeAccountingAdjustments,false);
 assert.equal(s.filters({viewMode:'matched-invoice',includeAccountingAdjustments:'true'}).viewMode,'matched-invoice');
 assert.equal(s.filters({includeAccountingAdjustments:'true'}).includeAccountingAdjustments,true);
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
test('adjustments follow their own document date, exclude accounting-only docs by default, and filter product after bill discount allocation',async()=>{
 const result=await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',goodCode:'0002'},{readGlobalDataWindow:window,queryFn:async(text,inputs)=>{
  assert.match(text,/107,108,109,110/);
  assert.match(text,/ISNULL\(h\.ReturnType,N''\)=N'C'/);
  assert.equal(inputs.from.value,'2026-11-01');
  return {recordset:[row({NetAmnt:90,LineGross:50}),row({ListNo:2,GoodCode:'other',NetAmnt:90,LineGross:50})]};
 }});
 assert.equal(result.rows.length,1);assert.equal(result.rows[0].Amount,45);assert.equal(result.meta.dateBasis,'DOCUMENT_DATE');

 // When includeAccountingAdjustments='true', CRI/CRK and unreferenced 110 are included
 await s.run('net-sales-detail',{from:'2026-11-01',to:'2026-11-30',includeAccountingAdjustments:'true'},{readGlobalDataWindow:window,queryFn:async(text)=>{
  assert.doesNotMatch(text,/NOT \(h\.DocuType=109 AND ISNULL\(h\.ReturnType,N''\)=N'C'\)/);
  return {recordset:[
   row({SOInvID:10,DocuType:109,Sign:-1,ReturnType:'C',StockEffc:'N',DocuNo:'CRK69-001',NetAmnt:1000,QtyTon:1}),
   row({SOInvID:11,DocuType:110,Sign:1,StockEffc:'N',DocuNo:'69-00192',RefNo:'',SONo:'',RefSOID:null,NetAmnt:2000,QtyTon:1}),
  ]};
 }});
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
test('netColumns expose monetary CreditAmount, ReturnAmount, DebitAmount and omit code columns while linking doc numbers',async()=>{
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
 assert.equal(netKeys.includes('CreditAmount'),true);
 assert.equal(netKeys.includes('ReturnAmount'),true);
 assert.equal(netKeys.includes('DebitAmount'),true);
 assert.equal(netKeys.includes('CreditDocNo'),false);
 assert.equal(netKeys.includes('DebitDocNo'),false);
 assert.equal(netKeys.includes('RefNo'),true);
 const creditCol=s.netColumns.find(c=>c.key==='CreditAmount');
 const debitCol=s.netColumns.find(c=>c.key==='DebitAmount');
 assert.equal(creditCol.label,'ลดหนี้');assert.equal(creditCol.type,'money');assert.equal(creditCol.aggregation,'sum');
 assert.equal(debitCol.label,'เพิ่มหนี้');assert.equal(debitCol.type,'money');assert.equal(debitCol.aggregation,'sum');

 const rows=s.normalize([
  row({SOInvID:1,DocuNo:'J69-001',DocuType:107,Sign:1,QtyTon:10,PricePerTon:15000,NetAmnt:150000,SalesName:'สมชาย'}),
  row({SOInvID:2,DocuNo:'J69-002',DocuType:107,Sign:1,QtyTon:8,PricePerTon:15000,NetAmnt:120000,SalesName:'สมชาย'}),
  row({SOInvID:6,DocuNo:'N69-01629',SONo:'K69-01518',DocuType:107,Sign:1,QtyTon:5,PricePerTon:15000,NetAmnt:75000,SalesName:'สมชาย'}),
  row({SOInvID:3,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'N',DocuNo:'CN69-001',RefSOID:1,RefNo:'J69-001',QtyTon:5,PricePerTon:500,NetAmnt:2500,SalesName:'สมชาย'}),
  row({SOInvID:4,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'Y',DocuNo:'GR69-002',RefSOID:1,RefNo:'J69-001',QtyTon:2,PricePerTon:15000,NetAmnt:30000,SalesName:'สมชาย'}),
  row({SOInvID:5,DocuType:110,Sign:1,StockEffc:'N',DocuNo:'DN69-001',RefSOID:1,RefNo:'J69-001',QtyTon:2,PricePerTon:300,NetAmnt:600,SalesName:'สมหญิง'}),
  row({SOInvID:7,DocuType:109,Sign:-1,ReturnType:'C',StockEffc:'N',DocuNo:'CRK69-041',SONo:'K69-01518',RefNo:'K69-01518',QtyTon:1,PricePerTon:500,NetAmnt:500,SalesName:'สมชาย'}),
  row({SOInvID:8,DocuType:110,Sign:1,StockEffc:'N',DocuNo:'DNK69-004',RefNo:'K69-01518',QtyTon:1,PricePerTon:300,NetAmnt:300,SalesName:'สมชาย'}),
 ]);
 assert.equal(rows[0].AmountPerTon,15000);
 assert.equal(rows[0].CreditDocNo,'CN69-001');
 assert.equal(rows[0].ReturnDocNo,'GR69-002');
 assert.equal(rows[0].DebitDocNo,'DN69-001');
 assert.equal(rows[1].CreditDocNo,'');
 assert.equal(rows[1].DebitDocNo,'');
 assert.equal(rows[2].CreditDocNo,'CRK69-041');
 assert.equal(rows[2].DebitDocNo,'DNK69-004');
 assert.equal(rows[3].CreditAmount,2500);assert.equal(rows[3].ReturnAmount,0);assert.equal(rows[3].QtyTon,0);assert.equal(rows[3].AmountPerTon,-500);
 assert.equal(rows[4].ReturnAmount,30000);assert.equal(rows[4].CreditAmount,0);assert.equal(rows[4].QtyTon,-2);assert.equal(rows[4].AmountPerTon,15000);
 assert.equal(rows[5].DebitAmount,600);assert.equal(rows[5].QtyTon,0);assert.equal(rows[5].AmountPerTon,300);

 const filtered=await s.run('net-sales-detail',{custCode:'ร้านก',empCode:'สมชาย',goodCode:'สูตรพิเศษ'},{
  readGlobalDataWindow:window,
  queryFn:async(text,inputs)=>{
   assert.equal(inputs.custCode.value,'ร้านก');
   assert.equal(inputs.empCode.value,'สมชาย');
   assert.match(text,/adjDocs AS/i);
   assert.match(text,/FOR XML PATH\(''\),TYPE/i);
   assert.match(text,/AS CreditDocNo/i);
   assert.match(text,/AS ReturnDocNo/i);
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
test('matched-invoice mode nets cross-month CNK69-014 onto N69-03269 yielding 15,100 THB/ton and splits partial deliveries proportionally',async()=>{
 const octInv1=row({SOInvID:345045,ListNo:1,DocuNo:'N69-03269',DocuDate:'2026-10-24',SONo:'K69-03145',CustID:104059,CustCode:'C-SKY',CustName:'บ้านสวนสกาย',GoodID:25003,GoodCode:'G13323',GoodName:'13-3-23',QtyTon:5,PricePerTon:15200,LineGross:76000,NetAmnt:164000});
 const octInv2=row({SOInvID:345045,ListNo:2,DocuNo:'N69-03269',DocuDate:'2026-10-24',SONo:'K69-03145',CustID:104059,CustCode:'C-SKY',CustName:'บ้านสวนสกาย',GoodID:30001,GoodCode:'G2088',GoodName:'20-8-8',QtyTon:5,PricePerTon:17600,LineGross:88000,NetAmnt:164000});
 const novCN1=row({SOInvID:341247,ListNo:1,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'N',DocuNo:'CNK69-014',DocuDate:'2026-11-11',RefNo:'K69-03145',SONo:'K69-03145',RefSOID:287054,CustID:104059,CustCode:'C-SKY',CustName:'บ้านสวนสกาย',GoodID:30001,GoodCode:'G2088',GoodName:'20-8-8',QtyTon:5,PricePerTon:100,LineGross:500,NetAmnt:1000});
 const novCN2=row({SOInvID:341247,ListNo:2,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'N',DocuNo:'CNK69-014',DocuDate:'2026-11-11',RefNo:'K69-03145',SONo:'K69-03145',RefSOID:287054,CustID:104059,CustCode:'C-SKY',CustName:'บ้านสวนสกาย',GoodID:25003,GoodCode:'G13323',GoodName:'13-3-23',QtyTon:5,PricePerTon:100,LineGross:500,NetAmnt:1000});
 const res=await s.run('net-sales-detail',{from:'2026-10-01',to:'2026-10-31',viewMode:'matched-invoice'},{
  readGlobalDataWindow:window,
  queryFn:async(text)=>{
   if(text.includes('WITH headers'))return {recordset:[octInv1,octInv2]};
   return {recordset:[novCN1,novCN2]};
  },
 });
 assert.equal(res.meta.dateBasis,'MATCHED_INVOICE');
 assert.equal(res.meta.matchedAdjustmentCount,2);
 assert.equal(res.meta.unmatchedAdjustmentCount,0);
 assert.equal(res.rows.length,2);
 const line13=res.rows.find(r=>r.GoodCode==='G13323');
 assert.equal(line13.QtyTon,5);
 assert.equal(line13.SaleAmount,76000);
 assert.equal(line13.CreditAmount,500);
 assert.equal(line13.ReturnAmount,0);
 assert.equal(line13.Amount,75500);
 assert.equal(line13.AmountPerTon,15100);
 assert.equal(line13.CreditDocNo,'CNK69-014');
 const line20=res.rows.find(r=>r.GoodCode==='G2088');
 assert.equal(line20.Amount,87500);
 assert.equal(line20.AmountPerTon,17500);

 // Partial deliveries sharing 1 SONo split CN/DN proportionally with zero cent/qty drift
 const partialInvs=s.normalize([
  row({SOInvID:10,ListNo:1,DocuNo:'N-A',SONo:'K-SPLIT',QtyTon:2,LineGross:30000,NetAmnt:30000}),
  row({SOInvID:11,ListNo:1,DocuNo:'N-B',SONo:'K-SPLIT',QtyTon:3,LineGross:45000,NetAmnt:45000}),
 ]);
 const splitAdjs=s.normalize([
  row({SOInvID:20,ListNo:1,DocuType:109,Sign:-1,ReturnType:'G',StockEffc:'N',DocuNo:'CN-SPLIT',RefNo:'K-SPLIT',QtyTon:5,LineGross:100,NetAmnt:100}),
  row({SOInvID:21,ListNo:1,DocuType:110,Sign:1,StockEffc:'N',DocuNo:'DN-SPLIT',RefNo:'K-SPLIT',QtyTon:5,LineGross:50,NetAmnt:50}),
 ]);
 const split=s.applyMatchedAdjustments(partialInvs,splitAdjs);
 assert.equal(split.rows[0].CreditAmount,40);assert.equal(split.rows[1].CreditAmount,60);
 assert.equal(split.rows[0].DebitAmount,20);assert.equal(split.rows[1].DebitAmount,30);
 assert.equal(split.rows[0].Amount,29980);assert.equal(split.rows[1].Amount,44970);
 assert.equal(split.rows[0].AmountPerTon,14990);assert.equal(split.rows[1].AmountPerTon,14990);

 // Reject matched-invoice on non-net-sales reports
 await assert.rejects(()=>s.run('cn-returns',{viewMode:'matched-invoice'},{readGlobalDataWindow:window,queryFn:async()=>({recordset:[]})}),/เฉพาะรายงานยอดขายสุทธิ/);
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
