import { DataStore } from '../store/types.js';
import { HttpError } from '../router.js';
import { ModelGateway } from '../gateway/registry.js';
import type { Language } from '../gateway/types.js';
import { extractJson } from '../gateway/util.js';
import { analyzeRepository } from '../devstudio/analysis.js';
import { generateProjectTests } from '../devstudio/testgen.js';
import { reviewProjectCode } from '../devstudio/review.js';
import { runProjectCode } from '../devstudio/service.js';

/**
 * Agents & Automation, Phase 6 tranche 1: the agent runtime.
 *
 * An agent is a stored definition — a goal, a whitelist of tools it may use,
 * and hard budgets (max steps, max credits) — and a run is the honest
 * execution loop: at each step the model is asked for ONE decision in strict
 * JSON ("run this tool with this input" or "done"), the tool is one of the
 * project's REAL services (repository analysis, test generation, code review,
 * sandboxed code run, plain chat) whose costs are accounted under their own
 * task kinds, and the outcome of every step is recorded as-is — a failed or
 * rejected tool call stays visible and the loop may continue.
 *
 * Honesty policy, in the spirit of the rest of NOVA:
 * - Budgets are ENFORCED, not advisory: exceeding the credit cap or the step
 *   cap stops the run with status "stopped" and a plain reason — a run that
 *   never declared completion is never reported as completed.
 * - A malformed or off-whitelist decision stops the run with status "failed"
 *   and the raw proposal recorded; nothing is retried silently.
 * - The human approval gate: an agent flagged require_approval starts every
 *   run as "pending_approval" and executes nothing until it is explicitly
 *   approved. Rejecting leaves it "rejected" with nothing executed.
 * - Execution is synchronous within the HTTP request that starts or approves
 *   the run — there is no background queue, and no way to cancel mid-run.
 *   Long runs hold the request open; that is stated, not hidden.
 * - The model decides WHICH tool to run; the tools themselves are the same
 *   capped, validated services the Development Studio already exposes — an
 *   agent cannot read secrets, browse, or touch anything outside its project.
 */
export const AGENT_LIMITS = {
  /** Agent display name cap. */
  name: 60,
  /** Goal text cap. */
  goal: 1000,
  /** Maximum whitelisted tools per agent. */
  maxTools: 5,
  /** Step budget range per agent. */
  minSteps: 1,
  maxSteps: 8,
  /** Credit budget cap per agent. */
  maxCredits: 5,
  /** Recorded step summary cap. */
  summary: 600,
  /** Recorded step request cap. */
  request: 400,
  /** Final answer cap. */
  final: 600,
  /** Runs listed per agent. */
  runs: 50,
} as const;

export const AGENT_TOOLS = ['analysis', 'tests', 'review', 'code', 'chat'] as const;
export type AgentTool = (typeof AGENT_TOOLS)[number];

export type AgentRunStatus = 'pending_approval' | 'running' | 'completed' | 'stopped' | 'failed' | 'rejected';

export interface AgentRecord {
  id: number;
  project_id: number;
  user_id: number;
  name: string;
  goal: string;
  tools: AgentTool[];
  max_steps: number;
  max_credits: number;
  require_approval: boolean;
  created_at: string;
}

export interface AgentRunRecord {
  id: number;
  agent_id: number;
  user_id: number;
  project_id: number;
  status: AgentRunStatus;
  final: string;
  reason: string;
  steps_done: number;
  credits_spent: number;
  tokens_in: number;
  tokens_out: number;
  created_at: string;
  finished_at: string | null;
}

export interface AgentStepRecord {
  idx: number;
  tool: string;
  status: 'ok' | 'failed' | 'invalid';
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

// ---------- agent definitions ----------

export interface CreateAgentInput {
  name?: unknown;
  goal?: unknown;
  tools?: unknown;
  maxSteps?: unknown;
  maxCredits?: unknown;
  requireApproval?: unknown;
}

/** Validate a tool whitelist against the catalog (deduped, order preserved). */
export function normalizeAgentTools(raw: unknown): AgentTool[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, 'tools are required — pick at least one of: analysis, tests, review, code, chat');
  }
  const seen = new Set<string>();
  const tools: AgentTool[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !(AGENT_TOOLS as readonly string[]).includes(item)) {
      throw new HttpError(400, `unknown tool "${String(item)}" — allowed: analysis, tests, review, code, chat`);
    }
    if (seen.has(item)) continue;
    seen.add(item);
    tools.push(item as AgentTool);
  }
  if (tools.length > AGENT_LIMITS.maxTools) {
    throw new HttpError(400, `at most ${AGENT_LIMITS.maxTools} tools per agent`);
  }
  return tools;
}

