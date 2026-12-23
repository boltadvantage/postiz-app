import { planMove, repeatTimes } from './slots';

const t = (h: number, d = 5) => new Date(Date.UTC(2026, 11, d, h, 0));
const hour = (h: number) => ({ from: t(h), to: t(h + 1) });
const slots = [t(8), t(10), t(14), t(18)];
const a = { id: 'a', at: t(8) };
const b = { id: 'b', at: t(10) };
const c = { id: 'c', at: t(14) };
const d = { id: 'd', at: t(18) };
const result = (r: ReturnType<typeof planMove>) => Object.fromEntries(r.moves.map((m) => [m.id, m.to.getUTCHours()]));

describe('planMove', () => {
  it('10 up to 8: the 8 goes to 10', () => {
    const r = planMove(slots, [a, b, c], 'b', hour(8));
    expect(r.status).toBe('moved');
    expect(result(r)).toEqual({ b: 8, a: 10 });
  });
  it('14 up to 8: 8 goes to 10 and 10 to 14, later ones stay', () => {
    expect(result(planMove(slots, [a, b, c, d], 'c', hour(8)))).toEqual({ c: 8, a: 10, b: 14 });
  });
  it('down: the ones in between move up', () => {
    expect(result(planMove(slots, [a, b, c, d], 'a', hour(14)))).toEqual({ a: 14, b: 8, c: 10 });
  });
  it('takes the earlier time when the window runs on past its own (list view)', () => {
    const restOfDay = { from: t(8), to: t(0, 6) };
    expect(result(planMove(slots, [a, b, c], 'b', restOfDay))).toEqual({ b: 8, a: 10 });
    expect(result(planMove(slots, [a, b, c], 'a', { from: t(14), to: t(0, 6) }))).toEqual({ a: 14, b: 8, c: 10 });
  });
  it('an open time absorbs the shift', () => {
    expect(result(planMove(slots, [a, c, d], 'd', hour(8)))).toEqual({ d: 8, a: 10 });
  });
  it('an open target just takes the post', () => {
    expect(result(planMove(slots, [b, c], 'c', hour(8)))).toEqual({ c: 8 });
  });
  it('a whole day means its first queue time', () => {
    const days = [t(8, 5), t(10, 5), t(8, 6)];
    const r = planMove(days, [a, b, { id: 'x', at: t(8, 6) }], 'x', { from: t(0, 5), to: t(0, 6) });
    expect(r.moves.map((m) => [m.id, m.to])).toEqual([['x', t(8, 5)], ['a', t(10, 5)], ['b', t(8, 6)]]);
  });
  it('a repeating post keeps its time and is stepped over', () => {
    const posts = [a, { id: 'r', at: t(10), fixed: true }, c];
    expect(result(planMove(slots, posts, 'c', hour(8)))).toEqual({ c: 8, a: 14 });
    expect(planMove(slots, posts, 'c', hour(10))).toEqual({ status: 'repeating', moves: [] });
  });
  it('changes nothing for a drop in place, off the queue times, or of a custom-time post', () => {
    expect(planMove(slots, [a], 'a', hour(8))).toMatchObject({ status: 'same', moves: [] });
    expect(planMove(slots, [a], 'a', hour(12))).toEqual({ status: 'no-slot', moves: [] });
    expect(planMove(slots, [a, { id: 'x', at: t(9) }], 'x', hour(8))).toEqual({ status: 'custom', moves: [] });
    expect(planMove(slots, [a], 'gone', hour(8)).status).toBe('custom');
  });
  it('leaves posts at custom times alone', () => {
    expect(result(planMove(slots, [a, { id: 'x', at: t(9) }, b], 'b', hour(8)))).toEqual({ b: 8, a: 10 });
  });
});

describe('repeatTimes', () => {
  it('finds later repeats, not earlier times', () => {
    expect(repeatTimes([t(8, 4), t(8, 5), t(8, 6), t(8, 7)], t(8, 5), 2)).toEqual([t(8, 5), t(8, 7)]);
  });
});
