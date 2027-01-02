/**
 * One upload queue for the chat composer. Every selection and retry shares
 * the same concurrency limit. A job is checked again right before its bytes
 * are sent, so a file removed while waiting is never uploaded; removing a
 * file that is uploading aborts only its request. Results are reported with
 * their job, so the caller applies them only to the entry and attempt they
 * belong to.
 */
import type { UploadJob } from './attachments';

export interface UploadQueueHooks<R> {
  upload: (job: UploadJob, signal: AbortSignal) => Promise<R>;
  /** Whether the job should still run or report (entry, attempt, account and view unchanged). */
  isCurrent: (job: UploadJob) => boolean;
  onSuccess: (job: UploadJob, result: R) => void;
  onFailure: (job: UploadJob, error: unknown) => void;
}

export class UploadQueue<R> {
  private readonly waiting: UploadJob[] = [];
  private readonly running = new Map<string, AbortController>();

  constructor(private readonly concurrency: number, private readonly hooks: UploadQueueHooks<R>) {}

  add(jobs: UploadJob[]): void {
    this.waiting.push(...jobs);
    this.pump();
  }

  /** Forget a file: drop it if waiting, abort it if uploading. */
  cancel(id: string): void {
    const at = this.waiting.findIndex((j) => j.id === id);
    if (at >= 0) this.waiting.splice(at, 1);
    this.running.get(id)?.abort();
  }

  cancelAll(): void {
    this.waiting.length = 0;
    for (const controller of this.running.values()) controller.abort();
  }

  get activeCount(): number {
    return this.running.size;
  }

  private pump(): void {
    while (this.running.size < this.concurrency) {
      const job = this.waiting.shift();
      if (!job) return;
      if (!this.hooks.isCurrent(job)) continue;
      void this.run(job);
    }
  }

  private async run(job: UploadJob): Promise<void> {
    const controller = new AbortController();
    this.running.set(job.id, controller);
    try {
      const result = await this.hooks.upload(job, controller.signal);
      if (!controller.signal.aborted && this.hooks.isCurrent(job)) this.hooks.onSuccess(job, result);
    } catch (error) {
      if (!controller.signal.aborted && this.hooks.isCurrent(job)) this.hooks.onFailure(job, error);
    } finally {
      if (this.running.get(job.id) === controller) this.running.delete(job.id);
      this.pump();
    }
  }
}