export async function createAgent(
  db: DataStore,
  userId: number,
  projectId: number,
  input: CreateAgentInput
): Promise<AgentRecord> {
  const name = trimTo(asString(input.name) ?? '', AGENT_LIMITS.name);
  if (!name) throw new HttpError(400, 'name is required');
  const goal = trimTo(asString(input.goal) ?? '', AGENT_LIMITS.goal);
  if (!goal) throw new HttpError(400, 'goal is required');

  let maxSteps: number = AGENT_LIMITS.maxSteps;
  if (input.maxSteps !== undefined && input.maxSteps !== null) {
    if (typeof input.maxSteps !== 'number' || !Number.isInteger(input.maxSteps)) {
      throw new HttpError(400, 'maxSteps must be an integer');
    }
    if (input.maxSteps < AGENT_LIMITS.minSteps || input.maxSteps > AGENT_LIMITS.maxSteps) {
      throw new HttpError(400, `maxSteps must be between ${AGENT_LIMITS.minSteps} and ${AGENT_LIMITS.maxSteps}`);
    }
    maxSteps = input.maxSteps;
  }

  let maxCredits = 1;
  if (input.maxCredits !== undefined && input.maxCredits !== null) {
    if (typeof input.maxCredits !== 'number' || !Number.isFinite(input.maxCredits) || input.maxCredits < 0) {
      throw new HttpError(400, 'maxCredits must be a non-negative number');
    }
    if (input.maxCredits > AGENT_LIMITS.maxCredits) {
      throw new HttpError(400, `maxCredits must be at most ${AGENT_LIMITS.maxCredits}`);
    }
    maxCredits = input.maxCredits;
  }

  let requireApproval = false;
  if (input.requireApproval !== undefined && input.requireApproval !== null) {
    if (typeof input.requireApproval !== 'boolean') throw new HttpError(400, 'requireApproval must be a boolean');
    requireApproval = input.requireApproval;
  }

  const tools = normalizeAgentTools(input.tools);
  const createdAt = new Date().toISOString();
  const res = await db.insert(
    'INSERT INTO agents (project_id, user_id, name, goal, tools, max_steps, max_credits, require_approval, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, goal, JSON.stringify(tools), maxSteps, maxCredits, requireApproval ? 1 : 0, createdAt]
  );
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'agent.create', `project ${projectId}: "${name}" · tools ${tools.join('+')} · ≤${maxSteps} steps · ≤${maxCredits} credits${requireApproval ? ' · approval required' : ''}`,
  ]);
  return {
    id: res.id, project_id: projectId, user_id: userId, name, goal, tools,
    max_steps: maxSteps, max_credits: maxCredits, require_approval: requireApproval,
    created_at: createdAt,
  };
}

async function loadAgent(db: DataStore, userId: number, agentId: number): Promise<AgentRecord> {
  const row = await db.get<{ id: number; project_id: number; user_id: number; name: string; goal: string; tools: string; max_steps: number; max_credits: number; require_approval: number; created_at: string }>(
    'SELECT * FROM agents WHERE id = ?', [agentId]
  );
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Agent not found');
  let tools: AgentTool[] = [];
  try { tools = JSON.parse(row.tools) as AgentTool[]; } catch { tools = []; }
  return {
    id: row.id, project_id: row.project_id, user_id: row.user_id, name: row.name, goal: row.goal,
    tools, max_steps: row.max_steps, max_credits: row.max_credits,
    require_approval: row.require_approval === 1, created_at: row.created_at,
  };
}

export async function listProjectAgents(db: DataStore, projectId: number): Promise<Array<Omit<AgentRecord, 'goal' | 'tools'> & { tools: AgentTool[] }>> {
  const rows = await db.all<{ id: number; project_id: number; user_id: number; name: string; tools: string; max_steps: number; max_credits: number; require_approval: number; created_at: string }>(
    'SELECT id, project_id, user_id, name, tools, max_steps, max_credits, require_approval, created_at FROM agents WHERE project_id = ? ORDER BY id DESC',
    [projectId]
  );
  return rows.map((row) => ({
    id: row.id, project_id: row.project_id, user_id: row.user_id, name: row.name,
    tools: JSON.parse(row.tools) as AgentTool[], max_steps: row.max_steps, max_credits: row.max_credits,
    require_approval: row.require_approval === 1, created_at: row.created_at,
  }));
}

