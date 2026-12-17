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
- ~~The Postgres adapter ships schema + connection factory; repository code still targets the SQLite interface (unified in Phase 3).~~ Resolved in the data-layer tranche below.

## Done — Phase 3 (Model Gateway expansion, tranche 1)

- ✅ Provider health checks — `GET /api/models/health` probes every registered model in parallel (OpenAI-compatible `GET /models` with 5s timeout; local engine always healthy; unprobed models report enabled state)
- ✅ Retries with exponential backoff — per-model retries (default 1, 400 ms base, jitter) before falling back down the ranked chain; configurable via `NOVA_MAX_RETRIES`
- ✅ Structured outputs (JSON) — `responseFormat: "json"` chat option; `response_format: json_object` for capable providers, JSON envelope from the local engine, orchestrator-side JSON validation in the pipeline
- ✅ Per-task routing profiles — `profile` ∈ quality/balanced/economy on chat requests and in the gateway; complexity-derived defaults (simple → economy, standard → balanced, deep → quality); `preferCost` preserved as the economy profile
- ✅ Phase-3 tranche-1 test suite (extractJson, profile ordering, retry/backoff, health aggregation, JSON envelope + validation, HTTP health endpoint)

## Done — Phase 3 (Model Gateway expansion, tranche 2)

- ✅ Cost budgets per user/project — `budget_credits` columns (SQLite migration + Postgres parity), `PATCH /api/me` and `budgetCredits` on `PATCH /api/projects/:id`; soft limits only: pre-execution cost estimates and 80%/100% spend warnings ride every chat response (`budget` object) and `GET /api/usage/summary` (`budgets`), never blocking the hard credit limit
- ✅ Multi-Model Evaluation (MME) — `mme: true` chat option; top-3 ranked external models run in parallel, scored by a deterministic heuristic (language match, length adequacy, structure, JSON validity), best answer returned with a full `evaluation` report (candidates, failures, chosen, reason); degrades to the standard fallback chain when candidates fail; streaming delivers the winning text as a single delta
- ✅ Phase-3 tranche-2 test suite (budget migration/setters/spend/warnings, cost estimator, heuristic scorer, MME selection + fallback, orchestrator integration, HTTP + SSE coverage)

## Done — Phase 3 (Model Gateway expansion, tranche 3)

- ✅ Tool calling (project tools) — `useTools: true` chat option; four server-side tools scoped to the project (`search_knowledge` FTS5, `list_memory`, `list_files`, `read_file`) offered to the model in the OpenAI-compatible function shape; the orchestrator executes requested calls, feeds JSON results back for up to 3 model → tools → model rounds, caps the loop with a warning, reports every call in `toolUsage`, and honestly warns when the local engine cannot call tools
- ✅ Phase-3 tranche-3 test suite (tool definitions/execution + ownership scoping, adapter wire mapping of tool messages + tool_calls parsing, local-engine behavior, orchestrator loop + cap + refused calls, HTTP + SSE coverage)

## Done — Phase 3 continued (data layer: repository unification + real migrations)

- ✅ Unified data layer — repository code (auth, budgets, search, tools, artifacts, routes, orchestrator) now targets the dialect-neutral `DataStore` interface (`src/store/types.ts`) instead of `node:sqlite` directly; SQL in repository code follows a portability contract (positional `?` placeholders, `insert()` returns the new row id without RETURNING, explicit ISO-8601 timestamps, driver features behind `capabilities.fts`)
- ✅ SQLite driver over the interface (`src/store/sqlite.ts`, fully implemented and CI-tested) with a `prepare`/`raw` escape hatch for tests only
- ✅ Real migrations — one ordered registry for both dialects (`src/store/migrations.ts`), a `schema_migrations` ledger per database, pending-only application each inside its own transaction, pre-ledger (legacy) databases converge as no-ops with the ledger back-filling, and `migrationStatus()` reporting applied/pending/latest
- ✅ Schema state over HTTP — `GET /api/health` now reports driver, capabilities and the migration ledger
- ✅ Postgres parity at the schema level — the same versioned registry drives the Postgres ledger (`applyPostgresMigrations`, `src/store/postgres.ts`); the async `PostgresStore` driver now exists as a follow-up tranche below
- ✅ Phase-4 test suite (registry integrity, fresh/legacy ledger convergence, reopen idempotency, interface + transaction semantics, budget/search through the interface, /api/health schema report)
- ✅ PostgresStore async driver over the unified interface — `src/store/postgres.ts` now serves live traffic behind `NOVA_DB_DRIVER=postgres`: the whole `DataStore` interface is asynchronous (SQLite resolves immediately), `?` placeholders translate to `$n` outside string literals, `insert()` appends `RETURNING id`, and transactions check out a dedicated client bound per async context (concurrency-safe; nested transactions rejected). Honest limitations: no live Postgres server is exercised in CI — the driver is unit-tested against an injected fake pool (placeholder translation, RETURNING id, transaction binding/rollback, migration runner), so a real Postgres deployment should run the full suite against its server once; `capabilities.fts` is false on this driver, knowledge search uses the portable LIKE fallback (LIKE is case-sensitive on Postgres for ASCII, Arabic unaffected).

