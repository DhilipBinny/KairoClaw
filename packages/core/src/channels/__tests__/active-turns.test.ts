import { describe, it, expect } from 'vitest';
import { ActiveTurns, TurnCancellation } from '../active-turns.js';

const OWNER = { channel: 'web', chatId: 'web:u1:main', actorId: 'u1' };

describe('ActiveTurns', () => {
  it('signals the running turn of the actor who started it', () => {
    const turns = new ActiveTurns();
    const cancel = new TurnCancellation();
    turns.start(OWNER, cancel);

    const outcome = turns.stop('web', 'web:u1:main', 'u1');

    expect([outcome, cancel.signal.aborted]).toEqual(['stopping', true]);
  });

  it('refuses another actor', () => {
    const turns = new ActiveTurns();
    const cancel = new TurnCancellation();
    turns.start(OWNER, cancel);

    const outcome = turns.stop('web', 'web:u1:main', 'u2');

    expect([outcome, cancel.signal.aborted]).toEqual(['none', false]);
  });

  it('refuses a stop with no actor', () => {
    const turns = new ActiveTurns();
    turns.start(OWNER, new TurnCancellation());

    expect(turns.stop('web', 'web:u1:main', '')).toBe('none');
  });

  it('refuses to register a turn with no actor', () => {
    const turns = new ActiveTurns();

    expect(() => turns.start({ ...OWNER, actorId: '' }, new TurnCancellation())).toThrow();
  });

  it('reports nothing for a turn already stopping', () => {
    const turns = new ActiveTurns();
    turns.start(OWNER, new TurnCancellation());
    turns.stop('web', 'web:u1:main', 'u1');

    expect(turns.stop('web', 'web:u1:main', 'u1')).toBe('none');
  });

  it('reports nothing for a turn that began committing its result', () => {
    const turns = new ActiveTurns();
    const cancel = new TurnCancellation();
    turns.start(OWNER, cancel);
    cancel.close();

    const outcome = turns.stop('web', 'web:u1:main', 'u1');

    expect([outcome, cancel.signal.aborted]).toEqual(['none', false]);
  });

  it('keeps the channels apart', () => {
    const turns = new ActiveTurns();
    turns.start(OWNER, new TurnCancellation());

    expect(turns.stop('api', 'web:u1:main', 'u1')).toBe('none');
  });

  it('forgets a turn once released', () => {
    const turns = new ActiveTurns();
    turns.start(OWNER, new TurnCancellation()).release();

    expect(turns.stop('web', 'web:u1:main', 'u1')).toBe('none');
  });

  it('does not let an older turn\'s release remove its successor', () => {
    const turns = new ActiveTurns();
    const older = turns.start(OWNER, new TurnCancellation());
    const newer = new TurnCancellation();
    turns.start(OWNER, newer);

    older.release();

    expect([turns.stop('web', 'web:u1:main', 'u1'), newer.signal.aborted]).toEqual(['stopping', true]);
  });
});

describe('TurnCancellation', () => {
  it('refuses to commit a stopped turn', () => {
    const cancel = new TurnCancellation();
    cancel.stop();

    expect(cancel.close()).toBe(false);
  });

  it('counts only the first stop as new', () => {
    const cancel = new TurnCancellation();
    cancel.stop();

    expect(cancel.stop()).toBe(false);
  });
});
