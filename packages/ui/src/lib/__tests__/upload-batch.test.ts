import { describe, it, expect, vi } from 'vitest';
import { runUploadBatch, type UploadBatchHooks } from '../upload-batch';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const fileA = new File(['a'], 'a.txt');
const fileB = new File(['b'], 'b.txt');

function hooksWith(upload: UploadBatchHooks<string>['upload'], isStale: () => boolean) {
  return {
    upload: vi.fn(upload),
    isStale,
    onStart: vi.fn(() => 0),
    onSuccess: vi.fn(),
    onFailure: vi.fn(),
  };
}

describe('runUploadBatch', () => {
  it('uploads every file while the batch is current', async () => {
    const hooks = hooksWith(async (f) => f.name, () => false);

    await runUploadBatch([fileA, fileB], hooks);

    expect(hooks.onSuccess.mock.calls.map((c) => c[1])).toEqual(['a.txt', 'b.txt']);
  });

  it('starts no further upload when signed out while the first succeeds', async () => {
    const first = deferred<string>();
    let stale = false;
    const hooks = hooksWith(() => first.promise, () => stale);
    const running = runUploadBatch([fileA, fileB], hooks);

    stale = true;
    first.resolve('a.txt');
    await running;

    expect([hooks.upload.mock.calls.length, hooks.onSuccess.mock.calls.length]).toEqual([1, 0]);
  });

  it('starts no further upload when signed out while the first fails', async () => {
    const first = deferred<string>();
    let stale = false;
    const hooks = hooksWith(() => first.promise, () => stale);
    const running = runUploadBatch([fileA, fileB], hooks);

    stale = true;
    first.reject(new Error('aborted'));
    await running;

    expect([hooks.upload.mock.calls.length, hooks.onFailure.mock.calls.length]).toEqual([1, 0]);
  });

  it('continues with the next file after a failure', async () => {
    const upload = vi.fn<UploadBatchHooks<string>['upload']>()
      .mockRejectedValueOnce(new Error('too big'))
      .mockResolvedValueOnce('b.txt');
    const hooks = hooksWith(upload, () => false);

    await runUploadBatch([fileA, fileB], hooks);

    expect([hooks.onFailure.mock.calls.length, hooks.onSuccess.mock.calls.length]).toEqual([1, 1]);
  });
});
