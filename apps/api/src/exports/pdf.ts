/**
 * Minimal PDF writer (zero dependencies, PDF 1.4, Helvetica core font).
 *
 * Limitations (documented in ROADMAP): the core Helvetica font covers Latin
 * scripts only in this phase. Non-Latin characters (including Arabic) are
 * replaced with '?' in the PDF output; DOCX/XLSX/MD exports keep full Unicode.
 * An embedded Unicode font is planned for a later phase.
 */

const PAGE_W = 595; // A4 72dpi
const PAGE_H = 842;
const MARGIN = 56;
const LINE_H = 14;
const FONT_SIZE = 10;
const MAX_CHARS = Math.floor((PAGE_W - 2 * MARGIN) / (FONT_SIZE * 0.5));

function sanitize(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('')
    .map((ch) => (ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) <= 255 ? ch : ch === '\n' ? '\n' : '?'))
    .join('');
}

function wrap(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split('\n')) {
    if (raw.length <= MAX_CHARS) {
      lines.push(raw);
      continue;
    }
    let current = '';
    for (const word of raw.split(/\s+/)) {
      if ((current + ' ' + word).trim().length > MAX_CHARS) {
        if (current) lines.push(current);
        current = word.length > MAX_CHARS ? word.slice(0, MAX_CHARS) : word;
      } else {
        current = (current + ' ' + word).trim();
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

function pad(n: number, len: number): string {
  return String(n).padStart(len, '0');
}

/** Export plain text as a valid single/multi-page PDF buffer. */
export function exportPdf(title: string, text: string): Buffer {
  const body = wrap(sanitize(title + '\n' + '='.repeat(Math.min(title.length, 60)) + '\n\n' + text));
  const perPage = Math.floor((PAGE_H - 2 * MARGIN) / LINE_H);
  const pages: string[][] = [];
  for (let i = 0; i < body.length; i += perPage) {
    pages.push(body.slice(i, i + perPage));
  }
  if (pages.length === 0) pages.push(['']);

  const objects: string[] = [];
  const pageObjIds: number[] = [];
  // 1: catalog, 2: pages, 3: font; pages start at 4
  const contentStartId = 4 + pages.length;
  pages.forEach((_, i) => pageObjIds.push(4 + i));

  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(
    '<< /Type /Pages /Kids [' + pageObjIds.map((id) => id + ' 0 R').join(' ') + '] /Count ' + pages.length + ' >>'
  );
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');

  pages.forEach((lines, i) => {
    const contentId = contentStartId + i;
    objects.push(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PAGE_W + ' ' + PAGE_H + '] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + contentId + ' 0 R >>'
    );
    const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    const ops = ['BT /F1 10 Tf'];
    lines.forEach((line, li) => {
      const y = PAGE_H - MARGIN - li * LINE_H;
      ops.push('1 0 0 1 ' + MARGIN + ' ' + y + ' Tm (' + esc(line) + ') Tj');
    });
    ops.push('ET');
    const stream = ops.join('\n');
    objects.push('<< /Length ' + Buffer.byteLength(stream, 'latin1') + ' >>\nstream\n' + stream + '\nendstream');
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
  });
  const xrefStart = Buffer.byteLength(pdf, 'latin1');
  pdf += 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n';
  for (const off of offsets) pdf += pad(off, 10) + ' 00000 n \n';
  pdf += 'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefStart + '\n%%EOF\n';

  return Buffer.from(pdf, 'latin1');
}
