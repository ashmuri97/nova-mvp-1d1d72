/**
 * Arabic shaping and bidirectional layout for the PDF exporter
 * (zero dependencies, presentation-forms approach).
 *
 * Shaping: contextual glyph forms are selected via the Unicode Arabic
 * Presentation Forms (U+FE70..U+FEFF) the way classic "arabic reshaper"
 * implementations work — no OpenType GSUB parsing. This requires a font whose
 * cmap maps presentation forms; Amiri (the embedded font) maps 140/144 of
 * them (the four gaps are unassigned Unicode codepoints, not letters).
 * Lam + alef ligatures (FEF5..FEFC) are applied explicitly.
 *
 * Bidirectional layout: a simplified, run-based algorithm, not the full
 * Unicode Bidi algorithm (UAX #9). Lines are split into strong-direction
 * runs (Arabic / Latin), neutrals attach to the preceding run, runs are
 * laid out right-to-left when the line's first strong character is Arabic
 * (the normal case for this product), and mirrored pairs are swapped inside
 * RTL runs. Embedded Latin words and numbers keep their internal order.
 *
 * Honest limitations (also in the docs): harakat (fatha, damma, shadda, …)
 * are emitted as spacing characters, not GPOS-combined marks; calligraphic
 * contextual alternates and kerning beyond presentation forms are not
 * applied; mixed-direction edge cases beyond run reordering are not
 * UAX #9-complete.
 */

/** [isolated, final, initial, medial] for dual-joining letters. */
const DUAL_FORMS: Record<number, [number, number, number, number]> = {
  0x0626: [0xfe89, 0xfe8a, 0xfe8b, 0xfe8c], // ئ
  0x0628: [0xfe8f, 0xfe90, 0xfe91, 0xfe92], // ب
  0x062a: [0xfe95, 0xfe96, 0xfe97, 0xfe98], // ت
  0x062b: [0xfe99, 0xfe9a, 0xfe9b, 0xfe9c], // ث
  0x062c: [0xfe9d, 0xfe9e, 0xfe9f, 0xfea0], // ج
  0x062d: [0xfea1, 0xfea2, 0xfea3, 0xfea4], // ح
  0x062e: [0xfea5, 0xfea6, 0xfea7, 0xfea8], // خ
  0x0633: [0xfeb1, 0xfeb2, 0xfeb3, 0xfeb4], // س
  0x0634: [0xfeb5, 0xfeb6, 0xfeb7, 0xfeb8], // ش
  0x0635: [0xfeb9, 0xfeba, 0xfebb, 0xfebc], // ص
  0x0636: [0xfebd, 0xfebe, 0xfebf, 0xfec0], // ض
  0x0637: [0xfec1, 0xfec2, 0xfec3, 0xfec4], // ط
  0x0638: [0xfec5, 0xfec6, 0xfec7, 0xfec8], // ظ
  0x0639: [0xfec9, 0xfeca, 0xfecb, 0xfecc], // ع
  0x063a: [0xfecd, 0xfece, 0xfecf, 0xfed0], // غ
  0x0640: [0x0640, 0x0640, 0x0640, 0x0640], // ـ tatweel
  0x0641: [0xfed1, 0xfed2, 0xfed3, 0xfed4], // ف
  0x0642: [0xfed5, 0xfed6, 0xfed7, 0xfed8], // ق
  0x0643: [0xfed9, 0xfeda, 0xfedb, 0xfedc], // ك
  0x0644: [0xfedd, 0xfede, 0xfedf, 0xfee0], // ل
  0x0645: [0xfee1, 0xfee2, 0xfee3, 0xfee4], // م
  0x0646: [0xfee5, 0xfee6, 0xfee7, 0xfee8], // ن
  0x0647: [0xfee9, 0xfeea, 0xfeeb, 0xfeec], // ه
  0x064a: [0xfef1, 0xfef2, 0xfef3, 0xfef4], // ي
};

