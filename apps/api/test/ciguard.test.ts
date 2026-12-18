import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';

/**
 * Quality & Security, tranche 4: CI hardening (Phase 8).
 *
 * This is the STRUCTURAL half of dependency scanning beyond npm audit:
 * the advisory half is the `npm audit --audit-level=high` step in CI
 * (registry-based, needs the npm registry's advisory data), while these
 * tests enforce the supply-chain shape that makes the platform's
 * zero-dependency philosophy a checked fact instead of a claim:
 *
 *   - zero runtime dependencies in apps/api and the root package.json,
 *   - devDependencies limited to the allowlist (typescript, @types/node),
 *   - lockfile externals limited to the allowlist plus undici-types
 *     (@types/node's sole transitive dependency),
 *   - every external lockfile entry dev-only (workspace link entries skipped),
 *   - ci.yml actions pinned to full 40-character SHAs with version comments,
 *   - ci.yml grants least privilege (contents: read) and is time-bounded.
 *
 * Honest scope (stated, not hidden): this is a structural gate, not a
 * scanner — it proves the dependency surface stays tiny, dev-only and
 * allowlisted; it does NOT detect malicious code inside the allowlisted
 * packages, verify the pinned SHAs against the upstream registry, or
 * replace the advisory audit.
 */

interface LockEntry {
  version?: unknown;
  dev?: unknown;
  link?: unknown;
}

function findRepoRoot(): string {
  let dir = process.cwd();
  for (;;) {
    if (existsSync(join(dir, '.github', 'workflows', 'ci.yml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error('repository root not found: no .github/workflows/ci.yml at or above ' + process.cwd());
}

const root = findRepoRoot();

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

const apiPkg = readJson(join(root, 'apps', 'api', 'package.json'));
const rootPkg = readJson(join(root, 'package.json'));

function dependenciesOf(pkg: Record<string, unknown>): Record<string, string> {
  const deps = pkg['dependencies'];
  if (deps === undefined) return {};
  assert.equal(typeof deps, 'object', 'dependencies must be an object');
  return deps as Record<string, string>;
}

const lock = readJson(join(root, 'package-lock.json'));

function lockEntries(): Record<string, LockEntry> {
  const packages = lock['packages'];
  assert.equal(typeof packages, 'object', 'package-lock.json must have a packages map');
  return packages as Record<string, LockEntry>;
}

function externals(): Array<[string, LockEntry]> {
  const out: Array<[string, LockEntry]> = [];
  for (const [key, entry] of Object.entries(lockEntries())) {
    if (key === '' || key === 'apps/api') continue; // workspace roots
    if (entry.link === true) continue; // workspace links
    out.push([key, entry]);
  }
  return out;
}

test('apps/api and the root package.json declare ZERO runtime dependencies', () => {
  assert.deepEqual(Object.keys(dependenciesOf(apiPkg)).sort(), []);
  assert.deepEqual(Object.keys(dependenciesOf(rootPkg)).sort(), []);
});

test('devDependencies are exactly the allowlist (typescript, @types/node)', () => {
  const dev = apiPkg['devDependencies'];
  assert.equal(typeof dev, 'object', 'devDependencies must be an object');
  const names = Object.keys(dev as Record<string, string>).sort();
  assert.deepEqual(names, ['@types/node', 'typescript']);
});

test('lockfile externals are exactly the allowlist (typescript, @types/node, undici-types)', () => {
  const names = externals().map(([key]) => key).sort();
  assert.deepEqual(names, ['node_modules/@types/node', 'node_modules/typescript', 'node_modules/undici-types']);
});

test('every external lockfile entry is dev-only', () => {
  const entries = externals();
  assert.ok(entries.length > 0, 'expected at least one external lockfile entry');
  for (const [key, entry] of entries) {
    assert.equal(entry.dev, true, key + ' must be dev-only (dev: true)');
  }
});

test('every ci.yml action is pinned to a full 40-char SHA with a version comment', () => {
  const ciYml = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const lines = ciYml.split(/\r?\n/).filter((line) => /^\s*-\s*uses:/.test(line));
  assert.ok(lines.length >= 2, 'expected at least two action uses in ci.yml');
  for (const line of lines) {
    const m = line.match(/uses:\s*([^@\s]+)@(\S+)\s*(.*)/);
    if (m === null) {
      assert.fail('unparsable uses line: ' + line);
      return;
    }
    assert.match(m[2], /^[0-9a-f]{40}$/, m[1] + ' is not pinned to a full 40-char SHA: ' + m[2]);
    assert.match(m[3], /#\s*v\d/, m[1] + ' is missing a # vX.Y.Z version comment');
  }
});

test('ci.yml grants least privilege and is time-bounded', () => {
  const ciYml = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(ciYml, /permissions:\s*\r?\n\s*contents:\s*read/, 'ci.yml must set permissions: contents: read');
  assert.match(ciYml, /timeout-minutes:\s*\d+/, 'ci.yml must set timeout-minutes');
});
