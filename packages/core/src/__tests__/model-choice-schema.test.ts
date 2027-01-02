import { describe, it, expect } from 'vitest';
import { configSchema, configDefaults } from '../config/schema.js';

describe('agent.modelChoice', () => {
  it('defaults to admins only when a config leaves it out (new or upgraded install)', () => {
    const parsed = configSchema.parse({});

    expect(parsed.agent.modelChoice).toBe('admin_only');
  });

  it('keeps an explicit setting', () => {
    const parsed = configSchema.parse({ agent: { modelChoice: 'all' } });

    expect(parsed.agent.modelChoice).toBe('all');
  });

  it('rejects an unknown value', () => {
    const result = configSchema.safeParse({ agent: { modelChoice: 'everyone' } });

    expect(result.success).toBe(false);
  });

  it('has the same value in the defaults merged before parsing', () => {
    expect((configDefaults.agent as { modelChoice?: string }).modelChoice).toBe('admin_only');
  });
});
