import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolExecutionContext } from '@agw/types';
import { createRecordThemeTool, loadCronOutputHistory } from '../output-history.js';

const JOBS: Record<string, { variety?: boolean }> = {
  water: { variety: true },
  motivation: { variety: true },
  plain: { variety: false },
};
const getJob = (jobId: string) => JOBS[jobId] ?? null;

let stateDir: string;

function runOf(chatId: string): ToolExecutionContext {
  return { session: { id: `session-${chatId}`, chat_id: chatId } } as unknown as ToolExecutionContext;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'record-theme-'));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe('record_theme', () => {
  it('records each concurrent run under its own job', async () => {
    const tool = createRecordThemeTool(stateDir, getJob);

    await Promise.all([
      tool.executor({ theme: 'baby otter in a moonlit lake' }, runOf('cron:water')),
      tool.executor({ theme: 'last sunrise of the year' }, runOf('cron:motivation')),
    ]);

    expect([loadCronOutputHistory(stateDir, 'water'), loadCronOutputHistory(stateDir, 'motivation')])
      .toEqual(['baby otter in a moonlit lake', 'last sunrise of the year']);
  });

  it('refuses outside a scheduled task', async () => {
    const tool = createRecordThemeTool(stateDir, getJob);

    const result = await tool.executor({ theme: 'anything' }, runOf('telegram:12345'));

    expect(result).toHaveProperty('error');
    expect(fs.existsSync(path.join(stateDir, 'cron-output'))).toBe(false);
  });

  it('refuses for a job without variety', async () => {
    const tool = createRecordThemeTool(stateDir, getJob);

    const result = await tool.executor({ theme: 'anything' }, runOf('cron:plain'));

    expect(result).toHaveProperty('error');
  });

  it('refuses for a job that no longer exists', async () => {
    const tool = createRecordThemeTool(stateDir, getJob);

    const result = await tool.executor({ theme: 'anything' }, runOf('cron:deleted'));

    expect(result).toHaveProperty('error');
  });

  it('refuses when the run has no session', async () => {
    const tool = createRecordThemeTool(stateDir, getJob);

    const result = await tool.executor({ theme: 'anything' }, {});

    expect(result).toHaveProperty('error');
  });
});
