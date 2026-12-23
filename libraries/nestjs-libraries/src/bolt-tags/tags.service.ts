// Bolt Advantage: post tags (the colored labels on calendar posts) for bots —
// make, rename and delete tags, and change the tags on posts that already
// exist. The editor has its own way in; both use the same two tables.
import { Injectable } from '@nestjs/common';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

export const TAG_COLOR = '#942828'; // what the editor's color picker starts at
export const TAG_NAME_MAX = 60;
export const TAG_POSTS_MAX = 200;
export const TAG_ACTIONS = ['add', 'remove', 'set'] as const;
export type TagAction = (typeof TAG_ACTIONS)[number];
export type PostTag = { id: string; name: string; color: string };

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

export function cleanTagName(name: unknown) {
  const clean = typeof name === 'string' ? name.replace(/\s+/g, ' ').trim() : '';
  if (!clean) throw new Error('A tag needs a name');
  if (clean.length > TAG_NAME_MAX) throw new Error(`Tag names can be up to ${TAG_NAME_MAX} characters`);
  return clean;
}

export function cleanTagColor(color: unknown) {
  if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color.trim())) throw new Error('Send the color as a hex code, like #942828');
  return color.trim().toLowerCase();
}

/** Tag names or ids → the tags. An unknown one is an error, so a typo is never dropped silently. */
export function pickTags(all: PostTag[], wanted: unknown): PostTag[] {
  if (!Array.isArray(wanted)) throw new Error('Send tags as a list of tag names or ids');
  const picked = new Map<string, PostTag>();
  const missing: string[] = [];
  for (const w of wanted.map(String)) {
    const tag = all.find((t) => t.id === w) || all.find((t) => t.name === w) || all.find((t) => same(t.name, w));
    if (tag) picked.set(tag.id, tag);
    else missing.push(w);
  }
  if (missing.length) {
    throw new Error(
      `No such tag: ${missing.join(', ')}. ${all.length ? `Existing tags: ${all.map((t) => t.name).join(', ')}. ` : 'There are no tags yet. '}Create it first.`
    );
  }
  return [...picked.values()];
}

@Injectable()
export class TagsService {
  constructor(private _prisma: PrismaService) {}

  list(orgId: string): Promise<PostTag[]> {
    return this._prisma.tags.findMany({
      where: { orgId, deletedAt: null },
      orderBy: { createdAt: 'asc' },
      select: { id: true, name: true, color: true },
    });
  }

  async pick(orgId: string, wanted: unknown) {
    return pickTags(await this.list(orgId), wanted);
  }

  /** Asking for a name that exists returns that tag, so a bot that repeats itself makes no duplicates. */
  async create(orgId: string, input: { name?: unknown; color?: unknown }) {
    const name = cleanTagName(input.name);
    const color = input.color === undefined ? TAG_COLOR : cleanTagColor(input.color);
    const existing = (await this.list(orgId)).find((t) => same(t.name, name));
    if (existing) return { ...existing, created: false };
    const tag = await this._prisma.tags.create({ data: { orgId, name, color }, select: { id: true, name: true, color: true } });
    return { ...tag, created: true };
  }

  async update(orgId: string, id: string, input: { name?: unknown; color?: unknown }) {
    const all = await this.list(orgId);
    if (!all.some((t) => t.id === id)) throw new Error('Tag not found');
    const data = {
      ...(input.name === undefined ? {} : { name: cleanTagName(input.name) }),
      ...(input.color === undefined ? {} : { color: cleanTagColor(input.color) }),
    };
    if (!Object.keys(data).length) throw new Error('Send a new name or color');
    if (data.name && all.some((t) => t.id !== id && same(t.name, data.name!))) throw new Error(`There is already a tag named ${data.name}`);
    return this._prisma.tags.update({ where: { id, orgId }, data, select: { id: true, name: true, color: true } });
  }

