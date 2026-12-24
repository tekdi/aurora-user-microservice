import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  advisoryLockKey,
  DbClient,
  DbConnectionConfig,
  DbSetupDeps,
  DbSetupError,
  DbSetupOptions,
  DEFAULT_LOCK_KEY,
  DumpInfo,
  ExitCode,
  ExistingRelation,
  locateDump,
  runDbSetup,
  validateEnv,
} from './db-setup';
import { buildRestoreCommand, conninfoDbname, restoreEnv } from './restore';
import {
  formatRetainedDatabasesReport,
  manualDropStatement,
  quotePgIdentifier,
} from './testing/retained-databases';

// ---------------------------------------------------------------------------
// In-memory fake of the parts of PostgreSQL db:setup relies on.
// ---------------------------------------------------------------------------

class FakeServer {
  relations: ExistingRelation[] = [];
  locks = new Map<string, number>();
  executed: string[] = [];
  reachable = true;
  migrationRows: string[] | null = null;
  private nextId = 1;

  addTable(name: string, schema = 'public', kind = 'r'): this {
    this.relations.push({ schema, name, kind });
    return this;
  }

  snapshot(): string {
    return JSON.stringify({ relations: this.relations, migrations: this.migrationRows });
  }

  client(): FakeClient {
    return new FakeClient(this, this.nextId++);
  }
}

class FakeClient implements DbClient {
  ended = false;
  constructor(private server: FakeServer, readonly id: number) {}

  async connect(): Promise<void> {
    if (!this.server.reachable) throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[] }> {
    if (this.ended) throw new Error('client already ended');
    const s = this.server;
    s.executed.push(sql);
    if (sql === 'SELECT 1') return { rows: [{}] as unknown as T[] };
    if (sql.includes('FROM pg_catalog.pg_class')) return { rows: [...s.relations] as unknown as T[] };
    if (sql.includes('pg_try_advisory_lock')) {
      const key = String(params[0]);
      const holder = s.locks.get(key);
      if (holder === undefined || holder === this.id) {
        s.locks.set(key, this.id);
        return { rows: [{ locked: true }] as unknown as T[] };
      }
      return { rows: [{ locked: false }] as unknown as T[] };
    }
    if (sql.includes('pg_advisory_unlock')) {
      const key = String(params[0]);
      if (s.locks.get(key) === this.id) s.locks.delete(key);
      return { rows: [{}] as unknown as T[] };
    }
    if (sql.includes('to_regclass')) return { rows: [{ exists: s.migrationRows !== null }] as unknown as T[] };
    if (sql.startsWith('SELECT name FROM')) {
      return { rows: (s.migrationRows || []).map((name) => ({ name })) as unknown as T[] };
    }
    throw new Error(`FakeClient: unexpected SQL: ${sql}`);
  }

  async end(): Promise<void> {
    this.ended = true;
    // Like PostgreSQL: session-level advisory locks are released on disconnect.
    for (const [k, v] of this.server.locks) if (v === this.id) this.server.locks.delete(k);
  }
}

const MUTATING_SQL = /\b(CREATE|ALTER|DROP|TRUNCATE|INSERT|UPDATE|DELETE|GRANT|REVOKE|COPY)\b/i;

const connection: DbConnectionConfig = {
  host: 'localhost',
  port: 5432,
  database: 'users',
  user: 'postgres',
  password: 'secret',
};

const DUMP: DumpInfo = { path: '/repo/database/init/init-db.sql', format: 'plain' };

interface Harness {
  server: FakeServer;
  deps: DbSetupDeps;
  options: DbSetupOptions;
  restore: jest.Mock;
  clients: FakeClient[];
  logs: string[];
}

function harness(server = new FakeServer(), overrides: Partial<DbSetupDeps> = {}): Harness {
  const logs: string[] = [];
  const clients: FakeClient[] = [];
  const restore = jest.fn(async () => {
    server.addTable('Users').addTable('migrations');
    server.migrationRows = ['BackfillCoreTables1765200000000'];
  });
  const deps: DbSetupDeps = {
    createClient: () => {
      const c = server.client();
      clients.push(c);
      return c;
    },
    locateDump: () => DUMP,
    isCommandAvailable: async () => true,
    restore,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: {
      info: (m) => logs.push(m),
      warn: (m) => logs.push(`WARN ${m}`),
      error: (m) => logs.push(`ERROR ${m}`),
    },
    ...overrides,
  };
  const options: DbSetupOptions = {
    connection,
    serviceName: 'User Service',
    lockTimeoutMs: 1000,
    lockPollIntervalMs: 5,
    knownMigrations: ['BackfillCoreTables1765200000000'],
  };
  return { server, deps, options, restore, clients, logs };
}

