import { describe, it, expect } from 'vitest';
import {
  acceptsHistory,
  acceptsRunEvent,
  applySelectError,
  applySelected,
  beginSelection,
  canSend,
  reselect,
  type Selection,
} from '../chat-selection';

function ready(sel: Selection, writable = true): Selection {
  return applySelected(sel, { selectionId: sel.id, sessionId: sel.sessionId, writable })!;
}

describe('chat selection', () => {
  it('becomes sendable once the server confirms a new chat as writable', () => {
    const sel = ready(beginSelection('main', null));

    expect(canSend(sel, true, false)).toBe(true);
  });

  it('is not sendable before the server confirms it', () => {
    expect(canSend(beginSelection('main', null), true, false)).toBe(false);
  });

  it('is not sendable while disconnected', () => {
    expect(canSend(ready(beginSelection('main', null)), false, false)).toBe(false);
  });

  it('is not sendable when read-only', () => {
    expect(canSend(ready(beginSelection('main', 'id-1'), false), true, false)).toBe(false);
  });

  it('ignores a confirmation for an earlier switch (A then B, A answers last)', () => {
    const a = beginSelection('a', null);
    const b = beginSelection('b', null);

    expect(applySelected(b, { selectionId: a.id, writable: true })).toBeNull();
  });

  it('ignores an error for an earlier switch', () => {
    const a = beginSelection('a', null);
    const b = beginSelection('b', null);

    expect(applySelectError(b, { selectionId: a.id })).toBeNull();
  });

  it('marks a refused switch as failed', () => {
    const sel = beginSelection('main', 'gone');

    expect(applySelectError(sel, { selectionId: sel.id })?.status).toBe('failed');
  });

  it('takes the session id the server resolved', () => {
    const sel = beginSelection('main', null);

    expect(applySelected(sel, { selectionId: sel.id, sessionId: 'id-9', writable: true })?.sessionId).toBe('id-9');
  });
});

describe('run events', () => {
  it('drops events of a conversation left behind', () => {
    const sel = ready(beginSelection('b', null));

    expect(acceptsRunEvent(sel, 'r1', false, { type: 'chat.delta', sessionKey: 'a', runId: 'r1' })).toBe(false);
  });

  it('drops events of a run the view does not follow', () => {
    const sel = ready(beginSelection('a', null));

    expect(acceptsRunEvent(sel, 'r2', false, { type: 'chat.delta', sessionKey: 'a', runId: 'r1' })).toBe(false);
  });

  it('drops run events when no run is followed', () => {
    const sel = ready(beginSelection('a', null));

    expect(acceptsRunEvent(sel, null, false, { type: 'chat.delta', sessionKey: 'a', runId: 'r1' })).toBe(false);
  });

  it('keeps events of the followed run', () => {
    const sel = ready(beginSelection('a', null));

    expect(acceptsRunEvent(sel, 'r1', false, { type: 'chat.delta', sessionKey: 'a', runId: 'r1' })).toBe(true);
  });

  it('accepts an acknowledgement only while awaiting one', () => {
    const sel = ready(beginSelection('a', null));

    expect(acceptsRunEvent(sel, null, false, { type: 'chat.ack', sessionKey: 'a', runId: 'r1' })).toBe(false);
  });

  it('drops the viewer\'s own runs while a read-only chat with the same key is open', () => {
    const sel = ready(beginSelection('main', 'someone-else'), false);

    expect(acceptsRunEvent(sel, null, true, { type: 'chat.ack', sessionKey: 'main', runId: 'r1' })).toBe(false);
  });
});

describe('history replies', () => {
  it('drops history for another key', () => {
    expect(acceptsHistory(beginSelection('b', null), 'h1', { historyId: 'h1', sessionKey: 'a' })).toBe(false);
  });

  it('drops history of another stored session with the same key', () => {
    expect(acceptsHistory(beginSelection('main', 'id-1'), 'h1', { historyId: 'h1', sessionKey: 'main', sessionId: 'id-2' })).toBe(false);
  });

  it('drops a reply to an earlier read', () => {
    expect(acceptsHistory(beginSelection('main', null), 'h2', { historyId: 'h1', sessionKey: 'main' })).toBe(false);
  });

  it('drops history when no read is outstanding', () => {
    expect(acceptsHistory(beginSelection('main', null), null, { historyId: 'h1', sessionKey: 'main' })).toBe(false);
  });

  it('keeps the reply to the outstanding read', () => {
    expect(acceptsHistory(beginSelection('main', null), 'h1', { historyId: 'h1', sessionKey: 'main', sessionId: 'id-1' })).toBe(true);
  });
});

describe('history readiness', () => {
  it('is not sendable until the chat\'s messages are shown', () => {
    const sel = ready(beginSelection('main', 'id-1'));

    expect(canSend(sel, true, false)).toBe(false);
  });

  it('treats a key with no stored session as a new, loaded chat', () => {
    const sel = beginSelection('fresh', null);

    expect(applySelected(sel, { selectionId: sel.id, sessionId: null, writable: true })?.historyLoaded).toBe(true);
  });

  it('gives a reconnect selection a fresh id', () => {
    const sel = beginSelection('main', 'id-1');

    expect(reselect(sel).id).not.toBe(sel.id);
  });
});