/** [isolated, final] for right-joining-only letters. */
const RIGHT_FORMS: Record<number, [number, number]> = {
  0x0622: [0xfe81, 0xfe82], // آ
  0x0623: [0xfe83, 0xfe84], // أ
  0x0624: [0xfe85, 0xfe86], // ؤ
  0x0625: [0xfe87, 0xfe88], // إ
  0x0627: [0xfe8d, 0xfe8e], // ا
  0x0629: [0xfe93, 0xfe94], // ة
  0x062f: [0xfea9, 0xfeaa], // د
  0x0630: [0xfeab, 0xfeac], // ذ
  0x0631: [0xfead, 0xfeae], // ر
  0x0632: [0xfeaf, 0xfeb0], // ز
  0x0648: [0xfeed, 0xfeee], // و
  0x0649: [0xfeef, 0xfef0], // ى
  0x0671: [0xfb50, 0xfb51], // ٱ
};

/** lam + alef variant → [isolated, final] ligature. */
const LAM_ALEF: Record<number, [number, number]> = {
  0x0622: [0xfef5, 0xfef6], // لآ
  0x0623: [0xfef7, 0xfef8], // لأ
  0x0625: [0xfef9, 0xfefa], // لإ
  0x0627: [0xfefb, 0xfefc], // لا
};

/** Marks and signs: join-transparent (they never affect neighbouring forms). */
function isTransparent(c: number): boolean {
  return (c >= 0x0610 && c <= 0x061a) || (c >= 0x064b && c <= 0x065f) || c === 0x0670 ||
    (c >= 0x06d6 && c <= 0x06dc) || (c >= 0x06df && c <= 0x06e4) ||
    (c >= 0x06e7 && c <= 0x06e8) || (c >= 0x06ea && c <= 0x06ed) ||
    c === 0x200b || c === 0x200c || c === 0x200d || c === 0x2060;
}

/** Can this character be joined from the right side of a word (i.e. does it connect forward)? */
function joinsForward(c: number): boolean {
  return c in DUAL_FORMS;
}

/** Can this character join to the left side of a word (i.e. can it receive a forward join)? */
function joinsBackward(c: number): boolean {
  return c in DUAL_FORMS || c in RIGHT_FORMS;
}

/**
 * Replace Arabic letters with their contextual presentation forms (logical
 * order preserved). Lam + alef pairs become single ligature characters.
 */
export function shapeArabic(text: string): string {
  const codes = Array.from(text).map((ch) => ch.codePointAt(0)!);
  const out: number[] = [];
  let i = 0;
  while (i < codes.length) {
    const c = codes[i];
    // Lam followed by an alef variant → ligature.
    if (c === 0x0644 && i + 1 < codes.length && codes[i + 1] in LAM_ALEF) {
      const lig = LAM_ALEF[codes[i + 1]];
      const prev = lastJoinable(codes, i);
      out.push(prev ? lig[1] : lig[0]); // final form when the lam itself was joined
      i += 2;
      continue;
    }
    if (c in DUAL_FORMS || c in RIGHT_FORMS) {
      const prev = lastJoinable(codes, i);
      const next = nextJoinable(codes, i);
      if (c in DUAL_FORMS) {
        const [iso, fin, ini, med] = (DUAL_FORMS as Record<number, [number, number, number, number]>)[c];
        if (prev && next) out.push(med);
        else if (prev) out.push(fin);
        else if (next) out.push(ini);
        else out.push(iso);
      } else {
        const [iso, fin] = (RIGHT_FORMS as Record<number, [number, number]>)[c];
        out.push(prev ? fin : iso);
      }
      i++;
      continue;
    }
    out.push(c);
    i++;
  }
  return out.map((c) => String.fromCodePoint(c)).join('');

  // Whether the previous non-transparent letter connects forward (looking at the
  // already-shaped output, which is presentation forms — those never join
  // forward again, so the lookback stops there and checks the original input).
  function lastJoinable(input: number[], idx: number): boolean {
    for (let j = idx - 1; j >= 0; j--) {
      const c = input[j];
      if (isTransparent(c)) continue;
      return joinsForward(c);
    }
    return false;
  }
  // Whether the next non-transparent letter can receive a join.
  function nextJoinable(input: number[], idx: number): boolean {
    for (let j = idx + 1; j < input.length; j++) {
      const c = input[j];
      if (isTransparent(c)) continue;
      return joinsBackward(c);
    }
    return false;
  }
}

