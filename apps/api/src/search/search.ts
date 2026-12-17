import { DataStore } from '../store/types.js';

export interface SearchHit {
  kind: 'file' | 'memory';
  refId: number;
  projectId: number;
  title: string;
  snippet: string;
  score: number;
}

/**
 * Escape a user query for FTS5 MATCH: split into terms and quote each one so
 * that user input cannot inject FTS syntax. Arabic and Latin terms are both
 * handled by the unicode61 tokenizer.
 */
function toMatchQuery(q: string): string {
  const terms = q
    .trim()
    .split(/\s+/)
    .map((w) => w.replace(/["*()]/g, '').trim())
    .filter((w) => w.length > 0)
    .slice(0, 12);
  if (terms.length === 0) return '';
  return terms.map((w) => '"' + w + '"').join(' AND ');
}

function snippet(text: string, q: string, max = 220): string {
  const lower = text.toLowerCase();
  const firstTerm = (q.trim().toLowerCase().split(/\s+/)[0]) ?? '';
  const idx = lower.indexOf(firstTerm);
  const start = Math.max(0, (idx === -1 ? 0 : idx) - 60);
  const frag = text.slice(start, start + max).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + frag + (start + max < text.length ? '…' : '');
}

/**
 * Knowledge search across project files and memory.
 * Uses the driver's full-text index (FTS5/BM25 on SQLite) when the store
 * declares the `fts` capability, with a portable LIKE fallback otherwise.
 */
export async function searchProjectKnowledge(db: DataStore, projectId: number, q: string, limit = 20): Promise<{ engine: 'fts5' | 'like'; hits: SearchHit[] }> {
  const query = q.trim();
  if (!query) return { engine: db.capabilities.fts ? 'fts5' : 'like', hits: [] };

  if (db.capabilities.fts) {
    const match = toMatchQuery(query);
    if (match) {
      try {
        const rows = await db.all<{ kind: string; ref_id: number; project_id: number; title: string; content: string; score: number }>(
          'SELECT kind, ref_id, project_id, title, content, bm25(knowledge_fts) AS score FROM knowledge_fts WHERE knowledge_fts MATCH ? AND project_id = ? ORDER BY score LIMIT ?',
          [match, projectId, limit]
        );
        return {
          engine: 'fts5',
          hits: rows.map((r) => ({
            kind: r.kind as 'file' | 'memory',
            refId: r.ref_id,
            projectId: r.project_id,
            title: r.title,
            snippet: snippet(r.content, query),
            score: Number(r.score),
          })),
        };
      } catch {
        // fall through to LIKE
      }
    }
  }

  const like = '%' + query.replace(/[%_]/g, ' ') + '%';
  const fileRows = await db.all<{ id: number; project_id: number; name: string; content_text: string }>(
    'SELECT id, project_id, name, content_text FROM files WHERE project_id = ? AND content_text LIKE ? LIMIT ?',
    [projectId, like, limit]
  );
  const memRows = await db.all<{ id: number; project_id: number; kind: string; key: string; value: string }>(
    'SELECT id, project_id, kind, key, value FROM project_memory WHERE project_id = ? AND (key LIKE ? OR value LIKE ?) LIMIT ?',
    [projectId, like, like, limit]
  );

  const hits: SearchHit[] = [
    ...fileRows.map((r) => ({
      kind: 'file' as const,
      refId: r.id,
      projectId: r.project_id,
      title: r.name,
      snippet: snippet(r.content_text, query),
      score: 1,
    })),
    ...memRows.map((r) => ({
      kind: 'memory' as const,
      refId: r.id,
      projectId: r.project_id,
      title: r.kind + ': ' + r.key,
      snippet: snippet(r.value, query),
      score: 1,
    })),
  ];
  return { engine: 'like', hits: hits.slice(0, limit) };
}
