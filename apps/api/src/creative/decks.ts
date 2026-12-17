import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import { extractJson } from '../gateway/util.js';
import { budgetStatus, budgetWarnings, BudgetSummary } from '../budget.js';
import { Language } from '../language.js';
import { buildDeckPrompt, getDeckTemplate, listDeckTemplates, validateDeckDocument, DeckDocument, DECK_LIMITS } from './templates.js';
import { buildBrandPrompt, getBrandingKit, kitHasContent } from './branding.js';

/**
 * Creative Studio deck service (Phase 4, tranche 3): template-driven
 * presentations and infographics.
 *
 * Generation asks the model gateway (structured JSON output) to fill a
 * template outline, validates the answer against that outline, and stores
 * the document as a project artifact of kind "deck" (JSON content, initial
 * artifact_versions row) — the same storage pattern as text and image
 * artifacts. The completion is recorded as a usage_events row
 * (task_kind "deck_generation") so usage summaries and budget warnings cover
 * it with no special case.
 *
 * Honest limitations, documented rather than hidden:
 * - Deck generation needs a capable external provider: the local economy
 *   engine answers with its own JSON envelope, which does not match the
 *   template outline, so an unconfigured deployment fails with a clear 502
 *   instead of fabricating a deck (mirrors the image no-fallback policy).
 * - Unlike image generation there is no pre-execution cost estimate (the
 *   output size is model-decided); budget warnings are reported after the
 *   completion only.
 * - The model output is validated against the template structure; content
 *   quality beyond that (factual accuracy, good copy) is the model's to own.
 */

export interface DeckArtifactRow {
  id: number;
  project_id: number | null;
  kind: string;
  name: string;
  content: string;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface GenerateDeckInput {
  templateId?: unknown;
  topic?: unknown;
}

export interface DeckGenerationReport {
  artifact: { id: number; name: string; kind: string; version: number; createdAt: string };
  deck: DeckDocument;
  pdfUrl: string;
  completion: { provider: string; model: string; tokensIn: number; tokensOut: number; costCredits: number; latencyMs: number };
  budget: BudgetSummary;
}

/** Template list for clients: ids, names and descriptions in both languages. */
export function deckTemplateCatalog(): Array<{ id: string; kind: 'slides' | 'infographic'; nameAr: string; nameEn: string; descAr: string; descEn: string; sections: Array<{ id: string; kind: string }> }> {
  return listDeckTemplates().map((t) => ({
    id: t.id,
    kind: t.kind,
    nameAr: t.nameAr,
    nameEn: t.nameEn,
    descAr: t.descAr,
    descEn: t.descEn,
    sections: t.sections.map((s) => ({ id: s.id, kind: s.kind })),
  }));
}

/** Generate a deck from a template for a project, and store it as a "deck" artifact. */
export async function generateProjectDeck(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  input: GenerateDeckInput,
  language: Language = 'ar'
): Promise<DeckGenerationReport> {
  const deckLanguage: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';
  const topic = (typeof input.topic === 'string' ? input.topic : '').trim();
  if (!topic) throw new HttpError(400, 'topic is required');
  if (topic.length > DECK_LIMITS.topic) {
    throw new HttpError(400, `topic must be at most ${DECK_LIMITS.topic} characters`);
  }
  const templateId = typeof input.templateId === 'string' ? input.templateId : '';
  const template = templateId ? getDeckTemplate(templateId) : null;
  if (!template) throw new HttpError(400, `unknown templateId "${templateId}" (see GET /api/deck-templates)`);

  // Branding kit (tranche 2): the style block feeds the content prompt, and
  // the palette later drives the PDF accent color in the renderer.
  const kit = await getBrandingKit(db, projectId);
  let prompt = buildDeckPrompt(template, topic, deckLanguage);
  if (kitHasContent(kit)) {
    const brandBlock = buildBrandPrompt(kit, deckLanguage);
    if (brandBlock) prompt = `${prompt}\n\n${brandBlock}`;
  }

  const completion = await gateway.complete({
    messages: [{ role: 'user', content: prompt }],
    taskKind: 'writing',
    language: deckLanguage,
    responseFormat: 'json',
    maxTokens: 2000,
  });

  const parsed = extractJson(completion.text);
  const deck = validateDeckDocument(template, parsed, deckLanguage, topic);

  const name = deck.title.replace(/\s+/g, ' ').slice(0, 60) || `deck-${Date.now()}`;
  const res = await db.insert(
    'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
    [projectId, 'deck', name, JSON.stringify(deck)]
  );
  await db.run(
    'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
    [res.id, JSON.stringify(deck), `generated ${template.id} deck via ${completion.model}`, userId]
  );
  await db.run(
    'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [userId, completion.provider, completion.model, 'deck_generation', completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'deck.generate', `artifact ${res.id} (${template.id}, ${deck.sections.length} sections) via ${completion.model}`,
  ]);

  const statuses = await budgetStatus(db, userId, projectId);
  const budget: BudgetSummary = { scopes: statuses, warnings: budgetWarnings(statuses, language) };

  return {
    artifact: { id: res.id, name, kind: 'deck', version: 1, createdAt: deck.createdAt },
    deck,
    pdfUrl: `/api/artifacts/${res.id}/deck.pdf`,
    completion: {
      provider: completion.provider,
      model: completion.model,
      tokensIn: completion.tokensIn,
      tokensOut: completion.tokensOut,
      costCredits: completion.costCredits,
      latencyMs: completion.latencyMs,
    },
    budget,
  };
}

/** List a project's deck artifacts without loading their JSON content. */
export async function listProjectDecks(
  db: DataStore,
  projectId: number
): Promise<Array<{ id: number; name: string; version: number; created_at: string; updated_at: string }>> {
  return db.all(
    'SELECT id, name, version, created_at, updated_at FROM artifacts WHERE project_id = ? AND kind = ? ORDER BY updated_at DESC',
    [projectId, 'deck']
  );
}

/** Fetch one deck artifact's parsed document (ownership checked here). */
export async function getDeckArtifact(
  db: DataStore,
  userId: number,
  artifactId: number
): Promise<{ row: DeckArtifactRow; deck: DeckDocument; palette: string[] }> {
  const artifact = await db.get<DeckArtifactRow & { owner: number | null }>(
    'SELECT a.*, p.user_id AS owner FROM artifacts a LEFT JOIN projects p ON p.id = a.project_id WHERE a.id = ?',
    [artifactId]
  );
  if (!artifact) throw new HttpError(404, 'Deck artifact not found');
  if (artifact.owner !== userId) throw new HttpError(404, 'Deck artifact not found');
  if (artifact.kind !== 'deck') throw new HttpError(400, 'Artifact is not a deck');
  let deck: DeckDocument;
  try {
    deck = JSON.parse(artifact.content) as DeckDocument;
  } catch {
    throw new HttpError(500, 'Deck artifact content is not valid JSON (corrupted artifact)');
  }
  const kit = await getBrandingKit(db, artifact.project_id ?? 0);
  const palette = kit.colors.map((c) => c.hex);
  return { row: artifact, deck, palette };
}