async function expectSetupError(promise: Promise<unknown>, code: string): Promise<DbSetupError> {
  const err = await promise.then(
    () => {
      throw new Error(`expected DbSetupError ${code}, but setup succeeded`);
    },
    (e) => e,
  );
  expect(err).toBeInstanceOf(DbSetupError);
  expect(err.code).toBe(code);
  return err;
}

/** Asserts db:setup left the database exactly as it found it. */
function expectUntouched(h: Harness, before: string): void {
  expect(h.restore).not.toHaveBeenCalled();
  expect(h.server.snapshot()).toBe(before);
  expect(h.server.executed.filter((q) => MUTATING_SQL.test(q.replace(/'[^']*'/g, '')))).toEqual([]);
  expect(h.server.locks.size).toBe(0);
  h.clients.forEach((c) => expect(c.ended).toBe(true));
}

// ---------------------------------------------------------------------------

describe('db:setup', () => {
  describe('1. environment validation', () => {
    const valid: NodeJS.ProcessEnv = {
      POSTGRES_HOST: 'localhost',
      POSTGRES_PORT: '5432',
      POSTGRES_DATABASE: 'users',
      POSTGRES_USERNAME: 'postgres',
      POSTGRES_PASSWORD: 'secret',
    };

    it('accepts a complete configuration', () => {
      expect(() => validateEnv(valid)).not.toThrow();
    });

    it('accepts a missing POSTGRES_PORT (defaults to 5432)', () => {
      const { POSTGRES_PORT, ...rest } = valid;
      expect(() => validateEnv(rest)).not.toThrow();
    });

    it('reports every missing or blank variable at once', () => {
      try {
        validateEnv({ POSTGRES_HOST: 'localhost', POSTGRES_USERNAME: '  ' });
        fail('expected validation error');
      } catch (e) {
        expect(e).toBeInstanceOf(DbSetupError);
        expect(e.code).toBe('INVALID_CONFIG');
        expect(e.exitCode).toBe(ExitCode.INVALID_CONFIG);
        expect(e.message).toContain('POSTGRES_DATABASE is not set');
        expect(e.message).toContain('POSTGRES_USERNAME is not set');
        expect(e.message).toContain('POSTGRES_PASSWORD is not set');
        expect(e.message).not.toContain('POSTGRES_HOST');
      }
    });

    it.each(['abc', '0', '70000', '54.3'])('rejects invalid POSTGRES_PORT "%s"', (port) => {
      expect(() => validateEnv({ ...valid, POSTGRES_PORT: port })).toThrow(/POSTGRES_PORT/);
    });
  });

  describe('2. connection failure', () => {
    it('fails with a non-zero exit code and changes nothing', async () => {
      const h = harness();
      h.server.reachable = false;
      const before = h.server.snapshot();
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'CONNECTION_FAILED');
      expect(err.exitCode).toBe(ExitCode.CONNECTION_FAILED);
      expect(err.message).toContain('ECONNREFUSED');
      expectUntouched(h, before);
    });
  });

  describe('3. missing database dump', () => {
    it('fails on an empty database and never reports success', async () => {
      const h = harness(new FakeServer(), {
        locateDump: () => {
          throw new DbSetupError('DUMP_MISSING', 'Database dump not found.');
        },
      });
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'DUMP_MISSING');
      expect(err.exitCode).not.toBe(0);
      expect(h.restore).not.toHaveBeenCalled();
      expect(h.logs.join('\n')).not.toMatch(/completed successfully/);
    });

    it('does not need a dump when the database is already initialized', async () => {
      const locate = jest.fn(() => {
        throw new DbSetupError('DUMP_MISSING', 'Database dump not found.');
      });
      const h = harness(new FakeServer().addTable('Users'), { locateDump: locate });
      await expect(runDbSetup(h.options, h.deps)).resolves.toMatchObject({ status: 'skipped' });
      expect(locate).not.toHaveBeenCalled();
    });

    it('fails when the restore tool is not installed', async () => {
      const h = harness(new FakeServer(), { isCommandAvailable: async () => false });
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'TOOL_MISSING');
      expect(err.message).toContain('psql');
      expect(h.restore).not.toHaveBeenCalled();
    });
  });

  describe('4. empty database', () => {
    it('restores the dump once, verifies it and releases the lock', async () => {
      const h = harness();
      const result = await runDbSetup(h.options, h.deps);
      expect(result.status).toBe('initialized');
      expect(h.restore).toHaveBeenCalledTimes(1);
      expect(h.restore).toHaveBeenCalledWith(DUMP, connection);
      expect(h.server.locks.size).toBe(0);
      expect(h.clients.every((c) => c.ended)).toBe(true);
      const out = h.logs.join('\n');
      expect(out).toContain('No application tables found.');
      expect(out).toContain('Database initialization completed successfully');
      expect(out).toContain('You can now start the User Service.');
    });

    it('re-checks for tables after taking the lock and before restoring', async () => {
      const h = harness();
      await runDbSetup(h.options, h.deps);
      const order = h.server.executed.map((q) =>
        q.includes('pg_class') ? 'tables' : q.includes('try_advisory') ? 'lock' : q.includes('unlock') ? 'unlock' : 'other',
      );
      const lockAt = order.indexOf('lock');
      expect(order.indexOf('tables')).toBeLessThan(lockAt);
      expect(order[lockAt + 1]).toBe('tables');
    });

    it('fails verification when the restore created nothing', async () => {
      const h = harness(new FakeServer(), { restore: jest.fn(async () => undefined) });
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'VERIFICATION_FAILED');
      expect(err.exitCode).toBe(ExitCode.VERIFICATION_FAILED);
      expect(h.server.locks.size).toBe(0);
    });

    it('warns (without running migrations) when the dump lacks migration history', async () => {
      const server = new FakeServer();
      const h = harness(server, {
        restore: jest.fn(async () => {
          server.addTable('Users');
        }),
      });
      await runDbSetup(h.options, h.deps);
      expect(h.logs.join('\n')).toMatch(/WARN .*did not create the TypeORM migrations table "migrations"/);
    });

    it('does not warn about the migrations table when the service has no TypeORM migrations', async () => {
      const server = new FakeServer();
      const h = harness(server, {
        restore: jest.fn(async () => {
          server.addTable('Users');
        }),
      });
      h.options.knownMigrations = [];
      await runDbSetup(h.options, h.deps);
      expect(h.logs.join('\n')).not.toMatch(/migrations table/);
      expect(h.logs.join('\n')).toContain('You can now start the User Service.');
    });

    it('lists migrations not recorded in the dump', async () => {
      const h = harness();
      h.options.knownMigrations = ['BackfillCoreTables1765200000000', 'AddSomething1800000000000'];
      await runDbSetup(h.options, h.deps);
      const out = h.logs.join('\n');
      expect(out).toContain('AddSomething1800000000000');
      expect(out).not.toMatch(/- BackfillCoreTables/);
    });
  });

  describe('5-8. existing tables => complete skip, no changes', () => {
    const cases: Array<[string, (s: FakeServer) => void]> = [
      ['5. one table', (s) => s.addTable('Users')],
      [
        '6. multiple tables',
        (s) => s.addTable('Users').addTable('Tenants').addTable('migrations'),
      ],
      ['7. partially initialized database (only the migrations table)', (s) => s.addTable('migrations')],
      ['8. unrelated tables with a different schema', (s) => s.addTable('customers', 'legacy')],
      ['a view only', (s) => s.addTable('report_view', 'public', 'v')],
    ];

    it.each(cases)('%s', async (_name, arrange) => {
      const h = harness();
      arrange(h.server);
      const before = h.server.snapshot();
      const result = await runDbSetup(h.options, h.deps);
      expect(result.status).toBe('skipped');
      expectUntouched(h, before);
      const out = h.logs.join('\n');
      expect(out).toContain('Existing application tables detected');
      expect(out).toContain('Skipping initialization to protect existing data.');
      expect(out).toContain('No database changes have been made.');
      expect(out).not.toMatch(/completed successfully/);
    });

    it('never takes the lock or validates the dump on the skip path', async () => {
      const locate = jest.fn(() => DUMP);
      const h = harness(new FakeServer().addTable('Users'), { locateDump: locate });
      await runDbSetup(h.options, h.deps);
      expect(locate).not.toHaveBeenCalled();
      expect(h.server.executed.some((q) => q.includes('advisory'))).toBe(false);
    });
  });

  describe('9. repeated execution', () => {
    it('initializes once, then skips on every later run', async () => {
      const server = new FakeServer();
      const first = harness(server);
      expect((await runDbSetup(first.options, first.deps)).status).toBe('initialized');
      const afterFirst = server.snapshot();

      for (let i = 0; i < 3; i++) {
        const again = harness(server);
        server.executed = [];
        expect((await runDbSetup(again.options, again.deps)).status).toBe('skipped');
        expectUntouched(again, afterFirst);
      }
    });
  });

  describe('10. failed restore', () => {
    it('fails non-zero, never reports success and releases the lock', async () => {
      const h = harness(new FakeServer(), {
        restore: jest.fn(async () => {
          throw new Error('psql exited with code 3:\nERROR:  syntax error at or near "CREAT"');
        }),
      });
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'RESTORE_FAILED');
      expect(err.exitCode).toBe(ExitCode.RESTORE_FAILED);
      expect(err.message).toContain('syntax error');
      expect(err.message).toContain('rolled back');
      expect(h.logs.join('\n')).not.toMatch(/completed successfully/);
      expect(h.server.locks.size).toBe(0);
      expect(h.clients.every((c) => c.ended)).toBe(true);
      // No attempt to "recover" by dropping or resetting anything.
      expect(h.server.executed.filter((q) => MUTATING_SQL.test(q.replace(/'[^']*'/g, '')))).toEqual([]);
    });
  });

  describe('11. concurrent initialization', () => {
    it('restores exactly once when two runs start together', async () => {
      const server = new FakeServer();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const restore = jest.fn(async () => {
        await gate; // hold the lock while the other run is waiting
        server.addTable('Users');
      });
      const a = harness(server, { restore });
      const b = harness(server, { restore });

      const runs = Promise.all([runDbSetup(a.options, a.deps), runDbSetup(b.options, b.deps)]);
      await new Promise((r) => setTimeout(r, 50));
      release();
      const results = await runs;

      expect(restore).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.status).sort()).toEqual(['initialized', 'skipped']);
      const waiter = results[0].status === 'skipped' ? a : b;
      expect(waiter.logs.join('\n')).toContain('Another db:setup run is in progress');
      expect(server.locks.size).toBe(0);
    });

    it('many simultaneous runs still restore only once', async () => {
      const server = new FakeServer();
      const restore = jest.fn(async () => {
        await new Promise((r) => setTimeout(r, 20));
        server.addTable('Users');
      });
      const runs = Array.from({ length: 5 }, () => harness(server, { restore }));
      const results = await Promise.all(runs.map((h) => runDbSetup(h.options, h.deps)));
      expect(restore).toHaveBeenCalledTimes(1);
      expect(results.filter((r) => r.status === 'initialized')).toHaveLength(1);
    });
  });

  describe('12. advisory lock handling', () => {
    it('times out without changing anything when another session holds the lock', async () => {
      const h = harness();
      h.server.locks.set(DEFAULT_LOCK_KEY, 999); // held by a different session
      h.options.lockTimeoutMs = 30;
      const err = await expectSetupError(runDbSetup(h.options, h.deps), 'LOCK_TIMEOUT');
      expect(err.exitCode).toBe(ExitCode.LOCK_TIMEOUT);
      expect(err.message).toContain('No database changes have been made');
      expect(h.restore).not.toHaveBeenCalled();
      expect(h.server.locks.get(DEFAULT_LOCK_KEY)).toBe(999); // other holder untouched
    });

    it('proceeds once the other holder releases the lock', async () => {
      const h = harness();
      h.server.locks.set(DEFAULT_LOCK_KEY, 999);
      setTimeout(() => h.server.locks.delete(DEFAULT_LOCK_KEY), 30);
      await expect(runDbSetup(h.options, h.deps)).resolves.toMatchObject({ status: 'initialized' });
    });

    it('uses a bigint key passed as a query parameter', async () => {
      const h = harness();
      await runDbSetup(h.options, h.deps);
      expect(DEFAULT_LOCK_KEY).toMatch(/^-?\d{1,19}$/); // fits a signed 64-bit bigint
      expect(h.server.executed).toContain('SELECT pg_try_advisory_lock($1::bigint) AS locked');
      expect(h.server.executed).toContain('SELECT pg_advisory_unlock($1::bigint)');
    });

    it('derives stable keys', () => {
      expect(advisoryLockKey('aurora:db-setup')).toBe(DEFAULT_LOCK_KEY);
      expect(advisoryLockKey('other')).not.toBe(DEFAULT_LOCK_KEY);
    });
  });
});

