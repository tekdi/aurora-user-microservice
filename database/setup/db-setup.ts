/**
 * Non-destructive, one-time PostgreSQL initialization from a database dump.
 *
 * This module is service-agnostic: every external effect (database client,
 * restore command, logging, sleeping) is injected, so it can be reused by
 * other Aurora microservices and unit-tested without a real database.
 * Service-specific wiring lives in `cli.ts`.
 *
 * Golden rule: if the target database contains even ONE application table
 * (or view), nothing is changed. No restore, no migrations, no seeds, no
 * repairs. The only statements ever issued by this module are catalog reads
 * and advisory lock/unlock calls; all schema/data changes come exclusively
 * from restoring the dump into an empty database.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DumpFormat = 'plain' | 'custom' | 'tar' | 'directory';

export const DUMP_FORMATS: readonly DumpFormat[] = ['plain', 'custom', 'tar', 'directory'];

export interface DbConnectionConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

export interface DbClient {
  connect(): Promise<void>;
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  end(): Promise<void>;
}

export interface DumpInfo {
  path: string;
  format: DumpFormat;
}

export interface ExistingRelation {
  schema: string;
  name: string;
  kind: string;
}

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface DbSetupDeps {
  /** Creates a NOT yet connected client for the given configuration. */
  createClient(config: DbConnectionConfig): DbClient;
  /** Finds and validates the dump. Must throw DbSetupError when missing/invalid. */
  locateDump(): DumpInfo;
  /** Returns true when the given executable can be run. */
  isCommandAvailable(command: string): Promise<boolean>;
  /** Restores the dump. Must reject on ANY failure. */
  restore(dump: DumpInfo, connection: DbConnectionConfig): Promise<void>;
  sleep(ms: number): Promise<void>;
  log: Logger;
}

export interface DbSetupOptions {
  connection: DbConnectionConfig;
  /** Human readable name used in the final message. */
  serviceName: string;
  /** How long to wait for another db:setup run holding the lock. */
  lockTimeoutMs: number;
  lockPollIntervalMs?: number;
  /** Advisory lock key (signed 64-bit integer as a string). */
  lockKey?: string;
  /** TypeORM migrations table name, used for post-restore compatibility checks. */
  migrationsTableName?: string;
  /** Migration names (class names) known to the code base. */
  knownMigrations?: string[];
}

export type DbSetupStatus = 'initialized' | 'skipped';

export interface DbSetupResult {
  status: DbSetupStatus;
  existingRelations?: ExistingRelation[];
}

export enum ExitCode {
  OK = 0,
  UNEXPECTED = 1,
  INVALID_CONFIG = 2,
  CONNECTION_FAILED = 3,
  DUMP_INVALID = 4,
  TOOL_MISSING = 5,
  LOCK_TIMEOUT = 6,
  RESTORE_FAILED = 7,
  VERIFICATION_FAILED = 8,
}

export type DbSetupErrorCode =
  | 'INVALID_CONFIG'
  | 'CONNECTION_FAILED'
  | 'DUMP_MISSING'
  | 'DUMP_INVALID'
  | 'TOOL_MISSING'
  | 'LOCK_TIMEOUT'
  | 'RESTORE_FAILED'
  | 'VERIFICATION_FAILED';

const EXIT_CODES: Record<DbSetupErrorCode, ExitCode> = {
  INVALID_CONFIG: ExitCode.INVALID_CONFIG,
  CONNECTION_FAILED: ExitCode.CONNECTION_FAILED,
  DUMP_MISSING: ExitCode.DUMP_INVALID,
  DUMP_INVALID: ExitCode.DUMP_INVALID,
  TOOL_MISSING: ExitCode.TOOL_MISSING,
  LOCK_TIMEOUT: ExitCode.LOCK_TIMEOUT,
  RESTORE_FAILED: ExitCode.RESTORE_FAILED,
  VERIFICATION_FAILED: ExitCode.VERIFICATION_FAILED,
};

export class DbSetupError extends Error {
  readonly exitCode: ExitCode;

  constructor(readonly code: DbSetupErrorCode, message: string) {
    super(message);
    this.name = 'DbSetupError';
    this.exitCode = EXIT_CODES[code];
  }
}

// ---------------------------------------------------------------------------
// Environment validation
// ---------------------------------------------------------------------------

export const REQUIRED_ENV_VARS = [
  'POSTGRES_HOST',
  'POSTGRES_DATABASE',
  'POSTGRES_USERNAME',
  'POSTGRES_PASSWORD',
] as const;

