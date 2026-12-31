import { describe, it, expect, afterEach, vi } from 'vitest';
import { clearCredentialEnv } from '../credential-env.js';
import { resolveEnvVars } from '../loader.js';

afterEach(() => { vi.unstubAllEnvs(); });

describe('clearCredentialEnv', () => {
  it('removes credential variables and reports their names', () => {
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'sk-test', BRAVE_API_KEY: 'brave-test', PATH: '/bin' };

    const found = clearCredentialEnv(env);

    expect(found.sort()).toEqual(['BRAVE_API_KEY', 'OPENAI_API_KEY']);
    expect(env).toEqual({ PATH: '/bin' });
  });

  it('leaves bootstrap and gateway variables alone', () => {
    const env: NodeJS.ProcessEnv = { AGW_MASTER_KEY: 'k', AGW_DATABASE_URL: 'postgres://x', AGW_TOKEN: 't' };

    const found = clearCredentialEnv(env);

    expect(found).toEqual([]);
    expect(Object.keys(env).sort()).toEqual(['AGW_DATABASE_URL', 'AGW_MASTER_KEY', 'AGW_TOKEN']);
  });
});

describe('resolveEnvVars', () => {
  it('never reads a provider key from the environment', () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-from-env');

    const out = resolveEnvVars({ providers: { openai: { apiKey: '${OPENAI_API_KEY}' } } }) as { providers: { openai: { apiKey: string } } };

    expect(out.providers.openai.apiKey).toBe('');
  });

  it('ignores a custom variable name in a credential field', () => {
    vi.stubEnv('MY_TELEGRAM', 'bot-token-from-env');

    const out = resolveEnvVars({ channels: { telegram: { botToken: '${MY_TELEGRAM}' } } }) as { channels: { telegram: { botToken: string } } };

    expect(out.channels.telegram.botToken).toBe('');
  });

  it('still resolves the gateway token from the environment', () => {
    vi.stubEnv('AGW_TOKEN', 'gateway-secret');

    const out = resolveEnvVars({ gateway: { token: '${AGW_TOKEN}' } }) as { gateway: { token: string } };

    expect(out.gateway.token).toBe('gateway-secret');
  });

  it('leaves MCP server templates for the bridge to fill from saved secrets', () => {
    vi.stubEnv('GITHUB_TOKEN', 'from-gateway-env');

    const out = resolveEnvVars({ mcp: { servers: { github: { env: { TOKEN: '${GITHUB_TOKEN}' } } } } }) as { mcp: { servers: { github: { env: { TOKEN: string } } } } };

    expect(out.mcp.servers.github.env.TOKEN).toBe('${GITHUB_TOKEN}');
  });

  it('keeps literal values in credential fields', () => {
    const out = resolveEnvVars({ providers: { ollama: { baseUrl: 'http://localhost:11434' } } }) as { providers: { ollama: { baseUrl: string } } };

    expect(out.providers.ollama.baseUrl).toBe('http://localhost:11434');
  });
});
