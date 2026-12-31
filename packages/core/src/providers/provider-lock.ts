/**
 * Serializes changes to provider setup (adding, changing or removing an
 * OpenAI-compatible endpoint) with model refreshes, so a refresh never writes
 * a model list captured before a change that ran alongside it.
 */
let chain: Promise<unknown> = Promise.resolve();

/** Run `task` after every task queued before it; a failure does not block later tasks. */
export function withProviderLock<T>(task: () => Promise<T>): Promise<T> {
  const run = chain.then(task, task);
  chain = run.catch(() => undefined);
  return run;
}
