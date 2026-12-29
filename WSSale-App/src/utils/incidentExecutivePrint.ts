import { formatThaiDate } from './date';
import { formatIsoStampLabel } from './isoStampFormat';
import {
  buildKanitFontFaceCss,
  buildSignatoryBoxesHtml,
  ECO_BW_PALETTE,
  escapeHtml,
  insertThaiWbrHtml,
  KANIT_FONT_FAMILY,
  SIGNATORY_BOXES_CSS,
  type PrintSignatoryItem,
} from './printTypography';
import type { ReportData, ResolvedReportTemplateDto } from '../services/api';

function cssString(value: string): string {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' '));
}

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

const INCIDENT_SIGNATORIES: PrintSignatoryItem[] = [
  { name: '', title: 'ผู้จัดทำ', showDate: true },
  { name: '', title: 'ผู้ตรวจสอบ', showDate: true },
  { name: '', title: 'ผู้อนุมัติ', showDate: true },
];

export function buildIncidentExecutivePrintHtml(
  data: ReportData,
  template?: ResolvedReportTemplateDto | null,
  includeDetails = true,
  origin?: string,
): string {
  const fontOrigin = origin ?? (typeof window !== 'undefined' ? window.location.origin : '');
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
  ]
    .filter(Boolean)
    .join(' · ');
  const isoStamp = formatIsoStampLabel(data.isoStamp);
  const showSignatures = template?.showSignatures === true;
  const periodLabel = filters.allDates
    ? 'ตั้งแต่เริ่มเก็บข้อมูลทั้งหมด'
    : `${filters.from ? formatThaiDate(String(filters.from), false) : '-'} ถึง ${filters.to ? formatThaiDate(String(filters.to), false) : '-'}`;

  const renderBucketRows = (list: BucketRow[], limit?: number) =>
    (limit ? list.slice(0, limit) : list)
      .map(
        b => `
      <tr>
        <td class="wrap">${insertThaiWbrHtml(b.label)}</td>
        <td class="num">${Number(b.total || 0).toLocaleString('en-US')}</td>
        <td class="num ${b.open > 0 ? 'warn' : ''}">${Number(b.open || 0).toLocaleString('en-US')}</td>
        <td class="num ok">${Number(b.ack || 0).toLocaleString('en-US')}</td>
        <td class="num ${b.highOpen > 0 ? 'danger' : ''}">${Number(b.highOpen || 0).toLocaleString('en-US')}</td>
        <td class="num">${Number(b.netOperationalTotal || 0).toLocaleString('en-US')}</td>
        <td class="num muted">${Number(b.noiseTotal || 0).toLocaleString('en-US')}</td>
        <td class="num">${Number(b.ackRatePct || 0).toFixed(1)}%</td>
        <td class="num">${Number(b.sharePct || 0).toFixed(1)}%</td>
      </tr>
    `,
      )
      .join('');

  const renderBucketTotalFoot = (
    list: BucketRow[],
    label = 'รวมทั้งสิ้น',
    forceFullShare = false,
  ) => {
    if (list.length === 0) return '';
    const sumTotal = list.reduce((s, b) => s + Number(b.total || 0), 0);
    const sumOpen = list.reduce((s, b) => s + Number(b.open || 0), 0);
    const sumAck = list.reduce((s, b) => s + Number(b.ack || 0), 0);
    const sumHighOpen = list.reduce((s, b) => s + Number(b.highOpen || 0), 0);
    const sumNet = list.reduce((s, b) => s + Number(b.netOperationalTotal || 0), 0);
    const sumNoise = list.reduce((s, b) => s + Number(b.noiseTotal || 0), 0);
    const weightedAckPct = sumTotal > 0 ? (sumAck / sumTotal) * 100 : 0;
    const sumSharePct = list.reduce((s, b) => s + Number(b.sharePct || 0), 0);
    const shareText = forceFullShare
      ? sumTotal > 0
        ? '100.0%'
        : '0.0%'
      : `${sumSharePct.toFixed(1)}%`;
    return `
      <tfoot>
        <tr class="total-row">
          <td>${escapeHtml(label)}</td>
          <td class="num">${sumTotal.toLocaleString('en-US')}</td>
          <td class="num ${sumOpen > 0 ? 'warn' : ''}">${sumOpen.toLocaleString('en-US')}</td>
          <td class="num ok">${sumAck.toLocaleString('en-US')}</td>
          <td class="num ${sumHighOpen > 0 ? 'danger' : ''}">${sumHighOpen.toLocaleString('en-US')}</td>
          <td class="num">${sumNet.toLocaleString('en-US')}</td>
          <td class="num muted">${sumNoise.toLocaleString('en-US')}</td>
          <td class="num">${weightedAckPct.toFixed(1)}%</td>
          <td class="num">${shareText}</td>
        </tr>
      </tfoot>`;
  };

  const topTypeRows = byType.slice(0, 12);
  const topSalesRows = bySales.slice(0, 12);

  const headAndKpisHtml = `
  <div class="head">
    <div class="head-main">
      <div class="brand">${insertThaiWbrHtml(companyTitle)}</div>
      <div class="title">รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร (Executive Rule Incidents)</div>
      <div class="sub">${insertThaiWbrHtml([subInfo, `ช่วงข้อมูล: ${periodLabel}`, `สถานะ: ${String(filters.status || 'ALL')}`, `ซ่อน Noise: ${filters.excludeNoise ? 'ใช่' : 'ไม่'}`].filter(Boolean).join(' · '))}</div>
    </div>
    <div class="iso">
      <div>พิมพ์เมื่อ: ${escapeHtml(formatThaiDate(new Date().toISOString(), true))}</div>
      ${isoStamp ? `<div><strong>${escapeHtml(isoStamp)}</strong></div>` : ''}
      <div>จัดกลุ่ม: ${insertThaiWbrHtml(groupByLabel)}</div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">เหตุการณ์ทั้งหมด</div><div class="val">${Number(kpis.total || 0).toLocaleString('en-US')}</div><div class="hint">HIGH รวม ${Number(kpis.highTotal || 0).toLocaleString('en-US')} รายการ</div></div>
    <div class="kpi ${Number(kpis.open || 0) > 0 ? 'kpi-emphasis' : ''}"><div class="lbl">รอตรวจ (OPEN)</div><div class="val ${Number(kpis.open || 0) > 0 ? 'warn' : ''}">${Number(kpis.open || 0).toLocaleString('en-US')}</div><div class="hint">HIGH ค้าง ${Number(kpis.highOpen || 0).toLocaleString('en-US')} รายการ</div></div>
    <div class="kpi"><div class="lbl">ตรวจแล้ว (ACK)</div><div class="val ok">${Number(kpis.ack || 0).toLocaleString('en-US')}</div><div class="hint">อัตราปิดงาน ${Number(kpis.ackRatePct || 0).toFixed(1)}%</div></div>
    <div class="kpi"><div class="lbl">ปฏิบัติการสุทธิ</div><div class="val">${Number(kpis.netOperationalTotal || 0).toLocaleString('en-US')}</div><div class="hint">Noise (FP/Cutover) ${Number(kpis.noiseTotal || 0).toLocaleString('en-US')}</div></div>
    <div class="kpi ${Number(kpis.openOver7Days || 0) > 0 ? 'kpi-emphasis' : ''}"><div class="lbl">ค้างเกิน 7 วัน</div><div class="val ${Number(kpis.openOver7Days || 0) > 0 ? 'danger' : ''}">${Number(kpis.openOver7Days || 0).toLocaleString('en-US')}</div><div class="hint">เฉลี่ยปิดงาน ${kpis.avgAckHours == null ? '-' : `${Number(kpis.avgAckHours).toFixed(1)} ชม.`}</div></div>
  </div>`;

  const groupedSectionHtml = `
  <h3>สรุป${insertThaiWbrHtml(groupByLabel)}</h3>
  <table class="tbl">
    <thead>
      <tr>
        <th>กลุ่ม</th>
        <th class="num">ทั้งหมด</th>
        <th class="num">รอตรวจ</th>
        <th class="num">ตรวจแล้ว</th>
        <th class="num">HIGH ค้าง</th>
        <th class="num">ปฏิบัติการสุทธิ</th>
        <th class="num">Noise</th>
        <th class="num">ปิดงาน %</th>
        <th class="num">สัดส่วน %</th>
      </tr>
    </thead>
    <tbody>${renderBucketRows(grouped)}</tbody>
    ${renderBucketTotalFoot(grouped, 'รวมทั้งสิ้น', true)}
  </table>`;

  const topTypeSectionHtml = `
  <h3>สรุปตามประเภทเหตุการณ์ (Top 12)</h3>
  <table class="tbl">
    <thead>
      <tr>
        <th>ประเภท</th>
        <th class="num">ทั้งหมด</th>
        <th class="num">รอตรวจ</th>
        <th class="num">ตรวจแล้ว</th>
        <th class="num">HIGH ค้าง</th>
        <th class="num">สุทธิ</th>
        <th class="num">Noise</th>
        <th class="num">ปิด %</th>
        <th class="num">สัดส่วน %</th>
      </tr>
    </thead>
    <tbody>${renderBucketRows(topTypeRows)}</tbody>
    ${renderBucketTotalFoot(topTypeRows, `รวมที่แสดง (${topTypeRows.length} ประเภท)`, topTypeRows.length === byType.length)}
  </table>`;

  const topSalesSectionHtml = `
  <h3>สรุปตามพนักงานขาย (Top 12)</h3>
  <table class="tbl">
    <thead>
      <tr>
        <th>พนักงานขาย</th>
        <th class="num">ทั้งหมด</th>
        <th class="num">รอตรวจ</th>
        <th class="num">ตรวจแล้ว</th>
        <th class="num">HIGH ค้าง</th>
        <th class="num">สุทธิ</th>
        <th class="num">Noise</th>
        <th class="num">ปิด %</th>
        <th class="num">สัดส่วน %</th>
      </tr>
    </thead>
    <tbody>${renderBucketRows(topSalesRows)}</tbody>
    ${renderBucketTotalFoot(topSalesRows, `รวมที่แสดง (${topSalesRows.length} คน)`, topSalesRows.length === bySales.length)}
  </table>`;

  const sigHtml = showSignatures
    ? `<div class="wf-sig-pin-bottom">${buildSignatoryBoxesHtml(INCIDENT_SIGNATORIES)}</div>`
    : '';

  const splitSummary = grouped.length + topTypeRows.length > 6;
  const summaryHtml = showSignatures
    ? splitSummary
      ? `
        ${headAndKpisHtml}
        ${groupedSectionHtml}
        ${topTypeSectionHtml}
        <section class="summary-tail-page">
          <div class="summary-content">
            ${topSalesSectionHtml}
          </div>
          ${sigHtml}
        </section>`
      : `
        <section class="summary-single-page">
          <div class="summary-content">
            ${headAndKpisHtml}
            ${groupedSectionHtml}
            ${topTypeSectionHtml}
            ${topSalesSectionHtml}
          </div>
          ${sigHtml}
        </section>`
    : `
      ${headAndKpisHtml}
      ${groupedSectionHtml}
      ${topTypeSectionHtml}
      ${topSalesSectionHtml}`;

  const detailRows = (data.rows || []).slice(0, 300);
  const detailSection =
    includeDetails && detailRows.length > 0
      ? `
    <div class="page-break"></div>
    <h3>ภาคผนวก: รายการละเอียดเหตุการณ์ผิดกฎ (${detailRows.length}${data.rows.length > 300 ? ` จากทั้งหมด ${data.rows.length}` : ''} รายการ)</h3>
    <table class="tbl appendix">
      <thead>
        <tr>
          <th class="nw">เกิดเมื่อ</th>
          <th class="nw">ระดับ</th>
          <th>เรื่อง</th>
          <th class="nw">เอกสาร</th>
          <th>ลูกค้า</th>
          <th>พนักงานขาย</th>
          <th class="nw">สถานะ</th>
          <th class="nw">หมวด</th>
          <th>ผู้ตรวจ / ผลการตรวจ</th>
        </tr>
      </thead>
      <tbody>
        ${detailRows
          .map(
            r => `
          <tr>
            <td class="nw">${escapeHtml(r.OccurredAt ? formatThaiDate(String(r.OccurredAt), true) : '-')}</td>
            <td class="nw">${escapeHtml(r.Severity || '-')}</td>
            <td class="wrap">${insertThaiWbrHtml(r.TypeLabel || r.IncidentType)}</td>
            <td class="nw mono">${escapeHtml(r.DocuNo || '-')}</td>
            <td class="wrap">${insertThaiWbrHtml(r.CustName || '-')}</td>
            <td class="wrap">${insertThaiWbrHtml(r.SalesName || '-')}</td>
            <td class="nw">${insertThaiWbrHtml(r.StatusLabel || r.Status)}</td>
            <td class="nw">${insertThaiWbrHtml(r.AuditCategoryLabel || '-')}</td>
            <td class="wrap">${insertThaiWbrHtml([r.AckByName, r.AckNote].filter(Boolean).join(': ') || '-')}</td>
          </tr>
        `,
          )
          .join('')}
      </tbody>
    </table>
  `
      : '';

  const bottomRightPrefix = isoStamp ? `${isoStamp}  ·  หน้า ` : 'หน้า ';

  return `<!doctype html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร</title>
<style>
  ${buildKanitFontFaceCss(fontOrigin)}
  ${SIGNATORY_BOXES_CSS}
  @page {
    size: A4 landscape;
    margin: 6mm 6mm 11mm 6mm;
    @bottom-left {
      content: ${cssString('รายงานวิเคราะห์เหตุการณ์ผิดกฎสำหรับผู้บริหาร')};
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      color: ${ECO_BW_PALETTE.textSecondary};
    }
    @bottom-right {
      content: ${cssString(bottomRightPrefix)} counter(page) " / " counter(pages);
      font-family: ${KANIT_FONT_FAMILY};
      font-size: 8.5pt;
      color: ${ECO_BW_PALETTE.textSecondary};
    }
  }
  * { box-sizing: border-box; }
  html, body {
    font-family: ${KANIT_FONT_FAMILY};
    font-weight: 400;
    color: ${ECO_BW_PALETTE.textPrimary};
    background: #ffffff;
    font-size: 10pt;
    line-height: 1.28;
    margin: 0;
    padding: 0;
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
  .summary-single-page {
    min-height: 191.5mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .summary-tail-page {
    break-before: page;
    page-break-before: always;
    min-height: 191.5mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .summary-content {
    flex: 1 0 auto;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 2px solid ${ECO_BW_PALETTE.borderStrong};
    padding-bottom: 4px;
    margin-bottom: 6px;
    gap: 10px;
  }
  .head-main {
    flex: 1;
    min-width: 0;
  }
  .brand {
    font-size: 13pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
    line-height: 1.2;
  }
  .title {
    font-size: 12pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
    margin-top: 1px;
    line-height: 1.22;
  }
  .sub {
    font-size: 9pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    margin-top: 2px;
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
  }
  .iso {
    text-align: right;
    font-size: 9pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    white-space: nowrap;
  }
  .kpis {
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    gap: 5px;
    margin-bottom: 7px;
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .kpi {
    border: 1px solid ${ECO_BW_PALETTE.border};
    padding: 4px 7px;
    background: ${ECO_BW_PALETTE.subHeaderBg};
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 4px;
    flex-wrap: wrap;
  }
  .kpi.kpi-emphasis {
    border-left: 3px solid ${ECO_BW_PALETTE.borderStrong};
    background: ${ECO_BW_PALETTE.highlightBg};
  }
  .kpi .lbl {
    font-size: 9pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    font-weight: 600;
  }
  .kpi .val {
    font-size: 12.5pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
    line-height: 1.15;
    font-variant-numeric: tabular-nums;
  }
  .kpi .val.warn {
    text-decoration: underline;
  }
  .kpi .val.danger {
    text-decoration-line: underline;
    text-decoration-style: double;
  }
  .kpi .hint {
    font-size: 8.5pt;
    color: ${ECO_BW_PALETTE.textSecondary};
    width: 100%;
    margin-top: 1px;
  }
  h3 {
    font-size: 10.5pt;
    font-weight: 700;
    color: ${ECO_BW_PALETTE.textPrimary};
    margin: 8px 0 3px;
    padding-bottom: 2px;
    border-bottom: 1px solid ${ECO_BW_PALETTE.borderStrong};
    break-after: avoid;
    page-break-after: avoid;
  }
  .tbl {
    width: 100%;
    border-collapse: collapse;
    margin-bottom: 7px;
    font-size: 10pt;
    line-height: 1.25;
  }
  .tbl thead {
    display: table-header-group;
  }
  .tbl tfoot {
    display: table-row-group;
  }
  .tbl tr {
    break-inside: avoid;
    page-break-inside: avoid;
  }
  .tbl th, .tbl td {
    border: 1px solid ${ECO_BW_PALETTE.border};
    padding: 2.5px 4px;
    text-align: left;
    vertical-align: top;
  }
  .tbl th {
    background: ${ECO_BW_PALETTE.primaryHeaderBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    font-weight: 700;
    border-color: ${ECO_BW_PALETTE.border};
  }
  .tbl tbody tr:nth-child(even) td {
    background: ${ECO_BW_PALETTE.zebraBg};
  }
  .tbl tfoot tr.total-row td {
    background: ${ECO_BW_PALETTE.grandTotalBg};
    color: ${ECO_BW_PALETTE.textPrimary};
    font-weight: 700;
    border-top: 1.5px solid ${ECO_BW_PALETTE.borderStrong};
    border-bottom: 3px double ${ECO_BW_PALETTE.borderStrong};
  }
  .tbl.appendix {
    font-size: 9.5pt;
    line-height: 1.22;
  }
  .tbl.appendix th, .tbl.appendix td {
    padding: 2px 3.5px;
  }
  .wrap {
    word-break: normal;
    overflow-wrap: break-word;
    line-break: strict;
  }
  .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  .nw {
    white-space: nowrap;
  }
  .mono {
    font-family: ui-monospace, Consolas, monospace;
  }
  .warn {
    font-weight: 700;
    text-decoration: underline;
  }
  .ok {
    font-weight: 700;
  }
  .danger {
    font-weight: 700;
    text-decoration-line: underline;
    text-decoration-style: double;
  }
  .muted {
    color: ${ECO_BW_PALETTE.textSecondary};
    font-style: italic;
  }
  .page-break {
    break-before: page;
    page-break-before: always;
  }
</style>
</head>
<body>
  ${summaryHtml}
  ${detailSection}
</body>
</html>`;
}

export function openIncidentExecutivePrint(
  data: ReportData,
  template?: ResolvedReportTemplateDto | null,
  includeDetails = true,
): void {
  const html = buildIncidentExecutivePrintHtml(
    data,
    template,
    includeDetails,
    typeof window !== 'undefined' ? window.location.origin : '',
  );
  const win = window.open('', '_blank', 'width=1200,height=800');
  if (!win) return;
  win.document.open();
  win.document.write(html);
  win.document.close();

  let printed = false;
  const triggerPrint = () => {
    if (printed) return;
    printed = true;
    win.focus();
    win.print();
  };

  const ready = win.document.fonts?.ready;
  if (ready && typeof ready.then === 'function') {
    Promise.resolve(ready).finally(() => win.setTimeout(triggerPrint, 60));
    win.setTimeout(triggerPrint, 1800);
  } else {
    win.setTimeout(triggerPrint, 300);
  }
}
