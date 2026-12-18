import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import type { Language } from '../gateway/types.js';
import { runAgentTool, AGENT_TOOLS } from '../agents/runtime.js';
import type { DataStore } from '../store/types.js';

/**
 * Agents & Automation, Phase 6 tranche 2: the workflow builder.
 *
 * A workflow is a stored, user-authored SEQUENCE of tool steps — the honest
 * counterpart of the tranche-1 agent runtime. An agent lets the MODEL decide
 * which tool to run at each step; a workflow takes that decision away from
 * the model entirely: every step, its tool and its input are fixed at
 * definition time by the user, and a run executes the sequence
 * deterministically. No planning calls are made, so a workflow spends zero
 * orchestration tokens — the only costs are the real services it calls.
 *
 * Honesty policy, in the spirit of the rest of NOVA:
 * - Step inputs are validated at DEFINITION time (a code step needs code, a
 *   chat step needs a message, a review perspective must be one of the four
 *   mandates) — stronger than the agent runtime, because here the inputs are
 *   known up front.
 * - The first failure STOPS the pipeline: a deterministic sequence cannot
 *   adapt, so a failed tool call fails the run with the failing step number
 *   in the reason, and later steps are NOT executed.
 * - The credit budget is ENFORCED, not advisory: exceeding the cap stops the
 *   run with status "stopped" and the overshoot reported — never silently
 *   completed.
 * - The human approval gate: a workflow flagged require_approval starts
 *   every run as "pending_approval" and executes nothing until explicitly
 *   approved. Rejecting leaves it "rejected" with nothing executed.
 * - Step inputs may pipe an EARLIER step's output with the reference form
 *   {{steps.N.summary}} (Phase 9, tranche 1): validated at definition time
 *   (well-formed, backward-only), resolved at run time to the earlier
 *   step's capped recorded summary, with the resolved input recorded as
 *   the step's request — the definition keeps the reference syntax.
 * - Execution is synchronous within the HTTP request that starts or
 *   approves the run — no background queue, no mid-run cancel, no triggers
 *   or scheduling yet (later Phase 6 tranches).
 * - The tools are the project's REAL capped services (the same ones the
 *   agent runtime and the Development Studio expose) — a workflow cannot
 *   touch anything outside its project. Chat steps are accounted under
 *   their own task kind, "workflow_chat".
 */
export const WORKFLOW_LIMITS = {
  /** Workflow display name cap. */
  name: 60,
  /** Optional description cap. */
  description: 300,
  /** Step count range per workflow. */
  minSteps: 1,
  maxSteps: 8,
  /** Credit budget cap per workflow. */
  maxCredits: 5,
  /** Recorded step summary cap. */
  summary: 600,
  /** Recorded step request cap. */
  request: 400,
  /** Per-step input caps (the services re-apply their own caps at run time). */
  focus: 1000,
  target: 200,
  code: 10000,
  message: 1000,
  /** Runs listed per workflow. */
  runs: 50,
} as const;

export const WORKFLOW_TOOLS = AGENT_TOOLS;
export type WorkflowTool = (typeof WORKFLOW_TOOLS)[number];

const REVIEW_PERSPECTIVES = ['general', 'security', 'performance', 'maintainability'] as const;

export type WorkflowRunStatus = 'pending_approval' | 'running' | 'completed' | 'stopped' | 'failed' | 'rejected';

/** One user-authored step: the tool and its FIXED input. */
export interface WorkflowStepDef {
  tool: WorkflowTool;
  input: Record<string, unknown>;
}

export interface WorkflowRecord {
  id: number;
  project_id: number;
  user_id: number;
  name: string;
  description: string;
  steps: WorkflowStepDef[];
  max_credits: number;
  require_approval: boolean;
  created_at: string;
}

