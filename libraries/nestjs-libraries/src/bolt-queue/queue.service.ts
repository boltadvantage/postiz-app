// Bolt Advantage: per-channel posting queues with per-weekday times and
// suggestions from saved analytics.
import { Injectable } from '@nestjs/common';
import dayjs from 'dayjs';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { BoltAnalyticsQueries } from '@gitroom/nestjs-libraries/bolt-analytics/bolt-analytics.queries';
import dayjsTz from 'dayjs/plugin/timezone';
import dayjsUtc from 'dayjs/plugin/utc';
import {
  isQueueTime,
  isValidTimeZone,
  minuteKey,
  nextSlots,
  normalizeDaysOff,
  normalizePerDay,
  normalizeSlots,
  pickDayTimes,
  planLineUp,
  planMove,
  planPushBack,
  repeatTimes,
  QueuedPost,
  Slot,
} from '@gitroom/nestjs-libraries/bolt-queue/slots';

dayjs.extend(dayjsUtc);
dayjs.extend(dayjsTz);

const HORIZON_DAYS = 90;
// below this many posts with stats, a channel's own pattern is mostly noise
const MIN_CHANNEL_SAMPLE = 20;

export type Suggestion = {
  day: number;
  minute: number;
  posts: number;
  avgEngagement: number;
  /** cautious score vs the average engagement per post, e.g. 0.45 = 45% better */
  lift: number;
};

/** Turn a best-times grid into ranked suggestions per weekday. */
export function rankSuggestions(
  grid: Array<{ weekday: number; hour: number; posts: number; avgEngagement: number; score: number }>,
  perDay = 3,
  minPosts = 2,
  /** the (recency-weighted) average engagement per post; same baseline the picker uses */
  overall?: number
): Suggestion[] {
  const totalPosts = grid.reduce((s, g) => s + g.posts, 0);
  const avg =
    overall ?? (totalPosts ? grid.reduce((s, g) => s + g.avgEngagement * g.posts, 0) / totalPosts : 0);
  // rank on the cautious score and only suggest slots that beat the average
  const out: Suggestion[] = [];
  for (let day = 0; day < 7; day++) {
    grid
      .filter((g) => g.weekday === day && g.posts >= minPosts && g.score > avg)
      .sort((a, b) => b.score - a.score || b.posts - a.posts)
      .slice(0, perDay)
      .forEach((g) =>
        out.push({
          day,
          minute: g.hour * 60,
          posts: g.posts,
          avgEngagement: g.avgEngagement,
          lift: avg ? Math.round((g.score / avg - 1) * 100) / 100 : 0,
        })
      );
  }
  return out.sort((a, b) => a.day - b.day || a.minute - b.minute);
}

@Injectable()
export class QueueService {
  constructor(
    private _prisma: PrismaService,
    private _analytics: BoltAnalyticsQueries
  ) {}

  private channels(organizationId: string) {
    return this._prisma.integration.findMany({
      where: { organizationId, deletedAt: null, disabled: false, type: 'social', inBetweenSteps: false },
      select: { id: true, name: true, picture: true, providerIdentifier: true },
      orderBy: { createdAt: 'asc' },
    });
  }

  private async load(integrationId: string) {
    const q = await this._prisma.channelQueue.findUnique({ where: { integrationId } });
    if (!q) return null;
    const parse = (v: string, fallback: unknown) => {
      try {
        return JSON.parse(v);
      } catch {
        return fallback;
      }
    };
    return {
      ...q,
      slots: normalizeSlots(parse(q.slots, [])),
      daysOff: normalizeDaysOff(parse(q.daysOff, [])),
      perDay: normalizePerDay(parse(q.perDay, {})),
    };
  }

  /** Minutes already used by this channel's scheduled or published posts. */
  private async taken(integrationId: string, from: Date) {
    const posts = await this._prisma.post.findMany({
      where: {
        integrationId,
        deletedAt: null,
        parentPostId: null,
        state: { in: ['QUEUE', 'PUBLISHED'] },
        publishDate: { gte: from, lte: dayjs(from).add(HORIZON_DAYS, 'day').toDate() },
      },
      select: { publishDate: true },
    });
    return new Set(posts.map((p) => minuteKey(p.publishDate)));
  }

