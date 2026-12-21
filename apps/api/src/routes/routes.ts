import { Router, HttpError, RequestContext } from '../router.js';
import {
  registerUser, logout, authenticate, requireAuth, getUserById, verifyLoginCredentials, createSession,
  getMfaEnabled, newMfaEnrollment, enableUserMfa, disableUserMfa, startMfaLogin, completeMfaLogin,
} from '../auth.js';
import { DataStore } from '../store/types.js';
import { migrationStatus } from '../store/migrations.js';
import { ModelGateway } from '../gateway/registry.js';
import { Orchestrator } from '../orchestrator/orchestrator.js';
import {
  createArtifactFromMessage, listArtifacts, getArtifact, addArtifactVersion,
  getVersionContentReadable, deleteArtifact,
} from '../artifacts/artifacts.js';
import { searchProjectKnowledge } from '../search/search.js';
import { scanUpload } from '../uploadscan.js';
import { generateProjectImage, listProjectImages, getImageArtifactPng, editProjectImage } from '../creative/images.js';
import { runProjectCode } from '../devstudio/service.js';
import { analyzeRepository, listProjectAnalyses } from '../devstudio/analysis.js';
import { generateProjectTests, listProjectTestSuites } from '../devstudio/testgen.js';
import { reviewProjectCode, listProjectReviews } from '../devstudio/review.js';
import {
  commitProjectFiles, listProjectCommits, getProjectCommit, diffProjectCommit,
  restoreProjectCommit, exportCommitZip, getProjectGitStatus,
} from '../devstudio/vcs.js';
import {
  createAgent, listProjectAgents, getProjectAgent, startAgentRun,
  approveAgentRun, rejectAgentRun, getAgentRun, listAgentRuns,
} from '../agents/runtime.js';
import {
  createWorkflow, listProjectWorkflows, getProjectWorkflow, startWorkflowRun,
  approveWorkflowRun, rejectWorkflowRun, getWorkflowRun, listWorkflowRuns,
} from '../workflows/runtime.js';
import {
  createWorkflowTrigger, listProjectTriggers, deleteWorkflowTrigger, dispatchProjectEvent,
} from '../workflows/triggers.js';
import {
  createWorkflowSchedule, listProjectSchedules, deleteWorkflowSchedule, setScheduleEnabled, runDueSchedules,
} from '../workflows/schedules.js';
import {
  providerCatalog, listIntegrations, startIntegrationFlow, completeIntegrationFlow, revokeIntegration,
} from '../integrations/hub.js';
import {
  requireAdmin, parseAdminPage, adminOverview, adminUsers, adminUserDetail, adminErrors,
} from '../admin/console.js';
import { getBrandingKit, saveBrandingKit, buildBrandPrompt, kitHasContent } from '../creative/branding.js';
import { deckTemplateCatalog, generateProjectDeck, listProjectDecks, getDeckArtifact } from '../creative/decks.js';
import { ImageGateway, createDefaultImageGateway } from '../gateway/image-registry.js';
import { exportDocx } from '../exports/docx.js';
import { exportXlsx } from '../exports/xlsx.js';
import { exportPdf } from '../exports/pdf.js';
import { renderDeckPdf } from '../exports/deck.js';
import { getProjectBudget, setProjectBudget, getUserBudget, setUserBudget, userSpend, projectSpend } from '../budget.js';
import { enforceRateLimit, clientIp } from '../ratelimit.js';
import { setUserRole } from '../rbac.js';
import {
  createTeam, listTeams, teamDetail, addTeamMember, removeTeamMember, leaveTeam, deleteTeam,
  shareProject, unshareProject, projectAccess,
} from '../teams.js';
import {
  listPlans, assignPlan, cancelPlan, adjustCredits, creditSummary,
} from '../billing.js';
import {
  createBackup, listBackups, getBackupFile, restoreBackup, deleteBackup,
} from '../backups.js';
import { getMetrics } from '../observability.js';

interface ProjectRecord { id: number; user_id: number; name: string; description: string; status: string; created_at: string; updated_at: string; }

/**
 * The request's origin (for OAuth redirect URIs). Behind a proxy the
 * deployment must forward Host and X-Forwarded-Proto, or the provider's
 * registered redirect URI will not match — stated, not guessed.
 */
function requestOrigin(ctx: RequestContext): string {
  const host = typeof ctx.req.headers['host'] === 'string' && ctx.req.headers['host'] ? ctx.req.headers['host'] : '127.0.0.1';
  const forwarded = ctx.req.headers['x-forwarded-proto'];
  const proto = typeof forwarded === 'string' && forwarded ? forwarded.split(',')[0].trim() : 'http';
  return `${proto}://${host}`;
}

