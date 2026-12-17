/**
 * Minimal PDF writer (zero dependencies, PDF 1.4, embedded Amiri font).
 *
 * Since the Arabic-font tranche the writer embeds the Amiri Regular TrueType
 * font (SIL OFL, see ./fonts/) as a CIDFontType2 with Identity-H encoding and
 * writes text as glyph-id hex strings. Arabic lines are shaped
 * (./arabic.ts) and laid out visually; RTL lines are right-aligned, LTR
 * lines left-aligned, wrapping uses the real font metrics.
 *
 * Honest limitations (documented in ROADMAP/API.md):
 * - The full font file is embedded in every PDF (no subsetting): ~431 KB.
 * - Shaping is presentation-forms based (see ./arabic.ts); GSUB calligraphic
 *   alternates, GPOS mark positioning and kerning are not applied.
 * - The bidirectional algorithm is run-based, not full UAX #9.
 */

import { AMIRI_REGULAR_BASE64 } from './fonts/amiri.js';
import { parseTrueType, TrueTypeFont } from './ttf.js';
import { lineToVisual, isRtlChar } from './arabic.js';

export const PAGE_W = 595; // A4 72dpi
export const PAGE_H = 842;
export const MARGIN = 56;
const LINE_H = 15;
const FONT_SIZE = 10;
const MAX_WIDTH = PAGE_W - 2 * MARGIN;
const BASE_FONT_NAME = '/Amiri';

let cachedTtf: Buffer | null = null;
let cachedFont: TrueTypeFont | null = null;

/** The embedded Amiri Regular font bytes (shared by the deck renderer). */
export function amiriBuffer(): Buffer {
  if (!cachedTtf) cachedTtf = Buffer.from(AMIRI_REGULAR_BASE64, 'base64');
  return cachedTtf;
}

/** The parsed Amiri font (shared by the deck renderer). */
export function amiriFont(): TrueTypeFont {
  if (!cachedFont) cachedFont = parseTrueType(amiriBuffer());
  return cachedFont;
}

/** Advance width of a codepoint at the export font size (0 when unmapped). */
export function charWidth(font: TrueTypeFont, cp: number): number {
  const gid = font.cmap.get(cp);
  if (gid === undefined || gid >= font.widths.length) return 0;
  return (font.widths[gid] / font.unitsPerEm) * FONT_SIZE;
}

/** Measured width of a visual line at the export font size. */
export function visualLineWidth(font: TrueTypeFont, visual: string): number {
  let w = 0;
  for (const ch of visual) w += charWidth(font, ch.codePointAt(0)!);
  return w;
}

/** A rendered line: the visual string, its width and its alignment. */
interface VisualLine { text: string; width: number; rtl: boolean; }

/**
 * Wrap one logical line into visual lines using real glyph metrics.
 * The optional maxWidth (measured at the 10pt base size) lets the deck
 * renderer wrap indented blocks; the default is the full text column.
 */
export function wrapLogicalLine(font: TrueTypeFont, logical: string, maxWidth: number = MAX_WIDTH): VisualLine[] {
  if (logical.trim().length === 0) {
    const rtl = Array.from(logical).some((ch) => isRtlChar(ch.codePointAt(0)!));
    return [{ text: '', width: 0, rtl }];
  }
  const words = logical.split(' ').filter((w) => w.length > 0);
  const lines: VisualLine[] = [];
  const spaceWidth = charWidth(font, 0x20);
  let current: string[] = [];
  let currentWidth = 0;
  const rtl = words.some((w) => Array.from(w).some((ch) => isRtlChar(ch.codePointAt(0)!)));

  for (const word of words) {
    const visualWord = lineToVisual(word);
    let wordWidth = visualLineWidth(font, visualWord);
    // Extremely long words are broken by characters so a line is never exceeded.
    // (Piece order is visual; RTL word continuation across lines is a documented
    // edge case — such words are rare: they must be wider than the page.)
    if (wordWidth > maxWidth) {
      if (current.length > 0) {
        lines.push({ text: lineToVisual(current.join(' ')), width: currentWidth, rtl });
        current = [];
        currentWidth = 0;
      }
      const chars: string[] = [];
      let w = 0;
      for (const ch of lineToVisual(word)) {
        const cw = charWidth(font, ch.codePointAt(0)!);
        if (w + cw > maxWidth && chars.length > 0) {
          lines.push({ text: chars.join(''), width: w, rtl });
          chars.length = 0;
          w = 0;
        }
        chars.push(ch);
        w += cw;
      }
      if (chars.length > 0) lines.push({ text: chars.join(''), width: w, rtl });
      continue;
    }
    const added = current.length === 0 ? wordWidth : currentWidth + spaceWidth + wordWidth;
    if (added > maxWidth && current.length > 0) {
      lines.push({ text: lineToVisual(current.join(' ')), width: currentWidth, rtl });
      current = [word];
      currentWidth = wordWidth;
    } else {
      current.push(word);
      currentWidth = added;
    }
  }
  if (current.length > 0) {
    lines.push({ text: lineToVisual(current.join(' ')), width: currentWidth, rtl });
  }
  return lines;
}

