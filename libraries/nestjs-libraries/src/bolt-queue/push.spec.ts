import { planPushBack } from './slots';

const t = (h: number) => new Date(Date.UTC(2026, 11, 5, h, 0));

describe('planPushBack', () => {
  const slots = [t(9), t(12), t(15), t(18)];

  it('front is free already: nothing moves', () => {
    expect(planPushBack(slots, [{ id: 'a', at: t(12) }])).toEqual({ front: t(9), moves: [] });
  });

  it('pushes each queued post back one queue time', () => {
    const r = planPushBack(slots, [{ id: 'a', at: t(9) }, { id: 'b', at: t(12) }]);
    expect(r.front).toEqual(t(9));
    expect(r.moves).toEqual([
      { id: 'a', from: t(9), to: t(12) },
      { id: 'b', from: t(12), to: t(15) },
    ]);
  });

  it('stops at the first open time', () => {
    const r = planPushBack(slots, [{ id: 'a', at: t(9) }, { id: 'c', at: t(18) }]);
    expect(r.moves).toEqual([{ id: 'a', from: t(9), to: t(12) }]);
  });

  it('skips the time of a repeating post and leaves it there', () => {
    const r = planPushBack(slots, [{ id: 'r', at: t(9), fixed: true }, { id: 'a', at: t(12) }]);
    expect(r.front).toEqual(t(12));
    expect(r.moves).toEqual([{ id: 'a', from: t(12), to: t(15) }]);
  });

  it('jumps over a repeating post while pushing', () => {
    const r = planPushBack(slots, [{ id: 'a', at: t(9) }, { id: 'r', at: t(12), fixed: true }]);
    expect(r.moves).toEqual([{ id: 'a', from: t(9), to: t(15) }]);
  });

  it('ignores posts at custom times', () => {
    const r = planPushBack(slots, [{ id: 'x', at: new Date(Date.UTC(2026, 11, 5, 9, 30)) }]);
    expect(r).toEqual({ front: t(9), moves: [] });
  });

  it('no room when every known time is full', () => {
    const r = planPushBack([t(9), t(12)], [{ id: 'a', at: t(9) }, { id: 'b', at: t(12) }]);
    expect(r).toEqual({ front: null, moves: [] });
  });

  it('no queue times', () => {
    expect(planPushBack([], [])).toEqual({ front: null, moves: [] });
  });
});
