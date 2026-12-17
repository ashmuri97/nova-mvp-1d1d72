import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseTrueType } from '../src/exports/ttf.js';
import { shapeArabic, lineToVisual } from '../src/exports/arabic.js';
import { exportPdf, visualLineWidth } from '../src/exports/pdf.js';
import { AMIRI_REGULAR_BASE64 } from '../src/exports/fonts/amiri.js';

/**
 * Arabic PDF export suite (font tranche): TrueType parsing, presentation-form
 * shaping, simplified bidi layout, and the embedded-font PDF structure.
 *
 * Honest scope: structural assertions only — this sandbox renders nothing
 * visually. The PDF embeds the full Amiri TTF and writes glyph ids verified
 * against the font's own cmap.
 */

const amiri = Buffer.from(AMIRI_REGULAR_BASE64, 'base64');

// ---------- TrueType parser ----------

test('the embedded Amiri font parses and covers Arabic + presentation forms', () => {
  const font = parseTrueType(amiri);
  assert.equal(font.unitsPerEm, 1000);
  assert.ok(font.numGlyphs > 6000, 'Amiri carries thousands of glyphs');
  assert.equal(font.widths.length, font.numGlyphs, 'one advance width per glyph');
  assert.ok(font.ascender > 0 && font.descent < 0);
  // Base letters, presentation forms, lam-alef ligature, digits, punctuation.
  for (const cp of [0x0627, 0x0628, 0x0644, 0x0645, 0x064e, 0xfe8f, 0xfe92, 0xfefb, 0xfefc, 0x0660, 0x061f, 0x060c]) {
    assert.ok(font.cmap.has(cp), `U+${cp.toString(16)} must map to a glyph`);
  }
  assert.ok(font.widths[font.cmap.get(0x20)!] > 0, 'space has a positive advance');
});

test('parseTrueType rejects non-font buffers', () => {
  assert.throws(() => parseTrueType(Buffer.from('not a font at all, definitely not')));
});

// ---------- shaping ----------

const S = (hexes: number[]) => hexes.map((h) => String.fromCodePoint(h)).join('');

test('shapeArabic picks contextual presentation forms (logical order)', () => {
  // س ل ا م → س initial + lam-alef final + م isolated (the alef never joins forward)
  assert.equal(shapeArabic('سلام'), S([0xfeb3, 0xfefc, 0xfee1]));
  // Standalone لا → isolated ligature
  assert.equal(shapeArabic('لا'), S([0xfefb]));
  // و does not join forward → lam-alef stays isolated
  assert.equal(shapeArabic('ولا'), S([0xfeed, 0xfefb]));
  // م ر ح ب ا → م initial + ر final + ح initial + ب medial + ا final
  assert.equal(shapeArabic('مرحبا'), S([0xfee3, 0xfeae, 0xfea3, 0xfe92, 0xfe8e]));
  // Marks are transparent: بِ at word start is isolated ب + kasra
  assert.equal(shapeArabic('بِ'), S([0xfe8f, 0x0650]));
});

test('shapeArabic leaves Latin text untouched', () => {
  assert.equal(shapeArabic('Hello World 123'), 'Hello World 123');
});

// ---------- bidi ----------

test('lineToVisual reverses pure Arabic lines', () => {
  assert.equal(lineToVisual('مرحبا'), S([0xfe8e, 0xfe92, 0xfea3, 0xfeae, 0xfee3]));
  assert.equal(lineToVisual('سلام'), S([0xfee1, 0xfefc, 0xfeb3]));
});

test('lineToVisual keeps embedded Latin/numbers readable inside RTL lines', () => {
  // مرحبا World → the Latin run keeps its order and sits to the left.
  assert.equal(lineToVisual('مرحبا World'), 'World ' + S([0xfe8e, 0xfe92, 0xfea3, 0xfeae, 0xfee3]));
});

test('lineToVisual mirrors brackets in RTL runs', () => {
  // (ب) — the parens swap so they face the right way after reversal.
  assert.equal(lineToVisual('(ب)'), S([0x0028, 0xfe8f, 0x0029]));
});

// ---------- PDF export ----------

test('exportPdf embeds the full Amiri font with a valid structure', () => {
  const pdf = exportPdf('تقرير تجريبي', '# عنوان\n\nفقرة أولى.');
  assert.ok(pdf.toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(pdf.toString('latin1').trimEnd().endsWith('%%EOF'));
  const text = pdf.toString('latin1');
  assert.ok(text.includes('/Type /Catalog'));
  assert.ok(text.includes('/Identity-H'));
  assert.ok(text.includes('/CIDFontType2'));
  assert.ok(text.includes('/FontFile2'));
  assert.ok(text.includes('/BaseFont /Amiri'));
  assert.ok(text.includes('beginbfchar'), 'a ToUnicode CMap maps glyphs back to Unicode');
  assert.ok(text.includes(' Tj'), 'at least one text-showing operation exists');
  // The raw TTF travels byte-for-byte inside the PDF (no subsetting).
  assert.notEqual(pdf.indexOf(amiri), -1, 'the embedded stream equals the source font file');
});

test('exportPdf xref offsets point at their objects', () => {
  const pdf = exportPdf('X', 'Line one.\nLine two.');
  const text = pdf.toString('latin1');
  const m = text.match(/xref\n0 (\d+)\n0000000000 65535 f \n/);
  assert.ok(m, 'an xref table exists');
  const count = Number(m[1]);
  const entries = text.slice(m.index! + m[0].length).split('\n').slice(0, count - 1);
  assert.equal(entries.length, count - 1);
  for (let id = 1; id < count; id++) {
    const off = Number(entries[id - 1].slice(0, 10));
    assert.equal(pdf.toString('latin1', off, off + String(id).length + 6), `${id} 0 obj`, `xref entry ${id} points at object ${id}`);
  }
});

test('exportPdf maps Arabic text to real glyph ids of the font', () => {
  const font = parseTrueType(amiri);
  const pdf = exportPdf('مرحبا', 'نص عربي بسيط للاختبار');
  const text = pdf.toString('latin1');
  // The final-form alef glyph id (from the font cmap) must appear in a hex string.
  const gid = font.cmap.get(0xfe8e)!;
  assert.ok(text.includes(`<${gid.toString(16).padStart(4, '0')}`), 'the shaped final alef glyph is addressed');
  // measured widths are positive
  assert.ok(visualLineWidth(font, lineToVisual('مرحبا')) > 0);
});

test('exportPdf still produces a valid Latin-only document (regression)', () => {
  const pdf = exportPdf('Report title', 'Line one.\nLine two is somewhat longer and should still fit on the page without any trouble at all.');
  const text = pdf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
  assert.ok(text.includes('/Type /Catalog'));
  assert.ok(text.includes('xref'));
});
