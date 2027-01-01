import { describe, it, expect } from 'vitest';
import { generateAdminApiKey } from '../setup-key.js';

describe('generateAdminApiKey', () => {
  it('produces the server-enforced format: agw_sk_ plus 64 lowercase hex characters', () => {
    expect(generateAdminApiKey()).toMatch(/^agw_sk_[0-9a-f]{64}$/);
  });

  it('produces a different key each time', () => {
    expect(generateAdminApiKey()).not.toBe(generateAdminApiKey());
  });
});
