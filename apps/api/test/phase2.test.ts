import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import { createLocalModel } from '../src/gateway/local-engine.js';
import { CompletionRequest, ModelInfo, TaskKind } from '../src/gateway/types.js';
import { createArtifactFromMessage, addArtifactVersion, getVersionContent, getArtifact } from '../src/artifacts/artifacts.js';
import { searchProjectKnowledge } from '../src/search/search.js';
import { exportDocx } from '../src/exports/docx.js';
import { exportXlsx } from '../src/exports/xlsx.js';
import { exportPdf } from '../src/exports/pdf.js';

let tmpCounter = 0;
function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-phase2-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

function fakeStreamingModel(id: string, fail = false): ModelInfo {
  return {
    id, displayName: id, capabilities: ['simple_qa', 'writing', 'analysis', 'planning', 'data', 'file_analysis', 'education'] as TaskKind[],
    quality: 9, speed: 8, costPer1kIn: 0.1, costPer1kOut: 0.2, languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async () => { throw new Error('complete not available'); },
    stream: async (req, onDelta) => {
      if (fail) throw new Error('stream down');
      const reply = 'streamed answer for: ' + req.messages[req.messages.length - 1].content;
      const words = reply.split(' ');
      words.forEach((word, i) => onDelta(word + (i < words.length - 1 ? ' ' : '')));
      return {
        text: reply, provider: 'fake', model: id,
        tokensIn: 10, tokensOut: 8, costCredits: 0.01, latencyMs: 2,
      };
    },
  };
}

test('gateway completeStream uses native streaming and falls back on failure', async () => {
  const gw = new ModelGateway();
  gw.register(fakeStreamingModel('broken-stream', true));
  gw.register(fakeStreamingModel('good-stream'));
  gw.register(createLocalModel());

  const deltas: string[] = [];
  const result = await gw.completeStream(
    { messages: [{ role: 'user', content: 'اكتب ملخصاً' }], taskKind: 'simple_qa', language: 'ar' },
    (d) => deltas.push(d)
  );
  assert.equal(result.model, 'good-stream');
  assert.equal(deltas.join(''), result.text);
  assert.ok(deltas.length > 1, 'expected multiple deltas from native streaming');
});

test('gateway completeStream delivers non-streaming models as a single delta', async () => {
  const gw = new ModelGateway();
  const plain: ModelInfo = {
    id: 'plain', displayName: 'plain', capabilities: ['simple_qa'] as TaskKind[],
    quality: 7, speed: 7, costPer1kIn: 0, costPer1kOut: 0, languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async () => ({ text: 'whole answer', provider: 'fake', model: 'plain', tokensIn: 1, tokensOut: 2, costCredits: 0, latencyMs: 1 }),
  };
  gw.register(plain);
  const deltas: string[] = [];
  const result = await gw.completeStream({ messages: [{ role: 'user', content: 'hi' }], taskKind: 'simple_qa', language: 'en' }, (d) => deltas.push(d));
  assert.equal(result.text, 'whole answer');
  assert.deepEqual(deltas, ['whole answer']);
});

test('local engine stream concatenates to the same text as complete', async () => {
  const local = createLocalModel();
  const req: CompletionRequest = { messages: [{ role: 'user', content: 'اكتب لي خطة عمل' }], taskKind: 'planning', language: 'ar' };
  const plain = await local.complete(req);
  const deltas: string[] = [];
  const streamed = await (local as unknown as { stream: (r: typeof req, cb: (d: string) => void) => Promise<{ text: string }> }).stream(req, (d) => deltas.push(d));
  assert.equal(deltas.join(''), streamed.text);
  assert.equal(streamed.text, plain.text);
});

