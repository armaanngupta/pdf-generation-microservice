import { readFileSync } from 'node:fs';

/**
 * Loads the named statements from db/queries/*.sql. A statement starts at a
 * `-- name: <id>` line and runs to the next one; comment lines are stripped and the
 * trailing semicolon removed so the text can go straight to node-postgres.
 */
export function parseQueries(sql: string): Record<string, string> {
  const out: Record<string, string> = {};
  let name: string | null = null;
  let body: string[] = [];
  const flush = (): void => {
    if (name === null) return;
    const text = body.join('\n').trim().replace(/;\s*$/, '');
    if (text === '') throw new Error(`query "${name}" has no SQL`);
    if (name in out) throw new Error(`duplicate query name "${name}"`);
    out[name] = text;
  };
  for (const line of sql.split(/\r?\n/)) {
    const m = /^--\s*name:\s*(\w+)\s*$/.exec(line);
    if (m?.[1]) {
      flush();
      name = m[1];
      body = [];
    } else if (name !== null && !line.trimStart().startsWith('--')) {
      body.push(line);
    }
  }
  flush();
  return out;
}

export function loadQueries(file = new URL('../../db/queries/queue.sql', import.meta.url)): Record<string, string> {
  return parseQueries(readFileSync(file, 'utf8'));
}
