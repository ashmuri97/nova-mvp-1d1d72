import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { DataStore } from '../src/store/types.js';
import type { CompletionRequest, CompletionResult, ModelInfo } from '../src/gateway/types.js';
import {
  createWorkflow, startWorkflowRun, approveWorkflowRun, getWorkflowRun,
  validateWorkflowStep, resolveStepReferences,
} from '../src/workflows/runtime.js';

/**
 * Advanced Automation, tranche 1 (Phase 9): workflow data piping.
 *
 * Coverage: the reference form {{steps.N.summary}} end to end —
 * definition-time validation (well-formed tokens only, BACKWARD
 * references only, so every reference is inside the sequence by
 * construction), run-time substitution against the summaries the run
 * has actually recorded (the capped honest step summary, not the full
 * tool output), the recorded request showing the RESOLVED input, piping
 * through the approval gate, and the unchanged first-failure policy: a
 * referencing step after a failed step is never executed.
 *
 * Honest scope (stated, not hidden): the piped value is the earlier
 * step's recorded summary (≤ 600 chars) — a bounded projection of the
 * output, never the tool's internal detail; and the sequence remains
 * deterministic — piping moves text, it does not give the model
 * decisions.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-piping-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع تمرير البيانات']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, 'text/plain', text.length, text]
  );
}

interface Captured {
  messages: string[];
  taskKinds: string[];
}

/**
 * A stub model that records every completion request it answers — the
 * honest witness for what a step ACTUALLY received after substitution.
 */
function capturingGateway(chatCost = 0.05): { gateway: ModelGateway; captured: Captured } {
  const captured: Captured = { messages: [], taskKinds: [] };
  const model: ModelInfo = {
    id: 'stub-piping-model',
    displayName: 'Stub piping model',
    capabilities: ['analysis', 'planning', 'writing'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async (req: CompletionRequest): Promise<CompletionResult> => {
      captured.taskKinds.push(req.taskKind);
      captured.messages.push(req.messages.map((message) => message.content).join('\n'));
      if (req.taskKind === 'analysis') {
        return {
          text: '{"summary":"جواب التحليل","findings":[],"suggestions":[]}',
          provider: 'stub', model: 'stub-piping-model', tokensIn: 100, tokensOut: 200, costCredits: 0.08, latencyMs: 4,
        };
      }
      return {
        text: 'نص محادثة من النموذج', provider: 'stub', model: 'stub-piping-model',
        tokensIn: 100, tokensOut: 200, costCredits: chatCost, latencyMs: 4,
      };
    },
  };
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(model);
  return { gateway, captured };
}

// ---------- definition-time validation ----------

test('reference validation accepts backward references and refuses malformed ones', () => {
  // Well-formed backward reference in step 2: accepted and preserved as-is.
  assert.deepEqual(
    validateWorkflowStep({ tool: 'chat', input: { message: 'لخّص: {{steps.1.summary}}' } }, 2),
    { tool: 'chat', input: { message: 'لخّص: {{steps.1.summary}}' } }
  );
  // Whitespace inside the braces is tolerated.
  assert.deepEqual(
    validateWorkflowStep({ tool: 'chat', input: { message: '{{ steps.2.summary }}' } }, 3),
    { tool: 'chat', input: { message: '{{ steps.2.summary }}' } }
  );

  // Malformed tokens are refused loudly, never stored as silent text.
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: { message: '{{steps.1.output}}' } }, 2), /malformed reference/);
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: { message: '{{step.1.summary}}' } }, 2), /malformed reference/);
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: { message: '{{steps.0.summary}}' } }, 2), /malformed reference/);

  // Forward and self references are refused — piping reads EARLIER steps only.
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: { message: '{{steps.2.summary}}' } }, 2), /only reference EARLIER steps/);
  assert.throws(() => validateWorkflowStep({ tool: 'chat', input: { message: '{{steps.1.summary}}' } }, 1), /only reference EARLIER steps/);

  // Reference validation applies to every tool's text inputs, not just chat.
  assert.throws(
    () => validateWorkflowStep({ tool: 'analysis', input: { focus: '{{steps.1.summary}}' } }, 1),
    /only reference EARLIER steps/
  );
});

test('createWorkflow validates reference positions across the whole sequence', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'piping-def@nova.test');

  // Step 1 referencing step 2 (forward, out of the sequence's past) is a 400.
  await assert.rejects(
    () => createWorkflow(db, userId, projectId, {
      name: 'أمامي مرفوض',
      steps: [
        { tool: 'chat', input: { message: '{{steps.2.summary}}' } },
        { tool: 'chat', input: { message: 'س' } },
      ],
    }),
    /only reference EARLIER steps/
  );

  // A well-formed backward reference passes definition validation and is
  // stored verbatim — resolution is a run-time fact, not a definition fact.
  const wf = await createWorkflow(db, userId, projectId, {
    name: 'خلفي مقبول',
    steps: [
      { tool: 'chat', input: { message: 'المصدر' } },
      { tool: 'chat', input: { message: 'لخّص: {{steps.1.summary}}' } },
    ],
  });
  assert.equal(wf.steps[1].input.message, 'لخّص: {{steps.1.summary}}');
});

