import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import type { DataStore } from '../src/store/types.js';
import { getBrandingKit, saveBrandingKit, buildBrandPrompt, kitHasContent, BrandingKit } from '../src/creative/branding.js';

/**
 * Creative Studio, tranche 2: the per-project branding kit (Phase 4).
 *
 * Coverage: migration v5 (fresh schema + ledger), the honest empty default,
 * validation limits, the upsert semantics, asset file scoping, the
 * Arabic/English brand prompt builder, and an HTTP deployment test proving
 * the kit actually feeds image generation prompts (stub provider captures
 * the wire prompt; no live media provider is called anywhere).
 */

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-branding-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'مبدع');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع بهوية']);
  return { userId: user.id, projectId: res.id };
}

// ---------- migration ----------

test('migration 5 creates branding_kits and lands in the ledger for both registries', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(5), 'branding-kit is a registered migration');
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.equal(status.upToDate, true);
  assert.ok(status.applied.some((m) => m.version === 5 && m.name === 'branding-kit'), 'version 5 is applied and named');
  const row = await db.all<{ project_id: number }>('SELECT project_id FROM branding_kits');
  assert.deepEqual(row, [], 'the table exists and is empty');
});

// ---------- service ----------

test('getBrandingKit returns an honest empty default when nothing is saved', async () => {
  const db = freshDb();
  const { projectId } = await seededProject(db, 'brand-default@example.com');
  const kit = await getBrandingKit(db, projectId);
  assert.deepEqual(kit, { projectId, name: '', colors: [], fonts: [], tone: '', assets: [] });
  assert.equal(kitHasContent(kit), false);
});

test('saveBrandingKit validates and stores a full kit, then updates the same row', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'brand-save@example.com');
  const fileRes = await db.insert(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, 'logo.png', 'image/png', 100, '']
  );

  const saved = await saveBrandingKit(db, userId, projectId, {
    name: 'قهوة يمنية',
    colors: [
      { name: 'الأساسي', hex: '#1A2B3C' },
      { name: 'الدافئ', hex: '#d4a373' },
    ],
    fonts: ['Amiri', 'Cairo'],
    tone: 'دافئة وتراثية',
    assets: [{ name: 'الشعار الرئيسي', kind: 'logo', fileId: fileRes.id }],
  });

  assert.equal(saved.projectId, projectId);
  assert.equal(saved.name, 'قهوة يمنية');
  assert.equal(saved.colors.length, 2);
  assert.equal(saved.colors[0].hex, '#1A2B3C', 'hex is normalized to uppercase');
  assert.equal(saved.colors[1].hex, '#D4A373');
  assert.deepEqual(saved.fonts, ['Amiri', 'Cairo']);
  assert.equal(saved.tone, 'دافئة وتراثية');
  assert.equal(saved.assets.length, 1);
  assert.equal(saved.assets[0].kind, 'logo');
  assert.equal(saved.assets[0].fileId, fileRes.id);
  assert.equal(kitHasContent(saved), true);

  // Upsert: the second save rewrites the same row instead of a second one.
  const updated = await saveBrandingKit(db, userId, projectId, { name: 'قهوة يمنية ٢.٠', colors: [{ name: 'أساسي', hex: '#112233' }] });
  assert.equal(updated.name, 'قهوة يمنية ٢.٠');
  assert.equal(updated.fonts.length, 0, 'PUT replaces the whole kit');
  const rows = await db.all<{ n: number }>('SELECT COUNT(*) AS n FROM branding_kits WHERE project_id = ?', [projectId]);
  assert.equal(rows[0].n, 1, 'one kit row per project, ever');

  const audit = await db.get<{ action: string }>(
    'SELECT action FROM audit_log WHERE user_id = ? AND action = ? ORDER BY id DESC', [userId, 'branding.save']
  );
  assert.ok(audit, 'the save is audited');

  // Round-trip through the getter (JSON columns parsed back).
  const reread = await getBrandingKit(db, projectId);
  assert.equal(reread.name, updated.name);
  assert.deepEqual(reread.colors, [{ name: 'أساسي', hex: '#112233' }]);
});

