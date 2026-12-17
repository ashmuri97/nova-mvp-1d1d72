import { HttpError } from '../router.js';

/**
 * Presentation & infographic templates (Phase 4, Creative Studio — tranche 3).
 *
 * A zero-dependency registry of structured templates: each template declares
 * an ordered outline of sections (kind + per-language hints + limits). Deck
 * generation asks the model for strict JSON matching that outline, and the
 * deck renderer turns a validated document into PDF pages (one page per
 * section for slide decks, a single flowing page for infographics).
 *
 * Honest scope: templates are fixed outlines in code (not user-editable);
 * the model fills the content, the renderer lays it out — this is not a
 * visual slide editor and not PPTX export.
 */

export type DeckSectionKind = 'text' | 'bullets' | 'stats';

/** One outline slot of a template. */
export interface DeckSectionSpec {
  id: string;
  kind: DeckSectionKind;
  hintAr: string;
  hintEn: string;
  /** bullets kind: inclusive range of items expected from the model. */
  minBullets?: number;
  maxBullets?: number;
  /** stats kind: inclusive range of stats expected from the model. */
  minStats?: number;
  maxStats?: number;
}

export interface DeckTemplate {
  id: string;
  /** slides — one PDF page per section; infographic — a single flowing page. */
  kind: 'slides' | 'infographic';
  nameAr: string;
  nameEn: string;
  descAr: string;
  descEn: string;
  sections: DeckSectionSpec[];
}

/** A validated stat entry of an infographic/deck stats section. */
export interface DeckStat {
  value: string;
  label: string;
}

/** One filled section of a deck document. */
export interface DeckSection {
  id: string;
  heading: string;
  kind: DeckSectionKind;
  text?: string;
  bullets?: string[];
  stats?: DeckStat[];
}

/** A validated, stored deck document (artifact kind "deck", JSON content). */
export interface DeckDocument {
  title: string;
  templateId: string;
  language: 'ar' | 'en';
  topic: string;
  createdAt: string;
  sections: DeckSection[];
}

/** Content caps: the renderer and validator trim to these; the prompt asks for them. */
export const DECK_LIMITS = {
  title: 120,
  topic: 400,
  heading: 100,
  text: 800,
  bullets: 6,
  bulletLength: 160,
  stats: 6,
  statValue: 24,
  statLabel: 100,
} as const;

