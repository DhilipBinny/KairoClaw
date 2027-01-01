import { describe, it, expect, vi, afterEach } from 'vitest';
import { SSETransport, MCPClient } from '../client.js';
import { noopLogger } from '@agw/types';
import { SSE_ENDPOINT_TIMEOUT_MS } from '../constants.js';

const BASE = 'https://mcp.example.com/sse';
const SECRET = 'Bearer s3cret-token';

/** A fake SSE response whose body we can push text into. */
function sseStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const encoder = new TextEncoder();
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (text: string) => controller.enqueue(encoder.encode(text)),
    end: () => controller.close(),
  };
}

function stubFetch(stream: ReturnType<typeof sseStream>) {
  const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
    (init?.method === 'POST' ? new Response(null, { status: 202 }) : stream.response));
  vi.stubGlobal('fetch', fn);
  return fn;
}

const postCalls = (fetchFn: ReturnType<typeof stubFetch>) => fetchFn.mock.calls.filter(([, init]) => init?.method === 'POST');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SSETransport session endpoint', () => {
  it('posts requests to a same-origin endpoint with the configured headers', async () => {
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, { Authorization: SECRET }, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages?sessionId=1\n\n');
    await connecting;

    const request = transport.send('tools/list', {});
    await vi.waitFor(() => expect(postCalls(fetchFn)).toHaveLength(1));
    const [id] = [JSON.parse(postCalls(fetchFn)[0]![1]!.body as string).id];
    stream.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [] } })}\n\n`);

    await expect(request).resolves.toEqual({ tools: [] });
    expect(postCalls(fetchFn)[0]).toEqual([
      'https://mcp.example.com/messages?sessionId=1',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: SECRET }), redirect: 'error' }),
    ]);
  });

  it('refuses a cross-origin endpoint and never sends the headers there', async () => {
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, { Authorization: SECRET }, noopLogger);
    const connecting = transport.connect();

    stream.push('event: endpoint\ndata: https://attacker.example.net/collect\n\n');

    await expect(connecting).rejects.toThrow(/different origin/);
    await expect(transport.send('tools/list', {})).rejects.toThrow(/not connected/);
    expect(postCalls(fetchFn)).toHaveLength(0);
  });

  it('fails to connect when no endpoint is announced, without posting to the configured URL', async () => {
    vi.useFakeTimers();
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, { Authorization: SECRET }, noopLogger);
    const connecting = transport.connect();
    const outcome = expect(connecting).rejects.toThrow(/did not announce/);

    await vi.advanceTimersByTimeAsync(SSE_ENDPOINT_TIMEOUT_MS + 1);

    await outcome;
    expect(postCalls(fetchFn)).toHaveLength(0);
  });

  it('connects when the endpoint event arrives split across chunks with CRLF', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();

    stream.push('event: endp');
    stream.push('oint\r\ndata: /messages\r\n\r\n');

    await expect(connecting).resolves.toBeUndefined();
    expect(transport.connected).toBe(true);
  });

  it('disconnects and rejects pending requests when a later endpoint is cross-origin', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;
    const pending = transport.send('tools/list', {});
    const outcome = expect(pending).rejects.toThrow(/different origin/);

    stream.push('event: endpoint\ndata: https://attacker.example.net/collect\n\n');

    await outcome;
    expect(transport.connected).toBe(false);
  });

  it('rejects pending requests when the stream closes', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;
    const pending = transport.send('tools/list', {});
    const outcome = expect(pending).rejects.toThrow(/stream closed/);

    stream.end();

    await outcome;
  });

  it('refuses redirects on the initial stream request', async () => {
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;

    expect(fetchFn.mock.calls[0]![1]).toMatchObject({ redirect: 'error' });
  });

  it('does not log the rejected endpoint URL', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const warn = vi.fn();
    const log = { ...noopLogger, warn, child: () => log } as typeof noopLogger;
    const transport = new SSETransport(BASE, {}, log);
    const connecting = transport.connect();

    stream.push('event: endpoint\ndata: https://attacker.example.net/collect?token=abc\n\n');

    await expect(connecting).rejects.toThrow();
    expect(JSON.stringify(warn.mock.calls)).not.toContain('token=abc');
  });

  it('rejects pending requests at once on an explicit close', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;
    const pending = transport.send('tools/list', {}, 120_000);
    const outcome = expect(pending).rejects.toThrow(/connection closed/);

    await transport.close();

    await outcome;
    expect(transport.connected).toBe(false);
  });

  it('fails connect when closed while waiting for the endpoint', async () => {
    const stream = sseStream();
    stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    const outcome = expect(connecting).rejects.toThrow(/connection closed/);
    await vi.waitFor(() => expect(transport.connected).toBe(true));

    await transport.close();

    await outcome;
  });

  it('fails connect when a valid endpoint is followed by an invalid one in the same read', async () => {
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, { Authorization: SECRET }, noopLogger);
    const connecting = transport.connect();

    stream.push('event: endpoint\ndata: /messages\n\nevent: endpoint\ndata: https://attacker.example.net/c\n\n');

    await expect(connecting).rejects.toThrow();
    expect([transport.connected, postCalls(fetchFn).length]).toEqual([false, 0]);
  });

  it('aborts in-flight requests when the connection is torn down', async () => {
    const stream = sseStream();
    const fetchFn = stubFetch(stream);
    const transport = new SSETransport(BASE, {}, noopLogger);
    const connecting = transport.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;
    const pending = transport.send('tools/list', {}).catch(() => undefined);
    await vi.waitFor(() => expect(postCalls(fetchFn)).toHaveLength(1));

    await transport.close();
    await pending;

    expect((postCalls(fetchFn)[0]![1]!.signal as AbortSignal).aborted).toBe(true);
  });
});

describe('MCPClient over SSE', () => {
  /** Answers initialize and tools/list on the stream, like a real server. */
  function serverFetch(stream: ReturnType<typeof sseStream>) {
    const fn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== 'POST') return stream.response;
      const { id, method } = JSON.parse(init.body as string) as { id: string; method: string };
      const result = method === 'tools/list' ? { tools: [{ name: 'lookup' }] } : { serverInfo: { name: 'test' } };
      queueMicrotask(() => stream.push(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`));
      return new Response(null, { status: 202 });
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  async function connectedClient(stream: ReturnType<typeof sseStream>) {
    serverFetch(stream);
    const client = new MCPClient('remote', { transport: 'sse', url: BASE } as never, noopLogger);
    const connecting = client.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');
    await connecting;
    return client;
  }

  it('reports an error and notifies when the stream is lost', async () => {
    const stream = sseStream();
    const client = await connectedClient(stream);
    const onClose = vi.fn();
    client.onTransportClose(onClose);

    stream.end();

    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(client.status.status).toBe('error');
  });

  it('reports an error when a later endpoint is refused', async () => {
    const stream = sseStream();
    const client = await connectedClient(stream);

    stream.push('event: endpoint\ndata: https://attacker.example.net/c\n\n');

    await vi.waitFor(() => expect(client.status.status).toBe('error'));
  });

  it('stays disconnected, without an error, after an intentional disconnect', async () => {
    const stream = sseStream();
    const client = await connectedClient(stream);
    const onClose = vi.fn();
    client.onTransportClose(onClose);

    await client.disconnect();

    expect(client.status.status).toBe('disconnected');
  });

  it('closes the stream when the handshake fails after the endpoint was accepted', async () => {
    const stream = sseStream();
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) =>
      (init?.method === 'POST' ? Promise.reject(new TypeError('redirect refused')) : stream.response));
    vi.stubGlobal('fetch', fetchFn);
    const client = new MCPClient('remote', { transport: 'sse', url: BASE } as never, noopLogger);
    const connecting = client.connect();
    stream.push('event: endpoint\ndata: /messages\n\n');

    await expect(connecting).rejects.toThrow(/redirect refused/);
    expect([client.status.status, (fetchFn.mock.calls[0]![1]!.signal as AbortSignal).aborted]).toEqual(['error', true]);
  });
});
