/**
 * Runs queued work in a lane: up to `concurrency` items at once, starting an
 * item only while elapsed + its worst case still fits the run's budget (a
 * function killed at its max duration can't record what it finished).
 * Lanes run side by side, so a long photo queue never starves text.
 */
export type LaneResult<R> = { done: R[]; deferred: number };

export async function runLane<T, R>(
  items: T[],
  opts: {
    concurrency: number;
    worstMs: number;
    budgetMs: number;
    runStart: number;
    now?: () => number;
  },
  work: (item: T) => Promise<R>,
): Promise<LaneResult<R>> {
  const now = opts.now ?? Date.now;
  const done: R[] = [];
  let next = 0;
  let stopped = false;

  const worker = async () => {
    while (!stopped && next < items.length) {
      if (now() - opts.runStart + opts.worstMs > opts.budgetMs) {
        stopped = true;
        return;
      }
      const item = items[next++];
      done.push(await work(item));
    }
  };

  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(opts.concurrency, items.length)) }, worker),
  );
  return { done, deferred: items.length - next };
}
