/**
 * Account lifecycle for the browser.
 *
 * Everything that belongs to the signed-in account (the chat socket, open
 * conversation, message list, session list) registers a reset handler here.
 * Signing out, signing in as someone else, a rejected key and a key changed in
 * another tab all run the same reset, so nothing from one account survives
 * into the next one's view.
 */

import {
  API_KEY_STORAGE_KEY,
  DEFAULT_SESSION_KEY,
  LEGACY_SESSION_KEY_STORAGE_KEY,
  SESSION_KEY_STORAGE_PREFIX,
} from './constants';

type ResetHandler = () => void;

const resetHandlers = new Set<ResetHandler>();
let currentAccountId: string | null = null;
/** The key this tab's view was validated with. */
let boundKey: string | null = null;
let epoch = 0;

/** Register work to undo when the account changes. Returns an unregister function. */
export function onAccountReset(handler: ResetHandler): () => void {
  resetHandlers.add(handler);
  return () => resetHandlers.delete(handler);
}

/** Drop all account-bound state. Safe to call when nobody is signed in. */
export function resetAccount(): void {
  currentAccountId = null;
  boundKey = null;
  epoch++;
  for (const handler of [...resetHandlers]) {
    try {
      handler();
    } catch (e) {
      console.error('Account reset handler failed:', e);
    }
  }
}

/**
 * Record who is signed in and the key that proved it. A different account
 * than before resets the old one's state first.
 */
export function setAccount(accountId: string, key: string | null): void {
  if (currentAccountId !== null && currentAccountId !== accountId) resetAccount();
  currentAccountId = accountId;
  boundKey = key;
}

/** Adopt a replacement key for the same account (the user rotated their own key). */
export function rebindAccountKey(key: string): void {
  if (currentAccountId !== null) boundKey = key;
}

/**
 * The stored key, but only while it is still the one this view was signed in
 * with. Another tab may have stored a different account's key a moment before
 * its storage event reaches us; anything sent meanwhile must not use it.
 */
export function getBoundApiKey(storage: Pick<Storage, 'getItem'> | undefined): string | null {
  if (!storage || boundKey === null) return null;
  return storage.getItem(API_KEY_STORAGE_KEY) === boundKey ? boundKey : null;
}

export function getAccountId(): string | null {
  return currentAccountId;
}

/**
 * Changes on every reset. Capture it before an account-bound request and drop
 * the result if it changed meanwhile: the answer belongs to the old account.
 */
export function getAccountEpoch(): number {
  return epoch;
}

/** Whether a storage event means the stored API key changed (e.g. sign-out in another tab). */
export function isCredentialChange(event: { key: string | null; oldValue: string | null; newValue: string | null }): boolean {
  if (event.key === null) return true; // storage.clear()
  return event.key === API_KEY_STORAGE_KEY && event.oldValue !== event.newValue;
}

type KeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * The chat an account had open last. The pre-scoping global value is taken
 * over once by the first account that reads it; the server scopes chat keys to
 * the connected account, so a stale value can only ever open that account's
 * own chat of the same name.
 */
export function readSessionKey(storage: KeyStorage | undefined, accountId: string | null): string {
  if (!storage || !accountId) return DEFAULT_SESSION_KEY;
  const saved = storage.getItem(SESSION_KEY_STORAGE_PREFIX + accountId);
  if (saved) return saved;
  const legacy = storage.getItem(LEGACY_SESSION_KEY_STORAGE_KEY);
  if (!legacy) return DEFAULT_SESSION_KEY;
  storage.removeItem(LEGACY_SESSION_KEY_STORAGE_KEY);
  storage.setItem(SESSION_KEY_STORAGE_PREFIX + accountId, legacy);
  return legacy;
}

export function saveSessionKey(storage: KeyStorage | undefined, accountId: string | null, key: string): void {
  if (!storage || !accountId) return;
  storage.setItem(SESSION_KEY_STORAGE_PREFIX + accountId, key);
}
