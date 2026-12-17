import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDatabase } from '../src/db.js';
import { registerUser } from '../src/auth.js';
import { MIGRATIONS, migrationStatus } from '../src/store/migrations.js';
import { ModelGateway } from '../src/gateway/registry.js';
import type { DataStore } from '../src/store/types.js';
import type { CompletionRequest, CompletionResult, ModelInfo } from '../src/gateway/types.js';
import { HttpError } from '../src/router.js';
import {
  AGENT_LIMITS, AGENT_TOOLS, createAgent, listProjectAgents, getProjectAgent,
  startAgentRun, approveAgentRun, rejectAgentRun, getAgentRun, listAgentRuns,
  validateStepDecision, buildStepPrompt, normalizeAgentTools,
} from '../src/agents/runtime.js';

/**
 * Agents & Automation, tranche 1: the agent runtime (Phase 6).
 *
 * Coverage: agent-definition validation (name, goal, the tool whitelist, the
 * step/credit ranges, the approval flag), the strict JSON step decision
 * (valid tool / done / unknown tool / off-whitelist tool / non-object), the
 * step prompt in both languages with the honest history, and the run loop
 * with stubbed model + tools: real service invocation with real accounting,
 * enforced budgets (a run that never declares completion is "stopped", never
 * "completed"), the human approval gate (nothing executes before approval;
 * rejection executes nothing), failed tool calls staying visible while the
 * loop continues, and invalid proposals failing the run with the reason
 * recorded — plus one HTTP deployment test. No live provider is exercised.
 */

let tmpCounter = 0;
function freshDb(): DataStore {
  const dir = mkdtempSync(join(tmpdir(), 'nova-agents-' + (tmpCounter++) + '-'));
  return openDatabase(join(dir, 'nova.db'));
}

async function seededProject(db: DataStore, email: string): Promise<{ userId: number; projectId: number }> {
  const user = await registerUser(db, email, 'password123', 'منسّق');
  const res = await db.insert('INSERT INTO projects (user_id, name) VALUES (?, ?)', [user.id, 'مشروع وكلاء']);
  return { userId: user.id, projectId: res.id };
}

async function insertFile(db: DataStore, projectId: number, userId: number, name: string, text: string): Promise<void> {
  await db.run(
    'INSERT INTO files (project_id, user_id, name, mime, size, content_text) VALUES (?, ?, ?, ?, ?, ?)',
    [projectId, userId, name, 'text/plain', text.length, text]
  );
}

function okCompletion(text: string, cost = 0.08): CompletionResult {
  return { text, provider: 'stub', model: 'stub-agent-model', tokensIn: 100, tokensOut: 200, costCredits: cost, latencyMs: 4 };
}

/** A stub model that answers planning calls from a script and tools honestly. */
function scriptedGateway(script: CompletionResult[]): ModelGateway {
  let planningCall = 0;
  const model: ModelInfo = {
    id: 'stub-agent-model',
    displayName: 'Stub agent model',
    capabilities: ['analysis', 'planning', 'writing'],
    quality: 8,
    speed: 8,
    costPer1kIn: 0.1,
    costPer1kOut: 0.2,
    languages: ['ar', 'en', 'other'],
    isEnabled: () => true,
    complete: async (req: CompletionRequest): Promise<CompletionResult> => {
      if (req.taskKind === 'planning') {
        const step = script[Math.min(planningCall, script.length - 1)];
        planningCall++;
        return step;
      }
      return okCompletion('{"summary":"جواب التحليل","findings":[],"suggestions":[]}');
    },
  };
  const gateway = new ModelGateway({ maxRetries: 0, sleep: async () => {} });
  gateway.register(model);
  return gateway;
}

const DONE = okCompletion('{"action":"done","final":"الهدف تحقق"}');
const TOOL_ANALYSIS = okCompletion('{"action":"tool","tool":"analysis","input":{"focus":"الجمع"}}');

// ---------- definitions ----------

