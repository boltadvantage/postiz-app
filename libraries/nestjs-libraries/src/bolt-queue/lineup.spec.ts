import { isQueueTime, planLineUp } from './slots';

const t = (h: number, d = 24) => new Date(Date.UTC(2026, 11, d, h, 0));
const plan = (slots: Date[], posts: { id: string; at: Date; fixed?: boolean }[], ids: string[]) => {
  const m = planLineUp(slots, posts, new Set(ids), 'UTC');
  return m && Object.fromEntries(m.map((x) => [x.id, `${x.to.getUTCDate()}/${x.to.getUTCHours()}`]));
};
const slots = [t(9), t(11), t(15), t(9, 25), t(11, 25), t(15, 25), t(9, 26), t(9, 27)];

describe('planLineUp', () => {
  it('10 becomes 9: the queued post follows', () => {
    expect(plan([t(9)], [{ id: 'a', at: t(10) }], ['a'])).toEqual({ a: '24/9' });
  });
  it('fills the times in order, over days, whatever the old times were', () => {
    const posts = [{ id: 'a', at: t(8) }, { id: 'b', at: t(10) }, { id: 'c', at: t(14) }, { id: 'd', at: t(8, 25) }];
    expect(plan(slots, posts, ['a', 'b', 'c', 'd'])).toEqual({ a: '24/9', b: '24/11', c: '24/15', d: '25/9' });
    expect(plan([t(9), t(9, 25), t(9, 26), t(9, 27)], posts, ['a', 'b', 'c', 'd'])).toEqual({ a: '24/9', b: '25/9', c: '26/9', d: '27/9' });
  });
  it('unmixes old and new times', () => {
    const posts = [{ id: 'old1', at: t(8) }, { id: 'new', at: t(9) }, { id: 'old2', at: t(10) }];
    expect(plan(slots, posts, ['old1', 'old2'])).toEqual({ old1: '24/9', new: '24/11', old2: '24/15' });
  });
  it('keeps a post spaced out past an unused queue day on its day', () => {
    expect(plan(slots, [{ id: 'a', at: t(8) }, { id: 'later', at: t(8, 27) }], ['a', 'later'])).toEqual({ a: '24/9', later: '27/9' });
    expect(plan(slots, [{ id: 'later', at: t(8, 26) }], ['later'])).toEqual({ later: '26/9' });
  });
  it('leaves posts that are not included', () => {
    expect(plan(slots, [{ id: 'mine', at: t(12) }, { id: 'b', at: t(14) }], ['b'])).toEqual({ b: '24/9' });
  });
  it('never uses the time of a fixed post, or one time twice', () => {
    const posts = [{ id: 'r', at: t(9), fixed: true }, { id: 'a', at: t(8) }, { id: 'b', at: t(8) }];
    expect(plan(slots, posts, ['a', 'b'])).toEqual({ a: '24/11', b: '24/15' });
  });
  it('says so when there is no room', () => {
    expect(plan([t(9)], [{ id: 'a', at: t(8) }, { id: 'b', at: t(10) }], ['a', 'b'])).toBeNull();
  });
});

describe('isQueueTime', () => {
  const q = { slots: [{ day: 4, minute: 540 }], timeZone: 'America/Chicago', daysOff: [] as string[] };
  it('goes by the local time of the queue, and skips days off', () => {
    expect(isQueueTime(q, t(15))).toBe(true); // Thu 9 AM in Chicago
    expect(isQueueTime(q, t(9))).toBe(false);
    expect(isQueueTime({ ...q, daysOff: ['2026-12-24'] }, t(15))).toBe(false);
  });
});
