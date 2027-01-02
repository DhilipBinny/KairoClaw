/**
 * WebSocket client for real-time chat and events.
 * Handles auth, reconnection, and message dispatching.
 *
 * Two counters keep one account's traffic away from the next:
 * - `lifetime` changes on `disconnect()` (sign-out, account change). Work
 *   queued in an earlier lifetime is dropped.
 * - `attempt` changes for every new socket. Callbacks of a replaced socket —
 *   a late close, message or acknowledgement — are ignored.
 * Each socket is also bound to the key it was opened with. A frame is only
 * written when the key stored now is still that key, so a key changed in
 * another tab can never carry this tab's messages, or the reverse.
 */

import { API_KEY_STORAGE_KEY, WS_RECONNECT_INITIAL_MS, WS_RECONNECT_MAX_MS } from './constants';

type MessageHandler = (msg: Record<string, unknown>) => void;

interface PendingConnect {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}

let socket: WebSocket | null = null;
let socketToken: string | null = null;
let lifetime = 0;
let attempt = 0;
let pending: PendingConnect | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = WS_RECONNECT_INITIAL_MS;
const handlers = new Map<string, Set<MessageHandler>>();
let isConnected = false;
/** Key the server refused. Not retried until the stored key changes. */
let refusedToken: string | null = null;

let tokenSource: () => string | null = () => localStorage.getItem(API_KEY_STORAGE_KEY);

function getToken(): string | null {
  return tokenSource();
}

/**
 * Where the socket reads its key. The app supplies the key bound to the
 * signed-in view, so a key stored by another tab is never picked up.
 */
export function setTokenSource(source: () => string | null): void {
  tokenSource = source;
}

function getWsUrl(): string {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

export function on(type: string, handler: MessageHandler): () => void {
  if (!handlers.has(type)) {
    handlers.set(type, new Set());
  }
  handlers.get(type)!.add(handler);
  return () => {
    handlers.get(type)?.delete(handler);
  };
}

function dispatch(msg: Record<string, unknown>): void {
  const type = msg.type as string;
  if (!type) return;

  // Dispatch to specific type handlers
  handlers.get(type)?.forEach((h) => {
    try { h(msg); } catch (e) { console.error('WS handler error:', e); }
  });

  // Dispatch to wildcard handlers
  handlers.get('*')?.forEach((h) => {
    try { h(msg); } catch (e) { console.error('WS wildcard handler error:', e); }
  });
}

function newPending(): PendingConnect {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  // Reconnects create attempts nobody awaits; don't report those as unhandled.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

function settle(error?: Error): void {
  const p = pending;
  pending = null;
  if (!p) return;
  if (error) p.reject(error);
  else p.resolve();
}

/** Forget the current socket without letting any of its callbacks run again. */
function retireSocket(): void {
  attempt++;
  isConnected = false;
  const old = socket;
  socket = null;
  socketToken = null;
  old?.close();
}

/**
 * Whether an `auth.ok` is the reply to our own sign-in. A server without a
 * gateway token greets every new socket with `auth.ok` before reading our key;
 * acting on that would run as an anonymous client instead of the account.
 */
function isOwnAuthReply(msg: Record<string, unknown>): boolean {
  return !(msg.greeting === true && socketToken);
}

function handleAuthError(msg: Record<string, unknown>): void {
  // Refused keys don't fix themselves: stop this socket and don't reconnect.
  refusedToken = socketToken;
  retireSocket();
  settle(new Error(String(msg.message ?? 'Authentication failed')));
  dispatch(msg);
}

function handleMessage(id: number, raw: string): void {
  if (id !== attempt) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    console.error('WS message parse error');
    return;
  }
  if (msg.type === 'auth.error') {
    handleAuthError(msg);
    return;
  }
  if (msg.type === 'auth.ok') {
    if (!isOwnAuthReply(msg)) return;
    isConnected = true;
    reconnectDelay = WS_RECONNECT_INITIAL_MS;
    settle();
    dispatch(msg);
    return;
  }
  dispatch(msg);
}

function handleClose(id: number): void {
  if (id !== attempt) return;
  socket = null;
  socketToken = null;
  isConnected = false;
  settle(new Error('Connection closed'));
  dispatch({ type: 'connection.lost' });
  scheduleReconnect();
}

function openSocket(token: string | null): void {
  attempt++;
  const id = attempt;
  const s = new WebSocket(getWsUrl());
  socket = s;
  socketToken = token;

  s.onopen = () => {
    if (id !== attempt) return;
    if (getToken() !== token) {
      // The key changed while connecting: this attempt belongs to the old one.
      retireSocket();
      settle(new Error('Credentials changed'));
      return;
    }
    if (token) s.send(JSON.stringify({ type: 'auth', token }));
  };
  s.onmessage = (event) => handleMessage(id, String(event.data));
  s.onclose = () => handleClose(id);
  s.onerror = () => {
    // onclose will fire after this
  };
}

/**
 * Connect and sign in. Every caller during one attempt shares the same
 * promise; it resolves once the server accepts our key and rejects on auth
 * failure, close or `disconnect()`.
 */
export function connect(): Promise<void> {
  const token = getToken();
  if (token === null) return Promise.reject(new Error('Not signed in'));
  if (socket && socketToken === token && isConnected) return Promise.resolve();
  if (socket && socketToken === token && pending) return pending.promise;
  if (token !== null && token === refusedToken) return Promise.reject(new Error('Authentication failed'));
  if (socket) retireSocket();
  settle(new Error('Credentials changed'));
  pending = newPending();
  const current = pending.promise;
  openSocket(token);
  return current;
}

function scheduleReconnect(): void {
  if (!getToken()) return; // Don't reconnect if not logged in

  // Clear any existing timer to prevent accumulation
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  const life = lifetime;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (life !== lifetime) return;
    reconnectDelay = Math.min(reconnectDelay * 2, WS_RECONNECT_MAX_MS);
    connect().catch(() => {});
  }, reconnectDelay);
}

/**
 * Send a frame as the account whose key is stored now. Returns false when it
 * is declined outright (no key for this view, or the open socket belongs to
 * another key). If not connected it waits for a connection opened with that
 * same key; a failure there surfaces as `connection.lost` or `auth.error`.
 */
export function send(msg: Record<string, unknown>): boolean {
  const token = getToken();
  if (token === null) return false;
  if (socket?.readyState === WebSocket.OPEN && isConnected) {
    if (socketToken !== token) return false;
    socket.send(JSON.stringify(msg));
    return true;
  }
  const life = lifetime;
  connect().then(() => {
    if (life === lifetime && socketToken === token && getToken() === token) socket?.send(JSON.stringify(msg));
  }).catch(() => {});
  return true;
}

/**
 * Close the connection for good (sign-out, account change). Stops reconnects,
 * rejects anyone waiting to connect and ignores the old socket's late events.
 */
export function disconnect(): void {
  lifetime++;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  reconnectDelay = WS_RECONNECT_INITIAL_MS;
  // refusedToken survives: a refused key stays refused until another key is stored.
  settle(new Error('Disconnected'));
  retireSocket();
}

/** A fresh sign-in may reuse a key refused earlier (e.g. after reactivation). */
export function clearRefusal(): void {
  refusedToken = null;
}

export function getConnectionState(): boolean {
  return isConnected;
}
