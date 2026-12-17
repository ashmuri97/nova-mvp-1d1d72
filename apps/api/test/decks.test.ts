import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { ModelInfo, CompletionRequest, CompletionResult } from '../src/gateway/types.js';
import { saveBrandingKit } from '../src/creative/branding.js';
import { listDeckTemplates, getDeckTemplate, buildDeckPrompt, validateDeckDocument, DECK_LIMITS } from '../src/creative/templates.js';
import { generateProjectDeck, listProjectDecks, getDeckArtifact } from '../src/creative/decks.js';
import { renderDeckPdf } from '../src/exports/deck.js';
import { HttpError } from '../src/router.js';
import type { DataStore } from '../src/store/types.js';

/**
 * Creative Studio, tranche 3: presentation & infographic templates (Phase 4).
 *
 * Coverage: the template registry's integrity, the deck prompt (Arabic and
 * English), strict validation of model output (structural mismatch → honest
 * 502; over-length → normalized to the documented caps), the deck service
 * (wire request shape, artifact/version/usage/audit rows, branding kit
 * feeding, input validation), the deck→PDF renderer (page structure, brand
 * accent, xref integrity, infographic single-page flow) — and one HTTP
 * deployment test against a stub OpenAI-compatible chat provider that
 * captures the wire request. No live provider is exercised anywhere.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-decks-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مبدع');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع العروض']);
  return { userId: user.id, projectId: res.id };
}

function fakeChatModel(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelInfo {
  return {
    id: 'stub-deck-model',
    displayName: 'Stub deck model',
    provider: 'stub',
    capabilities: ['writing'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: impl,
  };
}

function stubGateway(impl: (req: CompletionRequest) => Promise<CompletionResult>): ModelGateway {
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(fakeChatModel(impl));
  return gateway;
}

function okCompletion(text: string): CompletionResult {
  return { text, provider: 'stub', model: 'stub-deck-model', tokensIn: 100, tokensOut: 200, costCredits: 0.05, latencyMs: 5 };
}

interface LooseDeckSection {
  id: string;
  heading: string;
  kind: string;
  text?: string;
  bullets?: string[];
  stats?: Array<{ value: string; label: string }>;
}

const PITCH_DECK: { title: string; sections: LooseDeckSection[] } = {
  title: 'منصة قهوة يمنية',
  sections: [
    { id: 'problem', heading: 'المشكلة', kind: 'bullets', bullets: ['صعوبة الوصول إلى القهوة المختصة', 'أسعار مرتفعة للوسطاء'] },
    { id: 'solution', heading: 'الحل', kind: 'bullets', bullets: ['منصة تربط المزارع بالمستهلك', 'تحكيم جودة مختص'] },
    { id: 'market', heading: 'السوق', kind: 'text', text: 'سوق القهوة المختصة في المنطقة ينمو بمعدل ثنائي الرقم سنوياً مع تحول واضح نحو الشراء الإلكتروني.' },
    { id: 'traction', heading: 'الجذب', kind: 'stats', stats: [{ value: '12K', label: 'مستخدم مسجل' }, { value: '35%', label: 'نمو شهري' }] },
    { id: 'team', heading: 'الفريق', kind: 'bullets', bullets: ['خبير قهوة محمّص', 'مهندس منصات', 'مسوّق رقمي'] },
    { id: 'ask', heading: 'الطلب', kind: 'text', text: 'نطلب تمويلاً لتوسيع شبكة التوصيل إلى ثلاث مدن جديدة.' },
  ],
};

// ---------- template registry ----------

test('deck template registry is well-formed; unknown ids are rejected honestly', () => {
  const templates = listDeckTemplates();
  assert.equal(templates.length, 4, 'four built-in templates ship');
  assert.deepEqual(templates.map((t) => t.id).sort(), ['education', 'infographic', 'pitch', 'report']);
  const ids = new Set(templates.map((t) => t.id));
  assert.equal(ids.size, templates.length, 'template ids are unique');
  for (const t of templates) {
    assert.ok(t.nameAr && t.nameEn && t.descAr && t.descEn, 'both languages carry a name and description');
    assert.ok(t.sections.length >= 4, 'every template has a real outline');
    for (const s of t.sections) {
      assert.ok(['text', 'bullets', 'stats'].includes(s.kind), 'section kinds are the known set');
      assert.ok(s.hintAr && s.hintEn, 'section hints exist in both languages');
      if (s.kind === 'bullets') assert.ok(s.minBullets! <= s.maxBullets!);
      if (s.kind === 'stats') assert.ok(s.minStats! <= s.maxStats!);
    }
  }
  const pitch = getDeckTemplate('pitch');
  assert.ok(pitch);
  assert.equal(pitch!.kind, 'slides');
  assert.equal(pitch!.sections.length, 6);
  const infographic = getDeckTemplate('infographic');
  assert.ok(infographic);
  assert.equal(infographic!.kind, 'infographic');
  assert.equal(getDeckTemplate('nope'), null, 'unknown ids return null');
});

test('buildDeckPrompt embeds the topic, the full outline and the JSON contract', () => {
  const pitch = getDeckTemplate('pitch')!;
  const ar = buildDeckPrompt(pitch, 'قهوة يمنية مختصة', 'ar');
  assert.ok(ar.includes('قهوة يمنية مختصة'), 'the topic rides the prompt');
  assert.ok(ar.includes('JSON'), 'strict JSON is demanded');
  for (const s of pitch.sections) assert.ok(ar.includes(`"${s.id}"`), `section ${s.id} is specified`);
  assert.ok(ar.includes('bullets') && ar.includes('stats') && ar.includes('text'));

  const en = buildDeckPrompt(pitch, 'Yemeni specialty coffee', 'en');
  assert.ok(en.includes('Yemeni specialty coffee'));
  assert.ok(en.includes('Return JSON only'));
  for (const s of pitch.sections) assert.ok(en.includes(`"${s.id}"`));
});

// ---------- validation ----------

test('validateDeckDocument rejects structural mismatches with honest 502s', () => {
  const pitch = getDeckTemplate('pitch')!;
  const isBad502 = (err: unknown): boolean => err instanceof HttpError && err.status === 502;
  const expectThrow = (parsed: unknown): void => {
    assert.throws(() => validateDeckDocument(pitch, parsed, 'ar', 'موضوع'), isBad502);
  };
  expectThrow(null);
  expectThrow('نص ليس كائناً');
  expectThrow({ title: '' });
  expectThrow({ title: 'عنوان' }); // no sections array
  expectThrow({ title: 'عنوان', sections: PITCH_DECK.sections.slice(0, 4) }); // too few sections
  const emptyText = JSON.parse(JSON.stringify(PITCH_DECK)) as typeof PITCH_DECK;
  emptyText.sections[2].text = '   ';
  expectThrow({ title: 'عنوان', sections: emptyText.sections });
  const fewBullets = JSON.parse(JSON.stringify(PITCH_DECK)) as typeof PITCH_DECK;
  fewBullets.sections[0].bullets = ['نقطة وحيدة'];
  expectThrow({ title: 'عنوان', sections: fewBullets.sections });
  const fewStats = JSON.parse(JSON.stringify(PITCH_DECK)) as typeof PITCH_DECK;
  fewStats.sections[3].stats = [{ value: '1', label: 'واحد فقط' }];
  expectThrow({ title: 'عنوان', sections: fewStats.sections });
});

test('validateDeckDocument normalizes over-length content to the documented caps', () => {
  const pitch = getDeckTemplate('pitch')!;
  const doc = JSON.parse(JSON.stringify(PITCH_DECK)) as typeof PITCH_DECK;
  const longBullets = Array.from({ length: 10 }, (_, i) => `نقطة رقم ${i}`);
  doc.sections[0].bullets = longBullets;
  doc.sections[0].heading = 'عنوان'.repeat(60); // 240 chars, over the cap
  const validated = validateDeckDocument(pitch, doc, 'ar', 'موضوع');
  const problem = validated.sections.find((s) => s.id === 'problem')!;
  assert.equal(problem.bullets!.length, pitch.sections[0].maxBullets!, 'bullets are trimmed to the template cap');
  assert.ok(problem.heading.length <= DECK_LIMITS.heading, 'the heading is trimmed');
  assert.equal(validated.templateId, 'pitch');
  assert.equal(validated.language, 'ar');
  assert.equal(validated.sections.every((s) => s.heading.length > 0), true);
});

// ---------- service ----------

test('generateProjectDeck fills a template via the gateway and stores a deck artifact', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'deck-generate@example.com');
  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify(PITCH_DECK));
  });

  const report = await generateProjectDeck(db, gateway, userId, projectId, { templateId: 'pitch', topic: 'قهوة يمنية مختصة' }, 'ar');

  // Wire request shape: writing task, structured JSON, Arabic.
  assert.equal(captured.length, 1);
  assert.equal(captured[0].taskKind, 'writing');
  assert.equal(captured[0].responseFormat, 'json');
  assert.equal(captured[0].language, 'ar');
  assert.ok(captured[0].messages[0].content.includes('قهوة يمنية مختصة'));
  assert.ok(captured[0].messages[0].content.includes('JSON'));

  // Report.
  assert.equal(report.artifact.kind, 'deck');
  assert.equal(report.artifact.version, 1);
  assert.equal(report.pdfUrl, `/api/artifacts/${report.artifact.id}/deck.pdf`);
  assert.equal(report.deck.title, 'منصة قهوة يمنية');
  assert.equal(report.deck.sections.length, 6);
  assert.equal(report.completion.model, 'stub-deck-model');
  assert.ok(report.budget.scopes.length > 0);

  // Storage: artifact + version + usage + audit.
  const artifact = await db.get<{ kind: string; name: string; content: string }>('SELECT * FROM artifacts WHERE id = ?', [report.artifact.id]);
  assert.ok(artifact);
  assert.equal(artifact!.kind, 'deck');
  const stored = JSON.parse(artifact!.content) as { templateId: string };
  assert.equal(stored.templateId, 'pitch');
  const versionRow = await db.get<{ version: number }>('SELECT version FROM artifact_versions WHERE artifact_id = ?', [report.artifact.id]);
  assert.ok(versionRow);
  assert.equal(versionRow!.version, 1);
  const usage = await db.get<{ task_kind: string; cost_credits: number }>(
    'SELECT task_kind, cost_credits FROM usage_events WHERE user_id = ? AND task_kind = ?', [userId, 'deck_generation']
  );
  assert.ok(usage);
  assert.equal(usage!.cost_credits, 0.05);
  const audit = await db.get<{ action: string }>('SELECT action FROM audit_log WHERE user_id = ? AND action = ?', [userId, 'deck.generate']);
  assert.ok(audit);
});

test('generateProjectDeck validates its input with clear 400s', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'deck-validate@example.com');
  const gateway = stubGateway(async () => okCompletion(JSON.stringify(PITCH_DECK)));
  const run = (input: Record<string, unknown>) =>
    generateProjectDeck(db, gateway, userId, projectId, input, 'ar');
  await assert.rejects(() => run({ templateId: 'pitch', topic: '   ' }), /topic is required/);
  await assert.rejects(() => run({ templateId: 'pitch', topic: 'م'.repeat(DECK_LIMITS.topic + 1) }), /at most 400 characters/);
  await assert.rejects(() => run({ templateId: 'nope', topic: 'موضوع' }), /unknown templateId/);
});

test('a model answer that does not match the template fails honestly and stores nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'deck-mismatch@example.com');
  const gateway = stubGateway(async () => okCompletion('هذا نص عادي وليس JSON'));
  await assert.rejects(
    () => generateProjectDeck(db, gateway, userId, projectId, { templateId: 'pitch', topic: 'موضوع' }, 'ar'),
    (err: unknown) => err instanceof HttpError && err.status === 502
  );
  const rows = await db.all<{ id: number }>('SELECT id FROM artifacts WHERE project_id = ?', [projectId]);
  assert.equal(rows.length, 0, 'no artifact is stored for a failed generation');
});

test('the branding kit feeds the deck content prompt', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'deck-brand@example.com');
  await saveBrandingKit(db, userId, projectId, {
    name: 'قهوة يمنية',
    colors: [{ name: 'الأساسي', hex: '#1A2B3C' }],
    fonts: ['Amiri'],
    tone: 'دافئة وتراثية',
    assets: [],
  });
  const captured: CompletionRequest[] = [];
  const gateway = stubGateway(async (req) => {
    captured.push(req);
    return okCompletion(JSON.stringify(PITCH_DECK));
  });
  const report = await generateProjectDeck(db, gateway, userId, projectId, { templateId: 'pitch', topic: 'قهوة' }, 'ar');
  assert.equal(report.artifact.kind, 'deck');
  const prompt = captured[0].messages[0].content;
  assert.ok(prompt.includes('قهوة'), 'the deck prompt leads');
  assert.ok(prompt.includes('#1A2B3C'), 'the palette hex rides the deck prompt');
  assert.ok(prompt.includes('قهوة يمنية'), 'the brand name rides the deck prompt');
  assert.ok(prompt.includes('دافئة وتراثية'), 'the tone rides the deck prompt');
});

test('listProjectDecks lists decks without loading content; getDeckArtifact enforces ownership and kind', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'deck-own@example.com');
  const gateway = stubGateway(async () => okCompletion(JSON.stringify(PITCH_DECK)));
  const report = await generateProjectDeck(db, gateway, userId, projectId, { templateId: 'pitch', topic: 'موضوع' }, 'ar');
  assert.equal(report.artifact.kind, 'deck');

  const decks = await listProjectDecks(db, projectId);
  assert.equal(decks.length, 1);
  assert.equal(decks[0].id, report.artifact.id);
  assert.equal('content' in decks[0], false, 'the listing never loads the heavy JSON content');

  const fetched = await getDeckArtifact(db, userId, report.artifact.id);
  assert.equal(fetched.deck.templateId, 'pitch');
  assert.deepEqual(fetched.palette, [], 'a project without a kit has no palette');

  const stranger = await registerUser(db, 'deck-stranger@example.com', 'password123', 'غريب');
  await assert.rejects(
    () => getDeckArtifact(db, stranger.id, report.artifact.id),
    (err: unknown) => err instanceof HttpError && err.status === 404
  );

  const textRes = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'document', 'مستند', 'نص عادي']
  );
  await assert.rejects(
    () => getDeckArtifact(db, userId, textRes.id),
    (err: unknown) => err instanceof HttpError && err.status === 400
  );
});

// ---------- deck PDF renderer ----------

test('renderDeckPdf emits a structurally valid deck PDF with the brand accent', () => {
  const deck = validateDeckDocument(getDeckTemplate('pitch')!, PITCH_DECK, 'ar', 'قهوة يمنية مختصة');

  const branded = renderDeckPdf(deck, ['#1A2B3C']);
  const text = branded.toString('latin1');
  assert.ok(branded.subarray(0, 8).toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
  assert.ok(text.includes('/Count 7'), 'title page + six sections = seven pages');
  assert.ok(text.includes('0.102 0.169 0.235 rg'), 'the brand palette drives the accent color (26/43/60 of 255)');
  assert.ok(text.includes('ToUnicode'), 'glyphs map back to Unicode for extraction');
  // xref integrity: startxref points exactly at the xref table.
  const startIdx = text.lastIndexOf('startxref');
  const declared = Number(text.slice(startIdx + 9, text.indexOf('%%EOF', startIdx)).trim());
  assert.equal(declared, branded.indexOf('xref\n0 '), 'the xref offset is byte-accurate');

  // Without a palette the default accent is used instead.
  const plain = renderDeckPdf(deck, []);
  assert.ok(plain.toString('latin1').includes('0.122 0.227 0.373 rg'), 'the default muted navy accent is applied');

  // Infographic templates render as one flowing page (content permitting).
  const infographicDeck = validateDeckDocument(
    getDeckTemplate('infographic')!,
    {
      title: 'إنفوغرافيك القهوة',
      sections: [
        { id: 'headline', heading: 'العنوان الجانبي', kind: 'text', text: 'جملة واحدة تختصر الرسالة.' },
        { id: 'numbers', heading: 'الأرقام', kind: 'stats', stats: [{ value: '12K', label: 'مستخدم' }, { value: '35%', label: 'نمو' }] },
        { id: 'steps', heading: 'الخطوات', kind: 'bullets', bullets: ['اختيار', 'تحميص', 'توصيل'] },
        { id: 'takeaway', heading: 'الخلاصة', kind: 'text', text: 'القارئ يجرب أول كوب اليوم.' },
      ],
    },
    'ar',
    'قهوة'
  );
  const infographic = renderDeckPdf(infographicDeck, ['#D4A373']);
  const iText = infographic.toString('latin1');
  assert.ok(iText.includes('/Count 1'), 'an infographic flows onto a single page');
  assert.ok(iText.includes('0.831 0.639 0.451 rg'), 'the infographic honors the palette too');
});

// ---------- HTTP deployment (stub chat provider, real server) ----------

const capturedWire: Array<{ prompt: string; responseFormat?: unknown }> = [];
const stubChatProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw) as { messages?: Array<{ content: string }>; response_format?: { type?: string } };
    capturedWire.push({ prompt: body.messages?.[0]?.content ?? '', responseFormat: body.response_format?.type });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(PITCH_DECK) } }],
      usage: { prompt_tokens: 50, completion_tokens: 400 },
    }));
  });
});
const stubChatPort = await new Promise<number>((resolve) => {
  stubChatProvider.listen(0, '127.0.0.1', () => resolve((stubChatProvider.address() as AddressInfo).port));
});
process.env.NOVA_OPENAI_BASE_URL = `http://127.0.0.1:${stubChatPort}/v1`;
process.env.NOVA_OPENAI_API_KEY = 'stub-chat-key';
process.env.NOVA_OPENAI_MODEL = 'stub-chat-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-decks-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubChatProvider.close(() => resolve()));
});

test('deck endpoints over HTTP: templates, generate, list, PDF export — auth and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const noAuth = await fetch(`${base}/api/deck-templates`);
  assert.equal(noAuth.status, 401, 'the template catalog requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `decks-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مبدع' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const templates = await fetch(`${base}/api/deck-templates`, { headers: authHeaders });
  const templatesData = (await templates.json()) as { templates: Array<{ id: string; kind: string }> };
  assert.equal(templatesData.templates.length, 4);
  assert.ok(templatesData.templates.some((t) => t.kind === 'infographic'));

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع العروض' }),
  });
  const project = (await proj.json()) as { id: number };

  const bad = await fetch(`${base}/api/projects/${project.id}/decks`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ templateId: 'nope', topic: 'موضوع' }),
  });
  assert.equal(bad.status, 400);

  capturedWire.length = 0;
  const gen = await fetch(`${base}/api/projects/${project.id}/decks`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ templateId: 'pitch', topic: 'منصة قهوة يمنية مختصة' }),
  });
  assert.equal(gen.status, 200);
  const report = (await gen.json()) as {
    artifact: { id: number; kind: string }; deck: { title: string; sections: unknown[] }; pdfUrl: string;
    completion: { model: string };
  };
  assert.equal(report.artifact.kind, 'deck');
  assert.equal(report.deck.sections.length, 6);
  assert.equal(report.completion.model, 'stub-chat-model');
  assert.equal(capturedWire.length, 1);
  assert.equal(capturedWire[0].responseFormat, 'json_object', 'structured output is requested on the wire');
  assert.ok(capturedWire[0].prompt.includes('JSON'));
  assert.ok(capturedWire[0].prompt.includes('منصة قهوة يمنية مختصة'));

  const list = await fetch(`${base}/api/projects/${project.id}/decks`, { headers: authHeaders });
  const listData = (await list.json()) as { decks: Array<{ id: number }> };
  assert.equal(listData.decks.length, 1);
  assert.equal(listData.decks[0].id, report.artifact.id);

  const pdf = await fetch(`${base}${report.pdfUrl}?token=${encodeURIComponent(token)}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.ok((pdf.headers.get('content-disposition') ?? '').includes('attachment'));
  const bytes = Buffer.from(await pdf.arrayBuffer());
  assert.ok(bytes.subarray(0, 8).toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(bytes.toString('latin1').includes('/Count 7'), 'the PDF carries the seven deck pages');

  const noToken = await fetch(`${base}${report.pdfUrl}`);
  assert.equal(noToken.status, 401, 'exporting still requires authentication');

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `deck-stranger-http-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}${report.pdfUrl}?token=${encodeURIComponent(strangerToken)}`);
  assert.equal(foreign.status, 404, 'another user cannot export the deck');
});
