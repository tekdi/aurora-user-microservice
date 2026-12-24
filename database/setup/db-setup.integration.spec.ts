/**
 * Integration tests against a REAL, ISOLATED PostgreSQL server.
 *
 * Skipped unless DB_SETUP_IT_ADMIN_URL is set, e.g. for a throwaway container:
 *
 *   docker run --rm -d --name db-setup-it -e POSTGRES_PASSWORD=it -p 127.0.0.1:55432:5432 postgres:16-alpine
 *   DB_SETUP_IT_ADMIN_URL=postgres://postgres:it@127.0.0.1:55432/postgres npm run test:db-setup
 *
 * Each test creates its own database named db_setup_it_<8 hex chars>.
 * These databases are NEVER deleted automatically, not even when tests pass:
 * at the end of the run the retained names and the matching DROP DATABASE
 * statements are printed, to be reviewed and run manually. Never point these
 * tests at a shared or production server.
 *
 * Requires psql, pg_restore and pg_dump on PATH.
 */
import { execFileSync } from 'child_process';
import { randomBytes } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from 'pg';
import { DbConnectionConfig, DbSetupDeps, DbSetupOptions, DumpInfo, runDbSetup } from './db-setup';
import { isCommandAvailable, restoreEnv, runRestore } from './restore';
import { formatRetainedDatabasesReport, quotePgIdentifier as q } from './testing/retained-databases';

const ADMIN_URL = process.env.DB_SETUP_IT_ADMIN_URL;
const describeIt = ADMIN_URL ? describe : describe.skip;
const TEST_DB_PATTERN = /^db_setup_it_[0-9a-f]{8}$/;

jest.setTimeout(60000);

