/**
 * Runs psql / pg_restore as child processes. No shell is involved, and the
 * password is passed through PGPASSWORD (never on the command line).
 *
 * Both tools run in a single transaction and stop on the first error, so a
 * failed restore is rolled back and leaves the database empty. Destructive
 * options (--clean, --create, --if-exists) are never used.
 */
import { spawn } from 'child_process';
import { DbConnectionConfig, DumpInfo } from './db-setup';

/** Builds a libpq conninfo "dbname=..." value, quoting as libpq requires. */
export function conninfoDbname(database: string): string {
  return `dbname='${database.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

export function buildRestoreCommand(
  dump: DumpInfo,
  connection: DbConnectionConfig,
): { command: string; args: string[] } {
  const dbname = conninfoDbname(connection.database);
  if (dump.format === 'plain') {
    return {
      command: 'psql',
      args: [
        '--no-psqlrc',
        '--quiet',
        '--set', 'ON_ERROR_STOP=1',
        '--single-transaction',
        '--dbname', dbname,
        '--file', dump.path,
      ],
    };
  }
  return {
    command: 'pg_restore',
    args: [
      '--exit-on-error',
      '--single-transaction',
      // Objects become owned by POSTGRES_USERNAME; roles/grants from the
      // machine that produced the dump usually do not exist on a new install.
      '--no-owner',
      '--no-privileges',
      '--format', dump.format,
      '--dbname', dbname,
      dump.path,
    ],
  };
}

export function restoreEnv(connection: DbConnectionConfig, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...base,
    PGHOST: connection.host,
    PGPORT: String(connection.port),
    PGUSER: connection.user,
    PGPASSWORD: connection.password,
    PGAPPNAME: 'aurora-db-setup',
    PGCONNECT_TIMEOUT: base.PGCONNECT_TIMEOUT || '15',
  };
}

/** Resolves on exit code 0; rejects with the tool's last error output otherwise. */
export function runRestore(dump: DumpInfo, connection: DbConnectionConfig): Promise<void> {
  const { command, args } = buildRestoreCommand(dump, connection);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: restoreEnv(connection, process.env),
      stdio: ['ignore', 'inherit', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk.toString()).slice(-4000);
    });
    child.on('error', (err) => reject(new Error(`could not run ${command}: ${err.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) return resolve();
      const reason = signal ? `was terminated by ${signal}` : `exited with code ${code}`;
      const detail = stderr.trim().split('\n').slice(-5).join('\n');
      reject(new Error(`${command} ${reason}${detail ? `:\n${detail}` : ''}`));
    });
  });
}

export function isCommandAvailable(command: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, ['--version'], { stdio: 'ignore' });
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}
