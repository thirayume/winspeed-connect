import { useEffect, useRef, useState } from 'react';
import { Plus, Printer, RefreshCw, FileSpreadsheet, FileText, History, Trash2, RotateCcw, Eye, Pencil, Copy } from 'lucide-react';
import { req, exportBudget, fetchSystemSettings, type ReportData, type ResolvedReportTemplateDto } from '../../services/api';
import { useAuthStore } from '../../store/auth-store';
import { appConfirm } from '../ui/AppAlert';
import { LegacyReportPdfModal } from './LegacyReportPdfModal';
import { BudgetPlanEditor } from './BudgetPlanEditor';
import { BudgetPlanCloneModal } from './BudgetPlanCloneModal';
import { AnnualBudgetMemoModal } from './AnnualBudgetMemoModal';
import { PromoBreakdownWorkspace } from './PromoBreakdownWorkspace';
import { BudgetDisbursementWorkspace } from './BudgetDisbursementWorkspace';
import {
  budgetForm,
  readBudgetForm,
  beYear,
  formatThaiMoney,
  parseBudgetSettingsDefaults,
  sortPromoAllocations,
  computePromoBreakdownSummary,
  normalizePromoBreakdown,
  type BudgetForm,
  type BudgetOrgDirectory,
  type BudgetSettingsDefaults,
} from '../../utils/budgetPlan';
import { downloadAnnualBudgetDocx } from '../../utils/annualBudgetDocx';
import { getDocHeaderConfig } from '../../utils/docHeaderSettings';
import { useDocumentIsoStamp } from '../../utils/isoStamp';
import { bangkokDate, formatThaiDate } from '../../utils/date';

const statusLabel: Record<string, string> = {
  DRAFT: 'ร่าง',
  PENDING: 'รอตรวจสอบ / อนุมัติ',
  REJECTED: 'ส่งคืนแก้ไข',
  APPROVED: 'อนุมัติแล้ว',
  CLOSED: 'ยกเลิก / ปิดแผน',
};

const money = (n: number) => formatThaiMoney(n);