test('agent definitions validate honestly: name, goal, whitelist, budgets, approval flag', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-def@nova.test');

  await assert.rejects(() => createAgent(db, userId, projectId, { goal: 'هدف', tools: ['chat'] }), /name is required/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', tools: ['chat'] }), /goal is required/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: [] }), /tools are required/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['browse'] }), /unknown tool "browse"/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], maxSteps: 0 }), /maxSteps must be between/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], maxSteps: AGENT_LIMITS.maxSteps + 1 }), /maxSteps must be between/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], maxCredits: -1 }), /non-negative/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], maxCredits: AGENT_LIMITS.maxCredits + 1 }), /at most 5/);
  await assert.rejects(() => createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], requireApproval: 'yes' }), /requireApproval must be a boolean/);

  const agent = await createAgent(db, userId, projectId, {
    name: 'وكيل الجودة', goal: 'راجع مستودع المشروع ثم لخّصه', tools: ['review', 'chat', 'review'], maxSteps: 3, maxCredits: 2, requireApproval: true,
  });
  assert.deepEqual(agent.tools, ['review', 'chat'], 'the whitelist dedupes and preserves order');
  assert.equal(agent.require_approval, true);

  const listed = await listProjectAgents(db, projectId);
  assert.equal(listed.length, 1);
  assert.deepEqual(listed[0].tools, ['review', 'chat']);
  const detail = await getProjectAgent(db, userId, agent.id);
  assert.equal(detail.agent.goal, 'راجع مستودع المشروع ثم لخّصه');

  const audit = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'agent.create'");
  assert.equal(audit.length, 1);
  assert.ok(audit[0].detail.includes('approval required'));

  await assert.rejects(
    () => getProjectAgent(db, userId + 999, agent.id),
    (err: unknown) => err instanceof HttpError && err.status === 404,
    'another user cannot even see the agent'
  );
  assert.deepEqual(normalizeAgentTools(['analysis', 'analysis']), ['analysis']);
});

// ---------- step decision & prompt ----------

test('step decisions validate strictly: tool, done, unknown, off-whitelist, non-object', () => {
  const allowed: Array<(typeof AGENT_TOOLS)[number]> = ['analysis', 'chat'];
  const tool = validateStepDecision({ action: 'tool', tool: 'analysis', input: { focus: 'x' } }, allowed);
  assert.equal(tool.kind, 'tool');
  assert.deepEqual(tool.kind === 'tool' ? tool.input : {}, { focus: 'x' });

  const done = validateStepDecision({ action: 'done', final: 'انتهى' }, allowed);
  assert.equal(done.kind, 'done');
  assert.equal(done.kind === 'done' ? done.final : '', 'انتهى');

  const offWhitelist = validateStepDecision({ action: 'tool', tool: 'review', input: {} }, allowed);
  assert.equal(offWhitelist.kind, 'invalid');
  assert.ok(offWhitelist.kind === 'invalid' && offWhitelist.reason.includes("not in this agent's allowed tools"));

  const unknown = validateStepDecision({ action: 'tool', tool: 'browse', input: {} }, allowed);
  assert.equal(unknown.kind, 'invalid');
  assert.ok(unknown.kind === 'invalid' && unknown.reason.includes('unknown tool'));

  const badAction = validateStepDecision({ action: 'maybe' }, allowed);
  assert.equal(badAction.kind, 'invalid');
  assert.equal(validateStepDecision('nope', allowed).kind, 'invalid');
  // A missing input degrades to an empty object, not an error.
  const noInput = validateStepDecision({ action: 'tool', tool: 'chat' }, allowed);
  assert.equal(noInput.kind, 'tool');
});

test('the step prompt carries the goal, the whitelist, the honest history and the budget, in both languages', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-prompt@nova.test');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل', goal: 'حلّل ثم لخّص', tools: ['analysis', 'chat'], maxSteps: 4, maxCredits: 2 });
  const history = [{ idx: 0, tool: 'analysis', status: 'ok', summary: 'analysis: جواب التحليل', cost: 0.08 }];
  const ar = buildStepPrompt(agent, history, 0.08, 'ar');
  assert.ok(ar.includes('حلّل ثم لخّص'));
  assert.ok(ar.includes('analysis{focus?}') && ar.includes('chat{message}'), 'only the whitelist rides the prompt');
  assert.ok(!ar.includes('review{'), 'off-whitelist tools are not offered');
  assert.ok(ar.includes('analysis: جواب التحليل'), 'the honest history rides the prompt');
  assert.ok(ar.includes('"action":"tool"') && ar.includes('"action":"done"'));
  const en = buildStepPrompt(agent, [], 0, 'en');
  assert.ok(en.includes('Your goal') || en.includes('goal:'), 'the English prompt is really English');
  assert.ok(en.includes('(no steps yet)'));
});

// ---------- the run loop ----------