export interface WorkflowRunRecord {
  id: number;
  workflow_id: number;
  user_id: number;
  project_id: number;
  status: WorkflowRunStatus;
  reason: string;
  steps_done: number;
  credits_spent: number;
  /** The event that fired this run, or null when a user started it. */
  triggered_by: string | null;
  created_at: string;
  finished_at: string | null;
}

export interface WorkflowStepRecord {
  idx: number;
  tool: string;
  status: 'ok' | 'failed';
  request: string;
  summary: string;
  cost_credits: number;
  created_at: string;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function trimTo(v: string, max: number): string {
  return v.trim().slice(0, max);
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

// ---------- step-output references (Phase 9, tranche 1: data piping) ----------

/**
 * A step input string may reference the RECORDED SUMMARY of an EARLIER step
 * with the reference form {{steps.N.summary}} (N is the 1-based step number).
 * The honest contract:
 * - Validated at DEFINITION time: every {{...}} token must be well-formed,
 *   and N must point to an earlier step (N < this step's 1-based number) —
 *   so every reference is inside the sequence and resolvable by construction.
 * - Resolved at RUN time against the summaries the run has actually
 *   recorded — the piped value is the earlier step's capped recorded
 *   summary (≤ 600 chars), never the full tool output, and the target
 *   service re-applies its own input caps on the substituted text.
 * - The step's recorded request is the RESOLVED input (what actually ran);
 *   the definition keeps the reference syntax.
 */
const STEP_REF = /\{\{\s*steps\.([1-9]\d*)\.summary\s*\}\}/g;
const STEP_REF_TOKEN = /\{\{[^{}]*\}\}/g;

/** Throws a named 400 when an input contains malformed or forward references. */
function validateStepReferences(input: Record<string, unknown>, stepNumber: number): void {
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string') continue;
    const tokens = value.match(STEP_REF_TOKEN);
    for (const raw of tokens ?? []) {
      if (!/^\{\{\s*steps\.[1-9]\d*\.summary\s*\}\}$/.test(raw)) {
        throw new HttpError(400, `input "${key}" contains a malformed reference "${raw.slice(0, 40)}" — the only supported form is {{steps.N.summary}}`);
      }
    }
    STEP_REF.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = STEP_REF.exec(value)) !== null) {
      const n = Number(m[1]);
      if (n >= stepNumber) {
        throw new HttpError(400, `input "${key}" references step ${n} — a step may only reference EARLIER steps (this is step ${stepNumber})`);
      }
    }
  }
}

/** Substitutes every well-formed reference with the run's recorded summaries. */
export function resolveStepReferences(input: Record<string, unknown>, summaries: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string') {
      out[key] = value;
      continue;
    }
    out[key] = value.replace(STEP_REF, (_raw, nText: string) => {
      const summary = summaries[Number(nText) - 1];
      if (summary === undefined) {
        // Cannot happen by construction (references are backward-only and
        // the loop stops at the first failure) — refusing loudly beats
        // passing the literal syntax to a tool as text.
        throw new HttpError(500, `unresolvable step reference (steps.${nText}.summary)`);
      }
      return summary;
    });
  }
  return out;
}

// ---------- step definitions (validated at definition time) ----------

/**
 * Validates one step of a workflow definition and normalizes it to the
 * known fields of its tool. Unknown fields are dropped — the workflow stores
 * what it can honestly execute, nothing invented.
 */
export function validateWorkflowStep(step: unknown, stepNumber = Number.POSITIVE_INFINITY): WorkflowStepDef {
  const def = normalizeWorkflowStep(step);
  validateStepReferences(def.input, stepNumber);
  return def;
}

