import { DEFAULT_SCHEDULES, isPullDue, lastSlot, mergeSchedules, nextSlot, normalizePullTime, pullTimeFor, saveXSchedules } from './x-schedules';

const CHI = 'America/Chicago';
// Friday 4 PM Chicago
const FRI_4PM = { days: [5], minute: 16 * 60 };

describe('X pull schedules', () => {
  it('defaults to Friday 4 PM for stats and Monday 8 AM for followers', () => {
    expect(DEFAULT_SCHEDULES.stats.default).toEqual(FRI_4PM);
    expect(DEFAULT_SCHEDULES.follows.default).toEqual({ days: [1], minute: 480 });
    expect(mergeSchedules(null)).toEqual(DEFAULT_SCHEDULES);
  });

  it('accepts only real days and times', () => {
    expect(normalizePullTime({ days: [5, 1, 5], minute: 900 })).toEqual({ days: [1, 5], minute: 900 });
    expect(normalizePullTime({ days: [], minute: 0 })).toEqual({ days: [], minute: 0 });
    expect(normalizePullTime({ days: [7], minute: 0 })).toBeNull();
    expect(normalizePullTime({ days: [1], minute: 1440 })).toBeNull();
    expect(normalizePullTime({ minute: 3 })).toBeNull();
  });

  it("uses a client's own time, else the default", () => {
    const s = mergeSchedules({ stats: { clients: { acme: { days: [1], minute: 900 }, bad: { days: [9], minute: 0 } } } });
    expect(pullTimeFor(s, 'stats', 'acme')).toEqual({ days: [1], minute: 900 });
    expect(pullTimeFor(s, 'stats', 'other')).toEqual(FRI_4PM);
    expect(pullTimeFor(s, 'stats', null)).toEqual(FRI_4PM);
    expect(s.stats.clients.bad).toBeUndefined();
  });

  it('finds the last and next time in the local time zone', () => {
    // Saturday Dec 19 2026, 10:00 Chicago (16:00 UTC)
    const sat = new Date('2026-12-19T16:00:00Z');
    expect(lastSlot(sat, FRI_4PM, CHI)?.toISOString()).toBe('2026-12-18T22:00:00.000Z');
    expect(nextSlot(sat, FRI_4PM, CHI)?.toISOString()).toBe('2026-12-25T22:00:00.000Z');
    // exactly at the time counts as passed
    expect(lastSlot(new Date('2026-12-18T22:00:00Z'), FRI_4PM, CHI)?.toISOString()).toBe('2026-12-18T22:00:00.000Z');
    // no days = never
    expect(lastSlot(sat, { days: [], minute: 0 }, CHI)).toBeNull();
    expect(nextSlot(sat, { days: [], minute: 0 }, CHI)).toBeNull();
  });

  it('is due once per scheduled time', () => {
    const fri5pm = new Date('2026-12-18T23:00:00Z');
    expect(isPullDue(fri5pm, new Date('2026-12-11T23:00:00Z'), FRI_4PM, CHI)).toBe(true);
    // pulled at 4:10 PM: done until next Friday
    expect(isPullDue(fri5pm, new Date('2026-12-18T22:10:00Z'), FRI_4PM, CHI)).toBe(false);
    // Friday 3 PM: this week's time hasn't come yet, last week's was pulled
    expect(isPullDue(new Date('2026-12-18T21:00:00Z'), new Date('2026-12-11T22:05:00Z'), FRI_4PM, CHI)).toBe(false);
    expect(isPullDue(fri5pm, null, FRI_4PM, CHI)).toBe(true);
  });

  it("saves this workspace's clients and keeps other workspaces' times", async () => {
    let setting: string | null = JSON.stringify({ stats: { clients: { theirs: { days: [2], minute: 60 }, mineOld: { days: [3], minute: 60 } } } });
    const prisma: any = {
      boltSetting: {
        findUnique: jest.fn(async () => (setting ? { value: setting } : null)),
        upsert: jest.fn(async ({ create }: any) => (setting = create.value)),
      },
    };
    const mine = new Set(['mineOld', 'mineNew']);
    await expect(saveXSchedules(prisma, { stats: { clients: { stranger: FRI_4PM } } }, mine)).rejects.toThrow('your clients');
    await expect(saveXSchedules(prisma, { follows: { default: { days: [8], minute: 0 } } }, mine)).rejects.toThrow('days and a time');
    const s = await saveXSchedules(prisma, { stats: { default: { days: [4], minute: 900 }, clients: { mineNew: { days: [1], minute: 900 } } } }, mine);
    expect(s.stats.default).toEqual({ days: [4], minute: 900 });
    expect(Object.keys(s.stats.clients).sort()).toEqual(['mineNew', 'theirs']);
    expect(s.follows).toEqual(DEFAULT_SCHEDULES.follows);
  });
});
