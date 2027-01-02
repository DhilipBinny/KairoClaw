/**
 * Auth store — manages API key and user state.
 * Uses Svelte 5 runes via module-level $state.
 */

import { hasApiKey, clearApiKey, getMe } from '$lib/api';
import { isCredentialChange, onAccountReset, resetAccount, setAccount } from '$lib/account';
import * as ws from '$lib/ws';
import { goto } from '$app/navigation';

// The chat socket is signed in as one account; a new account needs a new socket.
onAccountReset(() => ws.disconnect());

// The chat server refused this account (deactivated, key replaced, moved):
// end the session in every view, not only while the chat page is open.
ws.on('auth.error', (msg) => {
  endSession(String(msg.message ?? 'Signed out'));
  goto('/login');
});

export interface User {
  id: string;
  name: string;
  role: string;
  email?: string;
}

// Module-level reactive state
let _user: User | null = $state(null);
let _isAuthenticated: boolean = $state(false);
let _isLoading: boolean = $state(true);
let _signedOutReason: string | null = $state(null);
let _checkAttempt = 0;

export function getUser(): User | null { return _user; }
export function getIsAuthenticated(): boolean { return _isAuthenticated; }
export function getIsLoading(): boolean { return _isLoading; }
/** Why the last session ended on its own, for the login page. */
export function getSignedOutReason(): string | null { return _signedOutReason; }

function endSession(reason: string | null): void {
  resetAccount();
  _user = null;
  _isAuthenticated = false;
  _isLoading = false;
  _signedOutReason = reason;
}

export async function checkAuth(): Promise<boolean> {
  _isLoading = true;
  const check = ++_checkAttempt;
  if (!hasApiKey()) {
    resetAccount();
    _user = null;
    _isAuthenticated = false;
    _isLoading = false;
    return false;
  }

  try {
    const { user } = await getMe();
    if (check !== _checkAttempt) return _isAuthenticated; // a newer check decides
    setAccount(user.id);
    _user = user as User;
    _isAuthenticated = true;
    _isLoading = false;
    return true;
  } catch {
    if (check !== _checkAttempt) return _isAuthenticated;
    resetAccount();
    _user = null;
    _isAuthenticated = false;
    _isLoading = false;
    return false;
  }
}

export function setUser(user: User): void {
  setAccount(user.id);
  _signedOutReason = null;
  _user = user;
  _isAuthenticated = true;
  _isLoading = false;
}

export function logout(): void {
  endSession(null);
  clearApiKey();
}

/**
 * Follow sign-in changes made in other tabs. The page reloads so it starts
 * clean as whoever is signed in now (or goes to the login page).
 */
export function watchCredentialChanges(): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== localStorage || !isCredentialChange(event)) return;
    resetAccount();
    location.reload();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