test('saveBrandingKit rejects invalid shapes and values with clear 400s', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'brand-validate@example.com');

  async function rejects(input: unknown, message: RegExp) {
    await assert.rejects(() => saveBrandingKit(db, userId, projectId, input as never), message);
  }
  await rejects({ colors: 'أحمر' }, /colors must be an array/);
  await rejects({ colors: [{ name: 'x', hex: 'red' }] }, /invalid color hex/);
  await rejects({ colors: [{ name: 'x', hex: '#12345' }] }, /invalid color hex/);
  await rejects({ colors: Array.from({ length: 13 }, (_, i) => ({ name: String(i), hex: '#112233' })) }, /at most 12 colors/);
  await rejects({ fonts: 'Amiri' }, /fonts must be an array/);
  await rejects({ fonts: ['Amiri', '  '] }, /non-empty strings/);
  await rejects({ fonts: Array.from({ length: 9 }, () => 'F') }, /at most 8 fonts/);
  await rejects({ assets: [{ name: 'x', kind: 'video' }] }, /kind must be one of/);
  await rejects({ assets: [{ name: '', kind: 'logo' }] }, /non-empty strings/);
  await rejects({ assets: [{ name: 'x', kind: 'logo', fileId: 'three' }] }, /fileId must be an integer/);
});

test('saveBrandingKit scopes asset files to the project', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'brand-scope@example.com');
  const other = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [userId, 'مشروع آخر']);
  const foreignFile = await db.insert(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [other.id, userId, 'foreign.png', 'image/png', 10, '']
  );
  await assert.rejects(
    () => saveBrandingKit(db, userId, projectId, { assets: [{ name: 'مسروق', kind: 'logo', fileId: foreignFile.id }] }),
    /does not belong to this project/
  );
});

test('buildBrandPrompt composes the style block in the request language', () => {
  const kit: BrandingKit = {
    projectId: 1,
    name: 'NOVA',
    colors: [
      { name: 'primary', hex: '#1A2B3C' },
      { name: '', hex: '#D4A373' },
    ],
    fonts: ['Amiri'],
    tone: 'أنيقة وهادئة',
    assets: [
      { name: 'الشعار', kind: 'logo' },
      { name: 'أيقونة', kind: 'icon' },
    ],
  };
  const ar = buildBrandPrompt(kit, 'ar');
  assert.ok(ar.includes('#1A2B3C') && ar.includes('#D4A373'), 'all palette colors ride the prompt');
  assert.ok(ar.includes('Amiri'));
  assert.ok(ar.includes('أنيقة وهادئة'));
  assert.ok(ar.includes('الشعار'), 'logo assets are mentioned');
  assert.ok(!ar.includes('أيقونة'), 'non-logo assets stay out of the image prompt');

  const en = buildBrandPrompt(kit, 'en');
  assert.ok(en.includes('Brand colors:') && en.includes('Preferred fonts:') && en.includes('Brand tone:'));
  assert.ok(en.startsWith('Follow the project brand style:'));

  assert.equal(buildBrandPrompt({ projectId: 1, name: '', colors: [], fonts: [], tone: '', assets: [] }, 'ar'), '', 'an empty kit yields no block');
});

// ---------- HTTP deployment (stub provider, real server) ----------

const capturedPrompts: string[] = [];
const stubImageProvider = createServer((req: IncomingMessage, res: ServerResponse) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = JSON.parse(raw) as { prompt?: string };
    if (body.prompt) capturedPrompts.push(body.prompt);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
  });
});
const stubPort = await new Promise<number>((resolve) => {
  stubImageProvider.listen(0, '127.0.0.1', () => resolve((stubImageProvider.address() as AddressInfo).port));
});
process.env.NOVA_IMAGE_BASE_URL = `http://127.0.0.1:${stubPort}/v1`;
process.env.NOVA_IMAGE_API_KEY = 'stub-image-key';
process.env.NOVA_IMAGE_MODEL = 'stub-image-model';
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-branding-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await new Promise<void>((resolve) => stubImageProvider.close(() => resolve()));
});