function normalizeWorkflowStep(step: unknown): WorkflowStepDef {
  const rec = asRecord(step);
  if (!rec) throw new HttpError(400, 'each step must be an object');
  const tool = asString(rec.tool);
  if (!tool || !(WORKFLOW_TOOLS as readonly string[]).includes(tool)) {
    throw new HttpError(400, `unknown tool "${tool ?? ''}" — allowed: ${WORKFLOW_TOOLS.join(' | ')}`);
  }
  const inputRec = asRecord(rec.input) ?? {};

  switch (tool as WorkflowTool) {
    case 'analysis':
      return { tool: 'analysis', input: pickFocus(inputRec) };
    case 'tests':
      return { tool: 'tests', input: { ...pickTarget(inputRec), ...pickFocus(inputRec) } };
    case 'review': {
      const input: Record<string, unknown> = { ...pickTarget(inputRec), ...pickFocus(inputRec) };
      if (inputRec.perspective !== undefined && inputRec.perspective !== null) {
        const p = asString(inputRec.perspective);
        if (!p || !(REVIEW_PERSPECTIVES as readonly string[]).includes(p)) {
          throw new HttpError(400, `perspective must be one of: ${REVIEW_PERSPECTIVES.join(' | ')}`);
        }
        input.perspective = p;
      }
      return { tool: 'review', input };
    }
    case 'code': {
      const code = trimTo(asString(inputRec.code) ?? '', WORKFLOW_LIMITS.code);
      if (!code) throw new HttpError(400, 'a code step requires code');
      const input: Record<string, unknown> = { code };
      if (inputRec.timeoutMs !== undefined && inputRec.timeoutMs !== null) {
        if (typeof inputRec.timeoutMs !== 'number' || !Number.isFinite(inputRec.timeoutMs)) {
          throw new HttpError(400, 'timeoutMs must be a number');
        }
        input.timeoutMs = inputRec.timeoutMs;
      }
      return { tool: 'code', input };
    }
    case 'chat': {
      const message = trimTo(asString(inputRec.message) ?? '', WORKFLOW_LIMITS.message);
      if (!message) throw new HttpError(400, 'a chat step requires a message');
      return { tool: 'chat', input: { message } };
    }
  }
}

function pickTarget(input: Record<string, unknown>): Record<string, unknown> {
  const target = trimTo(asString(input.target) ?? '', WORKFLOW_LIMITS.target);
  return target ? { target } : {};
}

function pickFocus(input: Record<string, unknown>): Record<string, unknown> {
  const focus = trimTo(asString(input.focus) ?? '', WORKFLOW_LIMITS.focus);
  return focus ? { focus } : {};
}

// ---------- workflow definitions ----------

export interface CreateWorkflowInput {
  name?: unknown;
  description?: unknown;
  steps?: unknown;
  maxCredits?: unknown;
  requireApproval?: unknown;
}

/** Row shape as stored (steps still JSON-encoded). */
interface WorkflowRow {
  id: number;
  project_id: number;
  user_id: number;
  name: string;
  description: string;
  steps: string;
  max_credits: number;
  require_approval: number;
  created_at: string;
}

function parseWorkflow(row: WorkflowRow): WorkflowRecord {
  let steps: unknown;
  try { steps = JSON.parse(row.steps); } catch { steps = []; }
  const stepList = Array.isArray(steps) ? steps : [];
  return {
    id: row.id,
    project_id: row.project_id,
    user_id: row.user_id,
    name: row.name,
    description: row.description,
    steps: stepList.map((s) => {
      const rec = asRecord(s) ?? {};
      const tool = asString(rec.tool) ?? '(unknown)';
      return { tool, input: asRecord(rec.input) ?? {} } as WorkflowStepDef;
    }),
    max_credits: row.max_credits,
    require_approval: row.require_approval === 1,
    created_at: row.created_at,
  };
}

async function loadWorkflow(db: DataStore, userId: number, workflowId: number): Promise<WorkflowRecord> {
  const row = await db.get<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [workflowId]);
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Workflow not found');
  return parseWorkflow(row);
}
export { loadWorkflow };

