/**
 * Upload a user's file selection one file at a time, stopping as soon as the
 * selection no longer belongs to the current view (sign-out, account change,
 * leaving the page). A stale batch starts no further uploads and reports no
 * results, so nothing lands in another account's chat or storage.
 */

export interface UploadBatchHooks<R> {
  upload: (file: File) => Promise<R>;
  /** True once the batch's account or page is gone. */
  isStale: () => boolean;
  /** Show the file as uploading; returns its position in the pending list. */
  onStart: (file: File) => number;
  onSuccess: (index: number, result: R) => void;
  onFailure: (index: number, error: unknown) => void;
}

export async function runUploadBatch<R>(files: File[], hooks: UploadBatchHooks<R>): Promise<void> {
  for (const file of files) {
    if (hooks.isStale()) return;
    const index = hooks.onStart(file);
    let result: R;
    try {
      result = await hooks.upload(file);
    } catch (error) {
      if (hooks.isStale()) return;
      hooks.onFailure(index, error);
      continue;
    }
    if (hooks.isStale()) return;
    hooks.onSuccess(index, result);
  }
}
