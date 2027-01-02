/**
 * Chat store — manages messages and streaming state.
 * Integrates with the WebSocket for real-time updates.
 */

import * as ws from '$lib/ws';
import type { DisplayAttachment } from '@agw/types';
import { toHistoryMessages } from '$lib/chat-history';
import { getAccountEpoch, getAccountId, onAccountReset, readSessionKey, saveSessionKey } from '$lib/account';
import {
  CHAT_HISTORY_LIMIT,
  CHAT_MODEL_CHANGED_CODE,
  CHAT_NOT_CONNECTED_MESSAGE,
  CHAT_OPENING_MESSAGE,
  CHAT_READ_ONLY_MESSAGE,
  DEFAULT_SESSION_KEY,
  FILE_REJECTION_MESSAGES,
  HISTORY_LOAD_FAILED_MESSAGE,
} from '$lib/constants';
import {
  acceptsHistory,
  acceptsRunEvent,
  applySelectError,
  applySelected,
  beginSelection,
  canSend,
  reselect,
  type Selection,
} from '$lib/chat-selection';
import { SendTracker, type SentDraft } from '$lib/chat-sends';
import type { ComposerLimits } from '$lib/attachments';
import { getSession } from '$lib/api';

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
let _selection: Selection = $state(beginSelection(DEFAULT_SESSION_KEY, null));
let _connected: boolean = $state(false);
let _error: string | null = $state(null);
let _thinkingLabel: string | null = $state(null);
let _currentRunId: string | null = $state(null);
let _historyFailed: boolean = $state(false);
/** Bumped whenever the send tracker changes, so views re-read it. */
let _sendsVersion: number = $state(0);
let _limits: ComposerLimits | null = $state(null);
let _msgCounter = 0;
/** The account's saved chat is restored on the first mount after sign-in only. */
let _restored = false;
/** Id of the one history read whose answer the view still wants. */
let _historyId: string | null = null;
let _historyCounter = 0;
/** Messages in flight and the runs answering them, across all of this account's chats. */
const _sends = new SendTracker();
let _clientMsgCounter = 0;
/**
 * Own conversations whose shown messages may be out of date: a reply ended
 * while another view was open, or a pending message's bubble was dropped by
 * a switch. Reloaded once that chat is confirmed open and nothing is in
 * flight there. The session to read always comes from the server's
 * confirmation, never from an earlier turn's report.
 */
const _staleChats = new Set<string>();

export type { SentDraft };

function sendsChanged(): void {
  _sendsVersion += 1;
}

/** A message sent in the open chat still waits for the server's answer. */
function isSendingHere(): boolean {
  void _sendsVersion;
  return _sends.isSending(_selection.sessionKey);
}

export function getMessages(): ChatMessage[] { return _messages; }
export function getIsStreaming(): boolean { return _isStreaming; }
export function getCurrentSessionKey(): string { return _selection.sessionKey; }
export function getCurrentSessionId(): string | null { return _selection.sessionId; }
export function getSelection(): Selection { return _selection; }
export function getIsConnected(): boolean { return _connected; }
export function getCanSend(): boolean { return canSend(_selection, _connected, _isStreaming || isSendingHere()) && !modelChangePending(); }
/** The composer is locked: a reply is running or a message awaits its answer. */
export function getIsBusy(): boolean { return _isStreaming || isSendingHere(); }
/** The open chat's history could not be loaded; sending stays off until it is. */
export function getHistoryFailed(): boolean { return _historyFailed; }
/** Per-message limits the server announced at sign-in. */
export function getChatLimits(): ComposerLimits | null { return _limits; }
/** A refused or undelivered message of the open chat, once, for the composer to restore. */
export function takeRestoredDraft(): SentDraft | null {
  if (!ownsOpenChat()) return null;
  const draft = _sends.takeDraft(_selection.sessionKey);
  if (draft) sendsChanged();
  return draft;
}
export function getHasRestoredDraft(): boolean {
  void _sendsVersion;
  return ownsOpenChat() && _sends.hasDraft(_selection.sessionKey);
}

