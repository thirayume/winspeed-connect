import { buildAnnualBudgetMemoModel, type AnnualBudgetMemoModel, type AnnualBudgetMemoSigner } from './annualBudgetMemo.ts';
import type { DocHeaderConfig } from './docHeaderSettings.ts';

interface ZipEntryInput {
  name: string;
  data: Uint8Array;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeU16LE(view: DataView, offset: number, val: number) {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32LE(view: DataView, offset: number, val: number) {
  view.setUint32(offset, val >>> 0, true);
}

/**
 * Pure TypeScript PKZIP 2.0 STORE (method 0) archive writer compatible with Node.js and browsers.
 */
export function createZipArchive(entries: ZipEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const sum = crc32(data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    writeU32LE(lv, 0, 0x04034b50); // Local file header signature
    writeU16LE(lv, 4, 20); // Version needed to extract (2.0)
    writeU16LE(lv, 6, 0x0800); // UTF-8 filename flag
    writeU16LE(lv, 8, 0); // STORE (method 0)
    writeU16LE(lv, 10, 0); // Mod time
    writeU16LE(lv, 12, 0x5421); // Mod date
    writeU32LE(lv, 14, sum);
    writeU32LE(lv, 18, data.length);
    writeU32LE(lv, 22, data.length);
    writeU16LE(lv, 26, nameBytes.length);
    writeU16LE(lv, 28, 0); // Extra length
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    writeU32LE(cv, 0, 0x02014b50); // Central directory file header
    writeU16LE(cv, 4, 20); // Version made by
    writeU16LE(cv, 6, 20); // Version needed
    writeU16LE(cv, 8, 0x0800); // UTF-8
    writeU16LE(cv, 10, 0); // STORE
    writeU16LE(cv, 12, 0);
    writeU16LE(cv, 14, 0x5421);
    writeU32LE(cv, 16, sum);
    writeU32LE(cv, 20, data.length);
    writeU32LE(cv, 24, data.length);
    writeU16LE(cv, 28, nameBytes.length);
    writeU16LE(cv, 30, 0);
    writeU16LE(cv, 32, 0);
    writeU16LE(cv, 34, 0);
    writeU16LE(cv, 36, 0);
    writeU32LE(cv, 38, 0);
    writeU32LE(cv, 42, offset);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  writeU32LE(ev, 0, 0x06054b50); // End of central directory
  writeU16LE(ev, 4, 0);
  writeU16LE(ev, 6, 0);
  writeU16LE(ev, 8, entries.length);
  writeU16LE(ev, 10, entries.length);
  writeU32LE(ev, 12, centralSize);
  writeU32LE(ev, 16, offset);
  writeU16LE(ev, 20, 0);

  const totalLength = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  for (const part of centralParts) {
    out.set(part, cursor);
    cursor += part.length;
  }
  out.set(eocd, cursor);
  return out;
}

export function escapeXml(value: string): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function isPngBytes(bytes?: Uint8Array | null): bytes is Uint8Array {
  return Boolean(
    bytes &&
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47,
  );
}

function buildContentTypesXml(hasLogo: boolean): string {
  const pngDecl = hasLogo ? `<Default Extension="png" ContentType="image/png"/>` : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${pngDecl}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>
</Types>`;
}

function buildRootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;
}

function buildDocumentRelsXml(hasLogo: boolean): string {
  const logoRel = hasLogo
    ? `\n  <Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>${logoRel}
</Relationships>`;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="TH Sarabun New" w:hAnsi="TH Sarabun New" w:cs="TH Sarabun New" w:eastAsia="TH Sarabun New"/>
        <w:color w:val="1F2937"/>
        <w:sz w:val="30"/>
        <w:szCs w:val="30"/>
        <w:lang w:val="en-US" w:bidi="th-TH"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="60" w:line="260" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
</w:styles>`;
}

function buildFooterXml(model: AnnualBudgetMemoModel): string {
  const isoStampPara = model.isoStampLabel
    ? `
  <w:p>
    <w:pPr>
      <w:spacing w:before="20" w:after="0" w:line="220" w:lineRule="auto"/>
      <w:jc w:val="right"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="TH Sarabun New" w:hAnsi="TH Sarabun New" w:cs="TH Sarabun New"/>
        <w:color w:val="475569"/>
        <w:sz w:val="17"/>
        <w:szCs w:val="17"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(model.isoStampLabel)}</w:t>
    </w:r>
  </w:p>`
    : '';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr>
      <w:pBdr>
        <w:top w:val="single" w:sz="4" w:space="4" w:color="CBD5E1"/>
      </w:pBdr>
      <w:spacing w:before="40" w:after="20" w:line="220" w:lineRule="auto"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="TH Sarabun New" w:hAnsi="TH Sarabun New" w:cs="TH Sarabun New"/>
        <w:color w:val="64748B"/>
        <w:sz w:val="17"/>
        <w:szCs w:val="17"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(model.footerLineTh)}</w:t>
    </w:r>
  </w:p>
  <w:p>
    <w:pPr>
      <w:spacing w:before="0" w:after="0" w:line="220" w:lineRule="auto"/>
      <w:jc w:val="center"/>
    </w:pPr>
    <w:r>
      <w:rPr>
        <w:rFonts w:ascii="TH Sarabun New" w:hAnsi="TH Sarabun New" w:cs="TH Sarabun New"/>
        <w:color w:val="64748B"/>
        <w:sz w:val="17"/>
        <w:szCs w:val="17"/>
      </w:rPr>
      <w:t xml:space="preserve">${escapeXml(model.footerLineEn)}</w:t>
    </w:r>
  </w:p>${isoStampPara}
</w:ftr>`;
}

function runXml(text: string, opts?: { bold?: boolean; size?: number; color?: string }): string {
  const b = opts?.bold ? '<w:b/><w:bCs/>' : '';
  const sz = opts?.size ? `<w:sz w:val="${opts.size}"/><w:szCs w:val="${opts.size}"/>` : '';
  const color = opts?.color ? `<w:color w:val="${opts.color}"/>` : '';
  return `<w:r><w:rPr><w:rFonts w:ascii="TH Sarabun New" w:hAnsi="TH Sarabun New" w:cs="TH Sarabun New"/>${b}${color}${sz}</w:rPr><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`;
}

function buildLogoDrawingXml(): string {
  // 86 x 52 px approx in EMUs (1 px @ 96 DPI = 9525 EMUs -> 819150 x 495300)
  return `<w:r>
  <w:drawing>
    <wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
      <wp:extent cx="819150" cy="495300"/>
      <wp:docPr id="1" name="CompanyLogo"/>
      <a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
          <pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
            <pic:nvPicPr>
              <pic:cNvPr id="1" name="logo.png"/>
              <pic:cNvPicPr/>
            </pic:nvPicPr>
            <pic:blipFill>
              <a:blip r:embed="rIdLogo" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"/>
              <a:stretch><a:fillRect/></a:stretch>
            </pic:blipFill>
            <pic:spPr>
              <a:xfrm><a:off x="0" y="0"/><a:ext cx="819150" cy="495300"/></a:xfrm>
              <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
            </pic:spPr>
          </pic:pic>
        </a:graphicData>
      </a:graphic>
    </wp:inline>
  </w:drawing>
</w:r>`;
}

function buildSignerCellXml(signer: AnnualBudgetMemoSigner, widthTwips: number): string {
  const companyPara = signer.companyLine
    ? `<w:p><w:pPr><w:spacing w:before="20" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${runXml(signer.companyLine, { size: 28 })}</w:p>`
    : '';
  const titlePara = signer.titleLine
    ? `<w:p><w:pPr><w:spacing w:before="20" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${runXml(signer.titleLine, { size: 28 })}</w:p>`
    : '';
  return `<w:tc>
  <w:tcPr>
    <w:tcW w:w="${widthTwips}" w:type="dxa"/>
  </w:tcPr>
  <w:p>
    <w:pPr><w:spacing w:before="0" w:after="360" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>
    ${runXml(signer.heading, { size: 30 })}
  </w:p>
  <w:p>
    <w:pPr><w:spacing w:before="120" w:after="20" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>
    ${runXml(signer.nameLine, { size: 28 })}
  </w:p>
  ${titlePara}
  ${companyPara}
</w:tc>`;
}

function buildDocumentXml(model: AnnualBudgetMemoModel, hasLogo: boolean): string {
  const noBorder = `<w:tblBorders>
    <w:top w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    <w:left w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    <w:bottom w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    <w:right w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    <w:insideH w:val="none" w:sz="0" w:space="0" w:color="auto"/>
    <w:insideV w:val="none" w:sz="0" w:space="0" w:color="auto"/>
  </w:tblBorders>`;

  const logoCell = hasLogo
    ? `<w:tc>
        <w:tcPr><w:tcW w:w="1600" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
        <w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${buildLogoDrawingXml()}</w:p>
      </w:tc>`
    : `<w:tc>
        <w:tcPr><w:tcW w:w="1600" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
        <w:p><w:pPr><w:spacing w:after="0"/></w:pPr>${runXml('W', { bold: true, size: 64, color: '1F2A38' })}</w:p>
      </w:tc>`;

  const letterheadTable = `<w:tbl>
  <w:tblPr>
    <w:tblW w:w="9746" w:type="dxa"/>
    ${noBorder}
  </w:tblPr>
  <w:tblGrid>
    <w:gridCol w:w="1600"/>
    <w:gridCol w:w="8146"/>
  </w:tblGrid>
  <w:tr>
    ${logoCell}
    <w:tc>
      <w:tcPr><w:tcW w:w="8146" w:type="dxa"/><w:vAlign w:val="center"/></w:tcPr>
      <w:p>
        <w:pPr>
          <w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="64748B"/></w:pBdr>
          <w:spacing w:before="0" w:after="40" w:line="260" w:lineRule="auto"/>
        </w:pPr>
        ${runXml(model.companyNameTh, { bold: true, size: 44, color: '1F2937' })}
      </w:p>
      <w:p>
        <w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr>
        ${runXml(model.companyNameEn, { size: 28, color: '475569' })}
      </w:p>
    </w:tc>
  </w:tr>
</w:tbl>`;

  const openingPara = `<w:p>
  <w:pPr>
    <w:spacing w:before="280" w:after="120" w:line="276" w:lineRule="auto"/>
    <w:ind w:firstLine="720"/>
  </w:pPr>
  ${runXml(model.openingParagraph, { size: 30 })}
</w:p>`;

  const itemParas = model.items
    .map(item => {
      const mainPara = `<w:p>
  <w:pPr>
    <w:spacing w:before="40" w:after="40" w:line="260" w:lineRule="auto"/>
    <w:ind w:left="720" w:hanging="320"/>
  </w:pPr>
  ${runXml(`${item.no}.\t${item.text}`, { size: 30 })}
</w:p>`;
      const bulletParas = (item.bullets || [])
        .map(
          b => `<w:p>
  <w:pPr>
    <w:spacing w:before="10" w:after="10" w:line="240" w:lineRule="auto"/>
    <w:ind w:left="1440" w:hanging="260"/>
  </w:pPr>
  ${runXml(`•\t${b.line}`, { size: 29 })}
</w:p>`,
        )
        .join('\n');
      return bulletParas ? `${mainPara}\n${bulletParas}` : mainPara;
    })
    .join('\n');

  const signatureTable = `<w:p><w:pPr><w:spacing w:before="200" w:after="0"/></w:pPr></w:p>
<w:tbl>
  <w:tblPr>
    <w:tblW w:w="9744" w:type="dxa"/>
    ${noBorder}
  </w:tblPr>
  <w:tblGrid>
    <w:gridCol w:w="3248"/>
    <w:gridCol w:w="3248"/>
    <w:gridCol w:w="3248"/>
  </w:tblGrid>
  <w:tr>
    ${buildSignerCellXml(model.signers.requester, 3248)}
    ${buildSignerCellXml(model.signers.approver, 3248)}
    ${buildSignerCellXml(model.signers.acknowledger, 3248)}
  </w:tr>
</w:tbl>`;

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <w:body>
    ${letterheadTable}
    ${openingPara}
    ${itemParas}
    ${signatureTable}
    <w:sectPr>
      <w:footerReference w:type="default" r:id="rIdFooter"/>
      <w:pgSz w:w="11906" w:h="16838"/>
      <w:pgMar w:top="680" w:right="1080" w:bottom="680" w:left="1080" w:header="360" w:footer="340" w:gutter="0"/>
    </w:sectPr>
  </w:body>
</w:document>`;
}

/**
 * Generates an editable `.docx` binary buffer for the annual budget approval memo.
 */
export function buildAnnualBudgetDocxBytes(
  model: AnnualBudgetMemoModel,
  logoPngBytes?: Uint8Array | null,
): Uint8Array {
  const encoder = new TextEncoder();
  const hasLogo = isPngBytes(logoPngBytes);
  const entries: ZipEntryInput[] = [
    { name: '[Content_Types].xml', data: encoder.encode(buildContentTypesXml(hasLogo)) },
    { name: '_rels/.rels', data: encoder.encode(buildRootRelsXml()) },
    { name: 'word/_rels/document.xml.rels', data: encoder.encode(buildDocumentRelsXml(hasLogo)) },
    { name: 'word/styles.xml', data: encoder.encode(buildStylesXml()) },
    { name: 'word/footer1.xml', data: encoder.encode(buildFooterXml(model)) },
    { name: 'word/document.xml', data: encoder.encode(buildDocumentXml(model, hasLogo)) },
  ];
  if (hasLogo && logoPngBytes) {
    entries.push({ name: 'word/media/logo.png', data: logoPngBytes });
  }
  return createZipArchive(entries);
}

async function resolveLogoPngBytes(logoUrl?: string): Promise<Uint8Array | null> {
  try {
    if (logoUrl && logoUrl.startsWith('data:image/png;base64,')) {
      const b64 = logoUrl.slice('data:image/png;base64,'.length);
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }
    const resp = await fetch('/wf-logo.png');
    if (!resp.ok) return null;
    const buf = new Uint8Array(await resp.arrayBuffer());
    return isPngBytes(buf) ? buf : null;
  } catch {
    return null;
  }
}

export async function downloadAnnualBudgetDocx(
  plan: any,
  headerConfig: Partial<DocHeaderConfig>,
  options?: { isoStampLabel?: string | null },
): Promise<void> {
  const model = buildAnnualBudgetMemoModel(plan, headerConfig, options);
  const logoBytes = await resolveLogoPngBytes(model.logoUrl);
  const docxBytes = buildAnnualBudgetDocxBytes(model, logoBytes);
  const arrayBuffer = docxBytes.buffer.slice(
    docxBytes.byteOffset,
    docxBytes.byteOffset + docxBytes.byteLength,
  ) as ArrayBuffer;
  const blob = new Blob([arrayBuffer], {
    type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `ขออนุมัติงบประมาณประจำปี-พ.ศ.-${model.planYearBE}.docx`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
