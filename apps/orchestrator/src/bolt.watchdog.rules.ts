// Bolt Advantage: when the worker counts as stuck (kept apart for tests).
export function isStale(o: { now: number; started: number; lastBeat: number; staleMs: number }) {
  // a fresh worker gets the same grace before it's judged
  if (o.now - o.started < o.staleMs) return false;
  return o.now - o.lastBeat >= o.staleMs;
}