test('branding endpoints over HTTP: save, read back, validation, ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/branding`, { method: 'PUT', body: '{}' });
  assert.equal(unauth.status, 401, 'saving the kit requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `branding-http-${Date.now()}@nova.test`, password: 'password-123', name: 'مبدع' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الهوية' }),
  });
  const project = (await proj.json()) as { id: number };

  const before = await fetch(`${base}/api/projects/${project.id}/branding`, { headers: authHeaders });
  const beforeData = (await before.json()) as { kit: { colors: unknown[] } };
  assert.equal(beforeData.kit.colors.length, 0, 'an unsaved kit reads back as the honest default');

  const bad = await fetch(`${base}/api/projects/${project.id}/branding`, {
    method: 'PUT', headers: authHeaders,
    body: JSON.stringify({ colors: [{ name: 'x', hex: 'nope' }] }),
  });
  assert.equal(bad.status, 400);

  const put = await fetch(`${base}/api/projects/${project.id}/branding`, {
    method: 'PUT', headers: authHeaders,
    body: JSON.stringify({
      name: 'قهوة يمنية',
      colors: [{ name: 'الأساسي', hex: '#1A2B3C' }, { name: 'الدافئ', hex: '#D4A373' }],
      fonts: ['Amiri', 'Cairo'],
      tone: 'دافئة وتراثية',
      assets: [],
    }),
  });
  assert.equal(put.status, 200);
  const kit = ((await put.json()) as { kit: { colors: Array<{ hex: string }>; fonts: string[] } }).kit;
  assert.deepEqual(kit.colors.map((c) => c.hex), ['#1A2B3C', '#D4A373']);
  assert.deepEqual(kit.fonts, ['Amiri', 'Cairo']);

  const strangerReg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `brand-stranger-${Date.now()}@nova.test`, password: 'password-123', name: 'غريب' }),
  });
  const strangerToken = ((await strangerReg.json()) as { token: string }).token;
  const foreign = await fetch(`${base}/api/projects/${project.id}/branding`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${strangerToken}` },
    body: JSON.stringify({ name: 'مستعارة' }),
  });
  assert.equal(foreign.status, 404, 'another user cannot read or write the kit');
});

test('a saved kit feeds the image generation prompt over HTTP', async () => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `brand-feed-${Date.now()}@nova.test`, password: 'password-123', name: 'مبدع' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'تغذية الهوية' }),
  });
  const project = (await proj.json()) as { id: number };

  // Without a kit: the wire prompt is exactly the user prompt.
  capturedPrompts.length = 0;
  const plain = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ prompt: 'كوب قهوة', size: '1024x1024' }),
  });
  assert.equal(plain.status, 200);
  assert.equal(capturedPrompts.length, 1);
  assert.equal(capturedPrompts[0], 'كوب قهوة', 'no brand block is appended without a kit');

  // With a kit: the style block rides the same prompt.
  const put = await fetch(`${base}/api/projects/${project.id}/branding`, {
    method: 'PUT', headers: authHeaders,
    body: JSON.stringify({
      name: 'قهوة يمنية',
      colors: [{ name: 'الأساسي', hex: '#1A2B3C' }],
      fonts: ['Amiri'],
      tone: 'دافئة وتراثية',
      assets: [],
    }),
  });
  assert.equal(put.status, 200);

  capturedPrompts.length = 0;
  const branded = await fetch(`${base}/api/projects/${project.id}/images`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ prompt: 'كوب قهوة', size: '1024x1024' }),
  });
  assert.equal(branded.status, 200);
  assert.equal(capturedPrompts.length, 1);
  assert.ok(capturedPrompts[0].startsWith('كوب قهوة'), 'the user prompt leads');
  assert.ok(capturedPrompts[0].includes('كوب قهوة\n\n'), 'the style block is appended after a blank line');
  assert.ok(capturedPrompts[0].includes('#1A2B3C'), 'the palette hex rides the prompt');
  assert.ok(capturedPrompts[0].includes('Amiri'), 'the font list rides the prompt');
  assert.ok(capturedPrompts[0].includes('دافئة وتراثية'), 'the tone rides the prompt');
  assert.ok(capturedPrompts[0].includes('قهوة يمنية'), 'the brand name rides the prompt');
});
