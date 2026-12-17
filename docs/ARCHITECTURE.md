# NOVA AI STUDIO — Architecture

Version 0.2 — updated through the data-layer unification (repository code on the unified `DataStore` interface + real, versioned migrations). References the master directive's principle: *start as a modular monolith; split into services only when evidence demands it.*

## System shape

```
┌────────────────────────────────────────────────────┐
│  Web client (apps/api/public) — vanilla JS SPA     │
│  Arabic-first RTL, dark/light, NOVA design tokens  │
└──────────────────────┬─────────────────────────────┘
                       │ REST (JSON, Bearer sessions)
┌──────────────────────▼─────────────────────────────┐
│  HTTP layer (src/router.ts, src/server.ts)         │
│  minimal router · security headers · static files  │
├────────────────────────────────────────────────────┤
│  Routes (src/routes/routes.ts)                     │
│  auth · projects · memory · files · chat · usage   │
│  artifacts · search · tools · budgets · images     │
│  branding · decks · code · analysis · tests ·      │
│  review                                            │
├────────────────────────────────────────────────────┤
│  Development Studio (src/devstudio/)               │
│  sandbox.ts (isolated vm runs, caps)               │
│  service.ts → code_execution (cost 0) + audit     │
│  analysis.ts → repository_analysis + artifact      │
│  testgen.ts → test_generation, cases run in vm     │
│  review.ts → code_review, verified quotes         │
├────────────────────────────────────────────────────┤
│  Orchestrator (src/orchestrator/)                  │
│  understand → plan → execute → validate → deliver  │
├────────────────────────────────────────────────────┤
│  Model Gateway (src/gateway/)                      │
│  registry · routing policy · adapters · fallback   │
│  ├─ OpenAI-compatible adapter (env-configured)     │
│  ├─ ImageGateway (image-registry.ts · media)       │
│  │   ranked chain · retries · no local fallback    │
│  │   edit chain (canEdit) · edits never degrade    │
│  └─ NOVA Local Economy Engine (always available)   │
├────────────────────────────────────────────────────┤
│  Creative services (src/creative/)                │
│  images.ts → "image" artifacts + usage            │
│   + non-destructive edits (tranche 4)             │
│  branding.ts → per-project kit → design prompts   │
│  templates.ts + decks.ts → "deck" artifacts       │
│  exports/deck.ts → deck PDF (Amiri, brand accent)  │
├────────────────────────────────────────────────────┤
│  Data layer (src/store/ — unified DataStore)        │
│  types.ts (interface) · sqlite.ts (driver)         │
│  migrations.ts (versioned, schema_migrations)      │
│  users · sessions · projects · conversations       │
│  messages · project_memory · files · artifacts     │
│  usage_events · audit_log                          │
└────────────────────────────────────────────────────┘
```

## Request flow (chat)

1. `POST /api/projects/:id/chat` — authenticate via session token, verify project ownership.
2. **Understand** — detect language (Arabic/Latin ratio), classify task kind (ar/en keyword maps), estimate complexity.
3. **Assemble context** — last 20 project-memory entries + texts of the project's files (explicit `fileIds` or the 5 newest with extracted text), capped at 24 000 chars.
4. **Plan** — explicit ordered steps (deep tasks get an extra decomposition step); returned to the client for transparency.
5. **Execute** — gateway routes to the ranked model chain (quality·0.55 + speed·0.25 − cost penalty; local engine always last); first successful completion wins.
6. **Validate** — non-empty, length, Arabic-language consistency, local-engine warning.
7. **Deliver** — persist user + assistant messages, usage event, deduct credits, return plan + completion + validation report.

## Key decisions (ADR summaries)

