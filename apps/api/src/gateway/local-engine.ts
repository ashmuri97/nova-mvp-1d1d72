import { Language } from '../language.js';
import { CompletionRequest, CompletionResult, ModelInfo } from './types.js';
import { estimateTokens } from './util.js';
import { StreamCallback } from './streaming.js';

const LOCAL_NOTICE_AR = '— أُنتجت هذه النتيجة بواسطة المحرك المحلي الاقتصادي (بدون اتصال). لجودة أعلى اربط مزود نموذج خارجي.';
const LOCAL_NOTICE_EN = '— Produced by the local economy engine (offline). Connect an external model provider for higher quality.';

export function detectLanguage(text: string): Language {
  const arabic = (text.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (arabic === 0 && latin === 0) return 'other';
  return arabic >= latin ? 'ar' : 'en';
}

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?؟۔])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 15);
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 1)
  );
}

function extractiveAnswer(question: string, context: string, language: Language): string {
  const sentences = splitSentences(context);
  if (sentences.length === 0) {
    return language === 'ar'
      ? 'لا يحتوي السياق المتاح (الملفات والذاكرة) على معلومات كافية للإجابة. ارفع ملفات ذات صلة أو أضف معلومات إلى ذاكرة المشروع.'
      : 'The available context (files and memory) does not contain enough information to answer. Upload relevant files or add project memory.';
  }
  const qTokens = tokenize(question);
  const scored = sentences.map((s, i) => {
    const sTokens = tokenize(s);
    let overlap = 0;
    for (const t of qTokens) if (sTokens.has(t)) overlap += 1;
    return { s, score: overlap - i * 0.01, i };
  });
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 4).filter((x) => x.score > 0).sort((a, b) => a.i - b.i);
  const chosen = (top.length > 0 ? top : scored.slice(0, 2)).map((x) => x.s);
  const heading = language === 'ar' ? 'خلاصة من سياق المشروع:\n' : 'Summary from project context:\n';
  return heading + chosen.map((s) => '- ' + s).join('\n');
}

function planFor(goal: string, language: Language): string {
  const ar = language === 'ar';
  const lines = ar
    ? ['خطة تنفيذ مقترحة للهدف: ' + goal, '',
      '1. التأصيل: توضيح النتيجة المطلوبة والقيود والمعايير.',
      '2. البحث والتجميع: جمع المعلومات والملفات والمصادر ذات الصلة.',
      '3. التخطيط التفصيلي: تحويل الهدف إلى مهام قابلة للقياس مع ترتيب التنفيذ.',
      '4. التنفيذ: إنتاج المخرجات على مراحل مع مراجعة كل مرحلة.',
      '5. التحقق: اختبار الجودة والصحة والاكتمال مقابل المعايير.',
      '6. التسليم: حفظ النتيجة وتوثيقها وتقديمها بصيغة قابلة للاستخدام.', '',
      'المهام المقترحة:', '- تحديد المتطلبات وحفظها في ذاكرة المشروع.', '- إعداد المسودة الأولى.', '- مراجعة وتحسين ثم اعتماد النسخة النهائية.']
    : ['Suggested execution plan for: ' + goal, '',
      '1. Grounding: clarify the desired outcome, constraints and criteria.',
      '2. Research: gather relevant information, files and sources.',
      '3. Detailed planning: break the goal into measurable ordered tasks.',
      '4. Execution: produce deliverables in reviewed stages.',
      '5. Validation: test quality, correctness and completeness.',
      '6. Delivery: save, document and present the result.', '',
      'Suggested tasks:', '- Capture requirements into project memory.', '- Prepare the first draft.', '- Review, improve and approve the final version.'];
  return lines.join('\n');
}

function analyze(goal: string, context: string, language: Language): string {
  const ar = language === 'ar';
  const facts = splitSentences(context).slice(0, 5);
  const lines: string[] = ar
    ? ['تحليل مبدئي للطلب: ' + goal, '',
      'الجوانب الواجب فحصها:',
      '- صحة المدخلات واكتمالها.',
      '- الافتراضات الضمنية وأثرها على النتيجة.',
      '- المخاطر الرئيسية وبدائل المعالجة.',
      '- مؤشرات النجاح القابلة للقياس.']
    : ['Initial analysis of: ' + goal, '',
      'Aspects to examine:',
      '- Input validity and completeness.',
      '- Implicit assumptions and their impact.',
      '- Key risks and mitigations.',
      '- Measurable success criteria.'];
  if (facts.length > 0) {
    lines.push('', ar ? 'معلومات مستخرجة من السياق:' : 'Extracted from context:');
    facts.forEach((f) => lines.push('- ' + f));
  }
  return lines.join('\n');
}

