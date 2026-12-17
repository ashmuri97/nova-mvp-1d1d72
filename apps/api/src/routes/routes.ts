import { DatabaseSync } from 'node:sqlite';
import { Router, HttpError, RequestContext } from '../router.js';
import { registerUser, loginUser, logout, authenticate, requireAuth, getUserById } from '../auth.js';
import { ModelGateway } from '../gateway/registry.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';

export function buildRouter(db: DatabaseSync, gateway: ModelGateway): Router {
  const router = new Router();
  const orchestrator = new Orchestrator(db, gateway);

  const withAuth = (ctx: RequestContext) => {
    const header = ctx.req.headers['authorization'];
    const token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    const user = authenticate(db, token);
    if (!user) throw new HttpError(401, 'Authentication required');
    ctx.userId = user.id;
    return user;
  };

  const getProject = (ctx: RequestContext, userId: number) => {
    const id = Number(ctx.params.id);
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as
      | { id: number; user_id: number; name: string; description: string; status: string; created_at: string; updated_at: string }
      | undefined;
    if (!project || project.user_id !== userId) throw new HttpError(404, 'Project not found');
    return project;
  };

  // ---------- health ----------
  router.get('/api/health', () => ({ status: 'ok', time: new Date().toISOString() }));

  // ---------- auth ----------
  router.post('/api/auth/register', (ctx) => {
    const b = ctx.body as { email?: string; password?: string; name?: string };
    const user = registerUser(db, b.email ?? '', b.password ?? '', b.name ?? '');
    const login = loginUser(db, b.email ?? '', b.password ?? '');
    db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)').run(user.id, 'user.register', user.email);
    return { token: login.token, user };
  });

  router.post('/api/auth/login', (ctx) => {
    const b = ctx.body as { email?: string; password?: string };
    return loginUser(db, b.email ?? '', b.password ?? '');
  });

  router.post('/api/auth/logout', (ctx) => {
    const header = ctx.req.headers['authorization'];
    logout(db, typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined);
    return { ok: true };
  });

  router.get('/api/me', (ctx) => {
    const user = withAuth(ctx);
    return getUserById(db, user.id);
  });

  // ---------- models ----------
  router.get('/api/models', (ctx) => {
    withAuth(ctx);
    const descriptors = gateway.listDescriptors();
    return { models: descriptors };
  });

  // ---------- projects ----------
  router.post('/api/projects', (ctx) => {
    const user = withAuth(ctx);
    const b = ctx.body as { name?: string; description?: string };
    const name = (b.name ?? '').trim();
    if (!name) throw new HttpError(400, 'Project name is required');
    const res = db
      .prepare('INSERT INTO projects (user_id, name, description) VALUES (?, ?, ?)')
      .run(user.id, name, (b.description ?? '').trim());
    const project = db.prepare('SELECT * FROM projects WHERE id = ?').get(res.lastInsertRowid);
    return project;
  });

  router.get('/api/projects', (ctx) => {
    const user = withAuth(ctx);
    return {
      projects: db
        .prepare('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC')
        .all(user.id),
    };
  });

  router.get('/api/projects/:id', (ctx) => {
    const user = withAuth(ctx);
    return getProject(ctx, user.id);
  });

  router.patch('/api/projects/:id', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    const b = ctx.body as { name?: string; description?: string; status?: string };
    const name = (b.name ?? project.name).trim() || project.name;
    const description = b.description ?? project.description;
    const status = ['active', 'paused', 'archived'].includes(b.status ?? '') ? b.status! : project.status;
    db.prepare('UPDATE projects SET name = ?, description = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(name, description, status, new Date().toISOString(), project.id);
    return db.prepare('SELECT * FROM projects WHERE id = ?').get(project.id);
  });

  router.delete('/api/projects/:id', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    db.prepare('DELETE FROM projects WHERE id = ?').run(project.id);
    db.prepare('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)').run(user.id, 'project.delete', `project ${project.id}`);
    return { ok: true };
  });

  // ---------- project memory ----------
  router.get('/api/projects/:id/memory', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    return {
      memory: db.prepare('SELECT * FROM project_memory WHERE project_id = ? ORDER BY updated_at DESC').all(project.id),
    };
  });

  router.post('/api/projects/:id/memory', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    const b = ctx.body as { kind?: string; key?: string; value?: string };
    const kind = b.kind ?? 'fact';
    if (!['decision', 'requirement', 'preference', 'fact', 'issue'].includes(kind)) {
      throw new HttpError(400, 'Invalid memory kind');
    }
    const key = (b.key ?? '').trim();
    const value = (b.value ?? '').trim();
    if (!key || !value) throw new HttpError(400, 'Memory key and value are required');
    const res = db
      .prepare(
        `INSERT INTO project_memory (project_id, kind, key, value) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, kind, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(project.id, kind, key, value);
    return db.prepare('SELECT * FROM project_memory WHERE id = ?').get(res.lastInsertRowid);
  });

  router.delete('/api/projects/:id/memory/:mid', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    const mid = Number(ctx.params.mid);
    const entry = db.prepare('SELECT id FROM project_memory WHERE id = ? AND project_id = ?').get(mid, project.id);
    if (!entry) throw new HttpError(404, 'Memory entry not found');
    db.prepare('DELETE FROM project_memory WHERE id = ?').run(mid);
    return { ok: true };
  });

  // ---------- files ----------
  router.post('/api/projects/:id/files', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    const b = ctx.body as { name?: string; mime?: string; contentBase64?: string };
    const name = (b.name ?? '').trim();
    if (!name) throw new HttpError(400, 'File name is required');
    if (!b.contentBase64) throw new HttpError(400, 'File content is required');
    const buf = Buffer.from(b.contentBase64, 'base64');
    if (buf.length > 8 * 1024 * 1024) throw new HttpError(413, 'File exceeds 8MB limit');

    let text = '';
    const mime = b.mime ?? 'application/octet-stream';
    const textual = mime.startsWith('text/') || mime === 'application/json' || mime === 'text/csv' || /\.(md|txt|csv|json|html|xml|ts|js|py)$/i.test(name);
    if (textual) {
      text = buf.toString('utf8');
    } else if (mime === 'application/pdf') {
      const raw = buf.toString('latin1');
      const extracted = (raw.match(/\(([^()]{3,})\)/g) || [])
        .map((s) => s.slice(1, -1))
        .join(' ')
        .replace(/\\[0-9]{3}/g, ' ');
      text = extracted.length > 20 ? extracted : '';
    }

    const res = db
      .prepare('INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)')
      .run(project.id, user.id, name, mime, buf.length, text);
    return { id: Number(res.lastInsertRowid), name, mime, size: buf.length, textExtracted: text.length > 0 };
  });

  router.get('/api/projects/:id/files', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    return {
      files: db
        .prepare('SELECT id, name, mime, size, length(content_text) AS extracted_chars, created_at FROM files WHERE project_id = ? ORDER BY created_at DESC')
        .all(project.id),
    };
  });

  router.get('/api/files/:id', (ctx) => {
    const user = withAuth(ctx);
    const file = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(ctx.params.id)) as
      | { id: number; user_id: number; project_id: number; name: string; mime: string; content_text: string }
      | undefined;
    if (!file || (file.user_id !== user.id && file.project_id !== null)) throw new HttpError(404, 'File not found');
    return { id: file.id, name: file.name, mime: file.mime, text: file.content_text };
  });

  router.delete('/api/files/:id', (ctx) => {
    const user = withAuth(ctx);
    const file = db.prepare('SELECT id, user_id FROM files WHERE id = ?').get(Number(ctx.params.id)) as { id: number; user_id: number } | undefined;
    if (!file || file.user_id !== user.id) throw new HttpError(404, 'File not found');
    db.prepare('DELETE FROM files WHERE id = ?').run(file.id);
    return { ok: true };
  });

  // ---------- conversations & chat ----------
  router.post('/api/projects/:id/chat', async (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    const b = ctx.body as { message?: string; conversationId?: number; fileIds?: number[] };
    let fileIds = (b.fileIds ?? []).slice(0, 5);
    if (b.fileIds === undefined) {
      const projectFiles = db
        .prepare('SELECT id FROM files WHERE project_id = ? AND length(content_text) > 0 ORDER BY created_at DESC LIMIT 5')
        .all(project.id) as Array<{ id: number }>;
      fileIds = projectFiles.map((f) => f.id);
    }
    const fileTexts: string[] = [];
    for (const fid of fileIds) {
      const f = db.prepare('SELECT content_text FROM files WHERE id = ? AND project_id = ?').get(fid, project.id) as { content_text: string } | undefined;
      if (f?.content_text) fileTexts.push(f.content_text);
    }
    const result = await orchestrator.run(user.id, { goal: b.message ?? '', projectId: project.id, fileTexts }, b.conversationId);
    return result;
  });

  router.post('/api/chat', async (ctx) => {
    const user = withAuth(ctx);
    const b = ctx.body as { message?: string; conversationId?: number };
    const result = await orchestrator.run(user.id, { goal: b.message ?? '' }, b.conversationId);
    return result;
  });

  router.get('/api/projects/:id/conversations', (ctx) => {
    const user = withAuth(ctx);
    const project = getProject(ctx, user.id);
    return {
      conversations: db
        .prepare('SELECT id, title, created_at FROM conversations WHERE project_id = ? ORDER BY created_at DESC')
        .all(project.id),
    };
  });

  router.get('/api/conversations/:id', (ctx) => {
    const user = withAuth(ctx);
    const conv = db.prepare('SELECT id, user_id, project_id, title FROM conversations WHERE id = ?').get(Number(ctx.params.id)) as { id: number; user_id: number; project_id: number | null; title: string } | undefined;
    if (!conv || conv.user_id !== user.id) throw new HttpError(404, 'Conversation not found');
    const messages = db
      .prepare('SELECT id, role, content, model, provider, task_kind, tokens_in, tokens_out, cost_credits, latency_ms, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC')
      .all(conv.id);
    return { conversation: conv, messages };
  });

  // ---------- usage ----------
  router.get('/api/usage/summary', (ctx) => {
    const user = withAuth(ctx);
    const byProvider = db
      .prepare(
        `SELECT provider, model, COUNT(*) AS calls, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
                SUM(cost_credits) AS cost_credits, AVG(latency_ms) AS avg_latency_ms
         FROM usage_events WHERE user_id = ? GROUP BY provider, model ORDER BY calls DESC`
      )
      .all(user.id);
    const byTask = db
      .prepare('SELECT task_kind, COUNT(*) AS calls, SUM(cost_credits) AS cost_credits FROM usage_events WHERE user_id = ? GROUP BY task_kind')
      .all(user.id);
    const me = getUserById(db, user.id);
    return { credits: me.credits, byProvider, byTask };
  });

  return router;
}