  /** Deletes the tag and takes it off every post, like the editor does. The posts stay. */
  async remove(orgId: string, id: string) {
    const tag = (await this.list(orgId)).find((t) => t.id === id);
    if (!tag) throw new Error('Tag not found');
    const [, off] = await this._prisma.$transaction([
      this._prisma.tags.update({ where: { id, orgId }, data: { deletedAt: new Date() } }),
      this._prisma.tagsPosts.deleteMany({ where: { tagId: id } }),
    ]);
    return { ...tag, deleted: true, takenOffPosts: off.count };
  }

  /**
   * Post ids (or groups) → the first post of every channel they were made
   * with. Tags belong to the whole post in the editor, and sit on the first
   * post of each channel's thread.
   */
  private async roots(organizationId: string, ids: string[]) {
    const found = await this._prisma.post.findMany({
      where: { organizationId, deletedAt: null, OR: [{ id: { in: ids } }, { group: { in: ids } }] },
      select: { id: true, group: true, batchId: true },
    });
    const missing = ids.filter((id) => !found.some((p) => p.id === id || p.group === id));
    if (missing.length) throw new Error(`Post not found: ${missing.join(', ')}`);
    const batches = [...new Set(found.map((p) => p.batchId).filter((b): b is string => !!b))];
    return this._prisma.post.findMany({
      where: {
        organizationId,
        deletedAt: null,
        parentPostId: null,
        OR: [{ group: { in: [...new Set(found.map((p) => p.group))] } }, ...(batches.length ? [{ batchId: { in: batches } }] : [])],
      },
      orderBy: [{ publishDate: 'asc' }, { id: 'asc' }],
      select: { id: true },
    });
  }

  private async withTags(ids: string[]) {
    const posts = await this._prisma.post.findMany({
      where: { id: { in: ids } },
      orderBy: [{ publishDate: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        integrationId: true,
        tags: { where: { tag: { deletedAt: null } }, select: { tag: { select: { id: true, name: true, color: true } } } },
      },
    });
    return posts.map((p) => ({ postId: p.id, integrationId: p.integrationId, tags: p.tags.map((t) => t.tag) }));
  }

  private ids(postIds: unknown) {
    const ids = Array.isArray(postIds) ? [...new Set(postIds.map(String).filter(Boolean))] : [];
    if (!ids.length) throw new Error('Send at least one post id');
    if (ids.length > TAG_POSTS_MAX) throw new Error(`Send up to ${TAG_POSTS_MAX} posts at a time`);
    return ids;
  }

  async onPosts(orgId: string, postIds: unknown) {
    return this.withTags((await this.roots(orgId, this.ids(postIds))).map((p) => p.id));
  }

  /** add, remove, or set (exactly these; an empty list clears them). Nothing changes if any post or tag is unknown. */
  async change(orgId: string, postIds: unknown, action: unknown, wanted: unknown) {
    if (!TAG_ACTIONS.includes(action as TagAction)) throw new Error(`action must be one of: ${TAG_ACTIONS.join(', ')}`);
    const ids = this.ids(postIds);
    const tagIds = (await this.pick(orgId, wanted)).map((t) => t.id);
    if (!tagIds.length && action !== 'set') throw new Error('Send at least one tag');
    const roots = (await this.roots(orgId, ids)).map((p) => p.id);

    const off =
      action === 'remove'
        ? [this._prisma.tagsPosts.deleteMany({ where: { postId: { in: roots }, tagId: { in: tagIds } } })]
        : action === 'set'
        ? [this._prisma.tagsPosts.deleteMany({ where: { postId: { in: roots }, tagId: { notIn: tagIds } } })]
        : [];
    const on =
      action === 'remove' || !tagIds.length
        ? []
        : [
            this._prisma.tagsPosts.createMany({
              data: roots.flatMap((postId) => tagIds.map((tagId) => ({ postId, tagId }))),
              skipDuplicates: true,
            }),
          ];
    await this._prisma.$transaction([...off, ...on]);
    return this.withTags(roots);
  }
}
