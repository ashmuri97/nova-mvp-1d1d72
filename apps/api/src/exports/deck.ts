/**
 * Deck/infographic PDF renderer (Phase 4, Creative Studio — tranche 3).
 *
 * Renders a validated DeckDocument into a PDF with the same embedded Amiri
 * font machinery as ./pdf.ts (CIDFontType2 + Identity-H + ToUnicode; Arabic
 * shaping and run-based RTL alignment are shared through the exported
 * wrapLogicalLine/charWidth helpers).
 *
 * Layout, honestly scoped:
 * - slide templates: a title page, then one page per section;
 * - infographic templates: one flowing page sequence (long content simply
 *   continues on the next page — this is a text-poster layout, not a
 *   chart/graphic engine);
 * - the project branding palette (when present) supplies the accent color
 *   for headings, rules and stat values; that is real brand influence over
 *   OUR renderer (unlike image prompts, where providers may ignore it).
 */
import { DeckDocument, DeckSection, getDeckTemplate } from '../creative/templates.js';
import { PAGE_W, PAGE_H, MARGIN, PdfBuilder, amiriBuffer, amiriFont, charWidth, wrapLogicalLine } from './pdf.js';

const CONTENT_W = PAGE_W - 2 * MARGIN;
const DEFAULT_ACCENT = '#1F3A5F'; // muted navy
const TEXT_COLOR: [number, number, number] = [0.08, 0.09, 0.12];
const MUTED_COLOR: [number, number, number] = [0.36, 0.38, 0.42];
const LINE_SPACING = 1.5;

type Rgb = [number, number, number];

