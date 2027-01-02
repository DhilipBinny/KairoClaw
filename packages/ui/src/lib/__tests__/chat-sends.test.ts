import { describe, it, expect } from 'vitest';
import { SendTracker, type PendingSend } from '../chat-sends';

function send(id: string, key: string): PendingSend {
  return { clientMsgId: id, sessionKey: key, bubbleId: `b-${id}`, draft: { text: `text ${id}` } };
}

describe('SendTracker', () => {
  it('marks a conversation as sending until its message is acknowledged', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));

    tracker.acknowledge('m1', 'r1');

    expect([tracker.isSending('a'), tracker.runFor('a')]).toEqual([false, 'r1']);
  });

  it('keeps pending messages of two chats apart', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));
    tracker.start(send('m2', 'b'));

    tracker.acknowledge('m1', 'r1');

    expect([tracker.isSending('a'), tracker.isSending('b')]).toEqual([false, true]);
  });

  it('gives a refused message\'s draft back to its own chat', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));
    tracker.refuse('m1');

    expect([tracker.takeDraft('b'), tracker.takeDraft('a')]).toEqual([null, { text: 'text m1' }]);
  });

  it('ignores an acknowledgement for a message it did not send', () => {
    const tracker = new SendTracker();

    expect(tracker.acknowledge('unknown', 'r1')).toBeNull();
  });

  it('reports which chat a finished run answered', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));
    tracker.acknowledge('m1', 'r1');

    expect([tracker.endRun('r1'), tracker.runFor('a')]).toEqual(['a', null]);
  });

  it('does not bring back a message that was acknowledged when the connection drops', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));
    tracker.acknowledge('m1', 'r1');

    tracker.connectionLost();

    expect(tracker.takeDraft('a')).toBeNull();
  });

  it('returns unacknowledged drafts to their chats when the connection drops', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'a'));
    tracker.start(send('m2', 'b'));

    tracker.connectionLost();

    expect([tracker.takeDraft('a')?.text, tracker.takeDraft('b')?.text, tracker.runFor('a')]).toEqual(['text m1', 'text m2', null]);
  });

  it('keeps a parked draft for its own chat only', () => {
    const tracker = new SendTracker();

    tracker.park('a', { text: 'half written' });

    expect([tracker.hasDraft('b'), tracker.takeDraft('a')?.text]).toEqual([false, 'half written']);
  });
});

describe('SendTracker.returnAccepted', () => {
  it('gives an accepted message back to its chat when its run did no work', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'main'));
    tracker.acknowledge('m1', 'run-1');

    tracker.returnAccepted('run-1');

    expect([tracker.takeDraft('main')?.text, tracker.runFor('main')]).toEqual([send('m1', 'main').draft.text, null]);
  });

  it('keeps a draft already waiting in that chat', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'main'));
    tracker.acknowledge('m1', 'run-1');
    tracker.park('main', { text: 'newer' });

    tracker.returnAccepted('run-1');

    expect(tracker.takeDraft('main')?.text).toBe('newer');
  });

  it('gives nothing back once the run has ended normally', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'main'));
    tracker.acknowledge('m1', 'run-1');
    tracker.endRun('run-1');

    tracker.returnAccepted('run-1');

    expect(tracker.hasDraft('main')).toBe(false);
  });
});

describe('SendTracker.settle', () => {
  it('ends a message answered directly, keeping no draft and no run', () => {
    const tracker = new SendTracker();
    tracker.start(send('m1', 'main'));

    tracker.settle('m1');

    expect([tracker.isSending('main'), tracker.hasDraft('main'), tracker.runFor('main')]).toEqual([false, false, null]);
  });
});
