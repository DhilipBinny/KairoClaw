import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

class FakeSocket {
  static OPEN = 1;
  static instances: FakeSocket[] = [];
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeSocket.instances.push(this); }
  send(data: string) { this.sent.push(JSON.parse(data) as Record<string, unknown>); }
  close() { this.readyState = 3; }
  open() { this.readyState = 1; this.onopen?.(); }
  receive(msg: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  drop() { this.readyState = 3; this.onclose?.(); }
}

let ws: typeof import('../ws');
let token: string | null;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers();
  FakeSocket.instances = [];
  token = 'key-a';
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('location', { protocol: 'https:', host: 'example.test' });
  vi.stubGlobal('localStorage', { getItem: () => token });
  ws = await import('../ws');
});

afterEach(() => {
  ws.disconnect();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function latest(): FakeSocket {
  return FakeSocket.instances[FakeSocket.instances.length - 1]!;
}

describe('chat socket', () => {
  it('shares one connection between callers waiting at the same time', async () => {
    const first = ws.connect();
    const second = ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });

    await Promise.all([first, second]);

    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('rejects waiting callers when the key is refused', async () => {
    const attempt = ws.connect();
    latest().open();
    latest().receive({ type: 'auth.error', message: 'Invalid token' });

    await expect(attempt).rejects.toThrow('Invalid token');
  });

  it('waits for the reply to its own sign-in, not the open-mode greeting', () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok', greeting: true });

    expect(ws.getConnectionState()).toBe(false);
  });

  it('does not reconnect after sign-out', () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });
    const old = latest();

    ws.disconnect();
    old.drop();
    vi.runAllTimers();

    expect(FakeSocket.instances).toHaveLength(1);
  });

  it('reconnects after the connection drops', () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });

    latest().drop();
    vi.runAllTimers();

    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('rejects waiting callers when the socket closes before sign-in', async () => {
    const attempt = ws.connect();

    latest().drop();

    await expect(attempt).rejects.toThrow('Connection closed');
  });

  it('does not retry a refused key', async () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.error', message: 'Account deactivated' });

    await expect(ws.connect()).rejects.toThrow('Authentication failed');
  });

  it('ignores a late acknowledgement from a refused socket', () => {
    void ws.connect();
    const refused = latest();
    refused.open();
    refused.receive({ type: 'auth.error', message: 'Invalid token' });
    token = 'key-b';
    void ws.connect();

    refused.receive({ type: 'auth.ok' });

    expect(ws.getConnectionState()).toBe(false);
  });

  it('ignores a late close from the previous account\'s socket', async () => {
    void ws.connect();
    const old = latest();
    old.open();
    old.receive({ type: 'auth.ok' });
    ws.disconnect();
    token = 'key-b';
    const next = ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });
    await next;

    old.drop();

    expect(ws.getConnectionState()).toBe(true);
  });

  it('drops messages from the previous account\'s socket', () => {
    const seen = vi.fn();
    ws.on('chat.delta', seen);
    void ws.connect();
    const old = latest();
    old.open();
    old.receive({ type: 'auth.ok' });
    ws.disconnect();

    old.receive({ type: 'chat.delta', text: 'old account' });

    expect(seen).not.toHaveBeenCalled();
  });

  it('never sends a frame queued before sign-out on the next account\'s socket', async () => {
    ws.send({ type: 'chat.send', text: 'from a' });
    ws.disconnect();
    token = 'key-b';
    const next = ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });
    await next;
    await Promise.resolve();

    expect(latest().sent.map((m) => m.type)).toEqual(['auth']);
  });

  it('abandons a connection whose key changed in another tab before it opened', () => {
    ws.send({ type: 'chat.send', text: 'from a' });
    const attempt = latest();
    token = 'key-b';

    attempt.open();

    expect(attempt.sent).toEqual([]);
  });

  it('does not send a message on a socket signed in with another key', async () => {
    const ready = ws.connect();
    latest().open();
    latest().receive({ type: 'auth.ok' });
    await ready;
    token = 'key-b';

    ws.send({ type: 'chat.send', text: 'from b' });

    expect(latest().sent.map((m) => m.type)).toEqual(['auth']);
  });

  it('keeps a refused key refused after the sign-out that follows', async () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.error', message: 'Account deactivated' });

    ws.disconnect();

    await expect(ws.connect()).rejects.toThrow('Authentication failed');
  });

  it('connects with a new key after a refusal', () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.error', message: 'Account deactivated' });
    token = 'key-b';

    void ws.connect();

    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('allows the same key again after a fresh sign-in', () => {
    void ws.connect();
    latest().open();
    latest().receive({ type: 'auth.error', message: 'Account deactivated' });
    ws.disconnect();

    ws.clearRefusal();
    void ws.connect();

    expect(FakeSocket.instances).toHaveLength(2);
  });

  it('does not connect without a key for this view', async () => {
    ws.setTokenSource(() => null);

    await expect(ws.connect()).rejects.toThrow('Not signed in');
  });
});
