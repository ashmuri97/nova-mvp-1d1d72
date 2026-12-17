# NOVA AI STUDIO — Roadmap

Status per the master directive's phased plan. **Nothing below is claimed as done unless it exists in this repository with tests.**

## Done — Phase 1 foundation (this repository)

- ✅ Auth (register/login/logout, scrypt, sessions), projects CRUD, structured project memory (view/edit/delete)
- ✅ File upload with text extraction, per-project storage, automatic context inclusion
- ✅ Orchestrator: understand → plan → execute → validate → deliver, Arabic-first
- ✅ Model Gateway: registry, capability routing, fallback chain, cost/usage tracking
- ✅ NOVA Local Economy Engine (offline fallback, honestly labeled)
- ✅ Arabic-first RTL web client with NOVA design tokens, dark/light, en/ar UI
- ✅ 23 unit + integration tests, zero runtime dependencies, security headers, audit log
- ✅ CI workflow (typecheck + build + tests)

## Done — Phase 2 (Productivity)

- ✅ Streaming responses (SSE) through the gateway — native streaming for capable providers, single-delta fallback for the rest, full fallback chain preserved; `runStream` in the orchestrator with identical planning/persistence; `POST /api/projects/:id/chat/stream` and `POST /api/chat/stream`
- ✅ PostgreSQL option behind the data layer — `src/store/postgres.ts` with an equivalent schema, lazily-loaded `pg` driver, `NOVA_DB_DRIVER=postgres`; SQLite remains the default tested path
- ✅ Artifact system — save chat messages as named artifacts with version history (`artifact_versions`), head-content updates, downloads; ownership enforced
- ✅ Documents studio export pipelines — DOCX and XLSX via a zero-dependency ZIP/OOXML writer, PDF 1.4 writer, plus raw Markdown; per-version export
- ✅ Knowledge search across files + memory — SQLite FTS5 with BM25 ranking, trigger-maintained index, LIKE fallback, Arabic + Latin queries
- ✅ Web client: artifacts tab (list, versions, export links), "save as artifact" on assistant replies, project knowledge search
- ✅ Phase-2 test suite (streaming fallback, artifacts versioning, FTS search, OOXML/PDF validity)

Known Phase-2 limitations (honest):
- PDF export uses the PDF core Helvetica font, so non-Latin (Arabic) text is sanitized to Latin-1; DOCX/XLSX/MD exports keep full Unicode. An embedded Unicode font is planned.
- The Postgres adapter ships schema + connection factory; repository code still targets the SQLite interface (unified in Phase 3).

## Next — Phase 3 (Model Gateway expansion)

1. Streaming responses (SSE) through the gateway
2. PostgreSQL option behind the data layer + real migrations
3. Artifact system: save chat outputs as named, versioned artifacts (documents/MD/data) with download
4. Documents studio: DOCX/PDF/XLSX export pipelines
5. Knowledge search across files + memory (FTS5 now, vector later)

## Phase 3 — Model Gateway expansion

- Provider health checks, retries with backoff, streaming, structured outputs, tool calling
- Per-task routing profiles + Multi-Model Evaluation for important tasks
- Cost budgets per user/project with warnings before expensive operations

## Phase 4 — Creative Studio

- Image generation/editing via registered media providers
- Branding kit per project (colors, fonts, assets) feeding design prompts
- Presentations and infographic templates

## Phase 5 — Development Studio

- Code workspace with sandboxed execution (containers), git integration
- Repository analysis, test generation, review agent

## Phase 6 — Agents & Automation

- Agent runtime with roles, permissions, step/cost budgets, human approval gates
- Workflow builder, triggers, scheduled tasks, integrations hub (OAuth)

## Phase 7 — Scale & Governance

- Admin console (users, usage, costs, errors), rate limiting, MFA, RBAC/teams,
  billing (subscriptions + credits), backups, observability stack
