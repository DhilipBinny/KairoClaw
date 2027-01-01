import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt } from '@agw/agent-core';
import { formatDailyEntry } from '@agw/memory-engine';
import type { GatewayConfig } from '@agw/types';

let workspace: string;

function config(): GatewayConfig {
  return {
    gateway: { port: 18181, host: '127.0.0.1', token: 'test' },
    providers: {},
    model: { primary: 'anthropic/claude-sonnet-4-6', fallback: '', fallbackChain: [] },
    agent: { name: 'TestAgent', workspace, maxToolRounds: 25, compactionThreshold: 0.75, softCompactionThreshold: 0.5, keepRecentMessages: 10 },
    channels: {},
    session: { resetHour: 4, idleMinutes: 240 },
    tools: {},
    models: { capabilities: {} },
    mcp: { servers: {} },
  } as unknown as GatewayConfig;
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-notes-prompt-'));
});

afterEach(() => {
  fs.rmSync(workspace, { recursive: true, force: true });
});

describe('daily session notes in the system prompt', () => {
  it('injects the newest entry of a long day, not the oldest ones', () => {
    const sessionsDir = path.join(workspace, 'scopes', 'user-1', 'memory', 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const morning = Array.from({ length: 40 }, (_, i) =>
      formatDailyEntry(`08:${String(i).padStart(2, '0')}:00`, 'telegram', `Routine morning note ${i}`)).join('');
    fs.writeFileSync(path.join(sessionsDir, '2027-01-01.md'), `${morning}${formatDailyEntry('21:00:00', 'telegram', 'Booked flight to Tokyo')}`);

    const prompt = buildSystemPrompt(config(), [], 'user-1');

    expect(prompt.dynamic).toContain('Booked flight to Tokyo');
    expect(prompt.dynamic).not.toContain('Routine morning note 0\n');
  });
});
