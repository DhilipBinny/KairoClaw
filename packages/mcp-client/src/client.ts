import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { AgwLogger } from '@agw/types';
import { noopLogger } from '@agw/types';
import { validateServerEnv, validateMcpUrl, validateResolvedMcpIP } from './security.js';
import { SseParser, type SseEvent } from './sse-parser.js';
import { resolveSessionEndpoint } from './sse-endpoint.js';
import { SSE_ENDPOINT_TIMEOUT_MS } from './constants.js';
import type {
  MCPServerConfig,
  MCPServerStatus,
  MCPServerStatusValue,
  MCPToolDefinition,
  MCPTransportType,
} from '@agw/types';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
  id: string;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface MCPToolCallResult {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

function jsonrpcRequest(method: string, params: Record<string, unknown> | undefined, id: string): string {
  return JSON.stringify({ jsonrpc: '2.0', method, params, id } satisfies JsonRpcRequest);
}

function parseJsonrpcResponse(data: string): JsonRpcResponse | null {
  try {
    return JSON.parse(data) as JsonRpcResponse;
  } catch {
    return null;
  }
}

class StdioTransport {
  private command: string;
  private args: string[];
  private env: Record<string, string>;
  private process: ReturnType<typeof spawn> | null = null;
  private buffer = '';
  private pendingRequests = new Map<string, PendingRequest>();
  private notificationHandlers = new Map<string, (params: Record<string, unknown> | undefined) => void>();
  private log: AgwLogger;
  _onClose: ((code: number | null) => void) | null = null;

  constructor(command: string, args: string[], env: Record<string, string>, log: AgwLogger) {
    this.command = command;
    this.args = args;
    this.env = env;
    this.log = log;
  }

  async connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const SAFE_ENV_KEYS = [
        'PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE',
        'NODE_ENV', 'TZ', 'TMPDIR', 'COLORTERM',
      ];
      const safeEnv: Record<string, string> = {};
      for (const key of SAFE_ENV_KEYS) {
        if (process.env[key]) safeEnv[key] = process.env[key]!;
      }
      const mergedEnv = { ...safeEnv, ...this.env };

      // Warn if the configured server env appears to carry gateway secrets — they
      // would be handed to a third-party MCP process. (Admin-configured, so we
      // warn rather than refuse, but loudly.)
      const envCheck = validateServerEnv(this.env);
      if (!envCheck.safe) {
        for (const w of envCheck.warnings) {
          this.log.warn({ command: this.command }, `MCP server env: ${w}`);
        }
      }

      const child = spawn(this.command, this.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: mergedEnv,
      });
      this.process = child;

      let started = false;
      const startTimeout = setTimeout(() => {
        if (!started) {
          started = true;
          resolve();
        }
      }, 5000);

      child.stdout!.on('data', (chunk: Buffer) => {
        this.buffer += chunk.toString();
        this._processBuffer();
        if (!started) {
          started = true;
          clearTimeout(startTimeout);
          resolve();
        }
      });

      child.stderr!.on('data', (chunk: Buffer) => {
        const text = chunk.toString().trim();
        if (text) this.log.debug({ transport: 'stdio', stderr: text.slice(0, 500) }, 'MCP server stderr');
      });

      (child as unknown as NodeJS.EventEmitter).on('error', (err: Error) => {
        if (!started) {
          started = true;
          clearTimeout(startTimeout);
          reject(err);
        }
        this._rejectAll(err);
      });

      (child as unknown as NodeJS.EventEmitter).on('close', (code: number | null) => {
        this.log.info({ code }, 'MCP stdio process exited');
        this._rejectAll(new Error(`Process exited with code ${code}`));
        if (this._onClose) this._onClose(code);
      });
    });
  }

  private _processBuffer(): void {
    let newlineIdx: number;
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (!line) continue;

      const msg = parseJsonrpcResponse(line);
      if (!msg) continue;

      if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
        const pending = this.pendingRequests.get(msg.id)!;
        this.pendingRequests.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      } else if (msg.method) {
        const handler = this.notificationHandlers.get(msg.method);
        if (handler) handler(msg.params);
      }
    }
  }

  async send(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
    if (!this.process || this.process.killed) {
      throw new Error('Transport not connected');
    }

    const id = randomUUID();
    const message = jsonrpcRequest(method, params, id);

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`MCP request timed out: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });

      this.process!.stdin!.write(message + '\n');
    });
  }

  onNotification(method: string, handler: (params: Record<string, unknown> | undefined) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  private _rejectAll(err: Error): void {
    for (const [, { reject }] of this.pendingRequests) {
      reject(err);
    }
    this.pendingRequests.clear();
  }

  async close(): Promise<void> {
    if (this.process && !this.process.killed) {
      this.process.kill('SIGTERM');
      const proc = this.process;
      setTimeout(() => {
        if (proc && !proc.killed) {
          proc.kill('SIGKILL');
        }
      }, 5000);
    }
  }

  get connected(): boolean {
    return !!(this.process && !this.process.killed);
  }
}

/** @internal Exported for tests. */
export class SSETransport {
  private url: string;
  private headers: Record<string, string>;
  private sessionUrl: string | null = null;
  private pendingRequests = new Map<string, PendingRequest>();
  private notificationHandlers = new Map<string, (params: Record<string, unknown> | undefined) => void>();
  private _abortController: AbortController | null = null;
  private _connected = false;
  private log: AgwLogger;
  private endpointWaiter: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private failed = false;
  /** Called once when an open connection ends for any reason (code is always null). */
  _onClose: ((code: number | null) => void) | null = null;

  constructor(url: string, headers: Record<string, string>, log: AgwLogger) {
    this.url = url;
    this.headers = headers;
    this.log = log;
  }

  /** Opens the stream and resolves once the server has announced a valid session endpoint. */
  async connect(): Promise<void> {
    this.failed = false;
    this._abortController = new AbortController();
    const response = await fetch(this.url, {
      headers: { ...this.headers, Accept: 'text/event-stream' },
      signal: this._abortController.signal,
      redirect: 'error',
    });
    if (!response.ok) {
      throw new Error(`SSE connection failed: HTTP ${response.status}`);
    }

    this._connected = true;
    const endpointReady = new Promise<void>((resolve, reject) => { this.endpointWaiter = { resolve, reject }; });
    this._readStream(response.body!).catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP SSE server did not announce a session endpoint in time')), SSE_ENDPOINT_TIMEOUT_MS);
    });
    try {
      await Promise.race([endpointReady, timeout]);
      // A valid endpoint followed at once by an invalid one (same read) leaves the transport failed.
      if (!this._connected || !this.sessionUrl) throw new Error('MCP SSE connection closed before it was ready');
    } catch (e) {
      this.fail(e as Error);
      throw e;
    } finally {
      clearTimeout(timer);
      this.endpointWaiter = null;
    }
  }

  private async _readStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseParser();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || this.failed) break;
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (this.failed) break;
          this._handleEvent(event);
        }
      }
    } catch (err) {
      if ((err as Error).name !== 'AbortError') {
        this.log.error({ err: (err as Error).message }, 'SSE stream error');
      }
    } finally {
      this.fail(new Error('MCP SSE stream closed'));
    }
  }

  private _handleEvent(event: SseEvent): void {
    if (event.event === 'endpoint') {
      try {
        this.sessionUrl = resolveSessionEndpoint(this.url, event.data);
      } catch (e) {
        // Never log the announced URL: it can carry tokens in its query string.
        this.log.warn({ err: (e as Error).message }, 'Rejected MCP SSE session endpoint');
        this.fail(e as Error);
        return;
      }
      this.endpointWaiter?.resolve();
    } else if (event.event === 'message') {
      const msg = parseJsonrpcResponse(event.data);
      if (msg) this._handleMessage(msg);
    }
  }

  /** Tear the connection down (once) and reject everything waiting on it, in-flight POSTs included. */
  private fail(error: Error): void {
    if (this.failed) return;
    this.failed = true;
    this._connected = false;
    this.sessionUrl = null;
    this._abortController?.abort();
    this.endpointWaiter?.reject(error);
    for (const pending of this.pendingRequests.values()) pending.reject(error);
    this.pendingRequests.clear();
    this._onClose?.(null);
  }

  private _handleMessage(msg: JsonRpcResponse): void {
    if (msg.id !== undefined && this.pendingRequests.has(msg.id)) {
      const pending = this.pendingRequests.get(msg.id)!;
      this.pendingRequests.delete(msg.id);
      if (msg.error) {
        pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      } else {
        pending.resolve(msg.result);
      }
    } else if (msg.method) {
      const handler = this.notificationHandlers.get(msg.method);
      if (handler) handler(msg.params);
    }
  }

  async send(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
    // No fallback to the configured URL: requests only go to the validated session endpoint.
    const postUrl = this.sessionUrl;
    if (!this._connected || !postUrl) throw new Error('MCP SSE transport is not connected');

    const id = randomUUID();
    const body = jsonrpcRequest(method, params, id);

    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(new Error(`MCP request timed out: ${method} (${timeoutMs}ms)`));
      }, timeoutMs);

      this.pendingRequests.set(id, {
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });

      fetch(postUrl, {
        method: 'POST',
        headers: { ...this.headers, 'Content-Type': 'application/json' },
        body,
        redirect: 'error',
        signal: this._abortController?.signal,
      }).catch(err => {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        reject(err as Error);
      });
    });
  }

  onNotification(method: string, handler: (params: Record<string, unknown> | undefined) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  async close(): Promise<void> {
    this.fail(new Error('MCP SSE connection closed'));
  }

  get connected(): boolean {
    return this._connected;
  }
}

class StreamableHTTPTransport {
  private url: string;
  private headers: Record<string, string>;
  private sessionId: string | null = null;
  private notificationHandlers = new Map<string, (params: Record<string, unknown> | undefined) => void>();
  private _connected = false;
  private _abortController: AbortController | null = null;
  private _log: AgwLogger;
  private allowPrivate?: string[];

  constructor(url: string, headers: Record<string, string>, log: AgwLogger, allowPrivate?: string[]) {
    this.url = url;
    this.headers = headers;
    this._log = log;
    this.allowPrivate = allowPrivate;
  }

  async connect(): Promise<void> {
    const parsed = validateMcpUrl(this.url, this.allowPrivate);
    await validateResolvedMcpIP(parsed.hostname);
    this._abortController = new AbortController();
    this._connected = true;
  }

  async send(method: string, params: Record<string, unknown>, timeoutMs = 30000): Promise<unknown> {
    if (!this._connected) throw new Error('Transport not connected');

    const id = randomUUID();
    const body = jsonrpcRequest(method, params, id);
    const reqHeaders: Record<string, string> = {
      ...this.headers,
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (this.sessionId) reqHeaders['Mcp-Session-Id'] = this.sessionId;

    if (this._abortController?.signal.aborted) throw new Error('Transport closed');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    this._abortController?.signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: reqHeaders,
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      clearTimeout(timer);

      const newSessionId = response.headers.get('mcp-session-id');
      if (newSessionId) this.sessionId = newSessionId;

      if (!response.ok) {
        if (response.status === 404 && this.sessionId) {
          this.sessionId = null;
          throw new Error('MCP session expired — reinitialize required');
        }
        throw new Error(`MCP HTTP ${response.status}: ${await response.text().catch(() => '')}`);
      }

      const contentType = response.headers.get('content-type') || '';

      if (contentType.includes('text/event-stream')) {
        return this._readSSEResponse(response.body!, id);
      }

      this._abortController?.signal.removeEventListener('abort', onParentAbort);

      if (!contentType.includes('application/json')) {
        return undefined;
      }

      const json = await response.json() as JsonRpcResponse;
      if (json.error) throw new Error(json.error.message || JSON.stringify(json.error));
      return json.result;
    } catch (e: unknown) {
      clearTimeout(timer);
      this._abortController?.signal.removeEventListener('abort', onParentAbort);
      if ((e as Error).name === 'AbortError') {
        throw new Error(`MCP request timed out: ${method} (${timeoutMs}ms)`);
      }
      throw e;
    }
  }

  private async _readSSEResponse(body: ReadableStream<Uint8Array>, requestId: string): Promise<unknown> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    return new Promise<unknown>((resolve, reject) => {
      const done = (fn: (v: unknown) => void, val: unknown) => {
        reader.cancel().catch(() => {});
        fn(val);
      };
      const processStream = async () => {
        try {
          while (true) {
            const { done: streamDone, value } = await reader.read();
            if (streamDone) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            let eventData = '';
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                eventData += (eventData ? '\n' : '') + line.slice(6);
              } else if (line === '' && eventData) {
                const msg = parseJsonrpcResponse(eventData);
                eventData = '';
                if (!msg) continue;
                if (msg.id === requestId) {
                  if (msg.error) done(reject, new Error(msg.error.message || JSON.stringify(msg.error)));
                  else done(resolve, msg.result);
                  return;
                }
                if (msg.method) {
                  const handler = this.notificationHandlers.get(msg.method);
                  if (handler) handler(msg.params);
                }
              }
            }
          }
          done(reject, new Error('SSE stream ended without response'));
        } catch (err) {
          done(reject, err);
        }
      };
      processStream();
    });
  }

  onNotification(method: string, handler: (params: Record<string, unknown> | undefined) => void): void {
    this.notificationHandlers.set(method, handler);
  }

  async close(): Promise<void> {
    if (this.sessionId) {
      try {
        await fetch(this.url, {
          method: 'DELETE',
          headers: { ...this.headers, 'Mcp-Session-Id': this.sessionId },
          redirect: 'error',
        });
      } catch (err) { this._log.debug({ err: (err as Error).message }, 'MCP session termination failed (best-effort)'); }
    }
    if (this._abortController) this._abortController.abort();
    this._connected = false;
    this.sessionId = null;
  }

  get connected(): boolean {
    return this._connected;
  }
}

type Transport = StdioTransport | SSETransport | StreamableHTTPTransport;

export class MCPClient {
  readonly name: string;
  readonly config: MCPServerConfig;
  private transport: Transport | null = null;
  tools: MCPToolDefinition[] = [];
  serverInfo: Record<string, unknown> | null = null;
  _status: MCPServerStatusValue = 'disconnected';
  _error: string | null = null;
  _statusMessage: string | null = null;
  _connectedAt: number | null = null;
  private _onTransportCloseHandler: ((code: number | null) => void) | null = null;
  private log: AgwLogger;

  constructor(name: string, serverConfig: MCPServerConfig, log: AgwLogger = noopLogger) {
    this.name = name;
    this.config = serverConfig;
    this.log = log;
  }

  async connect(): Promise<void> {
    try {
      this._status = 'connecting';
      this._error = null;
      this._statusMessage = 'Starting process...';

      if (this.config.transport === 'streamable-http') {
        this.transport = new StreamableHTTPTransport(
          this.config.url!,
          this.config.headers || {},
          this.log,
        );
      } else if (this.config.transport === 'sse') {
        this.transport = new SSETransport(
          this.config.url!,
          this.config.headers || {},
          this.log,
        );
      } else {
        this.transport = new StdioTransport(
          this.config.command!,
          this.config.args || [],
          (this.config.env || {}) as Record<string, string>,
          this.log,
        );
      }

      await this.transport.connect();
      this._statusMessage = 'Handshaking...';

      const protocolVersion = this.config.transport === 'streamable-http' ? '2025-03-26' : '2024-11-05';
      const initResult = await this.transport.send('initialize', {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        clientInfo: {
          name: 'agentic-gateway',
          version: '0.3.0',
        },
      }) as { serverInfo?: Record<string, unknown> } | null;

      this.serverInfo = initResult?.serverInfo || {};
      this.log.info({ server: this.name, info: this.serverInfo }, 'MCP server initialized');

      if ((this.transport instanceof StdioTransport || this.transport instanceof StreamableHTTPTransport) && this.transport.connected) {
        void this.transport.send('notifications/initialized', {}, 5000).catch(err => {
          this.log.warn({ err: (err as Error).message, serverId: this.name }, 'Failed to send initialized notification');
        });
      }

      this._statusMessage = 'Discovering tools...';
      await this.refreshTools();

      if (this.transport instanceof StdioTransport || this.transport instanceof SSETransport) {
        const isSse = this.transport instanceof SSETransport;
        this.transport._onClose = (code) => {
          if (this._status === 'connected') {
            this._status = 'error';
            this._error = isSse ? 'Connection to the MCP server was lost' : `Process exited unexpectedly (code ${code})`;
            this._statusMessage = null;
            this.log.warn({ server: this.name, code }, 'MCP server connection ended unexpectedly');
          }
          if (this._onTransportCloseHandler) {
            this._onTransportCloseHandler(code);
          }
        };
        // It may have ended while tools were being listed, before the handler was set.
        if (!this.transport.connected) throw new Error('MCP server connection ended during setup');
      }

      this._status = 'connected';
      this._connectedAt = Date.now();
      this._statusMessage = `Connected with ${this.tools.length} tool${this.tools.length !== 1 ? 's' : ''}`;
      this.log.info({ server: this.name, tools: this.tools.length }, 'MCP server connected');
    } catch (err) {
      // Don't leave a half-open transport (SSE stream, child process) behind a failed handshake.
      const failed = this.transport;
      this.transport = null;
      await failed?.close().catch(() => {});
      this._status = 'error';
      this._error = (err as Error).message;
      this._statusMessage = null;
      this.log.error({ server: this.name, err: (err as Error).message }, 'MCP server connection failed');
      throw err;
    }
  }

  onTransportClose(handler: (code: number | null) => void): void {
    this._onTransportCloseHandler = handler;
  }

  async refreshTools(): Promise<MCPToolDefinition[]> {
    if (!this.transport) throw new Error('MCP client not connected');
    const result = await this.transport.send('tools/list', {}) as { tools?: Array<{ name: string; description?: string; inputSchema?: { type: string; properties: Record<string, unknown>; required?: string[] } }> } | null;
    this.tools = (result?.tools || []).map(tool => ({
      name: tool.name,
      description: tool.description || '',
      inputSchema: tool.inputSchema || { type: 'object', properties: {} },
      _mcpServer: this.name,
    }));
    return this.tools;
  }

  async callTool(toolName: string, args?: Record<string, unknown>): Promise<string | { error: string } | { content: MCPToolCallResult['content']; text: string }> {
    if (!this.transport) throw new Error('MCP client not connected');
    const result = await this.transport.send('tools/call', {
      name: toolName,
      arguments: args || {},
    }, 120000) as MCPToolCallResult | null;

    if (result?.isError) {
      const errorText = (result.content || [])
        .filter(c => c.type === 'text')
        .map(c => c.text || '')
        .join('\n');
      return { error: errorText || 'MCP tool returned an error' };
    }

    const textParts = (result?.content || [])
      .filter(c => c.type === 'text')
      .map(c => c.text || '');

    return textParts.length === 1
      ? textParts[0]
      : { content: result?.content || [], text: textParts.join('\n') };
  }

  async disconnect(): Promise<void> {
    this._status = 'disconnected';
    if (this.transport) {
      await this.transport.close();
      this.transport = null;
    }
    this.tools = [];
  }

  get status(): MCPServerStatus {
    return {
      name: this.name,
      status: this._status,
      error: this._error,
      statusMessage: this._statusMessage,
      serverInfo: this.serverInfo || undefined,
      toolCount: this.tools.length,
      tools: this.tools.map(t => t.name),
      connectedAt: this._connectedAt,
      transport: (this.config.transport || 'stdio') as MCPTransportType,
    };
  }
}