/** The open view is confirmed as the account's own writable chat. */
function ownsOpenChat(): boolean {
  return _selection.status === 'ready' && _selection.writable;
}

/**
 * Key of the own writable chat the composer belongs to: set when the server
 * confirms it, kept while the same chat is re-confirmed after a reconnect,
 * cleared when the view moves to another conversation.
 */
let _composerOwner: string | null = null;

/** Reads and empties the page composer; set by the chat page while mounted. */
let _takeComposer: (() => SentDraft | null) | null = null;

export function setComposerSource(take: (() => SentDraft | null) | null): void {
  _takeComposer = take;
}

/** What the model picker tells the chat: the model it shows, and whether a change is in flight. */
export interface ModelHooks {
  /**
   * Model shown for the chat (`auto` for none) and the session it was shown
   * for, or null when the picker has no state for it.
   */
  shownModel(sessionKey: string): { model: string; sessionId: string | null } | null;
  /** The open chat's model is being read or changed: sending waits for it. */
  changePending(): boolean;
}

let _modelHooks: ModelHooks | null = null;

export function setModelHooks(hooks: ModelHooks | null): void {
  _modelHooks = hooks;
}

function modelChangePending(): boolean {
  return _modelHooks?.changePending() ?? false;
}

/**
 * Park composer contents with the chat being left, so they never follow
 * the user into another conversation. Only the account's own chats keep them.
 */
function parkComposer(next: Selection): void {
  // Reselecting the same conversation (reconnect) keeps the composer as is.
  if (next.sessionKey === _selection.sessionKey && next.sessionId === _selection.sessionId) return;
  const owner = _composerOwner;
  _composerOwner = null;
  if (!_takeComposer) return;
  const draft = _takeComposer();
  // Drafts belong to the account's own writable chat last confirmed here
  // (even if a reconnect is re-confirming it); anything typed in another
  // view (read-only, never confirmed, failed) can't be sent there and is dropped.
  if (!draft || owner === null) return;
  _sends.park(owner, draft);
  sendsChanged();
}
export function getError(): string | null { return _error; }
export function getThinkingLabel(): string | null { return _thinkingLabel; }

function sendSelect(): void {
  const written = ws.send({
    type: 'chat.select',
    selectionId: _selection.id,
    sessionKey: _selection.sessionKey,
    ...(_selection.sessionId ? { sessionId: _selection.sessionId } : {}),
  });
  if (!written) {
    _selection = { ..._selection, status: 'failed', writable: false };
    _error = CHAT_NOT_CONNECTED_MESSAGE;
  }
}

/**
 * Show another conversation: the account's own chat by key, or a stored
 * session by id. The view can send once the server confirms the switch.
 * Switching never cancels a reply still running in the chat left behind.
 */
export function selectChat(sessionKey: string, sessionId: string | null = null): void {
  openSelection(beginSelection(sessionKey, sessionId));
}

function openSelection(selection: Selection): void {
  parkComposer(selection);
  // A message here still pending, or acknowledged but perhaps not stored yet,
  // can't be shown from a snapshot read now: reload once it settles.
  const key = selection.sessionKey;
  if (_sends.isSending(key) || _sends.runFor(key) !== null) _staleChats.add(key);
  _selection = selection;
  _messages = [];
  clearRunState();
  _error = null;
  _historyFailed = false;
  _historyId = null;
  if (_connected) sendSelect();
  if (selection.sessionId) void loadStoredHistory(selection.sessionId);
}

/** Try again after a failure: reselect if the switch failed, else reread. */
export function retryOpenChat(): void {
  _error = null;
  if (_selection.status === 'failed') {
    openSelection(reselect(_selection));
    return;
  }
  _historyFailed = false;
  refreshOpenChat();
}

