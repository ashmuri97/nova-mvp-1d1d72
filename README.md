# NOVA AI STUDIO

**منصة إنجاز ذكية — من الفكرة إلى العمل المكتمل** | An intelligent completion platform — from idea to finished work.

NOVA AI STUDIO is a unified AI workspace: users express an outcome in natural language, and the platform understands, plans, routes the task to the best available model, executes, validates, and delivers — while keeping the project context (memory, files, decisions) persistent and editable.

This repository contains the **Phase-1 foundation (MVP core)** built per the master engineering directive: a working modular monolith, not a mockup.

## What actually works (verified by tests)

- **Authentication** — register / login / logout, salted scrypt password hashing, server-side sessions with expiry.
- **Projects** — full CRUD with per-user ownership; deletion cascades.
- **Project memory** — structured, editable, deletable entries (decisions, requirements, preferences, facts, issues) that feed every conversation in the project.
- **Files** — upload (base64, ≤ 8 MB), MIME detection, text extraction for text/CSV/JSON and best-effort PDF text, stored per project and automatically used as context.
- **AI Chat with the full orchestrator pipeline** — language detection (Arabic-first), task classification, complexity estimate, an explicit execution plan, context assembly (memory + files), model execution, output validation (non-empty, language consistency, provider warnings), persistence, usage & cost accounting.
- **Model Gateway** — provider/model registry, capability-based routing ranked by quality / speed / cost / language, a fallback chain, and a built-in **NOVA Local Economy Engine** that keeps the platform fully usable offline with zero cost. Any OpenAI-compatible endpoint can be registered via environment variables.
- **Usage transparency** — per-call records: provider, model, tokens, credits, latency; user-visible summaries and a credits balance.
- **Web client** — Arabic-first RTL (English LTR included), dark/light themes with the NOVA design tokens, landing page, auth, dashboard, project workspace (chat / files / memory / history / usage). Every button calls a real API endpoint — no decorative UI.

## Stack

Node.js 22+ (zero runtime dependencies — `node:http`, `node:sqlite`, `node:crypto`), TypeScript, `node:test`. The web client is a dependency-free vanilla JS SPA served by the API.

## Quick start

```bash
npm install
npm run build
npm start          # API + web UI on http://127.0.0.1:8787
```

Copy `.env.example` to `.env` and adjust (DB path, port, optional OpenAI-compatible provider).

Run the test suite:

```bash
npm test           # 23 unit + integration tests
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — layers, data flow, key decisions (ADRs)
- [docs/API.md](docs/API.md) — full endpoint reference
- [docs/SECURITY.md](docs/SECURITY.md) — implemented controls and threat model notes
- [docs/ROADMAP.md](docs/ROADMAP.md) — what is done and what comes next (Phases 2+)
- [CONTRIBUTING.md](CONTRIBUTING.md)

## Honest limitations (not yet built)

Creative studio, coding sandbox, agents/automation, video/audio, integrations, billing, admin console, MFA, and multi-tenant organizations are **not** implemented in this phase — see ROADMAP. The local engine is deterministic and labeled as such in its outputs; it does not pretend to be a large language model.

## License

MIT