- ✅ Embedded Unicode (Arabic-capable) font for PDF export — Amiri Regular 1.002 (SIL OFL, `src/exports/fonts/`) is embedded in every PDF as a CIDFontType2 with Identity-H encoding; Arabic text is shaped via Unicode presentation forms (`src/exports/arabic.ts`), laid out with a simplified run-based bidi algorithm (RTL lines right-aligned), wrapped with real font metrics, and mapped back to Unicode via a ToUnicode CMap. Honest limitations: the full font is embedded (no subsetting, ~431 KB per PDF); shaping is presentation-forms based (Amiri maps 140/144 in cmap; the 4 gaps are unassigned codepoints) — GSUB calligraphic alternates, GPOS mark positioning and kerning are not applied (harakat render as zero-advance overlays); the bidi algorithm is run-based, not full UAX #9; and CI verifies structure (valid xref, embedded stream equals the source font, glyph ids match the cmap) — it does not render pixels, so a first real deployment should eyeball one Arabic export.

## Done — Phase 4 (Creative Studio, tranche 1)

- ✅ Image generation via registered media providers — `src/gateway/image-registry.ts` (`ImageGateway`: a ranked chain per request — quality first, then cost — size-aware filtering, per-model retries with exponential backoff and fallback down the chain) and `src/gateway/image-adapter.ts` (OpenAI-compatible `POST /images/generations` asking for inline `b64_json`, configured via `NOVA_IMAGE_*` env vars falling back to the shared OpenAI settings). Generated images are stored as project artifacts of kind `image` (base64 PNG in the artifact content with an initial `artifact_versions` row), served as PNG bytes at `GET /api/artifacts/:id/image`, listed without their heavy content at `GET /api/projects/:id/images`, and recorded as `usage_events` rows (`image_generation`) so the existing usage summary and budget warnings cover them; the web client gained an images tab (prompt, size, gallery with previews and downloads). Honest limitations: **no local fallback** — the local economy engine cannot draw, so an unconfigured deployment returns a clear 503 instead of fabricating an image; generation only — editing/variations (`/images/edits`) and multi-image batches are not implemented; the cost is a flat per-image value (`NOVA_IMAGE_COST_PER_IMAGE`, default 4 credits) with no token accounting; images live inline in the database as base64 (~1.33× the PNG size — no binary object store yet); the adapter requires inline `b64_json` and does not fetch provider URLs; CI exercises a stub provider — no live media provider is called anywhere; and the project-scope budget spend still sums chat messages only (image cost is visible in the user scope and the usage summary).

## Done — Phase 4 (Creative Studio, tranche 2)

- ✅ Branding kit per project (colors, fonts, assets) feeding design prompts — migration `branding-kit` (version 5, both dialects) adds a per-project kit: named palette (≤ 12 colors, `#RRGGBB` validated and normalized), font list (≤ 8), tone-of-voice note and typed asset references (`logo|image|icon`, optionally bound to a file of the same project — foreign files are rejected). `PUT /api/projects/:id/branding` validates and upserts (one row per project, audited), `GET /api/projects/:id/branding` returns the parsed kit or an honest empty default. The kit feeds design prompts: image generation on a project with a kit appends `buildBrandPrompt()` — a compact Arabic/English style block (brand name, palette hexes, fonts, tone, logo names) — after the user prompt, verified end-to-end against a stub provider. Web client gained a branding tab (palette rows with live swatches, fonts, tone, assets bound to project files). Honest limitations: colors/fonts/assets are stored as JSON inside TEXT columns (both drivers carry them; normalization is future work); the style block is plain-text guidance — image providers vary in how well they follow it, and nothing claims brand *enforcement*; only logo-kind assets ride the image prompt (icons/images stay metadata for later tranches); asset binary bytes are not embedded in prompts, only their names.

## Done — Phase 4 (Creative Studio, tranche 3)