describeIt('db:setup against real PostgreSQL', () => {
  let admin: Client | undefined;
  let adminConnected = false;
  let tmp: string | undefined;
  /** Every database created by THIS run, and nothing else. Never dropped. */
  const created: string[] = [];

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'db-setup-it-'));
    admin = new Client({ connectionString: ADMIN_URL, application_name: 'db-setup-it-admin' });
    await admin.connect();
    adminConnected = true;
  });

  // Runs whether tests passed or failed. Each step runs even if the previous
  // one throws. There is deliberately no DROP DATABASE here.
  afterAll(async () => {
    try {
      const url = new URL(ADMIN_URL);
      const report = formatRetainedDatabasesReport(created, `${url.hostname}:${url.port || 5432}`);
      if (report) process.stderr.write(report);
    } finally {
      try {
        if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
      } finally {
        if (admin && adminConnected) await admin.end();
      }
    }
  });

  function connectionFor(database: string): DbConnectionConfig {
    const url = new URL(ADMIN_URL);
    return {
      host: url.hostname,
      port: Number(url.port || 5432),
      database,
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
  }

  async function freshDatabase(): Promise<DbConnectionConfig> {
    const name = `db_setup_it_${randomBytes(4).toString('hex')}`;
    if (!TEST_DB_PATTERN.test(name)) throw new Error(`Refusing unexpected test database name ${name}`);
    await admin.query(`CREATE DATABASE ${q(name)}`);
    created.push(name); // tracked only once it really exists
    return connectionFor(name);
  }

  async function sql<T = any>(conn: DbConnectionConfig, text: string): Promise<T[]> {
    const c = new Client(conn);
    await c.connect();
    try {
      return (await c.query(text)).rows;
    } finally {
      await c.end();
    }
  }

  function writeDump(name: string, content: string): DumpInfo {
    const p = path.join(tmp, name);
    fs.writeFileSync(p, content);
    return { path: p, format: 'plain' };
  }

  function setup(conn: DbConnectionConfig, dump: DumpInfo, logs: string[] = []) {
    const options: DbSetupOptions = {
      connection: conn,
      serviceName: 'User Service',
      lockTimeoutMs: 30000,
      lockPollIntervalMs: 50,
      knownMigrations: ['Fixture1700000000000'],
    };
    const deps: DbSetupDeps = {
      createClient: (c) => new Client(c),
      locateDump: () => dump,
      isCommandAvailable,
      restore: runRestore,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      log: { info: (m) => logs.push(m), warn: (m) => logs.push(m), error: (m) => logs.push(m) },
    };
    return runDbSetup(options, deps);
  }

  // Test fixtures only: they are NOT the product dump.
  const FIXTURE = `
    CREATE TABLE fixture_items (id int PRIMARY KEY, label text NOT NULL);
    INSERT INTO fixture_items VALUES (1, 'one'), (2, 'two');
    CREATE TABLE migrations (id SERIAL PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL);
    INSERT INTO migrations ("timestamp", name) VALUES (1700000000000, 'Fixture1700000000000');
  `;

  const relations = (conn: DbConnectionConfig) =>
    sql<{ table_schema: string; table_name: string }>(
      conn,
      `SELECT table_schema, table_name FROM information_schema.tables
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2`,
    );

  /** Tables, column definitions and every row: anything db:setup could change. */
  async function snapshot(conn: DbConnectionConfig): Promise<string> {
    const rels = await relations(conn);
    const columns = await sql(
      conn,
      `SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY 1, 2, ordinal_position`,
    );
    const rows: Record<string, unknown> = {};
    for (const r of rels) {
      const [{ data }] = await sql(
        conn,
        `SELECT coalesce(json_agg(t ORDER BY t::text), '[]'::json) AS data FROM ${q(r.table_schema)}.${q(r.table_name)} t`,
      );
      rows[`${r.table_schema}.${r.table_name}`] = data;
    }
    return JSON.stringify({ rels, columns, rows });
  }

  const count = async (conn: DbConnectionConfig, table: string) =>
    (await sql(conn, `SELECT count(*)::int AS n FROM ${q(table)}`))[0].n;

  it('initializes an empty database from a plain SQL dump', async () => {
    const conn = await freshDatabase();
    const result = await setup(conn, writeDump('ok.sql', FIXTURE));
    expect(result.status).toBe('initialized');
    expect(await count(conn, 'fixture_items')).toBe(2);
  });

  it('initializes an empty database from a custom-format dump via pg_restore', async () => {
    const source = await freshDatabase();
    await sql(source, FIXTURE);
    const dumpPath = path.join(tmp, 'fixture.dump');
    execFileSync('pg_dump', ['-Fc', '-f', dumpPath, '--dbname', `dbname='${source.database}'`], {
      env: restoreEnv(source, process.env),
    });
    const target = await freshDatabase();
    const result = await setup(target, { path: dumpPath, format: 'custom' });
    expect(result.status).toBe('initialized');
    expect(await count(target, 'fixture_items')).toBe(2);
  });

  it.each([
    ['one application table', 'CREATE TABLE "Users" (id int); INSERT INTO "Users" VALUES (42);'],
    ['multiple application tables', "CREATE TABLE a (id int); CREATE TABLE b (id int); INSERT INTO a VALUES (1); INSERT INTO b VALUES (2);"],
    [
      'a partially initialized schema (migrations + one of several tables)',
      `CREATE TABLE migrations (id SERIAL PRIMARY KEY, "timestamp" bigint NOT NULL, name varchar NOT NULL);
       INSERT INTO migrations ("timestamp", name) VALUES (1700000000000, 'Fixture1700000000000');
       CREATE TABLE fixture_items (id int PRIMARY KEY, label text NOT NULL);`,
    ],
    ['an outdated schema', "CREATE TABLE fixture_items (id int, legacy text); INSERT INTO fixture_items VALUES (7, 'keep');"],
    ['tables only in another non-system schema', 'CREATE SCHEMA legacy; CREATE TABLE legacy.t (id int); INSERT INTO legacy.t VALUES (1);'],
  ])('skips and leaves tables, columns and records untouched: %s', async (_label, existing) => {
    const conn = await freshDatabase();
    await sql(conn, existing);
    const before = await snapshot(conn);
    const logs: string[] = [];
    const result = await setup(conn, writeDump('should-not-run.sql', FIXTURE), logs);
    expect(result.status).toBe('skipped');
    expect(await snapshot(conn)).toBe(before);
    expect(logs.join('\n')).toContain('No database changes have been made.');
  });

  it('rolls back completely when the dump fails half-way', async () => {
    const conn = await freshDatabase();
    const dump = writeDump('broken.sql', 'CREATE TABLE created_first (id int);\nTHIS IS NOT SQL;\n');
    await expect(setup(conn, dump)).rejects.toMatchObject({ code: 'RESTORE_FAILED' });
    expect(await relations(conn)).toEqual([]); // nothing left behind
    // ...and a corrected dump can then be applied.
    await expect(setup(conn, writeDump('fixed.sql', FIXTURE))).resolves.toMatchObject({ status: 'initialized' });
  });

  it('skips on later runs without modifying data added after initialization', async () => {
    const conn = await freshDatabase();
    const dump = writeDump('repeat.sql', FIXTURE);
    expect((await setup(conn, dump)).status).toBe('initialized');
    await sql(conn, "INSERT INTO fixture_items VALUES (3, 'added by the app')");
    const before = await snapshot(conn);
    expect((await setup(conn, dump)).status).toBe('skipped');
    expect((await setup(conn, dump)).status).toBe('skipped');
    expect(await snapshot(conn)).toBe(before);
  });

  it('restores only once when runs race, using a real advisory lock', async () => {
    const conn = await freshDatabase();
    // pg_sleep keeps the first restore busy while the others wait on the lock.
    const dump = writeDump('slow.sql', `SELECT pg_sleep(1);\n${FIXTURE}`);
    const results = await Promise.all([setup(conn, dump), setup(conn, dump), setup(conn, dump)]);
    expect(results.filter((r) => r.status === 'initialized')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'skipped')).toHaveLength(2);
    expect(await count(conn, 'fixture_items')).toBe(2);
    // Lock released afterwards.
    expect(await sql(conn, "SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'")).toEqual([{ n: 0 }]);
  });
});
