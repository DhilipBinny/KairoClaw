/**
 * Chat store — manages messages and streaming state.
 * Integrates with the WebSocket for real-time updates.
 */

import * as ws from '$lib/ws';
import { getAccountEpoch, getAccountId, onAccountReset, readSessionKey, saveSessionKey } from '$lib/account';
import { CHAT_HISTORY_LIMIT, DEFAULT_SESSION_KEY } from '$lib/constants';
import { acknowledgeSend, errorAfterAck, newClientMsgId, refuseSend } from '$lib/chat-send';
import type { DisplayAttachment } from '@agw/types';
import { toHistoryMessages } from '$lib/chat-history';

export type MediaAttachment = DisplayAttachment;

export interface ToolCall {
  name: string;
  status: 'running' | 'done';
  args?: string[];
  preview?: string;
}

export interface ChatMessage {
  id: string;
  dbId?: number;       // Database message ID for delete API
  sessionId?: string;  // Session ID for delete API
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: number;
  toolCalls?: ToolCall[];
  isStreaming?: boolean;
  /** Correlation id while the server has not yet answered this send. */
  clientMsgId?: string;
  /** Accumulated thinking / chain-of-thought text. */
  thinkingContent?: string;
  /** Whether the model is currently in the thinking phase. */
  isThinking?: boolean;
  /** Media attachments (screenshots, images, etc.) */
  media?: MediaAttachment[];
  /** Model used for this response (for model indicator display). */
  model?: string;
  /** Resolved short model name sent from server (e.g. 'haiku', 'gpt-4o'). */
  modelShortName?: string;
}

function browserStorage(): Storage | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined;
}

// Module-level reactive state
let _messages: ChatMessage[] = $state([]);
let _isStreaming: boolean = $state(false);
let _currentSessionKey: string = $state(DEFAULT_SESSION_KEY);
let _error: string | null = $state(null);
/** Whether the current error is a send refusal, which outlives later acknowledgements. */
let _errorFromRefusal = false;
let _thinkingLabel: string | null = $state(null);
let _currentSessionId: string | null = $state(null);
let _currentRunId: string | null = $state(null);
let _msgCounter = 0;

export function getMessages(): ChatMessage[] { return _messages; }
export function getIsStreaming(): boolean { return _isStreaming; }
export function getCurrentSessionKey(): string { return _currentSessionKey; }
export function getError(): string | null { return _error; }
export function getThinkingLabel(): string | null { return _thinkingLabel; }

export function setSessionKey(key: string): void {
  _currentSessionKey = key;
  _messages = [];
  _error = null;
  _errorFromRefusal = false;
  saveSessionKey(browserStorage(), getAccountId(), key);
}

function clearRunState(): void {
  _isStreaming = false;
  _currentRunId = null;
  _thinkingLabel = null;
}

/** Forget everything shown for the previous account. */
function resetChatState(): void {
  _messages = [];
  clearRunState();
  _error = null;
  _errorFromRefusal = false;
  _currentSessionId = null;
  _currentSessionKey = DEFAULT_SESSION_KEY;
}

onAccountReset(() => {
  destroyChatListeners();
  resetChatState();
});

function requestSocketHistory(): void {
  ws.send({ type: 'chat.history', sessionKey: _currentSessionKey, limit: CHAT_HISTORY_LIMIT });
}

export function clearError(): void {
  _error = null;
  _errorFromRefusal = false;
}

let _unsubscribers: Array<() => void> = [];

/**
 * Subscribe the chat to the socket. Listeners stay registered while the user
 * visits other pages, so a reply finishing meanwhile is not missed; calling
 * this again (page remount) replaces them and reloads the open chat unless a
 * reply is still streaming.
 */