/** Follow a reply still running in the conversation just reopened. */
function resumeRun(): void {
  const runId = _sends.runFor(_selection.sessionKey);
  if (!runId) return;
  _currentRunId = runId;
  _isStreaming = true;
  _thinkingLabel = 'Thinking...';
}

/** Server-side runs end with their socket; undelivered drafts go back to their chats. */
function forgetRuns(): void {
  const lost = _sends.connectionLost();
  const bubbles = new Set(lost.map((send) => send.bubbleId));
  if (bubbles.size) _messages = _messages.filter((m) => !bubbles.has(m.id));
  sendsChanged();
}

/** Start a fresh conversation. */
export function newChat(): void {
  selectChat(`chat-${Date.now().toString(36)}`);
}

/** Reload what is shown for the open conversation. */
function refreshOpenChat(): void {
  // Sending waits for the new read, so a failed reload can't leave it on.
  _selection = { ..._selection, historyLoaded: false };
  if (_selection.sessionId) void loadStoredHistory(_selection.sessionId);
  else requestSocketHistory();
}

function nextHistoryId(): string {
  _historyCounter += 1;
  _historyId = `h-${_historyCounter}`;
  return _historyId;
}

/** The open chat's messages are on screen: it may now send. */
function markHistoryLoaded(selectionId: string): void {
  if (_selection.id === selectionId) _selection = { ..._selection, historyLoaded: true };
  _historyFailed = false;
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
  _connected = false;
  _restored = false;
  _historyFailed = false;
  _historyId = null;
  _sends.clear();
  _staleChats.clear();
  _composerOwner = null;
  sendsChanged();
  _selection = beginSelection(DEFAULT_SESSION_KEY, null);
}

onAccountReset(() => {
  destroyChatListeners();
  resetChatState();
});

function requestSocketHistory(): void {
  const written = ws.send({
    type: 'chat.history',
    historyId: nextHistoryId(),
    sessionKey: _selection.sessionKey,
    ...(_selection.sessionId ? { sessionId: _selection.sessionId } : {}),
    limit: CHAT_HISTORY_LIMIT,
  });
  if (!written) markHistoryFailed();
}

function markHistoryFailed(): void {
  _historyId = null;
  _historyFailed = true;
  _error = HISTORY_LOAD_FAILED_MESSAGE;
}