const TEMPLATES: DeckTemplate[] = [
  {
    id: 'pitch',
    kind: 'slides',
    nameAr: 'عرض تقديمي لمشروع ناشئ',
    nameEn: 'Startup pitch deck',
    descAr: 'ست شرائح: المشكلة، الحل، السوق، الجذب، الفريق، والطلب.',
    descEn: 'Six slides: problem, solution, market, traction, team, ask.',
    sections: [
      { id: 'problem', kind: 'bullets', hintAr: 'المشكلة التي يعانيها الجمهور المستهدف', hintEn: 'the problem the target audience suffers', minBullets: 2, maxBullets: 4 },
      { id: 'solution', kind: 'bullets', hintAr: 'الحل المقترح وكيف يعالج المشكلة', hintEn: 'the proposed solution and how it addresses the problem', minBullets: 2, maxBullets: 4 },
      { id: 'market', kind: 'text', hintAr: 'وصف السوق المستهدف وحجمه التقريبي', hintEn: 'the target market and its approximate size' },
      { id: 'traction', kind: 'stats', hintAr: 'مؤشرات تقدم ملموسة بأرقام', hintEn: 'concrete traction metrics as numbers', minStats: 2, maxStats: 4 },
      { id: 'team', kind: 'bullets', hintAr: 'الفريق وخبراته الأهم', hintEn: 'the team and its key experience', minBullets: 2, maxBullets: 5 },
      { id: 'ask', kind: 'text', hintAr: 'الطلب: التمويل أو الشراكة المطلوبة واستخدامه', hintEn: 'the ask: funding or partnership sought and its use' },
    ],
  },
  {
    id: 'report',
    kind: 'slides',
    nameAr: 'عرض تقرير نتائج',
    nameEn: 'Results report deck',
    descAr: 'خمس شرائح: الملخص، النتائج، المؤشرات، التوصيات، والخطوات التالية.',
    descEn: 'Five slides: summary, findings, metrics, recommendations, next steps.',
    sections: [
      { id: 'summary', kind: 'text', hintAr: 'ملخص تنفيذي موجز للنتائج', hintEn: 'a concise executive summary of the results' },
      { id: 'findings', kind: 'bullets', hintAr: 'أهم النتائج المستخلصة', hintEn: 'the key findings', minBullets: 3, maxBullets: 6 },
      { id: 'metrics', kind: 'stats', hintAr: 'مؤشرات الأداء بأرقام', hintEn: 'performance metrics as numbers', minStats: 2, maxStats: 6 },
      { id: 'recommendations', kind: 'bullets', hintAr: 'توصيات قابلة للتنفيذ', hintEn: 'actionable recommendations', minBullets: 2, maxBullets: 5 },
      { id: 'next', kind: 'text', hintAr: 'الخطوات التالية ومواعيدها', hintEn: 'next steps and their timeline' },
    ],
  },
  {
    id: 'education',
    kind: 'slides',
    nameAr: 'عرض تعليمي',
    nameEn: 'Educational deck',
    descAr: 'خمس شرائح: مقدمة، مفاهيم، أمثلة، تطبيق، وملخص.',
    descEn: 'Five slides: intro, concepts, examples, practice, summary.',
    sections: [
      { id: 'intro', kind: 'text', hintAr: 'مقدمة تشد الانتباه وتحدد الهدف التعليمي', hintEn: 'an engaging intro naming the learning goal' },
      { id: 'concepts', kind: 'bullets', hintAr: 'المفاهيم الأساسية', hintEn: 'the core concepts', minBullets: 3, maxBullets: 6 },
      { id: 'examples', kind: 'bullets', hintAr: 'أمثلة توضيحية', hintEn: 'illustrative examples', minBullets: 2, maxBullets: 4 },
      { id: 'practice', kind: 'text', hintAr: 'تمرين تطبيقي قصير', hintEn: 'a short applied exercise' },
      { id: 'summary', kind: 'bullets', hintAr: 'خلاصة الدرس', hintEn: 'the lesson summary', minBullets: 2, maxBullets: 5 },
    ],
  },
  {
    id: 'infographic',
    kind: 'infographic',
    nameAr: 'إنفوغرافيك',
    nameEn: 'Infographic',
    descAr: 'صفحة واحدة: عنوان بارز، أرقام رئيسية، خطوات، وخلاصة.',
    descEn: 'One page: headline, key numbers, steps, and a takeaway.',
    sections: [
      { id: 'headline', kind: 'text', hintAr: 'عنوان جانبي يلخص الرسالة في جملة', hintEn: 'a side headline summarizing the message in one sentence' },
      { id: 'numbers', kind: 'stats', hintAr: 'الأرقام الأهم', hintEn: 'the most important numbers', minStats: 2, maxStats: 4 },
      { id: 'steps', kind: 'bullets', hintAr: 'خطوات متسلسلة قصيرة', hintEn: 'short sequential steps', minBullets: 3, maxBullets: 5 },
      { id: 'takeaway', kind: 'text', hintAr: 'الخلاصة العملية للقارئ', hintEn: 'the practical takeaway for the reader' },
    ],
  },
];

/** All built-in templates (registry order). */
export function listDeckTemplates(): DeckTemplate[] {
  return TEMPLATES.map((t) => ({ ...t, sections: t.sections.map((s) => ({ ...s })) }));
}