/** Creates a workflow definition after honest validation. */
export async function createWorkflow(
  db: DataStore,
  userId: number,
  projectId: number,
  input: CreateWorkflowInput
): Promise<WorkflowRecord> {
  const name = trimTo(asString(input.name) ?? '', WORKFLOW_LIMITS.name);
  if (!name) throw new HttpError(400, 'name is required');
  const description = trimTo(asString(input.description) ?? '', WORKFLOW_LIMITS.description);

  if (!Array.isArray(input.steps) || input.steps.length < WORKFLOW_LIMITS.minSteps) {
    throw new HttpError(400, `a workflow needs at least ${WORKFLOW_LIMITS.minSteps} step`);
  }
  if (input.steps.length > WORKFLOW_LIMITS.maxSteps) {
    throw new HttpError(400, `at most ${WORKFLOW_LIMITS.maxSteps} steps per workflow`);
  }
  const steps = input.steps.map((s, i) => validateWorkflowStep(s, i + 1));

  let maxCredits = 1;
  if (input.maxCredits !== undefined && input.maxCredits !== null) {
    if (typeof input.maxCredits !== 'number' || !Number.isFinite(input.maxCredits) || input.maxCredits < 0) {
      throw new HttpError(400, 'maxCredits must be a non-negative number');
    }
    if (input.maxCredits > WORKFLOW_LIMITS.maxCredits) {
      throw new HttpError(400, `maxCredits must be at most ${WORKFLOW_LIMITS.maxCredits}`);
    }
    maxCredits = input.maxCredits;
  }

  let requireApproval = false;
  if (input.requireApproval !== undefined && input.requireApproval !== null) {
    if (typeof input.requireApproval !== 'boolean') throw new HttpError(400, 'requireApproval must be a boolean');
    requireApproval = input.requireApproval;
  }

  const createdAt = new Date().toISOString();
  const res = await db.insert(
    'INSERT INTO workflows (project_id, user_id, name, description, steps, max_credits, require_approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, description, JSON.stringify(steps), maxCredits, requireApproval ? 1 : 0, createdAt]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'workflow.create',
    `workflow ${res.id} "${name}" (${steps.length} steps: ${steps.map((s) => s.tool).join(' → ')})` +
      `${requireApproval ? ' · approval required' : ''}`,
  ]);
  return {
    id: res.id, project_id: projectId, user_id: userId, name, description,
    steps, max_credits: maxCredits, require_approval: requireApproval, created_at: createdAt,
  };
}

/** The project's workflows (with their step definitions). */
export async function listProjectWorkflows(
  db: DataStore,
  projectId: number
): Promise<WorkflowRecord[]> {
  const rows = await db.all<WorkflowRow>(
    'SELECT * FROM workflows WHERE project_id = ? ORDER BY id DESC LIMIT ?',
    [projectId, WORKFLOW_LIMITS.runs]
  );
  return rows.map(parseWorkflow);
}

// ---------- runs ----------

async function getRun(db: DataStore, userId: number, runId: number): Promise<WorkflowRunRecord> {
  const row = await db.get<WorkflowRunRecord>('SELECT * FROM workflow_runs WHERE id = ?', [runId]);
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Workflow run not found');
  return row;
}

async function insertStep(db: DataStore, runId: number, step: WorkflowStepRecord): Promise<void> {
  await db.run(
    'INSERT INTO workflow_steps (run_id, idx, tool, status, request, summary, cost_credits, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [runId, step.idx, step.tool, step.status, step.request, step.summary, step.cost_credits, step.created_at]
  );
}

/**
 * The execution loop: a fixed sequence, no model decisions. The first failed
 * step stops the pipeline (a deterministic sequence cannot adapt), and the
 * credit budget stops the run with the overshoot reported.
 */
