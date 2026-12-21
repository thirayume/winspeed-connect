import { useMemo, useState } from 'react';
import { FileText, Printer, X } from 'lucide-react';
import { buildAnnualBudgetMemoModel, type AnnualBudgetMemoModel } from '../../utils/annualBudgetMemo';
import { downloadAnnualBudgetDocx } from '../../utils/annualBudgetDocx';
import { getDocHeaderConfig } from '../../utils/docHeaderSettings';
import { useDocumentIsoStamp } from '../../utils/isoStamp';

interface AnnualBudgetMemoModalProps {
  plan: any;
  onClose: () => void;
}

function escapeHtml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildPrintableA4Html(model: AnnualBudgetMemoModel, origin: string): string {
  const logoSrc =
    model.logoUrl && model.logoUrl.startsWith('data:') ? model.logoUrl : `${origin}/wf-logo.png`;

  const itemsHtml = model.items
    .map(item => {
      const bulletsHtml = item.bullets?.length
        ? `<ul class="bullets">${item.bullets.map(b => `<li>${escapeHtml(b.line)}</li>`).join('')}</ul>`
        : '';
      return `<li class="memo-item">
        <span class="item-no">${item.no}.</span>
        <div class="item-body">
          <div>${escapeHtml(item.text)}</div>
          ${bulletsHtml}
        </div>
      </li>`;
    })
    .join('');

  return `<!DOCTYPE html>
<html lang="th">
<head>
<meta charset="utf-8" />
<title>ขออนุมัติงบประมาณประจำปี พ.ศ. ${model.planYearBE}</title>
<style>
  @page {
    size: A4 portrait;
    margin: 14mm 16mm 14mm 16mm;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    font-family: "TH Sarabun New", "Sarabun", "Leelawadee UI", "Tahoma", sans-serif;
    color: #1f2937;
    background: #ffffff;
    font-size: 14.5pt;
    line-height: 1.38;
  }
  .page {
    min-height: 266mm;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
  }
  .letterhead {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-bottom: 16px;
  }
  .letterhead img {
    width: 78px;
    height: auto;
    object-fit: contain;
  }
  .letterhead-titles {
    flex: 1;
  }
  .company-th {
    font-size: 21pt;
    font-weight: 700;
    line-height: 1.1;
    border-bottom: 1px solid #64748b;
    padding-bottom: 2px;
    margin-bottom: 2px;
  }
  .company-en {
    font-size: 13pt;
    letter-spacing: 0.04em;
    color: #475569;
  }
  .opening {
    text-indent: 14mm;
    margin: 12px 0 10px 0;
  }
  .memo-list {
    list-style: none;
    margin: 0;
    padding: 0 0 0 8mm;
  }
  .memo-item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    margin-bottom: 4px;
  }
  .item-no {
    min-width: 18px;
  }
  .item-body {
    flex: 1;
  }
  .bullets {
    margin: 3px 0 6px 18px;
    padding: 0;
    list-style-type: disc;
  }
  .bullets li {
    margin: 1px 0;
  }
  .signatures {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
    margin-top: 24px;
    text-align: center;
    font-size: 13.5pt;
  }
  .sig-heading {
    margin-bottom: 34px;
  }
  .sig-line {
    line-height: 1.3;
  }
  .footer {
    border-top: 0.5px solid #cbd5e1;
    padding-top: 6px;
    margin-top: 18px;
    text-align: center;
    font-size: 8.5pt;
    line-height: 1.35;
    color: #64748b;
  }
  .iso-stamp {
    margin-top: 4px;
    text-align: right;
    font-size: 8.5pt;
    color: #475569;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
</style>
</head>
<body>
  <div class="page">
    <div>
      <header class="letterhead">
        <img src="${escapeHtml(logoSrc)}" alt="${escapeHtml(model.companyNameEn)}" />
        <div class="letterhead-titles">
          <div class="company-th">${escapeHtml(model.companyNameTh)}</div>
          <div class="company-en">${escapeHtml(model.companyNameEn)}</div>
        </div>
      </header>
      <p class="opening">${escapeHtml(model.openingParagraph)}</p>
      <ol class="memo-list">${itemsHtml}</ol>
      <section class="signatures">
        ${[model.signers.requester, model.signers.approver, model.signers.acknowledger]
          .map(
            s => `<div>
              <div class="sig-heading">${escapeHtml(s.heading)}</div>
              <div class="sig-line">${escapeHtml(s.nameLine)}</div>
              ${s.titleLine ? `<div class="sig-line">${escapeHtml(s.titleLine)}</div>` : ''}
              ${s.companyLine ? `<div class="sig-line">${escapeHtml(s.companyLine)}</div>` : ''}
            </div>`,
          )
          .join('')}
      </section>
    </div>
    <footer class="footer">
      <div>${escapeHtml(model.footerLineTh)}</div>
      <div>${escapeHtml(model.footerLineEn)}</div>
      ${model.isoStampLabel ? `<div class="iso-stamp" data-testid="doc-iso-stamp">${escapeHtml(model.isoStampLabel)}</div>` : ''}
    </footer>
  </div>
</body>
</html>`;
}

