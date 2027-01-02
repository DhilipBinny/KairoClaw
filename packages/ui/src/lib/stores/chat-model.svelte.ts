/**
 * Model picker for the open chat. State is read for one confirmed writable
 * selection and applies only while that selection is open. Reads and writes
 * are tracked separately: a background read never settles or replaces a
 * change in flight. While a read or change is in flight the chat cannot send
 * (each gets a correlated reply, failures included); while a
 * message or reply is in flight the picker cannot change (see the component).
 *
 * The chat store sends the shown model with every message; the server refuses
 * the turn if the chat's actual model differs. A chat not started keeps the
 * pick as a draft, stored when its first message creates the session.
 */

import * as ws from '$lib/ws';
import { CHAT_MODEL_AUTO, CHAT_MODEL_NOT_SENT_MESSAGE, CHAT_MODEL_READ_TIMEOUT_MS } from '$lib/constants';
import { keepDraft, parseModelResult, wireModel, type ModelView } from '$lib/chat-model';
import { getSelection, setModelHooks } from '$lib/stores/chat.svelte';
import { onAccountReset } from '$lib/account';

let _view: ModelView | null = $state(null);
let _writeReq: string | null = $state(null);
let _error: string | null = $state(null);
/** Bumped to redraw the control at the confirmed value after a declined change. */
let _revision: number = $state(0);
/** Drafts for chats not started yet, by session key. */
let _drafts: Map<string, string> = $state(new Map());
/** Latest read; its answer is taken whenever it arrives, even after the timeout. */
let _readReq: string | null = null;
/** A read in flight holds back sending and the picker, until answered or timed out. */
let _reading: boolean = $state(false);
/**
 * Last confirmed state per chat, kept when the view is cleared (switch, failed
 * read, failed change) so a message still carries a model check; a stale one
 * is refused by the server rather than run unchecked.
 */
const _lastViews = new Map<string, ModelView>();
/** A read was wanted while a change was in flight: done once it settles. */
let _refreshAfterWrite = false;
let _reqCounter = 0;
let _unsubscribers: Array<() => void> = [];

/** The open writable selection, or null. */
function openSelection(): { id: string; sessionKey: string } | null {
  const sel = getSelection();
  return sel.status === 'ready' && sel.writable ? { id: sel.id, sessionKey: sel.sessionKey } : null;
}

/** The picker state, only while the selection it was read for is open. */
export function getModelView(): ModelView | null {
  const open = openSelection();
  return _view && open && _view.selectionId === open.id && _view.sessionKey === open.sessionKey ? _view : null;
}
export function getModelPending(): boolean { return _writeReq !== null || _reading; }
export function getModelError(): string | null { return _error; }
export function getModelRevision(): number { return _revision; }
export function getModelDraft(sessionKey: string): string | null { return _drafts.get(sessionKey) ?? null; }

function nextReqId(): string {
  _reqCounter += 1;
  return `mr-${_reqCounter}`;
}

function setDraft(sessionKey: string, model: string | null): void {
  const next = new Map(_drafts);
  if (model) next.set(sessionKey, model); else next.delete(sessionKey);
  _drafts = next;
}

/** Ask for the open chat's model state (deferred while a change is in flight). */
function refresh(): void {
  const open = openSelection();
  if (!open) return;
  if (_writeReq !== null) { _refreshAfterWrite = true; return; }
  const id = nextReqId();
  if (!ws.send({ type: 'chat.model', modelReqId: id, selectionId: open.id, sessionKey: open.sessionKey })) return;
  _readReq = id;
  _reading = true;
  // Stop holding back the chat; a late answer to this read is still taken.
  setTimeout(() => { if (_readReq === id) _reading = false; }, CHAT_MODEL_READ_TIMEOUT_MS);
}

function declined(message: string | null): void {
  _error = message;
  _revision += 1;
}

/** Pick a model (or Auto) for the open chat. */
export function chooseModel(value: string): void {
  const view = getModelView();
  if (!view || _writeReq !== null || _reading) { _revision += 1; return; }
  _error = null;
  if (!view.started) {
    setDraft(view.sessionKey, value === CHAT_MODEL_AUTO ? null : value);
    return;
  }
  const id = nextReqId();
  const written = ws.send({
    type: 'chat.model.set', modelReqId: id, selectionId: view.selectionId,
    sessionKey: view.sessionKey, sessionId: view.sessionId, model: value,
  });
  if (!written) { declined(CHAT_MODEL_NOT_SENT_MESSAGE); return; }
  _writeReq = id;
}

/** Take a reply's state if it is for the selection still open. */
function adopt(msg: Record<string, unknown>): void {
  const open = openSelection();
  if (!open || msg.selectionId !== open.id) return;
  const view = parseModelResult(msg);
  _view = view;
  if (!view) return;
  _lastViews.set(view.sessionKey, view);
  setDraft(view.sessionKey, keepDraft(view, _drafts.get(view.sessionKey) ?? null));
}

function onResult(msg: Record<string, unknown>): void {
  if (msg.modelReqId !== null && msg.modelReqId === _writeReq) {
    _writeReq = null;
    adopt(msg);
    if (msg.refused === true) declined(String(msg.message ?? ''));
    if (_refreshAfterWrite) { _refreshAfterWrite = false; refresh(); }
    return;
  }
  if (msg.modelReqId === null || msg.modelReqId !== _readReq) return;
  _readReq = null;
  _reading = false;
  // A change in flight answers with fresher state; this read predates it.
  if (_writeReq !== null) return;
  adopt(msg);
  if (msg.failed === true) _error = String(msg.message ?? '');
}

/** Forget the shown state (switch, disconnect, unmount). Drafts stay with their chats. */
function clearView(): void {
  _view = null;
  _writeReq = null;
  _readReq = null;
  _reading = false;
  _refreshAfterWrite = false;
  _error = null;
}

/** A run or refusal of the open chat ended: its model may have changed (`/model`, first message). */
function onChatEnded(msg: Record<string, unknown>): void {
  const open = openSelection();
  if (open && msg.sessionKey === open.sessionKey) refresh();
}

/** Subscribe the picker to the socket. Safe to call again on remount. */
export function initModelListeners(): void {
  _unsubscribers.forEach((u) => u());
  clearView();
  _unsubscribers = [
    ws.on('chat.selected', () => {
      clearView();
      // Read once the chat store has applied this selection (its listener may run after ours).
      queueMicrotask(refresh);
    }),
    // Only a failure of the switch this state belongs to (or a pending one) clears it.
    ws.on('chat.select.error', (msg) => {
      if (msg.selectionId !== getSelection().id) return;
      clearView();
    }),
    ws.on('chat.done', onChatEnded),
    ws.on('chat.error', onChatEnded),
    ws.on('chat.model.result', onResult),
    ws.on('connection.lost', clearView),
  ];
  setModelHooks({
    shownModel: (sessionKey) => {
      const current = getModelView();
      const view = current && current.sessionKey === sessionKey ? current : _lastViews.get(sessionKey);
      return view ? wireModel(view, _drafts.get(sessionKey) ?? null) : null;
    },
    changePending: () => _writeReq !== null || _reading,
  });
  refresh();
}

export function destroyModelListeners(): void {
  _unsubscribers.forEach((u) => u());
  _unsubscribers = [];
  setModelHooks(null);
  clearView();
}

onAccountReset(() => {
  clearView();
  _drafts = new Map();
  _lastViews.clear();
});