test('a run executes real tools with real accounting, then completes with a final answer', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-run@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'export function calc(a: number, b: number) { return a + b; }');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل تحليل', goal: 'حلّل المستودع', tools: ['analysis'], maxSteps: 4, maxCredits: 2 });
  const gateway = scriptedGateway([TOOL_ANALYSIS, DONE]);

  const run = await startAgentRun(db, gateway, userId, agent.id);
  assert.equal(run.status, 'completed', 'no approval flag → executes immediately');
  assert.equal(run.final, 'الهدف تحقق');
  assert.equal(run.steps_done, 1);
  assert.ok(run.credits_spent > 0, 'real credits were spent and reported');

  const detail = await getAgentRun(db, userId, run.id);
  assert.equal(detail.steps.length, 1);
  assert.equal(detail.steps[0].tool, 'analysis');
  assert.equal(detail.steps[0].status, 'ok');
  assert.ok(detail.steps[0].summary.startsWith('analysis:'));

  // The analysis service ran for real: its own artifact and accounting exist.
  const analyses = await db.all<{ kind: string }>("SELECT kind FROM artifacts WHERE kind = 'analysis'");
  assert.equal(analyses.length, 1);
  const usageKinds = await db.all<{ task_kind: string }>('SELECT task_kind FROM usage_events ORDER BY id');
  assert.deepEqual(usageKinds.map((u) => u.task_kind), ['agent_step', 'repository_analysis', 'agent_step'],
    'the planning calls and the real tool are each accounted under their own kind');

  const audit = await db.all<{ action: string; detail: string }>("SELECT action, detail FROM audit_log WHERE action = 'agent.run'");
  assert.equal(audit.length, 1);
  assert.ok(audit[0].detail.includes('completed'));

  // A completed run stores its transcript as an agent_run artifact.
  const transcripts = await db.all<{ kind: string; content: string }>("SELECT kind, content FROM artifacts WHERE kind = 'agent_run'");
  assert.equal(transcripts.length, 1);
  const transcript = JSON.parse(transcripts[0].content) as { final: string; steps: unknown[] };
  assert.equal(transcript.final, 'الهدف تحقق');
  assert.equal(transcript.steps.length, 1);
});

test('the step budget is enforced: a run that never declares completion is stopped, never completed', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-steps@nova.test');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل دوّار', goal: 'لا يتوقف', tools: ['chat'], maxSteps: 2, maxCredits: 2 });
  const gateway = scriptedGateway([TOOL_ANALYSIS]); // proposes a tool every time — but analysis is not whitelisted!
  // Give it a whitelisted proposal instead: chat, forever.
  const gatewayChat = scriptedGateway([okCompletion('{"action":"tool","tool":"chat","input":{"message":"سؤال"}}')]);

  const run = await startAgentRun(db, gatewayChat, userId, agent.id);
  assert.equal(run.status, 'stopped', 'the loop hit the step cap without a done decision');
  assert.ok(run.reason.includes('step budget exhausted'));
  assert.equal(run.steps_done, 2);
  assert.equal(run.finished_at !== null, true);
  // No agent_run artifact for a stopped run — the run + steps rows tell the truth.
  const transcripts = await db.all<{ kind: string }>("SELECT kind FROM artifacts WHERE kind = 'agent_run'");
  assert.equal(transcripts.length, 0);

  // The unused gateway above stays honest too: an off-whitelist proposal fails the run.
  const strict = await createAgent(db, userId, projectId, { name: 'وكيل صارم', goal: 'دقة', tools: ['chat'], maxSteps: 3, maxCredits: 2 });
  const failed = await startAgentRun(db, gateway, userId, strict.id);
  assert.equal(failed.status, 'failed');
  assert.ok(failed.reason.includes("not in this agent's allowed tools"));
  const failedDetail = await getAgentRun(db, userId, failed.id);
  assert.equal(failedDetail.steps[0].status, 'invalid');
  assert.equal(failedDetail.steps[0].tool, '(invalid)');
});

test('the credit budget is enforced and reported with the exact overshoot', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-credits@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'export function calc(a: number, b: number) { return a + b; }');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل مقتصد', goal: 'حلّل', tools: ['analysis'], maxSteps: 4, maxCredits: 0.1 });
  const gateway = scriptedGateway([TOOL_ANALYSIS, DONE]); // planning 0.08 + analysis 0.08 = 0.16 > 0.1

  const run = await startAgentRun(db, gateway, userId, agent.id);
  assert.equal(run.status, 'stopped');
  assert.ok(run.reason.includes('credit budget exhausted'), run.reason);
  assert.ok(run.credits_spent > agent.max_credits, 'the overshoot is reported, not hidden');
  const detail = await getAgentRun(db, userId, run.id);
  assert.equal(detail.steps.length, 1);
  assert.ok(detail.steps[0].summary.startsWith('analysis:'), 'the tool itself ran and is recorded');
});