- ✅ Presentation and infographic templates — `src/creative/templates.ts` is a zero-dependency registry of structured outlines (pitch, report, education — kind `slides` with a title page + one page per section; one infographic — kind `infographic` flowing on a single page), each a fixed list of `text|bullets|stats` sections with documented caps (title 120, topic 400, heading 100, text 800, ≤ 6 bullets/stats with per-item caps). `src/creative/decks.ts` generates: topic ≤ 400 chars, `buildDeckPrompt()` produces a strict JSON-outline prompt in the request's language (topped by the branding style block when the kit has content), the gateway is asked for a `response_format: json_object` completion, and `validateDeckDocument()` checks the parsed answer structurally against the outline — a mismatch fails the whole generation with a clear 502 and nothing is stored (mirroring the images no-fallback policy: the local economy engine's envelope can't fill an outline, so unconfigured deployments fail honestly instead of fabricating a deck); over-length content is trimmed to the caps instead of rejected. Valid decks are stored as artifacts of kind `deck` (JSON content) with an `artifact_versions` row, `usage_events` (`deck_generation`) and an audit entry, listed at `GET /api/projects/:id/decks`, and exported via `src/exports/deck.ts` — a text-based vector PDF reusing the Amiri shaping/RTL machinery with the brand palette's first valid color as the accent — at `GET /api/artifacts/:id/deck.pdf` (session or `?token=`). `GET /api/deck-templates` serves the catalog. The web client gained a decks tab (template picker with descriptions, topic box, deck list with PDF download links). Honest limitations: templates are fixed outlines in code, not user-editable documents; the renderer is text layout only — no charts, icons or images inside the PDF and no PPTX export; deck cost is reported after the completion with no pre-execution estimate (output size is model-decided); CI exercises a stub chat provider — no live provider is called; budget warnings ride the response's `budget.warnings` post-completion.

## Done — Phase 4 (Creative Studio, tranche 4)

- ✅ Image editing — the `ImageGateway` (`src/gateway/image-registry.ts`) gained a separate edit chain: models declare `canEdit` (reported honestly in the descriptors, never assumed), the chain filters by the same size rules and ranks by quality then edit cost (`costPerEdit`, defaulting to the generation cost, env `NOVA_IMAGE_COST_PER_EDIT`), with the same per-model retries and chain fallback as generation. The OpenAI-compatible adapter (`src/gateway/image-adapter.ts`) calls `POST {base}/images/edits` as multipart/form-data — the source PNG rides a file part, `response_format: b64_json` keeps the bytes inline, and the URL-only form fails honestly. `editProjectImage()` (`src/creative/images.ts`) checks ownership and kind on the stored source, applies the same prompt caps as generation, appends the branding style block as guidance, and stores the result as a **new** `image` artifact — editing is non-destructive; the source stays untouched and the linkage is recorded in the version note, the `image.edit` audit row and the report's `source` field. The cost is a `usage_events` row (`image_edit`) with pre/post budget warnings, listed among the regular project images. Route: `POST /api/projects/:id/images/:artifactId/edit`; the web client gallery gained an edit button with an inline prompt box. Honest limitations: prompt-driven edits of the whole image only — no mask uploads, no inpainting regions, no variations endpoint; a generation-only deployment reports a clear 503 for edits and never silently substitutes a fresh generation; flat per-edit cost with no token accounting; CI exercises a stub media provider — no live provider is called anywhere.

## Done — Phase 5 (Development Studio, tranche 1)

- ✅ Code workspace with sandboxed execution — `src/devstudio/sandbox.ts` runs a user-submitted JavaScript snippet in a fresh V8 context (`node:vm`) with hard caps: script ≤ 64 000 chars, wall clock ≤ 5000 ms (default 2000, request-tunable), console capture and serialized result each ≤ 64 KB with explicit truncation markers. The context is nearly empty by construction — a null-prototype sandbox object carrying only a capturing `console`, plus node:vm's own context-local intrinsics — so `process`, `require`, `fetch`, timers, files and network are absent, and the classic constructor-chain escape fails because the context's `Function` cannot see host objects (covered by dedicated tests). `src/devstudio/service.ts` validates the input, records a `usage_events` row (`code_execution`, provider `nova-local`, model `sandbox-vm`, cost 0 — local execution is free and reported as such) and a `code.run` audit row, and stores nothing as an artifact: runs are transient. Route: `POST /api/projects/:id/code/run` (a failing snippet is a 200 with `ok: false` and a structured error — syntax, runtime and timeout kinds); the web client gained a code tab (monospace editor, run button, logs/result/error panel with duration). Honest limitations: node:vm is officially **not a security mechanism** — this is defense-in-depth against accidents, and OS-level isolation (containers/seccomp) is explicitly future work; synchronous execution only (no timers or event loop in the context, top-level `await` is a syntax error — async is not claimed); no stdin/argv/env/file system; runs are not stored.