/**
 * Validates the PostgreSQL environment variables. POSTGRES_PORT is optional
 * (defaults to 5432) but must be a valid port when set.
 * Throws DbSetupError(INVALID_CONFIG) listing every problem at once.
 */
export function validateEnv(env: NodeJS.ProcessEnv): void {
  const problems: string[] = [];
  for (const name of REQUIRED_ENV_VARS) {
    if (!env[name] || !env[name].trim()) {
      problems.push(`${name} is not set`);
    }
  }
  const port = env.POSTGRES_PORT;
  if (port !== undefined && port.trim() !== '') {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      problems.push(`POSTGRES_PORT must be an integer between 1 and 65535 (got "${port}")`);
    }
  }
  if (problems.length) {
    throw new DbSetupError(
      'INVALID_CONFIG',
      `Invalid database configuration:\n  - ${problems.join('\n  - ')}\n` +
        'Set these variables in .env (see .env.example).',
    );
  }
}

// ---------------------------------------------------------------------------
// Dump discovery
// ---------------------------------------------------------------------------

export interface LocateDumpOptions {
  /** Directory holding the dump, e.g. <repo>/database/init. */
  initDir: string;
  /** File/directory base name, e.g. "init-db". */
  baseName: string;
  /** Explicit dump path (DB_SETUP_DUMP_PATH); disables discovery. */
  overridePath?: string;
  /** Explicit format (DB_SETUP_DUMP_FORMAT); disables detection. */
  overrideFormat?: string;
}

/** Candidate names, in documentation order. */
export function dumpCandidates(initDir: string, baseName: string): string[] {
  return [
    path.join(initDir, `${baseName}.sql`),
    path.join(initDir, `${baseName}.dump`),
    path.join(initDir, `${baseName}.tar`),
    path.join(initDir, baseName),
  ];
}

