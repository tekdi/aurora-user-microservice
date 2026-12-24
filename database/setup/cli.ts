/**
 * Entry point for `npm run db:setup`.
 *
 * Service-specific settings live here; the logic is in db-setup.ts.
 * Connection settings are the same POSTGRES_* variables the service uses
 * (src/common/database.module.ts).
 */
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import { Client } from 'pg';
import {
  DbClient,
  DbConnectionConfig,
  DbSetupError,
  ExitCode,
  locateDump,
  runDbSetup,
  validateEnv,
} from './db-setup';
import { isCommandAvailable, runRestore } from './restore';

const SERVICE_NAME = 'User Service';
// TypeORM migration files of this service (repo root migrations/ folder).
const MIGRATION_GLOBS = ['migrations/*.ts'];
const INIT_DIR = path.resolve(__dirname, '..', 'init');
const DUMP_BASE_NAME = 'init-db';
const DEFAULT_LOCK_TIMEOUT_SECONDS = 300;

/** Class names of the migrations in the TypeORM migrations folder(s). */
function knownMigrations(globs: unknown): string[] {
  const names: string[] = [];
  for (const pattern of Array.isArray(globs) ? globs : []) {
    if (typeof pattern !== 'string') continue;
    // Supports "<dir>/*.ts", "<dir>/*.js" and "<dir>/*.{ts,js}".
    const match = /^(.*)\/\*\.(ts|js|\{ts,js\})$/.exec(pattern);
    if (!match) continue;
    const dir = path.resolve(match[1]);
    if (!fs.existsSync(dir)) continue;
    const extensions = match[2] === '{ts,js}' ? ['.ts', '.js'] : [`.${match[2]}`];
    for (const file of fs.readdirSync(dir).filter((f) => extensions.some((ext) => f.endsWith(ext)))) {
      const source = fs.readFileSync(path.join(dir, file), 'utf8');
      const cls = /export class (\w+)/.exec(source);
      if (cls) names.push(cls[1]);
    }
  }
  return names;
}

function lockTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.DB_SETUP_LOCK_TIMEOUT_SECONDS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_LOCK_TIMEOUT_SECONDS * 1000;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new DbSetupError('INVALID_CONFIG', `DB_SETUP_LOCK_TIMEOUT_SECONDS must be a non-negative number (got "${raw}").`);
  }
  return seconds * 1000;
}

async function main(): Promise<number> {
  const log = {
    info: (m: string) => console.log(m),
    warn: (m: string) => console.warn(`WARNING: ${m}`),
    error: (m: string) => console.error(m),
  };

  try {
    validateEnv(process.env);

    const connection: DbConnectionConfig = {
      host: process.env.POSTGRES_HOST as string,
      port: Number(process.env.POSTGRES_PORT || 5432),
      database: process.env.POSTGRES_DATABASE as string,
      user: process.env.POSTGRES_USERNAME as string,
      password: process.env.POSTGRES_PASSWORD as string,
    };

    await runDbSetup(
      {
        connection,
        serviceName: SERVICE_NAME,
        lockTimeoutMs: lockTimeoutMs(process.env),
        migrationsTableName: 'migrations',
        knownMigrations: knownMigrations(MIGRATION_GLOBS),
      },
      {
        createClient: (c): DbClient =>
          new Client({
            host: c.host,
            port: c.port,
            database: c.database,
            user: c.user,
            password: c.password,
            application_name: 'aurora-db-setup',
            connectionTimeoutMillis: 15000,
          }),
        locateDump: () =>
          locateDump({
            initDir: INIT_DIR,
            baseName: DUMP_BASE_NAME,
            overridePath: process.env.DB_SETUP_DUMP_PATH,
            overrideFormat: process.env.DB_SETUP_DUMP_FORMAT,
          }),
        isCommandAvailable,
        restore: runRestore,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        log,
      },
    );
    return ExitCode.OK;
  } catch (err) {
    log.error('');
    if (err instanceof DbSetupError) {
      log.error(`ERROR: ${err.message}`);
      log.error('');
      log.error('Database initialization did not complete.');
      return err.exitCode;
    }
    log.error(`ERROR: Unexpected failure: ${(err as Error)?.stack || err}`);
    return ExitCode.UNEXPECTED;
  }
}

main().then((code) => process.exit(code));
