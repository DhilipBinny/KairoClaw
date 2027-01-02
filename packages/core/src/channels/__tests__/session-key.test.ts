import { describe, it, expect } from 'vitest';
import { resolveApiChatId } from '../session-key.js';

describe('resolveApiChatId', () => {
  it('uses the default conversation when no id is sent', () => {
    expect(resolveApiChatId('u1', undefined)).toBe('api:u1');
  });

  it('accepts the default id itself', () => {
    expect(resolveApiChatId('u1', 'api:u1')).toBe('api:u1');
  });

  it('binds a bare key to the account', () => {
    expect(resolveApiChatId('u1', 'project-a')).toBe('api:u1:project-a');
  });

  it('accepts a keyed id returned to the same account', () => {
    expect(resolveApiChatId('u1', 'api:u1:project-a')).toBe('api:u1:project-a');
  });

  it.each([['api:u2'], ['api:u2:project-a'], ['a b'], ['x'.repeat(65)], ['../etc'], ['']])('refuses %j', (id) => {
    expect(resolveApiChatId('u1', id)).toBeNull();
  });
});