/** Detects the pg_dump format from the dump's content (not its extension). */
export function detectDumpFormat(dumpPath: string): DumpFormat {
  const stat = fs.statSync(dumpPath);
  if (stat.isDirectory()) {
    if (!fs.existsSync(path.join(dumpPath, 'toc.dat'))) {
      throw new DbSetupError(
        'DUMP_INVALID',
        `Dump directory ${dumpPath} has no toc.dat; it is not a pg_dump directory-format dump.`,
      );
    }
    return 'directory';
  }
  if (stat.size === 0) {
    throw new DbSetupError('DUMP_INVALID', `Dump file ${dumpPath} is empty.`);
  }
  const header = Buffer.alloc(512);
  const fd = fs.openSync(dumpPath, 'r');
  let bytes: number;
  try {
    bytes = fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  const head = header.subarray(0, bytes);
  if (head.subarray(0, 5).toString('latin1') === 'PGDMP') return 'custom';
  if (bytes >= 262 && head.subarray(257, 262).toString('latin1') === 'ustar') return 'tar';
  if (head[0] === 0x1f && head[1] === 0x8b) {
    throw new DbSetupError(
      'DUMP_INVALID',
      `Dump file ${dumpPath} is gzip-compressed. Decompress it first, or provide a custom-format dump (pg_dump -Fc).`,
    );
  }
  return 'plain';
}

/**
 * Finds the dump: either the explicit override, or exactly one of the
 * candidate names inside initDir. Never guesses between several candidates.
 */
export function locateDump(options: LocateDumpOptions): DumpInfo {
  let dumpPath: string;
  if (options.overridePath && options.overridePath.trim()) {
    dumpPath = path.resolve(options.overridePath.trim());
    if (!fs.existsSync(dumpPath)) {
      throw new DbSetupError(
        'DUMP_MISSING',
        `Database dump not found at DB_SETUP_DUMP_PATH=${dumpPath}.`,
      );
    }
  } else {
    const candidates = dumpCandidates(options.initDir, options.baseName);
    const found = candidates.filter((c) => fs.existsSync(c));
    if (found.length === 0) {
      throw new DbSetupError(
        'DUMP_MISSING',
        'Database dump not found. Expected exactly one of:\n' +
          candidates.map((c) => `  - ${c}`).join('\n') +
          '\nAdd the dump (see README "Database dump") or set DB_SETUP_DUMP_PATH.',
      );
    }
    if (found.length > 1) {
      throw new DbSetupError(
        'DUMP_INVALID',
        'More than one database dump found; keep exactly one of:\n' +
          found.map((c) => `  - ${c}`).join('\n'),
      );
    }
    dumpPath = found[0];
  }

  const override = options.overrideFormat?.trim().toLowerCase();
  if (override) {
    if (!DUMP_FORMATS.includes(override as DumpFormat)) {
      throw new DbSetupError(
        'INVALID_CONFIG',
        `DB_SETUP_DUMP_FORMAT must be one of ${DUMP_FORMATS.join(', ')} (got "${options.overrideFormat}").`,
      );
    }
    const isDir = fs.statSync(dumpPath).isDirectory();
    if ((override === 'directory') !== isDir) {
      throw new DbSetupError(
        'DUMP_INVALID',
        `DB_SETUP_DUMP_FORMAT=${override} does not match ${dumpPath} (${isDir ? 'a directory' : 'a file'}).`,
      );
    }
    return { path: dumpPath, format: override as DumpFormat };
  }
  return { path: dumpPath, format: detectDumpFormat(dumpPath) };
}

/** psql restores plain SQL; pg_restore restores archive formats. */
export function restoreToolFor(format: DumpFormat): 'psql' | 'pg_restore' {
  return format === 'plain' ? 'psql' : 'pg_restore';
}

// ---------------------------------------------------------------------------
// Catalog inspection (read-only)
// ---------------------------------------------------------------------------

/**
 * Lists user relations (tables, partitioned tables, views, materialized views
 * and foreign tables) in every non-system schema. Excluded: pg_catalog,
 * information_schema, pg_toast*, pg_temp_* and objects owned by extensions
 * (e.g. PostGIS's spatial_ref_sys), which are not application tables.
 *
 * Every non-system schema is inspected (not only "public") on purpose: it is
 * the stricter check, so it can only ever skip more often, never less.
 */
export const EXISTING_RELATIONS_SQL = `
SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND n.nspname NOT IN ('pg_catalog', 'information_schema')
  AND n.nspname NOT LIKE 'pg\\_toast%'
  AND n.nspname NOT LIKE 'pg\\_temp\\_%'
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::regclass
      AND d.objid = c.oid
      AND d.deptype = 'e'
  )
ORDER BY n.nspname, c.relname`;

export async function findExistingRelations(client: DbClient): Promise<ExistingRelation[]> {
  const { rows } = await client.query<ExistingRelation>(EXISTING_RELATIONS_SQL);
  return rows;
}

// ---------------------------------------------------------------------------
// Advisory lock
// ---------------------------------------------------------------------------

/** Stable signed 64-bit key derived from a name (decimal string for ::bigint). */
export function advisoryLockKey(name: string): string {
  return createHash('sha256').update(name).digest().readBigInt64BE(0).toString();
}

/**
 * One key shared by every Aurora service: advisory locks are scoped to the
 * current database, so this serializes all db:setup runs against the same
 * database, even from different services.
 */
export const DEFAULT_LOCK_KEY = advisoryLockKey('aurora:db-setup');

export async function acquireAdvisoryLock(
  client: DbClient,
  key: string,
  timeoutMs: number,
  pollIntervalMs: number,
  deps: Pick<DbSetupDeps, 'sleep' | 'log'>,
): Promise<void> {
  const started = Date.now();
  let announced = false;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint) AS locked',
      [key],
    );
    if (rows[0]?.locked) return;
    if (!announced) {
      deps.log.info('Another db:setup run is in progress on this database. Waiting for it to finish...');
      announced = true;
    }
    if (Date.now() - started >= timeoutMs) {
      throw new DbSetupError(
        'LOCK_TIMEOUT',
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for another db:setup run to finish. ` +
          'No database changes have been made. Retry once the other run has finished.',
      );
    }
    await deps.sleep(pollIntervalMs);
  }
}

export async function releaseAdvisoryLock(client: DbClient, key: string): Promise<void> {
  await client.query('SELECT pg_advisory_unlock($1::bigint)', [key]);
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

function describeRelations(relations: ExistingRelation[], max = 10): string {
  const names = relations.slice(0, max).map((r) => `  - ${r.schema}.${r.name}`);
  if (relations.length > max) names.push(`  ... and ${relations.length - max} more`);
  return names.join('\n');
}

function skip(log: Logger, relations: ExistingRelation[]): DbSetupResult {
  log.info('Existing application tables detected:');
  log.info(describeRelations(relations));
  log.info('');
  log.info('Database already contains tables.');
  log.info('Skipping initialization to protect existing data.');
  log.info('');
  log.info('No database changes have been made.');
  return { status: 'skipped', existingRelations: relations };
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Read-only, non-fatal check of the TypeORM migration history after a restore.
 * Migrations are NEVER executed here.
 */
async function reportMigrationCompatibility(
  client: DbClient,
  options: DbSetupOptions,
  log: Logger,
): Promise<void> {
  const table = options.migrationsTableName || 'migrations';
  const known = options.knownMigrations || [];
  const { rows } = await client.query<{ exists: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS exists',
    [quoteIdent(table)],
  );
  if (!rows[0]?.exists) {
    // Services without TypeORM migrations (plain SQL files) have nothing to check.
    if (!known.length) return;
    log.warn(
      `The dump did not create the TypeORM migrations table "${table}". ` +
        (known.length
          ? `"npm run migration:run" would try to apply all ${known.length} migration(s) on top of the restored schema. `
          : '') +
        'The final dump should include this table and its records (see README "TypeORM migrations").',
    );
    return;
  }
  const recorded = await client.query<{ name: string }>(`SELECT name FROM ${quoteIdent(table)}`);
  const applied = new Set(recorded.rows.map((r) => r.name));
  const pending = known.filter((m) => !applied.has(m));
  if (pending.length) {
    log.warn(
      `${pending.length} migration(s) in the code base are not recorded in the dump:\n` +
        pending.map((m) => `  - ${m}`).join('\n') +
        '\nThey were NOT run. Review them and apply intentionally with "npm run migration:run" if required.',
    );
  } else {
    log.info('TypeORM migration history is up to date with the code base.');
  }
}

export async function runDbSetup(options: DbSetupOptions, deps: DbSetupDeps): Promise<DbSetupResult> {
  const { log } = deps;
  const lockKey = options.lockKey || DEFAULT_LOCK_KEY;
  const { host, port, database } = options.connection;

  log.info('Checking database connection...');
  const client = deps.createClient(options.connection);
  try {
    await client.connect();
    await client.query('SELECT 1');
  } catch (err) {
    await client.end().catch(() => undefined);
    throw new DbSetupError(
      'CONNECTION_FAILED',
      `Could not connect to PostgreSQL database "${database}" at ${host}:${port}: ${(err as Error).message}`,
    );
  }

  let lockHeld = false;
  try {
    log.info('Database connection successful.');
    log.info('');

    // 1. Fast path: anything there already => do nothing at all.
    log.info('Checking existing database tables...');
    const existing = await findExistingRelations(client);
    if (existing.length > 0) return skip(log, existing);
    log.info('No application tables found.');
    log.info('');

    // 2. Validate everything needed BEFORE taking the lock or touching the DB.
    log.info('Validating database dump...');
    const dump = deps.locateDump();
    log.info(`Database dump found: ${dump.path} (${dump.format} format).`);
    const tool = restoreToolFor(dump.format);
    if (!(await deps.isCommandAvailable(tool))) {
      throw new DbSetupError(
        'TOOL_MISSING',
        `"${tool}" was not found on PATH. Install the PostgreSQL client tools (see README "Prerequisites").`,
      );
    }
    log.info('');

    // 3. Serialize concurrent runs, then re-check: another run may have
    //    initialized the database while we were waiting.
    await acquireAdvisoryLock(
      client,
      lockKey,
      options.lockTimeoutMs,
      options.lockPollIntervalMs ?? 1000,
      deps,
    );
    lockHeld = true;
    const existingAfterLock = await findExistingRelations(client);
    if (existingAfterLock.length > 0) return skip(log, existingAfterLock);

    // 4. Restore (single transaction: all-or-nothing).
    log.info('Starting database initialization...');
    try {
      await deps.restore(dump, options.connection);
    } catch (err) {
      throw new DbSetupError(
        'RESTORE_FAILED',
        `Database restore failed: ${(err as Error).message}\n` +
          'The restore runs in a single transaction, so it was rolled back. ' +
          'Fix the cause and run "npm run db:setup" again.',
      );
    }

    // 5. Verify the restore actually produced something.
    const restored = await findExistingRelations(client);
    if (restored.length === 0) {
      throw new DbSetupError(
        'VERIFICATION_FAILED',
        'The restore command reported success but no application tables exist afterwards. ' +
          'Check that the dump contains the schema.',
      );
    }
    await reportMigrationCompatibility(client, options, log);

    log.info(`Database initialization completed successfully (${restored.length} tables/views created).`);
    log.info('');
    log.info(`You can now start the ${options.serviceName}.`);
    return { status: 'initialized' };
  } finally {
    if (lockHeld) {
      await releaseAdvisoryLock(client, lockKey).catch(() => undefined);
    }
    await client.end().catch(() => undefined);
  }
}