// ---------------------------------------------------------------------------

describe('locateDump', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-setup-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const locate = (extra: Partial<Parameters<typeof locateDump>[0]> = {}) =>
    locateDump({ initDir: dir, baseName: 'init-db', ...extra });

  const tarHeader = () => {
    const b = Buffer.alloc(1024);
    b.write('ustar', 257, 'latin1');
    return b;
  };

  it('reports every expected location when no dump exists', () => {
    expect(() => locate()).toThrow(DbSetupError);
    try {
      locate();
    } catch (e) {
      expect(e.code).toBe('DUMP_MISSING');
      expect(e.message).toContain(path.join(dir, 'init-db.sql'));
      expect(e.message).toContain(path.join(dir, 'init-db.dump'));
    }
  });

  it('detects plain SQL', () => {
    fs.writeFileSync(path.join(dir, 'init-db.sql'), 'CREATE TABLE t (id int);\n');
    expect(locate()).toEqual({ path: path.join(dir, 'init-db.sql'), format: 'plain' });
  });

  it('detects custom format from the PGDMP header, regardless of extension', () => {
    fs.writeFileSync(path.join(dir, 'init-db.sql'), Buffer.from('PGDMP\x01\x10\x00'));
    expect(locate().format).toBe('custom');
  });

  it('detects tar format', () => {
    fs.writeFileSync(path.join(dir, 'init-db.tar'), tarHeader());
    expect(locate().format).toBe('tar');
  });

  it('detects directory format', () => {
    fs.mkdirSync(path.join(dir, 'init-db'));
    fs.writeFileSync(path.join(dir, 'init-db', 'toc.dat'), 'PGDMP');
    expect(locate()).toEqual({ path: path.join(dir, 'init-db'), format: 'directory' });
  });

  it('rejects a directory without toc.dat', () => {
    fs.mkdirSync(path.join(dir, 'init-db'));
    expect(() => locate()).toThrow(/toc\.dat/);
  });

  it('rejects an empty dump', () => {
    fs.writeFileSync(path.join(dir, 'init-db.sql'), '');
    expect(() => locate()).toThrow(/empty/);
  });

  it('rejects gzip-compressed dumps', () => {
    fs.writeFileSync(path.join(dir, 'init-db.sql'), Buffer.from([0x1f, 0x8b, 0x08, 0x00]));
    expect(() => locate()).toThrow(/gzip/);
  });

  it('refuses to guess between several dumps', () => {
    fs.writeFileSync(path.join(dir, 'init-db.sql'), 'SELECT 1;');
    fs.writeFileSync(path.join(dir, 'init-db.dump'), 'PGDMP');
    expect(() => locate()).toThrow(/More than one database dump/);
  });

  it('ignores .gitkeep and unrelated files', () => {
    fs.writeFileSync(path.join(dir, '.gitkeep'), '');
    fs.writeFileSync(path.join(dir, 'README.txt'), 'notes');
    expect(() => locate()).toThrow(/not found/);
  });

  it('honours DB_SETUP_DUMP_PATH and DB_SETUP_DUMP_FORMAT', () => {
    const custom = path.join(dir, 'product-v1.backup');
    fs.writeFileSync(custom, 'PGDMP');
    expect(locate({ overridePath: custom })).toEqual({ path: custom, format: 'custom' });
    expect(locate({ overridePath: custom, overrideFormat: 'TAR' }).format).toBe('tar');
    expect(() => locate({ overridePath: custom, overrideFormat: 'zip' })).toThrow(/DB_SETUP_DUMP_FORMAT/);
    expect(() => locate({ overridePath: custom, overrideFormat: 'directory' })).toThrow(/does not match/);
    expect(() => locate({ overridePath: path.join(dir, 'nope.sql') })).toThrow(/DB_SETUP_DUMP_PATH/);
  });
});

