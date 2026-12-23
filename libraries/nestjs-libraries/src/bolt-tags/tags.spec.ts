jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { cleanTagColor, cleanTagName, pickTags, TAG_NAME_MAX } from './tags.service';

const all = [
  { id: 'a1', name: 'Campaign', color: '#942828' },
  { id: 'b2', name: 'Official Side', color: '#112233' },
];

describe('post tags for bots', () => {
  it('finds tags by name, any case, or by id, once each', () => {
    expect(pickTags(all, ['campaign', 'b2', 'Campaign']).map((t) => t.id)).toEqual(['a1', 'b2']);
  });
  it('prefers the exact spelling when two tags differ only by case', () => {
    expect(pickTags([...all, { id: 'c3', name: 'campaign', color: '#000000' }], ['campaign'])[0].id).toBe('c3');
  });
  it('refuses an unknown tag and says what exists', () => {
    expect(() => pickTags(all, ['Campaign', 'Campain'])).toThrow(/No such tag: Campain\. Existing tags: Campaign, Official Side/);
    expect(() => pickTags(all, 'Campaign')).toThrow(/list/);
  });
  it('allows an empty list, to clear tags', () => {
    expect(pickTags(all, [])).toEqual([]);
  });
  it('cleans names', () => {
    expect(cleanTagName('  Official \n Side ')).toBe('Official Side');
    expect(() => cleanTagName('  ')).toThrow();
    expect(() => cleanTagName('x'.repeat(TAG_NAME_MAX + 1))).toThrow();
  });
  it('only takes hex colors, since the color goes into the page style', () => {
    expect(cleanTagColor('#AABBCC')).toBe('#aabbcc');
    expect(() => cleanTagColor('red')).toThrow();
    expect(() => cleanTagColor('#fff;background:url(x)')).toThrow();
  });
});