// ---------- the step decision (strict JSON) ----------

export type StepDecision =
  | { kind: 'tool'; tool: AgentTool; input: Record<string, unknown> }
  | { kind: 'done'; final: string }
  | { kind: 'invalid'; reason: string };

/** Validate the model's step proposal against the agent's whitelist. */
export function validateStepDecision(raw: unknown, allowedTools: AgentTool[]): StepDecision {
  const obj = asRecord(raw);
  if (!obj) return { kind: 'invalid', reason: 'the answer is not a JSON object' };
  const action = trimTo(asString(obj.action) ?? '', 20);
  if (action === 'done') {
    const final = trimTo(asString(obj.final) ?? asString(obj.note) ?? '', AGENT_LIMITS.final);
    return { kind: 'done', final };
  }
  if (action === 'tool') {
    const tool = trimTo(asString(obj.tool) ?? '', 20);
    if (!(AGENT_TOOLS as readonly string[]).includes(tool)) {
      return { kind: 'invalid', reason: `unknown tool "${tool}"` };
    }
    if (!allowedTools.includes(tool as AgentTool)) {
      return { kind: 'invalid', reason: `tool "${tool}" is not in this agent's allowed tools` };
    }
    const input = asRecord(obj.input) ?? {};
    return { kind: 'tool', tool: tool as AgentTool, input };
  }
  return { kind: 'invalid', reason: `unknown action "${action}"` };
}

/** The strict JSON step prompt (Arabic or English) with the honest history. */
export function buildStepPrompt(
  agent: AgentRecord,
  history: Array<{ idx: number; tool: string; status: string; summary: string; cost: number }>,
  spent: number,
  language: 'ar' | 'en'
): string {
  const catalog = agent.tools.map((tool) => {
    switch (tool) {
      case 'analysis': return 'analysis{focus?}';
      case 'tests': return 'tests{target?,focus?}';
      case 'review': return 'review{target?,perspective?,focus?}';
      case 'code': return 'code{code,timeoutMs?}';
      case 'chat': return 'chat{message}';
    }
  }).join(' | ');
  const historyText = history.length
    ? history.map((h) => `${h.idx}: ${h.tool} → ${h.status}${h.summary ? ` — ${h.summary}` : ''} (${h.cost} credits)`).join('\n')
    : '(no steps yet)';
  if (language === 'en') {
    return [
      `You are a software agent working on the project. Your goal: ${agent.goal}`,
      `Tools you may call (the only ones this agent is allowed): ${catalog}`,
      `Steps executed so far (honest record):`,
      historyText,
      `Budget: ${spent.toFixed(2)} of at most ${agent.max_credits} credits spent; at most ${agent.max_steps} steps in total.`,
      'Decide the NEXT single action. Reply with valid JSON only, exactly one of:',
      '{"action":"tool","tool":"<name>","input":{...}}',
      '{"action":"done","final":"<final answer to the goal, at most 600 characters>"}',
      'If the goal is reached, or the honest record shows the tools cannot help further, choose done and say so plainly.',
    ].join('\n');
  }
  return [
    `أنت وكيل برمجيات يعمل على المشروع. هدفك: ${agent.goal}`,
    `الأدوات التي يمكنك استدعاءها (وحدها المسماحة لهذا الوكيل): ${catalog}`,
    'الخطوات المنفَّذة حتى الآن (سجل صادق):',
    historyText,
    `الميزانية: أُنفق ${spent.toFixed(2)} من ${agent.max_credits} رصيد كحد أقصى، وبحد أقصى ${agent.max_steps} خطوة.`,
    'قرر الإجراء التالي الواحد. أجب بـ JSON صالح فقط، بإحدى صيغتين بالضبط:',
    '{"action":"tool","tool":"<اسم>","input":{...}}',
    '{"action":"done","final":"<الجواب النهائي للهدف، 600 حرف كحد أقصى>"}',
    'إن تحقق الهدف، أو أظهر السجل الصادق أن الأدوات لا تنفع أكثر، فاختر done وقل ذلك صراحة.',
  ].join('\n');
}

// ---------- tool execution (the project's real services) ----------

