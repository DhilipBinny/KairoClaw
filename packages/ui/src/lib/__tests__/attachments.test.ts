import { describe, it, expect } from 'vitest';
import {
  addFiles, completeUpload, failUpload, removeAttachment, retryAttachment, readyFiles, fromDraft, composerBlock,
  type Attachment,
} from '../attachments';

const file = (name: string) => new File([name], name);
const messages = {
  uploading: 'uploading', failed: 'failed', tooMany: (n: number) => `max ${n}`, tooLong: (n: number) => `long ${n}`,
  images: 'images',
};
const limits = { textMaxChars: 10, attachmentsMax: 2 };

function uploaded(names: string[]): Attachment[] {
  const { list, jobs } = addFiles([], names.map(file));
  return jobs.reduce((l, j) => completeUpload(l, j, `scopes/u/media/${j.file.name}`), list);
}

describe('attachments', () => {
  it('adds a whole selection at once, in order', () => {
    const { list } = addFiles([], [file('a.pdf'), file('b.pdf')]);

    expect(list.map((a) => [a.name, a.status])).toEqual([['a.pdf', 'uploading'], ['b.pdf', 'uploading']]);
  });

  it('keeps two files with the same name apart', () => {
    const { list, jobs } = addFiles([], [file('same.txt'), file('same.txt')]);

    const next = completeUpload(list, jobs[1]!, 'scopes/u/media/2-same.txt');

    expect(next.map((a) => a.status)).toEqual(['uploading', 'ready']);
  });

  it('ignores a result for a file removed while it uploaded', () => {
    const { list, jobs } = addFiles([], [file('a.txt')]);

    const next = completeUpload(removeAttachment(list, jobs[0]!.id), jobs[0]!, 'scopes/u/media/a.txt');

    expect(next).toEqual([]);
  });

  it('lets removing one file leave the other\'s upload in place', () => {
    const { list, jobs } = addFiles([], [file('a.txt'), file('b.txt')]);

    const next = completeUpload(removeAttachment(list, jobs[0]!.id), jobs[1]!, 'scopes/u/media/b.txt');

    expect(readyFiles(next)).toEqual([{ path: 'scopes/u/media/b.txt', name: 'b.txt' }]);
  });

  it('ignores a late result from the attempt before a retry', () => {
    const { list, jobs } = addFiles([], [file('a.txt')]);
    const retried = retryAttachment(failUpload(list, jobs[0]!, 'timeout'), jobs[0]!.id)!;

    const next = completeUpload(retried.list, jobs[0]!, 'scopes/u/media/old.txt');

    expect(next[0]!.status).toBe('uploading');
  });

  it('accepts the retry\'s own result', () => {
    const { list, jobs } = addFiles([], [file('a.txt')]);
    const retried = retryAttachment(failUpload(list, jobs[0]!, 'timeout'), jobs[0]!.id)!;

    const next = completeUpload(retried.list, retried.job, 'scopes/u/media/a.txt');

    expect(next[0]!.status).toBe('ready');
  });

  it('cannot retry a file whose bytes are gone', () => {
    const chips = fromDraft([{ path: 'p', name: 'a.txt' }], [{ index: 0, reason: 'gone' }]);

    expect(retryAttachment(chips, chips[0]!.id)).toBeNull();
  });

  it('marks the files the server named as unusable when a draft comes back', () => {
    const chips = fromDraft([{ path: 'p1', name: 'a.txt' }, { path: 'p2', name: 'b.txt' }], [{ index: 1, reason: 'gone' }]);

    expect(chips.map((c) => [c.status, c.error])).toEqual([['ready', undefined], ['failed', 'gone']]);
  });
});

describe('composerBlock', () => {
  it('waits while a second selected file is still uploading', () => {
    const { list, jobs } = addFiles([], [file('a.txt'), file('b.txt')]);

    expect(composerBlock('hi', completeUpload(list, jobs[0]!, 'p'), limits, messages)).toBe('uploading');
  });

  it('blocks while a failed file is still attached', () => {
    const { list, jobs } = addFiles([], [file('a.txt')]);

    expect(composerBlock('hi', failUpload(list, jobs[0]!, 'x'), limits, messages)).toBe('failed');
  });

  it('allows files without text', () => {
    expect(composerBlock('', uploaded(['a.txt']), limits, messages)).toBeNull();
  });

  it('has nothing to send when empty', () => {
    expect(composerBlock('   ', [], limits, messages)).toBe('');
  });

  it('refuses more files than the server accepts', () => {
    expect(composerBlock('', uploaded(['a', 'b', 'c']), limits, messages)).toBe('max 2');
  });

  it('refuses text longer than the server keeps', () => {
    expect(composerBlock('x'.repeat(11), [], limits, messages)).toBe('long 10');
  });

  it('hints before sending when more images are picked than one message sends', () => {
    const { list, jobs } = addFiles([], [new File(['a'], 'a.png', { type: 'image/png' }), new File(['b'], 'b.png', { type: 'image/png' })]);
    const ready = jobs.reduce((l, j) => completeUpload(l, j, `p-${j.id}`), list);

    expect(composerBlock('', ready, { ...limits, attachmentsMax: 10, imagesMax: 1 }, messages)).toBe('images');
  });

  it('keeps picked image sizes when a refused draft comes back, so hints still apply', () => {
    const chips = fromDraft([{ path: 'p', name: 'a.png' }], [], [{ size: 10, isImage: true }]);
    const { list } = addFiles(chips, [new File(['b'], 'b.png', { type: 'image/png' })]);
    const all = completeUpload(list, { id: list[1]!.id, attempt: 1 }, 'p2');

    expect(composerBlock('', all, { ...limits, attachmentsMax: 10, imagesMax: 1 }, messages)).toBe('images');
  });
});