describe('restore command', () => {
  it('uses psql in one transaction, stopping on the first error', () => {
    const { command, args } = buildRestoreCommand({ path: '/d/init-db.sql', format: 'plain' }, connection);
    expect(command).toBe('psql');
    expect(args).toEqual(expect.arrayContaining(['--single-transaction', 'ON_ERROR_STOP=1', '--no-psqlrc', '/d/init-db.sql']));
  });

  it.each(['custom', 'tar', 'directory'] as const)('uses pg_restore for %s format', (format) => {
    const { command, args } = buildRestoreCommand({ path: '/d/init-db', format }, connection);
    expect(command).toBe('pg_restore');
    expect(args).toEqual(expect.arrayContaining(['--single-transaction', '--exit-on-error', '--format', format]));
  });

  it('never uses destructive options or puts the password on the command line', () => {
    for (const format of ['plain', 'custom', 'tar', 'directory'] as const) {
      const { args } = buildRestoreCommand({ path: '/d/x', format }, connection);
      expect(args.join(' ')).not.toMatch(/--clean|-c\b|--create|-C\b|--if-exists|secret/);
    }
    expect(restoreEnv(connection, {}).PGPASSWORD).toBe('secret');
  });

  it('quotes database names for libpq', () => {
    expect(conninfoDbname('tracking')).toBe("dbname='tracking'");
    expect(conninfoDbname("o'brien\\db")).toBe("dbname='o\\'brien\\\\db'");
  });
});