/** One template by id, or null when unknown. */
export function getDeckTemplate(id: string): DeckTemplate | null {
  const t = TEMPLATES.find((tpl) => tpl.id === id);
  return t ? { ...t, sections: t.sections.map((s) => ({ ...s })) } : null;
}

/**
 * The prompt sent to the model for deck generation: asks for strict JSON
 * matching the template outline, in the request language. The brand style
 * block (if any) is appended by the caller after this prompt.
 */
export function buildDeckPrompt(template: DeckTemplate, topic: string, language: 'ar' | 'en'): string {
  const ar = language === 'ar';
  const lines: string[] = [];
  if (ar) {
    lines.push(`أنشئ ${template.kind === 'slides' ? 'عرضاً تقديمياً' : 'إنفوغرافيك'} بعنوان ومحتوى حول الموضوع: «${topic}».`);
    lines.push(`أعد JSON فقط، دون أي نص خارجه، بالبنية التالية:`);
    lines.push('{"title": "عنوان موجز", "sections": [{"id": "معرف القسم", "heading": "عنوان القسم", "kind": "نوع القسم", "text": "فقرة", "bullets": ["نقطة"], "stats": [{"value": "رقم", "label": "وصف"}]}]}');
    lines.push(`القسم "title" سلسلة نصية غير فارغة (حتى ${DECK_LIMITS.title} حرفاً).`);
    lines.push(`أعد ${template.sections.length} أقساماً بهذا الترتيب والأنواع حصراً:`);
    for (const s of template.sections) {
      const hint = s.hintAr;
      if (s.kind === 'text') {
        lines.push(`- "${s.id}" (kind: "text"): ${hint}. فقرة واحدة "text" (${DECK_LIMITS.text} حرفاً كحد أقصى) وعنوان "heading" حتى ${DECK_LIMITS.heading} حرفاً.`);
      } else if (s.kind === 'bullets') {
        lines.push(`- "${s.id}" (kind: "bullets"): ${hint}. مصفوفة "bullets" من ${s.minBullets} إلى ${s.maxBullets} نقطة، كل نقطة حتى ${DECK_LIMITS.bulletLength} حرفاً.`);
      } else {
        lines.push(`- "${s.id}" (kind: "stats"): ${hint}. مصفوفة "stats" من ${s.minStats} إلى ${s.maxStats} عناصر، كل عنصر {"value": رقم قصير, "label": وصف موجز}.`);
      }
    }
    lines.push('اكتب كل المحتوى بالعربية الفصحى المبسطة. أعد JSON صالحاً فقط.');
  } else {
    lines.push(`Create a ${template.kind === 'slides' ? 'presentation deck' : 'infographic'} titled and themed around: "${topic}".`);
    lines.push('Return JSON only, with no text outside it, in this structure:');
    lines.push('{"title": "short title", "sections": [{"id": "section id", "heading": "section heading", "kind": "section kind", "text": "paragraph", "bullets": ["point"], "stats": [{"value": "number", "label": "description"}]}]}');
    lines.push(`"title" is a non-empty string (up to ${DECK_LIMITS.title} characters).`);
    lines.push(`Return exactly ${template.sections.length} sections, in this order and with these kinds only:`);
    for (const s of template.sections) {
      const hint = s.hintEn;
      if (s.kind === 'text') {
        lines.push(`- "${s.id}" (kind: "text"): ${hint}. One "text" paragraph (at most ${DECK_LIMITS.text} characters) and a "heading" of at most ${DECK_LIMITS.heading} characters.`);
      } else if (s.kind === 'bullets') {
        lines.push(`- "${s.id}" (kind: "bullets"): ${hint}. A "bullets" array of ${s.minBullets} to ${s.maxBullets} points, each at most ${DECK_LIMITS.bulletLength} characters.`);
      } else {
        lines.push(`- "${s.id}" (kind: "stats"): ${hint}. A "stats" array of ${s.minStats} to ${s.maxStats} items, each {"value": short number, "label": brief description}.`);
      }
    }
    lines.push('Write all content in clear, simple English. Return valid JSON only.');
  }
  return lines.join('\n');
}

