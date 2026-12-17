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

## Next — Phase 2 (Productivity)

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
