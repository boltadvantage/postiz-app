// Bolt Advantage: "written by any of these people" as one id list per platform.
// One condition per person is what made the inbox crawl: the database checked
// every comment against every muted person, one at a time.
type Who = { platform: string; authorId: string };

export function anyOf(people: Who[], field: 'authorId' | 'peerId' = 'authorId'): any[] {
  const ids = new Map<string, Set<string>>();
  for (const p of people) ids.set(p.platform, (ids.get(p.platform) || new Set<string>()).add(p.authorId));
  return [...ids].map(([platform, set]) => ({ platform, [field]: { in: [...set] } }));
}

/** The people a filter has to know about (muted, plus tagged when filtering by tag), not everyone who ever wrote. */
export const filterPeople = (organizationId: string, f: { tag?: string }) => ({
  organizationId,
  ...(f.tag ? { OR: [{ muted: true }, { tags: { not: '[]' } }] } : { muted: true }),
});
