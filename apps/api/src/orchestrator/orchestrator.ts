import { DataStore } from '../store/types.js';
import { ModelGateway } from '../gateway/registry.js';
import { ChatMessage, CompletionResult, MmeEvaluation, ResponseFormat, RoutingProfile, TaskKind } from '../gateway/types.js';
import { extractJson } from '../gateway/util.js';
import { StreamCallback } from '../gateway/streaming.js';
import { detectLanguage, Language } from '../language.js';
import { HttpError } from '../router.js';
import { BudgetSummary, budgetStatus, budgetWarnings, estimateCostCredits } from '../budget.js';
import { ToolExecution, executeProjectTool, projectToolDefinitions } from '../tools/tools.js';

const AR_KEYWORDS: Array<[TaskKind, string[]]> = [
  ['data', ['بيانات', 'جدول', 'csv', 'excel', 'إحصاء', 'احصاء', 'متوسط', 'تحليل بيانات', 'أعمدة', 'رسوم بيانية']],
  ['translation', ['ترجم', 'ترجمة', 'translate']],
  ['planning', ['خطة', 'خطط', 'خطوة', 'خطوات', 'جدول زمني', 'plan', 'خارطة']],
  ['writing', ['اكتب', 'مقال', 'مقالة', 'رسالة', 'بريد', 'تقرير', 'مسودة', 'منشور', 'تدوينة']],
  ['education', ['اشرح', 'درس', 'امتحان', 'أسئلة', 'تعلم', 'مذاكرة', 'شرح']],
  ['analysis', ['حلل', 'تحليل', 'قارن', 'مقارنة', 'قيّم', 'تقييم', 'دراسة']],
  ['coding', ['كود', 'برمج', 'برمجة', 'دالة', 'خطأ برمجي', 'debug', 'code', 'function', 'api']],
  ['file_analysis', ['الملف', 'الملفات', 'ملف', 'لخص الملف', 'حلل الملف']],
];

const EN_KEYWORDS: Array<[TaskKind, string[]]> = [
  ['data', ['data', 'csv', 'excel', 'statistics', 'dataset', 'column', 'chart']],
  ['coding', ['code', 'function', 'debug', 'refactor', 'api', 'website', 'app']],
  ['translation', ['translate', 'translation']],
  ['planning', ['plan', 'roadmap', 'steps', 'milestones']],
  ['file_analysis', ['file', 'document', 'summarize the file', 'analyze the file']],
  ['education', ['explain', 'lesson', 'quiz', 'teach', 'study']],
  ['writing', ['write', 'draft', 'article', 'email', 'report', 'post']],
  ['analysis', ['analyze', 'compare', 'evaluate', 'assess', 'study']],
];

export interface OrchestratorContextInput {
  goal: string;
  projectId?: number;
  fileTexts?: string[];
  /** Ask for structured JSON output (validated after completion). */
  responseFormat?: ResponseFormat;
  /** Routing profile override; derived from complexity when omitted. */
  profile?: RoutingProfile;
  /** Multi-Model Evaluation: run top external models in parallel and pick the best (Phase 3, tranche 2). */
  mme?: boolean;
  /**
   * Offer the project tools to the model and execute its tool calls
   * (Phase 3, tranche 3). Only effective on project chats.
   */
  useTools?: boolean;
}

export interface OrchestratorPlan {
  taskKind: TaskKind;
  language: Language;
  complexity: 'simple' | 'standard' | 'deep';
  profile: RoutingProfile;
  mme: boolean;
  /** Names of the tools offered to the model ([] when tool use is off). */
  tools: string[];
  steps: string[];
  contextSources: string[];
}

export interface OrchestratorResult {
  plan: OrchestratorPlan;
  completion: CompletionResult;
  validation: { passed: boolean; checks: string[]; warnings: string[] };
  budget: BudgetSummary;
  evaluation?: MmeEvaluation;
  /** Executed tool calls (present when the model asked for tools). */
  toolUsage?: ToolExecution[];
  messageId: number;
  conversationId: number;
}

/** Hard cap on model → tool → model rounds per request. */
export const MAX_TOOL_ROUNDS = 3;

function classify(goal: string): TaskKind {
  const lower = goal.toLowerCase();
  for (const [kind, words] of AR_KEYWORDS) {
    if (words.some((w) => goal.includes(w))) return kind;
  }
  for (const [kind, words] of EN_KEYWORDS) {
    if (words.some((w) => lower.includes(w))) return kind;
  }
  return 'simple_qa';
}

