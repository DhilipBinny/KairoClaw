import { describe, it, expect, afterEach, vi } from 'vitest';
import { AgentQueue } from '../index.js';

const unhandled = vi.fn();

afterEach(() => {
  process.off('unhandledRejection', unhandled);
  unhandled.mockReset();
});

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('AgentQueue', () => {
  it('passes a task failure to its caller without an unhandled rejection', async () => {
    process.on('unhandledRejection', unhandled);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const queue = new AgentQueue();

    await expect(queue.enqueue('s', async () => { throw new Error('cancelled'); })).rejects.toThrow('cancelled');
    await flush();

    expect(unhandled).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it('runs the next task for the session after one fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const queue = new AgentQueue();
    const failed = queue.enqueue('s', async () => { throw new Error('cancelled'); }).catch(() => 'failed');

    const next = await queue.enqueue('s', async () => 'ran');

    expect([await failed, next]).toEqual(['failed', 'ran']);
    consoleError.mockRestore();
  });
});
