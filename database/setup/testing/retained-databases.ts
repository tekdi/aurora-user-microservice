/**
 * Test support only (not used by `npm run db:setup`).
 *
 * Integration tests create temporary databases but never delete them: deleting
 * a database is always a deliberate, manual decision. This module formats the
 * report printed at the end of a test run, listing the retained databases and
 * the SQL a developer can review and run by hand.
 */

/** Quotes a PostgreSQL identifier: wraps in double quotes, doubling any inner quote. */
export function quotePgIdentifier(name: string): string {
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error('Cannot quote an empty PostgreSQL identifier.');
  }
  if (name.includes('\0')) {
    throw new Error('PostgreSQL identifiers cannot contain NUL characters.');
  }
  return `"${name.replace(/"/g, '""')}"`;
}

/** The manual cleanup statement for one retained database. */
export function manualDropStatement(name: string): string {
  return `DROP DATABASE ${quotePgIdentifier(name)} WITH (FORCE);`;
}

/**
 * Builds the end-of-run report. `names` must be exactly the databases this
 * test run created (and nothing else); duplicates are removed, order is kept.
 * Returns an empty string when nothing was created.
 */
export function formatRetainedDatabasesReport(names: readonly string[], server: string): string {
  const unique = [...new Set(names)];
  if (unique.length === 0) return '';
  const line = '='.repeat(78);
  return [
    '',
    line,
    `WARNING: db:setup integration tests RETAINED ${unique.length} temporary database(s)`,
    `on ${server}. They were NOT deleted automatically.`,
    '',
    'Retained databases:',
    ...unique.map((n) => `  - ${n}`),
    '',
    'To remove them, review the list above and run these statements MANUALLY',
    'on the same TEST server, only once you no longer need the databases.',
    'NEVER run these commands against a production database.',
    '',
    ...unique.map((n) => `  ${manualDropStatement(n)}`),
    line,
    '',
  ].join('\n');
}