/* ---------- validation (model output → DeckDocument) ---------- */

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function trimTo(v: string, max: number): string {
  return v.trim().slice(0, max);
}

function structuralError(template: DeckTemplate, detail: string): HttpError {
  return new HttpError(502, `The model did not return content matching the "${template.id}" template (${detail}). Check the configured model provider and retry.`);
}

function validateSection(template: DeckTemplate, spec: DeckSectionSpec, raw: unknown, index: number): DeckSection {
  const obj = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : null;
  if (!obj) throw structuralError(template, `section ${index + 1} is not an object`);
  const heading = trimTo(asString(obj.heading) ?? '', DECK_LIMITS.heading);
  if (!heading) throw structuralError(template, `section ${index + 1} ("${spec.id}") has no heading`);
  const section: DeckSection = { id: spec.id, heading, kind: spec.kind };

  if (spec.kind === 'text') {
    const text = trimTo(asString(obj.text) ?? '', DECK_LIMITS.text);
    if (!text) throw structuralError(template, `section "${spec.id}" has no text`);
    section.text = text;
    return section;
  }

  if (spec.kind === 'bullets') {
    const arr = Array.isArray(obj.bullets) ? obj.bullets : [];
    const bullets: string[] = [];
    for (const b of arr) {
      const item = trimTo(asString(b) ?? '', DECK_LIMITS.bulletLength);
      if (item) bullets.push(item);
    }
    const min = spec.minBullets ?? 2;
    if (bullets.length < min) {
      throw structuralError(template, `section "${spec.id}" needs at least ${min} bullets`);
    }
    section.bullets = bullets.slice(0, spec.maxBullets ?? DECK_LIMITS.bullets);
    return section;
  }

  // stats
  const arr = Array.isArray(obj.stats) ? obj.stats : [];
  const stats: DeckStat[] = [];
  for (const s of arr) {
    const so = typeof s === 'object' && s !== null ? (s as Record<string, unknown>) : null;
    if (!so) continue;
    const value = trimTo(asString(so.value) ?? (typeof so.value === 'number' ? String(so.value) : ''), DECK_LIMITS.statValue);
    const label = trimTo(asString(so.label) ?? '', DECK_LIMITS.statLabel);
    if (value && label) stats.push({ value, label });
  }
  const min = spec.minStats ?? 2;
  if (stats.length < min) {
    throw structuralError(template, `section "${spec.id}" needs at least ${min} stats`);
  }
  section.stats = stats.slice(0, spec.maxStats ?? DECK_LIMITS.stats);
  return section;
}

/**
 * Validate parsed model output against a template. Structural mismatches
 * (missing/short sections, wrong kinds, empty content) are rejected with a
 * 502; over-length content is trimmed to the documented caps. Returns the
 * normalized document (ids forced to the template's, language recorded).
 */
export function validateDeckDocument(
  template: DeckTemplate,
  parsed: unknown,
  language: 'ar' | 'en',
  topic: string
): DeckDocument {
  const obj = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  if (!obj) throw structuralError(template, 'not a JSON object');
  const title = trimTo(asString(obj.title) ?? '', DECK_LIMITS.title);
  if (!title) throw structuralError(template, 'no title');
  const rawSections = Array.isArray(obj.sections) ? obj.sections : [];
  if (rawSections.length !== template.sections.length) {
    throw structuralError(template, `expected ${template.sections.length} sections, got ${rawSections.length}`);
  }
  const sections: DeckSection[] = template.sections.map((spec, i) => validateSection(template, spec, rawSections[i], i));
  return {
    title,
    templateId: template.id,
    language,
    topic: topic.trim().slice(0, DECK_LIMITS.topic),
    createdAt: new Date().toISOString(),
    sections,
  };
}
