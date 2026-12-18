import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import type { DataStore } from '../src/store/types.js';
import { scanUpload } from '../src/uploadscan.js';

/**
 * Quality & Security, tranche 2: upload malware scanning (Phase 8).
 *
 * Coverage: the boundary check at the unit level (the EICAR test signature
 * anywhere in the buffer, native executable magic at offset 0 for every
 * supported format, and the honest LIMITS — empty buffers, non-executable
 * binaries and executables hidden mid-file all pass), and the single upload
 * surface over the wire: a named 422 before any extraction or insertion, an
 * audited refusal (file.upload_rejected), nothing stored, and legitimate
 * textual and binary uploads still working exactly as before.
 *
 * Honest scope (stated, not hidden): this is a signature + magic-byte
 * boundary check, NOT an antivirus engine — no heuristics, no archive
 * unpacking, no sandbox detonation; the raw bytes are never stored or
 * served anyway, so what remains downstream is the extracted text.
 */

// The HTTP test's server opens this temp database. Set BEFORE the dynamic
// import of the server below and never cleaned up mid-suite.
process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-upscan-')), 'nova.db');
const { server } = await import('../src/server.js');

const EICAR = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

let BASE = 'http://127.0.0.1:0';
let token: string;
let projectId: number;

async function api(method: string, path: string, body?: unknown, auth = true) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (auth && token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { [k: string]: unknown };
  return { status: res.status, data };
}

before(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') {
        BASE = `http://127.0.0.1:${addr.port}`;
        resolve();
      } else {
        reject(new Error('Failed to determine server port'));
      }
    });
  });
  const reg = await api('POST', '/api/auth/register', {
    email: 'upscan@test.com', password: 'password-123', name: 'مستخدم فحص الرفع',
  }, false);
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  token = String(reg.data.token);
  const proj = await api('POST', '/api/projects', { name: 'مشروع فحص الرفع' });
  assert.equal(proj.status, 200, JSON.stringify(proj.data));
  projectId = Number(proj.data.id);
});

after(async () => {
  if (server.listening) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ---------- the unit boundary ----------

test('the EICAR test signature is detected anywhere in the buffer', () => {
  const head = Buffer.from('preface-مقدمة\n', 'utf8');
  const tail = Buffer.from('\nend-suffix', 'utf8');
  const mid = Buffer.concat([head, Buffer.from(EICAR, 'latin1'), tail]);
  const reason = scanUpload(mid);
  assert.ok(reason, 'the EICAR signature must be rejected');
  assert.match(reason, /EICAR/, 'the rejection names what it found');
});

test('native executable headers are rejected at offset 0', () => {
  const cases: Array<[string, Buffer]> = [
    ['PE', Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(64, 0x00)])],
    ['ELF', Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64, 0x01)])],
    ['Mach-O BE32', Buffer.from([0xfe, 0xed, 0xfa, 0xce, 0x00, 0x00])],
    ['Mach-O BE64', Buffer.from([0xfe, 0xed, 0xfa, 0xcf, 0x00, 0x00])],
    ['Mach-O LE32', Buffer.from([0xce, 0xfa, 0xed, 0xfe, 0x00, 0x00])],
    ['Mach-O LE64', Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00])],
    ['Mach-O fat', Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x08])],
  ];
  for (const [label, buf] of cases) {
    const reason = scanUpload(buf);
    assert.ok(reason, `${label} must be rejected`);
    assert.match(reason, /executable header/, `${label} rejection names the format`);
  }
});

test('honest limits: empty buffers, ordinary text, non-executable binaries and mid-file executables all pass', () => {
  assert.equal(scanUpload(Buffer.alloc(0)), null, 'an empty file has nothing to scan');
  assert.equal(scanUpload(Buffer.from('ملف نصي عادي بلا أي توقيع خبيث\n', 'utf8')), null);
  assert.equal(scanUpload(Buffer.from('<html><body>صفحة عادية</body></html>', 'utf8')), null);
  // A PNG is a legitimate non-executable binary: it passes the boundary
  // (the platform stores metadata and no extracted text for it, as before).
  assert.equal(scanUpload(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)])), null);
  // A zip/DOCX container is NOT refused: legitimate containers stay legal.
  assert.equal(scanUpload(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00])), null);
  // An executable header hidden MID-file passes — magic bytes are checked at
  // offset 0 only. Stated, not hidden; the bytes are dropped after text
  // extraction anyway, and the extracted text of a binary payload is inert.
  const hidden = Buffer.concat([Buffer.from('x', 'latin1'), Buffer.from([0x4d, 0x5a]), Buffer.alloc(32)]);
  assert.equal(scanUpload(hidden), null);
});

// ---------- the upload surface over the wire ----------

test('uploading the EICAR file answers a named 422, stores nothing, and is audited', async () => {
  const up = await api('POST', `/api/projects/${projectId}/files`, {
    name: 'eicar.txt', mime: 'text/plain', contentBase64: Buffer.from(EICAR, 'latin1').toString('base64'),
  });
  assert.equal(up.status, 422, JSON.stringify(up.data));
  assert.match(String(up.data.error), /EICAR/);
  const list = await api('GET', `/api/projects/${projectId}/files`);
  assert.equal((list.data.files as unknown[]).length, 0, 'nothing was stored');
});

test('uploading a disguised executable answers a named 422 too', async () => {
  const payload = Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(64, 0x00)]);
  const up = await api('POST', `/api/projects/${projectId}/files`, {
    name: 'notes.txt', mime: 'text/plain', contentBase64: payload.toString('base64'),
  });
  assert.equal(up.status, 422, JSON.stringify(up.data));
  assert.match(String(up.data.error), /executable header/);
});

test('legitimate textual and binary uploads still work exactly as before', async () => {
  const text = await api('POST', `/api/projects/${projectId}/files`, {
    name: 'brief.txt', mime: 'text/plain',
    contentBase64: Buffer.from('اسم المشروع منصة نور. الميزانية خمسون ألف ريال.', 'utf8').toString('base64'),
  });
  assert.equal(text.status, 200, JSON.stringify(text.data));
  assert.equal(text.data.textExtracted, true);

  // A non-executable binary (PNG) passes the boundary with no text extracted.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const bin = await api('POST', `/api/projects/${projectId}/files`, {
    name: 'logo.png', mime: 'image/png', contentBase64: png.toString('base64'),
  });
  assert.equal(bin.status, 200, JSON.stringify(bin.data));
  assert.equal(bin.data.textExtracted, false);

  const list = await api('GET', `/api/projects/${projectId}/files`);
  assert.equal((list.data.files as unknown[]).length, 2, 'only the legitimate files are stored');
});

test('the two refusals were audited as file.upload_rejected', async () => {
  const db: DataStore = openDatabase();
  const row = await db.get<{ n: number }>(
    "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'file.upload_rejected'"
  );
  assert.equal(row?.n, 2, 'both boundary refusals are in the audit trail');
  const detail = await db.get<{ detail: string }>(
    "SELECT detail FROM audit_log WHERE action = 'file.upload_rejected' AND detail LIKE '%eicar.txt%'"
  );
  assert.ok(detail, 'the audit detail names the refused file');
  assert.match(detail!.detail, /EICAR/);
});
