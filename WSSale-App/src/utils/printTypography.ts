/**
 * Pure TypeScript print typography & Thai word-wrapping helpers.
 * Zero React/DOM imports so Node test runners can import this directly.
 */

export const KANIT_FONT_FAMILY = '"Kanit", "Prompt", "Noto Sans Thai", sans-serif';

export const ECO_BW_PALETTE = {
  primaryHeaderBg: '#E5E7EB',
  subHeaderBg: '#F3F4F6',
  zebraBg: '#FAFAFA',
  highlightBg: '#EFEFEF',
  subtotalBg: '#F3F4F6',
  grandTotalBg: '#E5E7EB',
  textPrimary: '#111827',
  textSecondary: '#374151',
  border: '#6B7280',
  borderLight: '#9CA3AF',
  borderStrong: '#111827',
} as const;

const KANIT_WEIGHTS = [400, 500, 600, 700] as const;

/** Exact unicode-range values copied verbatim from @fontsource/kanit/*.css */
const KANIT_UNICODE_RANGES = {
  thai: 'U+0, U+D, U+20, U+A0, U+2BC, U+303, U+331, U+E01-E3A, U+E3F-E5B',
  latin:
    'U+0, U+D, U+20-7E, U+A0-FF, U+131, U+152-153, U+1D5-1D8, U+1DB-1DC, U+1FA-1FB, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-30A, U+323, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215',
} as const;

/**
 * Generates self-hosted @font-face declarations for Kanit 400/500/600/700
 * (Thai + Latin subsets) pointing at `<origin>/fonts/<exact-file>.woff2`.
 */
export function buildKanitFontFaceCss(origin: string): string {
  const base = String(origin || '').replace(/\/+$/, '');
  const blocks: string[] = [];

  for (const weight of KANIT_WEIGHTS) {
    for (const subset of ['thai', 'latin'] as const) {
      const fileName = `kanit-${subset}-${weight}-normal.woff2`;
      blocks.push(
        [
          '@font-face {',
          "  font-family: 'Kanit';",
          '  font-style: normal;',
          '  font-display: swap;',
          `  font-weight: ${weight};`,
          `  src: url('${base}/fonts/${fileName}') format('woff2');`,
          `  unicode-range: ${KANIT_UNICODE_RANGES[subset]};`,
          '}',
        ].join('\n'),
      );
    }
  }

  return blocks.join('\n\n');
}

export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * Matches tokens that must never be split internally:
 * - Numbers, currency amounts, percentages, formulas, dates, times, phone numbers
 * - Document/product codes with ASCII prefixes & separators (e.g. SO-2026-001, INV69/001)
 * - Short ASCII words/codes (1-12 chars) so codes/abbreviations remain unbroken
 */
const PROTECTED_TOKEN_RE =
  /[฿$€¥+-]?\d+(?:[,./:-]\d+)*%?|(?<![A-Za-z0-9])[A-Za-z]{1,8}\d*(?:[-_/][A-Za-z0-9]+)+(?![A-Za-z0-9])|(?<![A-Za-z0-9])[A-Za-z0-9]{1,12}(?![A-Za-z0-9])/g;

const THAI_CHAR_RE = /[\u0E00-\u0E7F]/;
const THAI_LEADING_BLOCKED_RE = /^[\u0E30-\u0E3A\u0E47-\u0E4E\u0E46\u0E2F.,;:!?%)\]}"'”’]/;
const TRAILING_BLOCKED_RE = /[([{"'“‘฿+-]$/;
const WHITESPACE_ONLY_RE = /^\s+$/;

interface WordSegmenterLike {
  segment(input: string): Iterable<{ segment: string }>;
}

const thaiWordSegmenter: WordSegmenterLike | null = (() => {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
      return new Intl.Segmenter('th', { granularity: 'word' });
    }
  } catch {
    // Fallback below when Intl.Segmenter is unavailable
  }
  return null;
})();

function segmentPlainChunk(chunk: string): string[] {
  if (!chunk) return [];
  if (!thaiWordSegmenter || !THAI_CHAR_RE.test(chunk)) {
    return [chunk];
  }
  const out: string[] = [];
  for (const part of thaiWordSegmenter.segment(chunk)) {
    if (part.segment) out.push(part.segment);
  }
  return out.length > 0 ? out : [chunk];
}

/**
 * Splits Thai text into word-level segments using Intl.Segmenter('th'),
 * preserving numbers, money amounts, dates, and short ASCII codes as unbroken chunks.
 */
export function segmentThaiWords(text: string): string[] {
  const input = String(text ?? '');
  if (!input) return [];

  const chunks: string[] = [];
  let lastIndex = 0;
  PROTECTED_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = PROTECTED_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      chunks.push(...segmentPlainChunk(input.slice(lastIndex, match.index)));
    }
    chunks.push(match[0]);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    chunks.push(...segmentPlainChunk(input.slice(lastIndex)));
  }

  return chunks;
}

/**
 * Determines whether a `<wbr>` break opportunity should be placed between two
 * adjacent segments produced by `segmentThaiWords`.
 */
export function shouldInsertWbrBetween(prevChunk: string, nextChunk: string): boolean {
  if (!prevChunk || !nextChunk) return false;
  if (WHITESPACE_ONLY_RE.test(prevChunk) || WHITESPACE_ONLY_RE.test(nextChunk)) return false;
  if (TRAILING_BLOCKED_RE.test(prevChunk) || THAI_LEADING_BLOCKED_RE.test(nextChunk)) return false;
  return THAI_CHAR_RE.test(prevChunk) || THAI_CHAR_RE.test(nextChunk);
}