export function clearError(): void {
  _error = null;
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
  _connected = ws.getConnectionState();
  if (!_restored) {
    _restored = true;
    selectChat(readSessionKey(browserStorage(), getAccountId()));
  } else if (_connected && !_isStreaming && !isSendingHere()) {
    // Returning to the page on a live socket: reload unless a reply is still
    // streaming in or a sent message awaits its answer; the listeners kept
    // following both while away, and a read now could drop the prompt.
    refreshOpenChat();
  }

  _unsubscribers.push(...selectionListeners());

  _unsubscribers.push(
    ws.on('chat.ack', (msg) => {
      const send = _sends.acknowledge(msg.clientMsgId, msg.runId);
      if (!send) return;
      sendsChanged();
      if (!acceptsRunEvent(_selection, _currentRunId, true, msg)) return;
      _isStreaming = true;
      _currentRunId = (msg.runId as string) ?? null;
      _error = null;
      _thinkingLabel = 'Thinking...';
    })
  );

  _unsubscribers.push(
    ws.on('chat.thinking', (msg) => {
      if (!acceptsRunEvent(_selection, _currentRunId, false, msg)) return;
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
      if (!acceptsRunEvent(_selection, _currentRunId, false, msg)) return;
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
      if (!acceptsRunEvent(_selection, _currentRunId, false, msg)) return;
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
      const endedKey = endRun(msg);
      if (!acceptsRunEvent(_selection, _currentRunId, false, msg)) {
        // Finished while its chat was not shown (or was still reopening):
        // whatever was read meanwhile may predate the reply.
        if (endedKey !== null) {
          _staleChats.add(endedKey);
          reloadIfStale();
        }
        return;
      }
      const wasStale = _staleChats.delete(_selection.sessionKey);
      const rolledOver = adoptSessionId(msg.sessionId);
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
      // A replaced session, or a read started before this reply, is reloaded
      // so the transcript and its delete targets match what is stored.
      if (rolledOver || wasStale || _historyId !== null) refreshOpenChat();
    })
  );

  _unsubscribers.push(
    ws.on('chat.error', (msg) => {
      // Accepted, then refused before any model call (the chat's model changed):
      // the message goes back to its chat so it can be sent again.
      if (msg.code === CHAT_MODEL_CHANGED_CODE && typeof msg.runId === 'string') {
        const wasCurrent = msg.runId === _currentRunId;
        const returned = _sends.returnAccepted(msg.runId);
        sendsChanged();
        if (returned) _messages = _messages.filter((m) => m.id !== returned.bubbleId);
        if (wasCurrent) { clearRunState(); _error = String(msg.message ?? ''); }
        reloadIfStale();
        return;
      }
      if (typeof msg.runId === 'string' && msg.runId !== _currentRunId) {
        const key = endRun(msg);
        if (key !== null) _staleChats.add(key);
        return;
      }
      // A refused send: take back its bubble; its draft waits for its chat.
      const refused = _sends.refuse(msg.clientMsgId, parseRejected(msg.rejected));
      if (refused) {
        sendsChanged();
        _messages = _messages.filter((m) => m.id !== refused.bubbleId);
        if (refused.sessionKey === _selection.sessionKey && ownsOpenChat()) _error = String(msg.message ?? '');
        reloadIfStale(); // nothing in flight here any more
        return;
      }
      endRun(msg);
      if (typeof msg.runId !== 'string' || msg.runId !== _currentRunId) return;
      if (!acceptsRunEvent(_selection, _currentRunId, false, msg)) return;
      _error = msg.message as string;
      clearRunState();
      reloadIfStale();
    })
  );

  _unsubscribers.push(
    // A control command (typed /stop) answered at once: no run, no stored reply.
    ws.on('chat.control', (msg) => {
      const settled = _sends.settle(msg.clientMsgId);
      if (!settled) return;
      sendsChanged();
      if (settled.sessionKey !== _selection.sessionKey || !ownsOpenChat()) return;
      _messages = [..._messages, {
        id: `msg-${++_msgCounter}`, role: 'assistant', content: String(msg.text ?? ''), timestamp: Date.now(),
      }];
    })
  );

  _unsubscribers.push(
    ws.on('chat.history.result', (msg) => {
      if (!acceptsHistory(_selection, _historyId, msg)) return;
      // A failed read, or a stored chat that is gone, is not an empty chat.
      if (msg.failed === true || (msg.found === false && _selection.sessionId !== null)) {
        markHistoryFailed();
        return;
      }
      _historyId = null;
      markHistoryLoaded(_selection.id);
      const messages = msg.messages as Array<{ role: string; content: string; metadata?: string }>;
      _messages = toHistoryMessages(messages, () => `msg-${++_msgCounter}`);
    })
  );
}

