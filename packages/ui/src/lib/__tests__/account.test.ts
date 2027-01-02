import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getAccountEpoch,
  getBoundApiKey,
  rebindAccountKey,
  getAccountId,
  isCredentialChange,
  onAccountReset,
  readSessionKey,
  resetAccount,
  saveSessionKey,
  setAccount,
} from '../account';

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

beforeEach(() => {
  resetAccount();
});

describe('account switching', () => {
  it('resets the previous account when a different one signs in', () => {
    const handler = vi.fn();
    const off = onAccountReset(handler);
    setAccount('user-a', 'key-a');

    setAccount('user-b', 'key-b');

    expect([handler.mock.calls.length, getAccountId()]).toEqual([1, 'user-b']);
    off();
  });

  it('keeps state when the same account signs in again', () => {
    const handler = vi.fn();
    const off = onAccountReset(handler);
    setAccount('user-a', 'key-a');

    setAccount('user-a', 'key-a');

    expect(handler).not.toHaveBeenCalled();
    off();
  });

  it('changes the epoch on every reset so late results can be dropped', () => {
    const before = getAccountEpoch();

    resetAccount();

    expect(getAccountEpoch()).toBe(before + 1);
  });

  it('runs the remaining handlers when one throws', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const offBad = onAccountReset(() => { throw new Error('boom'); });
    const good = vi.fn();
    const offGood = onAccountReset(good);

    resetAccount();

    expect(good).toHaveBeenCalledOnce();
    offBad();
    offGood();
    consoleError.mockRestore();
  });
});

describe('isCredentialChange', () => {
  it('detects a key removed in another tab', () => {
    expect(isCredentialChange({ key: 'agw_api_key', oldValue: 'k1', newValue: null })).toBe(true);
  });

  it('detects storage being cleared', () => {
    expect(isCredentialChange({ key: null, oldValue: null, newValue: null })).toBe(true);
  });

  it('ignores other keys', () => {
    expect(isCredentialChange({ key: 'theme', oldValue: 'dark', newValue: 'light' })).toBe(false);
  });
});

describe('saved chat per account', () => {
  it('keeps each account\'s last chat apart', () => {
    const storage = memoryStorage();
    saveSessionKey(storage, 'user-a', 'alpha');
    saveSessionKey(storage, 'user-b', 'beta');

    expect([readSessionKey(storage, 'user-a'), readSessionKey(storage, 'user-b')]).toEqual(['alpha', 'beta']);
  });

  it('hands the old shared value to the first account that reads it, once', () => {
    const storage = memoryStorage({ agw_session_key: 'legacy' });

    const first = readSessionKey(storage, 'user-a');
    const second = readSessionKey(storage, 'user-b');

    expect([first, second]).toEqual(['legacy', 'main']);
  });

  it('uses the default chat when nobody is signed in', () => {
    expect(readSessionKey(memoryStorage({ agw_session_key: 'legacy' }), null)).toBe('main');
  });
});

describe('getBoundApiKey', () => {
  it('returns the key the view signed in with', () => {
    setAccount('user-a', 'key-a');

    expect(getBoundApiKey(memoryStorage({ agw_api_key: 'key-a' }))).toBe('key-a');
  });

  it('refuses a key another tab stored before its storage event arrived', () => {
    setAccount('user-a', 'key-a');

    expect(getBoundApiKey(memoryStorage({ agw_api_key: 'key-b' }))).toBeNull();
  });

  it('returns nothing after sign-out', () => {
    setAccount('user-a', 'key-a');
    resetAccount();

    expect(getBoundApiKey(memoryStorage({ agw_api_key: 'key-a' }))).toBeNull();
  });

  it('follows the account\'s own key rotation', () => {
    setAccount('user-a', 'key-a');

    rebindAccountKey('key-a2');

    expect(getBoundApiKey(memoryStorage({ agw_api_key: 'key-a2' }))).toBe('key-a2');
  });
});