/**
 * HTML-escapes the value and inserts `<wbr>` at safe Thai word boundaries while
 * keeping numbers, currency values, dates, and short ASCII codes unbroken.
 */
export function insertThaiWbrHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (!text) return '';

  const chunks = segmentThaiWords(text);
  if (chunks.length <= 1) return escapeHtml(text);

  let html = escapeHtml(chunks[0]);
  for (let i = 1; i < chunks.length; i += 1) {
    if (shouldInsertWbrBetween(chunks[i - 1], chunks[i])) {
      html += '<wbr>';
    }
    html += escapeHtml(chunks[i]);
  }
  return html;
}

export interface PrintSignatoryItem {
  heading?: string;
  name?: string;
  title?: string;
  showDate?: boolean;
}

const PROTECTED_SIGNATORY_TITLE_RE = /(ฝ่ายขายและการตลาด|ฝ่ายการตลาด)/g;

export function formatSignatoryNameLine(name?: string): string {
  const trimmed = String(name || '').trim();
  return `( ${trimmed || '........................'} )`;
}

export function splitProtectedSignatoryTitle(title: string): Array<{ text: string; isProtected: boolean }> {
  const input = String(title ?? '');
  if (!input) return [];

  const parts: Array<{ text: string; isProtected: boolean }> = [];
  let lastIndex = 0;
  PROTECTED_SIGNATORY_TITLE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = PROTECTED_SIGNATORY_TITLE_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: input.slice(lastIndex, match.index), isProtected: false });
    }
    parts.push({ text: match[0], isProtected: true });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < input.length) {
    parts.push({ text: input.slice(lastIndex), isProtected: false });
  }

  return parts;
}

/**
 * Inserts Thai `<wbr>` break opportunities into a signatory position title while
 * keeping `ฝ่ายการตลาด` and `ฝ่ายขายและการตลาด` unbroken (never split mid-phrase).
 */
export function protectThaiSignatoryTitleHtml(title: string): string {
  const parts = splitProtectedSignatoryTitle(title);
  if (parts.length === 0) return '';
  return parts
    .map(part =>
      part.isProtected
        ? `<span style="white-space:nowrap">${escapeHtml(part.text)}</span>`
        : insertThaiWbrHtml(part.text),
    )
    .join('');
}

export const SIGNATORY_BOXES_CSS = `
.wf-sig-grid { display: grid; grid-template-columns: repeat(var(--wf-sig-cols, 2), minmax(0, 1fr)); gap: 14px; width: 100%; margin: 0 auto; break-inside: avoid; page-break-inside: avoid; box-sizing: border-box; }
.wf-sig-grid[data-count="4"] { gap: 10px; }
.wf-sig-grid[data-count="1"] { max-width: 340px; margin: 0 auto; }
.wf-sig-box { border: 1px solid #111827; background: #ffffff; padding: 8px 10px 7px; display: flex; flex-direction: column; justify-content: space-between; min-height: 76px; text-align: center; box-sizing: border-box; break-inside: avoid; page-break-inside: avoid; }
.wf-sig-heading { font-size: 9pt; font-weight: 600; color: #374151; line-height: 1.25; margin-bottom: 2px; }
.wf-sig-line { border-bottom: 1px dotted #6B7280; min-height: 22px; width: 100%; }
.wf-sig-name { margin-top: 4px; font-size: 9.5pt; font-weight: 700; color: #111827; line-height: 1.3; }
.wf-sig-title { margin-top: 1px; font-size: 9pt; font-weight: 400; color: #374151; line-height: 1.28; text-wrap: balance; word-break: normal; overflow-wrap: break-word; }
.wf-sig-date { margin-top: 2px; font-size: 9pt; font-weight: 400; color: #374151; line-height: 1.25; white-space: nowrap; }
.wf-sig-pin-bottom { margin-top: auto; padding-top: 8px; break-inside: avoid; page-break-inside: avoid; }
`.trim();

/**
 * Renders the unified Eco B&W bordered signatory box grid (1–4 columns) as HTML.
 * Never renders a company name.
 */
export function buildSignatoryBoxesHtml(
  items: PrintSignatoryItem[],
  options?: { maxWidthCss?: string },
): string {
  if (!Array.isArray(items) || items.length === 0) return '';

  const cols = Math.min(4, Math.max(1, items.length));
  const styleParts = [
    `grid-template-columns: repeat(${cols}, minmax(0, 1fr))`,
    `--wf-sig-cols: ${cols}`,
    'margin: 0 auto',
  ];
  if (options?.maxWidthCss) {
    styleParts.push(`max-width: ${escapeHtml(options.maxWidthCss)}`);
  }

  const boxesHtml = items
    .slice(0, 4)
    .map(item => {
      const heading = String(item.heading || '').trim();
      const title = String(item.title || '').trim();
      const showHeading = Boolean(heading && heading !== title);
      const showDate = item.showDate !== false;
      const nameHtml = escapeHtml(formatSignatoryNameLine(item.name));

      const parts: string[] = [];
      if (showHeading) {
        parts.push(`<div class="wf-sig-heading">${protectThaiSignatoryTitleHtml(heading)}</div>`);
      }
      parts.push('<div class="wf-sig-line"></div>');
      parts.push(`<div class="wf-sig-name">${nameHtml}</div>`);
      if (title) {
        parts.push(`<div class="wf-sig-title">${protectThaiSignatoryTitleHtml(title)}</div>`);
      }
      if (showDate) {
        parts.push('<div class="wf-sig-date">วันที่ ____/____/____</div>');
      }
      return `<div class="wf-sig-box">${parts.join('')}</div>`;
    })
    .join('');

  return `<div class="wf-sig-grid" data-count="${cols}" style="${styleParts.join('; ')}">${boxesHtml}</div>`;
}

