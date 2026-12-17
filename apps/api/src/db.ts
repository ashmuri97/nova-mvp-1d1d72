/**
 * Compatibility facade (Phase 4, repository unification).
 *
 * The data layer now lives in ./store/ — a unified DataStore interface with
 * versioned migrations and driver implementations. `openDatabase` returns
 * the unified store (a SqliteStore, which keeps a `prepare()` escape hatch
 * so existing tests and tooling continue to work unchanged).
 */

export { openSqliteStore as openDatabase, SqliteStore } from './store/sqlite.js';
export { ftsProbe as ftsAvailable } from './store/migrations.js';
export type { DataStore, MigrationStatus } from './store/types.js';
