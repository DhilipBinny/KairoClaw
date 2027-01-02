import { describe, it, expect } from 'vitest';
import { isStopCommand } from '../slash-commands.js';

describe('isStopCommand', () => {
  it('accepts a standalone /stop', () => {
    expect(isStopCommand('  /STOP ')).toBe(true);
  });

  it('refuses /stop followed by more text', () => {
    expect(isStopCommand('/stop the build please')).toBe(false);
  });

  it('refuses text that only mentions /stop', () => {
    expect(isStopCommand('how do I use /stop')).toBe(false);
  });

  it('accepts /stop addressed to this bot', () => {
    expect(isStopCommand('/stop@Kairo_Bot', 'kairo_bot')).toBe(true);
  });

  it('refuses /stop addressed to another bot', () => {
    expect(isStopCommand('/stop@other_bot', 'kairo_bot')).toBe(false);
  });

  it('refuses an addressed /stop when this bot has no name', () => {
    expect(isStopCommand('/stop@kairo_bot')).toBe(false);
  });
});
