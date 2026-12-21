# NOVA AI STUDIO — API Reference (through the unified data layer)

Base URL: `http://127.0.0.1:8787` — JSON bodies, UTF-8.
Auth: `Authorization: Bearer <token>` from register/login.
Download/export endpoints also accept `?token=<token>` as a query parameter (GET only), because plain navigation links cannot set headers.

Cross-cutting (every route): state-changing requests (POST/PUT/PATCH/DELETE) that declare a browser `Origin` unlike this deployment answer `403` before any route runs — see the CSRF/origin hardening section at the end.

## Auth

| Method | Path | Body | Notes |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | `{email, password, name}` | password ≥ 8 chars; returns `{token, user}` |
| POST | `/api/auth/login` | `{email, password}` | returns `{token, user}` |
| POST | `/api/auth/logout` | — | revokes the session |
| GET | `/api/me` | — | current user profile + credits |
| PATCH | `/api/me` | `{budgetCredits: number \| null}` | set/clear the user-level cost budget (soft limit, credits); null removes it |

## Projects

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects` | list own projects |
| POST | `/api/projects` | `{name, description?}` |
| GET | `/api/projects/:id` | ownership enforced |
| PATCH | `/api/projects/:id` | `{name?, description?, status?, budgetCredits?}` (status active/paused/archived; budgetCredits number or null) |
| DELETE | `/api/projects/:id` | cascades conversations, files, memory |

## Project memory

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/memory` | list entries |
| POST | `/api/projects/:id/memory` | `{kind, key, value}` — kind ∈ decision/requirement/preference/fact/issue; upserts on (project, kind, key) |
| DELETE | `/api/projects/:id/memory/:mid` | remove entry |

## Files

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/projects/:id/files` | `{name, mime, contentBase64}` ≤ 8 MB; malware boundary check (EICAR signature + executable magic → audited `422`, nothing stored — Phase 8, tranche 2); text/CSV/JSON/PDF text extraction |
| GET | `/api/projects/:id/files` | list with `extracted_chars` |
| GET | `/api/files/:id` | `{name, mime, text}` |
| DELETE | `/api/files/:id` | owner only |

## Chat & conversations

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/projects/:id/chat` | `{message, conversationId?, fileIds?, responseFormat?, profile?, mme?, useTools?}` — full orchestrator pipeline; project memory + files auto-included as context |
| POST | `/api/chat` | quick chat without a project; same options |
| POST | `/api/projects/:id/chat/stream` | **SSE streaming** variant of the pipeline (delta/done/error events) |
| POST | `/api/chat/stream` | **SSE streaming** quick chat |
| GET | `/api/projects/:id/conversations` | list |
| GET | `/api/conversations/:id` | full message history |

Chat response shape:

```json
{
  "plan": { "taskKind": "planning", "language": "ar", "complexity": "standard", "profile": "balanced",
            "steps": ["..."], "contextSources": ["ذاكرة المشروع (2 مدخلات)"] },
  "completion": { "text": "...", "provider": "nova-local", "model": "nova-local-economy-1",
                  "tokensIn": 12, "tokensOut": 210, "costCredits": 0, "latencyMs": 1 },
  "validation": { "passed": true, "checks": ["..."], "warnings": [] },
  "messageId": 42,
  "conversationId": 7
}
```

## Usage & system

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/usage/summary` | credits balance + per-provider/model/task aggregates + budget status (user and per project) |
| GET | `/api/models` | gateway registry: capabilities, quality, speed, costs, enabled |
| GET | `/api/health` | liveness + schema state: `db.driver`, `db.capabilities`, `db.migrations` (applied/pending/latest/upToDate) |

## Errors

Non-2xx responses are `{ "error": "<message>" }`. Statuses: 400 validation, 401 unauthenticated, 402 insufficient credits, 404 not-found/ownership, 409 conflict, 413 too large, 500 internal.

## Knowledge search (FTS5) — Phase 2

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects/:id/search?q=<query>` | full-text search across project files and memory; returns `{engine: "fts5" | "like", hits: [{kind, refId, projectId, title, snippet, score}]}` |

Backed by SQLite FTS5 with BM25 ranking (unicode61 tokenizer; Arabic and Latin supported); falls back to a LIKE scan if FTS5 is unavailable in the build.

## Artifacts (versioned outputs) — Phase 2

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/messages/:id/artifact` | `{name, kind?}` — save a chat message as artifact v1 (kind ∈ document/markdown/data/code) |
| GET | `/api/projects/:id/artifacts` | list project artifacts with current version |
| GET | `/api/artifacts/:id` | head content + version history |
| POST | `/api/artifacts/:id/versions` | `{content, note?}` — add a new version; becomes the head |
| DELETE | `/api/artifacts/:id` | delete artifact and all versions |
| GET | `/api/artifacts/:id/download?version=n` | raw Markdown download (head when version omitted) |
| GET | `/api/artifacts/:id/export/:format?version=n` | binary export; format ∈ md / docx / pdf / xlsx |

Export notes: DOCX and XLSX are valid OOXML packages built by a zero-dependency ZIP writer; PDF embeds the Amiri Regular font (SIL OFL) as a CIDFontType2 with Identity-H encoding, shapes Arabic through Unicode presentation forms, lays lines out with a simplified run-based bidi algorithm (RTL lines right-aligned) and wraps with real font metrics, with a ToUnicode CMap for text extraction. Honest limits: the full font ships in every PDF (no subsetting, ~431 KB per file); GSUB calligraphic alternates, GPOS mark positioning and kerning are not applied (harakat overlay at zero advance); the bidi algorithm is run-based, not full UAX #9. DOCX/XLSX/MD exports keep full Unicode.

## Storage backends — Phase 2, unified in the data-layer tranche

Default storage is SQLite (`node:sqlite`) with WAL, served through the dialect-neutral `DataStore` interface (`src/store/types.ts`) — repository code (auth, budgets, search, tools, artifacts, routes, orchestrator) never imports a driver directly. The interface is fully asynchronous (the pg client is inherently async; the SQLite driver resolves immediately without an event-loop hop). `NOVA_DB_DRIVER=postgres` selects the PostgreSQL adapter (`src/store/postgres.ts`): it loads `pg` lazily (`npm i pg` in `apps/api` for Postgres deployments only), applies pending migrations from the same ordered registry (`src/store/migrations.ts`) and serves traffic through `PostgresStore` — repository `?` placeholders translate to `$n`, `insert()` appends `RETURNING id`, and transactions run on a dedicated client bound per async context (concurrency-safe; nested transactions rejected). Pending migrations apply in order, each inside its own transaction, and every applied version is recorded in a `schema_migrations` ledger; databases created before the ledger converge safely as no-ops with the ledger back-filling.

Honest status: SQLite is the fully implemented, CI-tested driver. PostgresStore is implemented and unit-tested against an injected fake pool (placeholder translation, RETURNING id, transaction client binding and rollback, the migration runner), but no live Postgres server is exercised in CI — a real Postgres deployment should run the test suite against its server once. On this driver `capabilities.fts` is false, so knowledge search uses the portable LIKE fallback; LIKE is case-sensitive on Postgres for ASCII while SQLite is ASCII-insensitive (Arabic text is unaffected).

`GET /api/health` exposes the live schema state:

```json
{
  "status": "ok",
  "time": "2026-12-17T14:20:00.000Z",
  "db": {
    "driver": "sqlite",
    "capabilities": { "fts": true },
    "migrations": {
      "applied": [
        { "version": 1, "name": "base-schema" },
        { "version": 2, "name": "artifact-versioning" },
        { "version": 3, "name": "knowledge-fts" },
        { "version": 4, "name": "cost-budgets" }
      ],
      "pending": [],
      "latest": 4,
      "upToDate": true
    }
  }
}
```

`applied_at` timestamps exist per ledger row and are returned by the internal `migrationStatus()`; the HTTP view lists versions and names.

## Model Gateway expansion — Phase 3 (tranche 1)

### Provider health checks

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/models/health` | probes every registered model in parallel; auth required |

Response:

```json
{
  "models": [
    { "id": "gpt-4o-mini", "displayName": "External LLM (OpenAI-compatible)", "provider": "openai-compatible",
      "enabled": true, "health": { "ok": true, "latencyMs": 240, "detail": "HTTP 200", "checkedAt": "..." } },
    { "id": "nova-local-economy-1", "displayName": "NOVA Local Economy Engine", "provider": "nova-local",
      "enabled": true, "health": { "ok": true, "latencyMs": 0, "detail": "Local engine is always available", "checkedAt": "..." } }
  ]
}
```

OpenAI-compatible providers are probed with `GET <baseUrl>/models` (5s timeout). Models without a probe report their enabled state. The local engine is always healthy.

### Retries with backoff

Before falling back to the next model in the ranked chain, the gateway retries a failing provider with exponential backoff (default 1 retry per model, 400 ms base, ±25% jitter). Configure globally with `NOVA_MAX_RETRIES` (e.g. `NOVA_MAX_RETRIES=3`). The local engine stays the guaranteed final fallback.

### Structured outputs (JSON)

Chat requests accept `"responseFormat": "json"`. Capable providers receive `response_format: {type: "json_object"}`; the local engine wraps its answer in a JSON envelope `{taskKind, language, output, notice}`. The orchestrator validates the response: valid JSON adds a check ("JSON صالح"), invalid JSON fails validation with a warning.

### Per-task routing profiles

Chat requests accept `"profile"` ∈ `quality` / `balanced` / `economy`:

- `quality` — ranks output quality first (cost penalty low)
- `balanced` — default weighting (identical to previous behavior)
- `economy` — cheapest capable model first (identical to the legacy `preferCost` behavior)

When omitted, the orchestrator derives the profile from task complexity: simple → `economy`, standard → `balanced`, deep → `quality`. The chosen profile is returned in the response `plan.profile`.

## Cost budgets & Multi-Model Evaluation — Phase 3 (tranche 2)

### Cost budgets (soft limits)

Budgets are spending limits in credits, tracked per user (`PATCH /api/me`) and optionally per project (`budgetCredits` on `PATCH /api/projects/:id`). They never block an operation — the hard limit remains the credit balance (402). Their job is to warn:

- **Before**: when the estimated cost of a chat operation exceeds the remaining budget, the response `budget.warnings` says so (the operation still runs).
- **After**: when accumulated spend reaches 80% (`budgetWarnings` near-limit) or 100% of a configured budget.

Every chat response carries a `budget` object:

```json
{
  "budget": {
    "scopes": [
      { "scope": "user", "limit": 100, "spent": 8.5, "remaining": 91.5 },
      { "scope": "project", "limit": 50, "spent": 3.2, "remaining": 46.8 }
    ],
    "warnings": ["اقترب استهلاك ميزانية المستخدم من حده (85%)"]
  }
}
```