export async function runAgentTool(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  projectId: number,
  tool: AgentTool,
  input: Record<string, unknown>,
  language: Language,
  chatUsageKind: 'agent_chat' | 'workflow_chat' = 'agent_chat'
): Promise<{ summary: string; cost: number }> {
  const lang: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';
  switch (tool) {
    case 'analysis': {
      const report = await analyzeRepository(db, gateway, userId, projectId, { focus: input.focus }, lang);
      return { summary: trimTo(`analysis: ${report.analysis.summary}`, AGENT_LIMITS.summary), cost: report.completion.costCredits };
    }
    case 'tests': {
      const report = await generateProjectTests(db, gateway, userId, projectId, { target: input.target, focus: input.focus }, lang);
      return {
        summary: trimTo(`tests: ${report.execution.casesOk}/${report.execution.casesRun} cases ok`, AGENT_LIMITS.summary),
        cost: report.completion.costCredits,
      };
    }
    case 'review': {
      const report = await reviewProjectCode(db, gateway, userId, projectId, { target: input.target, perspective: input.perspective, focus: input.focus }, lang);
      return {
        summary: trimTo(`review: ${report.review.verdict} · ${report.review.findings.length} findings`, AGENT_LIMITS.summary),
        cost: report.completion.costCredits,
      };
    }
    case 'code': {
      const report = await runProjectCode(db, userId, projectId, { code: input.code, timeoutMs: input.timeoutMs });
      return {
        summary: trimTo(`code: ${report.ok ? 'ran' : 'failed'} in ${report.durationMs}ms${report.result !== null ? ` → ${report.result}` : ''}`, AGENT_LIMITS.summary),
        cost: 0,
      };
    }
    case 'chat': {
      const message = trimTo(asString(input.message) ?? '', AGENT_LIMITS.goal);
      if (!message) throw new HttpError(400, 'chat tool requires a message');
      const completion = await gateway.complete({
        messages: [{ role: 'user', content: message }],
        taskKind: 'writing',
        language: lang,
        maxTokens: 800,
      });
      await db.run(
        'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [userId, completion.provider, completion.model, chatUsageKind, completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
      );
      return { summary: trimTo(`chat: ${completion.text}`, AGENT_LIMITS.summary), cost: completion.costCredits };
    }
  }
}

// ---------- runs ----------

async function getRun(db: DataStore, userId: number, runId: number): Promise<AgentRunRecord> {
  const row = await db.get<AgentRunRecord>('SELECT * FROM agent_runs WHERE id = ?', [runId]);
  if (!row || row.user_id !== userId) throw new HttpError(404, 'Agent run not found');
  return row;
}

async function insertStep(
  db: DataStore,
  runId: number,
  step: AgentStepRecord
): Promise<void> {
  await db.run(
    'INSERT INTO agent_steps (run_id, idx, tool, status, request, summary, cost_credits, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [runId, step.idx, step.tool, step.status, step.request, step.summary, step.cost_credits, step.created_at]
  );
}

interface RunTotals {
  stepsDone: number;
  credits: number;
  tokensIn: number;
  tokensOut: number;
}

