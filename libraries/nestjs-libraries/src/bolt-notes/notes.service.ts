// Bolt Advantage: private team notes on posts. One note per post, shared by
// all of its channels (keyed by the post's group). Kept apart from the post
// text so it can never be published.
import { Injectable } from '@nestjs/common';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

export const NOTE_MAX = 5000;

export function cleanNote(text: unknown) {
  return String(text ?? '').replace(/\r\n/g, '\n').trim().slice(0, NOTE_MAX);
}

@Injectable()
export class NotesService {
  constructor(private _prisma: PrismaService) {}

  private async groupExists(organizationId: string, group: string) {
    return !!(await this._prisma.post.findFirst({ where: { organizationId, group, deletedAt: null }, select: { id: true } }));
  }

  /** A post id or a group → the group (bots know posts by id). */
  async groupOf(organizationId: string, idOrGroup: string) {
    const post = await this._prisma.post.findFirst({
      where: { organizationId, deletedAt: null, OR: [{ id: idOrGroup }, { group: idOrGroup }] },
      select: { group: true },
    });
    if (!post) throw new Error('Post not found');
    return post.group;
  }

  async get(organizationId: string, group: string) {
    const n = await this._prisma.boltPostNote.findUnique({ where: { organizationId_group: { organizationId, group } } });
    return { group, text: n?.text || '', updatedBy: n?.updatedBy || null, updatedAt: n?.updatedAt || null };
  }

  /** Empty text removes the note. */
  async set(organizationId: string, group: string, text: unknown, updatedBy?: string | null) {
    const clean = cleanNote(text);
    if (!clean) {
      await this._prisma.boltPostNote.deleteMany({ where: { organizationId, group } });
      return { group, text: '', updatedBy: null, updatedAt: null };
    }
    if (!(await this.groupExists(organizationId, group))) throw new Error('Post not found');
    const n = await this._prisma.boltPostNote.upsert({
      where: { organizationId_group: { organizationId, group } },
      create: { organizationId, group, text: clean, updatedBy: updatedBy || null },
      update: { text: clean, updatedBy: updatedBy || null },
    });
    return { group, text: n.text, updatedBy: n.updatedBy, updatedAt: n.updatedAt };
  }

  /** Every note in the workspace (for the calendar's markers), newest first. */
  async all(organizationId: string) {
    const rows = await this._prisma.boltPostNote.findMany({
      where: { organizationId },
      orderBy: { updatedAt: 'desc' },
      take: 3000,
      select: { group: true, text: true, updatedBy: true },
    });
    return Object.fromEntries(rows.map((r) => [r.group, { text: r.text.slice(0, 500), updatedBy: r.updatedBy }]));
  }
}
