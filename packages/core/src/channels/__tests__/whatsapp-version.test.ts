import { describe, it, expect } from 'vitest';
import { resolveWaWebVersion } from '../whatsapp-version.js';
import type { WAVersion } from 'baileys';

const LIVE: WAVersion = [2, 3000, 1057583332];
const BUNDLED: WAVersion = [2, 3000, 1043857760];

describe('resolveWaWebVersion', () => {
  it('uses the live revision when WhatsApp Web confirms it', async () => {
    const result = await resolveWaWebVersion(async () => ({ version: LIVE, isLatest: true }));

    expect(result).toEqual({ source: 'live', version: LIVE });
  });

  it('falls back to the bundled default when the revision is not confirmed', async () => {
    const result = await resolveWaWebVersion(async () => ({
      version: BUNDLED,
      isLatest: false,
      error: { message: 'Could not find client revision in the fetched content' },
    }));

    expect(result).toEqual({ source: 'bundled', reason: 'Could not find client revision in the fetched content' });
  });

  it('does not pass an unconfirmed revision through as live, even without error detail', async () => {
    const result = await resolveWaWebVersion(async () => ({ version: BUNDLED, isLatest: false }));

    expect(result).toEqual({ source: 'bundled', reason: 'revision not reported as latest' });
  });

  it('falls back to the bundled default when the fetch throws', async () => {
    const result = await resolveWaWebVersion(async () => {
      throw new Error('The operation was aborted due to timeout');
    });

    expect(result).toEqual({ source: 'bundled', reason: 'The operation was aborted due to timeout' });
  });

  it('stringifies non-Error rejections', async () => {
    const result = await resolveWaWebVersion(() => Promise.reject('network down'));

    expect(result).toEqual({ source: 'bundled', reason: 'network down' });
  });
});
