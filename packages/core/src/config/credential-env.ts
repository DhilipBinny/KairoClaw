/**
 * Provider, channel and tool credentials come only from the encrypted secrets
 * store (saved on the admin pages). Environment variables that used to supply
 * them are ignored, so a value left in a shell or compose file can never
 * override, or silently stand in for, the key an admin saved.
 */

/** Environment variables that once supplied credentials; read by nothing, removed at startup. */
export const IGNORED_CREDENTIAL_ENV_VARS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OLLAMA_BASE_URL',
  'TELEGRAM_BOT_TOKEN',
  'BRAVE_API_KEY',
];

/**
 * Config fields holding credentials or provider addresses. A `${VAR}`
 * placeholder in one of these resolves to '' instead of reading the environment.
 */
export const CREDENTIAL_CONFIG_PATHS: ReadonlySet<string> = new Set([
  'providers.anthropic.apiKey',
  'providers.anthropic.authToken',
  'providers.anthropic.baseUrl',
  'providers.openai.apiKey',
  'providers.openai.baseUrl',
  'providers.ollama.baseUrl',
  'channels.telegram.botToken',
  'tools.webSearch.apiKey',
]);

/**
 * Remove the ignored credential variables from the environment, so neither the
 * provider SDKs (which read some of them by default) nor child processes see
 * them. Returns the names that were set, for a startup warning.
 */
export function clearCredentialEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const found = IGNORED_CREDENTIAL_ENV_VARS.filter((name) => env[name] !== undefined);
  for (const name of found) delete env[name];
  return found;
}
