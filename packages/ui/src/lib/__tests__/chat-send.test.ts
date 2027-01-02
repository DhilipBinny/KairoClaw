import { describe, it, expect } from 'vitest';
import { acknowledgeSend, errorAfterAck, newClientMsgId, refuseSend, socketErrorText } from '../chat-send.js';
import { SEND_FAILED_FALLBACK } from '../constants.js';

type Bubble = { id: string; clientMsgId?: string };
const REJECTED = 'Message rejected: suspicious input pattern detected';
const a: Bubble = { id: 'msg-1', clientMsgId: 'aaa' };
const b: Bubble = { id: 'msg-2', clientMsgId: 'bbb' };

describe('refuseSend', () => {
  it('removes only the refused bubble when an earlier send is refused after a later one is acknowledged', () => {
    const afterAck = acknowledgeSend([a, b], { type: 'chat.ack', runId: 'r2', clientMsgId: 'bbb' });

    const result = refuseSend(afterAck, { type: 'error', error: REJECTED, clientMsgId: 'aaa' });

    expect(result).toEqual({ messages: [{ id: 'msg-2', clientMsgId: undefined }], error: REJECTED });
  });

  it('still reports a later send refused after an earlier one was acknowledged', () => {
    const afterAck = acknowledgeSend([a, b], { type: 'chat.ack', runId: 'r1', clientMsgId: 'aaa' });

    const result = refuseSend(afterAck, { type: 'error', message: 'Rate limit exceeded', clientMsgId: 'bbb' });

    expect(result).toEqual({ messages: [{ id: 'msg-1', clientMsgId: undefined }], error: 'Rate limit exceeded' });
  });

  it('ignores an unrelated error frame without a correlation id', () => {
    expect(refuseSend([a, b], { type: 'error', message: 'Unknown type: cron.list' })).toBeNull();
  });

  it('ignores a refusal for a send that was already acknowledged', () => {
    const afterAck = acknowledgeSend([a], { type: 'chat.ack', clientMsgId: 'aaa' });

    expect(refuseSend(afterAck, { type: 'error', error: REJECTED, clientMsgId: 'aaa' })).toBeNull();
  });

  it('ignores a refusal that arrives after switching to a session without that send', () => {
    const switchedView: Bubble[] = [];

    expect(refuseSend(switchedView, { type: 'error', error: REJECTED, clientMsgId: 'aaa' })).toBeNull();
  });
});

describe('acknowledgeSend', () => {
  it('keeps the bubble list unchanged for an acknowledgement from an older server without an id', () => {
    const messages = [a, b];

    expect(acknowledgeSend(messages, { type: 'chat.ack', runId: 'r1' })).toBe(messages);
  });
});

describe('socketErrorText', () => {
  it.each([
    ['the error field', { error: REJECTED }, REJECTED],
    ['the message field', { message: 'Empty message' }, 'Empty message'],
    ['neither field', {}, SEND_FAILED_FALLBACK],
  ])('reads %s', (_label, frame, expected) => {
    expect(socketErrorText(frame)).toBe(expected);
  });
});

describe('newClientMsgId', () => {
  it('produces an id within the server-accepted shape', () => {
    expect(newClientMsgId()).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('errorAfterAck', () => {
  it('keeps the banner from refusal A when send B is acknowledged afterwards', () => {
    const refused = refuseSend([a, b], { type: 'error', error: REJECTED, clientMsgId: 'aaa' });

    expect(errorAfterAck(refused!.error, true)).toBe(REJECTED);
  });

  it('clears a run error when a new run is acknowledged', () => {
    expect(errorAfterAck('provider timeout', false)).toBeNull();
  });
});
