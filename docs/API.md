# NOVA AI STUDIO — API Reference (Phase 1)

Base URL: `http://127.0.0.1:8787` — JSON bodies, UTF-8.
Auth: `Authorization: Bearer <token>` from register/login.

## Auth

| Method | Path | Body | Notes |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | `{email, password, name}` | password ≥ 8 chars; returns `{token, user}` |
| POST | `/api/auth/login` | `{email, password}` | returns `{token, user}` |
| POST | `/api/auth/logout` | — | revokes the session |
| GET | `/api/me` | — | current user profile + credits |

## Projects

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/projects` | list own projects |
| POST | `/api/projects` | `{name, description?}` |
| GET | `/api/projects/:id` | ownership enforced |
| PATCH | `/api/projects/:id` | `{name?, description?, status?}` (active/paused/archived) |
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
| POST | `/api/projects/:id/files` | `{name, mime, contentBase64}` ≤ 8 MB; text/CSV/JSON/PDF text extraction |
| GET | `/api/projects/:id/files` | list with `extracted_chars` |
| GET | `/api/files/:id` | `{name, mime, text}` |
| DELETE | `/api/files/:id` | owner only |

## Chat & conversations

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/projects/:id/chat` | `{message, conversationId?, fileIds?}` — full orchestrator pipeline; project memory + files auto-included as context |
| POST | `/api/chat` | quick chat without a project |
| GET | `/api/projects/:id/conversations` | list |
| GET | `/api/conversations/:id` | full message history |

Chat response shape:

```json
{
  "plan": { "taskKind": "planning", "language": "ar", "complexity": "standard",
            "steps": ["..."], "contextSources": ["ذاكرة المشروع (2 مدخلات)"] },
  "completion": { "text": "...", "provider": "nova-local", "model": "nova-local-economy-1",
                  "tokensIn": 12, "tokensOut": 210, "costCredits": 0, "latencyMs": 1 },
  "validation": { "passed": true, "checks": ["..."], "warnings": [] },
  "messageId": 42, "conversationId": 7
}
```

## Usage & system

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/usage/summary` | credits balance + per-provider/model/task aggregates |
| GET | `/api/models` | gateway registry: capabilities, quality, speed, costs, enabled |
| GET | `/api/health` | liveness |

## Errors

Non-2xx responses are `{ "error": "<message>" }`. Statuses: 400 validation, 401 unauthenticated, 402 insufficient credits, 404 not-found/ownership, 409 conflict, 413 too large, 500 internal.
