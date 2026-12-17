# NOVA AI STUDIO

**منصة إنجاز ذكية — من الفكرة إلى العمل المكتمل** | An intelligent completion platform — from idea to finished work.

NOVA AI STUDIO is a unified AI workspace: users express an outcome in natural language, and the platform understands, plans, routes the task to the best available model, executes, validates, and delivers — while keeping the project context (memory, files, decisions) persistent and editable.

This repository contains the working platform built per the master engineering directive in verified phases — foundation, productivity (artifacts, exports, streaming, search), model-gateway expansion (health checks, retries, JSON mode, profiles, budgets, MME, tool calling), and the unified data layer with real migrations. A working modular monolith, not a mockup.

## What actually works (verified by tests)

- **Authentication** — register / login / logout, salted scrypt password hashing, server-side sessions with expiry.
- **Projects** — full CRUD with per-user ownership; deletion cascades.
- **Project memory** — structured, editable, deletable entries (decisions, requirements, preferences, facts, issues) that feed every conversation in the project.
- **Files** — upload (base64, ≤ 8 MB), MIME detection, text extraction for text/CSV/JSON and best-effort PDF text, stored per project and automatically used as context.
- **AI Chat with the full orchestrator pipeline** — language detection (Arabic-first), task classification, complexity estimate, an explicit execution plan, context assembly (memory + files), model execution, output validation (non-empty, language consistency, provider warnings), persistence, usage & cost accounting.
- **Model Gateway** — provider/model registry, capability-based routing ranked by quality / speed / cost / language, a fallback chain, and a built-in **NOVA Local Economy Engine** that keeps the platform fully usable offline with zero cost. Any OpenAI-compatible endpoint can be registered via environment variables.
- **Streaming (SSE)** — real token streaming for capable providers, single-delta fallback otherwise, same pipeline and persistence.
- **Artifacts & exports** — save any chat reply as a versioned artifact, add versions, and export as Markdown / DOCX / XLSX / PDF (zero-dependency writers).
- **Knowledge search** — full-text search (FTS5 + BM25, Arabic and Latin) across project files and memory, with a portable LIKE fallback.
- **Gateway expansion** — provider health checks, retries with exponential backoff, structured JSON outputs, per-task routing profiles (quality/balanced/economy).
- **Cost budgets & Multi-Model Evaluation** — soft budgets per user/project with pre/post warnings, and `mme` running the top-3 external models in parallel scored by a deterministic heuristic.
- **Tool calling** — `useTools` offers four server-side project tools (knowledge search, memory list, file list, file read) executed by the orchestrator in a bounded model → tools → model loop.
- **Image generation (Creative Studio, tranche 1)** — media providers registered in an `ImageGateway` (ranked chain, size filtering, retries, fallback), OpenAI-compatible images adapter, images stored as `image` artifacts with usage/budget accounting and a web gallery. No local fallback by design: an unconfigured deployment returns an honest 503.
- **Branding kit per project (Creative Studio, tranche 2)** — validated palette/fonts/tone/assets (assets scoped to the project's files), one kit per project via migration version 5, automatically appended to image prompts as a style block in the request's language. Guidance, not enforcement — documented as such.
- **Presentation & infographic templates (Creative Studio, tranche 3)** — a zero-dependency registry of structured outlines (pitch, report, education slides + one infographic), filled by a `response_format: json` completion, strictly validated against the outline (mismatch → clear 502, nothing stored), saved as `deck` artifacts with version/usage/audit rows, and exported as a server-rendered PDF (Amiri Arabic font, brand-palette accent) at `GET /api/artifacts/:id/deck.pdf`. The web client gained a decks tab (template picker, topic, PDF downloads).
- **Image editing (Creative Studio, tranche 4)** — prompt-driven edits of a stored project image through a separate `ImageGateway` edit chain (models declare `canEdit`; ranked, size-filtered, retried, fallen back — the generation policies). Non-destructive: the edit is stored as a new `image` artifact with the source linkage in its version note and audit row (`POST /api/projects/:id/images/:artifactId/edit`, OpenAI-compatible multipart `/images/edits`, inline `b64_json`). A generation-only deployment answers a clear 503 for edits and never substitutes a fresh generation. The web client gallery gained an edit button with an inline prompt box.
- **Sandboxed code runs (Development Studio, tranche 1)** — a code tab executes a JavaScript snippet in a fresh, nearly-empty V8 context (`node:vm`): no `process`/`require`/`fetch`/timers/files/network, hard caps on script size, wall clock and captured output, structured outcomes (result, logs, syntax/runtime/timeout errors) at `POST /api/projects/:id/code/run`. Zero-cost and accounted as `code_execution`; runs are transient (nothing stored as artifacts).
- **Repository analysis (Development Studio, tranche 2)** — an analysis tab analyzes the files uploaded to a project with the configured chat model: a capped snapshot (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall) goes out as a strict JSON-outline prompt (optional focus question), the answer is structurally validated (mismatch → clear 502, nothing stored; over-length → normalized to documented caps) and saved as an `analysis` artifact with version/usage/audit rows. Included/truncated/skipped counts ride the prompt, the report and the stored artifact — a capped analysis never presents itself as complete. `POST /api/projects/:id/analyze`, `GET /api/projects/:id/analyses`.
- **Test generation (Development Studio, tranche 3)** — a tests tab asks the chat model for self-contained test cases (logic inlined by quoting the snapshot; no imports, no top-level await), then **executes every case in the tranche-1 sandbox** and records the outcome honestly per case (ran / failed / broken / timeout) at `POST /api/projects/:id/tests/generate`, stored as a `tests` artifact with version/usage/audit rows. Cases exercise a quoted copy of the target logic, never the live files — stated plainly in the prompt, the notes and the docs.
- **Code review agent (Development Studio, tranche 4)** — a review tab runs a single-pass model review of the capped project snapshot under an explicit perspective mandate (general/security/performance/maintainability), returns a verdict (approve/request_changes/comment) with findings and suggestions, and verifies every finding's quote **mechanically** against the snapshot — unverified citations are kept and flagged `quoteVerified: false`, never silently dropped — at `POST /api/projects/:id/review` and `GET /api/projects/:id/reviews`, stored as a `review` artifact with version/usage/audit rows. The verdict and findings are the model's opinion, shape-validated only — an honest label, not a correctness claim.
- **Git snapshot history (Development Studio, tranche 5)** — a git tab snapshots the project's files (their extracted text) as commits identified by **real git SHA-1s** (git's exact object format: blobs, flat tree, commit object), shows working changes with capped line diffs, diffs commits against their parents, restores a commit's snapshot (never auto-committed), and exports a ZIP containing a genuine `.git` repository (single linear `main` branch) that git itself can read — `POST /api/projects/:id/commits`, `GET /api/projects/:id/commits/:commitId(/diff|/export)`, `POST .../restore`, `GET /api/projects/:id/git/status`. Cost is honestly zero (accounted as `git_commit` with 0 credits). Not the git binary, not hosting: no remotes, no push/pull, no branches or merges; binary fidelity is lost upstream at extraction (the export carries the text layer).
- **Unified data layer** — repository code targets the dialect-neutral `DataStore` interface; SQLite driver fully tested; **real migrations**: one ordered registry for both dialects, a `schema_migrations` ledger, transactional pending-only application, and safe convergence of pre-existing databases. `GET /api/health` reports the live schema state.
- **Usage transparency** — per-call records: provider, model, tokens, credits, latency; user-visible summaries and a credits balance.
- **Web client** — Arabic-first RTL (English LTR included), dark/light themes with the NOVA design tokens, landing page, auth, dashboard, project workspace (chat / files / memory / history / artifacts / usage). Every button calls a real API endpoint — no decorative UI.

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
npm test           # 76 unit + integration tests
```

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — layers, data flow, key decisions (ADRs)
- [docs/API.md](docs/API.md) — full endpoint reference
- [docs/SECURITY.md](docs/SECURITY.md) — implemented controls and threat model notes
- [docs/ROADMAP.md](docs/ROADMAP.md) — what is done and what comes next (Phases 2+)
- [CONTRIBUTING.md](CONTRIBUTING.md)

## Honest limitations (not yet built)

Creative studio image editing covers prompt-driven edits of the whole image only — **masks, inpainting regions and variations are not built**; the Development Studio sandbox is node:vm isolation for accidents, **not** a security boundary against hostile users — containers/seccomp are future work, and the sandbox runs synchronous JavaScript only (no async, no stdin/env/files) with transient, unstored runs; repository analysis sees only the extracted text of the project's uploaded files within documented caps (the included/truncated/skipped counts are reported and stored, and the findings are advisory prose from a model — shape-validated, not fact-checked), and it needs a capable external provider (an unconfigured deployment answers a clear 502 rather than fabricating an analysis); generated tests **exercise an inlined copy of the snapshot's logic, never the live files** (the sandbox has no module system), with honest per-case outcomes but no coverage claim, and generation likewise needs a capable external provider; the code review agent's quote verification proves the cited text exists in the snapshot — not that the finding drawn from it is correct, its verdict and findings are the model's opinion (shape-validated only), and it is a single-pass model review, not the Phase 6 agent runtime (roles, permissions, step/cost budgets, approval gates not built); the git snapshot history is a text-layer VCS with real git object hashes — not the git binary and not hosting (no remotes, push/pull, branches or merges; restore deletes files absent from the target commit, recoverable through the commits themselves); agents/automation, video/audio, integrations, billing, admin console, MFA, and multi-tenant organizations are **not** implemented in this phase — see ROADMAP. The local engine is deterministic and labeled as such in its outputs; it does not pretend to be a large language model, and it cannot generate images (the image endpoints need a configured media provider, otherwise they answer 503) or fill a deck outline (deck generation likewise needs a capable external provider and answers a clear 502 otherwise). The branding kit influences image and deck prompts as plain-text guidance — providers vary in adherence, so nothing claims brand enforcement; the kit's palette does drive the deck PDF's accent color, which is our own renderer and therefore really enforced. Deck templates are fixed outlines in code (not user-editable), the PDF renderer is text-based layout (no charts, icons or images inside the deck, no PPTX export), and deck costs are reported after the completion with no pre-estimate.

Also honest, at the data/export level: PDF export embeds the full Amiri font per file (no subsetting) with presentation-forms Arabic shaping — GSUB/GPOS refinements and full UAX #9 bidi are not implemented, so inspect one Arabic export on first deployment; and the Postgres driver (`PostgresStore`, `NOVA_DB_DRIVER=postgres`) is unit-tested against a fake pool but never exercised against a live Postgres server in CI — SQLite is the fully tested driver.

## License

MIT