function writeDraft(goal: string, context: string, language: Language): string {
  const ar = language === 'ar';
  const facts = splitSentences(context).slice(0, 3);
  const lines: string[] = ar
    ? ['# ' + goal, '',
      '## مقدمة', 'تعرض هذه الوثيقة الموضوع المطلوب من حيث الفكرة العامة وأهم النقاط.', '',
      '## النقاط الرئيسية']
    : ['# ' + goal, '',
      '## Introduction', 'This document presents the requested topic: general idea and key points.', '',
      '## Key points'];
  if (facts.length > 0) {
    facts.forEach((f) => lines.push('- ' + f));
  } else {
    lines.push(ar ? '- يُنصح برفع ملفات أو إضافة معلومات إلى ذاكرة المشروع لإثراء المسودة.' : '- Upload files or add project memory to enrich the draft.');
  }
  lines.push('', ar ? '## التوصيات' : '## Recommendations');
  lines.push(ar ? '- مراجعة المسودة وتحديد الفقرات الناقصة قبل الاعتماد.' : '- Review the draft and identify missing sections before approval.');
  return lines.join('\n');
}

function dataStats(input: string, language: Language): string {
  const rows = input.trim().split(/\n+/).filter(Boolean);
  const ar = language === 'ar';
  if (rows.length < 2) {
    return ar
      ? 'البيانات غير كافية للتحليل الإحصائي. أرفق جدولاً بصيغة CSV يتضمن صف عناوين وصفوف بيانات.'
      : 'Not enough data for statistical analysis. Attach a CSV table with a header row and data rows.';
  }
  const header = rows[0].split(',').map((h) => h.trim());
  const dataRows = rows.slice(1);
  const lines = [ar ? 'تحليل البيانات المرفقة:' : 'Analysis of the attached data:', ''];
  lines.push(ar ? '- عدد الصفوف: ' + dataRows.length : '- Rows: ' + dataRows.length);
  lines.push(ar ? '- عدد الأعمدة: ' + header.length : '- Columns: ' + header.length);
  header.forEach((col, i) => {
    const values = dataRows.map((r) => r.split(',')[i]?.trim()).filter((v) => v !== undefined && v !== '');
    const nums = values.map(Number).filter((n) => Number.isFinite(n));
    const isNumeric = nums.length >= Math.max(1, values.length * 0.6);
    if (isNumeric && nums.length > 0) {
      const mean = nums.reduce((a, b) => a + b, 0) / nums.length;
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      lines.push(
        ar
          ? '- العمود «' + col + '»: رقمي — المتوسط ' + mean.toFixed(2) + '، الأدنى ' + min + '، الأعلى ' + max + '.'
          : '- Column "' + col + '": numeric — mean ' + mean.toFixed(2) + ', min ' + min + ', max ' + max + '.'
      );
    } else {
      const distinct = new Set(values).size;
      lines.push(
        ar
          ? '- العمود «' + col + '»: نصي — ' + distinct + ' قيمة مميزة.'
          : '- Column "' + col + '": text — ' + distinct + ' distinct values.'
      );
    }
  });
  return lines.join('\n');
}

function studyNotes(context: string, language: Language): string {
  const ar = language === 'ar';
  const sentences = splitSentences(context);
  if (sentences.length === 0) {
    return ar
      ? 'لإعداد ملاحظات دراسية أرفق نصاً أو ملفات تحتوي المحتوى التعليمي.'
      : 'To prepare study notes, attach text or files containing the learning material.';
  }
  const lines = [ar ? 'بطاقات تعليمية مستخرجة من المحتوى:' : 'Study cards extracted from the material:', ''];
  sentences.slice(0, 6).forEach((s, i) => {
    lines.push((i + 1) + '. ' + s);
  });
  return lines.join('\n');
}

