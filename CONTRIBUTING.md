# Contributing to NOVA AI STUDIO

## Principles (from the master directive — non-negotiable)

1. Inspect before changing; preserve working functionality.
2. Real functionality, not decorative UI. A visible button alone is not a feature.
3. Never fabricate completed work; label prototypes clearly.
4. Never expose secrets; never run unsafe code outside isolation.
5. Validate AI outputs before delivery.
6. Modular architecture; avoid unnecessary dependencies and premature microservices.

## Workflow

- Branch from `main` with a descriptive name (`feat/...`, `fix/...`).
- TypeScript strict mode must pass: `npm run typecheck`.
- Every feature/fix ships with tests: `npm test` must stay green.
- Update docs (`docs/`) and `.env.example` when behavior or configuration changes.
- Keep commits focused; write messages in the imperative mood.

## Code conventions

- Zero runtime dependencies by default — propose any new dependency in the PR description with justification. Test-enforced since Phase 8 tranche 4: `test/ciguard.test.ts` fails the build if runtime `dependencies` appear, if `devDependencies` leave the allowlist (typescript, @types/node), or if any lockfile external is not dev-only.
- Server code lives in `apps/api/src` (routes in `routes/`, engines in `gateway/` and `orchestrator/`).
- Repository code targets the `DataStore` interface (`src/store/types.ts`): never import `node:sqlite` outside `src/store/`, and keep SQL portable (positional `?` placeholders, explicit ISO timestamps, no dialect-specific functions; driver features behind `capabilities`).
- Schema changes ship as the next versioned migration in `src/store/migrations.ts` with SQL for both dialects — never edit an already-applied migration, append version N+1 instead.
- All user-facing text supports Arabic and English; Arabic is the primary language, RTL first.

## Definition of Done

Requirements understood · implementation exists · tests ran and pass · no known critical regression · docs updated · honest report of what remains.