/** The execution loop: enforced budgets, honest records, synchronous. */
async function executeRun(
  db: DataStore,
  gateway: ModelGateway,
  run: AgentRunRecord,
  agent: AgentRecord,
  language: Language
): Promise<AgentRunRecord> {
  const lang: 'ar' | 'en' = language === 'en' ? 'en' : 'ar';
  const totals: RunTotals = { stepsDone: 0, credits: 0, tokensIn: 0, tokensOut: 0 };
  const history: Array<{ idx: number; tool: string; status: string; summary: string; cost: number }> = [];
  // The honest default: a run that never declares completion is "stopped",
  // never "completed" — a natural loop exit leaves these values as-is.
  let status: AgentRunStatus = 'stopped';
  let final = '';
  let reason = 'step budget exhausted — the agent did not declare completion';

  for (let idx = 0; idx < agent.max_steps; idx++) {
    const prompt = buildStepPrompt(agent, history, totals.credits, lang);
    let decision: StepDecision;
    try {
      const completion = await gateway.complete({
        messages: [{ role: 'user', content: prompt }],
        taskKind: 'planning',
        language: lang,
        responseFormat: 'json',
        maxTokens: 500,
      });
      totals.credits += completion.costCredits;
      totals.tokensIn += completion.tokensIn;
      totals.tokensOut += completion.tokensOut;
      await db.run(
        'INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [run.user_id, completion.provider, completion.model, 'agent_step', completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
      );
      decision = validateStepDecision(extractJson(completion.text), agent.tools);
    } catch (err) {
      // An orchestration call that cannot be made (or cannot be parsed into a
      // decision) fails the run honestly — nothing is retried silently.
      status = 'failed';
      reason = `orchestration call failed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`;
      break;
    }

    if (decision.kind === 'invalid') {
      await insertStep(db, run.id, {
        idx, tool: '(invalid)', status: 'invalid',
        // The honest record of an invalid proposal is the reason itself.
        request: trimTo(JSON.stringify({ kind: 'invalid', reason: decision.reason }), AGENT_LIMITS.request),
        summary: trimTo(decision.reason, AGENT_LIMITS.summary),
        cost_credits: 0, created_at: new Date().toISOString(),
      });
      status = 'failed';
      reason = trimTo(`invalid step proposal: ${decision.reason}`, AGENT_LIMITS.summary);
      break;
    }

    if (decision.kind === 'done') {
      final = decision.final;
      status = 'completed';
      reason = '';
      break;
    }

    // A tool action: execute one of the project's real services.
    totals.stepsDone++;
    const requestJson = trimTo(JSON.stringify({ tool: decision.tool, input: decision.input }), AGENT_LIMITS.request);
    try {
      const result = await runAgentTool(db, gateway, run.user_id, agent.project_id, decision.tool, decision.input, lang);
      totals.credits += result.cost;
      const step: AgentStepRecord = {
        idx, tool: decision.tool, status: 'ok', request: requestJson,
        summary: result.summary, cost_credits: result.cost, created_at: new Date().toISOString(),
      };
      await insertStep(db, run.id, step);
      history.push({ idx, tool: decision.tool, status: 'ok', summary: result.summary, cost: result.cost });
    } catch (err) {
      if (err instanceof HttpError) {
        // A failed tool call stays visible and the loop continues — the model
        // sees the failure and can adjust or declare done.
        const step: AgentStepRecord = {
          idx, tool: decision.tool, status: 'failed', request: requestJson,
          summary: trimTo(`${err.status}: ${err.message}`, AGENT_LIMITS.summary),
          cost_credits: 0, created_at: new Date().toISOString(),
        };
        await insertStep(db, run.id, step);
        history.push({ idx, tool: decision.tool, status: 'failed', summary: step.summary, cost: 0 });
      } else {
        status = 'failed';
        reason = trimTo(`tool "${decision.tool}" crashed: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`, AGENT_LIMITS.summary);
        break;
      }
    }

    if (totals.credits > agent.max_credits) {
      status = 'stopped';
      reason = `credit budget exhausted: spent ${totals.credits.toFixed(2)} > cap ${agent.max_credits}`;
      break;
    }
  }

  if (status === 'completed' && final === '') {
    // Defensive: a completed run must carry a final answer.
    status = 'stopped';
    reason = 'the agent declared completion without a final answer';
  }

  const finishedAt = new Date().toISOString();
  await db.run(
    'UPDATE agent_runs SET status = ?, final = ?, reason = ?, steps_done = ?, credits_spent = ?, tokens_in = ?, tokens_out = ?, finished_at = ? WHERE id = ?',
    [status, final, reason, totals.stepsDone, totals.credits, totals.tokensIn, totals.tokensOut, finishedAt, run.id]
  );

  // A completed run stores its transcript as an artifact; failed and stopped
  // runs stay fully visible through their run + step rows (nothing invented).
  if (status === 'completed') {
    const steps = await db.all<AgentStepRecord>(
      'SELECT idx, tool, status, request, summary, cost_credits, created_at FROM agent_steps WHERE run_id = ? ORDER BY idx',
      [run.id]
    );
    const transcript = {
      agentId: agent.id,
      agentName: agent.name,
      goal: agent.goal,
      final,
      steps,
      totals: { stepsDone: totals.stepsDone, credits: totals.credits, tokensIn: totals.tokensIn, tokensOut: totals.tokensOut },
      createdAt: finishedAt,
    };
    const name = trimTo(`تشغيل ${agent.name}`, AGENT_LIMITS.name);
    const res = await db.insert(
      'INSERT INTO artifacts (project_id, conversation_id, kind, name, content, version) VALUES (?, NULL, ?, ?, ?, 1)',
      [agent.project_id, 'agent_run', name, JSON.stringify(transcript)]
    );
    await db.run(
      'INSERT INTO artifact_versions (artifact_id, version, content, note, created_by) VALUES (?, 1, ?, ?, ?)',
      [res.id, JSON.stringify(transcript), `${final ? final.slice(0, 60) : 'done'} · ${totals.stepsDone} steps · ${totals.credits.toFixed(2)} credits`, run.user_id]
    );
  }

  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    run.user_id, 'agent.run',
    `agent ${agent.id} run ${run.id}: ${status} · ${totals.stepsDone} steps · ${totals.credits.toFixed(2)} credits` +
      (reason ? ` (${reason.slice(0, 120)})` : ''),
  ]);

  return {
    ...run,
    status, final, reason,
    steps_done: totals.stepsDone,
    credits_spent: totals.credits,
    tokens_in: totals.tokensIn,
    tokens_out: totals.tokensOut,
    finished_at: finishedAt,
  };
}