function estimateComplexity(goal: string): OrchestratorPlan['complexity'] {
  const words = goal.trim().split(/\s+/).length;
  if (words <= 6) return 'simple';
  if (words <= 40) return 'standard';
  return 'deep';
}

const KIND_LABELS: Record<TaskKind, { ar: string; en: string }> = {
  simple_qa: { ar: 'سؤال عام', en: 'General question' },
  writing: { ar: 'كتابة', en: 'Writing' },
  analysis: { ar: 'تحليل', en: 'Analysis' },
  planning: { ar: 'تخطيط', en: 'Planning' },
  coding: { ar: 'برمجة', en: 'Coding' },
  data: { ar: 'بيانات', en: 'Data' },
  file_analysis: { ar: 'تحليل ملفات', en: 'File analysis' },
  translation: { ar: 'ترجمة', en: 'Translation' },
  education: { ar: 'تعليم', en: 'Education' },
};

function buildPlanSteps(taskKind: TaskKind, language: Language, complexity: OrchestratorPlan['complexity']): string[] {
  const ar = language === 'ar';
  const base = ar
    ? ['فهم الهدف وتحديد المطلوب', 'تجميع السياق من ذاكرة المشروع والملفات', `تنفيذ المهمة عبر مسار «${KIND_LABELS[taskKind].ar}»`, 'التحقق من اكتمال النتيجة وجودها', 'حفظ المخرجات وتسليمها']
    : ['Understand the goal', 'Assemble context from project memory and files', `Execute via the "${KIND_LABELS[taskKind].en}" path`, 'Validate completeness and quality', 'Persist and deliver the result'];
  if (complexity === 'deep') {
    return ar
      ? [base[0], base[1], 'تقسيم المهمة إلى أجزاء متتابعة', base[2], base[3], base[4], 'توثيق ما أنجز وما بقي']
      : [base[0], base[1], 'Split the task into sequential parts', base[2], base[3], base[4], 'Document done vs remaining work'];
  }
  return base;
}

function buildSystemPrompt(taskKind: TaskKind, language: Language, context: string): string {
  const langLine = language === 'ar'
    ? 'أجب بالعربية الفصحى الواضحة وبأسلوب منظم.'
    : 'Answer in clear structured English.';
  const kindLine = language === 'ar'
    ? `نوع المهمة: ${KIND_LABELS[taskKind].ar}.`
    : `Task kind: ${KIND_LABELS[taskKind].en}.`;
  const contextLine = context
    ? (language === 'ar'
      ? `\n\nسياق المشروع (ذاكرة وملفات — استخدمه ولا تخترع معلومات):\n${context}`
      : `\n\nProject context (memory and files — use it, do not invent):\n${context}`)
    : '';
  return `${langLine}\n${kindLine}${contextLine}`;
}

/** Routing profile derived from the planned complexity (Phase 3). */
function profileFor(complexity: OrchestratorPlan['complexity']): RoutingProfile {
  if (complexity === 'deep') return 'quality';
  if (complexity === 'simple') return 'economy';
  return 'balanced';
}

export class Orchestrator {
  constructor(private db: DataStore, private gateway: ModelGateway) {}

  private async loadProjectContext(projectId: number | undefined, fileTexts: string[], language: Language): Promise<{ context: string; sources: string[] }> {
    const sources: string[] = [];
    const parts: string[] = [];
    if (projectId) {
      const memory = await this.db.all<{ kind: string; key: string; value: string }>(
        'SELECT kind, key, value FROM project_memory WHERE project_id = ? ORDER BY updated_at DESC LIMIT 20',
        [projectId]
      );
      for (const m of memory) {
        parts.push(`[${m.kind}] ${m.key}: ${m.value}`);
      }
      if (memory.length > 0) sources.push(language === 'ar' ? `ذاكرة المشروع (${memory.length} مدخلات)` : `Project memory (${memory.length} entries)`);
    }
    fileTexts.forEach((t, i) => {
      if (t.trim()) {
        parts.push(`[file ${i + 1}]\n${t.slice(0, 8000)}`);
        sources.push(language === 'ar' ? `ملف مرفوع #${i + 1}` : `Attached file #${i + 1}`);
      }
    });
    return { context: parts.join('\n\n').slice(0, 24000), sources };
  }

