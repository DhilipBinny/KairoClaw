import fs from 'node:fs';

/**
 * Bootstrap secrets (master key, database URL, first admin key) are needed
 * before the secrets store can be opened, so they may come from the
 * environment. Each one can also be read from a mounted file named by
 * `<NAME>_FILE` (Docker / Swarm secrets), which wins over the plain variable.
 */

/** Suffix naming the variable that points at a file holding the value. */
export const FILE_ENV_SUFFIX = '_FILE';

export const MASTER_KEY_ENV = 'AGW_MASTER_KEY';
export const DATABASE_URL_ENV = 'AGW_DATABASE_URL';
export const ADMIN_KEY_ENV = 'AGW_ADMIN_KEY';

/**
 * Raw bytes of `<name>_FILE`, or undefined when that variable is unset.
 * An unreadable file is a deployment error, so it throws instead of falling back.
 */
export function readBootstrapFile(name: string, env: NodeJS.ProcessEnv = process.env): Buffer | undefined {
  const filePath = env[name + FILE_ENV_SUFFIX]?.trim();
  if (!filePath) return undefined;
  try {
    return fs.readFileSync(filePath);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'read error';
    throw new Error(`${name}${FILE_ENV_SUFFIX} points at ${filePath}, which cannot be read (${code})`);
  }
}

/** Trimmed value from `<name>_FILE`, else from `<name>`; undefined when neither is set or both are empty. */
export function readBootstrapEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = readBootstrapFile(name, env);
  const value = file !== undefined ? file.toString('utf8') : env[name];
  return value?.trim() || undefined;
}

/** PostgreSQL connection URL, or undefined for the default SQLite database. */
export function databaseUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return readBootstrapEnv(DATABASE_URL_ENV, env);
}