/** Socket events that drive the open conversation's selection and connection state. */
function selectionListeners(): Array<() => void> {
  return [
    // Each sign-in is a new socket: the server cancelled any run of the old one
    // when it closed. Select the open conversation again on it.
    ws.on('auth.ok', (msg) => {
      _connected = true;
      _limits = parseLimits(msg.limits);
      forgetRuns();
      openSelection(reselect(_selection));
    }),
    ws.on('connection.lost', () => {
      _connected = false;
      clearRunState();
      forgetRuns();
    }),
    ws.on('chat.selected', (msg) => {
      const next = applySelected(_selection, msg);
      if (!next) return;
      _selection = next;
      // Reconfirmed as read-only (e.g. replaced while offline): the draft
      // typed for the own chat goes back to it instead of staying here.
      if (!next.writable && _composerOwner !== null && _takeComposer) {
        const draft = _takeComposer();
        if (draft) { _sends.park(_composerOwner, draft); sendsChanged(); }
      }
      _composerOwner = next.writable ? next.sessionKey : null;
      if (!next.writable) return;
      saveSessionKey(browserStorage(), getAccountId(), next.sessionKey);
      resumeRun();
      // Reload now if stale (deferred while a message or reply is in flight).
      if (reloadIfStale()) return;
      // Own chat by key with stored messages: load them (REST covers by-id views).
      if (!next.historyLoaded && _historyId === null) requestSocketHistory();
    }),
    ws.on('chat.select.error', (msg) => {
      const next = applySelectError(_selection, msg);
      if (!next) return;
      _selection = next;
      _error = String(msg.message ?? HISTORY_LOAD_FAILED_MESSAGE);
      // A REST read finishing later must not make this view look ready.
      _historyId = null;
    }),
    // Refusals outside a run (rate limit, rejected input) come as plain errors.
    ws.on('error', (msg) => {
      _error = String(msg.message ?? msg.error ?? HISTORY_LOAD_FAILED_MESSAGE);
    }),
  ];
}

/**
 * Reload the open chat if it went stale while it was not shown. Waits while
 * a message or reply is in flight there: its end reloads instead, so a read
 * can't miss a prompt the server has not stored yet. Returns whether it reloaded.
 */
function reloadIfStale(): boolean {
  if (!ownsOpenChat() || !_staleChats.has(_selection.sessionKey)) return false;
  if (_isStreaming || isSendingHere()) return false;
  _staleChats.delete(_selection.sessionKey);
  refreshOpenChat();
  return true;
}

/** The server's per-message limits, or null if it sent none (older server). */
function parseLimits(raw: unknown): ComposerLimits | null {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null;
  if (!r || typeof r.textMaxChars !== 'number' || typeof r.attachmentsMax !== 'number') return null;
  const optional = (v: unknown) => (typeof v === 'number' ? v : undefined);
  return {
    textMaxChars: r.textMaxChars,
    attachmentsMax: r.attachmentsMax,
    imagesMax: optional(r.imagesMax),
    imageMaxBytes: optional(r.imageMaxBytes),
    imageBytesTotalMax: optional(r.imageBytesTotalMax),
  };
}

/** Files a refusal named as unusable, with a reason the user can act on. */
function parseRejected(raw: unknown): Array<{ index: number; reason: string }> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((r): r is { index: number; reason: string } => typeof r?.index === 'number' && typeof r?.reason === 'string')
    .map((r) => ({ index: r.index, reason: FILE_REJECTION_MESSAGES[r.reason] ?? FILE_REJECTION_MESSAGES.unavailable! }));
}

/** Bookkeeping for a run that finished or failed, whichever chat is open. */
function endRun(msg: Record<string, unknown>): string | null {
  const key = _sends.endRun(msg.runId);
  if (key !== null) sendsChanged();
  return key;
}

/**
 * Take the session id a finished turn reports. A new chat just gains its
 * first id; a different id means the stored session was replaced, and the
 * caller reloads. Returns whether it was replaced.
 */
function adoptSessionId(sessionId: unknown): boolean {
  if (typeof sessionId !== 'string' || sessionId === _selection.sessionId) return false;
  const replaced = _selection.sessionId !== null;
  _selection = { ..._selection, sessionId };
  return replaced;
}