test('the human approval gate: nothing executes before approval, and rejection executes nothing', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-gate@nova.test');
  await insertFile(db, projectId, userId, 'calc.ts', 'export function calc(a: number, b: number) { return a + b; }');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل محتاط', goal: 'حلّل', tools: ['analysis'], maxSteps: 4, maxCredits: 2, requireApproval: true });
  const gateway = scriptedGateway([TOOL_ANALYSIS, DONE]);

  const pending = await startAgentRun(db, gateway, userId, agent.id);
  assert.equal(pending.status, 'pending_approval');
  assert.equal(pending.steps_done, 0);
  const before = await db.all<{ task_kind: string }>('SELECT task_kind FROM usage_events');
  assert.equal(before.length, 0, 'nothing executed before approval — not even a planning call');

  // Approving twice is refused; the second call sees a non-pending status.
  const approved = await approveAgentRun(db, gateway, userId, pending.id);
  assert.equal(approved.status, 'completed');
  assert.equal(approved.final, 'الهدف تحقق');
  await assert.rejects(() => approveAgentRun(db, gateway, userId, pending.id), /not pending_approval/);

  const approveAudit = await db.all<{ action: string }>("SELECT action FROM audit_log WHERE action = 'agent.approve'");
  assert.equal(approveAudit.length, 1);

  // Rejection leaves the run untouched and honest.
  const pending2 = await startAgentRun(db, gateway, userId, agent.id);
  const rejected = await rejectAgentRun(db, userId, pending2.id);
  assert.equal(rejected.status, 'rejected');
  assert.ok(rejected.reason.includes('rejected by the user'));
  const runs = await listAgentRuns(db, userId, agent.id);
  assert.equal(runs.length, 2);
  const rejectedDetail = await getAgentRun(db, userId, rejected.id);
  assert.deepEqual(rejectedDetail.steps, [], 'a rejected run executed nothing');
});

test('a failed tool call stays visible and the loop continues to completion', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-fail@nova.test');
  // No files: the analysis service will refuse honestly with a 400.
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل مصمم', goal: 'حلّل', tools: ['analysis'], maxSteps: 4, maxCredits: 2 });
  const gateway = scriptedGateway([
    TOOL_ANALYSIS,
    TOOL_ANALYSIS, // the model tries again after seeing the failure
    DONE,
  ]);

  const run = await startAgentRun(db, gateway, userId, agent.id);
  assert.equal(run.status, 'completed', 'a failed tool call does not fail the run');
  const detail = await getAgentRun(db, userId, run.id);
  assert.equal(detail.steps.length, 2);
  assert.ok(detail.steps.every((s) => s.status === 'failed' && s.summary.includes('no files')),
    'the honest refusals are recorded as failed steps');
  assert.equal(run.final, 'الهدف تحقق');
});

test('an orchestration call that cannot be parsed fails the run with the reason recorded', async () => {
  const db = freshDb();
  const { userId, projectId } = await seededProject(db, 'agents-invalid@nova.test');
  const agent = await createAgent(db, userId, projectId, { name: 'وكيل', goal: 'هدف', tools: ['chat'], maxSteps: 3, maxCredits: 2 });
  const gateway = scriptedGateway([okCompletion('this is not JSON at all')]);

  const run = await startAgentRun(db, gateway, userId, agent.id);
  assert.equal(run.status, 'failed');
  assert.ok(run.reason.includes('invalid step proposal'));
  assert.equal(run.steps_done, 0, 'no tool burned budget on an invalid proposal');
});

test('migration 7 (agent-runtime) registers and lands in the ledger', async () => {
  const versions = MIGRATIONS.map((m) => m.version);
  assert.ok(versions.includes(7));
  const db = freshDb();
  const status = await migrationStatus(db);
  assert.equal(status.latest, versions[versions.length - 1]);
  assert.equal(status.upToDate, true);
  assert.ok(status.applied.some((m) => m.version === 7 && m.name === 'agent-runtime'), 'version 7 is applied and named');
  const rows = await db.all('SELECT id FROM agents');
  assert.deepEqual(rows, [], 'agents exists and is empty');
});