export function initChatListeners(): void {
  // Clean up any existing listeners
  _unsubscribers.forEach((u) => u());
  _unsubscribers = [];
  _currentSessionKey = readSessionKey(browserStorage(), getAccountId());

  // Each sign-in is a new socket: the server cancelled any run of the old one
  // when it closed, so clear run state and load the chat as stored.
  _unsubscribers.push(ws.on('auth.ok', () => {
    clearRunState();
    requestSocketHistory();
  }));
  // Returning to the page on a live socket: reload unless a reply is still
  // streaming in, which the listeners kept following while away.
  if (ws.getConnectionState() && !_isStreaming) requestSocketHistory();

  _unsubscribers.push(
    ws.on('chat.ack', (_msg) => {
      _isStreaming = true;
      _currentRunId = (_msg.runId as string) ?? null;
      _messages = acknowledgeSend(_messages, _msg);
      _error = errorAfterAck(_error, _errorFromRefusal);
      _thinkingLabel = 'Thinking...';
    })
  );

  _unsubscribers.push(
    ws.on('chat.thinking', (msg) => {
      const text = msg.text as string;
      const lastMsg = _messages[_messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant' && lastMsg.isStreaming) {
        _messages = _messages.map((m, i) =>
          i === _messages.length - 1
            ? { ...m, thinkingContent: (m.thinkingContent || '') + text, isThinking: true }
            : m
        );
      } else {
        _messages = [..._messages, {
          id: `msg-${++_msgCounter}`,
          role: 'assistant',
          content: '',
          thinkingContent: text,
          timestamp: Date.now(),
          isStreaming: true,
          isThinking: true,
          toolCalls: [],
        }];
      }
      _thinkingLabel = 'Thinking...';
    })
  );

  _unsubscribers.push(
    ws.on('chat.delta', (msg) => {
      _thinkingLabel = null;
      const text = msg.text as string;
      const lastMsg = _messages[_messages.length - 1];
      if (lastMsg && lastMsg.role === 'assistant' && lastMsg.isStreaming) {
        // Update in-place for reactivity — also mark thinking as done
        _messages = _messages.map((m, i) =>
          i === _messages.length - 1
            ? { ...m, content: m.content + text, isThinking: false }
            : m
        );
      } else {
        // Start a new assistant message
        _messages = [..._messages, {
          id: `msg-${++_msgCounter}`,
          role: 'assistant',
          content: text,
          timestamp: Date.now(),
          isStreaming: true,
          toolCalls: [],
        }];
      }
    })
  );

  _unsubscribers.push(
    ws.on('chat.tool', (msg) => {
      const name = msg.name as string;
      const status = msg.status as string;
      const lastMsg = _messages[_messages.length - 1];

      if (status === 'start') {
        // Extract a friendly name for the thinking label
        const parts = name.replace(/^mcp__/, '').split('__');
        const friendlyName = parts[parts.length - 1] || name;
        _thinkingLabel = `Using ${friendlyName}...`;
      }

      if (lastMsg && lastMsg.role === 'assistant') {
        const toolCalls = [...(lastMsg.toolCalls || [])];

        if (status === 'start') {
          toolCalls.push({
            name,
            status: 'running',
            args: msg.args as string[],
          });
        } else if (status === 'end') {
          const idx = toolCalls.findIndex((t) => t.name === name && t.status === 'running');
          if (idx >= 0) {
            toolCalls[idx] = { ...toolCalls[idx], status: 'done', preview: msg.preview as string };
          }
        }

        _messages = _messages.map((m, i) =>
          i === _messages.length - 1
            ? { ...m, toolCalls }
            : m
        );
      }
    })
  );

  _unsubscribers.push(
    ws.on('chat.done', (msg) => {
      _isStreaming = false;
      _currentRunId = null;
      _thinkingLabel = null;
      const text = msg.text as string;
      const media = Array.isArray(msg.media) ? msg.media as MediaAttachment[] : undefined;
      const model = msg.model as string | undefined;
      const modelShortName = msg.modelShortName as string | undefined;
      const lastMsg = _messages[_messages.length - 1];

      if (lastMsg && lastMsg.role === 'assistant' && lastMsg.isStreaming) {
        _messages = _messages.map((m, i) =>
          i === _messages.length - 1
            ? { ...m, content: text || m.content, isStreaming: false, ...(media?.length ? { media } : {}), ...(model ? { model } : {}), ...(modelShortName ? { modelShortName } : {}) }
            : m
        );
      } else if (text || media?.length) {
        _messages = [..._messages, {
          id: `msg-${++_msgCounter}`,
          role: 'assistant',
          content: text || '',
          timestamp: Date.now(),
          isStreaming: false,
          ...(media?.length ? { media } : {}),
          ...(model ? { model } : {}),
        }];
      }
    })
  );

  _unsubscribers.push(
    ws.on('chat.error', (msg) => {
      _isStreaming = false;
      _currentRunId = null;
      _thinkingLabel = null;
      _error = msg.message as string;
      _errorFromRefusal = false;
    })
  );

  // A refusal before any run answers one send by its clientMsgId; unrelated
  // error frames and other sends' runs are left untouched.
  _unsubscribers.push(
    ws.on('error', (msg) => {
      const refused = refuseSend(_messages, msg);
      if (!refused) return;
      _messages = refused.messages;
      _error = refused.error;
      _errorFromRefusal = true;
    })
  );

  _unsubscribers.push(
    ws.on('chat.history.result', (msg) => {
      const messages = msg.messages as Array<{ role: string; content: string; metadata?: string }>;
      _messages = toHistoryMessages(messages, () => `msg-${++_msgCounter}`);
    })
  );
}