// ---------- run-time resolution ----------

test('resolveStepReferences substitutes summaries, keeps literals and non-strings', () => {
  const resolved = resolveStepReferences(
    { message: 'أولاً {{steps.1.summary}} ثم {{ steps.2.summary }} وينتهي', focus: 'بدون مرجع', timeoutMs: 500 },
    ['analysis: جواب التحليل', 'chat: نص محادثة']
  );
  assert.deepEqual(resolved, {
    message: 'أولاً analysis: جواب التحليل ثم chat: نص محادثة وينتهي',
    focus: 'بدون مرجع',
    timeoutMs: 500,
  });
  // An unresolvable reference refuses loudly instead of passing the syntax
  // to a tool as literal text (unreachable by construction — tested anyway).
  assert.throws(() => resolveStepReferences({ message: '{{steps.9.summary}}' }, ['واحد فقط']), /unresolvable step reference/);
});

test('a chat step receives the earlier analysis summary through the pipe', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'piping-run@nova.test');
  await insertFile(db, projectId, userId, 'a.txt', 'نص الملف');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'تحليل ثم تلخيص',
    steps: [
      { tool: 'analysis', input: { focus: 'الأخطاء' } },
      { tool: 'chat', input: { message: 'لخّص ما يلي: {{steps.1.summary}}' } },
    ],
    maxCredits: 5,
  });
  const { gateway, captured } = capturingGateway();
  const run = await startWorkflowRun(db, gateway, userId, wf.id);
  assert.equal(run.status, 'completed');
  assert.equal(run.steps_done, 2);

  // The chat call the model ACTUALLY received carries the resolved text.
  assert.equal(captured.messages.length, 2, 'two completions: the analysis, then the chat');
  assert.ok(captured.messages[1].includes('لخّص ما يلي: analysis: جواب التحليل'), 'the chat message contains the piped summary');

  // The step rows record the RESOLVED input (what actually ran), and the
  // piped value is the recorded capped summary — not the raw reference.
  const detail = await getWorkflowRun(db, userId, run.id);
  assert.equal(detail.steps.length, 2);
  assert.ok(!detail.steps[1].request.includes('{{steps'), 'the recorded request shows the resolved input, not the syntax');
  assert.ok(detail.steps[1].request.includes('analysis: جواب التحليل'));
  assert.ok(detail.steps[1].summary.startsWith('chat: '), 'the second summary is recorded for a possible later pipe');
});

test('piping works through the approval gate — nothing resolves before approval', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'piping-approve@nova.test');
  await insertFile(db, projectId, userId, 'a.txt', 'نص الملف');

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'ممر بوابة',
    steps: [
      { tool: 'chat', input: { message: 'المصدر' } },
      { tool: 'chat', input: { message: 'لخّص: {{steps.1.summary}}' } },
    ],
    requireApproval: true,
  });
  const { gateway, captured } = capturingGateway();
  const pending = await startWorkflowRun(db, gateway, userId, wf.id);
  assert.equal(pending.status, 'pending_approval');
  assert.equal(captured.messages.length, 0, 'nothing executes before approval — no resolution either');

  const approved = await approveWorkflowRun(db, gateway, userId, pending.id);
  assert.equal(approved.status, 'completed');
  assert.ok(captured.messages[1].includes('لخّص: chat: نص محادثة من النموذج'), 'the pipe resolved on the approve path too');
});

test('a failed earlier step stops the pipeline before the referencing step runs', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'piping-fail@nova.test');
  // No files: the analysis service answers its honest 400 — the step fails.

  const wf = await createWorkflow(db, userId, projectId, {
    name: 'فشل قبل الأنبوب',
    steps: [
      { tool: 'analysis', input: {} },
      { tool: 'chat', input: { message: 'لخّص: {{steps.1.summary}}' } },
    ],
    maxCredits: 1,
  });
  const { gateway, captured } = capturingGateway();
  const run = await startWorkflowRun(db, gateway, userId, wf.id);
  assert.equal(run.status, 'failed');
  assert.ok(run.reason.includes('step 1'), 'the reason names the failing step');
  assert.equal(run.steps_done, 0);

  assert.equal(captured.messages.length, 0, 'the referencing chat step never executed');

  const detail = await getWorkflowRun(db, userId, run.id);
  assert.equal(detail.steps.length, 1, 'only the failed step is recorded');
  assert.equal(detail.steps[0].status, 'failed');
  assert.ok(detail.steps[0].summary.includes('no files to analyze'));
});