  private validate(goal: string, result: CompletionResult, language: Language, responseFormat: ResponseFormat = 'text'): { passed: boolean; checks: string[]; warnings: string[] } {
    const checks: string[] = [];
    const warnings: string[] = [];
    checks.push(language === 'ar' ? 'النتيجة غير فارغة' : 'Non-empty result');
    const nonEmpty = result.text.trim().length > 0;
    checks.push(language === 'ar' ? 'الطول مقبول' : 'Acceptable length');
    if (!nonEmpty) {
      return { passed: false, checks, warnings: [language === 'ar' ? 'نتيجة فارغة من المزود' : 'Empty provider result'] };
    }
    let jsonOk = true;
    if (responseFormat === 'json') {
      const parsed = extractJson(result.text);
      if (parsed === undefined) {
        jsonOk = false;
        warnings.push(language === 'ar' ? 'المخرجات ليست بصيغة JSON صالحة' : 'Output is not valid JSON');
      } else {
        checks.push(language === 'ar' ? 'JSON صالح' : 'Valid JSON');
      }
    }
    if (result.text.trim().length < 20) {
      warnings.push(language === 'ar' ? 'النتيجة قصيرة جداً؛ راجعها قبل الاعتماد' : 'Very short result; review before acceptance');
    }
    if (language === 'ar') {
      const arabic = (result.text.match(/[\u0600-\u06FF]/g) || []).length;
      if (arabic < 10) warnings.push('النتيجة لا تبدو عربية رغم أن الطلب عربي');
    }
    if (result.provider === 'nova-local') {
      warnings.push(language === 'ar' ? 'تم التنفيذ بالمحرك المحلي (بدون مزود خارجي)' : 'Executed with the local engine (no external provider)');
    }
    return { passed: jsonOk && warnings.filter((w) => w.includes('فارغة')).length === 0, checks, warnings };
  }

  private async prepareRun(
    userId: number,
    input: OrchestratorContextInput,
    conversationId?: number
  ): Promise<{ goal: string; plan: OrchestratorPlan; context: string; convId: number }> {
    const goal = input.goal?.trim();
    if (!goal) throw new HttpError(400, 'Message content is required');

    const language = detectLanguage(goal);
    const taskKind = classify(goal);
    const complexity = estimateComplexity(goal);
    const profile = input.profile ?? profileFor(complexity);
    const { context, sources } = await this.loadProjectContext(input.projectId, input.fileTexts ?? [], language);
    const plan: OrchestratorPlan = {
      taskKind,
      language,
      complexity,
      profile,
      mme: input.mme === true,
      tools: input.useTools === true && input.projectId !== undefined ? projectToolDefinitions().map((t) => t.function.name) : [],
      steps: buildPlanSteps(taskKind, language, complexity),
      contextSources: sources,
    };

    let convId = conversationId;
    if (convId) {
      const conv = await this.db.get<{ id: number; user_id: number; project_id: number | null }>(
        'SELECT id, user_id, project_id FROM conversations WHERE id = ?',
        [convId]
      );
      if (!conv || conv.user_id !== userId) throw new HttpError(404, 'Conversation not found');
    } else {
      const title = goal.slice(0, 60);
      const res = await this.db.insert(
        'INSERT INTO conversations (project_id, user_id, title) VALUES (?, ?, ?)',
        [input.projectId ?? null, userId, title]
      );
      convId = res.id;
    }

    await this.db.run('INSERT INTO messages (conversation_id, role, content) VALUES (?, ?, ?)', [convId, 'user', goal]);

    return { goal, plan, context, convId };
  }