`GET /api/usage/summary` includes the same status as `budgets: { user: {limit, spent, remaining}, projects: [{id, name, limit, spent, remaining}] }`. `null` limits mean "no budget configured".

### Multi-Model Evaluation (MME)

Chat requests accept `"mme": true`. The gateway runs the top-3 ranked external models **in parallel** (the local engine is never an MME candidate — it is the fallback, not a competitor), scores every successful response with a **deterministic heuristic** (language match, length adequacy, structure, JSON validity when requested — not an LLM judge), and returns the best answer. Responses carry an `evaluation` object:

```json
{
  "evaluation": {
    "candidates": [{ "model": "gpt-4o-mini", "provider": "openai-compatible", "score": 6, "costCredits": 0.4, "latencyMs": 812 }],
    "failed": [{ "model": "other", "reason": "Provider HTTP 500" }],
    "chosen": "gpt-4o-mini",
    "reason": "highest heuristic score (6) among 1 evaluated candidate(s)"
  }
}
```

When every candidate fails (or no external model is registered), MME degrades to the standard fallback chain and `evaluation.reason` says so. Because judging needs every candidate's full answer, streaming requests with `mme` deliver the winning text as a **single delta**, with the evaluation and budget on the SSE `done` event.

## Tool calling (project tools) — Phase 3 (tranche 3)

Project chats accept `"useTools": true`. The orchestrator offers the model four server-side tools scoped to the conversation's project — `search_knowledge` (FTS5 across files + memory), `list_memory`, `list_files`, `read_file` — and executes every tool call the model requests, feeding JSON results back for up to 3 model → tools → model rounds. Execution always happens server-side, scoped to the project: the model can only ask, never run.

Responses carry `plan.tools` (offered names) and, when calls were executed, `toolUsage`:

```json
{
  "plan": { "tools": ["search_knowledge", "list_memory", "list_files", "read_file"] },
  "toolUsage": [{ "name": "read_file", "ok": true, "result": { "name": "notes.txt", "mime": "text/plain", "text": "..." } }],
  "validation": { "warnings": [] }
}
```

Honest limitations: tool execution failures are reported to the model (and in `toolUsage`) instead of throwing; the local engine cannot call tools — when it serves the answer, a warning says so; when the model keeps requesting tools, the loop stops at 3 rounds with a warning; `useTools` on quick chats without a project offers no tools. When both `useTools` and `mme` are set, the tool loop takes precedence. Streaming requests with `useTools` deliver the final text as a single delta, with `toolUsage` on the SSE `done` event.

## Creative Studio: images — Phase 4 (tranche 1)

Image generation through registered media providers. The `ImageGateway` ranks enabled image models per request (quality, then cost), filters by the requested size, retries each model with exponential backoff and falls back down the chain — the same policies as the chat gateway, with one honest difference: **there is no local fallback**. The NOVA local economy engine cannot generate images, so an unconfigured deployment (or one where no provider supports the requested size) answers with a clear `503` instead of fabricating a placeholder.

The provider is OpenAI-compatible (`POST {base}/images/generations`) and is asked for inline `b64_json` bytes; a provider that answers with only a URL fails with a clear error rather than being fetched. Configuration: `NOVA_IMAGE_API_KEY` (falls back to `NOVA_OPENAI_API_KEY` / `OPENAI_API_KEY`), `NOVA_IMAGE_BASE_URL` (falls back to `NOVA_OPENAI_BASE_URL`), `NOVA_IMAGE_MODEL` (default `gpt-image-1`), `NOVA_IMAGE_COST_PER_IMAGE` (default 4 credits).

### POST /api/projects/:id/images

```json
{ "prompt": "غرفة عمل إبداعية بإضاءة دافئة", "size": "1024x1024" }
```

`size` is optional and must be one of `1024x1024`, `1024x1792`, `1792x1024` (default `1024x1024`). The prompt is required (≤ 4000 characters) and becomes the artifact name. The response stores the PNG as a project artifact of kind `image` (base64 in the artifact content, with an initial `artifact_versions` row) and records a `usage_events` row (`image_generation`) that feeds the usage summary and budget warnings:

```json
{
  "artifact": { "id": 12, "name": "غرفة عمل إبداعية بإضاءة دافئة", "kind": "image", "version": 1, "createdAt": "..." },
  "imageUrl": "/api/artifacts/12/image",
  "image": { "provider": "openai-compatible", "model": "gpt-image-1", "size": "1024x1024", "costCredits": 4, "latencyMs": 8123 },
  "budget": { "scopes": [{ "scope": "user", "limit": null, "spent": 4, "remaining": null }], "warnings": [] }
}
```

Errors: `400` (missing/oversized prompt, unsupported size), `404` (project not found or not owned), `503` (no image provider configured / none supports the size).

### GET /api/projects/:id/images

Lists the project's image artifacts without loading their base64 content:

```json
{ "images": [ { "id": 12, "name": "غرفة عمل إبداعية بإضاءة دافئة", "version": 1, "created_at": "...", "updated_at": "..." } ] }
```

### GET /api/artifacts/:id/image

Serves the stored PNG bytes of an image artifact (`Content-Type: image/png`, inline disposition, `Cache-Control: no-store`). Requires authentication; like all GET downloads, the session token may be passed as `?token=` so `<img>` tags work without custom headers. Returns `400` when the artifact exists but is not an image, `404` otherwise (including artifacts owned by someone else — existence is not leaked).

Honest limitations: one image per request; flat per-image cost, no token accounting; images live inline in the database as base64 (~1.33× the PNG size — no binary object store yet); the project-scope budget spend still sums chat messages only, so image cost is visible in the user scope and the usage summary; CI tests run against a stub provider — no live media provider is exercised.

## Creative Studio: image editing — Phase 4 (tranche 4)

Prompt-driven editing of a stored project image. The `ImageGateway` keeps a separate edit chain: only models that declared edit support (`canEdit`) and support the requested size are tried, ranked by quality then edit cost, with the same per-model retries and fallback as generation. The same honest no-fallback policy applies twice over: when no configured model can edit, the answer is a clear `503` — and an edit is never silently served by a fresh text-to-image generation.

Editing is **non-destructive**: the result is stored as a new `image` artifact and the source artifact is left untouched; the linkage is recorded in the new artifact's version note, the audit row (`image.edit`) and the report's `source` field. The edit cost is a `usage_events` row (`image_edit`), covered by the usage summary and budget warnings with no special case.

The provider call is OpenAI-compatible `POST {base}/images/edits` as `multipart/form-data` with the source PNG attached as a file part and `response_format: b64_json` for inline bytes (a URL-only answer fails with a clear error rather than being fetched). The flat edit cost defaults to the generation cost and is configurable via `NOVA_IMAGE_COST_PER_EDIT`.

### POST /api/projects/:id/images/:artifactId/edit

```json
{ "prompt": "أضف ثلوجاً على القمم", "size": "1024x1024" }
```

