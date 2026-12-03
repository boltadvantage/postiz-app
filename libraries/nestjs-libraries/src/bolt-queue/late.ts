// Bolt Advantage: how late a scheduled post may be before it goes back into
// its channel's queue instead of out at once (after the worker was down).
// BOLT_LATE_REQUEUE_MINUTES, default 120; 0 turns it off.
export function lateMinutes(env = process.env.BOLT_LATE_REQUEUE_MINUTES) {
  if (env === undefined || env.trim() === '') return 120;
  const n = Number(env);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : 120;
}

const chains = new Map<string, Promise<unknown>>();

/** Runs fn after every earlier fn with the same key has finished (one process). */
export function serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const before = chains.get(key) || Promise.resolve();
  const run = before.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}