  private async persistResult(
    userId: number,
    input: OrchestratorContextInput,
    convId: number,
    taskKind: TaskKind,
    completion: CompletionResult
  ): Promise<number> {
    const user = await this.db.get<{ credits: number }>('SELECT credits FROM users WHERE id = ?', [userId]);
    if (!user) throw new HttpError(401, 'Authentication required');
    if (user.credits < completion.costCredits) {
      throw new HttpError(402, 'Insufficient credits for this operation');
    }

    const msgRes = await this.db.insert(
      `INSERT INTO messages (conversation_id, role, content, model, provider, task_kind, tokens_in, tokens_out, cost_credits, latency_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        convId, 'assistant', completion.text, completion.model, completion.provider, taskKind,
        completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs,
      ]
    );

    await this.db.run(
      `INSERT INTO usage_events (user_id, provider, model, task_kind, tokens_in, tokens_out, cost_credits, latency_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [userId, completion.provider, completion.model, taskKind, completion.tokensIn, completion.tokensOut, completion.costCredits, completion.latencyMs]
    );

    await this.db.run('UPDATE users SET credits = credits - ? WHERE id = ?', [completion.costCredits, userId]);

    if (input.projectId) {
      await this.db.run('UPDATE projects SET updated_at = ? WHERE id = ?', [new Date().toISOString(), input.projectId]);
    }

    return msgRes.id;
  }

  /**
   * Pre-execution budget warnings (Phase 3, tranche 2): estimate the cost of
   * this operation from the head of the routed chain and warn when the
   * estimate exceeds the remaining budget of any scope. Warnings never block.
   */
  private async budgetPreWarnings(userId: number, projectId: number | undefined, plan: OrchestratorPlan, promptText: string): Promise<string[]> {
    const statuses = await budgetStatus(this.db, userId, projectId);
    const warnings: string[] = [];
    const head = this.gateway.route(plan.taskKind, plan.language, { profile: plan.profile })[0];
    if (!head) return warnings;
    const estimate = estimateCostCredits(promptText, head);
    for (const s of statuses) {
      if (s.remaining === null) continue;
      if (estimate > s.remaining) {
        warnings.push(
          plan.language === 'ar'
            ? `التكلفة المقدرة لهذه العملية (نحو ${estimate.toFixed(2)} رصيد) تتجاوز الميزانية المتبقية لـ${s.scope === 'user' ? 'المستخدم' : 'المشروع'} (${s.remaining.toFixed(2)})`
            : `Estimated cost of this operation (~${estimate.toFixed(2)} credits) exceeds the remaining ${s.scope} budget (${s.remaining.toFixed(2)})`
        );
      }
    }
    return warnings;
  }

  /** Final budget summary: fresh spend plus pre- and post-execution warnings. */
  private async buildBudget(userId: number, projectId: number | undefined, plan: OrchestratorPlan, preWarnings: string[]): Promise<BudgetSummary> {
    const statuses = await budgetStatus(this.db, userId, projectId);
    return { scopes: statuses, warnings: [...preWarnings, ...budgetWarnings(statuses, plan.language)] };
  }

  /**
   * Model → tools → model loop (Phase 3, tranche 3). The model is offered the
   * project tools; every tool call it requests is executed server-side,
   * scoped to the project, and the JSON result is fed back for at most
   * MAX_TOOL_ROUNDS rounds. Tool execution never throws: failures go back to
   * the model as {ok:false, error} results.
   */
  private async runToolLoop(
    messages: ChatMessage[],
    plan: OrchestratorPlan,
    responseFormat: ResponseFormat,
    projectId: number | undefined
  ): Promise<{ completion: CompletionResult; toolUsage: ToolExecution[] }> {
    const conversation: ChatMessage[] = [...messages];
    const toolUsage: ToolExecution[] = [];
    let completion = await this.gateway.complete(
      { messages: conversation, taskKind: plan.taskKind, language: plan.language, responseFormat, tools: projectToolDefinitions() },
      { profile: plan.profile }
    );
    let round = 1;
    while ((completion.toolCalls?.length ?? 0) > 0 && round < MAX_TOOL_ROUNDS) {
      const calls = completion.toolCalls!;
      conversation.push({ role: 'assistant', content: completion.text, toolCalls: calls });
      for (const call of calls) {
        let args: unknown;
        try {
          args = JSON.parse(call.function.arguments);
        } catch {
          args = undefined;
        }
        const exec = await executeProjectTool(this.db, projectId, call.function.name, args);
        toolUsage.push(exec);
        conversation.push({
          role: 'tool',
          name: call.function.name,
          toolCallId: call.id,
          content: JSON.stringify(exec.ok ? { ok: true, result: exec.result } : { ok: false, error: exec.error }),
        });
      }
      completion = await this.gateway.complete(
        { messages: conversation, taskKind: plan.taskKind, language: plan.language, responseFormat, tools: projectToolDefinitions() },
        { profile: plan.profile }
      );
      round++;
    }
    return { completion, toolUsage };
  }

  /** Extra warnings for the tool path (loop cap, local engine, failed calls). */
  private toolWarnings(plan: OrchestratorPlan, completion: CompletionResult, toolUsage: ToolExecution[]): string[] {
    const warnings: string[] = [];
    if (completion.toolCalls && completion.toolCalls.length > 0) {
      warnings.push(
        plan.language === 'ar'
          ? `بلغت حلقة الأدوات حدها الأقصى (${MAX_TOOL_ROUNDS} جولات) وثمة استدعاءات أدوات لم تُنفَّذ`
          : `Tool loop reached its cap (${MAX_TOOL_ROUNDS} rounds); some requested tool calls were not executed`
      );
    }
    if (plan.tools.length > 0 && toolUsage.length === 0 && completion.provider === 'nova-local') {
      warnings.push(
        plan.language === 'ar'
          ? 'الأدوات غير مدعومة مع المحرك المحلي؛ نُفِّذت الإجابة بدون أدوات'
          : 'Tools are not supported by the local engine; answered without tools'
      );
    }
    return warnings;
  }

  async run(userId: number, input: OrchestratorContextInput, conversationId?: number): Promise<OrchestratorResult> {
    const { goal, plan, context, convId } = await this.prepareRun(userId, input, conversationId);
    const responseFormat = input.responseFormat ?? 'text';
    const messages: ChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(plan.taskKind, plan.language, context) },
      { role: 'user', content: goal },
    ];
    const preWarnings = await this.budgetPreWarnings(userId, input.projectId, plan, messages.map((m) => m.content).join('\n'));