async function executeWorkflowRun(
  db: DataStore,
  gateway: ModelGateway,
  run: WorkflowRunRecord,
  workflow: WorkflowRecord,
  language: Language
): Promise<WorkflowRunRecord> {
  const lang: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';
  let stepsDone = 0;
  let credits = 0;
  // The summaries this run has actually recorded — the only text a later
  // step's {{steps.N.summary}} reference may pipe (Phase 9, tranche 1).
  const stepSummaries: string[] = [];
  // The honest default: a run that finishes its sequence is "completed";
  // anything that exits the loop early sets its own status and reason.
  let status: WorkflowRunStatus = 'completed';
  let reason = '';

  for (let idx = 0; idx < workflow.steps.length; idx++) {
    const stepDef = workflow.steps[idx];
    const resolvedInput = resolveStepReferences(stepDef.input, stepSummaries);
    // The recorded request is the RESOLVED input — what actually ran.
    const requestJson = trimTo(JSON.stringify({ tool: stepDef.tool, input: resolvedInput }), WORKFLOW_LIMITS.request);
    try {
      const result = await runAgentTool(db, gateway, run.user_id, run.project_id, stepDef.tool, resolvedInput, lang, 'workflow_chat');
      credits += result.cost;
      stepsDone++;
      stepSummaries.push(result.summary);
      await insertStep(db, run.id, {
        idx, tool: stepDef.tool, status: 'ok', request: requestJson,
        summary: result.summary, cost_credits: result.cost, created_at: new Date().toISOString(),
      });
    } catch (err) {
      // A deterministic pipeline cannot adapt: the first failure stops the
      // run, the step is recorded as-is, and later steps are NOT executed.
      const summary = err instanceof HttpError
        ? trimTo(`${err.status}: ${err.message}`, WORKFLOW_LIMITS.summary)
        : trimTo(`crashed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`, WORKFLOW_LIMITS.summary);
      await insertStep(db, run.id, {
        idx, tool: stepDef.tool, status: 'failed', request: requestJson,
        summary, cost_credits: 0, created_at: new Date().toISOString(),
      });
      status = 'failed';
      reason = trimTo(`step ${idx + 1} (${stepDef.tool}) failed: ${summary}`, WORKFLOW_LIMITS.summary);
      break;
    }

    if (credits > workflow.max_credits) {
      status = 'stopped';
      reason = `credit budget exhausted: spent ${credits.toFixed(2)} > cap ${workflow.max_credits}`;
      break;
    }
  }

  const finishedAt = new Date().toISOString();
  await db.run(
    'UPDATE workflow_runs SET status = ?, reason = ?, steps_done = ?, credits_spent = ?, finished_at = ? WHERE id = ?',
    [status, reason, stepsDone, credits, finishedAt, run.id]
  );

  // A completed run stores its transcript as an artifact; failed and stopped
  // runs stay fully visible through their run + step rows (nothing invented).
  if (status === 'completed') {
    const steps = await db.all<WorkflowStepRecord>(
      'SELECT idx, tool, status, request, summary, cost_credits, created_at FROM workflow_steps WHERE run_id = ? ORDER BY idx',
      [run.id]
    );
    const transcript = {
      workflowId: workflow.id,
      workflowName: workflow.name,
      description: workflow.description,
      definitionSteps: workflow.steps,
      steps,
      totals: { stepsDone, credits },
      createdAt: finishedAt,
    };
    const name = trimTo(`تشغيل ${workflow.name}`, WORKFLOW_LIMITS.name);
    const res = await db.insert(
      'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
      [workflow.project_id, 'workflow_run', name, JSON.stringify(transcript)]
    );
    await db.run(
      'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
      [res.id, JSON.stringify(transcript), `${stepsDone} steps · ${credits.toFixed(2)} credits`, run.user_id]
    );
  }

  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    run.user_id, 'workflow.run',
    `workflow ${workflow.id} run ${run.id}: ${status} · ${stepsDone} steps · ${credits.toFixed(2)} credits` +
      (reason ? ` (${reason.slice(0, 120)})` : ''),
  ]);

  return {
    ...run,
    status, reason,
    steps_done: stepsDone,
    credits_spent: credits,
    finished_at: finishedAt,
  };
}