export function AnnualBudgetMemoModal({ plan, onClose }: AnnualBudgetMemoModalProps) {
  const isoStampLabel = useDocumentIsoStamp('budget-plan-approval');
  const [downloadingDocx, setDownloadingDocx] = useState(false);
  const [docxError, setDocxError] = useState('');
  const headerConfig = useMemo(() => getDocHeaderConfig('BUDGET_PLAN'), []);
  const model = useMemo(
    () => buildAnnualBudgetMemoModel(plan, headerConfig, { isoStampLabel }),
    [plan, headerConfig, isoStampLabel],
  );

  const handlePrintA4 = () => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = '0';
    document.body.appendChild(iframe);

    const doc = iframe.contentWindow?.document;
    if (!doc || !iframe.contentWindow) {
      document.body.removeChild(iframe);
      return;
    }
    doc.open();
    doc.write(buildPrintableA4Html(model, window.location.origin));
    doc.close();

    let printed = false;
    const triggerPrint = () => {
      if (printed) return;
      printed = true;
      iframe.contentWindow?.focus();
      iframe.contentWindow?.print();
      window.setTimeout(() => {
        if (document.body.contains(iframe)) {
          document.body.removeChild(iframe);
        }
      }, 1500);
    };

    iframe.onload = triggerPrint;
    window.setTimeout(triggerPrint, 300);
  };

  const handleExportDocx = async () => {
    if (downloadingDocx) return;
    setDownloadingDocx(true);
    setDocxError('');
    try {
      await downloadAnnualBudgetDocx(plan, headerConfig, { isoStampLabel });
    } catch (e) {
      setDocxError((e as Error).message || 'ไม่สามารถสร้างไฟล์ Word (.docx) ได้');
    } finally {
      setDownloadingDocx(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-[1px] flex flex-col p-3 sm:p-5 print:hidden"
      onMouseDown={e => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-5xl w-full mx-auto flex flex-col max-h-full overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b bg-slate-50">
          <div>
            <h3 className="font-bold text-slate-900 text-base">
              แบบพิมพ์บันทึกขออนุมัติงบประมาณประจำปี พ.ศ. {model.planYearBE}
            </h3>
            <p className="text-xs text-slate-500">
              แสดงตัวอย่างหน้า A4 เดียวตามแบบมาตรฐานบริษัท · สามารถ Export เป็น MS Word (.docx) เพื่อแก้ไขข้อความเพิ่มเติมได้
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={downloadingDocx}
              onClick={handleExportDocx}
              className="border border-blue-200 bg-blue-50 text-[#0C447C] hover:bg-blue-100 rounded-lg px-3 py-1.5 text-sm font-semibold flex items-center gap-1.5 disabled:opacity-60"
            >
              <FileText size={16} />
              {downloadingDocx ? 'กำลังสร้าง .docx...' : 'Export MS Word (.docx)'}
            </button>
            <button
              type="button"
              onClick={handlePrintA4}
              className="bg-[#0C447C] hover:bg-[#093562] text-white rounded-lg px-3 py-1.5 text-sm font-semibold flex items-center gap-1.5"
            >
              <Printer size={16} />
              พิมพ์เอกสาร (A4)
            </button>
            <button
              type="button"
              aria-label="ปิดตัวอย่างเอกสาร"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-200 hover:text-slate-800"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {docxError && (
          <div className="px-4 py-2 bg-rose-50 text-rose-700 text-xs border-b border-rose-200">
            {docxError}
          </div>
        )}

        <div className="flex-1 overflow-y-auto bg-slate-200/70 p-4 sm:p-8">
          <div
            className="bg-white mx-auto shadow-lg border border-slate-300 text-slate-800 flex flex-col justify-between"
            style={{
              width: 'min(100%, 210mm)',
              minHeight: '297mm',
              padding: '15mm 16mm 13mm 16mm',
              fontFamily: '"TH Sarabun New", "Sarabun", "Leelawadee UI", sans-serif',
            }}
          >
            <div className="space-y-4">
              <div className="flex items-center gap-4">
                <img
                  src={model.logoUrl || '/wf-logo.png'}
                  onError={e => {
                    const img = e.currentTarget;
                    if (!img.src.endsWith('/wf-logo.png')) img.src = '/wf-logo.png';
                  }}
                  alt={model.companyNameEn}
                  className="w-20 h-auto object-contain shrink-0"
                />
                <div className="flex-1">
                  <div className="text-2xl sm:text-[26px] font-bold tracking-tight text-slate-900 border-b border-slate-500 pb-0.5">
                    {model.companyNameTh}
                  </div>
                  <div className="text-sm sm:text-base tracking-wide text-slate-600 pt-0.5">
                    {model.companyNameEn}
                  </div>
                </div>
              </div>

              <p className="text-[15px] sm:text-base leading-relaxed indent-10 pt-2">
                {model.openingParagraph}
              </p>

              <ol className="space-y-1.5 pl-6 text-[15px] sm:text-base leading-relaxed">
                {model.items.map(item => (
                  <li key={item.key} className="flex items-start gap-2">
                    <span className="min-w-4 shrink-0">{item.no}.</span>
                    <div className="flex-1">
                      <div>{item.text}</div>
                      {item.bullets && item.bullets.length > 0 && (
                        <ul className="list-disc pl-7 mt-1 mb-1.5 space-y-0.5 text-[14.5px] sm:text-[15px]">
                          {item.bullets.map(b => (
                            <li key={b.region}>{b.line}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </li>
                ))}
              </ol>

              <div className="grid grid-cols-3 gap-4 pt-8 text-center text-sm sm:text-[15px]">
                {[model.signers.requester, model.signers.approver, model.signers.acknowledger].map(
                  (signer, idx) => (
                    <div key={idx} className="space-y-1">
                      <div className="pb-10 font-medium">{signer.heading}</div>
                      <div>{signer.nameLine}</div>
                      {signer.titleLine && <div className="text-slate-700">{signer.titleLine}</div>}
                      {signer.companyLine && <div className="text-slate-700">{signer.companyLine}</div>}
                    </div>
                  ),
                )}
              </div>
            </div>

            <div className="border-t border-slate-300 pt-2 mt-8 text-center text-[11px] leading-snug text-slate-500">
              <div>{model.footerLineTh}</div>
              <div>{model.footerLineEn}</div>
              {model.isoStampLabel && (
                <div
                  data-testid="doc-iso-stamp"
                  className="mt-1 text-right text-[10px] font-mono text-slate-600"
                >
                  {model.isoStampLabel}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