/** Load a stored session over REST, unless the view moved on meanwhile. */
async function loadStoredHistory(sessionId: string): Promise<void> {
  const epoch = getAccountEpoch();
  const selectionId = _selection.id;
  const readId = nextHistoryId();
  // Dropped if the account, the open chat or a newer read/send moved on.
  const stillOpen = () => epoch === getAccountEpoch() && _selection.id === selectionId && _historyId === readId;
  try {
    const data = await getSession(sessionId);
    if (!stillOpen()) return;
    _historyId = null;
    markHistoryLoaded(selectionId);
    _messages = toHistoryMessages(data.messages || [], () => `msg-${++_msgCounter}`, { sessionId });
  } catch {
    // A failed read is not an empty chat: say so instead of showing nothing.
    if (stillOpen()) markHistoryFailed();
  }
}

export function destroyChatListeners(): void {
  _unsubscribers.forEach((u) => u());
  _unsubscribers = [];
}

/** Cancel the in-flight agent run (#181). The server stops at the next
 * round/tool boundary and aborts the LLM request, then sends chat.done. */
export function stopGeneration(): void {
  // Only a known run: a stop without a run id would cancel every chat on the socket.
  if (!_isStreaming || !_currentRunId) return;
  ws.send({ type: 'chat.stop', runId: _currentRunId });
  _thinkingLabel = 'Stopping...';
}

/** Why the view can't send right now, or null when it can. */
function sendBlockReason(): string | null {
  if (!_connected) return CHAT_NOT_CONNECTED_MESSAGE;
  if (_selection.status === 'ready' && !_selection.writable) return CHAT_READ_ONLY_MESSAGE;
  if (_selection.status !== 'ready') return CHAT_OPENING_MESSAGE;
  return null;
}

/**
 * Send a message to the open conversation. Returns false, keeping the
 * caller's draft, when the view can't send yet (offline, still opening the
 * chat, read-only or a reply still running).
 */
export function sendMessage(
  text: string,
  files?: Array<{ path: string; name: string }>,
  fileMeta?: Array<{ size?: number; isImage?: boolean }>,
): boolean {
  if (!canSend(_selection, _connected, _isStreaming || isSendingHere())) {
    _error = sendBlockReason() ?? _error;
    return false;
  }
  // A model change still in flight: the message would race it.
  if (modelChangePending()) return false;
  // Build display text with file references
  const fileLine = files?.length ? files.map((f) => `[${f.name}]`).join(' ') : '';
  const displayText = [fileLine, text].filter(Boolean).join('\n');

  const clientMsgId = `m-${Date.now().toString(36)}-${++_clientMsgCounter}`;
  const shownModel = _modelHooks?.shownModel(_selection.sessionKey) ?? null;
  const written = ws.send({
    type: 'chat.send',
    clientMsgId,
    text,
    sessionKey: _selection.sessionKey,
    ...(files?.length ? { files } : {}),
    ...(shownModel ? { model: shownModel.model, modelSessionId: shownModel.sessionId } : {}),
  });
  if (!written) {
    _error = CHAT_NOT_CONNECTED_MESSAGE;
    return false;
  }

  // Shown right away; taken back if the server refuses it.
  const bubbleId = `msg-${++_msgCounter}`;
  _messages = [..._messages, { id: bubbleId, role: 'user', content: displayText, timestamp: Date.now() }];
  _sends.start({
    clientMsgId,
    sessionKey: _selection.sessionKey,
    bubbleId,
    draft: { text, ...(files?.length ? { files } : {}), ...(fileMeta?.length ? { fileMeta } : {}) },
  });
  sendsChanged();
  _historyId = null; // a history snapshot requested earlier would drop this message
  return true;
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
  const selectionId = _selection.id;
  // Read-only or still-opening views never edit stored history, and only
  // messages of the session now open may be cut.
  if (!canSend(_selection, _connected, _isStreaming || isSendingHere())) return;
  if (msg.sessionId && msg.sessionId !== _selection.sessionId) return;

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
  // The list may belong to another account or chat by now; don't cut it by our index.
  if (epoch !== getAccountEpoch() || selectionId !== _selection.id) return;

  // Remove from UI (this message and everything after it)
  _messages = _messages.slice(0, idx);
}