/** Strong RTL: Arabic blocks plus presentation forms. */
export function isRtlChar(c: number): boolean {
  return (c >= 0x0600 && c <= 0x06ff) || (c >= 0x0750 && c <= 0x077f) ||
    (c >= 0x08a0 && c <= 0x08ff) || (c >= 0xfb50 && c <= 0xfdff) ||
    (c >= 0xfe70 && c <= 0xfeff) || c === 0x200f;
}

/** Weak "number-like" characters treated as LTR runs (both Latin and Arabic-Indic digits run left-to-right). */
function isNumberChar(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x0660 && c <= 0x0669) ||
    (c >= 0x06f0 && c <= 0x06f9) || c === 0x2e || c === 0x2c || c === 0x25 || c === 0x2b || c === 0x2d;
}

/** Mirrored pairs get swapped inside RTL runs so brackets face the right way. */
const MIRRORED: Record<number, number> = {
  [0x28]: 0x29, [0x29]: 0x28, [0x5b]: 0x5d, [0x5d]: 0x5b,
  [0x7b]: 0x7d, [0x7d]: 0x7b, [0x3c]: 0x3e, [0x3e]: 0x3c,
  [0x2039]: 0x203a, [0x203a]: 0x2039, [0x060c]: 0x060c, [0x061b]: 0x061b,
};

/**
 * One line, logical → visual order (a single string). Shaping happens first;
 * reordering works on the shaped characters.
 */
export function lineToVisual(line: string): string {
  const shaped = Array.from(shapeArabic(line)).map((ch) => ch.codePointAt(0)!);
  if (shaped.length === 0) return '';
  type Dir = 'R' | 'L';
  const dirOf = (c: number): Dir | null =>
    isRtlChar(c) ? 'R'
      : /[A-Za-z\u00c0-\u024f]/.test(String.fromCodePoint(c)) || isNumberChar(c) ? 'L'
        : null;

  // 1. Resolve every character to a direction: strong characters keep theirs,
  //    neutrals take the nearest strong on either side (previous wins;
  //    leading neutrals take the direction of the first strong character).
  const dirs: Dir[] = shaped.map((c) => dirOf(c) ?? 'L');
  for (let i = 0; i < shaped.length; i++) {
    if (dirOf(shaped[i])) continue;
    let prev: Dir | null = null;
    for (let j = i - 1; j >= 0; j--) { const d = dirOf(shaped[j]); if (d) { prev = d; break; } }
    let next: Dir | null = null;
    for (let j = i + 1; j < shaped.length; j++) { const d = dirOf(shaped[j]); if (d) { next = d; break; } }
    dirs[i] = prev ?? next ?? 'L';
  }

  // 2. Merge consecutive same-direction characters into runs.
  const runs: Array<{ dir: Dir; codes: number[] }> = [];
  shaped.forEach((c, i) => {
    const last = runs[runs.length - 1];
    if (last && last.dir === dirs[i]) last.codes.push(c);
    else runs.push({ dir: dirs[i], codes: [c] });
  });

  // 3. Base direction from the first run; lay the runs out visually.
  const baseRtl = runs[0].dir === 'R';
  const visual: number[] = [];
  const ordered = baseRtl ? [...runs].reverse() : runs;
  for (const run of ordered) {
    if (run.dir === 'R') {
      for (const c of [...run.codes].reverse()) visual.push(MIRRORED[c] ?? c);
    } else {
      visual.push(...run.codes);
    }
  }
  return visual.map((c) => String.fromCodePoint(c)).join('');
}