// ---------- HTTP deployment ----------

process.env.NOVA_DB_PATH = join(mkdtempSync(join(tmpdir(), 'nova-agents-http-')), 'nova.db');
const { server } = await import('../src/server.js');

after(async () => {
  if ((server as Server).listening) {
    await new Promise<void>((resolve) => { (server as Server).close(() => resolve()); });
  }
});

test('agent endpoints over HTTP: create, run, gate, honesty and ownership', async () => {
  await new Promise<void>((resolve, reject) => {
    (server as Server).once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const unauth = await fetch(`${base}/api/projects/1/agents`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'x', goal: 'y', tools: ['chat'] }),
  });
  assert.equal(unauth.status, 401, 'creating an agent requires a session');

  const reg = await fetch(`${base}/api/auth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `agents-http-${Date.now()}@nova.test`, password: 'password-123', name: 'منسّق' }),
  });
  const { token } = (await reg.json()) as { token: string };
  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const proj = await fetch(`${base}/api/projects`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({ name: 'مشروع الوكلاء' }),
  });
  const project = (await proj.json()) as { id: number };

  const badTools = await fetch(`${base}/api/projects/${project.id}/agents`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'وكيل', goal: 'هدف', tools: ['browse'] }),
  });
  assert.equal(badTools.status, 400, 'an off-catalog tool is refused');

  const created = await fetch(`${base}/api/projects/${project.id}/agents`, {
    method: 'POST', headers: authHeaders,
    body: JSON.stringify({ name: 'وكيل الحارس', goal: 'استشر ثم أنهِ', tools: ['chat'], maxSteps: 3, maxCredits: 1, requireApproval: true }),
  });
  assert.equal(created.status, 200);
  const { agent } = (await created.json()) as { agent: { id: number; tools: string[]; require_approval: boolean } };
  assert.deepEqual(agent.tools, ['chat']);
  assert.equal(agent.require_approval, true);

  const listed = await fetch(`${base}/api/projects/${project.id}/agents`, { headers: authHeaders });
  const listedData = (await listed.json()) as { agents: Array<{ id: number }> };
  assert.equal(listedData.agents.length, 1);

  // The gate over HTTP: pending → approve → completed; the stub provider is
  // configured through the environment by the shared test harness.
  const start = await fetch(`${base}/api/projects/${project.id}/agents/${agent.id}/runs`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(start.status, 200);
  const { run: pending } = (await start.json()) as { run: { id: number; status: string } };
  assert.equal(pending.status, 'pending_approval');

  const rejectRes = await fetch(`${base}/api/agent-runs/${pending.id}/reject`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(rejectRes.status, 200);
  const { run: rejectedRun } = (await rejectRes.json()) as { run: { status: string } };
  assert.equal(rejectedRun.status, 'rejected');

  const start2 = await fetch(`${base}/api/projects/${project.id}/agents/${agent.id}/runs`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  const { run: pending2 } = (await start2.json()) as { run: { id: number; status: string } };

  // Approving executes synchronously against the server's configured gateway.
  // In this test process no external key is set, so the deterministic local
  // engine answers the planning call; its prose is not the agent's JSON, so
  // the run fails honestly — which is exactly the behavior under test: a
  // terminal status with a recorded reason, never a fabricated completion.
  const approve = await fetch(`${base}/api/agent-runs/${pending2.id}/approve`, {
    method: 'POST', headers: authHeaders, body: JSON.stringify({}),
  });
  assert.equal(approve.status, 200);
  const approvedRun = (await approve.json()) as { run: { status: string; reason: string; steps_done: number } };
  assert.ok(['completed', 'failed', 'stopped'].includes(approvedRun.run.status), 'the synchronous run reaches a terminal status');
  if (approvedRun.run.status === 'failed') {
    assert.ok(approvedRun.run.reason.length > 0, 'a failure carries its reason');
  }

  const detail = await fetch(`${base}/api/agent-runs/${pending2.id}`, { headers: authHeaders });
  const detailData = (await detail.json()) as { run: { id: number }; steps: Array<{ status: string }> };
  assert.equal(detailData.run.id, pending2.id);

  const stranger = await fetch(`${base}/api/agent-runs/999999`, { headers: authHeaders });
  assert.equal(stranger.status, 404, 'an unknown run is 404');
});