// ---------------------------------------------------------------------------
// Safety guards
// ---------------------------------------------------------------------------

/** Removes // and /* *\/ comments so documentation can mention what code must not do. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

describe('no destructive operations in db:setup production code', () => {
  const productionFiles = ['db-setup.ts', 'restore.ts', 'cli.ts'].map((f) => path.join(__dirname, f));

  it.each(productionFiles)('%s contains no destructive SQL or restore options', (file) => {
    const code = stripComments(fs.readFileSync(file, 'utf8'));
    expect(code).not.toMatch(/\b(DROP|TRUNCATE|ALTER|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|DATABASE|SCHEMA))\b/i);
    expect(code).not.toMatch(/--clean|--create|--if-exists|synchronize\s*:\s*true|runMigrations|migrationsRun/);
  });
});

describe('integration-test database retention', () => {
  it('no test code executes DROP DATABASE', () => {
    const dir = __dirname;
    const files = [
      ...fs.readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, f)),
      ...fs.readdirSync(path.join(dir, 'testing')).map((f) => path.join(dir, 'testing', f)),
    ];
    for (const file of files) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      // Any query/exec call whose argument mentions DROP is forbidden.
      expect({ file, hit: /(query|exec\w*)\s*\(\s*[`'"][^`'"]*\bDROP\b/i.test(code) }).toEqual({ file, hit: false });
    }
  });

  it('quotes identifiers safely', () => {
    expect(quotePgIdentifier('db_setup_it_ab12cd34')).toBe('"db_setup_it_ab12cd34"');
    expect(quotePgIdentifier('we"ird; DROP DATABASE prod; --')).toBe('"we""ird; DROP DATABASE prod; --"');
    expect(() => quotePgIdentifier('')).toThrow();
    expect(() => quotePgIdentifier('a\0b')).toThrow();
    expect(manualDropStatement('db_setup_it_ab12cd34')).toBe('DROP DATABASE "db_setup_it_ab12cd34" WITH (FORCE);');
  });

  it('lists exactly the tracked databases with one manual command each', () => {
    const report = formatRetainedDatabasesReport(
      ['db_setup_it_00000001', 'db_setup_it_00000002', 'db_setup_it_00000001'],
      'localhost:55432',
    );
    expect(report).toContain('RETAINED 2 temporary database(s)');
    expect(report).toContain('on localhost:55432');
    expect(report).toContain('NEVER run these commands against a production database.');
    expect(report.match(/^ {2}- /gm)).toHaveLength(2);
    expect(report.match(/DROP DATABASE/g)).toHaveLength(2);
    expect(report).toContain('  DROP DATABASE "db_setup_it_00000001" WITH (FORCE);');
    expect(report).toContain('  DROP DATABASE "db_setup_it_00000002" WITH (FORCE);');
  });

  it('prints nothing when no database was created', () => {
    expect(formatRetainedDatabasesReport([], 'localhost:5432')).toBe('');
  });
});