`artifactId` must be an image artifact of this project; `size` is optional (default `1024x1024`, same three sizes). The prompt is required (≤ 4000 characters, becomes the new artifact's name). On a project with a branding kit, the style block is appended to the edit prompt as guidance — the same policy as generation.

```json
{
  "artifact": { "id": 13, "name": "أضف ثلوجاً على القمم", "kind": "image", "version": 1, "createdAt": "..." },
  "imageUrl": "/api/artifacts/13/image",
  "source": { "id": 12, "name": "مشهد جبلي" },
  "image": { "provider": "openai-compatible", "model": "gpt-image-1", "size": "1024x1024", "costCredits": 4, "latencyMs": 9034 },
  "budget": { "scopes": [{ "scope": "user", "limit": null, "spent": 8, "remaining": null }], "warnings": [] }
}
```

Errors: `400` (missing/oversized prompt, unsupported size, source artifact is not an image), `404` (source artifact not found, not in this project, or not owned — existence is not leaked), `503` (no provider configured for editing / none supports the size).

Honest limitations: prompt-driven edits of the whole image only — no mask uploads, no inpainting regions, no variations endpoint; the branding style block is guidance (providers vary in adherence, nothing claims brand enforcement); flat per-edit cost, no token accounting; the source and the edited image both live inline in the database as base64; CI tests the wire against a stub media provider — no live provider is exercised.

## Creative Studio: branding kit — Phase 4 (tranche 2)

One branding kit per project: a named color palette, a font list, a tone-of-voice note and typed asset references. Its purpose is to *feed design prompts*: when a project with a kit generates an image, a compact style block (brand name, palette hexes, fonts, tone, logo names) is appended after the user prompt — in the request's language (Arabic labels by default, English for `locale: en` users). The block is plain-text guidance: image providers vary in how well they follow it, and nothing here claims brand enforcement.

Storage is a versioned migration (`branding-kit`, version 5, both dialects): one `branding_kits` row per project with the palette, fonts and assets as JSON inside TEXT columns.

### GET /api/projects/:id/branding

Returns the parsed kit, or an honest empty default when nothing was saved:

```json
{ "kit": { "projectId": 3, "name": "قهوة يمنية", "colors": [{ "name": "الأساسي", "hex": "#1A2B3C" }], "fonts": ["Amiri", "Cairo"], "tone": "دافئة وتراثية", "assets": [{ "name": "الشعار الرئيسي", "kind": "logo", "fileId": 7 }], "updatedAt": "..." } }
```

### PUT /api/projects/:id/branding

Full-replace upsert (validated, audited as `branding.save`):

```json
{
  "name": "قهوة يمنية",
  "colors": [{ "name": "الأساسي", "hex": "#1A2B3C" }],
  "fonts": ["Amiri"],
  "tone": "دافئة وتراثية",
  "assets": [{ "name": "الشعار الرئيسي", "kind": "logo", "fileId": 7 }]
}
```

Validation: `hex` must be `#RRGGBB` (normalized to uppercase on save); at most 12 colors, 8 fonts, 20 assets; names and tone are length-capped; `kind` must be one of `logo`, `image`, `icon`; when `fileId` is given it must reference a file of the same project (foreign files are rejected with `400`). Errors: `400` (validation), `404` (project not found or not owned).

Feeding behavior (no separate endpoint needed): `POST /api/projects/:id/images` on a project with a non-empty kit sends the user prompt, a blank line, then the style block — the user prompt still leads, the artifact name still comes from the raw prompt, and the 4000-character validation still applies to the user prompt only.

Honest limitations: colors/fonts/assets live as JSON inside TEXT columns (a future tranche may normalize assets); only `logo`-kind assets ride the image prompt (icons and images stay metadata for later tranches); asset bytes are never embedded in prompts — only their names.

## Creative Studio: presentation & infographic templates — Phase 4 (tranche 3)

Template-driven decks: a zero-dependency registry of structured outlines (`src/creative/templates.ts` — pitch, report, educational slide decks and one infographic template; fixed outlines in code, not user-editable), filled by a model completion with structured JSON output, strictly validated against the outline, stored as project artifacts of kind `deck` (JSON content with an initial `artifact_versions` row) and exported as a PDF rendered by the server.

Two honest differences from image generation:

- **Deck generation needs a capable external provider.** The local economy engine answers JSON requests with its own envelope, which does not match a template outline — so an unconfigured deployment fails with a clear `502` (and the exact structural reason) instead of fabricating a deck, mirroring the image no-fallback policy.
- **No pre-execution cost estimate.** The output size is model-decided, so budget warnings are reported after the completion only (the response's `budget.warnings`).

The branding kit feeds deck content prompts the same way it feeds image prompts (style block appended after the deck prompt, request language), and the kit's palette drives the **accent color of the rendered PDF** — brand influence over our own renderer, which is real enforcement (unlike image prompts, where providers may ignore guidance).

### GET /api/deck-templates

The catalog (session required):

```json
{ "templates": [ { "id": "pitch", "kind": "slides", "nameAr": "...", "nameEn": "...", "descAr": "...", "descEn": "...", "sections": [ { "id": "problem", "kind": "bullets" } ] } ] }
```

### POST /api/projects/:id/decks

`{ "templateId": "pitch", "topic": "منصة قهوة يمنية" }` — topic is required (≤ 400 chars); `templateId` must be one of the catalog ids. Returns the stored report:

```json
{
  "artifact": { "id": 30, "name": "منصة قهوة يمنية", "kind": "deck", "version": 1, "createdAt": "..." },
  "deck": { "title": "...", "templateId": "pitch", "language": "ar", "topic": "...", "createdAt": "...", "sections": [ ... ] },
  "pdfUrl": "/api/artifacts/30/deck.pdf",
  "completion": { "provider": "...", "model": "...", "tokensIn": 50, "tokensOut": 400, "costCredits": 0.24, "latencyMs": 1830 },
  "budget": { "scopes": [ ... ], "warnings": [ ... ] }
}
```

The completion is recorded as `usage_events` (`task_kind: "deck_generation"`) and audited as `deck.generate`; content quality beyond structural validation (facts, copy) is the model's to own.

### GET /api/projects/:id/decks

Deck artifacts of the project without their JSON content (id, name, version, created_at, updated_at).

### GET /api/artifacts/:id/deck.pdf

The rendered PDF (session header or `?token=`). `slides` templates render a title page plus one page per section; `infographic` renders a single flowing page (long content continues onto the next page). The PDF embeds the Amiri Arabic font (same shaping/RTL machinery as the document exporter) and uses the project palette's first valid color as the accent.

Honest limitations: templates are fixed outlines in code; the renderer is a text-based vector layout (headings, rules, bullets, stats) — no charts, icons or images inside the PDF and no PPTX export; a model answer that structurally mismatches the outline fails the whole generation with 502 (over-length content is trimmed to the documented caps instead); CI tests the wire against a stub chat provider — no live provider is exercised.

## Development Studio: sandboxed code runs — Phase 5 (tranche 1)

Execute a JavaScript snippet in an isolated V8 context (`node:vm`) for a project. The context is deliberately nearly empty: the sandbox object has a null prototype and carries only a capturing `console`; node:vm gives the context its own copies of the JS intrinsics. No `process`, `require`, `fetch`, `globalThis.process`, timers, file system or network exist inside — and the classic constructor-chain escape fails because the context's own `Function` cannot see host objects. Execution is synchronous with a hard wall-clock timeout; the script's completion value is returned as the result.

Runs are transient: nothing is stored as an artifact. The run is accounted as a `usage_events` row (`code_execution`, provider `nova-local`, model `sandbox-vm`, cost 0 credits — local execution is free and reported as such) and an `audit_log` row (`code.run`).

### POST /api/projects/:id/code/run

```json
{ "code": "const sum = [1, 2, 3].reduce((a, b) => a + b, 0); console.log(\"sum:\", sum); sum * 10", "timeoutMs": 1000 }
```

`code` is required (≤ 64 000 characters); `timeoutMs` is optional (positive integer ≤ 5000, default 2000). Response:

```json
{
  "ok": true,
  "result": "60",
  "error": null,
  "logs": [ { "level": "log", "text": "sum: 6" } ],
  "durationMs": 4,
  "logsTruncated": false,
  "limits": { "maxCodeChars": 64000, "defaultTimeoutMs": 2000, "maxTimeoutMs": 5000, "maxLogChars": 65536, "maxResultChars": 65536 },
  "cost": { "credits": 0, "accountedTaskKind": "code_execution" }
}
```

A failing snippet is still a `200` HTTP call — the failure travels honestly in the body: `"ok": false`, `result: null` and `error: { kind, message }` (`SyntaxError` for compile failures, the thrown error's name for runtime throws, `TimeoutError` when the wall clock ran out). `result` is the JSON-serialized completion value (`null` when the script produced none, `[unserializable]` for circular values, truncated and marked when oversized). Errors: `400` (missing/oversized code, invalid `timeoutMs`), `404` (project not found or not owned), `401` (no session).

Honest limitations, stated rather than hidden: node:vm is officially documented as **not a security mechanism** — this design is defense-in-depth against accidents (null-prototype sandbox, context-local intrinsics, no host globals, timeout, output caps), but a sandbox that must resist a hostile, determined adversary needs OS-level isolation (containers/seccomp), which is future work; execution is synchronous only (no timers or event loop in the context, top-level `await` is a syntax error — async code is not claimed); no `stdin`, no `argv`, no environment variables, no file system; runs are transient and not stored as artifacts; the snippet's output caps (64 KB logs, 64 KB result) are enforced with explicit truncation markers.

## Development Studio: repository analysis — Phase 5 (tranche 2)

Analyze the files uploaded to a project with the configured chat model. The "repository" is honest about what it is: the extracted text of the project's uploaded files, nothing else. The service builds a capped snapshot (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall — `ANALYSIS_LIMITS` in `src/devstudio/analysis.ts`), sends it as a strict JSON-outline prompt in the user's language (an optional `focus` question steers the analysis), validates the model's answer structurally, and stores it as a project artifact of kind `analysis` (JSON content + an `artifact_versions` row). The completion is accounted as a `usage_events` row (`repository_analysis`) plus a `repo.analyze` audit row; the report carries the budget status like every paid operation.

### POST /api/projects/:id/analyze

```json
{ "focus": "ركّز على الأمان وقابلية الاختبار" }
```

`focus` is optional (string ≤ 1000 characters). Response:

```json
{
  "artifact": { "id": 12, "name": "مستودع صغير…", "kind": "analysis", "version": 1, "createdAt": "2026-12-17T10:00:00.000Z" },
  "analysis": {
    "summary": "…", "languages": ["TypeScript"], "stack": ["Node.js"],
    "findings": [ { "severity": "warning", "area": "الأمان", "description": "…", "suggestion": "…" } ],
    "suggestions": ["…"], "focus": "ركّز على الأمان وقابلية الاختبار",
    "files": { "total": 3, "included": 3, "truncated": 1, "skipped": 0 },
    "createdAt": "2026-12-17T10:00:00.000Z"
  },
  "context": { "totalFiles": 3, "includedFiles": 3, "truncatedFiles": 1, "skippedFiles": 0 },
  "completion": { "provider": "…", "model": "…", "tokensIn": 80, "tokensOut": 300, "costCredits": 0.07, "latencyMs": 900 },
  "budget": { "scopes": { "…": "…" }, "warnings": [] }
}
```

Validation policy (mirrors the deck validator): a non-object answer or a missing `summary` fails with a clear `502` and **nothing is stored**; everything else is normalized to the documented caps — over-length text trimmed (`summary` ≤ 600, `description` ≤ 800, `suggestion` ≤ 600, `area` ≤ 60), lists capped (≤ 8 languages, ≤ 10 stack items, ≤ 12 findings, ≤ 8 suggestions), unknown severities degrade to `info`, and findings without a description are dropped rather than invented.

### GET /api/projects/:id/analyses

Lists the project's stored analyses without their JSON content (newest first).

Errors for both routes: `400` (empty repository — "no files to analyze" — or an oversized `focus`), `401` (no session), `404` (project not found or not owned), `502` (the model's answer did not validate).

Honest limitations, stated rather than hidden: analysis needs a capable external provider — the local economy engine's JSON envelope cannot fill the outline, so an unconfigured deployment answers a clear `502` instead of fabricating an analysis (the same no-fallback policy as decks); the model sees only the capped snapshot — files beyond the count or size budget are skipped and long files are truncated, and those counts ride both the report and the stored artifact, never hidden; files are analyzed through their extracted text only, so binary formats lose fidelity at the extraction step; the structural validation checks the shape of the answer, not the technical accuracy of the findings — the analysis is advisory prose from a model, and it is stored as an artifact the user can read, version and delete like any other.

## Development Studio: test generation — Phase 5 (tranche 3)

Generate a suite of test cases for a project's uploaded files with the configured chat model, then **execute every generated case in the tranche-1 sandbox** and record its outcome honestly. The chat gateway receives the same capped snapshot as repository analysis (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall) plus an optional target file, and is asked for a strict JSON suite of **self-contained** cases: no imports, no top-level await, the logic under test inlined by quoting it from the snapshot, and failures made explicit with `throw`. Each case then runs in the isolated `node:vm` context with a 1-second wall clock, and its outcome is stored per case: ran (`ok: true` with the completion value), failed (threw), broken (`SyntaxError`) or killed (`TimeoutError`). The suite is stored as a project artifact of kind `tests`, accounted as a `usage_events` row (`test_generation`) plus a `tests.generate` audit row; the report carries the budget status like every paid operation.

### POST /api/projects/:id/tests/generate

```json
{ "target": "calc.ts", "focus": "حالات الحدود" }
```

`target` is optional (a file name that must belong to the project, ≤ 200 chars; omit it for the whole snapshot); `focus` is optional (≤ 1000 chars). Response:

```json
{
  "artifact": { "id": 13, "name": "اختبارات calc.ts", "kind": "tests", "version": 1, "createdAt": "2026-12-18T01:00:00.000Z" },
  "suite": {
    "target": "calc.ts",
    "cases": [ { "name": "جمع صحيح", "code": "function calc(a, b) { return a + b; } if (calc(2, 3) !== 5) throw new Error(\"calc(2,3)\"); 1",
                 "outcome": { "ok": true, "result": "1", "error": null, "durationMs": 2 } } ],
    "notes": "الحالتان تنسخان المنطق من اللقطة — الكود مستقل ذاتياً.",
    "focus": "حالات الحدود",
    "files": { "total": 3, "included": 3, "truncated": 1, "skipped": 0 },
    "createdAt": "2026-12-18T01:00:00.000Z"
  },
  "context": { "totalFiles": 3, "includedFiles": 3, "truncatedFiles": 1, "skippedFiles": 0 },
  "execution": { "casesRun": 2, "casesOk": 2, "casesFailed": 0 },
  "completion": { "provider": "…", "model": "…", "tokensIn": 100, "tokensOut": 400, "costCredits": 0.09, "latencyMs": 900 },
  "budget": { "scopes": { "…": "…" }, "warnings": [] }
}
```

### GET /api/projects/:id/tests

Lists the project's stored test suites without their JSON content (newest first).

Validation policy: a non-object answer, an empty case list, or a list where every case lacked a name or code fails with a clear `502` and **nothing is stored**; usable cases are capped at 12 with the name trimmed to 120 and the code clipped to 4 000 chars; a case's failing or broken outcome is reported and stored as-is — never hidden, never "fixed".

Errors for both routes: `400` (empty repository — "no files to test" —, an unknown `target`, or an oversized `target`/`focus`), `401` (no session), `404` (project not found or not owned), `502` (the model's answer did not validate).

Honest limitations, stated rather than hidden: **cases exercise a quoted copy of the target logic, never the live files** — the sandbox has no module system, so the model inlines the logic from the snapshot and drift between the snapshot and the real code is invisible to the run (the prompt says exactly that, and so do the notes it is asked to write); execution is the tranche-1 sandbox — synchronous JavaScript only, defense against accidents, not a security boundary; captured console output is not persisted (only each case's outcome); generation needs a capable external provider — an unconfigured deployment answers a clear `502` instead of fabricating a suite; and whether the cases are *good* tests is the model's to own — structural validation checks the shape, not the coverage.

## Development Studio: code review agent — Phase 5 (tranche 4)

A model-driven code review of the files uploaded to a project, run with an explicit **perspective mandate** (`general`, `security`, `performance` or `maintainability`) over the same capped snapshot as repository analysis (≤ 40 files, ≤ 6 000 chars per file, ≤ 60 000 chars overall), with an optional target file. The review returns a **verdict** (`approve` / `request_changes` / `comment`), a summary, findings and suggestions — and every finding must **quote the snapshot verbatim**. The service verifies each quote mechanically (a substring check against the snapshot): a citation that cannot be found is kept and flagged `quoteVerified: false` with `quoteFile: null`, never silently dropped, so a fabricated citation is always visible for what it is. The review is stored as a project artifact of kind `review`, accounted as a `usage_events` row (`code_review`) plus a `review.run` audit row; the report carries the budget status like every paid operation.

Honest scope: "agent" here means a single-pass model review with a perspective mandate — **not** the Phase 6 agent runtime (roles, permissions, step/cost budgets, human approval gates are not built and not claimed).

### POST /api/projects/:id/review

```json
{ "target": "calc.ts", "perspective": "security", "focus": "المدخلات" }
```

`target` is optional (a file name that must belong to the project, ≤ 200 chars); `perspective` is optional (one of `general`/`security`/`performance`/`maintainability`, default `general`); `focus` is optional (≤ 1000 chars). Response:

```json
{
  "artifact": { "id": 14, "name": "مراجعة calc.ts", "kind": "review", "version": 1, "createdAt": "2026-12-18T02:00:00.000Z" },
  "review": {
    "verdict": "request_changes",
    "summary": "…",
    "perspective": "security",
    "target": "calc.ts",
    "findings": [ { "severity": "warning", "area": "الأمان", "quote": "return a + b;", "quoteVerified": true, "quoteFile": "calc.ts", "description": "…", "suggestion": "…" } ],
    "suggestions": ["…"], "focus": "المدخلات",
    "files": { "total": 3, "included": 3, "truncated": 1, "skipped": 0 },
    "createdAt": "2026-12-18T02:00:00.000Z"
  },
  "context": { "totalFiles": 3, "includedFiles": 3, "truncatedFiles": 1, "skippedFiles": 0 },
  "verification": { "findingsTotal": 1, "quotesVerified": 1, "quotesUnverified": 0 },
  "completion": { "provider": "…", "model": "…", "tokensIn": 90, "tokensOut": 300, "costCredits": 0.08, "latencyMs": 900 },
  "budget": { "scopes": { "…": "…" }, "warnings": [] }
}
```

### GET /api/projects/:id/reviews

Lists the project's stored reviews without their JSON content (newest first).

Validation policy: a non-object answer, a missing summary, or an unknown verdict fails with a clear `502` and **nothing is stored**; everything else is normalized to the documented caps — summary ≤ 600, ≤ 16 findings (quote ≤ 300, description ≤ 800, suggestion ≤ 600, area ≤ 60), ≤ 8 suggestions of ≤ 400 chars; unknown severities degrade to `info`; findings without a quote or a description are dropped rather than invented; quote verification is mechanical and its outcome is stored with the review.

Errors for both routes: `400` (empty repository — "no files to review" —, an unknown `target`, an invalid `perspective`, or an oversized `target`/`focus`), `401` (no session), `404` (project not found or not owned), `502` (the model's answer did not validate).

Honest limitations, stated rather than hidden: quote verification proves the cited text exists in the snapshot — **not** that the finding drawn from it is correct; the verdict and the findings are the model's opinion, and structural validation checks the shape only; the review sees only the capped snapshot of extracted text (the included/truncated/skipped counts ride the prompt, the report and the stored artifact — a capped review never presents itself as complete); review needs a capable external provider — an unconfigured deployment answers a clear `502` instead of fabricating a review; and the Phase 6 agent runtime (roles, permissions, step/cost budgets, human approval gates) is future work, not claimed here.

## Development Studio: git snapshot history — Phase 5 (tranche 5)

Git-style snapshot versioning for a project's files, with **real git object hashes**: every commit encodes its blobs, a flat tree and a commit object with git's exact object format (SHA-1 of `"<kind> <len>\0" + payload`), so the stored `gitSha` is a genuine git commit SHA-1 and the export endpoint zips a real `.git` repository any git installation can read. The snapshot layer is the files' **extracted text** — the same layer analysis, tests and review work on.

### POST /api/projects/:id/commits

Snapshots the project's current files as one commit (session required).

Request: `{ "message": "…" }` — required, 1…200 characters after trimming.

Response: the commit (`id`, `gitSha`, `treeSha`, `message`, `parentId`, `parentSha`, `filesCount`, `createdAt`), the changes against the parent (`changes` per file: `added`/`removed`/`modified` with hashes and sizes), a `summary`, and `cost` — `{ credits: 0, accountedTaskKind: "git_commit" }`, honestly zero: no model provider is involved. A `git_commit` row lands in `usage_events` (cost 0) and a `git.commit` row in the audit log.

### GET /api/projects/:id/commits

Lists the project's commits (newest first, ≤ 100) without loading contents.

### GET /api/projects/:id/commits/:commitId

One commit with its file list (`name`, `mime`, `blobHash`, `size`) and its parent's summary.

### GET /api/projects/:id/commits/:commitId/diff

The commit's diff against its parent (a root commit reports everything as `added`). Modified files carry a computed line diff (`diff`: ops of `+`/`-`/` ` with text) within the caps; `diffTruncated` flags the ops cap (≤ 400 ops per file) and `diffSkipped` (`"too-large"` beyond 800 lines per side, `"too-many-files"` beyond 20 modified files per response) — skipped is stated, never hidden.

### GET /api/projects/:id/git/status

The working changes: the current files versus the latest commit (`head` is `null` before the first commit and every file is honestly reported as `added`). Same change shape as the diff endpoint, including line diffs within the caps; `clean` is true when nothing differs.

### POST /api/projects/:id/commits/:commitId/restore

Replaces the project's files with the commit's snapshot: names in the commit are inserted or updated, names absent from it are deleted (`restore: { added, updated, deleted, unchanged }`). **The restore is not auto-committed** — it shows as working changes against HEAD until committed, and the response says so (`note`).

### GET /api/projects/:id/commits/:commitId/export

Downloads a ZIP containing a real git repository: `.git/HEAD`, `.git/config`, `.git/refs/heads/main` (the exported commit), every loose object of the commit's chain (blobs, trees, commits — deflate-compressed), plus the commit's files as the working tree. Objects are re-encoded from the stored rows and each hash is asserted against the stored SHA before packing. Session via `Authorization` or `?token=` (download links).

Errors for these routes: `400` (missing/oversized message, an empty project — "no files to commit" —, more than 200 files, duplicate file names, a name containing a path separator, the reserved name `.git`, control characters in a name, or an oversized project for status), `401` (no session), `404` (project or commit not found or not owned), `500` (object hash mismatch or a broken chain — stored data that cannot be re-encoded is an error, never a silent export).

Honest limitations: commits snapshot the **extracted text** — binary fidelity is lost upstream at extraction, so a committed PDF is its text; history is **linear on a single `main` branch** — no branches, merges, remotes, push or pull; the export contains the text layer, not original binaries; line diffs are computed within the documented caps and say so when skipped; restore deletes files absent from the target commit (recoverable through the commits themselves, but destructive to uncommitted working state); and this is a snapshot VCS that speaks git's object format — not a wrapper around the git binary and not a hosting integration.

## Agents & Automation: agent runtime — Phase 6 (tranche 1)

A single-decision step loop over the project's real capped tools, with enforced step/credit budgets, an approval gate, and honest terminal states. Agents are scoped to one project and one user; the runtime is synchronous (see limitations).

### POST /api/projects/:id/agents

Creates an agent definition (session required). Request: `{ "agent": { "name", "goal", "tools", "maxSteps", "maxCredits", "requireApproval" } }`. Validation: name 1…60, goal 1…1000, `tools` a non-empty subset (deduplicated, order preserved) of `analysis | tests | review | code | chat` with at most 5 entries, `maxSteps` 1…8, `maxCredits` 0…5, `requireApproval` boolean. Stores the definition and audits `agent.create`.

### GET /api/projects/:id/agents

Lists the project's agents (without goals), each with its tool whitelist, budgets and approval flag.

### GET /api/projects/:id/agents/:agentId

One agent with its runs.

### POST /api/projects/:id/agents/:agentId/runs

Starts a run. If the agent requires approval, the run is created `pending_approval` and **nothing is executed** until approved. Otherwise it executes synchronously and returns the terminal run. Execution: each step is one planning call (`taskKind: planning`, strict JSON, accounted as `agent_step`) that must propose exactly one action — `{action:"tool", tool, input}` with the tool on the agent's whitelist, or `{action:"done", final}` — anything else fails the run with the reason stored. Tool calls run the project's existing capped services (repository analysis, test generation, code review, code execution) or a chat completion (`agent_chat`); each tool's own validation, caps and accounting apply unchanged. Budgets are enforced: exceeding `maxSteps` ends the run `stopped` ("step budget exhausted — the agent did not declare completion"), exceeding `maxCredits` ends it `stopped` with the overshoot reported. A failed tool call is recorded as a failed step and the loop continues. Completed runs store a transcript artifact (kind `agent_run`) with a version row; every terminal state audits `agent.run`.

### GET /api/agents/:agentId/runs · GET /api/agent-runs/:id

The agent's runs, or one run with its steps (`idx`, `tool`, `status`, `request`, `summary`, `costCredits`, `createdAt`).

### POST /api/agent-runs/:id/approve · POST /api/agent-runs/:id/reject

Approve executes a `pending_approval` run synchronously (audit `agent.approve`); reject marks it `rejected` with nothing executed (audit `agent.reject`). Approving a non-pending run is a 400.

Errors: `400` (invalid definition or run body, double-approve), `401` (no session), `404` (project, agent or run not found or not owned — agents and runs are user-scoped).

Honest limitations: execution is synchronous inside the HTTP request — no background queue, no mid-run cancel, and a long run holds the request open; step decisions are shape-validated only (a syntactically valid plan can still be a bad plan); tools are the project's own capped services — the agent cannot touch anything outside its project; the transcript covers the completed run's inputs and summaries, not tool-internal detail; and this tranche is the runtime only — no workflow builder, triggers, scheduled tasks or integrations yet.

## Agents & Automation: workflow builder — Phase 6 (tranche 2)

A stored, user-authored SEQUENCE of tool steps — the counterpart of the agent runtime (tranche 1). The model decides nothing here: every step, its tool and its input are fixed at definition time, and a run executes the sequence deterministically against the project's real capped services. No planning calls are made, so a workflow spends zero orchestration tokens.

### POST /api/projects/:id/workflows

Creates a workflow definition (session required). Request: `{ "name", "description?", "steps", "maxCredits?", "requireApproval?" }`. Validation: name 1…60, description ≤ 300, `steps` an array of 1…8 step objects `{ tool, input }` with `tool` from `analysis | tests | review | code | chat`; step inputs are validated at DEFINITION time — `analysis`/`tests` accept an optional focus (and target for tests), `review` accepts target/perspective (`general | security | performance | maintainability`) /focus, `code` REQUIRES `code` (≤ 10000 chars, optional `timeoutMs`), `chat` REQUIRES `message` (≤ 1000 chars). Unknown input fields are dropped. Any text input field may reference an EARLIER step's output with `{{steps.N.summary}}` (N = the 1-based step number): every `{{...}}` token must be well-formed (a malformed token is a 400, never silently stored as literal text) and N must point to an earlier step (backward only — so every reference is inside the sequence by construction). A sequence may repeat a tool. `maxCredits` 0…5, `requireApproval` boolean. Stores the definition and audits `workflow.create`.

### GET /api/projects/:id/workflows

Lists the project's workflows with their step definitions.

### GET /api/projects/:id/workflows/:workflowId

One workflow with its runs.

### POST /api/projects/:id/workflows/:workflowId/runs

Starts a run. If the workflow requires approval, the run is created `pending_approval` and **nothing is executed** until approved. Otherwise it executes synchronously and returns the terminal run. Each step runs the project's real capped services (the same ones the agent runtime and the Development Studio expose; chat is accounted as `workflow_chat`) with the service's own validation and accounting — the workflow cannot touch anything outside its project. Step-input references are RESOLVED at run time against the summaries the run has actually recorded — the piped value is the earlier step's capped recorded summary (≤ 600 chars), the target service re-applies its own input caps on the substituted text, and the step's recorded `request` shows the RESOLVED input (what actually ran) while the definition keeps the reference syntax. **The first failed step stops the pipeline**: the step is recorded `failed`, the run ends `failed` with "step N (tool) failed: …", and later steps are NOT executed. The credit budget is enforced: exceeding `maxCredits` ends the run `stopped` with the overshoot reported (a stopped run is never completed). Completed runs store a transcript artifact (kind `workflow_run`) with a version row; every terminal state audits `workflow.run`.

### GET /api/workflows/:workflowId/runs · GET /api/workflow-runs/:id

The workflow's runs, or one run with its steps (`idx`, `tool`, `status`, `request`, `summary`, `costCredits`, `createdAt`).

### POST /api/workflow-runs/:id/approve · POST /api/workflow-runs/:id/reject

Approve executes a `pending_approval` run synchronously (audit `workflow.approve`); reject marks it `rejected` with nothing executed (audit `workflow.reject`). Approving a non-pending run is a 400.

Errors: `400` (invalid definition or step inputs, double-approve), `401` (no session), `404` (project, workflow or run not found or not owned — workflows and runs are user-scoped).

Honest limitations: execution is synchronous inside the HTTP request — no background queue, no mid-run cancel, and a long run holds the request open; a workflow only runs when a user starts it — **no triggers, scheduled runs or event-based starts yet**; a step may only pipe an EARLIER step's recorded capped summary through a `{{steps.N.summary}}` reference (Phase 9, tranche 1 — a bounded projection, never the full tool output, and the model still decides nothing); the transcript covers the recorded summaries, not tool-internal detail; and the model decides nothing — a workflow is only as good as the sequence its author defined.

## Agents & Automation: workflow triggers — Phase 6 (tranche 3)

A trigger binds an internal project event to a workflow, and the workflow runs automatically when the event happens. The events are the project's own completion points — dispatched at the route layer after the action succeeded, never inside the services — so a workflow's own tool steps never re-fire triggers (no recursion by design).

### POST /api/projects/:id/triggers

Creates a trigger (session required). Request: `{ "workflowId", "event" }`. Validation: `event` one of `file_uploaded | commit_created | analysis_completed | tests_completed | review_completed`; `workflowId` an integer referring to a workflow the caller owns in THIS project (404 otherwise); at most 10 triggers per project; one trigger per workflow+event (400 on a duplicate). Audits `trigger.create`.

### GET /api/projects/:id/triggers

The project's triggers with their workflow names.

### DELETE /api/projects/:id/triggers/:triggerId

Deletes a trigger (ownership enforced, 404 for another user's or an unknown id). Audits `trigger.delete`.

### How dispatch behaves

When an event happens (a file upload, a commit, a finished analysis, test generation or review), every trigger bound to that event for the project fires its workflow **synchronously inside the same HTTP request** — the triggering request holds open while the workflow runs. Dispatch never fails the causing request: a trigger that errors is audited (`trigger.fire` with the failure) and skipped. Every fired run records what started it (`triggered_by` on the run, shown as a "fired by" badge in the web client), and the workflow's own guardrails apply unchanged: budgets enforced, first failure stops the pipeline, and the approval gate means a triggered run starts `pending_approval` and executes **nothing** until a human approves — the trigger cannot approve. Runs are visible through the workflow-run endpoints like any other run.

Honest limitations: no cooldown, deduplication or rate limit — EVERY matching event fires a run (ten uploads fire ten runs, each bounded by its own budget and gate; the designed guard against runaway automation is the gate, not silent suppression); these are the project's OWN events only — no external webhooks and no schedule-based firing yet (scheduled tasks are a separate remaining tranche); a trigger fires the workflow as defined — the run does not receive the event's payload (no data piping); and there is no enable/disable flag (delete and recreate).

## Agents & Automation: scheduled tasks — Phase 6 (tranche 4)

A schedule binds a workflow to a fixed interval and the workflow runs automatically when its time comes. The sweep that fires due schedules runs either on the server's own in-process timer (once a minute, started when the server listens) or through the manual tick endpoint below — both fire **synchronously inside the tick**, in the spirit of the rest of NOVA (no background queue and no worker process exist).

### POST /api/projects/:id/schedules

Creates a schedule (session required). Request: `{ "workflowId", "intervalMinutes" }`. Validation: `intervalMinutes` an integer between 5 and 10080 (a fixed interval — no cron expressions); `workflowId` an integer referring to a workflow the caller owns in THIS project (404 otherwise); at most 10 schedules per project; one schedule per workflow (400 on a duplicate). The first run is one interval from creation — a schedule never fires immediately. Audits `schedule.create`.

### GET /api/projects/:id/schedules

The project's schedules with their workflow names, each row carrying `interval_minutes`, `last_run_at` (null until it has fired), `next_run_at` and `enabled` (boolean — false while suspended, Phase 9 tranche 4).

### POST /api/projects/:id/schedules/:scheduleId/disable

Suspends a schedule without deleting it (session required; ownership enforced, 404 for another user's or an unknown id). A disabled schedule is invisible to the sweep — never due, never advanced — and its `next_run_at` is kept, so windows that pass while disabled are skipped exactly like server downtime (no catch-up). Returns the updated `{ "schedule" }`. Audits `schedule.disable`.

### POST /api/projects/:id/schedules/:scheduleId/enable

Resumes a suspended schedule (same ownership and 404 rules as disable). Because `next_run_at` was kept, re-enabling behaves exactly like recovering from downtime: the next tick fires the schedule once if it is overdue — never a backfill of the disabled period. Returns the updated `{ "schedule" }`. Audits `schedule.enable`.

### DELETE /api/projects/:id/schedules/:scheduleId

Deletes a schedule (ownership enforced, 404 for another user's or an unknown id). Audits `schedule.delete`.

### POST /api/scheduler/tick

Runs the sweep now (session required). Returns `{ "tick": { "due", "fired", "failed" } }`. The tick only fires schedules whose `next_run_at` has already passed — exactly what the server's own timer does on its next tick; no user can make anything run early.

### How the sweep behaves

Every due schedule fires its workflow synchronously inside the sweep, and every fired run records what started it (`triggered_by` = `schedule`, shown as a schedule badge in the web client). A disabled schedule (the endpoints above) is invisible to the sweep: not due, not advanced. A fire that errors is audited (`schedule.fire` with the failure) and skipped — the sweep never throws and never stops for the next schedule — and the schedule still advances: one attempt per interval, win or lose, so a broken schedule does not hammer the gateway on every tick. The workflow's own guardrails apply unchanged: budgets enforced, first failure stops the pipeline, and the approval gate means a scheduled run starts `pending_approval` and executes **nothing** until a human approves — the schedule cannot approve.

Honest limitations: the timer lives inside the API process — while the process is down nothing fires, and there is **no catch-up**: a long-missed schedule fires once at the next tick and the following run is one interval from that moment (missed windows are skipped, never backfilled — the disabled period is treated the same way); fixed intervals only — no cron expressions and no timezone configuration; the sweep's language for chat steps is the schedule owner's locale; and the enable/disable flag (Phase 9 tranche 4) suspends firing only — it does not pause an in-flight run (none can be in flight: execution is synchronous inside the tick), and deletion remains the permanent off switch.

## Agents & Automation: integrations hub — Phase 6 (tranche 5)

User-scoped OAuth 2.0 authorization-code connections to external providers (GitHub, Google, Slack, Notion). A provider is enabled only when BOTH of its env keys are set (`NOVA_INTEGRATION_<PROVIDER>_CLIENT_ID` and `..._CLIENT_SECRET`, see .env.example); an unconfigured provider answers a clear 400 instead of pretending. This tranche is the connection layer only — no feature consumes the stored tokens yet.

### GET /api/integrations

(session required) The provider catalog — each entry with `id`, `displayName`, `authorizeUrl`, `tokenUrl`, `scope` and a live `configured` flag — plus the caller's connections. Connections are listed WITHOUT tokens and WITHOUT state: `id`, `provider_id`, `provider_name`, `status` (`pending_authorization | connected`), `scopes`, `connected_at`, `created_at`.

### POST /api/integrations/:providerId/authorize

(session required) Starts a flow: arms (or re-arms) the user's single connection for the provider with a fresh single-use `state`, stores the request's origin as the redirect URI, audits `integration.start`, and returns `{ "authorizationUrl" }` — the provider's authorization URL with `client_id`, `redirect_uri` (`<origin>/api/integrations/callback`), `response_type=code`, `scope` and `state`. The user opens this URL and authorizes at the provider. Behind a proxy the deployment must forward `Host` and `X-Forwarded-Proto`, or the provider's registered redirect URI will not match.

### GET /api/integrations/callback?code&state

(NO session by design — the provider redirects the user's browser here with `code` and `state`.) Completes the flow: the state identifies the pending connection, the code is exchanged for tokens at the provider's token endpoint, the connection becomes `connected` with the state cleared (single-use), and the audit log records `integration.connect`. The exchange is a real outbound POST with a 10-second timeout; when it fails (offline server, refused code, provider error) the answer is an honest **502** `token exchange failed: …` — a connection is never fabricated. Validation: missing `code` or `state` → 400; unknown or already-used state → 400.

### DELETE /api/integrations/:integrationId

(session required) Revokes the connection (ownership enforced, 404 for another user's or an unknown id). Audits `integration.revoke`. A revoked provider can simply be authorized again.

Honest limitations: tokens (access and refresh) are stored encrypted at rest when NOVA_ENCRYPTION_KEY is set (Phase 8, tranche 1 — opt-in AES-256-GCM; plaintext as-is without the key) with no automatic refresh in this MVP; the exchange needs outbound internet from the server; one connection per user+provider (re-authorizing replaces the pending state and drops the old tokens); no PKCE (confidential client, the secret stays server-side); and nothing consumes the connections yet — outbound actions and external webhooks firing workflows are later work, not claimed here.

## Admin console — Phase 7 (tranche 1)

A READ-ONLY console for platform administrators. Every route below requires a session AND the administrator role; anyone else answers **403** `Admin access required`, and anonymous requests answer 401 as usual.

**Who is an administrator.** The `users.role` column (which exists since migration 1) marks admins: `role = 'admin'`. Bootstrap: the **first user registered on an empty database** becomes the administrator, audited as `user.became_admin` ("bootstrapped as the first administrator"). Every registration after that is a plain `user`. On a database that already has users nobody is promoted automatically; promoting or demoting an existing user now has a real audited endpoint (`POST /api/admin/users/:id/role`, the RBAC/teams tranche below) — the old documented direct-SQL-UPDATE path is superseded, and a demotion may never leave the platform without an administrator.

### GET /api/admin/overview

(admin session required) Platform-wide aggregates computed live from the recorded rows: `users` (`total`, `admins`), `projects.total`, `usage` (`calls`, `tokens_in`, `tokens_out`, `cost_credits`, `avg_latency_ms`), `costs.byProvider` (per provider+model, ordered by spend) and `costs.byTask` (per task kind), `runs` (`agent_runs` and `workflow_runs`, each with `total` and `failed`), `schedule_failures` (the count of failed schedule fires), and the live `migrations` ledger (the same report `/api/health` serves: driver, applied, pending, latest, upToDate).

### GET /api/admin/users?limit&offset

(admin session required) Every user with their live aggregates: `id`, `email`, `name`, `role` (with the `admin` badge), `credits`, `locale`, `created_at`, `projects` (count), `calls`, `tokens_in`, `tokens_out`, `cost_credits` and `last_activity` (the newest usage row, null when the user has never used anything). A user with no usage shows zeros and null — never invented numbers. Id-ascending order. Pagination: `limit` defaults to 50 and is capped at 200, `offset` defaults to 0; invalid values fall back to the defaults instead of erroring.

### GET /api/admin/users/:id

(admin session required) One user's profile (the same row shape as above, scoped to that user's usage), `byTask` (their task-kind usage), and `recent_agent_runs` / `recent_workflow_runs` (their 10 newest runs with status, reason, steps and spend). 404 for an unknown id.

### GET /api/admin/errors?limit&offset

(admin session required) The platform's RECORDED failures, newest first, merged and `kind`-labeled: `agent_run` (agent runs with status `failed`), `workflow_run` (workflow runs with status `failed`) and `schedule_fire` (`schedule.fire` audit rows whose detail says the fire failed). Each row carries `kind`, `id`, `user_id`, `project_id` (null for schedule fires), `name` (the agent/workflow name), `reason` (the recorded reason or audit detail) and `created_at`. Same pagination caps as the users view.

Honest limitations: the console itself stays a READ-ONLY view — its adjacent mutations are role management (`POST /api/admin/users/:id/role`, tranche 4 below) and the billing actions of tranche 5 (credit adjustment and plan assignment, see the billing section); there is still no suspension or deletion; "errors" are exactly the failures the platform records — failed agent runs, failed workflow runs and failed schedule fires — NOT an application error log (the recorded-failures view predates observability; since tranche 7 an in-memory ring of UNHANDLED server errors exists too — see the observability section at the end; rejected/stopped/pending runs are deliberate states and never appear); these routes sit on the shared per-user api rate-limit tier (tranche 2; no separate admin tier); and the overview is computed live from SQL aggregates on every request — no caching and no historical snapshots.

## Rate limiting — Phase 7 (tranche 2)

Every guarded route consumes from a fixed-window, per-minute budget before anything else runs. There is nothing new to call — this section documents the 429s the existing routes can now answer.

Two tiers, both configured live per request through the environment (`0` disables a tier explicitly; an invalid value falls back to the default, never disabling protection silently):

- **auth tier** — `NOVA_RATE_LIMIT_AUTH_PER_MIN` (default 10), keyed by client IP: guards `POST /api/auth/register` and `POST /api/auth/login` with ONE shared bucket per IP, so alternating the two endpoints gains nothing. The guard runs BEFORE validation: an invalid registration (400) still consumes the IP's budget.
- **api tier** — `NOVA_RATE_LIMIT_API_PER_MIN` (default 120), keyed by user id: enforced inside `withAuth` AFTER successful authentication. Every authenticated route shares this one bucket. An invalid or missing token answers the usual `401 Authentication required` and consumes nothing — the limits never shadow authentication.

### The 429 body

```json
{ "error": "rate limit exceeded — try again in 42 seconds" }
```

The retry seconds are the window remainder, carried in the message (there is no `Retry-After` header yet — stated, not hidden). The message is English, like every other server error; the web client surfaces it in its toasts as-is.

### How the key is chosen

`clientIp` takes the first `X-Forwarded-For` value, else the socket's remote address, else the literal `unknown` — never an invented IP. Honest limit: unless the deployment's proxy sanitizes `X-Forwarded-For`, a client can forge the per-IP key; the per-user tier is keyed by user id and unaffected.

### Honest limitations

In-memory per process: a restart resets every window, and running multiple API processes multiplies every limit (each process keeps its own counters). Fixed window, not sliding: a burst at a window rollover can reach up to 2x the limit across two adjacent windows. One shared per-user bucket across ALL authenticated routes (no per-route weights), admin routes included (no separate admin tier). Internal scheduler fires are not HTTP requests and consume nothing. The counters are not exposed on any route (no rate-limit headers, no status endpoint).

## Multi-factor authentication (TOTP) — Phase 7 (tranche 3)

Standard TOTP (RFC 6238: HMAC-SHA1, 6 digits, 30-second steps) — compatible with Google Authenticator, Aegis, 1Password and every RFC-compliant app. No new calling conventions beyond the endpoints below; the login response for an MFA account changes shape.

### GET /api/auth/mfa/status

(session required) `{ "enabled": true | false }` — a boolean only; the secret is never included in any response.

### POST /api/auth/mfa/setup

(session required) Starts enrollment — nothing is stored yet. Returns `{ secret, otpauthUrl }`: a 160-bit base32 secret and its `otpauth://` URL for manual entry in an authenticator app (NOVA renders no QR code — the web client shows both strings).

### POST /api/auth/mfa/enable

(session required) `{ secret, code }` — verifies a live code for that exact secret and only then stores it. `400 Invalid secret or code` refuses without storing anything. Audited as `user.mfa_enabled`.

### POST /api/auth/mfa/disable

(session required) `{ password, code }` — BOTH are required: a hijacked session alone cannot remove the second factor. `401 Invalid password` or `400 Invalid code` keep the factor enabled. Audited as `user.mfa_disabled`.

### The two-step login

When the account has MFA enabled, `POST /api/auth/login` answers:

```json
{ "mfaRequired": true, "mfaToken": "<64-hex challenge>" }
```

and NEVER a session token. Exchange the challenge at `POST /api/auth/mfa/verify` `{ mfaToken, code }`:

- `200` → `{ token, user }` — the ordinary session, usable everywhere.
- `400 Invalid code` — the code is wrong or already spent; the challenge survives with one attempt burned.
- `401 Too many invalid codes — log in again` — the 5th invalid code kills the challenge.
- `401 MFA challenge expired — log in again` — challenges live 5 minutes.
- `401 Invalid MFA challenge` — unknown, spent or deleted token.

The challenge token authenticates nothing by itself (`/api/me` with it answers 401). Codes are accepted with a drift of exactly ±1 step (30 seconds each side) and are replay-guarded: a spent code never works again inside its window, so two logins within the same 30-second step need the next code.

### Honest limitations

TOTP only — no SMS, push or WebAuthn. No backup/recovery codes: losing the authenticator loses the account; the documented recovery path is direct database access (`UPDATE users SET mfa_secret = NULL, mfa_last_timestep = NULL WHERE id = ...`) by an operator, never an in-product pretense. The secret is stored encrypted at rest when NOVA_ENCRYPTION_KEY is set (Phase 8, tranche 1 — opt-in AES-256-GCM; plaintext as-is without the key, like the OAuth tokens); losing the key with an encrypted secret answers a clear 409 on login/disable, never a wrong-code error. `/api/auth/mfa/verify` sits on the per-IP auth rate-limit budget with register and login. Admins have no user-MFA management (the console stays read-only).

## RBAC & teams — Phase 7 (tranche 4)

Two things, honestly scoped: **role management** — the audited path that replaces the documented direct-SQL-UPDATE promotion — and **teams**: single-tenant named groups with read-only project sharing. Migration 13 (`rbac-teams`) adds the `teams`, `team_members` (UNIQUE per team+user, role `owner`/`member`) and `project_shares` (UNIQUE per project+team) tables.

**Roles.** NOVA keeps exactly the two roles migration 1 shipped (`admin`, `user`); no third role, no fine-grained permission matrix. Authorization is read LIVE from `users.role` per request: a demoted admin's existing sessions keep working but lose admin power immediately.

### POST /api/admin/users/:id/role

(admin session required) `{ role }` — sets the target user's platform role to `admin` or `user`. Every accepted change is audited as `user.role_changed` (`actor <id> set role of user <id> (email) from '<old>' to '<new>'`). Answers: `400 Role must be admin or user` for any other value; `400 User already has the role '…'` (a change must be a change); `404 User not found`; and `409 Cannot demote the last administrator` — an admin may step down (demoting themselves) only while another admin remains, so the platform can never end up without an administrator. Non-admins answer 403 as on every admin route.

### POST /api/teams

(session required) `{ name, description }` — creates a team; the creator becomes its single `owner` member. `400 Team name is required` / `400 Team name must be at most 200 characters`. Audited as `team.create`.

### GET /api/teams

(session required) `{ teams }` — the caller's teams only: `id`, `name`, `description`, `myRole` (`owner`/`member`), `memberCount`, `sharedProjectCount`, `createdAt`. A team the user is not in appears nowhere.

### GET /api/teams/:id

(session required, member or owner only — everyone else answers 404 `Team not found`) `{ id, name, description, myRole, members }` (each `id`, `email`, `name`, `role`, `joinedAt`) `and sharedProjects` (each `id`, `name`, `ownerId`, `ownerEmail`, `sharedAt`).

### POST /api/teams/:id/members

(owner only) `{ email }` — adds an ALREADY-REGISTERED user as a member; there are no email invitations and no signup flow. `400 Invalid email address`; `404 No registered user with this email`; `409 User is already a member of this team`; `403 Only the team owner can do this` for members. Audited as `team.member_added`.

### DELETE /api/teams/:id/members/:userId

(owner only) Removes a member; `404 Member not found`; the owner cannot be removed — `400 The team owner cannot be removed` (ownership transfer is not built; delete the team instead). Audited as `team.member_removed`.

### POST /api/teams/:id/leave

(member only; `400 The team owner cannot leave — delete the team instead`) The member removes themselves. Audited as `team.member_left`.

### DELETE /api/teams/:id

(owner only) Deletes the team WITH its memberships and its project shares — a share cannot outlive the team that granted it. Audited as `team.delete`.

### POST /api/projects/:id/shares

(project owner only) `{ teamId }` — shares the project read-only with a team the sharer belongs to. The sharer must BOTH own the project (`404 Project not found` otherwise) AND be a member of the team (`403 You are not a member of this team`; `404 Team not found`). `409 Project already shared with this team`. Audited as `project.share`.

### DELETE /api/projects/:id/shares/:teamId

(project owner only) Removes the share; `404 Share not found`. Audited as `project.unshare`.

### What a shared member can actually read

Exactly three read paths open to members, each answering an `access: "owner" | "member"` field so clients can render members read-only:

- `GET /api/projects/:id` — the project row plus `access` (members see the same fields; outsiders 404 as before).
- `GET /api/projects/:id/artifacts` — `{ access, artifacts }`, the artifact list.
- `GET /api/artifacts/:id/download` and `GET /api/artifacts/:id/export/:format` — downloading and exporting (md/docx/pdf/xlsx).

Everything else stays owner-only: chat, memory, files, image and deck generation, code runs, agents, workflows, triggers, schedules, VCS, and every mutation (`GET /api/artifacts/:id` detail and version creation included). A shared member cannot rename, run, edit or export anything that mutates — sharing is read-only by construction, not by convention.

The web client gained a teams page (create team, members, share/unshare, a read-only shared-project view) and the admin users table gained promote/demote buttons (confirm dialog; the server enforces the same rules).

### Honest limitations

Two roles only — no third role, no per-permission grants, no per-route RBAC beyond owner/member/admin. A team has exactly ONE owner (the creator); ownership transfer is not built — the owner must delete the team or stay. Membership is by existing account only — no invitations, no signup links. Sharing is read-only and limited to the project view, its artifact list and artifact downloads/exports — no chat, no runs, no file contents; conversation-owned artifacts are never reachable through a share. Teams are single-tenant groups, NOT multi-tenant organizations: a team owns nothing, and the platform remains one deployment for everyone. Role changes and team routes sit on the shared per-user api rate-limit tier. The console's role management cannot demote the last administrator (a direct SQL UPDATE can — that is the operator's escape hatch, documented here rather than pretended away).

## Billing: credits & plans — Phase 7 (tranche 5)

The other side of a balance that already existed: spend accounting (`usage_events`, `GET /api/usage/summary`) and the hard credit limit (402 `Insufficient credits for this operation` in the orchestrator) have been real since Phase 1, and soft budgets warn since Phase 3. Tranche 5 adds what the money side lacked — a credit ledger, the audited admin adjustment path that closes ADR-021's documented "no credit adjustment" gap, and a seeded plan registry with admin-assigned subscriptions and an in-process renewal sweep. Migration 14 (`billing-plans`) creates `plans` (seeded: `free` 1000 and `pro` 10000 credits per month), `plan_subscriptions` (one row per user, keyed on the user) and `credit_events` (the grant ledger). There is NO payment processing anywhere: the plan price is display text, nothing is ever charged, no gateway, no webhooks, no invoices.

### GET /api/plans

(authenticated) The active plan registry, cheapest first: `[{ id, name, monthlyCredits, priceDisplay, isActive }]`. Display only — assignment is an admin action.

### GET /api/me/credits

(authenticated) The caller's own money view: `credits` (the live balance), `spent` (lifetime spend from `usage_events` — the unchanged spend record), `granted` (lifetime positive ledger deltas), `subscription` (`null` or `{ planId, planName, monthlyCredits, priceDisplay, renewedAt }`) and `events` (the newest 50 `credit_events` rows: `delta`, `kind` — `admin_adjustment` | `plan_grant` | `plan_renewal` — `reason`, `actorId`, `createdAt`). Honest note: the 1000-credit registration default predates the ledger and appears in neither `granted` nor `events`.

### POST /api/admin/users/:id/credits

(admin session required) `{ delta, reason }` — the audited credit adjustment. `delta` must be a finite non-zero number (400 otherwise), `reason` a non-empty string (400 otherwise), the user must exist (404), and the resulting balance can never be negative (409 `Adjustment would leave a negative balance` — credits are a hard currency, not a debt). Every accepted change writes a `credit_events` row and an audit row `user.credits_adjusted` (actor, from→to, reason) inside one transaction. Answers `{ id, email, credits, delta, reason }`.

### POST /api/admin/users/:id/plan

(admin session required) `{ planId }` — assigns (or changes) the user's plan. Unknown user or plan 404 (only active plans can be assigned); a non-integer `planId` 400. The FIRST month is granted immediately (a `plan_grant` ledger row, audited `user.plan_assigned`), and the next renewal is one fixed 30-day interval away; reassigning a plan regrants — an operator action, audited, exactly like a credit adjustment would be. Answers `{ userId, plan: { planId, planName, monthlyCredits, priceDisplay, renewedAt } }`.

### DELETE /api/admin/users/:id/plan

(admin session required) Cancels the user's subscription: the row is deleted, nothing is refunded, future renewals stop. Cancelling without a subscription answers 400. Audited as `user.plan_cancelled`.

### The renewal sweep

`billingTick` runs on the server's own in-process 1-minute timer (started when it listens, like the workflow scheduler's). Every due subscription grants its plan's monthly credits, writes a `plan_renewal` ledger row and a `billing.renewal` audit row in one transaction, and advances the renewal date by one interval. The interval is a FIXED 30 days (not calendar months), and there is NO catch-up: a renewal that is months overdue grants ONE interval and jumps to now + 30 days. While the process is down nothing renews; a failed renewal is audited and skipped, retrying at its NEXT interval; inactive plans are skipped untouched.

### Honest limitations

NO payment processing: nothing is ever charged, the plan prices are informational text, and no gateway/webhook/invoice exists. No self-service subscriptions — assignment is an operator action, which also means reassignment regrants (audited). The registration grant is not in the ledger (it predates it; direct SQL remains the operator's own path). Plans are seeded reference data — there is no plan management API, and the seeds live in migration 14. The renewal timer lives and dies with the API process, the interval is a fixed 30 days, and missed renewals are never backfilled (one grant at the next tick). All billing routes sit on the shared per-user api rate-limit tier.

## Backups — Phase 7 (tranche 6)

Logical, file-based backups of the whole database, honestly scoped. A backup is ONE JSON file (`{ format: 1, app: 'nova', createdAt, dialect, tables }`) holding every application table, read through the unified `DataStore` inside one consistent transaction and written to the server's filesystem (`NOVA_BACKUP_DIR`; default: a `backups/` directory beside the SQLite database). The table list is DERIVED from the migration registry (`BACKUP_TABLES` in `src/backups.ts`), never hand-maintained; `schema_migrations` (the ledger itself), `backups` (the history index — operational metadata, not user data) and the derived FTS index are deliberately excluded (the existing triggers rebuild the index from restored rows). Migration 15 (`backups`) adds the history table: one row per attempt, `manual` or `scheduled`, `completed` or `failed` (a failed attempt keeps its reason — history is history).

### POST /api/admin/backups

(admin session required) Creates a manual backup now. Everything is audited (`backup.created`). Answers the history row: `{ id, kind, status, fileName, tables, rows, bytes, error, actorId, createdAt }`. A failure is recorded as a `failed` row plus a `backup.failed` audit row and answers 500 honestly.

### GET /api/admin/backups

(admin session required) The newest 50 attempts first, `completed` AND `failed` alike: `{ backups: [...] }` (same shape as above).

### GET /api/admin/backups/:id/download

(admin session required) Serves the dump file itself as a JSON attachment. A `failed` attempt answers 409 (there is no file); a vanished file answers 404.

### POST /api/admin/backups/:id/restore

(admin session required) Restores backup `:id`. Restore is an EXACT SNAPSHOT, never a merge: inside ONE transaction every application table is emptied (children first — foreign keys are ON) and the dump's rows are inserted back (parents first). Rows created after the backup vanish; post-backup mutations undo. Tables absent from the dump end up empty. The dump is fully validated BEFORE any statement runs — an unknown table, an invalid identifier or a non-primitive value answers 400 and nothing executes; a `failed` attempt answers 409; an unknown id 404. The restore is audited (`backup.restored`) AFTER the transaction commits, so the audit row lands on the restored data. Answers `{ id, tables, rows, createdAt }`.

### DELETE /api/admin/backups/:id

(admin session required) Deletes the dump file from disk and its history row (audited `backup.deleted`). A `failed` row (no file) can be deleted too. Unknown id 404.

### Scheduled backups

Opt-in and in-process, like the other sweeps: set `NOVA_BACKUP_INTERVAL_MIN` to a whole number of minutes (default: disabled). The timer is unref'd and in-flight-guarded, starts when the server listens, dies with the process, and NEVER backfills missed windows; a failed attempt is recorded (`failed` row + `backup.failed` audit) and the next attempt is the next interval. Scheduled rows carry no actor.

### Honest limitations

The dump files live on the SAME DISK as the database by default — no off-site replication, no retention policy; copying the directory elsewhere is the operator's job, and a disk failure takes the database and its backups together. The file itself is ENCRYPTED (AES-256-GCM) when NOVA_ENCRYPTION_KEY is set (Phase 8, tranche 1): the bytes metadata and audit report the stored size, the download serves the file as stored (encrypted bytes — another instance with the same key restores them), and restoring an encrypted dump without the key answers a clear 409 before any statement runs. Restore replaces EVERYTHING, including sessions and audit history, so an admin restoring an older backup may log themselves out (their session postdates the snapshot) — that is inherent to a snapshot, not a bug. There is no size cap and no incremental/deduplicated storage: every dump scales with the database. The dump is one consistent transaction on SQLite (the synchronous driver); on Postgres the same code runs through the async pool, and like the rest of `PostgresStore` it is unit-tested against a fake pool only, never against a live server in CI. The backup's own audit row postdates its snapshot, so it does not survive restores of that backup. All backup routes sit on the shared per-user api rate-limit tier.

## Observability — Phase 7 (tranche 7)

The platform's own request metrics, in-memory and in-process, with no external dependencies and no pretense. `src/observability.ts` hooks into the server at the top of every HTTP request — API calls, static files and 404s alike — and settles each one on the response's `finish` or `close` event (whichever comes first; a settled guard makes double delivery harmless, and an aborted connection still settles the gauge). There is no migration: metrics are written on every request and persisting them would mean a database write per request, which this tranche deliberately avoids (the same trade-off the rate limiter makes).

### GET /api/admin/metrics

(admin session required; non-admins 403, anonymous 401) A point-in-time snapshot of the in-memory state:

```json
{
  "startedAt": "2026-12-18T09:00:00.000Z",
  "uptimeSeconds": 123.4,
  "memory": { "rssMB": 87.3, "heapUsedMB": 21.4 },
  "requests": { "total": 1520, "inFlight": 2, "status2xx": 1400, "status3xx": 0, "status4xx": 118, "status5xx": 2 },
  "recentRequests": [{ "method": "GET", "path": "/api/health", "status": 200, "durationMs": 3, "ts": "..." }],
  "serverErrors": [{ "ts": "...", "method": "POST", "path": "/api/...", "message": "..." }]
}
```

- `requests.total` counts every settled request since process start, split by status class (`status2xx`/`status3xx`/`status4xx`/`status5xx`); `inFlight` is the live gauge (the metrics request itself is in flight while it is being served).
- `recentRequests` is the ring of the 200 most recent requests, NEWEST first (method, path, status, durationMs, ts). The counter keeps everything; the ring keeps the tail.
- `serverErrors` is the ring of the 50 most recent UNHANDLED errors — the non-HttpError 500s the server already logs to stderr — newest first. HttpError responses (4xx, 402, etc.) are the API's own honest answers and never appear. This supersedes the admin console's old "no general error log" gap, in memory only.
- `startedAt` is module-load time (effectively when this API process booted), `uptimeSeconds` and `memory` come straight from `process`.

The web client's admin page gained an observability section: stat cards (uptime, total requests, 4xx, 5xx, in-flight, RSS memory), the unhandled-server-errors table and the recent-requests table.

### Honest limitations

Everything is IN-MEMORY per process — a restart wipes every counter and ring; the metrics of multiple API processes are NOT merged. There is NO persistence (stated design: a request metric on every request must not become a database write), no external sink or export (no Prometheus endpoint, no OpenTelemetry, no log shipping — an admin reads the JSON or nothing does), no per-user attribution (authentication happens inside the route handlers, after observation begins — attributing a request would duplicate the auth lookup on every request), no request bodies or query strings (paths only), and no reset route (an admin cannot erase the truth; a restart is the only real reset). The route sits on the shared per-user api rate-limit tier like every other admin route.

## Encryption at rest — Phase 8 (tranche 1)

Opt-in, application-layer AES-256-GCM (`src/crypto.ts`, zero dependencies) for the fields that are secrets by nature. Without `NOVA_ENCRYPTION_KEY` NOTHING changes — the long-documented plaintext behavior. With the key set:

- **MFA/TOTP secrets** (`users.mfa_secret`): stored as the self-describing envelope `enc:v1:<iv>:<tag>:<ciphertext>` on every enable; login (`/api/auth/mfa/verify`) and disabling decrypt transparently. Losing the key answers `409` (`the MFA secret is encrypted and NOVA_ENCRYPTION_KEY is missing or wrong — contact the operator`), never a wrong-code `400`.
- **OAuth tokens** (`integrations.access_token` / `refresh_token`): encrypted at the connect write. Nothing consumes them yet; the listing never exposed them either way.
- **Backup dump files**: the file on disk is the encrypted envelope; `bytes` metadata and the audit row report the STORED size; the download serves the file as stored (encrypted bytes — another instance with the same key restores them); restore decrypts transparently, and an encrypted dump without its key answers `409` before any statement runs.

The key is a 64-char hex string (the raw 32-byte key) or any other non-empty string, treated as a passphrase and stretched with scrypt and a fixed versioned salt (`nova-at-rest-v1`), cached per value. Decryption fails closed (GCM tag): tampering, a wrong key and a missing key are indistinguishable from the inside and all answer the same honest null → named 409. Existing plaintext values pass through untouched forever (no migration, by design).

Honest scope: application-layer protection of the listed fields ONLY — no full-database encryption (SQLite `PRAGMA key` / Postgres TDE remain the operator's job), session tokens and password hashes are deliberately not covered (bearer rows with TTLs / one-way hashes), no key rotation API (rotating means decrypting and rewriting by hand), no KMS, no HSM, and the same key protects every listed field (no per-field keys).

## Upload malware scanning — Phase 8 (tranche 2)

The single upload surface (`POST /api/projects/:id/files`) scans every decoded buffer BEFORE any text extraction, insertion or workflow dispatch (`src/uploadscan.ts`, zero dependencies). Two named checks:

- **The EICAR standard antivirus-test signature**, matched anywhere in the buffer — the canonical industry proof that a scanner is actually wired in, not a claim.
- **Native executable headers** — PE ("MZ"), ELF, Mach-O in every endianness variant plus fat binaries — by magic bytes at offset 0. A file claiming a textual MIME but carrying an executable header is a disguise or a mistake; this platform keeps extracted text only and has no use for native executables.

A refusal answers a named `422` with the reason as the error message, stores NOTHING (no file row), and writes an audited `file.upload_rejected` row naming the file and project — attempts are visible in the audit trail, never silently dropped. Legitimate textual uploads and non-executable binaries (PNG, zip/DOCX containers) behave exactly as before.

Honest scope: signature + magic-byte checks ONLY, not an antivirus engine — no heuristic analysis, no archive unpacking (zip/DOCX stay legal containers), no sandbox detonation, no database of wild malware. Magic bytes are checked at offset 0 only (an executable hidden mid-file passes — stated, not hidden; the bytes are dropped after text extraction anyway, and the extracted TEXT of a binary payload is inert). The raw bytes were never stored, executed or served anyway, so the residual exposure is the extracted text and its downstream model consumption, both unchanged by this check.

## CSRF/origin hardening — Phase 8 (tranche 3)

Applies to EVERY route uniformly, in `server.ts` BEFORE routing and authentication — documented once here instead of per row. The rule (`src/origin.ts`):

- POST/PUT/PATCH/DELETE requests that DECLARE a browser `Origin` header unlike this deployment answer `403` with a named reason, and the refusal is audited as `request.origin_rejected` — an anonymous row (`user_id` NULL), because the refusal precedes authentication.
- Same-origin means host:port equality against the `Host` header, or the FIRST `X-Forwarded-Host` value when a proxy forwards one — case-insensitive, default ports (80/443) normalized away, the scheme deliberately NOT compared (a proxy's scheme is not knowable server-side; `requestOrigin()` guesses it the same way for OAuth redirect URIs).
- The literal `Origin: null` (sandboxed iframe, privacy context) is refused: this platform has no legitimate sandboxed caller.
- `GET`/`HEAD`/`OPTIONS` are exempt — navigation, static files, download links with `?token=` and the OAuth callback behave exactly as before.
- Requests with NO `Origin` header (curl, server-side clients, the platform's own tests) are exempt — nothing about non-browser clients changes.
- `NOVA_ALLOWED_ORIGINS` (comma-separated exact origins, read live per request like the rate limits), when set, REPLACES the same-host default with an authoritative allowlist: every declared Origin on a state-changing request must equal one entry (scheme://host[:port], normalized), INCLUDING the deployment's own origin — an operator who sets it must list their own site too.

Honest scope: defense in depth, not CSRF prevention — the Bearer-token API already mitigates classic CSRF structurally (no cookies anywhere, and browsers do not attach the Authorization header cross-site). The check reads the DECLARED Origin header only: a client that controls its own headers can always lie by omission, which is exactly why the Bearer token remains the real boundary. No CSRF tokens (meaningless for a header-token API), no Referer/Sec-Fetch-Site reliance. Behind a proxy that forwards neither Host nor X-Forwarded-Host, a legitimate browser request is refused (fail closed with the named error, never a silent drop — the operator's fix is forwarding the header or listing the origin in `NOVA_ALLOWED_ORIGINS`).
