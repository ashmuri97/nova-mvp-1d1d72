# NOVA AI STUDIO — Security (covers all implemented phases)

## Implemented controls

| Control | Implementation |
| --- | --- |
| Password storage | scrypt (64-byte key, random 16-byte salt per user) |
| Sessions | 256-bit random tokens, DB-stored, 7-day expiry, cleaned on login |
| Auth on every private route | central `withAuth` + `requireAuth`; 401 otherwise |
| Object-level authorization | every project/memory/file/conversation query validates `user_id` ownership |
| Input validation | JSON body parsing with hard errors, email regex, password length, memory-kind whitelist, status whitelist |
| Payload limits | 10 MB JSON body cap → 413; 8 MB file cap → 413 |
| Upload malware scanning | boundary check on the single upload surface (`src/uploadscan.ts`): the EICAR test signature anywhere in the buffer and native executable headers (PE/ELF/Mach-O) at offset 0 answer a named 422, are audited (`file.upload_rejected`) and nothing is stored; signature + magic-byte checks only — no engine, no heuristics, no unpacking; the raw bytes were never stored or served anyway (tranche 2) |
| CSRF/origin hardening | state-changing requests (POST/PUT/PATCH/DELETE) that declare a browser Origin unlike the deployment answer a named 403 before any route runs and write an anonymous audit row (`request.origin_rejected`, user_id NULL); GET/HEAD/OPTIONS and header-less (non-browser) requests are exempt; same-origin = host:port vs Host or the first X-Forwarded-Host value, scheme not compared; NOVA_ALLOWED_ORIGINS, when set, is the authoritative exact allowlist (the deployment's own origin must be listed); Bearer tokens remain the real boundary — no cookies anywhere (tranche 3) |
| CI hardening (supply chain) | two halves, honestly named: the ADVISORY half is an `npm audit --audit-level=high` step in CI (needs the npm registry's advisory data — it runs in CI only, where the registry is reachable); the STRUCTURAL half is a test-enforced guard (`test/ciguard.test.ts`, zero dependencies): zero runtime dependencies in apps/api and the root package.json, devDependencies exactly the allowlist (typescript, @types/node), lockfile externals exactly the allowlist plus undici-types (@types/node's sole transitive dependency), and every external entry dev-only — plus a hardened workflow: actions pinned to full 40-char SHAs with version comments, `permissions: contents: read`, `timeout-minutes: 15`, `npm ci --ignore-scripts` (tranche 4). Honest scope: the structural guard is a gate, not a scanner — it proves the dependency surface stays tiny, dev-only and allowlisted; it does NOT detect malicious code inside the allowlisted packages, and the pinned SHAs are not verified against the upstream registry by any test |
| SQL injection | parameterized statements only (prepared statements throughout) |
| XSS | all client rendering escapes via `esc()`; `X-Content-Type-Options: nosniff` |
| Clickjacking | `X-Frame-Options: DENY` |
| Path traversal | static handler normalizes and constrains to the public dir; unknown paths fall back to `index.html`; covered by a test |
| Reconnaissance surface | no stack traces to clients; 500s are generic, details server-side only |
| Audit trail | `audit_log` rows for registration and destructive actions |
| Cost abuse | credits balance checked before paid operations; per-call usage records; admin credit adjustments are audited, require a reason and can never leave a negative balance (tranche 5) |
| Tool execution | tools run server-side only, scoped to the conversation's project; failures are reported back to the model (`{ok: false, error}`), never thrown to the client; the loop is capped at 3 rounds |
| Schema changes | versioned migration registry only — never ad-hoc DDL; pending migrations apply transactionally and are recorded in the `schema_migrations` ledger (drift visible via `GET /api/health`) |
| Backup & restore | admin-only via `requireAdmin`, every action audited (`backup.created`/`restored`/`deleted`); dumps validated before restore executes anything (unknown tables/identifiers answer 400); restore is one transaction; no durability claims — files sit on the same disk (tranche 6) |

## AI-specific controls

- Imported file content is injected as **context**, never as instructions to the platform itself.
- The local engine never fabricates answers from absent context — it reports missing context honestly (covered by a test).
- Model routing is bounded: fixed candidate chain, no uncontrolled loops; external calls have a 60 s timeout.
- Every completion is validated before delivery; warnings (e.g. local-engine usage, language mismatch) are surfaced to the user.

## Not yet implemented (planned)

Nothing — the original planned list is now empty. The single remaining item, "dependency scanning in CI beyond npm audit", landed with Phase 8, tranche 4: the CI workflow now runs an `npm audit --audit-level=high` advisory step (registry-based, CI-only) and a test-enforced structural guard keeps the dependency surface zero-runtime, dev-only and allowlisted, with the workflow itself hardened (SHA-pinned actions, least-privilege permissions, a timeout, `npm ci --ignore-scripts`); stated honestly, the guard is a gate not a scanner and nothing detects malicious code inside the allowlisted packages. Landed already (Phase 7): in-memory rate limiting (tranche 2), TOTP multi-factor authentication (tranche 3), audited role management with the last-administrator guard plus single-tenant teams with read-only project sharing (tranche 4), the credits ledger with audited never-negative adjustments (tranche 5), file-based backups with an exact-snapshot restore (tranche 6), and in-memory admin-only observability (tranche 7: request counters, recent-request and unhandled-error rings — admin-gated, paths only, no user attribution, no persistence, and a restart wipes it; it is a live window, not an audit trail — that remains audit_log). Encryption at rest landed with Phase 8, tranche 1: MFA/TOTP secrets, OAuth tokens and backup dump files are opt-in AES-256-GCM encrypted (NOVA_ENCRYPTION_KEY) — application-layer protection of the listed fields only, no full-database encryption, no key rotation API, and a missing or wrong key answers a named 409 instead of silent failure. Upload malware scanning landed with Phase 8, tranche 2: an audited, named-422 boundary check (EICAR signature + executable magic bytes) on the single upload surface — a boundary check, not an antivirus engine, honestly. Origin hardening landed with Phase 8, tranche 3: state-changing requests that declare a cross-origin browser Origin answer a named, audited 403 before any route runs — defense in depth ahead of any future cookie auth (the Bearer-token API mitigates classic CSRF structurally already); the check reads the DECLARED Origin header only, NOVA_ALLOWED_ORIGINS is the authoritative exact allowlist when set, and CSRF tokens remain unbuilt (meaningless for a header-token API). See ROADMAP Phase "Quality & Security".

## Reporting

Please open a GitHub issue for anything you find. Do not include secrets in issues.
