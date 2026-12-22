import { formatThaiDate } from './date';
import type { ReportData, ResolvedReportTemplateDto } from '../services/api';

const esc = (v: unknown): string =>
  String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

interface BucketRow {
  key: string;
  label: string;
  severity?: string;
  empCode?: string;
  total: number;
  open: number;
  ack: number;
  highTotal: number;
  highOpen: number;
  netOperationalTotal: number;
  noiseTotal: number;
  ackRatePct: number;
  sharePct: number;
}

export function buildIncidentExecutivePrintHtml(
  data: ReportData,
  template?: ResolvedReportTemplateDto | null,
  includeDetails = true,
): string {
  const metaRec = (data.meta || {}) as Record<string, unknown>;
  const summary = (metaRec.executiveSummary || {}) as Record<string, unknown>;
  const kpis = (summary.kpis || {}) as Record<string, unknown>;
  const filters = (data.meta?.filters || {}) as Record<string, unknown>;
  const byType = (summary.byType || []) as BucketRow[];
  const bySales = (summary.bySalesperson || []) as BucketRow[];
  const grouped = (summary.groupedRows || []) as BucketRow[];
  const groupByLabel = String(summary.groupByLabel || 'ตามประเภทเหตุการณ์');
  const header = (template?.header || {}) as { companyNameTh?: string; branchNameTh?: string; taxId?: string };
  const companyTitle = header.companyNameTh ?? 'บริษัท เวิลด์ เฟอท จำกัด';
  const subInfo = [
    header.branchNameTh ? `สาขา: ${header.branchNameTh}` : '',
    header.taxId ? `เลขประจำตัวผู้เสียภาษี: ${header.taxId}` : '',
  ].filter(Boolean).join(' · ');
  const isoStamp = data.isoStamp
    ? `${data.isoStamp.code} Rev.${data.isoStamp.revision} ${data.isoStamp.effectiveDate ? formatThaiDate(data.isoStamp.effectiveDate, false) : ''}`.trim()
    : '';
  const periodLabel = filters.allDates
    ? 'ตั้งแต่เริ่มเก็บข้อมูลทั้งหมด'
    : `${filters.from ? formatThaiDate(String(filters.from), false) : '-'} ถึง ${filters.to ? formatThaiDate(String(filters.to), false) : '-'}`;

  const renderBucketRows = (list: BucketRow[], limit?: number) =>
    (limit ? list.slice(0, limit) : list).map(b => `
      <tr>
        <td>${esc(b.label)}</td>
        <td class="num">${Number(b.total || 0).toLocaleString('en-US')}</td>
        <td class="num ${b.open > 0 ? 'warn' : ''}">${Number(b.open || 0).toLocaleString('en-US')}</td>
        <td class="num ok">${Number(b.ack || 0).toLocaleString('en-US')}</td>
        <td class="num ${b.highOpen > 0 ? 'danger' : ''}">${Number(b.highOpen || 0).toLocaleString('en-US')}</td>
        <td class="num">${Number(b.netOperationalTotal || 0).toLocaleString('en-US')}</td>
        <td class="num muted">${Number(b.noiseTotal || 0).toLocaleString('en-US')}</td>
        <td class="num">${Number(b.ackRatePct || 0).toFixed(1)}%</td>
        <td class="num">${Number(b.sharePct || 0).toFixed(1)}%</td>
      </tr>
    `).join('');

  const detailRows = (data.rows || []).slice(0, 300);
  const detailSection = includeDetails && detailRows.length > 0 ? `
    <div class="page-break"></div>
    <h3>ภาคผนวก: รายการละเอียดเหตุการณ์ผิดกฎ (${detailRows.length}${data.rows.length > 300 ? ` จากทั้งหมด ${data.rows.length}` : ''} รายการ)</h3>
    <table class="tbl compact">
      <thead>
        <tr>
          <th>เกิดเมื่อ</th><th>ระดับ</th><th>เรื่อง</th><th>เอกสาร</th><th>ลูกค้า</th><th>พนักงานขาย</th><th>สถานะ</th><th>หมวด</th><th>ผู้ตรวจ / ผลการตรวจ</th>
        </tr>
      </thead>
      <tbody>
        ${detailRows.map(r => `
          <tr>
            <td class="nw">${esc(r.OccurredAt ? formatThaiDate(String(r.OccurredAt), true) : '-')}</td>
            <td class="nw">${esc(r.Severity || '-')}</td>
            <td>${esc(r.TypeLabel || r.IncidentType)}</td>
            <td class="nw mono">${esc(r.DocuNo || '-')}</td>
            <td>${esc(r.CustName || '-')}</td>
            <td class="nw">${esc(r.SalesName || '-')}</td>
            <td class="nw">${esc(r.StatusLabel || r.Status)}</td>
            <td class="nw">${esc(r.AuditCategoryLabel || '-')}</td>
            <td>${esc([r.AckByName, r.AckNote].filter(Boolean).join(': ') || '-')}</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  ` : '';

  return `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร</title>
<style>
  @page { size: A4 landscape; margin: 10mm 11mm; }
  * { box-sizing: border-box; }
  body { font-family: 'Sarabun', 'Noto Sans Thai', Tahoma, sans-serif; color: #1f2937; font-size: 10.5px; margin: 0; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #0C447C; padding-bottom: 6px; margin-bottom: 10px; }
  .brand { font-size: 15px; font-weight: 800; color: #0C447C; }
  .title { font-size: 13px; font-weight: 700; margin-top: 2px; }
  .sub { font-size: 9.5px; color: #4b5563; margin-top: 2px; }
  .iso { text-align: right; font-size: 9.5px; color: #374151; }
  .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 12px; }
  .kpi { border: 1px solid #d1d5db; border-radius: 6px; padding: 7px 9px; background: #f9fafb; }
  .kpi .lbl { font-size: 9px; color: #6b7280; }
  .kpi .val { font-size: 16px; font-weight: 800; color: #0C447C; margin-top: 2px; }
  .kpi .val.warn { color: #b45309; }
  .kpi .val.ok { color: #15803d; }
  .kpi .val.danger { color: #b91c1c; }
  .kpi .hint { font-size: 8.5px; color: #6b7280; margin-top: 2px; }
  h3 { font-size: 11px; color: #0C447C; margin: 10px 0 4px; }
  .grid2 { display: grid; grid-template-columns: 1.2fr 1fr; gap: 10px; }
  .tbl { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
  .tbl th, .tbl td { border: 1px solid #d1d5db; padding: 3.5px 5px; text-align: left; vertical-align: top; }
  .tbl th { background: #eff6ff; color: #0C447C; font-weight: 700; font-size: 9.5px; white-space: nowrap; }
  .tbl.compact th, .tbl.compact td { font-size: 8.5px; padding: 2.5px 4px; }
  .num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .nw { white-space: nowrap; }
  .mono { font-family: ui-monospace, Consolas, monospace; }
  .warn { color: #b45309; font-weight: 700; }
  .ok { color: #15803d; font-weight: 700; }
  .danger { color: #b91c1c; font-weight: 700; }
  .muted { color: #6b7280; }
  .sigs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 20px; margin-top: 18px; page-break-inside: avoid; }
  .sig { text-align: center; padding-top: 24px; border-top: 1px dashed #9ca3af; font-size: 9.5px; color: #374151; margin-top: 18px; }
  .page-break { page-break-before: always; }
</style>
</head>
<body>
  <div class="head">
    <div>
      <div class="brand">${esc(companyTitle)}</div>
      <div class="title">รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร (Executive Rule Incidents)</div>
      <div class="sub">${esc(subInfo)} · ช่วงข้อมูล: ${esc(periodLabel)} · สถานะ: ${esc(filters.status || 'ALL')} · ซ่อน Noise: ${filters.excludeNoise ? 'ใช่' : 'ไม่'}</div>
    </div>
    <div class="iso">
      <div>พิมพ์เมื่อ: ${esc(formatThaiDate(new Date().toISOString(), true))}</div>
      ${isoStamp ? `<div><strong>${esc(isoStamp)}</strong></div>` : ''}
      <div>จัดกลุ่ม: ${esc(groupByLabel)}</div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">เหตุการณ์ทั้งหมด</div><div class="val">${Number(kpis.total || 0).toLocaleString('en-US')}</div><div class="hint">HIGH รวม ${Number(kpis.highTotal || 0).toLocaleString('en-US')} รายการ</div></div>
    <div class="kpi"><div class="lbl">รอตรวจ (OPEN)</div><div class="val warn">${Number(kpis.open || 0).toLocaleString('en-US')}</div><div class="hint">HIGH ค้าง ${Number(kpis.highOpen || 0).toLocaleString('en-US')} รายการ</div></div>
    <div class="kpi"><div class="lbl">ตรวจแล้ว (ACK)</div><div class="val ok">${Number(kpis.ack || 0).toLocaleString('en-US')}</div><div class="hint">อัตราปิดงาน ${Number(kpis.ackRatePct || 0).toFixed(1)}%</div></div>
    <div class="kpi"><div class="lbl">ปฏิบัติการสุทธิ</div><div class="val">${Number(kpis.netOperationalTotal || 0).toLocaleString('en-US')}</div><div class="hint">Noise (FP/Cutover) ${Number(kpis.noiseTotal || 0).toLocaleString('en-US')}</div></div>
    <div class="kpi"><div class="lbl">ค้างเกิน 7 วัน</div><div class="val ${Number(kpis.openOver7Days || 0) > 0 ? 'danger' : ''}">${Number(kpis.openOver7Days || 0).toLocaleString('en-US')}</div><div class="hint">เฉลี่ยปิดงาน ${kpis.avgAckHours == null ? '-' : `${Number(kpis.avgAckHours).toFixed(1)} ชม.`}</div></div>
  </div>

  <h3>สรุป${esc(groupByLabel)}</h3>
  <table class="tbl">
    <thead>
      <tr>
        <th>กลุ่ม</th><th class="num">ทั้งหมด</th><th class="num">รอตรวจ</th><th class="num">ตรวจแล้ว</th><th class="num">HIGH ค้าง</th><th class="num">ปฏิบัติการสุทธิ</th><th class="num">Noise</th><th class="num">ปิดงาน %</th><th class="num">สัดส่วน %</th>
      </tr>
    </thead>
    <tbody>${renderBucketRows(grouped)}</tbody>
  </table>

  <div class="grid2">
    <div>
      <h3>สรุปตามประเภทเหตุการณ์ (Top 12)</h3>
      <table class="tbl compact">
        <thead><tr><th>ประเภท</th><th class="num">ทั้งหมด</th><th class="num">รอตรวจ</th><th class="num">ตรวจแล้ว</th><th class="num">HIGH ค้าง</th><th class="num">สุทธิ</th><th class="num">Noise</th><th class="num">ปิด %</th><th class="num">สัดส่วน %</th></tr></thead>
        <tbody>${renderBucketRows(byType, 12)}</tbody>
      </table>
    </div>
    <div>
      <h3>สรุปตามพนักงานขาย (Top 12)</h3>
      <table class="tbl compact">
        <thead><tr><th>พนักงานขาย</th><th class="num">ทั้งหมด</th><th class="num">รอตรวจ</th><th class="num">ตรวจแล้ว</th><th class="num">HIGH ค้าง</th><th class="num">สุทธิ</th><th class="num">Noise</th><th class="num">ปิด %</th><th class="num">สัดส่วน %</th></tr></thead>
        <tbody>${renderBucketRows(bySales, 12)}</tbody>
      </table>
    </div>
  </div>

  <div class="sigs">
    <div><div class="sig">ผู้จัดทำ (........................................)</div></div>
    <div><div class="sig">ผู้ตรวจสอบ (........................................)</div></div>
    <div><div class="sig">ผู้อนุมัติ (........................................)</div></div>
  </div>

  ${detailSection}
</body>
</html>`;
}

export function openIncidentExecutivePrint(
  data: ReportData,
  template?: ResolvedReportTemplateDto | null,
  includeDetails = true,
): void {
  const html = buildIncidentExecutivePrintHtml(data, template, includeDetails);
  const win = window.open('', '_blank', 'width=1200,height=800');
  if (!win) return;
  win.document.open();
  win.document.write(html);
  win.document.close();
  win.focus();
  setTimeout(() => { win.print(); }, 250);
}
