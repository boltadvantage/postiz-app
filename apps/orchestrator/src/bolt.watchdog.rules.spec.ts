import { isStale } from './bolt.watchdog.rules';

const M = 60_000;
describe('isStale', () => {
  it('gives a fresh worker time', () => {
    expect(isStale({ now: 30 * M, started: 0, lastBeat: 0, staleMs: 45 * M })).toBe(false);
  });
  it('is fine while beats keep coming', () => {
    expect(isStale({ now: 300 * M, started: 0, lastBeat: 290 * M, staleMs: 45 * M })).toBe(false);
  });
  it('is stuck when beats stop', () => {
    expect(isStale({ now: 300 * M, started: 0, lastBeat: 250 * M, staleMs: 45 * M })).toBe(true);
    expect(isStale({ now: 50 * M, started: 0, lastBeat: 0, staleMs: 45 * M })).toBe(true);
  });
});
