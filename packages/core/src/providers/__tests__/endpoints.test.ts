import { describe, it, expect, afterEach, vi } from 'vitest';
import type { GatewayConfig } from '@agw/types';
import {
  credentialChangeError, describeBaseUrl, invalidBaseUrlReason, resolveProviderEndpoint, savedApiKey, storedBaseUrl,
} from '../endpoints.js';

const NVIDIA = 'https://integrate.api.nvidia.com/v1';

function configWith(openai: { apiKey?: string; baseUrl?: string } = {}): GatewayConfig {
  return { providers: { openai: { apiKey: '', baseUrl: '', ...openai } } } as unknown as GatewayConfig;
}

function secrets(values: Record<string, string>) {
  return { get: (ns: string, key: string) => values[`${ns}.${key}`] };
}

afterEach(() => { vi.unstubAllEnvs(); });

describe('resolveProviderEndpoint', () => {
  it('uses the official API when no address is saved', () => {
    vi.stubEnv('OPENAI_BASE_URL', '');
    expect(resolveProviderEndpoint('openai', configWith())).toEqual({
      baseUrl: 'https://api.openai.com/v1', host: 'api.openai.com', official: true, custom: false,
    });
  });

  it('reports an address saved only in the secrets store', () => {
    vi.stubEnv('OPENAI_BASE_URL', '');
    const endpoint = resolveProviderEndpoint('openai', configWith(), secrets({ 'providers.openai.baseUrl': NVIDIA }));
    expect(endpoint).toMatchObject({ host: 'integrate.api.nvidia.com', official: false, custom: true });
  });

  it('prefers the secrets store over config, like the chat registry', () => {
    vi.stubEnv('OPENAI_BASE_URL', '');
    const endpoint = resolveProviderEndpoint('openai', configWith({ baseUrl: 'https://old.example/v1' }), secrets({ 'providers.openai.baseUrl': NVIDIA }));
    expect(endpoint.host).toBe('integrate.api.nvidia.com');
  });

  it('ignores an OpenAI address set in the environment', () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://gateway.example/v1');
    expect(resolveProviderEndpoint('openai', configWith())).toMatchObject({ host: 'api.openai.com', official: true });
  });

  it('ignores an Anthropic address set in the environment', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://env.example');
    const config = { providers: { anthropic: { apiKey: '', baseUrl: '' } } } as unknown as GatewayConfig;
    expect(resolveProviderEndpoint('anthropic', config)).toMatchObject({ host: 'api.anthropic.com', official: true });
  });

  it('uses a config address for Anthropic even with an environment address set', () => {
    vi.stubEnv('ANTHROPIC_BASE_URL', 'https://env.example');
    const config = { providers: { anthropic: { apiKey: '', baseUrl: 'https://config.example' } } } as unknown as GatewayConfig;
    expect(resolveProviderEndpoint('anthropic', config).host).toBe('config.example');
  });

  it('keeps an explicitly stored official address ahead of the environment', () => {
    vi.stubEnv('OPENAI_BASE_URL', 'https://env.example/v1');
    const endpoint = resolveProviderEndpoint('openai', configWith(), secrets({ 'providers.openai.baseUrl': storedBaseUrl('openai', '') }));
    expect(endpoint).toMatchObject({ host: 'api.openai.com', official: true });
  });

  it('ignores an unresolved ${VAR} placeholder', () => {
    vi.stubEnv('OPENAI_BASE_URL', '');
    expect(resolveProviderEndpoint('openai', configWith({ baseUrl: '${OPENAI_BASE_URL}' })).official).toBe(true);
  });
});

describe('describeBaseUrl', () => {
  it('drops credentials embedded in the address', () => {
    expect(describeBaseUrl('openai', 'https://user:pass@proxy.example/v1').baseUrl).toBe('https://proxy.example/v1');
  });

  it('treats a custom address on the official host as official', () => {
    expect(describeBaseUrl('openai', 'https://api.openai.com/v1/')).toMatchObject({ official: true, custom: true, baseUrl: 'https://api.openai.com/v1' });
  });
});

describe('savedApiKey', () => {
  it('ignores an unresolved placeholder key', () => {
    expect(savedApiKey('openai', configWith({ apiKey: '${OPENAI_API_KEY}' }))).toBe('');
  });
});

describe('invalidBaseUrlReason', () => {
  it('accepts an empty address as the official API', () => {
    expect(invalidBaseUrlReason('')).toBeNull();
  });

  it('rejects plain http on the public internet', () => {
    expect(invalidBaseUrlReason('http://gateway.example/v1')).toContain('https://');
  });

  it('allows plain http on this machine or a private network', () => {
    expect([
      invalidBaseUrlReason('http://localhost:8000/v1'),
      invalidBaseUrlReason('http://192.168.1.5/v1'),
      invalidBaseUrlReason('http://10.0.0.2/v1'),
    ]).toEqual([null, null, null]);
  });

  it('rejects a public hostname that only looks like a private address', () => {
    expect([
      invalidBaseUrlReason('http://10.proxy.example/v1'),
      invalidBaseUrlReason('http://192.168.evil.example/v1'),
      invalidBaseUrlReason('http://127.0.0.1.nip.io/v1'),
    ].every(reason => reason !== null)).toBe(true);
  });

  it('rejects a public IP over plain http', () => {
    expect(invalidBaseUrlReason('http://8.8.8.8/v1')).not.toBeNull();
  });

  it('rejects a non-web scheme', () => {
    expect(invalidBaseUrlReason('file:///etc/passwd')).toContain('https://');
  });

  it('rejects an address with a user name and password', () => {
    expect(invalidBaseUrlReason('https://u:p@example.com/v1')).toContain('user name');
  });

  it('rejects text that is not an address', () => {
    expect(invalidBaseUrlReason('integrate.api.nvidia.com')).toContain('full address');
  });
});

describe('credentialChangeError', () => {
  it('refuses a new key without an explicit address, so it cannot reuse a leftover one', () => {
    expect(credentialChangeError('openai', { apiKey: 'sk-new' }, NVIDIA)).toContain('Choose where the key will be used');
  });

  it('refuses moving to a new address without entering the key again', () => {
    expect(credentialChangeError('openai', { baseUrl: '' }, NVIDIA)).toContain('Enter the API key again');
  });

  it('allows a new key together with a new address', () => {
    expect(credentialChangeError('openai', { apiKey: 'sk-new', baseUrl: '' }, NVIDIA)).toBeNull();
  });

  it('treats the official address and an empty choice as the same place', () => {
    expect(credentialChangeError('openai', { baseUrl: '' }, 'https://api.openai.com/v1')).toBeNull();
  });

  it('allows keeping the same address without re-entering the key', () => {
    expect(credentialChangeError('openai', { baseUrl: `${NVIDIA}/` }, NVIDIA)).toBeNull();
  });

  it('allows replacing the key at the same address', () => {
    expect(credentialChangeError('openai', { apiKey: 'sk-new', baseUrl: NVIDIA }, NVIDIA)).toBeNull();
  });

  it('rejects an invalid address before anything else', () => {
    expect(credentialChangeError('openai', { apiKey: 'sk-new', baseUrl: 'ftp://x' }, '')).toContain('https://');
  });
});