/** Start a run: pending_approval when the agent demands the gate, else execute. */
export async function startAgentRun(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  agentId: number,
  language: Language = 'ar'
): Promise<AgentRunRecord> {
  const agent = await loadAgent(db, userId, agentId);
  const createdAt = new Date().toISOString();
  const res = await db.insert(
    'INSERT INTO agent_runs (agent_id, user_id, project_id, status, created_at) VALUES (?, ?, ?, ?, ?)',
    [agent.id, userId, agent.project_id, agent.require_approval ? 'pending_approval' : 'running', createdAt]
  );
  const run: AgentRunRecord = {
    id: res.id, agent_id: agent.id, user_id: userId, project_id: agent.project_id,
    status: 'pending_approval', final: '', reason: '', steps_done: 0,
    credits_spent: 0, tokens_in: 0, tokens_out: 0, created_at: createdAt, finished_at: null,
  };
  if (agent.require_approval) return run;
  run.status = 'running';
  return executeRun(db, gateway, run, agent, language);
}

/** Approve a pending run: the execution happens here, synchronously. */
export async function approveAgentRun(
  db: DataStore,
  gateway: ModelGateway,
  userId: number,
  runId: number,
  language: Language = 'ar'
): Promise<AgentRunRecord> {
  const run = await getRun(db, userId, runId);
  if (run.status !== 'pending_approval') {
    throw new HttpError(400, `run is "${run.status}", not pending_approval`);
  }
  const agent = await loadAgent(db, userId, run.agent_id);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'agent.approve', `agent ${agent.id} run ${run.id}: approved by user ${userId}`,
  ]);
  run.status = 'running';
  return executeRun(db, gateway, run, agent, language);
}

/** Reject a pending run: nothing is executed and the record says so. */
export async function rejectAgentRun(db: DataStore, userId: number, runId: number): Promise<AgentRunRecord> {
  const run = await getRun(db, userId, runId);
  if (run.status !== 'pending_approval') {
    throw new HttpError(400, `run is "${run.status}", not pending_approval`);
  }
  const finishedAt = new Date().toISOString();
  await db.run("UPDATE agent_runs SET status = 'rejected', reason = 'rejected by the user before execution', finished_at = ? WHERE id = ?", [finishedAt, run.id]);
  await db.run('INSERT INTO audit_log (user_id, action, detail) VALUES (?, ?, ?)', [
    userId, 'agent.reject', `agent run ${run.id}: rejected by user ${userId} — nothing executed`,
  ]);
  return { ...run, status: 'rejected', reason: 'rejected by the user before execution', finished_at: finishedAt };
}

/** One run with its honest step log. */
export async function getAgentRun(db: DataStore, userId: number, runId: number): Promise<{ run: AgentRunRecord; steps: AgentStepRecord[] }> {
  const run = await getRun(db, userId, runId);
  const steps = await db.all<AgentStepRecord>(
    'SELECT idx, tool, status, request, summary, cost_credits, created_at FROM agent_steps WHERE run_id = ? ORDER BY idx',
    [run.id]
  );
  return { run, steps };
}

/** An agent's runs (newest first, capped). */
export async function listAgentRuns(db: DataStore, userId: number, agentId: number): Promise<AgentRunRecord[]> {
  const agent = await loadAgent(db, userId, agentId);
  return db.all<AgentRunRecord>(
    'SELECT * FROM agent_runs WHERE agent_id = ? ORDER BY id DESC LIMIT ?',
    [agent.id, AGENT_LIMITS.runs]
  );
}

/** One agent with its runs. */
export async function getProjectAgent(
  db: DataStore,
  userId: number,
  agentId: number
): Promise<{ agent: AgentRecord; runs: AgentRunRecord[] }> {
  const agent = await loadAgent(db, userId, agentId);
  const runs = await listAgentRuns(db, userId, agent.id);
  return { agent, runs };
}
