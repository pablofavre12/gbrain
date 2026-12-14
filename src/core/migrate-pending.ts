import type { BrainEngine } from './engine.ts';
import { engineKey } from './engine-key.ts';
import { upstreamSchemaVersion } from './fork-migration-state.ts';
import { LATEST_SCHEMA_VERSION, LATEST_UPSTREAM_SCHEMA_VERSION } from './schema-migrations/latest.generated.ts';

const SCHEMA_VERSION_SEEN = Symbol('gbrain.schemaVersionSeen');
const SCHEMA_VERSION_AT_CONNECT = Symbol('gbrain.schemaVersionAtConnect');
type Recorded = { [SCHEMA_VERSION_SEEN]?: number; [SCHEMA_VERSION_AT_CONNECT]?: number };

/** GST-2687: records the schema version (fork: the upstream-numbered one, `schema.upstream_version`) on the engine as it just read or wrote it (the connect gate below, migrations); a transaction or view records on its engine. */
export function noteSchemaVersion(engine: object, version: number): void {
  const recorded = engineKey(engine) as Recorded;
  recorded[SCHEMA_VERSION_SEEN] = Number.isInteger(version) ? version : undefined;
  if (recorded[SCHEMA_VERSION_AT_CONNECT] === undefined && Number.isInteger(version)) recorded[SCHEMA_VERSION_AT_CONNECT] = version;
}

/** The first schema version recorded on `engine`, read before this process migrated anything; above 1, the brain's schema existed before this run. */
export function schemaVersionAtConnect(engine: object): number | undefined {
  return (engineKey(engine) as Recorded)[SCHEMA_VERSION_AT_CONNECT];
}

/** The schema version `engine` (or the engine a transaction or view belongs to) last recorded, read with no query; undefined when none was. */
export function schemaVersionSeen(engine: object): number | undefined {
  return (engineKey(engine) as Recorded)[SCHEMA_VERSION_SEEN];
}

/**
 * Cheap probe: does this engine have schema migrations pending?
 *
 * Reads the `version` config row in a single round-trip (no schema replay,
 * no migration apply) and compares it with the generated latest version, so
 * it never loads the migration modules themselves (migrate.ts does; it
 * re-exports this). Used by `connectEngine` to gate `initSchema()` so
 * short-lived CLI invocations on already-migrated brains don't pay the
 * full bootstrap-probe + SCHEMA_SQL replay + ledger-check cost on every
 * `gbrain stats` / `gbrain query` / `gbrain doctor`.
 *
 * Defensive: treats a getConfig failure (config table missing, query error)
 * as "yes pending" so the caller falls through to the full initSchema path.
 * Worst case on a wedged brain is one extra schema replay — same as before.
 *
 * Closes #651 in cooperation with the post-upgrade auto-apply hook (X1)
 * without the perf cost #652 would have introduced on every CLI call.
 */
export async function hasPendingMigrations(engine: BrainEngine): Promise<boolean> {
  try {
    const currentStr = await engine.getConfig('version');
    const current = parseInt(currentStr || '1', 10);
    // Fork: `version` is the fork bookmark (>=9000 band); upstream-numbered
    // gates compare against `schema.upstream_version`, so record that one.
    const upstream = await upstreamSchemaVersion(engine, current);
    noteSchemaVersion(engine, upstream);
    return current < LATEST_SCHEMA_VERSION || upstream < LATEST_UPSTREAM_SCHEMA_VERSION;
  } catch {
    return true;
  }
}

/**
 * Fork: the schema version gates compare against. `version` is the fork bookmark (the highest applied migration, >= 9000
 * once a fork migration ran), so while upstream migrations are still pending it already reads as head. Here: the upstream
 * checkpoint (`schema.upstream_version`) while it lags LATEST_UPSTREAM_SCHEMA_VERSION, else `version`. `fallback` when
 * `version` is unset; a bookmark upstreamSchemaVersion rejects is returned as read.
 */
export async function effectiveSchemaVersion(engine: BrainEngine, fallback = 1): Promise<number> {
  const version = parseInt((await engine.getConfig('version')) || String(fallback), 10);
  if (!Number.isSafeInteger(version) || version < 9000) return version;
  const upstream = await upstreamSchemaVersion(engine, version);
  return upstream < LATEST_UPSTREAM_SCHEMA_VERSION ? upstream : version;
}

/** Fork: the upstream-numbered schema version (`schema.upstream_version`, or `version` below 9000); 0 when unset or unreadable. */
export async function upstreamSchemaVersionOf(engine: BrainEngine): Promise<number> {
  const version = Number(await engine.getConfig('version'));
  if (!Number.isSafeInteger(version) || version < 1) return 0;
  return upstreamSchemaVersion(engine, version);
}