test('artifacts: create from message, version, and read back any version', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'artifact-user@example.com', 'password123', 'Tester');
  const proj = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'P1');
  const conv = db.prepare('INSERT INTO conversations (project_id, user_id, title) VALUES (?, ?, ?)').run(Number(proj.lastInsertRowid), user.id, 'c');
  const msg = db.prepare("INSERT INTO messages (conversation_id, role, content) VALUES (?, 'assistant', ?)")
    .run(Number(conv.lastInsertRowid), '# مسودة\nنص تجريبي للمادة');

  const artifact = await createArtifactFromMessage(db, user.id, Number(msg.lastInsertRowid), 'مسودة الإطلاق', 'markdown');
  assert.equal(artifact.version, 1);
  assert.match(artifact.content, /مسودة/);

  const v2 = await addArtifactVersion(db, user.id, artifact.id, 'نسخة معدلة ثانية', 'تحسين الصياغة');
  assert.equal(v2.version, 2);
  assert.match(v2.content, /ثانية/);

  const v1 = await getVersionContent(db, user.id, artifact.id, 1);
  assert.match(v1.content, /نص تجريبي/);

  const head = await getArtifact(db, user.id, artifact.id) as unknown as { versions: Array<{ version: number }> };
  assert.deepEqual(head.versions.map((x) => x.version).sort(), [1, 2]);
});

test('knowledge search finds files and memory via FTS', async () => {
  const db = freshDb();
  const user = await registerUser(db, 'search-user@example.com', 'password123', 'Tester');
  const proj = db.prepare('INSERT INTO projects (user_id, name) VALUES (?, ?)').run(user.id, 'P2');
  const pid = Number(proj.lastInsertRowid);
  db.prepare('INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)')
    .run(pid, user.id, 'خطة-التسويق.md', 'text/markdown', 100, 'الجدول الزمني للحملة التسويقية ثلاثة أشهر تبدأ من يناير');
  db.prepare('INSERT INTO project_memory (project_id, kind, key, value) VALUES (?, ?, ?, ?)')
    .run(pid, 'fact', 'الميزانية', 'الميزانية الإجمالية خمسون ألف دولار');

  const result = await searchProjectKnowledge(db, pid, 'الجدول الزمني');
  assert.ok(result.hits.length >= 1);
  assert.equal(result.hits[0].kind, 'file');
  assert.match(result.hits[0].snippet, /ثلاثة أشهر|الجدول/);

  const mem = await searchProjectKnowledge(db, pid, 'الميزانية');
  assert.ok(mem.hits.some((h) => h.kind === 'memory'));

  const none = await searchProjectKnowledge(db, pid, 'كلمة-غير-موجودة-إطلاقاً');
  assert.equal(none.hits.length, 0);
});

test('DOCX export produces a valid OOXML zip', () => {
  const buf = exportDocx('تقرير تجريبي', '# عنوان\n\nفقرة أولى.\n- نقطة\n- نقطة ثانية');
  assert.equal(buf.slice(0, 2).toString('latin1'), 'PK');
  const eocd = buf.lastIndexOf('PK\x05\x06');
  assert.ok(eocd > 0, 'end-of-central-directory record must exist');
  assert.ok(buf.toString('latin1').includes('word/document.xml'), 'document part must be in the archive');
});

test('XLSX export produces a valid spreadsheet zip', () => {
  const buf = exportXlsx('name,score\nahmed,80\nsara,90');
  assert.equal(buf.slice(0, 2).toString('latin1'), 'PK');
  assert.ok(buf.toString('latin1').includes('xl/worksheets/sheet1.xml'));
});

test('PDF export produces a valid PDF document', () => {
  const buf = exportPdf('Report title', 'Line one.\nLine two is somewhat longer and should still fit on the page without any trouble at all.');
  const text = buf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
  assert.ok(text.includes('/Type /Catalog'));
  assert.ok(text.includes('xref'));
});

test('non-Latin characters do not corrupt PDF structure (sanitized to Latin-1)', () => {
  const buf = exportPdf('عنوان عربي', 'نص عربي بالكامل مع كلمات كثيرة');
  const text = buf.toString('latin1');
  assert.ok(text.startsWith('%PDF-1.4'));
  assert.ok(text.trimEnd().endsWith('%%EOF'));
});