export function buildRouter(db: DataStore, gateway: ModelGateway, imageGateway: ImageGateway = createDefaultImageGateway()): Router {
  const router = new Router();
  const orchestrator = new Orchestrator(db, gateway);

  const withAuth = async (ctx: RequestContext) => {
    // Download/export links are plain navigations and cannot set headers, so a
    // session token may also be supplied via ?token= (GET only).
    const header = ctx.req.headers['authorization'];
    let token = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token && ctx.method === 'GET') {
      const q = ctx.query.get('token');
      if (q) token = q;
    }
    const user = await authenticate(db, token);
    if (!user) throw new HttpError(401, 'Authentication required');
    // A valid session consumes the user's budget (in-memory fixed window;
    // see ratelimit.ts). An invalid token answered 401 above and consumed
    // nothing: the limits never shadow authentication.
    enforceRateLimit('api', 'user:' + user.id);
    ctx.userId = user.id;
    return user;
  };

  const getProject = async (ctx: RequestContext, userId: number) => {
    const id = Number(ctx.params.id);
    const project = await db.get<ProjectRecord>(
      'SELECT * FROM projects WHERE id = ?',
      [id]
    );
    if (!project || project.user_id !== userId) throw new HttpError(404, 'Project not found');
    return project;
  };

  // ---------- health ----------
  // Includes the live schema state: driver, capabilities and the migration
  // ledger, so a deployment can be checked for schema drift at a glance.
  router.get('/api/health', async () => {
    const migrations = await migrationStatus(db);
    return {
      status: 'ok',
      time: new Date().toISOString(),
      db: {
        driver: db.dialect,
        capabilities: db.capabilities,
        migrations: {
          applied: migrations.applied.map((m) => ({ version: m.version, name: m.name })),
          pending: migrations.pending.map((m) => ({ version: m.version, name: m.name })),
          latest: migrations.latest,
          upToDate: migrations.upToDate,
        },
      },
    };
  });

  // ---------- auth ----------
  router.post('/api/auth/register', async (ctx) => {
    // The anonymous surface has no session to key on, so register and login
    // share one per-IP budget (see ratelimit.ts): alternating endpoints
    // gains nothing. Invalid input still consumes — the guard runs first.
    enforceRateLimit('auth', 'ip:' + clientIp(ctx));
    const b = ctx.body as { email?: string; password?: string; name?: string };
    const user = await registerUser(db, b.email ?? '', b.password ?? '', b.name ?? '');
    // A just-created account cannot have MFA (nothing enrolled it yet), so
    // the session is issued directly — no second factor to step through.
    const token = await createSession(db, user.id);
    await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [user.id, 'user.register', user.email]);
    return { token, user };
  });

  router.post('/api/auth/login', async (ctx) => {
    // Shares the register budget on purpose (see ratelimit.ts).
    enforceRateLimit('auth', 'ip:' + clientIp(ctx));
    const b = ctx.body as { email?: string; password?: string };
    const creds = await verifyLoginCredentials(db, b.email ?? '', b.password ?? '');
    if (creds.mfaSecret !== null) {
      // Password proven, factor two pending: no session is created here, only
      // a short-lived, attempt-capped challenge the client exchanges at
      // /api/auth/mfa/verify with a live TOTP code.
      return { mfaRequired: true, mfaToken: await startMfaLogin(db, creds.id) };
    }
    return { token: await createSession(db, creds.id), user: await getUserById(db, creds.id) };
  });

  // ---------- MFA (Phase 7, tranche 3 — TOTP; see src/mfa.ts) ----------
  router.post('/api/auth/mfa/verify', async (ctx) => {
    // Anonymous post-password surface: the challenge itself proves the
    // password, so this stays on the per-IP auth budget with the rest.
    enforceRateLimit('auth', 'ip:' + clientIp(ctx));
    const b = ctx.body as { mfaToken?: string; code?: string };
    return completeMfaLogin(db, b.mfaToken ?? '', b.code ?? '');
  });

  router.get('/api/auth/mfa/status', async (ctx) => {
    const user = await withAuth(ctx);
    return { enabled: await getMfaEnabled(db, user.id) };
  });

  router.post('/api/auth/mfa/setup', async (ctx) => {
    const user = await withAuth(ctx);
    return newMfaEnrollment(user.email);
  });

  router.post('/api/auth/mfa/enable', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { secret?: string; code?: string };
    await enableUserMfa(db, user.id, b.secret ?? '', b.code ?? '');
    return { enabled: true };
  });

  router.post('/api/auth/mfa/disable', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { password?: string; code?: string };
    await disableUserMfa(db, user.id, b.password ?? '', b.code ?? '');
    return { enabled: false };
  });

  router.post('/api/auth/logout', async (ctx) => {
    const header = ctx.req.headers['authorization'];
    await logout(db, typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : undefined);
    return { ok: true };
  });

  router.get('/api/me', async (ctx) => {
    const user = await withAuth(ctx);
    return getUserById(db, user.id);
  });

  // Phase 3, tranche 2: set the user-level cost budget (soft limit in credits)
  router.patch('/api/me', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { budgetCredits?: unknown };
    if (b.budgetCredits === undefined) {
      throw new HttpError(400, 'budgetCredits is required (non-negative number or null)');
    }
    const budget = b.budgetCredits === null ? null : Number(b.budgetCredits);
    if (budget !== null && (!Number.isFinite(budget) || budget < 0)) {
      throw new HttpError(400, 'budgetCredits must be a non-negative number or null');
    }
    await setUserBudget(db, user.id, budget);
    return { user: await getUserById(db, user.id), budget: await getUserBudget(db, user.id) };
  });

  // ---------- models ----------
  router.get('/api/models', async (ctx) => {
    await withAuth(ctx);
    const descriptors = gateway.listDescriptors();
    return { models: descriptors };
  });

  // Phase 3: provider health checks (probes every registered model in parallel)
  router.get('/api/models/health', async (ctx) => {
    await withAuth(ctx);
    const models = await gateway.checkHealth();
    return { models };
  });

  // Phase 3: optional chat options — structured output, routing profile, MME, tools
  const parseChatOptions = (b: { responseFormat?: unknown; profile?: unknown; mme?: unknown; useTools?: unknown }): { responseFormat?: 'text' | 'json'; profile?: 'quality' | 'balanced' | 'economy'; mme?: boolean; useTools?: boolean } => {
    const out: { responseFormat?: 'text' | 'json'; profile?: 'quality' | 'balanced' | 'economy'; mme?: boolean; useTools?: boolean } = {};
    if (b.responseFormat !== undefined) {
      if (b.responseFormat === 'text' || b.responseFormat === 'json') {
        out.responseFormat = b.responseFormat;
      } else {
        throw new HttpError(400, 'responseFormat must be "text" or "json"');
      }
    }
    if (b.profile !== undefined) {
      if (b.profile === 'quality' || b.profile === 'balanced' || b.profile === 'economy') {
        out.profile = b.profile;
      } else {
        throw new HttpError(400, 'profile must be "quality", "balanced" or "economy"');
      }
    }
    if (b.mme !== undefined) {
      if (typeof b.mme === 'boolean') {
        out.mme = b.mme;
      } else {
        throw new HttpError(400, 'mme must be a boolean');
      }
    }
    if (b.useTools !== undefined) {
      if (typeof b.useTools === 'boolean') {
        out.useTools = b.useTools;
      } else {
        throw new HttpError(400, 'useTools must be a boolean');
      }
    }
    return out;
  };

  // ---------- projects ----------
  router.post('/api/projects', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { name?: string; description?: string };
    const name = (b.name ?? '').trim();
    if (!name) throw new HttpError(400, 'Project name is required');
    const res = await db.insert(
      'INSERT INTO projects (user_id, name, description) VALUES (?, ?, ?)',
      [user.id, name, (b.description ?? '').trim()]
    );
    const project = await db.get('SELECT * FROM projects WHERE id = ?', [res.id]);
    return project;
  });

  router.get('/api/projects', async (ctx) => {
    const user = await withAuth(ctx);
    return {
      projects: await db.all('SELECT * FROM projects WHERE user_id = ? ORDER BY updated_at DESC', [user.id]),
    };
  });

  router.get('/api/projects/:id', async (ctx) => {
    const user = await withAuth(ctx);
    // RBAC/teams (tranche 4): the owner AND members of a team the project is
    // shared with can read the project. The access level rides the response
    // so the client can render members read-only; every mutation keeps its
    // strict owner check (getProject).
    const id = Number(ctx.params.id);
    const access = await projectAccess(db, user.id, id);
    if (!access) throw new HttpError(404, 'Project not found');
    const project = await db.get<ProjectRecord>('SELECT * FROM projects WHERE id = ?', [id]);
    if (!project) throw new HttpError(404, 'Project not found');
    return { ...project, access };
  });

  router.patch('/api/projects/:id', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { name?: string; description?: string; status?: string; budgetCredits?: unknown };
    const name = (b.name ?? project.name).trim() || project.name;
    const description = b.description ?? project.description;
    const status = ['active', 'paused', 'archived'].includes(b.status ?? '') ? b.status! : project.status;
    await db.run('UPDATE projects SET name = ?, description = ?, status = ?, updated_at = ? WHERE id = ?', [
      name, description, status, new Date().toISOString(), project.id,
    ]);
    if (b.budgetCredits !== undefined) {
      const budget = b.budgetCredits === null ? null : Number(b.budgetCredits);
      if (budget !== null && (!Number.isFinite(budget) || budget < 0)) {
        throw new HttpError(400, 'budgetCredits must be a non-negative number or null');
      }
      await setProjectBudget(db, project.id, budget);
    }
    return db.get('SELECT * FROM projects WHERE id = ?', [project.id]);
  });

  router.delete('/api/projects/:id', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    await db.run('DELETE FROM projects WHERE id = ?', [project.id]);
    await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [user.id, 'project.delete', `project ${project.id}`]);
    return { ok: true };
  });

  // ---------- project memory ----------
  router.get('/api/projects/:id/memory', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return {
      memory: await db.all('SELECT * FROM project_memory WHERE project_id = ? ORDER BY updated_at DESC', [project.id]),
    };
  });

  router.post('/api/projects/:id/memory', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { kind?: string; key?: string; value?: string };
    const kind = b.kind ?? 'fact';
    if (!['decision', 'requirement', 'preference', 'fact', 'issue'].includes(kind)) {
      throw new HttpError(400, 'Invalid memory kind');
    }
    const key = (b.key ?? '').trim();
    const value = (b.value ?? '').trim();
    if (!key || !value) throw new HttpError(400, 'Memory key and value are required');
    const res = await db.insert(
      `INSERT INTO project_memory (project_id, kind, key, value) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id, kind, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      [project.id, kind, key, value]
    );
    return db.get('SELECT * FROM project_memory WHERE id = ?', [res.id]);
  });

  router.delete('/api/projects/:id/memory/:mid', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const mid = Number(ctx.params.mid);
    const entry = await db.get('SELECT id FROM project_memory WHERE id = ? AND project_id = ?', [mid, project.id]);
    if (!entry) throw new HttpError(404, 'Memory entry not found');
    await db.run('DELETE FROM project_memory WHERE id = ?', [mid]);
    return { ok: true };
  });

  // ---------- files ----------
  router.post('/api/projects/:id/files', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { name?: string; mime?: string; contentBase64?: string };
    const name = (b.name ?? '').trim();
    if (!name) throw new HttpError(400, 'File name is required');
    if (!b.contentBase64) throw new HttpError(400, 'File content is required');
    const buf = Buffer.from(b.contentBase64, 'base64');
    if (buf.length > 8 * 1024 * 1024) throw new HttpError(413, 'File exceeds 8MB limit');

    // Upload malware scanning (Phase 8, tranche 2): a boundary check on the
    // decoded bytes BEFORE any extraction, insertion or workflow dispatch —
    // the EICAR test signature and native executable headers answer a named
    // 422, nothing is stored, and the refusal itself is audited.
    const scanReason = scanUpload(buf);
    if (scanReason) {
      await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
        user.id, 'file.upload_rejected', `${scanReason} (file "${name}", project ${project.id})`,
      ]);
      throw new HttpError(422, scanReason);
    }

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

    const res = await db.insert(
      'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
      [project.id, user.id, name, mime, buf.length, text]
    );
    // Any workflow bound to the file-uploaded event runs now, synchronously
    // within this upload request (dispatch never fails the upload).
    await dispatchProjectEvent(db, gateway, user.id, project.id, 'file_uploaded');
    return { id: res.id, name, mime, size: buf.length, textExtracted: text.length > 0 };
  });

  router.get('/api/projects/:id/files', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return {
      files: await db.all(
        'SELECT id, name, mime, size, length(content_text) AS extracted_chars, created_at FROM files WHERE project_id = ? ORDER BY created_at DESC',
        [project.id]
      ),
    };
  });

  router.get('/api/files/:id', async (ctx) => {
    const user = await withAuth(ctx);
    const file = await db.get<{ id: number; user_id: number; project_id: number; name: string; mime: string; content_text: string }>(
      'SELECT * FROM files WHERE id = ?',
      [Number(ctx.params.id)]
    );
    if (!file || (file.user_id !== user.id && file.project_id !== null)) throw new HttpError(404, 'File not found');
    return { id: file.id, name: file.name, mime: file.mime, text: file.content_text };
  });

  router.delete('/api/files/:id', async (ctx) => {
    const user = await withAuth(ctx);
    const file = await db.get<{ id: number; user_id: number }>('SELECT id, user_id FROM files WHERE id = ?', [Number(ctx.params.id)]);
    if (!file || file.user_id !== user.id) throw new HttpError(404, 'File not found');
    await db.run('DELETE FROM files WHERE id = ?', [file.id]);
    return { ok: true };
  });

  // ---------- conversations & chat ----------
  router.post('/api/projects/:id/chat', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { message?: string; conversationId?: number; fileIds?: number[]; responseFormat?: unknown; profile?: unknown; mme?: unknown; useTools?: unknown };
    const chatOptions = parseChatOptions(b);
    let fileIds = (b.fileIds ?? []).slice(0, 5);
    if (b.fileIds === undefined) {
      const projectFiles = await db.all<{ id: number }>(
        'SELECT id FROM files WHERE project_id = ? AND length(content_text) > 0 ORDER BY created_at DESC LIMIT 5',
        [project.id]
      );
      fileIds = projectFiles.map((f) => f.id);
    }
    const fileTexts: string[] = [];
    for (const fid of fileIds) {
      const f = await db.get<{ content_text: string }>('SELECT content_text FROM files WHERE id = ? AND project_id = ?', [fid, project.id]);
      if (f?.content_text) fileTexts.push(f.content_text);
    }
    const result = await orchestrator.run(user.id, { goal: b.message ?? '', projectId: project.id, fileTexts, ...chatOptions }, b.conversationId);
    return result;
  });

  router.post('/api/chat', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { message?: string; conversationId?: number; responseFormat?: unknown; profile?: unknown; mme?: unknown; useTools?: unknown };
    const chatOptions = parseChatOptions(b);
    const result = await orchestrator.run(user.id, { goal: b.message ?? '', ...chatOptions }, b.conversationId);
    return result;
  });

  router.get('/api/projects/:id/conversations', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return {
      conversations: await db.all(
        'SELECT id, title, created_at FROM conversations WHERE project_id = ? ORDER BY created_at DESC',
        [project.id]
      ),
    };
  });

  router.get('/api/conversations/:id', async (ctx) => {
    const user = await withAuth(ctx);
    const conv = await db.get<{ id: number; user_id: number; project_id: number | null; title: string }>(
      'SELECT id, user_id, project_id, title FROM conversations WHERE id = ?',
      [Number(ctx.params.id)]
    );
    if (!conv || conv.user_id !== user.id) throw new HttpError(404, 'Conversation not found');
    const messages = await db.all(
      'SELECT id, role, content, model, provider, task_kind, tokens_in, tokens_out, cost_credits, latency_ms, created_at FROM messages WHERE conversation_id = ? ORDER BY id ASC',
      [conv.id]
    );
    return { conversation: conv, messages };
  });

  // ---------- streaming chat (SSE) ----------
  const streamChat = async (ctx: RequestContext, projectId: number | null) => {
    const user = await withAuth(ctx);
    let project: { id: number } | null = null;
    let fileTexts: string[] = [];
    if (projectId !== null) {
      project = await getProject(ctx, user.id);
      const projectFiles = await db.all<{ content_text: string }>(
        'SELECT content_text FROM files WHERE project_id = ? AND length(content_text) > 0 ORDER BY created_at DESC LIMIT 5',
        [project.id]
      );
      fileTexts = projectFiles.map((f) => f.content_text);
    }
    const b = ctx.body as { message?: string; conversationId?: number; responseFormat?: unknown; profile?: unknown; mme?: unknown; useTools?: unknown };
    const chatOptions = parseChatOptions(b);
    const goal = (b.message ?? '').trim();
    if (!goal) throw new HttpError(400, 'Message content is required');

    ctx.res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      ctx.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    try {
      const result = await orchestrator.runStream(
        user.id,
        { goal, projectId: project?.id ?? undefined, fileTexts, ...chatOptions },
        b.conversationId,
        (delta) => send('delta', { text: delta })
      );
      send('done', {
        conversationId: result.conversationId,
        messageId: result.messageId,
        plan: result.plan,
        completion: {
          model: result.completion.model,
          provider: result.completion.provider,
          costCredits: result.completion.costCredits,
          latencyMs: result.completion.latencyMs,
        },
        validation: result.validation,
        budget: result.budget,
        evaluation: result.evaluation,
        toolUsage: result.toolUsage,
      });
    } catch (err) {
      send('error', { error: err instanceof HttpError ? err.message : 'Streaming failed' });
    }
    ctx.res.end();
  };

  router.post('/api/projects/:id/chat/stream', (ctx) => streamChat(ctx, Number(ctx.params.id)));
  router.post('/api/chat/stream', (ctx) => streamChat(ctx, null));

  // ---------- knowledge search (FTS5) ----------
  router.get('/api/projects/:id/search', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const q = ctx.query.get('q') ?? '';
    const { engine, hits } = await searchProjectKnowledge(db, project.id, q);
    return { engine, query: q, hits };
  });

  // ---------- artifacts ----------
  router.post('/api/messages/:id/artifact', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { name?: string; kind?: string };
    return createArtifactFromMessage(db, user.id, Number(ctx.params.id), b.name ?? '', b.kind ?? 'document');
  });

  router.get('/api/projects/:id/artifacts', async (ctx) => {
    const user = await withAuth(ctx);
    // Readable by members too (see GET /api/projects/:id): shared members see
    // the artifact list and can download; they cannot create or mutate.
    const id = Number(ctx.params.id);
    const access = await projectAccess(db, user.id, id);
    if (!access) throw new HttpError(404, 'Project not found');
    return { access, artifacts: await listArtifacts(db, id) };
  });

  router.get('/api/artifacts/:id', async (ctx) => {
    const user = await withAuth(ctx);
    return getArtifact(db, user.id, Number(ctx.params.id));
  });

  router.post('/api/artifacts/:id/versions', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { content?: string; note?: string };
    return addArtifactVersion(db, user.id, Number(ctx.params.id), b.content ?? '', b.note ?? '');
  });

  router.delete('/api/artifacts/:id', async (ctx) => {
    const user = await withAuth(ctx);
    await deleteArtifact(db, user.id, Number(ctx.params.id));
    return { ok: true };
  });

  // ---------- Creative Studio: images (Phase 4, tranche 1) ----------
  router.get('/api/projects/:id/images', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { images: await listProjectImages(db, project.id) };
  });

  router.post('/api/projects/:id/images', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { prompt?: string; size?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    // Branding kit (tranche 2): feed the project's style into the design prompt.
    let promptSuffix: string | undefined;
    const kit = await getBrandingKit(db, project.id);
    if (kitHasContent(kit)) {
      promptSuffix = buildBrandPrompt(kit, language);
    }
    return generateProjectImage(
      db, imageGateway, user.id, project.id,
      { prompt: b.prompt ?? '', size: b.size, promptSuffix },
      language
    );
  });

  // Edit a stored project image (Phase 4, tranche 4): non-destructive — the
  // result is stored as a new "image" artifact, the source is untouched.
  // Requires a provider that can edit; an unconfigured deployment answers
  // 503 instead of silently generating a fresh image.
  router.post('/api/projects/:id/images/:artifactId/edit', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { prompt?: string; size?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    // The branding kit style block rides the edit prompt too (guidance).
    let promptSuffix: string | undefined;
    const kit = await getBrandingKit(db, project.id);
    if (kitHasContent(kit)) {
      promptSuffix = buildBrandPrompt(kit, language);
    }
    return editProjectImage(
      db, imageGateway, user.id, project.id,
      { artifactId: Number(ctx.params.artifactId), prompt: b.prompt ?? '', size: b.size, promptSuffix },
      language
    );
  });

  // ---------- Development Studio: sandboxed code runs (Phase 5, tranche 1) ----------
  // Executes a JavaScript snippet in an isolated V8 context (node:vm) with
  // hard caps. Honest scope: sync-only, no host access, NOT a container —
  // see ADR-011 and docs/API.md for the documented residual limits. Runs
  // are transient (no artifact is stored); cost is 0 and is accounted.
  router.post('/api/projects/:id/code/run', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { code?: unknown; timeoutMs?: unknown };
    return runProjectCode(db, user.id, project.id, b);
  });

  // ---------- Development Studio: repository analysis (Phase 5, tranche 2) ----------
  // Model-driven analysis of the project's uploaded files: a capped snapshot
  // goes to the chat gateway as a strict JSON prompt, the answer is validated
  // structurally and stored as an "analysis" artifact. Honest scope: the
  // analysis sees only the extracted text within the documented caps, and an
  // unconfigured deployment fails with a clear 502 instead of fabricating one.
  router.get('/api/projects/:id/analyses', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { analyses: await listProjectAnalyses(db, project.id) };
  });

  router.post('/api/projects/:id/analyze', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { focus?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    const report = await analyzeRepository(db, gateway, user.id, project.id, b, language);
    // Triggered workflows run after the analysis completed, synchronously
    // within this request (dispatch never fails the analysis response).
    await dispatchProjectEvent(db, gateway, user.id, project.id, 'analysis_completed');
    return report;
  });

  // ---------- Development Studio: test generation (Phase 5, tranche 3) ----------
  // The chat model writes self-contained test cases from the capped file
  // snapshot; every case is then EXECUTED in the tranche-1 sandbox and its
  // outcome recorded honestly (ok / failed / broken / timeout). Honest
  // scope: cases inline a quoted copy of the target logic — they exercise
  // the snapshot, never the live files; an unconfigured deployment answers
  // a clear 502 instead of fabricating a suite.
  router.get('/api/projects/:id/tests', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { suites: await listProjectTestSuites(db, project.id) };
  });

  router.post('/api/projects/:id/tests/generate', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { target?: unknown; focus?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    const suite = await generateProjectTests(db, gateway, user.id, project.id, b, language);
    await dispatchProjectEvent(db, gateway, user.id, project.id, 'tests_completed');
    return suite;
  });

  // ---------- Development Studio: code review agent (Phase 5, tranche 4) ----------
  // A single-pass model review with an explicit perspective mandate and a
  // verdict; every finding must quote the snapshot verbatim and the quote is
  // verified mechanically — unverified citations are flagged, never trusted.
  // Honest scope: no Phase 6 agent runtime (roles, permissions, budgets,
  // approval gates) is claimed here.
  router.get('/api/projects/:id/reviews', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { reviews: await listProjectReviews(db, project.id) };
  });

  router.post('/api/projects/:id/review', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { target?: unknown; perspective?: unknown; focus?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    const report = await reviewProjectCode(db, gateway, user.id, project.id, b, language);
    await dispatchProjectEvent(db, gateway, user.id, project.id, 'review_completed');
    return report;
  });

  // ---------- Development Studio: git snapshot history (Phase 5, tranche 5) ----------
  // Commits snapshot the project's files (their extracted text) with REAL git
  // object hashes, so the export endpoint zips a genuine .git repository a
  // git installation can read. Honest scope: linear history on one branch,
  // no remotes/push/pull, no branches/merges — and restore replaces the
  // project's files without auto-committing (it shows as working changes).
  router.get('/api/projects/:id/commits', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { commits: await listProjectCommits(db, project.id) };
  });

  router.post('/api/projects/:id/commits', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { message?: unknown };
    const commit = await commitProjectFiles(db, user.id, project.id, b);
    await dispatchProjectEvent(db, gateway, user.id, project.id, 'commit_created');
    return commit;
  });

  router.get('/api/projects/:id/commits/:commitId', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return getProjectCommit(db, project.id, Number(ctx.params.commitId));
  });

  router.get('/api/projects/:id/commits/:commitId/diff', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return diffProjectCommit(db, project.id, Number(ctx.params.commitId));
  });

  router.get('/api/projects/:id/commits/:commitId/export', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const zip = await exportCommitZip(db, project.id, Number(ctx.params.commitId));
    sendDownload(ctx, zip, 'application/zip', `nova-git-${Number(ctx.params.commitId)}.zip`);
  });

  router.post('/api/projects/:id/commits/:commitId/restore', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return restoreProjectCommit(db, user.id, project.id, Number(ctx.params.commitId));
  });

  router.get('/api/projects/:id/git/status', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return getProjectGitStatus(db, project.id);
  });

  // ---------- Agents & Automation: the agent runtime (Phase 6, tranche 1) ----------
  // An agent is a stored goal + tool whitelist + hard step/credit budgets
  // (+ an approval gate). A run executes synchronously within the request:
  // the model proposes one step at a time in strict JSON, the tools are the
  // project's real capped services, budgets are enforced (a run that never
  // declares completion is "stopped", never "completed"), and every step —
  // ok, failed or invalid — is recorded as-is. Honest scope: no background
  // execution, no mid-run cancel, no tools beyond the project's services.
  router.get('/api/projects/:id/agents', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { agents: await listProjectAgents(db, project.id) };
  });

  router.post('/api/projects/:id/agents', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { name?: unknown; goal?: unknown; tools?: unknown; maxSteps?: unknown; maxCredits?: unknown; requireApproval?: unknown };
    return { agent: await createAgent(db, user.id, project.id, b) };
  });

  router.get('/api/projects/:id/agents/:agentId', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const agentId = Number(ctx.params.agentId);
    const agent = await getProjectAgent(db, user.id, agentId);
    if (agent.agent.project_id !== project.id) throw new HttpError(404, 'Agent not found');
    return agent;
  });

  router.post('/api/projects/:id/agents/:agentId/runs', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const agentId = Number(ctx.params.agentId);
    const found = await getProjectAgent(db, user.id, agentId);
    if (found.agent.project_id !== project.id) throw new HttpError(404, 'Agent not found');
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    return { run: await startAgentRun(db, gateway, user.id, agentId, language) };
  });

  router.get('/api/agents/:agentId/runs', async (ctx) => {
    const user = await withAuth(ctx);
    return { runs: await listAgentRuns(db, user.id, Number(ctx.params.agentId)) };
  });

  router.get('/api/agent-runs/:id', async (ctx) => {
    const user = await withAuth(ctx);
    return getAgentRun(db, user.id, Number(ctx.params.id));
  });

  router.post('/api/agent-runs/:id/approve', async (ctx) => {
    const user = await withAuth(ctx);
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    return { run: await approveAgentRun(db, gateway, user.id, Number(ctx.params.id), language) };
  });

  router.post('/api/agent-runs/:id/reject', async (ctx) => {
    const user = await withAuth(ctx);
    return { run: await rejectAgentRun(db, user.id, Number(ctx.params.id)) };
  });

  // ---------- Agents & Automation: the workflow builder (Phase 6, tranche 2) ----------
  // A workflow is a stored, user-authored SEQUENCE of tool steps — the model
  // decides nothing here: every step, its tool and its input are fixed at
  // definition time, and a run executes the sequence deterministically
  // against the project's real capped services (no planning calls, zero
  // orchestration tokens). The first failed step stops the pipeline, the
  // credit budget is enforced (a stopped run is never "completed"), and the
  // approval gate executes nothing before an explicit approve. Honest
  // scope: synchronous execution only — no triggers or scheduling yet.
  router.get('/api/projects/:id/workflows', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { workflows: await listProjectWorkflows(db, project.id) };
  });

  router.post('/api/projects/:id/workflows', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { name?: unknown; description?: unknown; steps?: unknown; maxCredits?: unknown; requireApproval?: unknown };
    return { workflow: await createWorkflow(db, user.id, project.id, b) };
  });

  router.get('/api/projects/:id/workflows/:workflowId', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const workflowId = Number(ctx.params.workflowId);
    const found = await getProjectWorkflow(db, user.id, workflowId);
    if (found.workflow.project_id !== project.id) throw new HttpError(404, 'Workflow not found');
    return found;
  });

  router.post('/api/projects/:id/workflows/:workflowId/runs', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const workflowId = Number(ctx.params.workflowId);
    const found = await getProjectWorkflow(db, user.id, workflowId);
    if (found.workflow.project_id !== project.id) throw new HttpError(404, 'Workflow not found');
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    return { run: await startWorkflowRun(db, gateway, user.id, workflowId, language) };
  });

  router.get('/api/workflows/:workflowId/runs', async (ctx) => {
    const user = await withAuth(ctx);
    return { runs: await listWorkflowRuns(db, user.id, Number(ctx.params.workflowId)) };
  });

  router.get('/api/workflow-runs/:id', async (ctx) => {
    const user = await withAuth(ctx);
    return getWorkflowRun(db, user.id, Number(ctx.params.id));
  });

  router.post('/api/workflow-runs/:id/approve', async (ctx) => {
    const user = await withAuth(ctx);
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    return { run: await approveWorkflowRun(db, gateway, user.id, Number(ctx.params.id), language) };
  });

  router.post('/api/workflow-runs/:id/reject', async (ctx) => {
    const user = await withAuth(ctx);
    return { run: await rejectWorkflowRun(db, user.id, Number(ctx.params.id)) };
  });

  // ---------- Agents & Automation: workflow triggers (Phase 6, tranche 3) ----------
  // A trigger binds an internal project event (file upload, commit,
  // analysis/tests/review completion) to a workflow, and the workflow runs
  // automatically when the event happens — synchronously inside the request
  // that caused the event. Dispatch never fails the triggering request, the
  // run records what fired it (triggered_by), and the workflow's budgets and
  // approval gate apply unchanged (a gated workflow triggered by an event
  // stays pending_approval until a human approves — the trigger cannot).
  // Honest scope: no cooldown/dedup (every matching event fires a run) and
  // no external webhooks yet — these are the project's own events only.
  router.get('/api/projects/:id/triggers', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { triggers: await listProjectTriggers(db, project.id) };
  });

  router.post('/api/projects/:id/triggers', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { workflowId?: unknown; event?: unknown };
    return { trigger: await createWorkflowTrigger(db, user.id, project.id, b) };
  });

  router.delete('/api/projects/:id/triggers/:triggerId', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const triggerId = Number(ctx.params.triggerId);
    const triggers = await listProjectTriggers(db, project.id);
    if (!triggers.some((tr) => tr.id === triggerId)) throw new HttpError(404, 'Trigger not found');
    await deleteWorkflowTrigger(db, user.id, triggerId);
    return { ok: true };
  });

  // ---------- Agents & Automation: scheduled tasks (Phase 6, tranche 4) ----------
  // A schedule binds a workflow to a fixed interval and the sweep fires
  // every due schedule — synchronously inside the tick, in the spirit of
  // the rest of NOVA (no background queue exists). The server starts an
  // in-process 1-minute timer when it listens; the manual tick route runs
  // the same sweep and only ever fires schedules that are ALREADY due —
  // no user can make anything run early. A scheduled run records
  // triggered_by = 'schedule', the workflow's budget and approval gate
  // apply unchanged (the schedule cannot approve), and a failed fire is
  // audited and still advances (one attempt per interval, no catch-up).
  router.get('/api/projects/:id/schedules', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { schedules: await listProjectSchedules(db, project.id) };
  });

  router.post('/api/projects/:id/schedules', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { workflowId?: unknown; intervalMinutes?: unknown };
    return { schedule: await createWorkflowSchedule(db, user.id, project.id, b) };
  });

  // Pause without deletion (Phase 9, tranche 4): a disabled schedule is
  // invisible to the sweep — not due, not advanced, next_run_at kept — so
  // windows that pass while disabled are skipped exactly like downtime
  // (no catch-up), and re-enabling fires it once at the next tick if it is
  // overdue. Ownership enforced like delete; both actions audited.
  router.post('/api/projects/:id/schedules/:scheduleId/disable', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const scheduleId = Number(ctx.params.scheduleId);
    const schedules = await listProjectSchedules(db, project.id);
    if (!schedules.some((s) => s.id === scheduleId)) throw new HttpError(404, 'Schedule not found');
    return { schedule: await setScheduleEnabled(db, user.id, scheduleId, false) };
  });

  router.post('/api/projects/:id/schedules/:scheduleId/enable', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const scheduleId = Number(ctx.params.scheduleId);
    const schedules = await listProjectSchedules(db, project.id);
    if (!schedules.some((s) => s.id === scheduleId)) throw new HttpError(404, 'Schedule not found');
    return { schedule: await setScheduleEnabled(db, user.id, scheduleId, true) };
  });

  router.delete('/api/projects/:id/schedules/:scheduleId', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const scheduleId = Number(ctx.params.scheduleId);
    const schedules = await listProjectSchedules(db, project.id);
    if (!schedules.some((s) => s.id === scheduleId)) throw new HttpError(404, 'Schedule not found');
    await deleteWorkflowSchedule(db, user.id, scheduleId);
    return { ok: true };
  });

  // Manual sweep: fires schedules whose next_run_at has already passed —
  // exactly what the server's own timer does on its next tick, nothing
  // more. Any authenticated user may kick it; it never fires early.
  router.post('/api/scheduler/tick', async (ctx) => {
    await withAuth(ctx);
    return { tick: await runDueSchedules(db, gateway) };
  });

  // ---------- Integrations hub: OAuth connections (Phase 6, tranche 5) ----------
  // User-scoped (not project-scoped): a connection binds the user to an
  // external provider via OAuth 2.0 authorization code. A provider is
  // enabled only when BOTH its env vars are set (unconfigured answers a
  // clear 400). The callback is unauthenticated BY DESIGN — the provider
  // redirects the browser to it with code+state, and the single-use state
  // binds the callback to the user who started the flow. Tokens are stored
  // as-is by default, with opt-in encryption at rest when
  // NOVA_ENCRYPTION_KEY is set (Phase 8, tranche 1); no refresh), and
  // never leave the server: the list endpoint strips them. The token
  // exchange needs outbound internet; offline it fails with an honest 502
  // and never fabricates a connection.
  router.get('/api/integrations', async (ctx) => {
    const user = await withAuth(ctx);
    return { providers: providerCatalog(), integrations: await listIntegrations(db, user.id) };
  });

  router.post('/api/integrations/:providerId/authorize', async (ctx) => {
    const user = await withAuth(ctx);
    return await startIntegrationFlow(db, user.id, String(ctx.params.providerId), requestOrigin(ctx) + '/api/integrations/callback');
  });

  router.get('/api/integrations/callback', async (ctx) => {
    // No session: the provider's redirect arrives in the user's browser
    // with no API token. The state alone identifies (and authorizes
    // completion of) the pending connection.
    return { integration: await completeIntegrationFlow(db, ctx.query.get('code') || '', ctx.query.get('state') || '') };
  });

  router.delete('/api/integrations/:integrationId', async (ctx) => {
    const user = await withAuth(ctx);
    await revokeIntegration(db, user.id, Number(ctx.params.integrationId));
    return { ok: true };
  });

  // ---------- Creative Studio: branding kit (Phase 4, tranche 2) ----------
  router.get('/api/projects/:id/branding', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { kit: await getBrandingKit(db, project.id) };
  });

  router.put('/api/projects/:id/branding', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { name?: unknown; colors?: unknown; fonts?: unknown; tone?: unknown; assets?: unknown };
    return { kit: await saveBrandingKit(db, user.id, project.id, b) };
  });

  // ---------- Creative Studio: presentation & infographic templates (Phase 4, tranche 3) ----------
  router.get('/api/deck-templates', async (ctx) => {
    await withAuth(ctx);
    return { templates: deckTemplateCatalog() };
  });

  router.get('/api/projects/:id/decks', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    return { decks: await listProjectDecks(db, project.id) };
  });

  router.post('/api/projects/:id/decks', async (ctx) => {
    const user = await withAuth(ctx);
    const project = await getProject(ctx, user.id);
    const b = ctx.body as { templateId?: unknown; topic?: unknown };
    const locale = await db.get<{ locale: string }>('SELECT locale FROM users WHERE id = ?', [user.id]);
    const language = locale?.locale === 'en' ? 'en' : 'ar';
    return generateProjectDeck(db, gateway, user.id, project.id, b, language);
  });

  // Render a stored deck artifact as a PDF (the project's branding palette
  // drives the accent color). A download link: the session token may arrive
  // via ?token= (withAuth allows it on GET).
  router.get('/api/artifacts/:id/deck.pdf', async (ctx) => {
    const user = await withAuth(ctx);
    const { row, deck, palette } = await getDeckArtifact(db, user.id, Number(ctx.params.id));
    const pdf = renderDeckPdf(deck, palette);
    sendDownload(ctx, pdf, 'application/pdf', `${row.name.replace(/[^\w.\-]/g, '_') || 'deck'}.pdf`);
  });

  // Serve a stored image artifact as PNG bytes. Inline disposition so the
  // browser can render it directly; the session token may arrive via ?token=
  // (withAuth allows it on GET) so <img> tags work without custom headers.
  router.get('/api/artifacts/:id/image', async (ctx) => {
    const user = await withAuth(ctx);
    const { name, png } = await getImageArtifactPng(db, user.id, Number(ctx.params.id));
    ctx.res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Disposition': `inline; filename="${name.replace(/[^\w.\-]/g, '_').slice(0, 60) || 'image'}.png"`,
      'Content-Length': String(png.length),
      'Cache-Control': 'no-store',
    });
    ctx.res.end(png);
  });

  // ---------- artifact downloads & exports ----------
  const sendDownload = (ctx: RequestContext, body: Buffer, contentType: string, filename: string) => {
    ctx.res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename.replace(/[^\w.\-]/g, '_')}"`,
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    });
    ctx.res.end(body);
  };

  const sanitizeName = (name: string) => name.trim().replace(/\s+/g, '-').slice(0, 60) || 'nova-artifact';

  router.get('/api/artifacts/:id/download', async (ctx) => {
    const user = await withAuth(ctx);
    const version = ctx.query.get('version') !== null ? Number(ctx.query.get('version')) : undefined;
    const { artifact, content } = await getVersionContentReadable(db, user.id, Number(ctx.params.id), version);
    sendDownload(ctx, Buffer.from(content, 'utf8'), 'text/markdown; charset=utf-8', `${sanitizeName(artifact.name)}.md`);
  });

  router.get('/api/artifacts/:id/export/:format', async (ctx) => {
    const user = await withAuth(ctx);
    const format = (ctx.params.format ?? '').toLowerCase();
    if (!['md', 'docx', 'pdf', 'xlsx'].includes(format)) throw new HttpError(400, 'Unsupported export format');
    const version = ctx.query.get('version') !== null ? Number(ctx.query.get('version')) : undefined;
    const { artifact, content } = await getVersionContentReadable(db, user.id, Number(ctx.params.id), version);
    const base = sanitizeName(artifact.name);
    if (format === 'md') {
      sendDownload(ctx, Buffer.from(content, 'utf8'), 'text/markdown; charset=utf-8', `${base}.md`);
    } else if (format === 'docx') {
      sendDownload(ctx, exportDocx(artifact.name, content), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', `${base}.docx`);
    } else if (format === 'xlsx') {
      sendDownload(ctx, exportXlsx(content), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', `${base}.xlsx`);
    } else {
      sendDownload(ctx, exportPdf(artifact.name, content), 'application/pdf', `${base}.pdf`);
    }
  });

  // ---------- usage ----------
  router.get('/api/usage/summary', async (ctx) => {
    const user = await withAuth(ctx);
    const byProvider = await db.all(
      `SELECT provider, model, COUNT(*) AS calls, SUM(tokens_in) AS tokens_in, SUM(tokens_out) AS tokens_out,
              SUM(cost_credits) AS cost_credits, AVG(latency_ms) AS avg_latency_ms
       FROM usage_events WHERE user_id = ? GROUP BY provider, model ORDER BY calls DESC`,
      [user.id]
    );
    const byTask = await db.all(
      'SELECT task_kind, COUNT(*) AS calls, SUM(cost_credits) AS cost_credits FROM usage_events WHERE user_id = ? GROUP BY task_kind',
      [user.id]
    );
    const me = await getUserById(db, user.id);
    // Phase 3, tranche 2: budget status (user + every project)
    const projects = await db.all<{ id: number; name: string }>(
      'SELECT id, name FROM projects WHERE user_id = ? ORDER BY updated_at DESC',
      [user.id]
    );
    const userLimit = await getUserBudget(db, user.id);
    const userSpent = await userSpend(db, user.id);
    const budgets = {
      user: { limit: userLimit, spent: userSpent, remaining: userLimit === null ? null : userLimit - userSpent },
      projects: await Promise.all(projects.map(async (p) => {
        const limit = await getProjectBudget(db, p.id);
        const spent = await projectSpend(db, p.id);
        return { id: p.id, name: p.name, limit, spent, remaining: limit === null ? null : limit - spent };
      })),
    };
    return { credits: me.credits, byProvider, byTask, budgets };
  });

  // ---------- admin console (Phase 7, tranche 1) ----------
  // READ-ONLY, admin-only (role = 'admin'; the first user registered on an
  // empty database bootstraps as admin — see auth.ts and ADR-021). The
  // console surfaces what the platform already records: users with their
  // live usage aggregates, platform-wide usage/costs, recorded run failures
  // and the schema state. It mutates nothing; "errors" are the recorded
  // failed runs and failed schedule fires, NOT a general error log.
  router.get('/api/admin/overview', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return adminOverview(db);
  });

  router.get('/api/admin/users', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const page = parseAdminPage(ctx.query.get('limit'), ctx.query.get('offset'));
    return { users: await adminUsers(db, page) };
  });

  router.get('/api/admin/users/:id', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return adminUserDetail(db, Number(ctx.params.id));
  });

  router.get('/api/admin/errors', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const page = parseAdminPage(ctx.query.get('limit'), ctx.query.get('offset'));
    return { errors: await adminErrors(db, page) };
  });

  // ---------- role management (Phase 7, tranche 4 — RBAC) ----------
  // The audited path that replaces ADR-021's documented direct SQL UPDATE.
  // The console itself stays read-only (ADR-021); this is the one mutation.
  router.post('/api/admin/users/:id/role', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const b = ctx.body as { role?: string };
    return setUserRole(db, user.id, Number(ctx.params.id), b.role ?? '');
  });

  // ---------- teams (Phase 7, tranche 4 — read-only project sharing) ----------
  router.post('/api/teams', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { name?: string; description?: string };
    return createTeam(db, user.id, b.name ?? '', b.description ?? '');
  });

  router.get('/api/teams', async (ctx) => {
    const user = await withAuth(ctx);
    return { teams: await listTeams(db, user.id) };
  });

  router.get('/api/teams/:id', async (ctx) => {
    const user = await withAuth(ctx);
    return teamDetail(db, user.id, Number(ctx.params.id));
  });

  router.post('/api/teams/:id/members', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { email?: string };
    return addTeamMember(db, user.id, Number(ctx.params.id), b.email ?? '');
  });

  router.delete('/api/teams/:id/members/:userId', async (ctx) => {
    const user = await withAuth(ctx);
    return removeTeamMember(db, user.id, Number(ctx.params.id), Number(ctx.params.userId));
  });

  router.post('/api/teams/:id/leave', async (ctx) => {
    const user = await withAuth(ctx);
    return leaveTeam(db, user.id, Number(ctx.params.id));
  });

  router.delete('/api/teams/:id', async (ctx) => {
    const user = await withAuth(ctx);
    return deleteTeam(db, user.id, Number(ctx.params.id));
  });

  // Sharing is owner-granted: the actor must own the project AND belong to
  // the team (enforced in teams.ts). Shares are read-only by construction —
  // no shared path mutates anything.
  router.post('/api/projects/:id/shares', async (ctx) => {
    const user = await withAuth(ctx);
    const b = ctx.body as { teamId?: number };
    const teamId = Number(b.teamId);
    if (!Number.isFinite(teamId) || teamId < 1) throw new HttpError(400, 'teamId must be a positive number');
    return shareProject(db, user.id, Number(ctx.params.id), teamId);
  });

  router.delete('/api/projects/:id/shares/:teamId', async (ctx) => {
    const user = await withAuth(ctx);
    return unshareProject(db, user.id, Number(ctx.params.id), Number(ctx.params.teamId));
  });

  // ---------- billing: credits & plans (Phase 7, tranche 5) ----------
  // The balance and its enforcement already existed (402, budgets); what
  // arrived here is everything on the other side of the balance: the ledger,
  // the audited admin adjustment path, and seeded plans with an admin-
  // assigned subscription and an in-process renewal sweep. There is NO
  // payment processing anywhere — price_display is informational text.

  // The plan registry is public to every logged-in user (display only).
  router.get('/api/plans', async (ctx) => {
    await withAuth(ctx);
    return { plans: await listPlans(db) };
  });

  // The user's own balance, lifetime spend/grants, subscription and ledger.
  router.get('/api/me/credits', async (ctx) => {
    const user = await withAuth(ctx);
    return creditSummary(db, user.id);
  });

  // The audited admin credit adjustment (the console's users table calls it).
  router.post('/api/admin/users/:id/credits', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const b = ctx.body as { delta?: unknown; reason?: unknown };
    return adjustCredits(db, user.id, Number(ctx.params.id), Number(b.delta), typeof b.reason === 'string' ? b.reason : '');
  });

  // Admin-assigned subscriptions: assigning a plan grants its first month
  // immediately; cancelling just removes the subscription (no refund).
  router.post('/api/admin/users/:id/plan', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const b = ctx.body as { planId?: unknown };
    return assignPlan(db, user.id, Number(ctx.params.id), Number(b.planId));
  });

  router.delete('/api/admin/users/:id/plan', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return cancelPlan(db, user.id, Number(ctx.params.id));
  });

  // ---------- backups (Phase 7, tranche 6) ----------
  // Logical JSON dumps of every application table, written to the server's
  // filesystem (NOVA_BACKUP_DIR). Manual creation and restore are audited
  // admin actions; restore is an exact snapshot in one transaction (never a
  // merge). Honest limits: same disk as the database (no replication), the
  // scheduled timer is opt-in and in-process, and these routes sit on the
  // shared per-user rate-limit tier.
  router.post('/api/admin/backups', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return createBackup(db, 'manual', user.id);
  });

  router.get('/api/admin/backups', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return { backups: await listBackups(db) };
  });

  router.get('/api/admin/backups/:id/download', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    const { meta, json } = await getBackupFile(db, Number(ctx.params.id));
    sendDownload(ctx, Buffer.from(json, 'utf8'), 'application/json; charset=utf-8', meta.fileName);
  });

  router.post('/api/admin/backups/:id/restore', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return restoreBackup(db, user.id, Number(ctx.params.id));
  });

  router.delete('/api/admin/backups/:id', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return deleteBackup(db, user.id, Number(ctx.params.id));
  });

  // ---------- observability (Phase 7, tranche 7) ----------
  // The platform's own request metrics, recorded in server.ts on EVERY
  // request (API, static, 404) and read here by administrators only:
  // counters by status class, an in-flight gauge, uptime and process memory,
  // the 200 most recent requests and the 50 most recent unhandled server
  // errors. Honest limits, stated: everything is in-memory per process — a
  // restart wipes it — there is no user attribution (auth happens inside
  // the handlers), no persistence and no external sink (no Prometheus /
  // OpenTelemetry export), and this route sits on the shared per-user api
  // rate-limit tier like every other admin route.
  router.get('/api/admin/metrics', async (ctx) => {
    const user = await withAuth(ctx);
    await requireAdmin(db, user.id);
    return getMetrics();
  });

  return router;
}