    let completion: CompletionResult;
    let evaluation: MmeEvaluation | undefined;
    let toolUsage: ToolExecution[] = [];
    if (plan.tools.length > 0) {
      const looped = await this.runToolLoop(messages, plan, responseFormat, input.projectId);
      completion = looped.completion;
      toolUsage = looped.toolUsage;
    } else if (plan.mme) {
      const evaluated = await this.gateway.completeEvaluated(
        { messages, taskKind: plan.taskKind, language: plan.language, responseFormat },
        { profile: plan.profile }
      );
      completion = evaluated.result;
      evaluation = evaluated.evaluation;
    } else {
      completion = await this.gateway.complete(
        { messages, taskKind: plan.taskKind, language: plan.language, responseFormat },
        { profile: plan.profile }
      );
    }

    const validation = this.validate(goal, completion, plan.language, responseFormat);
    validation.warnings.push(...this.toolWarnings(plan, completion, toolUsage));
    const messageId = await this.persistResult(userId, input, convId, plan.taskKind, completion);
    const budget = await this.buildBudget(userId, input.projectId, plan, preWarnings);

    return {
      plan,
      completion,
      validation,
      budget,
      evaluation,
      ...(toolUsage.length > 0 ? { toolUsage } : {}),
      messageId,
      conversationId: convId,
    };
  }

  /**
   * Streaming variant of run(): identical understanding/planning/persistence,
   * but the completion is streamed to onDelta as it is produced.
   *
   * With mme the evaluation needs every candidate's full answer before it can
   * choose, and with tools the model needs whole tool results before its next
   * round — so both deliver the final text as a single delta after the loop.
   */
  async runStream(
    userId: number,
    input: OrchestratorContextInput,
    conversationId: number | undefined,
    onDelta: StreamCallback
  ): Promise<OrchestratorResult> {
    const { goal, plan, context, convId } = await this.prepareRun(userId, input, conversationId);
    const responseFormat = input.responseFormat ?? 'text';
    const messages: ChatMessage[] = [
      { role: 'system', content: buildSystemPrompt(plan.taskKind, plan.language, context) },
      { role: 'user', content: goal },
    ];
    const preWarnings = await this.budgetPreWarnings(userId, input.projectId, plan, messages.map((m) => m.content).join('\n'));

    let completion: CompletionResult;
    let evaluation: MmeEvaluation | undefined;
    let toolUsage: ToolExecution[] = [];
    if (plan.tools.length > 0) {
      const looped = await this.runToolLoop(messages, plan, responseFormat, input.projectId);
      completion = looped.completion;
      toolUsage = looped.toolUsage;
      onDelta(completion.text);
    } else if (plan.mme) {
      const evaluated = await this.gateway.completeEvaluated(
        { messages, taskKind: plan.taskKind, language: plan.language, responseFormat },
        { profile: plan.profile }
      );
      completion = evaluated.result;
      evaluation = evaluated.evaluation;
      onDelta(completion.text);
    } else {
      completion = await this.gateway.completeStream(
        { messages, taskKind: plan.taskKind, language: plan.language, responseFormat },
        onDelta,
        { profile: plan.profile }
      );
    }

    const validation = this.validate(goal, completion, plan.language, responseFormat);
    validation.warnings.push(...this.toolWarnings(plan, completion, toolUsage));
    const messageId = await this.persistResult(userId, input, convId, plan.taskKind, completion);
    const budget = await this.buildBudget(userId, input.projectId, plan, preWarnings);

    return {
      plan,
      completion,
      validation,
      budget,
      evaluation,
      ...(toolUsage.length > 0 ? { toolUsage } : {}),
      messageId,
      conversationId: convId,
    };
  }
}
