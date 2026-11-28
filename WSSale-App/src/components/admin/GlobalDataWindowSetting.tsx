import {useEffect,useState} from 'react';
import {req} from '../../services/api';
import {useUnsavedChanges} from '../../hooks/useUnsavedChanges';
import {ThaiDatePicker} from '../ui/ThaiDatePicker';

/** Accepted on UAT 18 Nov 2026; backend/tests/data-window-coverage.test.js keeps every dated GET route on it. */
export function GlobalDataWindowSetting(){
  const [value,setValue]=useState('');
  const [saved,setSaved]=useState('');
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [error,setError]=useState('');
  const dirty=Boolean(saved)&&value!==saved;
  useUnsavedChanges(dirty||busy);
  useEffect(()=>{let live=true;req<{startDate:string}>('/master/global-data-window',{silent:true})
    .then(r=>{if(live){setValue(r.startDate);setSaved(r.startDate);}})
    .catch(()=>{if(live)setError('อ่านวันเริ่มข้อมูลไม่สำเร็จ');});return()=>{live=false;};},[]);
  async function save(){
    if(!dirty||busy)return;
    setBusy(true);setError('');setMessage('');
    try{
      const r=await req<{startDate:string}>('/master/global-data-window',{method:'PUT',body:JSON.stringify({startDate:value,expectedStartDate:saved}),silent:true});
      setValue(r.startDate);setSaved(r.startDate);setMessage('บันทึกวันเริ่มข้อมูลแล้ว');
    }catch(e){setError(e instanceof Error?e.message:'บันทึกไม่สำเร็จ');}finally{setBusy(false);}
  }
  return <section className="rounded-2xl border border-blue-200 bg-white p-5 space-y-4">
    <h2 className="font-bold text-[#0C447C]">วันเริ่มข้อมูล / วันเริ่มใช้งานระบบ (Go-Live)</h2>
    <p className="text-sm text-gray-600">ค่ากลางเดียวกันทั้งระบบสำหรับทุกฐานข้อมูล เวลาเริ่มต้น 00:00 น. ตามเวลาประเทศไทย — การบันทึกค่านี้จะอัปเดตทั้ง <strong>วันเริ่มข้อมูลของระบบ</strong>, <strong>วันเริ่มใช้งานระบบ (Go-Live ใบตัดตั๋ว)</strong> และ <strong>วันที่เริ่มแสดงใบสั่งจอง WinSpeed</strong> ให้ตรงกันโดยอัตโนมัติ (โดยคงยอดยกมาจากปีก่อนไว้คำนวณ)</p>
    <div className="max-w-xs">
      <label className="block text-sm font-semibold text-gray-700 mb-1">วันเริ่มข้อมูล &amp; Go-Live (วัน/เดือน/ปี พ.ศ.)</label>
      <ThaiDatePicker ariaLabel="วันเริ่มข้อมูล" value={value} disabled={!saved||busy} onChange={val=>{setValue(val);setMessage('');}} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[#0C447C]" />
    </div>
    {error&&<p role="alert" className="text-sm text-red-700">{error}</p>}
    {message&&<p role="status" className="text-sm text-green-700">{message}</p>}
    <div>
      <button type="button" onClick={save} disabled={!dirty||busy||!value} className="rounded-lg bg-[#0C447C] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50 hover:bg-blue-800 transition-colors">บันทึกวันเริ่มข้อมูล</button>
    </div>
  </section>;
}