## Done — Phase 5 (Development Studio, tranche 2)

- ✅ Repository analysis (model-driven) — `src/devstudio/analysis.ts` analyzes the files uploaded to a project: `buildRepositorySnapshot()` caps what the model sees (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall) and reports included/truncated/skipped counts honestly, `buildAnalysisPrompt()` produces a strict JSON-outline prompt in the request's language (optional `focus` question ≤ 1 000 chars), and `validateAnalysisDocument()` checks the answer structurally — a non-object answer or a missing summary fails with a clear 502 and nothing is stored (the deck/image no-fallback policy), while over-length text is trimmed, lists capped (≤ 8 languages, ≤ 10 stack, ≤ 12 findings, ≤ 8 suggestions), unknown severities degrade to `info`, and findings without a description are dropped rather than invented. A valid analysis is stored as an artifact of kind `analysis` (JSON content + `artifact_versions` row), accounted as `repository_analysis` in `usage_events` plus a `repo.analyze` audit row, with the budget status riding the report. Routes: `POST /api/projects/:id/analyze`, `GET /api/projects/:id/analyses`; the web client gained an analysis tab (focus box, run, summary/languages/stack/findings/suggestions panel, previous analyses with view). Honest limitations: the "repository" is the extracted text of the project's uploaded files (binary formats lose fidelity at extraction, and the model sees only the capped snapshot — the counts ride the stored artifact so a capped analysis never presents itself as complete); the analysis needs a capable external provider (the local economy engine's envelope cannot fill the outline — an unconfigured deployment answers a clear 502 instead of fabricating one); and the validation checks the shape of the answer, not the technical accuracy of the findings — the analysis is advisory prose from a model.

## Done — Phase 5 (Development Studio, tranche 3)

- ✅ Test generation (model-driven, executed in the sandbox) — `src/devstudio/testgen.ts` asks the chat gateway for a strict JSON suite of **self-contained** test cases (no imports, no top-level await, the logic under test inlined by quoting the tranche-2 snapshot, optional target file that must belong to the project, optional focus ≤ 1 000 chars), then **executes every usable case in the tranche-1 sandbox** (`node:vm`, 1-second wall clock each) and records the outcome honestly per case: ran with its completion value, thrown failure, `SyntaxError` or `TimeoutError` — a failing or broken generated case is reported as-is, never hidden or "fixed". Structural mismatch (non-object answer, empty list, no usable case) fails with a clear 502 and nothing is stored; usable cases are capped (≤ 12, name ≤ 120, code ≤ 4 000). A valid suite is stored as an artifact of kind `tests` (JSON content + `artifact_versions` row), accounted as `test_generation` in `usage_events` plus a `tests.generate` audit row, with the budget status riding the report. Routes: `POST /api/projects/:id/tests/generate`, `GET /api/projects/:id/tests`; the web client gained a tests tab (target picker from the project's files, per-case outcome badges with code and error, previous suites with view). Honest limitations: **cases exercise a quoted copy of the target logic, never the live files** — the sandbox has no module system, so the model inlines the logic from the snapshot and drift between the snapshot and the real code is invisible to the run (the prompt demands the model say so in its notes); execution is the tranche-1 sandbox (synchronous only, defense against accidents, not a security boundary); captured console output is not persisted (only outcomes); generation needs a capable external provider (unconfigured deployments answer a clear 502 instead of fabricating a suite); and structural validation checks the shape of the cases, not their coverage or quality.

## Next

(nothing blocked — remaining Development Studio items: review agent, git integration, then Phase 6)

## Phase 4 — Creative Studio

- ✅ Image generation via registered media providers (tranche 1; editing delivered in tranche 4)
- ✅ Branding kit per project (colors, fonts, assets) feeding design prompts (tranche 2 above)
- ✅ Presentations and infographic templates (tranche 3 above; PPTX export and richer layout not built)

## Phase 5 — Development Studio

- ✅ Code workspace with sandboxed execution (tranche 1 above; node:vm-based isolation — containers not built, honestly)
- ✅ Repository analysis, model-driven over a capped, honestly-counted snapshot (tranche 2 above)
- ✅ Test generation, model-driven and executed in the sandbox with honest per-case outcomes (tranche 3 above)
- Review agent
- Git integration

## Phase 6 — Agents & Automation

- Agent runtime with roles, permissions, step/cost budgets, human approval gates
- Workflow builder, triggers, scheduled tasks, integrations hub (OAuth)

## Phase 7 — Scale & Governance

- Admin console (users, usage, costs, errors), rate limiting, MFA, RBAC/teams,
  billing (subscriptions + credits), backups, observability stack