- **ADR-001 Modular monolith, zero runtime dependencies.** Node 22 built-ins cover HTTP, SQLite and crypto. No supply-chain surface, guaranteed reproducible installs. Extract services later if load demands.
- **ADR-002 node:sqlite over an external DB server, behind a unified interface.** For the MVP core and self-hosting simplicity. Since Phase 4, repository code targets the dialect-neutral async `DataStore` interface (`src/store/types.ts`); SQLite (`src/store/sqlite.ts`) is the fully tested driver and PostgreSQL serves traffic through `PostgresStore` (`src/store/postgres.ts`, behind `NOVA_DB_DRIVER=postgres`, unit-tested against a fake pool — no live Postgres server in CI). Transactions on Postgres check out a dedicated client bound per async context. Schema changes go through the versioned migration registry (`src/store/migrations.ts`) with a `schema_migrations` ledger.
- **ADR-003 Local Economy Engine as permanent fallback.** Routing always ends with the deterministic local engine, so a dead/expensive provider never makes the platform unusable — a non-negotiable principle of the directive.
- **ADR-004 Memory is structured rows, not a text blob.** Typed entries (`decision|requirement|preference|fact|issue`) with upsert semantics, user-editable and deletable — satisfying the "viewable, editable, deletable" memory requirement.
- **ADR-005 Sessions in the database, not JWTs.** Server-side revocation (logout), expiry cleanup, no secret rotation problem in this phase.
- **ADR-006 Amiri (SIL OFL) embedded in the PDF exporter.** The zero-dependency PDF writer embeds the full Amiri Regular TTF (carried as a base64 source constant in `src/exports/fonts/`, license alongside) as CIDFontType2/Identity-H; Arabic shaping uses presentation forms (Amiri maps them in cmap) and a run-based bidi layout (`src/exports/arabic.ts`), avoiding a GSUB/GPOS shaper while keeping honest limits documented in API.md (no subsetting, no calligraphic alternates, no full UAX #9).
- **ADR-007 Image generation is a separate media gateway with no local fallback.** Unlike chat (ADR-003), the local economy engine cannot generate images, so the `ImageGateway` (`src/gateway/image-registry.ts`) deliberately registers no guaranteed fallback: an unconfigured deployment answers the image endpoints with an honest 503 rather than fabricating a placeholder. Media providers are ranked per request (quality, then cost), filtered by the requested size, retried with exponential backoff and fallen back down the chain — the chat gateway's policies. Generated images are stored as project artifacts of kind `image` (base64 PNG inline in the artifact content, both drivers carry it in TEXT) and accounted as `usage_events` rows (`image_generation`), so usage summaries and budget warnings need no special case.
- **ADR-009 Deck templates are fixed outlines in code, filled by a model and strictly validated; rendering is ours.** `src/creative/templates.ts` is a zero-dependency registry of structured outlines (pitch, report, education slides + one infographic; `text|bullets|stats` sections with documented caps), not user-editable documents. `generateProjectDeck()` (src/creative/decks.ts) builds a strict JSON-outline prompt (topped by the branding style block when the kit has content, mirroring images), requires a `response_format: json_object` completion, and validates the parsed answer structurally against the outline — a mismatch fails the whole generation with a clear 502 and nothing stored (the local economy engine's envelope can't fill an outline, so unconfigured deployments fail honestly like images, per ADR-007's no-fallback policy). Valid decks are stored as artifacts of kind `deck` (JSON) + an `artifact_versions` row + `usage_events` (`deck_generation`), and exported via `src/exports/deck.ts` — a server-side text-based vector PDF reusing the Amiri shaping/RTL machinery with the brand palette's first color as accent. Influence over prompts is guidance; influence over our own renderer is enforcement, and the docs say which is which.
- **ADR-010 Image editing is a separate capability chain, non-destructive by design, and never degrades to generation.** The `ImageGateway` keeps an `editChain` distinct from the generation chain: only models that declared `canEdit` (and actually expose an `edit` function) are candidates, with the same ranking, size filtering, retries and fallback policies. When nothing configured can edit, the endpoint answers a clear 503 — and it never silently serves a fresh text-to-image generation pretending to be an edit, just as the gateway never fabricates a placeholder (ADR-007). `editProjectImage()` (src/creative/images.ts) loads the stored source artifact with ownership checked, sends its PNG bytes to the OpenAI-compatible `POST /images/edits` endpoint as multipart form-data (inline `b64_json` response), and stores the result as a **new** `image` artifact — the source is never modified or replaced; the linkage lives in the new artifact's version note, the `image.edit` audit row and the report's `source` field. Honest scope: prompt-driven edits of the whole image; masks, inpainting regions and variations are documented as not built.
- **ADR-011 Sandbox first, honestly: node:vm isolation for accidents, not adversaries — containers are explicitly future work.** Phase 5's code workspace (`src/devstudio/sandbox.ts`) executes user snippets in a fresh V8 context with hard caps (script ≤ 64 KB, wall clock ≤ 5 s, logs/result ≤ 64 KB each with explicit truncation markers). The context is nearly empty by construction: a null-prototype sandbox object carrying only a capturing `console`, and node:vm's own context-local intrinsics — so `process`, `require`, `fetch`, timers, files and network are absent, and the classic constructor-chain escape fails because the context's `Function` cannot see host objects (proven by a dedicated test). node:vm is officially documented as not a security mechanism, so the docs say exactly that: this is defense-in-depth against accidents; OS-level isolation (containers/seccomp) is the honest path for hostile workloads and remains future work. Execution is synchronous by design (no event loop in the context; top-level `await` is a syntax error — async is not claimed), runs are transient (no artifact stored), and accounting is honest: a `usage_events` row (`code_execution`, provider `nova-local`, cost 0) plus a `code.run` audit row — free, but visible.
- **ADR-008 The branding kit influences prompts as plain text, and does not pretend to enforce.** One kit per project (migration version 5: palette, fonts, tone, typed asset references scoped to the project's own files), validated at write time (`#RRGGBB` normalized, count and length caps) and upserted as a single row. When a project with a kit generates an image, `buildBrandPrompt()` appends a compact style block after the user prompt in the request's language. The block is guidance: providers vary in how well they follow it, so the documentation says *influence, not enforcement*; the user prompt still leads, the artifact name still comes from the raw prompt, and prompt-length validation still applies to the user prompt only.

## Data model

See `src/store/migrations.ts` (the versioned migration registry is the source of truth for both dialects; `src/db.ts` remains a compatibility facade). Ownership: every project/memory/file/conversation row carries `user_id` (or resolves to it through `project_id`) and every query filters/validates ownership before returning data.

Schema history (ordered registry, one ledger row per applied version in `schema_migrations`):

| Version | Name | Adds |
| --- | --- | --- |
| 1 | base-schema | users, sessions, projects, conversations, messages, project_memory, files, artifacts, usage_events, audit_log |
| 2 | artifact-versioning | artifact `version`/`updated_at` columns + `artifact_versions` |
| 3 | knowledge-fts | FTS5 index `knowledge_fts` + triggers + backfill (SQLite); GIN index over `files` (Postgres) |
| 4 | cost-budgets | nullable `budget_credits` on users and projects |

Migration semantics: pending migrations apply on open, each inside its own transaction, and are recorded in the `schema_migrations` ledger. Migrations 1-4 are idempotent (IF NOT EXISTS plus explicit column guards), so a database created before the ledger existed converges safely with its data untouched. Adding a schema change means appending version N+1 to the registry with SQL for both dialects — never editing an already-applied migration.

Data-layer portability contract (repository code): positional `?` placeholders, `insert()` returns the new row id without RETURNING in the SQL, explicit ISO-8601 timestamps, no dialect-specific functions, driver features behind `capabilities` (e.g. `fts` with a LIKE fallback).

## Design system tokens

`#10131C` Deep Intelligence (dark canvas) · `#6F63F6` Nova Violet (primary) · `#181E2B` Studio Layer (surfaces) · `#F5F7FA` Light Canvas — defined as CSS variables in `apps/api/public/styles.css` with dark/light switching and RTL/LTR direction switching.
- **ADR-012 Repository analysis is model-driven over a capped, honestly-counted snapshot — advisory, never fabricated.** Phase 5's analysis service (`src/devstudio/analysis.ts`) treats the project's uploaded files as the repository: `buildRepositorySnapshot()` caps what the model sees (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall) and reports exactly what was included, truncated and skipped — those counts ride the prompt, the report, the audit row and the stored artifact, so a capped analysis can never present itself as complete. The strict JSON-outline prompt (Arabic or English, optional focus question) goes through the chat gateway as `taskKind: analysis` with `responseFormat: json`; `validateAnalysisDocument()` checks the answer structurally (missing summary or a non-object answer → a clear 502 with nothing stored, mirroring the deck and image no-fallback policy) and normalizes the rest to documented caps (trims over-length text, caps the lists, degrades unknown severities to `info`, drops findings without a description instead of inventing content). The validated analysis is stored as an `analysis` artifact with a version row, accounted as `repository_analysis` in `usage_events` plus a `repo.analyze` audit row, and the web client gained an analysis tab (focus box, run, findings/suggestions panel, previous analyses with view). Honest scope: files are seen through their extracted text only (binary fidelity is lost upstream at extraction), the validation checks shape — not the technical accuracy of the findings — and an analysis is advisory prose from a model, labeled as such.
- **ADR-013 Generated tests run in the tranche-1 sandbox against a quoted copy of the logic — outcomes are recorded, never hidden.** Phase 5's test generation (`src/devstudio/testgen.ts`) feeds the analysis snapshot (plus an optional target file that must belong to the project) to the chat gateway as a strict JSON outline demanding **self-contained** cases: no imports, no top-level await, the logic under test inlined by quoting the snapshot, failures explicit with `throw`. `validateTestSuiteDocument()` then EXECUTES every usable case in the `node:vm` sandbox (1-second wall clock each) and stores the outcome per case — ran with its completion value, thrown failure, `SyntaxError`, or `TimeoutError` — so a broken or failing generated case is reported as-is, never silently dropped or "fixed". Structural mismatch (non-object answer, empty case list, no usable case) fails with a clear 502 and nothing is stored, mirroring the deck/analysis no-fabrication policy. The suite is stored as a `tests` artifact with a version row, accounted as `test_generation` in `usage_events` plus a `tests.generate` audit row; routes `POST /api/projects/:id/tests/generate` and `GET /api/projects/:id/tests`; the web client gained a tests tab (target picker from the project's files, per-case outcome badges with code and error, previous suites with view). Honest scope: the sandbox has no module system, so cases exercise an inlined copy of the snapshot's logic — never the live files, and drift is invisible to the run; execution is synchronous-only defense against accidents (the tranche-1 residual limits apply); captured console output is not persisted; and structural validation checks the shape of the cases, not their coverage or quality — that remains the model's to own.
- **ADR-014 Code review is a single-pass model answer under a perspective mandate, with mechanically verified quotes — an opinion, honestly labeled, not the Phase 6 agent runtime.** Phase 5's review service (`src/devstudio/review.ts`) reviews the project's capped analysis snapshot (optional target file that must belong to the project) through the chat gateway as `taskKind: analysis` with `responseFormat: json`, under an explicit perspective mandate — `general`, `security`, `performance` or `maintainability`, each with its own Arabic/English mandate text — and returns a verdict (`approve`/`request_changes`/`comment`), a summary, findings and suggestions. Every finding must quote the snapshot verbatim; `verifyQuote()` checks each quote mechanically as a substring against the snapshot, and a citation that cannot be found is KEPT and flagged `quoteVerified: false` with `quoteFile: null`, never silently dropped — a fabricated citation stays visible for what it is. `validateReviewDocument()` fails structurally broken answers (non-object, no summary, unknown verdict) with a clear 502 and nothing stored, and normalizes the rest to documented caps (summary ≤ 600, ≤ 16 findings with quote ≤ 300/description ≤ 800/suggestion ≤ 600/area ≤ 60, ≤ 8 suggestions of ≤ 400 chars, unknown severities degrade to `info`, findings without a quote or description are dropped rather than invented). The review is stored as a `review` artifact with a version row, accounted as `code_review` in `usage_events` plus a `review.run` audit row; routes `POST /api/projects/:id/review` and `GET /api/projects/:id/reviews`; the web client gained a review tab (target and perspective pickers, verdict badge, findings with severity and quote-verified badges — green with file name, orange for unverified — previous reviews with view). Honest scope: quote verification proves the cited text exists in the snapshot — not that the finding drawn from it is correct; the verdict and findings are the model's opinion, shape-validated only; the review sees only the capped snapshot (included/truncated/skipped counts ride prompt, report and artifact); and the Phase 6 agent runtime (roles, permissions, step/cost budgets, human approval gates) is future work, not claimed here.
