import { anyOf, filterPeople } from './people.filter';

describe('people filters', () => {
  it('makes one id list per platform, without repeats', () => {
    const people = [
      { platform: 'facebook', authorId: '1' },
      { platform: 'facebook', authorId: '2' },
      { platform: 'facebook', authorId: '1' },
      { platform: 'x', authorId: '1' },
    ];
    expect(anyOf(people)).toEqual([
      { platform: 'facebook', authorId: { in: ['1', '2'] } },
      { platform: 'x', authorId: { in: ['1'] } },
    ]);
    expect(anyOf(people.slice(3), 'peerId')).toEqual([{ platform: 'x', peerId: { in: ['1'] } }]);
    expect(anyOf([])).toEqual([]);
  });

  it('loads tagged people only when filtering by a tag', () => {
    expect(filterPeople('o', {})).toEqual({ organizationId: 'o', muted: true });
    expect(filterPeople('o', { tag: 'vip' })).toEqual({ organizationId: 'o', OR: [{ muted: true }, { tags: { not: '[]' } }] });
  });
});