export function BudgetPlanPage() {
  const user = useAuthStore(s => s.user);
  const budgetApprovalIsoLabel = useDocumentIsoStamp('budget-plan-approval');
  const [budgetContext, setBudgetContext] = useState<{
    database: string;
    userId: number;
    actions: string[];
    canReadAnnual: boolean;
  } | null>(null);
  const actions = budgetContext?.actions || [];
  const uid = budgetContext?.userId || Number(user?.id);
  const canCreate = actions.includes('budget.plan.create');

  const [plans, setPlans] = useState<any[]>([]);
  const [branches, setBranches] = useState<any[]>([]);
  const [defaultBranch, setDefaultBranch] = useState('');
  const [branch, setBranch] = useState('');
  const [current, setCurrent] = useState<any>(null);
  const [year, setYear] = useState(beYear(Number(bangkokDate().slice(0, 4))));
  const [channel, setChannel] = useState('');
  const [status, setStatus] = useState('ALL');
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [reason, setReason] = useState('');
  const [history, setHistory] = useState<any[] | null>(null);
  const [orgDirectory, setOrgDirectory] = useState<BudgetOrgDirectory | null>(null);
  const [budgetDefaults, setBudgetDefaults] = useState<BudgetSettingsDefaults>(() => parseBudgetSettingsDefaults({}));
  const [editor, setEditor] = useState<{ form: BudgetForm; isNew: boolean; database?: string } | null>(null);
  const [cloneSource, setCloneSource] = useState<any | null>(null);
  const [print, setPrint] = useState<{ data: ReportData; template: ResolvedReportTemplateDto } | null>(null);
  const [memoPreview, setMemoPreview] = useState(false);
  const [exportingDocx, setExportingDocx] = useState(false);
  const [planSectionTab, setPlanSectionTab] = useState<'annual' | 'promoBreakdown' | 'disbursement'>('annual');
  const generation = useRef(0);
  const selection = useRef(0);

  const editable =
    canCreate &&
    current &&
    !current.DeletedAt &&
    ['DRAFT', 'REJECTED'].includes(current.Status) &&
    ([current.PreparedBy, current.PreparedActorId].map(Number).includes(uid) || actions.includes('settings.manage'));
  const owned = current && [current.PreparedBy, current.PreparedActorId].map(Number).includes(uid);

  async function list() {
    const g = ++generation.current;
    try {
      const r = await req<{ data: any[]; context: NonNullable<typeof budgetContext> }>(
        `/budget/plans${status === 'DELETED' ? '?includeDeleted=true' : ''}`
      );
      if (g === generation.current) {
        setPlans(r.data || []);
        setBudgetContext(r.context);
      }
    } catch (e) {
      if (g === generation.current) {
        selection.current++;
        setBudgetContext(null);
        setPlans([]);
        setCurrent(null);
        setHistory(null);
        setEditor(null);
        setBusy(false);
      }
      throw e;
    }
  }

  useEffect(() => {
    list().catch(e => setError(e.message));
    return () => { generation.current++; };
  }, [status]);

  useEffect(() => {
    let active = true;
    req<{ data: any[]; defaultBranch: string | null }>('/budget/branches')
      .then(r => {
        if (active) {
          setBranches(r.data || []);
          setDefaultBranch(r.defaultBranch || '');
        }
      })
      .catch(e => {
        if (active) {
          setBranches([]);
          setDefaultBranch('');
          setError(e.message);
        }
      });
    Promise.allSettled([
      fetchSystemSettings(),
      req<BudgetOrgDirectory>('/budget/org-directory', { silent: true }),
    ]).then(([settingsRes, orgRes]) => {
      if (!active) return;
      const baseDefaults = settingsRes.status === 'fulfilled'
        ? parseBudgetSettingsDefaults(settingsRes.value.raw || settingsRes.value.settings || {})
        : parseBudgetSettingsDefaults({});
      const dir = orgRes.status === 'fulfilled' ? orgRes.value : null;
      if (dir) setOrgDirectory(dir);
      setBudgetDefaults({
        ...baseDefaults,
        ...(dir ? { signerPositions: dir.signerPositions, resolvedSigners: dir.resolvedSigners } : {}),
      });
    });
    return () => { active = false; };
  }, []);

  async function choose(id: number) {
    const g = ++selection.current;
    setBusy(true);
    setError('');
    try {
      const p = await req<any>(`/budget/plans/${id}${status === 'DELETED' ? '?includeDeleted=true' : ''}`);
      if (g !== selection.current) return;
      setCurrent({ ...p, _budgetDatabase: budgetContext?.database });
      setHistory(null);
      setReason('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      if (g === selection.current) setBusy(false);
    }
  }

  const visible = plans.filter(
    p =>
      beYear(Number(p.periodYear)) === year &&
      (!channel || p.channel === channel) &&
      (!branch || p.branchPositionCode === branch) &&
      (status === 'DELETED' ? p.deletedAt : !p.deletedAt && (status === 'ALL' || p.status === status)) &&
      (!search ||
        `${p.planId} ${p.title} ${p.channel} ${p.branchName || ''} ${p.branchPositionCode || ''}`
          .toLowerCase()
          .includes(search.toLowerCase()))
  );

  const allocations = sortPromoAllocations<{ Region: string; Amount: number }>(current?.allocations || []);
  const lines = current?.lines || [];
  const projects = current?.document?.projects || [];
  const annualBudget = current?.document?.annualBudget || null;
  const annualSections: any[] = annualBudget?.sections || [];
  const annualSigners = annualBudget?.signers || null;
  const annualGrandTotal = annualSections.reduce((s: number, sec: any) => s + Number(sec.amount || 0), 0);

  async function execute(action: string) {
    if (!current || busy) return;
    if (!reason.trim()) {
      setError('กรุณาระบุเหตุผลการดำเนินการ');
      return;
    }
    if (
      ['delete', 'cancel', 'restore'].includes(action) &&
      !(await appConfirm(
        action === 'delete'
          ? 'ลบร่างแผนนี้หรือไม่? รายละเอียดและประวัติยังเก็บไว้ และสามารถกู้คืนได้'
          : action === 'restore'
            ? 'กู้คืนร่างแผนนี้หรือไม่?'
            : 'ยกเลิกแผนนี้หรือไม่? ประวัติจะยังอยู่'
      ))
    ) {
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const p = await req<any>(`/budget/plans/${current.PlanId}${action === 'delete' ? '' : '/' + action}`, {
        method: action === 'delete' ? 'DELETE' : 'POST',
        body: JSON.stringify({
          expectedDatabase: current._budgetDatabase ?? budgetContext?.database,
          expectedVersion: current.EditVersion,
          reason,
        }),
      });
      setCurrent(action === 'delete' ? null : { ...p, _budgetDatabase: current._budgetDatabase ?? budgetContext?.database });
      setReason('');
      setHistory(null);
      setNotice(action === 'delete' ? 'ลบร่างแล้ว เลือกตัวกรอง “ถังเก็บร่างที่ลบ” เพื่อกู้คืน' : 'บันทึกขั้นตอนเรียบร้อย');
      try {
        await list();
      } catch {
        setError('บันทึกแล้ว แต่โหลดรายชื่อใหม่ไม่สำเร็จ กรุณารีเฟรช');
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function showReport(kind: 'plan' | 'annual' | 'projects', excel = false) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const query = new URLSearchParams({
        year: String(year),
        ...(channel ? { channel } : {}),
        ...(branch ? { branchPositionCode: branch } : {}),
        ...(kind === 'projects' ? { status: status === 'DELETED' ? 'ALL' : status } : {}),
      });
      const path = kind === 'plan' ? `plans/${current.PlanId}` : `reports/${kind}`;
      if (excel) {
        await exportBudget(kind === 'plan' ? path + '/export' : path + '/export?' + query, `budget-${kind}-${year}.xlsx`);
      } else {
        setPrint(await req<any>('/budget/' + (kind === 'plan' ? path + '/report' : path + '?' + query)));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="h-full min-w-0 flex flex-col overflow-auto bg-slate-50 p-3 sm:p-6 gap-4">
      <header className="flex flex-wrap justify-between gap-3 print:hidden">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[#0C447C]">
            Budget Plan · แผนงบประมาณประจำปี
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            ส่วนที่ 1: ตั้งงบประมาณรายปีทั้ง 8 หมวด และเอกสารลงนาม 3 ท่าน · ส่วนที่ 2: แตกยอดงบส่งเสริมการขาย (กระเป๋า/เสื้อ/จัดงานขาย/โฆษณา) · ส่วนที่ 3: ตัดคุมงบ/ตัดใช้รายเดือน (PV)
          </p>
        </div>
        <div className="flex gap-2">
          <button
            aria-label="โหลดแผนงบประมาณใหม่"
            className="border bg-white rounded-lg px-3 py-2"
            disabled={busy || !!editor}
            onClick={() => list().catch(e => setError(e.message))}
          >
            <RefreshCw size={17} />
          </button>
          {canCreate && (
            <button
              className="bg-[#0C447C] text-white rounded-lg px-3 py-2 flex items-center gap-1 text-sm font-semibold"
              disabled={busy}
              onClick={() => {
                setEditor({
                  form: {
                    ...budgetForm(year, budgetDefaults),
                    channel: channel || 'ทั่วไป',
                    branchPositionCode: branch || defaultBranch || branches[0]?.PositionCode || '',
                  },
                  isNew: true,
                  database: budgetContext?.database,
                });
                setError('');
              }}
            >
              <Plus size={17} />
              ตั้งงบประมาณประจำปี
            </button>
          )}
        </div>
      </header>

      {error && <p role="alert" className="border border-red-200 bg-red-50 text-red-800 p-3 rounded-lg print:hidden">{error}</p>}
      {notice && <p role="status" className="text-green-800 bg-green-50 rounded-lg p-3 print:hidden">{notice}</p>}

      <section className="bg-white border rounded-xl p-3 flex flex-wrap gap-3 items-center print:hidden">
        <label>
          ปี พ.ศ.{' '}
          <input
            aria-label="เลือกปีงบประมาณ"
            disabled={busy || !!editor}
            type="number"
            className="border rounded-lg px-2 py-2 w-28"
            value={year}
            onChange={e => {
              selection.current++;
              setBusy(false);
              setYear(Number(e.target.value));
              setCurrent(null);
              setHistory(null);
            }}
          />
        </label>
        <select
          aria-label="กรองสายงานแผน"
          disabled={busy || !!editor}
          className="border rounded-lg px-3 py-2"
          value={branch}
          onChange={e => {
            selection.current++;
            setBranch(e.target.value);
            setCurrent(null);
            setHistory(null);
          }}
        >
          <option value="">ทุกสายงานที่มีสิทธิ์</option>
          {branches.map(b => (
            <option key={b.PositionCode} value={b.PositionCode}>
              {b.PositionName}
            </option>
          ))}
        </select>
        <select
          aria-label="กรองสถานะแผน"
          disabled={busy || !!editor}
          className="border rounded-lg px-3 py-2"
          value={status}
          onChange={e => {
            selection.current++;
            setBusy(false);
            setStatus(e.target.value);
            setCurrent(null);
          }}
        >
          <option value="ALL">ทุกสถานะ</option>
          {Object.entries(statusLabel).map(([k, label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
          <option value="DELETED">ถังเก็บร่างที่ลบ</option>
        </select>
        <input
          aria-label="ค้นหาแผนงบประมาณ"
          placeholder="เลขแผน / ชื่อแผน"
          className="border rounded-lg px-3 py-2 flex-1 min-w-40"
          value={search}
          onChange={e => setSearch(e.target.value)}
        />
      </section>

      <section className="border bg-white rounded-xl overflow-hidden print:hidden">
        <div className="p-3 border-b flex justify-between">
          <strong className="text-[#0C447C]">แผนงบประมาณปี พ.ศ. {year}</strong>
          <span className="text-sm text-slate-500">{visible.length} แผน</span>
        </div>
        {visible.length === 0 ? (
          <p className="p-8 text-center text-slate-500">
            ยังไม่มีแผนที่ตรงกับเงื่อนไข · กด "ตั้งงบประมาณประจำปี" เพื่อสร้างแผนใหม่
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50">
                <tr>
                  {['เลขแผน', 'ชื่อแผน', 'สายงาน', 'สถานะ', 'ผู้จัดทำ', ''].map((v, i) => (
                    <th key={i} className="text-left p-3">
                      {v}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visible.map(p => (
                  <tr key={p.planId} className={`border-t ${current?.PlanId === p.planId ? 'bg-blue-50' : ''}`}>
                    <td className="p-3 font-mono">{p.planId}</td>
                    <td className="p-3 font-semibold">{p.title}</td>
                    <td className="p-3">{p.branchName || p.branchPositionCode || 'แผนเดิมยังไม่ระบุสายงาน'}</td>
                    <td className="p-3">{p.deletedAt ? 'ลบร่างแล้ว' : statusLabel[p.status] || p.status}</td>
                    <td className="p-3">{p.preparedByName || '—'}</td>
                    <td className="p-3 text-right">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        {canCreate && !p.deletedAt && (
                          <button
                            type="button"
                            aria-label={`Clone แผน ${p.planId}`}
                            disabled={busy}
                            className="inline-flex items-center gap-1 text-[#0C447C] border border-blue-200 bg-blue-50/70 rounded-lg px-2.5 py-1 text-xs font-semibold hover:bg-blue-100 disabled:opacity-40 whitespace-nowrap"
                            onClick={() => setCloneSource(p)}
                          >
                            <Copy size={13} /> Clone แผน
                          </button>
                        )}
                        <button
                          aria-label={`เปิดแผน ${p.planId}`}
                          disabled={busy}
                          className="text-[#0C447C] border rounded-lg px-3 py-1 font-semibold hover:bg-blue-50 whitespace-nowrap"
                          onClick={() => choose(p.planId)}
                        >
                          เปิดแผน
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {current && (
        <section className="bg-white border rounded-xl p-5 space-y-5 print:border-0 print:p-0">
          <div className="flex justify-between flex-wrap gap-3">
            <div>
              <h2 className="font-bold text-lg text-[#0C447C]">{current.Title}</h2>
              <p className="text-sm text-slate-500">
                แผน #{current.PlanId} · ปี พ.ศ. {beYear(Number(current.PeriodYear))} ·{' '}
                {branches.find(b => b.PositionCode === current.BranchPositionCode)?.PositionName ||
                  current.BranchPositionCode ||
                  'แผนเดิมยังไม่ระบุสายงาน'}{' '}
                · {current.DeletedAt ? 'ลบร่างแล้ว' : statusLabel[current.Status]} · รุ่น {current.EditVersion}
              </p>
              {current.Note && <p className="text-xs text-slate-600 mt-1">หมายเหตุ: {current.Note}</p>}
            </div>
            {!annualBudget && (
              <div className="flex flex-wrap items-center gap-2 print:hidden">
                {canCreate && !current.DeletedAt && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setCloneSource(current)}
                    className="border border-blue-200 bg-blue-50 text-[#0C447C] rounded-lg px-3 py-2 text-sm flex gap-1.5 items-center font-semibold hover:bg-blue-100"
                  >
                    <Copy size={16} /> Clone แผน
                  </button>
                )}
                <button
                  className="border border-[#0C447C] text-[#0C447C] rounded-lg px-3 py-2 text-sm flex gap-1.5 items-center font-semibold hover:bg-blue-50"
                  disabled={busy}
                  onClick={() =>
                    setEditor({
                      form: readBudgetForm(current, budgetDefaults),
                      isNew: false,
                      database: current._budgetDatabase ?? budgetContext?.database,
                    })
                  }
                >
                  {editable ? <Pencil size={16} /> : <Eye size={16} />} {editable ? 'แก้ไขงบประมาณประจำปี' : 'ดูรายละเอียด'}
                </button>
              </div>
            )}
          </div>

          {annualBudget ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-3 print:hidden">
                <div className="inline-flex flex-wrap rounded-xl border border-slate-200 bg-slate-100 p-1 text-xs font-bold gap-0.5">
                  <button
                    type="button"
                    onClick={() => setPlanSectionTab('annual')}
                    className={`px-3.5 py-1.5 rounded-lg transition-colors ${
                      planSectionTab === 'annual' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    ส่วนที่ 1 · แผนงบประมาณประจำปี (8 หมวด)
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlanSectionTab('promoBreakdown')}
                    className={`px-3.5 py-1.5 rounded-lg transition-colors flex items-center gap-1.5 ${
                      planSectionTab === 'promoBreakdown' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    <span>ส่วนที่ 2 · แตกยอดงบส่งเสริมการขาย (ตารางละเอียด)</span>
                    {(() => {
                      const allocList = allocations.map((a: any) => ({ region: String(a.Region || ''), amount: Number(a.Amount || 0) }));
                      const pbNorm = normalizePromoBreakdown(current?.document?.promoBreakdown, allocList.map(a => a.region));
                      const sum = computePromoBreakdownSummary(pbNorm, allocList);
                      return (
                        <span className={`px-1.5 py-0.2 rounded text-[10px] tabular-nums ${
                          planSectionTab === 'promoBreakdown'
                            ? 'bg-white/20 text-white'
                            : sum.hasAnyOverBudget
                              ? 'bg-red-100 text-red-700'
                              : 'bg-blue-100 text-[#0C447C]'
                        }`}>
                          {formatThaiMoney(sum.grand.total)} / {formatThaiMoney(sum.grand.cap)}
                        </span>
                      );
                    })()}
                  </button>
                  <button
                    type="button"
                    onClick={() => setPlanSectionTab('disbursement')}
                    className={`px-3.5 py-1.5 rounded-lg transition-colors ${
                      planSectionTab === 'disbursement' ? 'bg-[#0C447C] text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    ส่วนที่ 3 · ตัดคุมงบ / ตัดใช้รายเดือน (PV)
                  </button>
                </div>
              </div>

              {planSectionTab === 'promoBreakdown' ? (
                <PromoBreakdownWorkspace
                  plan={current}
                  allocations={allocations}
                  canEdit={canCreate}
                  database={current._budgetDatabase ?? budgetContext?.database}
                  onSaved={updated => {
                    setCurrent({ ...updated, _budgetDatabase: current._budgetDatabase ?? budgetContext?.database });
                    setHistory(null);
                    void list();
                  }}
                />
              ) : planSectionTab === 'disbursement' ? (
                <BudgetDisbursementWorkspace
                  plan={current}
                  allocations={allocations}
                  canEdit={
                    canCreate ||
                    String(user?.role || '').toUpperCase() === 'ACCOUNTING' ||
                    actions.includes('settings.manage')
                  }
                  database={current._budgetDatabase ?? budgetContext?.database}
                  onChanged={() => {
                    setHistory(null);
                  }}
                />
              ) : (
              <>
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5 print:hidden">
                <span className="text-xs font-bold text-[#0C447C]">
                  เอกสารแผนงบประมาณประจำปี (ส่วนที่ 1 · 8 หมวด)
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setMemoPreview(true)}
                    className="border border-slate-200 bg-white rounded-lg px-3 py-1.5 text-xs flex gap-1.5 items-center font-semibold text-slate-700 hover:bg-slate-100"
                  >
                    <Printer size={14} /> พิมพ์ใบขออนุมัติงบ
                  </button>
                  <button
                    type="button"
                    disabled={busy || exportingDocx}
                    onClick={async () => {
                      if (exportingDocx) return;
                      setExportingDocx(true);
                      setError('');
                      try {
                        await downloadAnnualBudgetDocx(current, getDocHeaderConfig('BUDGET_PLAN'), {
                          isoStampLabel: budgetApprovalIsoLabel,
                        });
                      } catch (e) {
                        setError((e as Error).message || 'ไม่สามารถส่งออกไฟล์ Word (.docx) ได้');
                      } finally {
                        setExportingDocx(false);
                      }
                    }}
                    className="border border-blue-200 bg-blue-50 text-[#0C447C] hover:bg-blue-100 rounded-lg px-3 py-1.5 text-xs flex gap-1.5 items-center font-semibold disabled:opacity-60"
                  >
                    <FileText size={14} /> {exportingDocx ? 'กำลังสร้าง .docx...' : 'Export Word (.docx)'}
                  </button>
                  {canCreate && !current.DeletedAt && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => setCloneSource(current)}
                      className="border border-blue-200 bg-blue-50 text-[#0C447C] hover:bg-blue-100 rounded-lg px-3 py-1.5 text-xs flex gap-1.5 items-center font-semibold disabled:opacity-60"
                    >
                      <Copy size={14} /> Clone แผน
                    </button>
                  )}
                  <button
                    type="button"
                    className="border border-[#0C447C] bg-white text-[#0C447C] rounded-lg px-3 py-1.5 text-xs flex gap-1.5 items-center font-semibold hover:bg-blue-50"
                    disabled={busy}
                    onClick={() =>
                      setEditor({
                        form: readBudgetForm(current, budgetDefaults),
                        isNew: false,
                        database: current._budgetDatabase ?? budgetContext?.database,
                      })
                    }
                  >
                    {editable ? <Pencil size={14} /> : <Eye size={14} />} {editable ? 'แก้ไขงบประมาณประจำปี' : 'ดูรายละเอียด'}
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto border rounded-xl">
                <table className="w-full text-sm">
                  <thead className="bg-[#0C447C] text-white">
                    <tr>
                      <th className="p-3 text-center w-14">ลำดับ</th>
                      <th className="p-3 text-left">หมวดงบประมาณประจำปี</th>
                      <th className="p-3 text-left w-52">ผู้กำกับดูแล</th>
                      <th className="p-3 text-right w-44">งบประมาณ (บาท)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {annualSections.map((sec: any) => (
                      <tr key={sec.key} className="hover:bg-slate-50/70">
                        <td className="p-3 text-center font-bold text-slate-600">{sec.sectionNo}</td>
                        <td className="p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">{sec.title}</span>
                            {sec.key === 'promo_gifts' && (
                              <button
                                type="button"
                                onClick={() => setPlanSectionTab('promoBreakdown')}
                                className="rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-bold text-[#0C447C] hover:bg-blue-100 print:hidden"
                              >
                                แตกยอดงบส่งเสริมการขาย →
                              </button>
                            )}
                          </div>
                          {sec.key === 'promo_gifts' && allocations.length > 0 && (
                            <div className="mt-2 grid sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-1 bg-blue-50/60 border border-blue-100 rounded-lg p-2.5 text-xs">
                              {allocations.map((a: any) => (
                                <div key={a.Region} className="flex justify-between gap-2">
                                  <span className="text-slate-700">· {a.Region}</span>
                                  <span className="font-semibold text-[#0C447C] tabular-nums text-right">
                                    {money(Number(a.Amount || 0))}
                                  </span>
                                </div>
                              ))}
                            </div>
                          )}
                          {sec.note && <div className="text-xs text-slate-500 mt-1">หมายเหตุ: {sec.note}</div>}
                        </td>
                        <td className="p-3 text-slate-700 align-top">{sec.supervisor || '—'}</td>
                        <td className="p-3 text-right font-bold tabular-nums text-[#0C447C] align-top">
                          {money(Number(sec.amount || 0))}
                        </td>
                      </tr>
                    ))}
                    <tr className="bg-blue-50 font-black text-[#0C447C] border-t-2 border-blue-200">
                      <td colSpan={3} className="p-3 text-right">
                        รวมงบประมาณประจำปี พ.ศ. {beYear(Number(current.PeriodYear))} ทั้งสิ้น
                      </td>
                      <td className="p-3 text-right tabular-nums text-base">{money(annualGrandTotal)} บาท</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              {annualSigners && (
                <div className="grid sm:grid-cols-3 gap-4 pt-2">
                  {[
                    { fallbackRole: 'ผู้ขอพิจารณาอนุมัติ', fallbackTitle: 'ผู้ช่วยกรรมการผู้จัดการ ฝ่ายการตลาด', signer: annualSigners.requester },
                    { fallbackRole: 'ผู้อนุมัติ', fallbackTitle: 'กรรมการบริหาร ฝ่ายขายและการตลาด', signer: annualSigners.approver },
                    { fallbackRole: 'รับทราบ', fallbackTitle: 'กรรมการบริหาร', signer: annualSigners.acknowledger },
                  ].map((box, idx) => (
                    <div key={idx} className="border rounded-xl p-4 text-center space-y-2 bg-slate-50/40">
                      <div className="text-xs font-bold text-[#0C447C]">{box.signer?.roleLabel || box.fallbackRole}</div>
                      <div className="border-b border-dashed border-slate-400 pt-8 mx-4" />
                      <div className="text-sm font-semibold text-slate-800 pt-1">
                        ( {box.signer?.name?.trim() ? box.signer.name : '............................................'} )
                      </div>
                      <div className="text-xs text-slate-500">
                        ตำแหน่ง {box.signer?.title?.trim() || box.fallbackTitle}
                      </div>
                    </div>
                  ))}
                </div>
              )}
              </>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid sm:grid-cols-3 gap-3">
                {[
                  ['วงเงินรายปี', allocations.reduce((s: number, a: any) => s + Number(a.Amount), 0)],
                  ['ประมาณการรวม', lines.reduce((s: number, l: any) => s + Number(l.Amount), 0)],
                  [
                    'วงเงินเหลือหลังประมาณการ',
                    allocations.reduce((s: number, a: any) => s + Number(a.Amount), 0) -
                      lines.reduce((s: number, l: any) => s + Number(l.Amount), 0),
                  ],
                ].map(([label, value]) => (
                  <div key={String(label)} className="bg-slate-50 p-3 rounded-lg text-right">
                    <p className="text-xs text-slate-500 text-left">{label}</p>
                    <strong className="tabular-nums">{money(Number(value))} บาท</strong>
                  </div>
                ))}
              </div>
              <div className="overflow-auto">
                <table className="w-full text-sm">
                  <thead className="bg-blue-50">
                    <tr>
                      <th className="text-left p-2">โครงการ</th>
                      <th className="text-left p-2">หมวดงบประมาณ</th>
                      <th className="text-right p-2">วงเงินโครงการ</th>
                      <th className="text-right p-2">ประมาณการ</th>
                      <th className="p-2">ผู้ร่วมงาน</th>
                    </tr>
                  </thead>
                  <tbody>
                    {projects.map((p: any) => (
                      <tr key={p.key} className="border-t">
                        <td className="p-2">
                          {p.title}
                          <div className="text-xs text-slate-400">{p.refDoc}</div>
                        </td>
                        <td className="p-2">{p.category}</td>
                        <td className="p-2 text-right tabular-nums">{money(p.budgetAmount)}</td>
                        <td className="p-2 text-right tabular-nums">
                          {money(
                            lines
                              .filter((l: any) => l.ProjectKey === p.key)
                              .reduce((s: number, l: any) => s + Number(l.Amount), 0)
                          )}
                        </td>
                        <td className="p-2 text-center">
                          {(p.internalParticipants?.length || 0) + (p.externalParticipants?.length || 0)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          <div className="space-y-3 pt-2 border-t print:hidden">
            <input
              aria-label="เหตุผลการดำเนินการ"
              className="border rounded-lg p-2 w-full"
              placeholder="เหตุผลการยื่น / พิจารณา / ยกเลิก / ลบหรือกู้คืน"
              maxLength={500}
              disabled={busy}
              value={reason}
              onChange={e => setReason(e.target.value)}
            />
            <div className="flex gap-2 flex-wrap">
              {!current.DeletedAt && (
                <>
                  {owned && canCreate && ['DRAFT', 'REJECTED'].includes(current.Status) && (
                    <button className="bg-[#0C447C] text-white rounded-lg px-3 py-2 text-sm" disabled={busy} onClick={() => execute('submit')}>
                      ยื่นตรวจสอบ
                    </button>
                  )}
                  {current.Status === 'PENDING' && (
                    <>
                      {!current.ReviewedAt && Number(current.AssignedReviewerId) === uid && actions.includes('budget.plan.review') && (
                        <button className="bg-blue-700 text-white rounded-lg px-3 py-2 text-sm" disabled={busy} onClick={() => execute('review')}>
                          ตรวจสอบและส่งอนุมัติ
                        </button>
                      )}
                      {current.ReviewedAt && Number(current.AssignedApproverId) === uid && actions.includes('budget.plan.approve') && (
                        <button className="bg-green-700 text-white rounded-lg px-3 py-2 text-sm" disabled={busy} onClick={() => execute('approve')}>
                          อนุมัติแผน
                        </button>
                      )}
                      {Number(current.ReviewedAt ? current.AssignedApproverId : current.AssignedReviewerId) === uid &&
                        actions.includes(current.ReviewedAt ? 'budget.plan.approve' : 'budget.plan.review') && (
                          <button className="border rounded-lg px-3 py-2 text-sm" disabled={busy} onClick={() => execute('reject')}>
                            ไม่อนุมัติ / ส่งคืน
                          </button>
                        )}
                    </>
                  )}
                  {owned && canCreate && ['DRAFT', 'PENDING', 'REJECTED'].includes(current.Status) && (
                    <button className="border rounded-lg px-3 py-2 text-sm" disabled={busy} onClick={() => execute('cancel')}>
                      ยกเลิกแผน
                    </button>
                  )}
                  {editable && (
                    <button className="border rounded-lg px-3 py-2 text-sm text-red-700 flex gap-1" disabled={busy} onClick={() => execute('delete')}>
                      <Trash2 size={16} />
                      ลบร่าง
                    </button>
                  )}
                  {!annualBudget && (
                    <>
                      <button className="border rounded-lg px-3 py-2 text-sm flex gap-1" disabled={busy} onClick={() => showReport('plan')}>
                        <Printer size={16} />
                        พิมพ์คำขอ
                      </button>
                      <button className="border rounded-lg px-3 py-2 text-sm flex gap-1" disabled={busy} onClick={() => showReport('plan', true)}>
                        <FileSpreadsheet size={16} />
                        Excel คำขอ
                      </button>
                    </>
                  )}
                </>
              )}
              {current.DeletedAt && canCreate && (owned || actions.includes('settings.manage')) && (
                <button className="border rounded-lg px-3 py-2 text-sm flex gap-1" disabled={busy} onClick={() => execute('restore')}>
                  <RotateCcw size={16} />
                  กู้คืนร่าง
                </button>
              )}
              <button
                className="border rounded-lg px-3 py-2 text-sm flex gap-1"
                disabled={busy}
                onClick={async () => {
                  try {
                    const r = await req<{ data: any[] }>(`/budget/plans/${current.PlanId}/history`);
                    setHistory(r.data);
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                <History size={16} />
                ประวัติการดำเนินการ
              </button>
            </div>
            {history && (
              <div className="text-sm border rounded-lg divide-y">
                <p className="p-2 font-bold">ประวัติล่าสุด (ไม่เกิน 200 รายการ)</p>
                {history.map(h => (
                  <div key={h.EventId} className="p-2">
                    {formatThaiDate(h.CreatedAt, true)} · {h.Action} · {h.ReasonText} · ผู้ใช้ {h.UserId}
                    {h.ActorUserId && String(h.ActorUserId) !== String(h.UserId) ? ` / ผู้ทำแทน ${h.ActorUserId}` : ''}
                  </div>
                ))}
                {!history.length && <p className="p-2 text-slate-500">ยังไม่มีประวัติ</p>}
              </div>
            )}
          </div>
        </section>
      )}

      {editor && (
        <BudgetPlanEditor
          initial={editor.form}
          branches={branches}
          branchLocked={!editor.isNew && !!current?.BranchPositionCode}
          budgetDefaults={budgetDefaults}
          orgDirectory={orgDirectory}
          editable={editor.isNew ? canCreate : Boolean(editable)}
          isNew={editor.isNew}
          onClose={() => setEditor(null)}
          onSave={async (form, saveReason) => {
            const p = await req<any>(`/budget/plans${editor.isNew ? '' : '/' + current.PlanId}`, {
              method: editor.isNew ? 'POST' : 'PUT',
              body: JSON.stringify({
                ...form,
                expectedDatabase: editor.database,
                expectedVersion: editor.isNew ? undefined : current.EditVersion,
                reason: saveReason,
              }),
            });
            setCurrent(p);
            setYear(beYear(Number(p.PeriodYear)));
            setEditor(null);
            setHistory(null);
            setNotice('บันทึกร่างงบประมาณประจำปีเรียบร้อยแล้ว');
            try {
              await list();
            } catch {
              setError('บันทึกแล้ว แต่โหลดรายชื่อใหม่ไม่สำเร็จ กรุณารีเฟรช');
            }
          }}
        />
      )}
      {cloneSource && (
        <BudgetPlanCloneModal
          sourcePlan={cloneSource}
          branches={branches}
          existingPlans={plans}
          database={cloneSource._budgetDatabase ?? budgetContext?.database}
          onClose={() => setCloneSource(null)}
          onCloned={(cloned, sourceId) => {
            const nextStatus = status !== 'ALL' && status !== 'DRAFT' ? 'ALL' : status;
            setCloneSource(null);
            setYear(beYear(Number(cloned.PeriodYear)));
            if (nextStatus !== status) setStatus(nextStatus);
            if (branch && branch !== cloned.BranchPositionCode) setBranch('');
            setSearch('');
            const hydrated = { ...cloned, _budgetDatabase: budgetContext?.database };
            setCurrent(hydrated);
            setPlanSectionTab('annual');
            setHistory(null);
            setReason('');
            setNotice(`Clone แผนสำเร็จ: คัดลอกแผน #${sourceId} → แผนใหม่ #${cloned.PlanId} (ร่าง)`);
            setEditor({
              form: readBudgetForm(cloned, budgetDefaults),
              isNew: false,
              database: budgetContext?.database,
            });
            // If status changed, the useEffect([status]) triggers list() cleanly.
            if (nextStatus === status) {
              list().catch(e => setError(e.message));
            }
          }}
        />
      )}
      {memoPreview && current && (
        <AnnualBudgetMemoModal plan={current} onClose={() => setMemoPreview(false)} />
      )}
      {print && <LegacyReportPdfModal data={print.data} template={print.template} onClose={() => setPrint(null)} />}
    </div>
  );
}
