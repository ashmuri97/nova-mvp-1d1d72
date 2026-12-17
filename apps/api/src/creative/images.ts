import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ImageGateway, ImageResult, ImageSize, isImageSize } from '../gateway/image-registry.js';
import { budgetStatus, budgetWarnings, BudgetSummary } from '../budget.js';
import { Language } from '../language.js';

/**
 * Creative Studio image generation service (Phase 4, tranche 1).
 *
 * Generates an image through the ImageGateway and stores it as a project
 * artifact of kind "image": the PNG bytes are kept base64-encoded in the
 * artifact content (both SQLite TEXT and Postgres TEXT carry it fine) with
 * an initial artifact_versions row, exactly like text artifacts. Image cost
 * is recorded as a usage_events row (task_kind "image_generation"), so the
 * existing usage summary and budget warnings cover it with no special case.
 *
 * Honest limitations, deliberately documented rather than hidden:
 * - No binary object store: the image lives inline in the database as
 *   base64 (~1.33x the PNG size). A dedicated blob store is future work.
 * - One image per request; the prompt and size are stored with the artifact.
 * - The project spend shown in budget scopes sums assistant messages only
 *   (chat cost); image cost is visible in the user scope and usage summary.
 */

export interface ImageArtifactRow {
  id: number;
  project_id: number | null;
  conversation_id: number | null;
  kind: string;
  name: string;
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface GenerateImageInput {
  prompt: string;
  size?: unknown;
  /**
   * Optional style block appended after the user prompt (branding kit).
   * Not part of the 4000-char validation, which applies to the user prompt.
   */
  promptSuffix?: string;
}

export interface ImageGenerationReport {
  artifact: { id: number; name: string; kind: string; version: number; createdAt: string };
  imageUrl: string;
  image: { provider: string; model: string; size: string; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

export interface EditImageInput {
  /** The stored "image" artifact to edit (must belong to this project). */
  artifactId: number;
  prompt: string;
  size?: unknown;
  /**
   * Optional style block appended after the user prompt (branding kit).
   * Not part of the 4000-char validation, which applies to the user prompt.
   */
  promptSuffix?: string;
}

export interface ImageEditReport {
  artifact: { id: number; name: string; kind: string; version: number; createdAt: string };
  imageUrl: string;
  /** The untouched source image the edit started from (non-destructive). */
  source: { id: number; name: string };
  image: { provider: string; model: string; size: string; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

/** Pre-execution estimate warning: never blocks, mirrors the chat flow. */
function preBudgetWarnings(
  statuses: Awaited<ReturnType<typeof budgetStatus>>,
  estimate: number | null,
  language: Language
): string[] {
  if (estimate === null) return [];
  const warnings: string[] = [];
  for (const s of statuses) {
    if (s.limit === null || s.limit <= 0) continue;
    if (s.remaining !== null && estimate > s.remaining) {
      warnings.push(
        language === 'ar'
          ? `التكلفة التقديرية لهذه الصورة (~${estimate.toFixed(2)} رصيداً) تتجاوز المتبقي من ميزانية ${s.scope === 'user' ? 'المستخدم' : 'المشروع'} (${s.remaining.toFixed(2)} رصيداً)`
          : `Estimated cost of this image (~${estimate.toFixed(2)} credits) exceeds the remaining ${s.scope} budget (${s.remaining.toFixed(2)} credits)`
      );
    }
  }
  return warnings;
}

/** Generate an image for a project and store it as an "image" artifact. */
export async function generateProjectImage(
  db: DataStore,
  imageGateway: ImageGateway,
  userId: number,
  projectId: number,
  input: GenerateImageInput,
  language: Language = 'ar'
): Promise<ImageGenerationReport> {
  const prompt = (input.prompt ?? '').trim();
  if (!prompt) throw new HttpError(400, 'Prompt is required');
  if (prompt.length > 4000) throw new HttpError(400, 'Prompt must be at most 4000 characters');
  let size: ImageSize = '1024x1024';
  if (input.size !== undefined) {
    if (!isImageSize(input.size)) {
      throw new HttpError(400, 'size must be one of 1024x1024, 1024x1792, 1792x1024');
    }
    size = input.size;
  }
  if (imageGateway.chain(size).length === 0) {
    throw new HttpError(503, `No image provider is configured (or none supports size ${size})`);
  }

  const preWarnings = preBudgetWarnings(await budgetStatus(db, userId, projectId), imageGateway.estimateCost(size), language);
  const fullPrompt = input.promptSuffix ? `${input.prompt}\n\n${input.promptSuffix}` : input.prompt;
  const image: ImageResult = await imageGateway.generate({ prompt: fullPrompt, size });

  const name = prompt.replace(/\s+/g, ' ').slice(0, 60) || `image-${Date.now()}`;
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'image', name, image.base64Png]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, image.base64Png, `generated image (${size}) via ${image.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, 0, 0, ?, ?)',
    [userId, image.provider, image.model, 'image_generation', image.costCredits, image.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'image.generate', `artifact ${res.id} (${size}) via ${image.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: [...preWarnings, ...budgetWarnings(statuses, language)] };

  return {
    artifact: { id: res.id, name, kind: 'image', version: 1, createdAt: new Date().toISOString() },
    imageUrl: `/api/artifacts/${res.id}/image`,
    image: {
      provider: image.provider,
      model: image.model,
      size: image.size,
      costCredits: image.costCredits,
      latencyMs: image.latencyMs,
    },
    budget,
  };
}

/** List a project's image artifacts without loading their base64 content. */
export async function listProjectImages(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; name: string; version: number; created_at: string; updated_at: string }>> {
  return db.all(
    'SELECT id, name, version, created_at, updated_at FROM artifacts WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC',
    [projectId, 'image']
  );
}

/**
 * Edit a stored project image (Phase 4, tranche 4) through the ImageGateway's
 * edit chain and store the result as a NEW "image" artifact — editing is
 * non-destructive: the source artifact is never modified or removed. The
 * linkage lives in the version note, the audit row and the report. An edit
 * cost is recorded as a usage_events row (task_kind "image_edit").
 *
 * Honest limitations, deliberately documented rather than hidden:
 * - No mask support: the whole source image is sent with the edit prompt.
 * - No variations endpoint; only prompt-driven edits over the stored PNG.
 * - Same no-fallback policy as generation: when no configured model can edit
 *   the requested size the caller gets a clear 503, never a fresh
 *   text-to-image generation pretending to be an edit.
 */
export async function editProjectImage(
  db: DataStore,
  imageGateway: ImageGateway,
  userId: number,
  projectId: number,
  input: EditImageInput,
  language: Language = 'ar'
): Promise<ImageEditReport> {
  const prompt = (input.prompt ?? '').trim();
  if (!prompt) throw new HttpError(400, 'Prompt is required');
  if (prompt.length > 4000) throw new HttpError(400, 'Prompt must be at most 4000 characters');
  let size: ImageSize = '1024x1024';
  if (input.size !== undefined) {
    if (!isImageSize(input.size)) {
      throw new HttpError(400, 'size must be one of 1024x1024, 1024x1792, 1792x1024');
    }
    size = input.size;
  }
  const source = await db.get<{ id: number; name: string; content: string; kind: string; owner: number | null }>(
    'SELECT a.id, a.name, a.content, a.kind, p.user_id AS owner FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ? AND a.project_id = ?',
    [input.artifactId, projectId]
  );
  if (!source || source.owner !== userId) throw new HttpError(404, 'Source image artifact not found');
  if (source.kind !== 'image') throw new HttpError(400, 'Artifact is not an image');
  if (imageGateway.editChain(size).length === 0) {
    throw new HttpError(503, `No image provider is configured for editing (or none supports size ${size})`);
  }

  const preWarnings = preBudgetWarnings(await budgetStatus(db, userId, projectId), imageGateway.estimateEditCost(size), language);
  const fullPrompt = input.promptSuffix ? `${input.prompt}\n\n${input.promptSuffix}` : input.prompt;
  const image: ImageResult = await imageGateway.edit({ sourceB64Png: source.content, prompt: fullPrompt, size });

  const name = prompt.replace(/\s+/g, ' ').slice(0, 60) || `edit-${Date.now()}`;
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'image', name, image.base64Png]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, image.base64Png, `edited image (${size}) from artifact ${input.artifactId} via ${image.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, 0, 0, ?, ?)',
    [userId, image.provider, image.model, 'image_edit', image.costCredits, image.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'image.edit', `artifact ${res.id} edited from artifact ${input.artifactId} (${size}) via ${image.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: [...preWarnings, ...budgetWarnings(statuses, language)] };

  return {
    artifact: { id: res.id, name, kind: 'image', version: 1, createdAt: new Date().toISOString() },
    imageUrl: `/api/artifacts/${res.id}/image`,
    source: { id: source.id, name: source.name },
    image: {
      provider: image.provider,
      model: image.model,
      size: image.size,
      costCredits: image.costCredits,
      latencyMs: image.latencyMs,
    },
    budget,
  };
}

/** Fetch one image artifact's PNG bytes (ownership checked by the caller). */
export async function getImageArtifactPng(db: DataStore, userId: number, artifactId: number): Promise<{ name: string; png: Buffer }> {
  const artifact = await db.get<ImageArtifactRow & { owner: number | null }>(
    `SELECT a.*, p.user_id AS owner FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?`,
    [artifactId]
  );
  if (!artifact) throw new HttpError(404, 'Image artifact not found');
  if (artifact.kind !== 'image') throw new HttpError(400, 'Artifact is not an image');
  if (artifact.owner !== userId) throw new HttpError(404, 'Image artifact not found');
  return { name: artifact.name, png: Buffer.from(artifact.content, 'base64') };
}
