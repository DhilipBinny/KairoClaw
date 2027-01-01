/**
 * Validation of the session endpoint an MCP SSE server announces.
 *
 * Requests to that endpoint carry the server's configured headers (often
 * credentials), so it must stay on the origin the admin configured.
 */

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Resolve the announced endpoint against the configured URL.
 * Throws unless it is http(s), has no embedded credentials and has the same
 * origin (scheme, host and port) as the configured URL.
 */
export function resolveSessionEndpoint(configuredUrl: string, announced: string): string {
  const base = new URL(configuredUrl);
  let endpoint: URL;
  try {
    endpoint = new URL(announced.trim(), base);
  } catch {
    throw new Error('MCP SSE server announced an invalid session endpoint');
  }
  if (!announced.trim() || !ALLOWED_PROTOCOLS.has(endpoint.protocol)) {
    throw new Error('MCP SSE server announced an invalid session endpoint');
  }
  if (endpoint.username || endpoint.password) {
    throw new Error('MCP SSE server announced a session endpoint with embedded credentials');
  }
  if (endpoint.origin !== base.origin) {
    throw new Error('MCP SSE server announced a session endpoint on a different origin');
  }
  return endpoint.toString();
}
