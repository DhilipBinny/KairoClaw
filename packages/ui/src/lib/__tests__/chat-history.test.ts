import { describe, it, expect } from 'vitest';
import { toHistoryMessages, type StoredMessage } from '../chat-history.js';

const IMAGE = { type: 'image', fileName: 'chart.png', mimeType: 'image/png' };
const MEDIA_ONLY_REPLY = JSON.stringify({ media: [IMAGE], mediaRefs: [{ origin: 'generated', scope: 'u1', fileName: 'chart.png', mimeType: 'image/png' }] });

function ids(): () => string {
  let n = 0;
  return () => `msg-${++n}`;
}

describe('reloaded chat history', () => {
  it('renders an attachment-only reply loaded over the WebSocket with its attachment once', () => {
    const rows: StoredMessage[] = [{ role: 'user', content: 'draw a chart' }, { role: 'assistant', content: '', metadata: MEDIA_ONLY_REPLY }];

    const [, reply] = toHistoryMessages(rows, ids(), { now: 10_000 });

    expect(reply).toEqual({ id: 'msg-2', role: 'assistant', content: '', timestamp: 9_000, media: [IMAGE] });
  });

  it('renders an attachment-only reply loaded over REST on a session switch with its attachment once', () => {
    const rows: StoredMessage[] = [{ id: 7, role: 'assistant', content: '', metadata: MEDIA_ONLY_REPLY }];

    const [reply] = toHistoryMessages(rows, ids(), { sessionId: 's1', now: 10_000 });

    expect(reply).toEqual({ id: 'msg-1', dbId: 7, sessionId: 's1', role: 'assistant', content: '', timestamp: 9_000, media: [IMAGE] });
  });

  it('renders no attachment for malformed metadata', () => {
    const rows: StoredMessage[] = [{ role: 'assistant', content: 'hi', metadata: '{media:' }];

    expect(toHistoryMessages(rows, ids())[0]!.media).toBeUndefined();
  });

  it('drops tool results and blank tool-call rows loaded over REST on a session switch', () => {
    const rows: StoredMessage[] = [
      { id: 1, role: 'user', content: 'draw a fox' },
      { id: 2, role: 'assistant', content: '', metadata: JSON.stringify({ toolCalls: [{ name: 'image_generate' }] }) },
      { id: 3, role: 'tool', content: '{"success":true,"path":"scopes/u1/media/fox.png"}' },
      { id: 4, role: 'assistant', content: 'Here is your fox', metadata: MEDIA_ONLY_REPLY },
    ];

    const shown = toHistoryMessages(rows, ids(), { sessionId: 's1', now: 10_000 });

    expect(shown.map((m) => m.dbId)).toEqual([1, 4]);
  });
});