/** Start a run: pending_approval when the workflow demands the gate, else execute. */
export async function startWorkflowRun(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  workflowId: number,
  language: Language = 'ar',
  triggeredBy: string | null = null
): Promise<WorkflowRunRecord> {
  const workflow = await loadWorkflow(db, userId, workflowId);
  const createdAt = new Date().toISOString();
  const res = await db.insert(
    'INSERT INTO workflow_runs (workflow_id, user_id, project_id, status, triggered_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    [workflow.id, userId, workflow.project_id, workflow.require_approval ? 'pending_approval' : 'running', triggeredBy, createdAt]
  );
  const run: WorkflowRunRecord = {
    id: res.id, workflow_id: workflow.id, user_id: userId, project_id: workflow.project_id,
    status: 'pending_approval', reason: '', steps_done: 0, credits_spent: 0, triggered_by: triggeredBy,
    created_at: createdAt, finished_at: null,
  };
  if (workflow.require_approval) return run;
  run.status = 'running';
  return executeWorkflowRun(db, gateway, run, workflow, language);
}

/** Approve a pending run: the execution happens here, synchronously. */
export async function approveWorkflowRun(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  runId: number,
  language: Language = 'ar'
): Promise<WorkflowRunRecord> {
  const run = await getRun(db, userId, runId);
  if (run.status !== 'pending_approval') {
    throw new HttpError(400, `run is "${run.status}", not pending_approval`);
  }
  const workflow = await loadWorkflow(db, userId, run.workflow_id);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'workflow.approve', `workflow ${workflow.id} run ${run.id}: approved by user ${userId}`,
  ]);
  run.status = 'running';
  return executeWorkflowRun(db, gateway, run, workflow, language);
}

/** Reject a pending run: nothing is executed and the record says so. */
export async function rejectWorkflowRun(
  db: DataStore,
  userId: number,
  runId: number
): Promise<WorkflowRunRecord> {
  const run = await getRun(db, userId, runId);
  if (run.status !== 'pending_approval') {
    throw new HttpError(400, `run is "${run.status}", not pending_approval`);
  }
  const finishedAt = new Date().toISOString();
  await db.run("UPDATE workflow_runs SET status = 'rejected', reason = 'rejected by the user before execution', finished_at = ? WHERE id = ?", [finishedAt, run.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'workflow.reject', `workflow run ${run.id}: rejected by user ${userId} — nothing executed`,
  ]);
  return { ...run, status: 'rejected', reason: 'rejected by the user before execution', finished_at: finishedAt };
}

/** One run with its honest step log. */
export async function getWorkflowRun(
  db: DataStore,
  userId: number,
  runId: number
): Promise<{ run: WorkflowRunRecord; steps: WorkflowStepRecord[] }> {
  const run = await getRun(db, userId, runId);
  const steps = await db.all<WorkflowStepRecord>(
    'SELECT idx, tool, status, request, summary, cost_credits, created_at FROM workflow_steps WHERE run_id = ? ORDER BY idx',
    [run.id]
  );
  return { run, steps };
}

/** A workflow's runs (newest first, capped). */
export async function listWorkflowRuns(
  db: DataStore,
  userId: number,
  workflowId: number
): Promise<WorkflowRunRecord[]> {
  const workflow = await loadWorkflow(db, userId, workflowId);
  return db.all<WorkflowRunRecord>(
    'SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY id DESC LIMIT ?',
    [workflow.id, WORKFLOW_LIMITS.runs]
  );
}

/** One workflow with its runs. */
export async function getProjectWorkflow(
  db: DataStore,
  userId: number,
  workflowId: number
): Promise<{ workflow: WorkflowRecord; runs: WorkflowRunRecord[] }> {
  const workflow = await loadWorkflow(db, userId, workflowId);
  const runs = await listWorkflowRuns(db, userId, workflow.id);
  return { workflow, runs };
}