export function runLocalEngine(req: CompletionRequest): CompletionResult {
  const started = Date.now();
  const userMsg = [...req.messages].reverse().find((m) => m.role === 'user');
  const systemMsg = req.messages.find((m) => m.role === 'system');
  const goal = userMsg?.content ?? '';
  const context = systemMsg?.content ?? '';
  let text: string;

  switch (req.taskKind) {
    case 'planning':
      text = planFor(goal, req.language);
      break;
    case 'analysis':
      text = analyze(goal, context, req.language);
      break;
    case 'writing':
      text = writeDraft(goal, context, req.language);
      break;
    case 'data':
      text = dataStats([context, goal].join('\n'), req.language);
      break;
    case 'education':
      text = studyNotes(context || goal, req.language);
      break;
    case 'file_analysis':
    case 'simple_qa':
    default:
      text = extractiveAnswer(goal, context, req.language);
      break;
    case 'translation':
      text = req.language === 'ar'
        ? 'الترجمة الفعلية تتطلب نموذج لغوي متصلاً بالشبكة. اربط مزود نموذج خارجي (OpenAI-compatible) لتشغيل الترجمة.'
        : 'Real translation requires a networked language model. Connect an external provider (OpenAI-compatible) to enable translation.';
      break;
    case 'coding':
      text = req.language === 'ar'
        ? 'ملاحظات تنفيذ برمجي للطلب: ' + goal + '\n\n1. توضيح المتطلبات وواجهات الإدخال والإخراج.\n2. اختيار التقنية وهيكلة المشروع.\n3. التنفيذ على مراحل مع اختبارات لكل مرحلة.\n4. المراجعة الأمنية وفحص الأداء.\n\nالتوليد الفعلي للكود يتطلب نموذج برمجة متصلاً بالشبكة.'
        : 'Software implementation notes for: ' + goal + '\n\n1. Clarify requirements and I/O interfaces.\n2. Choose the stack and project structure.\n3. Implement in stages with tests per stage.\n4. Security review and performance check.\n\nActual code generation requires a networked coding model.';
      break;
  }

  const lang = req.language === 'ar' ? 'ar' : 'en';
  const notice = lang === 'ar' ? LOCAL_NOTICE_AR : LOCAL_NOTICE_EN;
  if (req.responseFormat === 'json') {
    // Structured output (Phase 3): wrap the generated content in a valid JSON
    // envelope instead of appending the notice to the text.
    text = JSON.stringify({
      taskKind: req.taskKind,
      language: req.language,
      output: text,
      notice,
    });
  } else {
    text += '\n\n' + notice;
  }

  const tokensIn = req.messages.reduce((acc, m) => acc + estimateTokens(m.content), 0);
  const tokensOut = estimateTokens(text);
  return {
    text,
    provider: 'nova-local',
    model: 'nova-local-economy-1',
    tokensIn,
    tokensOut,
    costCredits: 0,
    latencyMs: Date.now() - started,
  };
}

/**
 * Streamed variant of the local engine: the same deterministic output, split
 * into word-level deltas delivered synchronously (no artificial latency).
 * The concatenation of all deltas equals the plain completion text.
 */
export async function streamLocalEngine(req: CompletionRequest, onDelta: StreamCallback): Promise<CompletionResult> {
  const result = runLocalEngine(req);
  const words = result.text.match(/\S+\s*/g) ?? [result.text];
  const chunkSize = 3;
  for (let i = 0; i < words.length; i += chunkSize) {
    onDelta(words.slice(i, i + chunkSize).join(''));
  }
  return result;
}

export function createLocalModel(): ModelInfo {
  return {
    id: 'nova-local-economy-1',
    displayName: 'NOVA Local Economy Engine',
    capabilities: ['simple_qa', 'writing', 'analysis', 'planning', 'data', 'file_analysis', 'education'],
    quality: 5,
    speed: 10,
    costPer1kIn: 0,
    costPer1kOut: 0,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    healthCheck: async () => ({
      ok: true,
      latencyMs: 0,
      detail: 'Local engine is always available',
      checkedAt: new Date().toISOString(),
    }),
    complete: async (req) => runLocalEngine(req),
    stream: async (req, onDelta) => streamLocalEngine(req, onDelta),
  };
}
