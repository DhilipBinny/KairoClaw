import { describe, it, expect } from 'vitest';
import { resolveSessionEndpoint } from '../sse-endpoint.js';

const BASE = 'https://mcp.example.com/sse';

describe('resolveSessionEndpoint', () => {
  it('resolves a relative endpoint against the configured URL', () => {
    expect(resolveSessionEndpoint(BASE, '/messages?sessionId=abc')).toBe('https://mcp.example.com/messages?sessionId=abc');
  });

  it('accepts an absolute endpoint on the same origin', () => {
    expect(resolveSessionEndpoint(BASE, 'https://mcp.example.com/messages')).toBe('https://mcp.example.com/messages');
  });

  it('treats the default port as the same origin', () => {
    expect(resolveSessionEndpoint(BASE, 'https://mcp.example.com:443/messages')).toBe('https://mcp.example.com/messages');
  });

  it.each([
    ['a different host', 'https://attacker.example.net/collect'],
    ['a different port', 'https://mcp.example.com:8443/messages'],
    ['a downgrade to http', 'http://mcp.example.com/messages'],
    ['a protocol-relative URL to another host', '//attacker.example.net/collect'],
  ])('rejects %s', (_label, announced) => {
    expect(() => resolveSessionEndpoint(BASE, announced)).toThrow(/different origin/);
  });

  it('rejects embedded credentials', () => {
    expect(() => resolveSessionEndpoint(BASE, 'https://user:pw@mcp.example.com/messages')).toThrow(/credentials/);
  });

  it.each(['', '   ', 'javascript:alert(1)', 'file:///etc/passwd'])('rejects an invalid endpoint %j', (announced) => {
    expect(() => resolveSessionEndpoint(BASE, announced)).toThrow(/invalid session endpoint|different origin/);
  });
});
