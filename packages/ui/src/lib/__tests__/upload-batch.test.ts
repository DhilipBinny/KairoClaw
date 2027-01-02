import { describe, it, expect, vi } from 'vitest';
import { UploadQueue } from '../upload-batch';
import type { UploadJob } from '../attachments';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const job = (id: string): UploadJob => ({ id, attempt: 1, file: new File([id], `${id}.txt`) });
const flush = () => new Promise((r) => setTimeout(r, 0));

function harness(concurrency = 2) {
  const gates = new Map<string, ReturnType<typeof deferred<string>>>();
  const current = new Set<string>();
  const upload = vi.fn((j: UploadJob, _signal: AbortSignal) => {
    const gate = deferred<string>();
    gates.set(j.id, gate);
    return gate.promise;
  });
  const onSuccess = vi.fn();
  const onFailure = vi.fn();
  const queue = new UploadQueue<string>(concurrency, { upload, isCurrent: (j) => current.has(j.id), onSuccess, onFailure });
  const add = (...ids: string[]) => { ids.forEach((id) => current.add(id)); queue.add(ids.map(job)); };
  const remove = (id: string) => { current.delete(id); queue.cancel(id); };
  return { queue, gates, upload, onSuccess, onFailure, add, remove };
}

describe('UploadQueue', () => {
  it('never uploads a file removed while it waited its turn', async () => {
    const h = harness(1);
    h.add('a', 'b', 'c');

    h.remove('b');
    h.gates.get('a')!.resolve('a');
    await flush();

    expect(h.upload.mock.calls.map(([j]) => j.id)).toEqual(['a', 'c']);
  });

  it('aborts only the request of a file removed while uploading', () => {
    const h = harness(2);
    h.add('a', 'b');

    h.remove('a');

    expect(h.upload.mock.calls.map(([j, signal]) => [j.id, signal.aborted])).toEqual([['a', true], ['b', false]]);
  });

  it('shares one limit across separate selections', () => {
    const h = harness(2);

    h.add('a', 'b');
    h.add('c', 'd');

    expect(h.upload.mock.calls.length).toBe(2);
  });

  it('starts the next waiting file when one finishes', async () => {
    const h = harness(1);
    h.add('a', 'b');

    h.gates.get('a')!.resolve('a');
    await flush();

    expect(h.upload.mock.calls.map(([j]) => j.id)).toEqual(['a', 'b']);
  });

  it('reports nothing for a file removed while uploading', async () => {
    const h = harness(1);
    h.add('a');

    h.remove('a');
    h.gates.get('a')!.resolve('a');
    await flush();

    expect(h.onSuccess).not.toHaveBeenCalled();
  });

  it('keeps going after one upload fails', async () => {
    const h = harness(1);
    h.add('a', 'b');

    h.gates.get('a')!.reject(new Error('nope'));
    await flush();

    expect([h.onFailure.mock.calls[0]![0].id, h.upload.mock.calls.length]).toEqual(['a', 2]);
  });

  it('drops waiting files and aborts running ones when everything is cancelled', () => {
    const h = harness(1);
    h.add('a', 'b');

    h.queue.cancelAll();

    expect([h.upload.mock.calls.length, h.upload.mock.calls[0]![1].aborted]).toEqual([1, true]);
  });
});