export function destroyChatListeners(): void {
  _unsubscribers.forEach((u) => u());
  _unsubscribers = [];
}

/** Cancel the in-flight agent run (#181). The server stops at the next
 * round/tool boundary and aborts the LLM request, then sends chat.done. */
export function stopGeneration(): void {
  if (!_isStreaming) return;
  ws.send({ type: 'chat.stop', ...(_currentRunId ? { runId: _currentRunId } : {}) });
  _thinkingLabel = 'Stopping...';
}

export function sendMessage(text: string, files?: Array<{ path: string; name: string }>): void {
  // Build display text with file references
  const displayText = files?.length
    ? `${files.map(f => `[${f.name}]`).join(' ')}\n${text}`
    : text;

  _error = null;
  _errorFromRefusal = false;

  // Add user message
  const clientMsgId = newClientMsgId();
  _messages = [..._messages, {
    id: `msg-${++_msgCounter}`,
    clientMsgId,
    role: 'user',
    content: displayText,
    timestamp: Date.now(),
  }];

  // Send via WebSocket
  ws.send({
    type: 'chat.send',
    text,
    sessionKey: _currentSessionKey,
    clientMsgId,
    ...(files?.length ? { files } : {}),
  });
}

/** Load history via REST API (called when switching sessions) */
export async function loadHistory(sessionId?: string): Promise<void> {
  const epoch = getAccountEpoch();
  if (sessionId) {
    _currentSessionId = sessionId;
    // Update session key to match the loaded session
    try {
      const { getSessions } = await import('$lib/stores/sessions.svelte');
      if (epoch !== getAccountEpoch()) return;
      const session = getSessions().find((s) => s.id === sessionId);
      if (session) {
        const { sessionKeyFromChatId } = await import('$lib/session-key');
        if (epoch !== getAccountEpoch()) return;
        _currentSessionKey = session.chatId ? sessionKeyFromChatId(session.chatId) : `session-${sessionId}`;
      } else {
        _currentSessionKey = `session-${sessionId}`;
      }
    } catch {
      if (epoch !== getAccountEpoch()) return;
      _currentSessionKey = `session-${sessionId}`;
    }
    // Load via REST API
    try {
      const { loadSessionMessages } = await import('$lib/stores/sessions.svelte');
      const messages = await loadSessionMessages(sessionId);
      if (epoch !== getAccountEpoch()) return;
      _messages = toHistoryMessages(messages, () => `msg-${++_msgCounter}`, { sessionId });
    } catch (e) {
      if (epoch === getAccountEpoch()) console.error('Failed to load history:', e);
    }
  } else {
    // Try via WebSocket as fallback
    requestSocketHistory();
  }
}

export function clearMessages(): void {
  _messages = [];
}

/** Remove a message by ID (also removes subsequent messages to keep context clean) */
export async function removeMessage(id: string): Promise<void> {
  const idx = _messages.findIndex((m) => m.id === id);
  if (idx < 0) return;

  const msg = _messages[idx];
  const epoch = getAccountEpoch();

  // Delete from database if we have the DB ID
  if (msg.dbId && msg.sessionId) {
    try {
      const { deleteMessage } = await import('$lib/api');
      if (epoch !== getAccountEpoch()) return;
      await deleteMessage(msg.sessionId, String(msg.dbId));
    } catch (e) {
      console.error('Failed to delete message from DB:', e);
    }
  }
  // The list may belong to another account by now; don't cut it by our index.
  if (epoch !== getAccountEpoch()) return;

  // Remove from UI (this message and everything after it)
  _messages = _messages.slice(0, idx);
}