function pad(n: number, len: number): string {
  return String(n).padStart(len, '0');
}

interface AssembledObject { id: number; chunks: Buffer[]; offset: number; }

/** Byte-accurate PDF assembly: text objects are ASCII, the font stream is binary. Also used by the deck renderer. */
export class PdfBuilder {
  private objects = new Map<number, Buffer[]>();
  private order: number[] = [];

  add(id: number, body: string): void {
    this.objects.set(id, [Buffer.from(body, 'latin1')]);
    this.order.push(id);
  }

  addWithBinary(id: number, prefix: string, binary: Buffer, suffix: string): void {
    this.objects.set(id, [Buffer.from(prefix, 'latin1'), binary, Buffer.from(suffix, 'latin1')]);
    this.order.push(id);
  }

  build(rootId: number, objectIdCount: number): Buffer {
    const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')];
    const offsets = new Map<number, number>();
    let position = parts[0].length;
    for (const id of this.order) {
      offsets.set(id, position);
      parts.push(Buffer.from(`${id} 0 obj\n`, 'latin1'));
      position += id.toString().length + 7; // "N 0 obj\n"
      for (const chunk of this.objects.get(id)!) {
        parts.push(chunk);
        position += chunk.length;
      }
      parts.push(Buffer.from('\nendobj\n', 'latin1'));
      position += 8;
    }
    const xrefStart = position;
    let xref = `xref\n0 ${objectIdCount + 1}\n0000000000 65535 f \n`;
    for (let id = 1; id <= objectIdCount; id++) {
      xref += `${pad(offsets.get(id) ?? 0, 10)} 00000 n \n`;
    }
    xref += `trailer\n<< /Size ${objectIdCount + 1} /Root ${rootId} 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
    parts.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(parts);
  }
}

/** Export plain text as a valid single/multi-page PDF buffer with embedded Arabic-capable font. */
export function exportPdf(title: string, text: string): Buffer {
  const font = amiriFont();
  const ttf = amiriBuffer();

  // 1. Wrap the full document into visual lines.
  const logicalLines = (title + '\n' + '='.repeat(Math.min(Array.from(title).length, 60)) + '\n\n' + text).replace(/\r\n/g, '\n').split('\n');
  const visualLines: VisualLine[] = [];
  for (const line of logicalLines) visualLines.push(...wrapLogicalLine(font, line));

  const perPage = Math.floor((PAGE_H - 2 * MARGIN) / LINE_H);
  const pages: VisualLine[][] = [];
  for (let i = 0; i < visualLines.length; i += perPage) pages.push(visualLines.slice(i, i + perPage));
  if (pages.length === 0) pages.push([{ text: '', width: 0, rtl: false }]);

  // 2. Map every visual line to glyph ids (collecting the ToUnicode pairs).
  const gidToUnicode = new Map<number, number>();
  const questionGid = font.cmap.get(0x3f) ?? 0;
  const pageGlyphs: Array<Array<{ hex: string; width: number; rtl: boolean }>> = pages.map((lines) =>
    lines.map((line) => {
      let hex = '';
      let width = 0;
      for (const ch of line.text) {
        const cp = ch.codePointAt(0)!;
        let gid = font.cmap.get(cp);
        if (gid === undefined) gid = cp === 0x20 ? font.cmap.get(0x20) ?? questionGid : questionGid;
        if (!gidToUnicode.has(gid)) gidToUnicode.set(gid, cp);
        hex += gid.toString(16).padStart(4, '0');
        width += charWidth(font, cp);
      }
      return { hex, width, rtl: line.rtl };
    })
  );

  // 3. Object ids.
  const CONTENT_BASE = 8 + pages.length; // 8..8+n-1 are the page objects
  const totalObjects = CONTENT_BASE + pages.length - 1;

  // 4. Widths for every used glyph, scaled to 1000 units (PDF convention).
  const scale = 1000 / font.unitsPerEm;
  const widthEntries: string[] = [];
  for (const gid of [...gidToUnicode.keys()].sort((a, b) => a - b)) {
    widthEntries.push(`${gid} ${Math.round((font.widths[gid] ?? 0) * scale)}`);
  }
  const dwGid = font.cmap.get(0x20) ?? 0;
  const defaultWidth = Math.round((font.widths[dwGid] ?? 0) * scale);

  // 5. ToUnicode CMap for text extraction.
  let toUnicode = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n';
  toUnicode += '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n';
  toUnicode += '/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n';
  const pairs = [...gidToUnicode.entries()].sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < pairs.length; i += 100) {
    const batch = pairs.slice(i, i + 100);
    toUnicode += `${batch.length} beginbfchar\n`;
    for (const [gid, cp] of batch) {
      toUnicode += `<${gid.toString(16).padStart(4, '0')}> <${cp.toString(16).padStart(4, '0')}>\n`;
    }
    toUnicode += 'endbfchar\n';
  }
  toUnicode += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n';

  // 6. Assemble.
  const builder = new PdfBuilder();
  const pageObjIds = pages.map((_, i) => 8 + i);

  builder.add(1, `<< /Type /Catalog /Pages 2 0 R >>`);
  builder.add(2, `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  builder.add(3, `<< /Type /Font /Subtype /Type0 /BaseFont ${BASE_FONT_NAME} /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 7 0 R >>`);
  builder.add(4, `<< /Type /Font /Subtype /CIDFontType2 /BaseFont ${BASE_FONT_NAME} /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 5 0 R /DW ${defaultWidth} /W [${widthEntries.join(' ')}] /CIDToGIDMap /Identity >>`);
  builder.add(5, `<< /Type /FontDescriptor /FontName ${BASE_FONT_NAME} /Flags 32 /FontBBox [${font.bbox.map((v) => Math.round(v * scale)).join(' ')}] /ItalicAngle 0 /Ascent ${Math.round(font.ascender * scale)} /Descent ${Math.round(font.descent * scale)} /CapHeight ${Math.round(font.ascender * scale)} /StemV 80 /FontFile2 6 0 R >>`);
  builder.addWithBinary(6, `<< /Length ${ttf.length} /Length1 ${ttf.length} >>\nstream\n`, ttf, `\nendstream`);
  builder.add(7, `<< /Length ${Buffer.byteLength(toUnicode, 'latin1')} >>\nstream\n${toUnicode}endstream`);

  pageGlyphs.forEach((lines, i) => {
    const contentId = CONTENT_BASE + i;
    builder.add(8 + i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    const ops: string[] = ['BT', '/F1 10 Tf'];
    lines.forEach((line, li) => {
      if (line.hex.length === 0) return;
      const y = PAGE_H - MARGIN - li * LINE_H;
      const x = line.rtl ? Math.max(MARGIN, PAGE_W - MARGIN - line.width) : MARGIN;
      ops.push(`1 0 0 1 ${x.toFixed(2)} ${y} Tm <${line.hex}> Tj`);
    });
    ops.push('ET');
    const stream = ops.join('\n');
    builder.add(contentId, `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });

  return builder.build(1, totalObjects);
}