  /** Next free queue times for one channel, or null when it has no active queue. */
  async next(organizationId: string, integrationId: string, count = 1, from = new Date()) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId || q.paused || q.slots.length === 0) {
      return null;
    }
    return nextSlots({
      slots: q.slots,
      timeZone: q.timeZone,
      from,
      taken: await this.taken(integrationId, from),
      count,
      horizonDays: HORIZON_DAYS,
      daysOff: new Set(q.daysOff),
    });
  }

  /**
   * Plan "add to the front": the channel's first queue time (at least 5
   * minutes out, so a post about to go isn't moved) and which queued posts move
   * back one queue time to free it. `postId` is a post that is already scheduled
   * and about to take the front: its own time counts as open, so only the posts
   * ahead of it move. Null when the channel has no active queue.
   */
  async frontPlan(organizationId: string, integrationId: string, postId?: string, now = new Date()) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId || q.paused || q.slots.length === 0) {
      return null;
    }
    const from = dayjs(now).add(5, 'minute').toDate();
    const slotTimes = nextSlots({ slots: q.slots, timeZone: q.timeZone, from, count: 5000, horizonDays: HORIZON_DAYS, daysOff: new Set(q.daysOff) });
    const posts = await this._prisma.post.findMany({
      where: {
        integrationId,
        organizationId,
        deletedAt: null,
        parentPostId: null,
        state: 'QUEUE',
        publishDate: { gte: from, lte: dayjs(from).add(HORIZON_DAYS + 1, 'day').toDate() },
        ...(postId ? { id: { not: postId } } : {}),
      },
      select: { id: true, publishDate: true, intervalInDays: true },
    });
    return planPushBack(
      slotTimes,
      posts.map((p) => ({ id: p.id, at: p.publishDate, fixed: !!p.intervalInDays }))
    );
  }

  /**
   * Plan dragging a queued post to the first queue time in a window (see
   * planMove). Null when the post isn't a waiting scheduled post.
   */
  async movePlan(organizationId: string, postId: string, window: { from: Date; to: Date }, now = new Date()) {
    const post = await this._prisma.post.findFirst({
      where: { id: postId, organizationId, deletedAt: null, parentPostId: null, state: 'QUEUE', publishDate: { gt: now } },
      select: { id: true, integrationId: true, intervalInDays: true },
    });
    if (!post?.integrationId) return null;
    const q = await this.load(post.integrationId);
    if (post.intervalInDays || !q || q.organizationId !== organizationId || q.paused || !q.slots.length) {
      return { status: 'custom' as const, moves: [] };
    }
    const { slotTimes, posts } = await this.upcoming(organizationId, post.integrationId, q, now);
    return planMove(slotTimes, posts, postId, window);
  }

  /** A channel's coming queue times and scheduled posts; a repeating post counts as fixed at every queue time it lands on. */
  private async upcoming(
    organizationId: string,
    integrationId: string,
    q: { slots: Slot[]; timeZone: string; daysOff: string[] },
    now: Date
  ) {
    // a margin, so a post that is about to go out isn't touched
    const from = dayjs(now).add(1, 'minute').toDate();
    const slotTimes = nextSlots({ slots: q.slots, timeZone: q.timeZone, from, count: 5000, horizonDays: HORIZON_DAYS, daysOff: new Set(q.daysOff) });
    const rows = await this._prisma.post.findMany({
      where: {
        integrationId,
        organizationId,
        deletedAt: null,
        parentPostId: null,
        OR: [
          { state: 'QUEUE', intervalInDays: null, publishDate: { gte: from, lte: dayjs(from).add(HORIZON_DAYS + 1, 'day').toDate() } },
          { state: { in: ['QUEUE', 'PUBLISHED'] }, intervalInDays: { gt: 0 } },
        ],
      },
      select: { id: true, group: true, content: true, publishDate: true, intervalInDays: true },
      orderBy: { publishDate: 'asc' },
    });
    const marks = await this._prisma.boltQueuedPost.findMany({ where: { integrationId } });
    const markedAt = new Map(marks.map((m) => [m.postId, m.at.getTime()]));
    const queued = new Set(rows.filter((p) => !p.intervalInDays && markedAt.get(p.id) === p.publishDate.getTime()).map((p) => p.id));
    const posts: QueuedPost[] = rows.flatMap((p) =>
      p.intervalInDays
        ? repeatTimes(slotTimes, p.publishDate, p.intervalInDays).map((at) => ({ id: p.id, at, fixed: true }))
        : [{ id: p.id, at: p.publishDate }]
    );
    return { slotTimes, posts, rows, queued };
  }

  /**
   * Called whenever a post is (re)scheduled: at one of its channel's queue
   * times it joins the queue, at any other time it leaves it. A post saved
   * again without moving keeps what it was.
   */
  async mark(organizationId: string, postId: string) {
    const post = await this._prisma.post.findFirst({
      where: { id: postId, organizationId, parentPostId: null },
      select: { integrationId: true, publishDate: true, state: true, deletedAt: true, intervalInDays: true },
    });
    if (!post?.integrationId) return;
    if (post.state === 'QUEUE' && !post.deletedAt && !post.intervalInDays) {
      const q = await this.load(post.integrationId);
      if (q && !q.paused && isQueueTime(q, post.publishDate)) {
        const data = { integrationId: post.integrationId, at: post.publishDate };
        await this._prisma.boltQueuedPost.upsert({ where: { postId }, create: { postId, ...data }, update: data });
        return;
      }
    }
    await this._prisma.boltQueuedPost.deleteMany({ where: { postId, NOT: { at: post.publishDate } } });
  }

  /** Adds `queued` to posts: waiting in their channel's queue, rather than scheduled at a time of their own. */
  async withQueued<
    T extends { id: string; state: string; publishDate: Date; intervalInDays?: number | null; integration?: { id: string } | null }
  >(posts: T[], now = new Date()): Promise<(T & { queued: boolean })[]> {
    const waiting = posts.filter((p) => p.state === 'QUEUE' && !p.intervalInDays && p.integration && p.publishDate > now);
    const queued = new Set<string>();
    if (waiting.length) {
      const channels = [...new Set(waiting.map((p) => p.integration!.id))];
      const [queues, marks] = await Promise.all([
        Promise.all(channels.map((id) => this.load(id))),
        this._prisma.boltQueuedPost.findMany({ where: { integrationId: { in: channels } } }),
      ]);
      const markedAt = new Map(marks.map((m) => [m.postId, m.at.getTime()]));
      for (const p of waiting) {
        const q = queues[channels.indexOf(p.integration!.id)];
        if (markedAt.get(p.id) === p.publishDate.getTime() || (q && isQueueTime(q, p.publishDate))) queued.add(p.id);
      }
    }
    return posts.map((p) => ({ ...p, queued: queued.has(p.id) }));
  }

  /**
   * Before a queue's times change: mark every post on them, and return the
   * times to compare with afterwards.
   */
  async beforeChange(organizationId: string, integrationId: string, now: Date) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId || q.paused || !q.slots.length) return '';
    const { slotTimes, posts } = await this.upcoming(organizationId, integrationId, q, now);
    const onTime = new Set(slotTimes.map(minuteKey));
    for (const p of posts.filter((x) => !x.fixed && onTime.has(minuteKey(x.at)))) {
      await this._prisma.boltQueuedPost.upsert({
        where: { postId: p.id },
        create: { postId: p.id, integrationId, at: p.at },
        update: { integrationId, at: p.at },
      });
    }
    return slotTimes.map(minuteKey).join();
  }

  /** After a queue's times changed: where its queued posts go now. Nothing when the times are the same or there are none. */
  async refillPlan(organizationId: string, integrationId: string, before: string, now: Date) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId || q.paused || !q.slots.length) return [];
    const { slotTimes, posts, queued } = await this.upcoming(organizationId, integrationId, q, now);
    if (slotTimes.map(minuteKey).join() === before) return [];
    // a post that isn't in the queue but happens to sit on a new time keeps it
    const line = posts.map((p) => (queued.has(p.id) ? p : { ...p, fixed: true }));
    return planLineUp(slotTimes, line, queued, q.timeZone) || [];
  }

  /**
   * Preview lining a channel's posts up with its queue times (see planLineUp),
   * for posts left behind when the times changed. `include` picks which of the
   * posts outside queue times join in; by default all but those on a day off,
   * which were put there on purpose. Null when the channel has no active queue.
   */
  async lineUpPlan(organizationId: string, integrationId: string, include?: string[], now = new Date()) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId || q.paused || !q.slots.length) return null;
    const { slotTimes, posts, rows, queued } = await this.upcoming(organizationId, integrationId, q, now);
    const onTime = new Set(slotTimes.map(minuteKey));
    const outside = posts
      .filter((p) => !p.fixed && !queued.has(p.id) && !onTime.has(minuteKey(p.at)))
      .map((p) => ({ id: p.id, at: p.at, dayOff: q.daysOff.includes(dayjs(p.at).tz(q.timeZone).format('YYYY-MM-DD')) }));
    const chosen = new Set(outside.filter((p) => (include ? include.includes(p.id) : !p.dayOff)).map((p) => p.id));
    const moves = chosen.size ? planLineUp(slotTimes, posts, new Set([...chosen, ...queued]), q.timeZone) : [];
    const text = new Map(rows.map((r) => [r.id, this.preview(r).text]));
    return {
      timeZone: q.timeZone,
      outside: outside.map((p) => ({ ...p, text: text.get(p.id) || '', included: chosen.has(p.id) })),
      noRoom: !moves,
      moves: (moves || []).map((m) => ({ ...m, text: text.get(m.id) || '' })),
    };
  }

  /** Earliest free queue time across the organization's channels (for "new post"). */
  async earliest(organizationId: string) {
    const queues = await this._prisma.channelQueue.findMany({ where: { organizationId, paused: false } });
    let best: Date | null = null;
    for (const q of queues) {
      const [n] = (await this.next(organizationId, q.integrationId, 1)) || [];
      if (n && (!best || n < best)) {
        best = n;
      }
    }
    return best;
  }

  async list(organizationId: string) {
    const now = new Date();
    const weekEnd = dayjs(now).add(7, 'day').toDate();
    const channels = await this.channels(organizationId);
    return Promise.all(
      channels.map(async (integration) => {
        const queue = await this.load(integration.id);
        const scheduled = await this._prisma.post.findMany({
          where: {
            integrationId: integration.id,
            deletedAt: null,
            parentPostId: null,
            state: 'QUEUE',
            publishDate: { gte: now, lte: weekEnd },
          },
          orderBy: { publishDate: 'asc' },
          select: { id: true, group: true, publishDate: true, content: true },
        });
        // every queue time this week, filled or open
        const allSlots =
          queue && !queue.paused
            ? nextSlots({ slots: queue.slots, timeZone: queue.timeZone, from: now, count: 200, horizonDays: 7, daysOff: new Set(queue.daysOff) })
            : [];
        const byMinute = new Map(scheduled.map((p) => [minuteKey(p.publishDate), p]));
        const week = [
          ...allSlots.map((at) => {
            const post = byMinute.get(minuteKey(at));
            return { at, kind: post ? 'filled' : 'open', post: post ? this.preview(post) : null };
          }),
          // posts scheduled outside queue times still belong in the picture
          ...scheduled
            .filter((p) => !allSlots.some((at) => minuteKey(at) === minuteKey(p.publishDate)))
            .map((p) => ({ at: p.publishDate, kind: 'custom', post: this.preview(p) })),
        ].sort((a, b) => a.at.getTime() - b.at.getTime());
        return {
          integration,
          queue: queue
            ? {
                timeZone: queue.timeZone,
                slots: queue.slots,
                paused: queue.paused,
                daysOff: queue.daysOff,
                perDay: queue.perDay,
                autoAdjust: queue.autoAdjust,
                lastAdjustedAt: queue.lastAdjustedAt,
              }
            : null,
          next: queue ? (await this.next(organizationId, integration.id, 1))?.[0] || null : null,
          week,
        };
      })
    );
  }

  private preview(p: { id: string; group: string; content: string }) {
    return { id: p.id, group: p.group, text: (p.content || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 140) };
  }

  async save(
    organizationId: string,
    integrationId: string,
    body: { timeZone?: string; slots?: unknown; paused?: boolean; daysOff?: unknown; perDay?: unknown; autoAdjust?: boolean }
  ) {
    const integration = await this._prisma.integration.findFirst({
      where: { id: integrationId, organizationId, deletedAt: null },
      select: { id: true },
    });
    if (!integration) {
      throw new Error('Channel not found');
    }
    const timeZone = body.timeZone && isValidTimeZone(body.timeZone) ? body.timeZone : null;
    if (!timeZone) {
      throw new Error('Pick a valid timezone');
    }
    // fields left out keep their saved value (days off are saved on their own)
    const data = {
      timeZone,
      slots: JSON.stringify(normalizeSlots(body.slots)),
      paused: !!body.paused,
      ...(body.daysOff !== undefined ? { daysOff: JSON.stringify(normalizeDaysOff(body.daysOff)) } : {}),
      ...(body.perDay !== undefined ? { perDay: JSON.stringify(normalizePerDay(body.perDay)) } : {}),
      ...(body.autoAdjust !== undefined ? { autoAdjust: !!body.autoAdjust } : {}),
    };
    await this._prisma.channelQueue.upsert({
      where: { integrationId },
      create: { integrationId, organizationId, ...data },
      update: data,
    });
    return this.load(integrationId);
  }

  /** Save only the days off (toggled from the week view without touching other edits). */
  async setDaysOff(organizationId: string, integrationId: string, daysOff: unknown, timeZone?: string) {
    const integration = await this._prisma.integration.findFirst({ where: { id: integrationId, organizationId, deletedAt: null }, select: { id: true } });
    if (!integration) throw new Error('Channel not found');
    const tz = timeZone && isValidTimeZone(timeZone) ? timeZone : 'UTC';
    const value = JSON.stringify(normalizeDaysOff(daysOff));
    await this._prisma.channelQueue.upsert({
      where: { integrationId },
      create: { integrationId, organizationId, timeZone: tz, daysOff: value },
      update: { daysOff: value },
    });
    return this.load(integrationId);
  }

  /**
   * Pick the best times for each weekday from the channel's posts-per-day
   * counts, replacing that day's times. Days with a count of 0 are cleared;
   * days without a count are left as they are.
   */
  async autoPick(organizationId: string, integrationId: string, perDayInput?: unknown) {
    const q = await this.load(integrationId);
    if (!q || q.organizationId !== organizationId) throw new Error('Set up this queue first');
    const perDay = perDayInput !== undefined ? normalizePerDay(perDayInput) : q.perDay;
    const days = Object.keys(perDay).map(Number);
    if (!days.length) throw new Error('Set how many posts you want on at least one day');
    const sug = await this.suggestions(organizationId, integrationId, q.timeZone);
    const overall = sug.overallAvg;
    const slots = [
      ...q.slots.filter((s) => !days.includes(s.day)),
      ...days.flatMap((d) => pickDayTimes(d, sug.grid.filter((g) => g.weekday === d), perDay[d], overall)),
    ];
    await this._prisma.channelQueue.update({
      where: { integrationId },
      data: { slots: JSON.stringify(normalizeSlots(slots)), perDay: JSON.stringify(perDay), lastAdjustedAt: new Date() },
    });
    return this.load(integrationId);
  }

  /**
   * Weekly refresh: queues with "keep times updated" are re-picked on Sunday
   * from 5 AM in their own timezone, once per week.
   */
  async adjustDue(
    now = new Date(),
    /** wraps each change so the channel's queued posts follow it (PostsService.boltChangeQueue) */
    around: (organizationId: string, integrationId: string, change: () => Promise<unknown>) => Promise<unknown> = (_o, _i, change) => change()
  ) {
    const queues = await this._prisma.channelQueue.findMany({ where: { autoAdjust: true } });
    let adjusted = 0;
    for (const q of queues) {
      if (!isValidTimeZone(q.timeZone)) continue;
      const local = dayjs(now).tz(q.timeZone);
      if (local.day() !== 0 || local.hour() < 5) continue;
      const thisSunday5 = local.startOf('day').add(5, 'hour');
      if (q.lastAdjustedAt && dayjs(q.lastAdjustedAt).isAfter(thisSunday5.subtract(1, 'minute'))) continue;
      try {
        await around(q.organizationId, q.integrationId, () => this.autoPick(q.organizationId, q.integrationId));
        adjusted += 1;
      } catch {
        /* nothing to pick for this queue */
      }
    }
    return adjusted;
  }

  /** Suggested times per weekday from saved analytics, with how sure we are. */
  async suggestions(organizationId: string, integrationId: string, timeZone: string) {
    const own = await this._analytics.bestTimes(organizationId, integrationId, timeZone);
    if (own.sampleSize >= MIN_CHANNEL_SAMPLE) {
      return { source: 'channel', sampleSize: own.sampleSize, timeZone, suggestions: rankSuggestions(own.grid, 3, 2, own.overallAvg), grid: own.grid, overallAvg: own.overallAvg };
    }
    const all = await this._analytics.bestTimes(organizationId, undefined, timeZone);
    const use = all.sampleSize > own.sampleSize ? all : own;
    return {
      source: all.sampleSize > own.sampleSize ? 'all-channels' : 'channel',
      sampleSize: Math.max(all.sampleSize, own.sampleSize),
      channelSampleSize: own.sampleSize,
      timeZone,
      suggestions: rankSuggestions(use.grid, 3, 2, use.overallAvg),
      grid: use.grid,
      overallAvg: use.overallAvg,
    };
  }
}

export type { Slot };
