/**
 * Minimal TrueType parser for the PDF exporter (zero dependencies).
 *
 * Extracts exactly what embedding a font in a PDF needs: the em scale, the
 * vertical metrics, the glyph count, per-glyph advance widths (hmtx) and a
 * codepoint → glyph id map (cmap, preferring the full-coverage format 12
 * subtable, falling back to format 4).
 *
 * Deliberately not parsed: glyf/loca (the whole font file is embedded, no
 * subsetting), GSUB/GPOS (Arabic shaping uses presentation forms mapped in
 * cmap — verified for Amiri), name (the BaseFont name is fixed).
 */

export interface TrueTypeFont {
  unitsPerEm: number;
  ascender: number;
  descent: number;
  numGlyphs: number;
  /** Font bounding box in font units [xMin, yMin, xMax, yMax]. */
  bbox: [number, number, number, number];
  /** Advance width in font units for every glyph id (index = gid). */
  widths: number[];
  /** Codepoint → glyph id. */
  cmap: Map<number, number>;
}

export function parseTrueType(buf: Buffer): TrueTypeFont {
  if (buf.length < 12) throw new Error('ttf: file too small');
  const sfnt = buf.readUInt32BE(0);
  if (sfnt !== 0x00010000 && buf.toString('latin1', 0, 4) !== 'true') {
    throw new Error('ttf: not a TrueType font (collections are not supported)');
  }
  const numTables = buf.readUInt16BE(4);
  const tables = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = buf.toString('latin1', rec, rec + 4);
    tables.set(tag, { offset: buf.readUInt32BE(rec + 8), length: buf.readUInt32BE(rec + 12) });
  }

  const head = tables.get('head');
  const hhea = tables.get('hhea');
  const maxp = tables.get('maxp');
  const hmtx = tables.get('hmtx');
  const cmapTable = tables.get('cmap');
  if (!head || !hhea || !maxp || !hmtx || !cmapTable) {
    throw new Error('ttf: missing required table (head/hhea/maxp/hmtx/cmap)');
  }

  const unitsPerEm = buf.readUInt16BE(head.offset + 18);
  if (unitsPerEm <= 0) throw new Error('ttf: invalid unitsPerEm');
  const bbox: [number, number, number, number] = [
    buf.readInt16BE(head.offset + 36),
    buf.readInt16BE(head.offset + 38),
    buf.readInt16BE(head.offset + 40),
    buf.readInt16BE(head.offset + 42),
  ];

  const ascender = buf.readInt16BE(hhea.offset + 4);
  const descent = buf.readInt16BE(hhea.offset + 6);
  const numGlyphs = buf.readUInt16BE(maxp.offset + 4);
  const numberOfHMetrics = buf.readUInt16BE(hhea.offset + 34);

  // hmtx: `numberOfHMetrics` (advance, lsb) pairs, then bare advances for the rest.
  const widths: number[] = new Array(numGlyphs).fill(0);
  let lastAdvance = 0;
  for (let i = 0; i < numGlyphs; i++) {
    if (i < numberOfHMetrics) {
      lastAdvance = buf.readUInt16BE(hmtx.offset + i * 4);
    }
    widths[i] = lastAdvance;
  }

  // cmap: prefer (3,10) / (0,4..6) format 12, then (3,1)/(0,3) format 4.
  const cmap = new Map<number, number>();
  const subCount = buf.readUInt16BE(cmapTable.offset + 2);
  const subtables: Array<{ platform: number; encoding: number; offset: number }> = [];
  for (let i = 0; i < subCount; i++) {
    const rec = cmapTable.offset + 4 + i * 8;
    subtables.push({
      platform: buf.readUInt16BE(rec),
      encoding: buf.readUInt16BE(rec + 2),
      offset: cmapTable.offset + buf.readUInt32BE(rec + 4),
    });
  }
  const priority = (s: { platform: number; encoding: number }) =>
    s.platform === 3 && s.encoding === 10 ? 0 :
    s.platform === 0 && s.encoding >= 4 ? 1 :
    s.platform === 3 && s.encoding === 1 ? 2 :
    s.platform === 0 ? 3 : 9;
  const best = [...subtables].sort((a, b) => priority(a) - priority(b))[0];
  if (!best) throw new Error('ttf: no usable cmap subtable');
  const format = buf.readUInt16BE(best.offset);
  if (format === 12) {
    const nGroups = buf.readUInt32BE(best.offset + 12);
    for (let i = 0; i < nGroups; i++) {
      const rec = best.offset + 16 + i * 12;
      const start = buf.readUInt32BE(rec);
      const end = buf.readUInt32BE(rec + 4);
      const gid = buf.readUInt32BE(rec + 8);
      for (let c = start; c <= end && c <= 0x10ffff; c++) {
        if (gid + (c - start) < numGlyphs) cmap.set(c, gid + (c - start));
      }
    }
  } else if (format === 4) {
    const segCount = buf.readUInt16BE(best.offset + 6) / 2;
    const base = best.offset + 14;
    const endCodes: number[] = [];
    const startCodes: number[] = [];
    const deltas: number[] = [];
    const rangeOffsets: number[] = [];
    for (let i = 0; i < segCount; i++) {
      endCodes.push(buf.readUInt16BE(base + i * 2));
      startCodes.push(buf.readUInt16BE(base + segCount * 2 + i * 2));
      deltas.push(buf.readInt16BE(base + segCount * 4 + i * 2));
      rangeOffsets.push(buf.readUInt16BE(base + segCount * 6 + i * 2));
    }
    for (let i = 0; i < segCount; i++) {
      for (let c = startCodes[i]; c <= endCodes[i]; c++) {
        let g: number;
        if (rangeOffsets[i] === 0) {
          g = (c + deltas[i]) & 0xffff;
        } else {
          const addr = base + segCount * 6 + i * 2 + rangeOffsets[i] + (c - startCodes[i]) * 2;
          g = buf.readUInt16BE(addr);
          if (g !== 0) g = (g + deltas[i]) & 0xffff;
        }
        if (g !== 0 && g < numGlyphs) cmap.set(c, g);
      }
    }
  } else {
    throw new Error(`ttf: unsupported cmap format ${format}`);
  }

  return { unitsPerEm, ascender, descent, numGlyphs, bbox, widths, cmap };
}