function hexToRgb(hex: string): Rgb | null {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

function fmt(n: number): string {
  return n.toFixed(3);
}

/** A laid-out visual line: shaped text, 10pt-basis width, style and placement. */
interface StyledLine {
  text: string;
  width10: number;
  size: number;
  color: Rgb;
  indent: number;
  gapBefore: number;
  rtl: boolean;
}

/** Wrap a logical string at a render size with an indent, into styled lines. */
function wrapStyled(
  logical: string,
  size: number,
  color: Rgb,
  indent: number,
  gapBefore: number,
  maxWidthRender: number
): StyledLine[] {
  // wrapLogicalLine measures at the 10pt base size; convert the render budget.
  const maxWidth10 = (maxWidthRender * 10) / size;
  const wrapped = wrapLogicalLine(amiriFont(), logical, maxWidth10);
  return wrapped.map((l) => ({ text: l.text, width10: l.width, size, color, indent, gapBefore, rtl: l.rtl }));
}

function sectionLines(section: DeckSection, accent: Rgb): StyledLine[] {
  const out: StyledLine[] = [];
  // Heading: accent color, 15pt, with a slim accent rule above.
  out.push({ text: '', width10: 0, size: 4, color: accent, indent: 0, gapBefore: 0, rtl: false });
  out.push(...wrapStyled(section.heading, 15, accent, 0, 8, CONTENT_W));
  out.push(...wrapStyled('', 6, accent, 0, 2, CONTENT_W));
  if (section.kind === 'text' && section.text) {
    out.push(...wrapStyled(section.text, 10.5, TEXT_COLOR, 0, 6, CONTENT_W));
  } else if (section.kind === 'bullets' && section.bullets) {
    section.bullets.forEach((b, i) => {
      out.push(...wrapStyled(`• ${b}`, 10.5, TEXT_COLOR, 14, i === 0 ? 8 : 3, CONTENT_W - 14));
    });
  } else if (section.kind === 'stats' && section.stats) {
    section.stats.forEach((s, i) => {
      out.push(...wrapStyled(s.value, 14, accent, 14, i === 0 ? 8 : 6, CONTENT_W - 14));
      out.push(...wrapStyled(s.label, 10, MUTED_COLOR, 14, 1, CONTENT_W - 14));
    });
  }
  return out;
}

function titleLines(deck: DeckDocument, templateName: string, accent: Rgb): StyledLine[] {
  const out: StyledLine[] = [];
  out.push({ text: '', width10: 0, size: 6, color: accent, indent: 0, gapBefore: 0, rtl: false });
  out.push(...wrapStyled(deck.title, 22, accent, 0, 12, CONTENT_W));
  if (deck.topic) out.push(...wrapStyled(deck.topic, 11, MUTED_COLOR, 0, 6, CONTENT_W));
  const meta = `${templateName} • ${deck.createdAt.slice(0, 10)}`;
  out.push(...wrapStyled(meta, 9, MUTED_COLOR, 0, 6, CONTENT_W));
  return out;
}

/**
 * Render a deck document to PDF. `paletteHexes` is the project branding
 * palette (first entry becomes the accent color); empty/invalid entries are
 * skipped with the default accent used instead.
 */
export function renderDeckPdf(deck: DeckDocument, paletteHexes: string[] = []): Buffer {
  const template = getDeckTemplate(deck.templateId);
  const accent = paletteHexes
    .map((h) => hexToRgb(h))
    .find((c): c is Rgb => c !== null) ?? hexToRgb(DEFAULT_ACCENT)!;
  const templateName = deck.language === 'en' ? template?.nameEn ?? deck.templateId : template?.nameAr ?? deck.templateId;

  const isSlides = template ? template.kind === 'slides' : true;
  const pages: StyledLine[][] = [];

  if (isSlides) {
    // Title page, then one page per section.
    pages.push(titleLines(deck, templateName, accent));
    for (const section of deck.sections) pages.push(sectionLines(section, accent));
  } else {
    // Infographic: one flowing sequence, title + all sections.
    const flow: StyledLine[] = [...titleLines(deck, templateName, accent)];
    for (const section of deck.sections) flow.push(...sectionLines(section, accent));
    // Paginate by vertical budget.
    const bottom = MARGIN + 16;
    let page: StyledLine[] = [];
    let y = PAGE_H - MARGIN;
    for (const line of flow) {
      const lineHeight = line.size * LINE_SPACING + line.gapBefore;
      if (y - lineHeight < bottom && page.length > 0) {
        pages.push(page);
        page = [];
        y = PAGE_H - MARGIN;
      }
      y -= lineHeight;
      page.push(line);
    }
    pages.push(page);
  }

  // Map every visual line to glyph ids (collecting the ToUnicode pairs).
  const font = amiriFont();
  const ttf = amiriBuffer();
  const gidToUnicode = new Map<number, number>();
  const questionGid = font.cmap.get(0x3f) ?? 0;
  const pageGlyphs = pages.map((lines) =>
    lines.map((line) => {
      let hex = '';
      let width = 0;
      for (const ch of line.text) {
        const cp = ch.codePointAt(0)!;
        let gid = font.cmap.get(cp);
        if (gid === undefined) gid = cp === 0x20 ? font.cmap.get(0x20) ?? questionGid : questionGid;
        if (!gidToUnicode.has(gid)) gidToUnicode.set(gid, cp);
        hex += gid.toString(16).padStart(4, '0');
        width += charWidth(font, cp) * (line.size / 10);
      }
      return { hex, width, line };
    })
  );

  const CONTENT_BASE = 8 + pages.length;
  const totalObjects = CONTENT_BASE + pages.length - 1;

  // Font widths for every used glyph, scaled to 1000 units.
  const scale = 1000 / font.unitsPerEm;
  const widthEntries: string[] = [];
  for (const gid of [...gidToUnicode.keys()].sort((a, b) => a - b)) {
    widthEntries.push(`${gid} ${Math.round((font.widths[gid] ?? 0) * scale)}`);
  }
  const dwGid = font.cmap.get(0x20) ?? 0;
  const defaultWidth = Math.round((font.widths[dwGid] ?? 0) * scale);

  // ToUnicode CMap for text extraction.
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

  const builder = new PdfBuilder();
  const pageObjIds = pages.map((_, i) => 8 + i);

  builder.add(1, `<< /Type /Catalog /Pages 2 0 R >>`);
  builder.add(2, `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  builder.add(3, `<< /Type /Font /Subtype /Type0 /BaseFont /Amiri /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 7 0 R >>`);
  builder.add(4, `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Amiri /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 5 0 R /DW ${defaultWidth} /W [${widthEntries.join(' ')}] /CIDToGIDMap /Identity >>`);
  builder.add(5, `<< /Type /FontDescriptor /FontName /Amiri /Flags 32 /FontBBox [${font.bbox.map((v) => Math.round(v * scale)).join(' ')}] /ItalicAngle 0 /Ascent ${Math.round(font.ascender * scale)} /Descent ${Math.round(font.descent * scale)} /CapHeight ${Math.round(font.ascender * scale)} /StemV 80 /FontFile2 6 0 R >>`);
  builder.addWithBinary(6, `<< /Length ${ttf.length} /Length1 ${ttf.length} >>\nstream\n`, ttf, `\nendstream`);
  builder.add(7, `<< /Length ${Buffer.byteLength(toUnicode, 'latin1')} >>\nstream\n${toUnicode}endstream`);

  pageGlyphs.forEach((lines, i) => {
    const contentId = CONTENT_BASE + i;
    builder.add(8 + i, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`);
    const ops: string[] = [];
    let y = PAGE_H - MARGIN;
    for (const { hex, width, line } of lines) {
      y -= line.size * LINE_SPACING + line.gapBefore;
      const [r, g, b] = line.color;
      const colorOp = `${fmt(r)} ${fmt(g)} ${fmt(b)} rg`;
      // Blank 0-height lines are thin accent rules (width = full column).
      if (line.text.length === 0 && line.size <= 6) {
        ops.push(colorOp);
        ops.push(`${MARGIN} ${y.toFixed(2)} ${CONTENT_W} ${(line.size / 3).toFixed(2)} re f`);
        continue;
      }
      if (hex.length === 0) continue;
      const x = line.rtl ? Math.max(MARGIN, PAGE_W - MARGIN - line.indent - width) : MARGIN + line.indent;
      ops.push(`BT /F1 ${line.size.toFixed(1)} Tf ${colorOp} 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm <${hex}> Tj ET`);
    }
    const stream = ops.join('\n');
    builder.add(contentId, `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
  });

  return builder.build(1, totalObjects);
}
