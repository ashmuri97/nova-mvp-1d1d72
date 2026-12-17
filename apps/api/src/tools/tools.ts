import { DataStore } from '../store/types.js';
import { ToolDefinition } from '../gateway/types.js';
import { searchProjectKnowledge } from '../search/search.js';

/**
 * Project tools (Phase 3, tranche 3).
 *
 * Server-side functions the model may ask to run during a chat: knowledge
 * search over project files + memory (FTS5), memory listing, file listing and
 * file reading. Tool definitions follow the OpenAI-compatible function shape
 * so capable providers receive them natively; execution always happens here,
 * inside the orchestrator, scoped to the project of the conversation — the
 * model can only *ask*, never run anything itself.
 */

export interface ToolExecution {
  name: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

function def(name: string, description: string, parameters: Record<string, unknown>): ToolDefinition {
  return { type: 'function', function: { name, description, parameters } };
}

/** Definitions of every tool offered on project chats (useTools option). */
export function projectToolDefinitions(): ToolDefinition[] {
  return [
    def(
      'search_knowledge',
      'ابحث في ملفات المشروع وذاكرته عن استعلام نصي (فهرس كامل النص، عربي ولاتيني). استخدمها قبل الإجابة عن أسئلة تتعلق بمحتوى المشروع.',
      {
        type: 'object',
        properties: { query: { type: 'string', description: 'استعلام البحث النصي' } },
        required: ['query'],
        additionalProperties: false,
      }
    ),
    def(
      'list_memory',
      'اعرض كل مدخلات ذاكرة المشروع (قرارات، متطلبات، تفضيلات، حقائق، مشكلات).',
      { type: 'object', properties: {}, additionalProperties: false }
    ),
    def(
      'list_files',
      'اعرض قائمة ملفات المشروع مع حجم النص المستخرج من كل ملف.',
      { type: 'object', properties: {}, additionalProperties: false }
    ),
    def(
      'read_file',
      'اقرأ النص المستخرج من ملف واحد داخل هذا المشروع.',
      {
        type: 'object',
        properties: { fileId: { type: 'number', description: 'معرف الملف كما يظهر في list_files' } },
        required: ['fileId'],
        additionalProperties: false,
      }
    ),
  ];
}

export const PROJECT_TOOL_NAMES: string[] = projectToolDefinitions().map((t) => t.function.name);

function argsObject(args: unknown): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args === 'object' && !Array.isArray(args)) return args as Record<string, unknown>;
  throw new Error('وسائل الأداة يجب أن تكون كائن JSON');
}

/**
 * Execute one tool call, scoped to the given project. Never throws: failures
 * are reported as { ok: false, error } so the model can see and recover.
 */
export async function executeProjectTool(db: DataStore, projectId: number | undefined, name: string, args: unknown): Promise<ToolExecution> {
  try {
    if (projectId === undefined) {
      return { name, ok: false, error: 'لا يوجد مشروع مرتبط بهذه المحادثة؛ الأدوات تعمل داخل المشاريع فقط' };
    }
    const a = argsObject(args);
    switch (name) {
      case 'search_knowledge': {
        const query = a.query;
        if (typeof query !== 'string' || !query.trim()) {
          return { name, ok: false, error: 'وسيلة query مطلوبة (نص غير فارغ)' };
        }
        const found = await searchProjectKnowledge(db, projectId, query);
        return { name, ok: true, result: { engine: found.engine, hits: found.hits } };
      }
      case 'list_memory': {
        const rows = await db.all(
          'SELECT id, kind, key, value, updated_at FROM project_memory WHERE project_id = ? ORDER BY updated_at DESC',
          [projectId]
        );
        return { name, ok: true, result: { entries: rows } };
      }
      case 'list_files': {
        const rows = await db.all(
          'SELECT id, name, mime, size, length(content_text) AS extracted_chars, created_at FROM files WHERE project_id = ? ORDER BY created_at DESC',
          [projectId]
        );
        return { name, ok: true, result: { files: rows } };
      }
      case 'read_file': {
        const fileId = a.fileId;
        if (typeof fileId !== 'number' || !Number.isInteger(fileId)) {
          return { name, ok: false, error: 'وسيلة fileId مطلوبة (رقم صحيح)' };
        }
        const row = await db.get<{ name: string; mime: string; content_text: string }>(
          'SELECT name, mime, content_text FROM files WHERE id = ? AND project_id = ?',
          [fileId, projectId]
        );
        if (!row) return { name, ok: false, error: 'الملف غير موجود داخل هذا المشروع' };
        return { name, ok: true, result: { name: row.name, mime: row.mime, text: row.content_text } };
      }
      default:
        return { name, ok: false, error: `أداة غير معروفة: ${name}` };
    }
  } catch (err) {
    return { name, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
