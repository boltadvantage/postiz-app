// Bolt Advantage: X inbox — mentions and replies under the daily read budget,
// and replying, reposting, quoting and liking.
import { TwitterApi } from 'twitter-api-v2';
import type { InboxKind } from '@gitroom/nestjs-libraries/bolt-inbox/nostr.inbox';
import type { XResources } from '@gitroom/nestjs-libraries/bolt-costs/x-billing';
import { parseXFollowers } from '@gitroom/nestjs-libraries/bolt-inbox/follows';

export type IncomingX = {
  id: string;
  kind: InboxKind;
  text: string;
  createdAt: Date;
  author: { id: string; handle?: string; name?: string; avatar?: string };
  targetId: string | null;
  targetText: string | null;
  /** who wrote the post it answers or quotes, when X said */
  targetAuthor: string | null;
};

/** One mentions page → inbox items, plus what X returned (for billing). `self` = the channel's X user id. */
export function parseMentions(res: any, self?: string) {
  const users = new Map<string, any>((res?.includes?.users || []).map((u: any) => [u.id, u]));
  const tweets = new Map<string, any>((res?.includes?.tweets || []).map((t: any) => [t.id, t]));
  const items: IncomingX[] = (res?.data || []).map((t: any) => {
    const refs: Array<{ type: string; id: string }> = t.referenced_tweets || [];
    const quoted = refs.find((r) => r.type === 'quoted');
    const replied = refs.find((r) => r.type === 'replied_to');
    const target = quoted || replied || null;
    const u = users.get(t.author_id) || {};
    return {
      id: t.id,
      kind: quoted ? 'quote' : replied ? 'reply' : 'mention',
      text: t.text || '',
      createdAt: new Date(t.created_at),
      author: { id: t.author_id, handle: u.username, name: u.name, avatar: u.profile_image_url },
      targetId: target?.id || null,
      targetText: target ? tweets.get(target.id)?.text || null : null,
      targetAuthor: (target ? tweets.get(target.id)?.author_id : null) || (replied ? t.in_reply_to_user_id : null) || null,
    } as IncomingX;
  });
  const resources: XResources = {
    // your mentions are your own data; posts they point at are yours when you wrote them
    posts: [
      ...(res?.data || []).map((t: any) => ({ id: t.id, own: true })),
      ...(res?.includes?.tweets || []).map((t: any) => ({ id: t.id, own: !!self && t.author_id === self })),
    ],
    users: (res?.includes?.users || []).map((u: any) => ({ id: u.id, own: !!self && u.id === self })),
  };
  return { items, resources, newestId: res?.meta?.newest_id as string | undefined };
}

export class XInbox {
  private client: TwitterApi;

  constructor(token: string) {
    const [accessToken, accessSecret] = token.split(':');
    this.client = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken,
      accessSecret,
    });
  }

  /** New mentions since `sinceId`; on the first run, only the last `firstRunDays` days. targetText comes back empty: fill it from what we hold. */
  async mentions(userId: string, opts: { sinceId?: string; max: number; firstRunDays?: number }) {
    const res = await this.client.v2.userMentionTimeline(userId, {
      max_results: Math.min(100, Math.max(5, opts.max)),
      ...(opts.sinceId
        ? { since_id: opts.sinceId }
        : { start_time: new Date(Date.now() - (opts.firstRunDays ?? 7) * 86400000).toISOString() }),
      // not 'referenced_tweets.id': X would bill the post each mention answers on every
      // check, and it's nearly always the client's own post, which we already have
      expansions: ['author_id'],
      'tweet.fields': ['created_at', 'conversation_id', 'referenced_tweets', 'text', 'author_id', 'in_reply_to_user_id'],
      'user.fields': ['username', 'name', 'profile_image_url'],
    });
    return parseMentions(res.data ? { data: res.data.data, includes: res.data.includes, meta: res.data.meta } : res, userId);
  }

  async reply(tweetId: string, text: string) {
    const r = await this.client.v2.reply(text, tweetId);
    return r.data.id;
  }

  async repost(userId: string, tweetId: string) {
    await this.client.v2.retweet(userId, tweetId);
  }

  async like(userId: string, tweetId: string) {
    await this.client.v2.like(userId, tweetId);
  }

  async quote(tweetId: string, text: string) {
    const r = await this.client.v2.tweet({ text, quote_tweet_id: tweetId });
    return r.data.id;
  }

  /** The account's follower total (one owned user read). */
  async followerCount(userId: string) {
    const r = await this.client.v2.user(userId, { 'user.fields': ['public_metrics'] });
    return r.data?.public_metrics?.followers_count ?? null;
  }

  /** Newest followers first. */
  async followers(userId: string, max: number) {
    const r: any = await this.client.v2.followers(userId, {
      max_results: Math.min(1000, Math.max(1, max)),
      'user.fields': ['username', 'name', 'profile_image_url', 'verified', 'verified_type', 'public_metrics'],
    });
    return parseXFollowers(r);
  }

  async follow(userId: string, targetId: string) {
    await this.client.v2.follow(userId, targetId);
  }
}

export type XDm = {
  id: string;
  peer: string;
  direction: 'in' | 'out';
  text: string;
  createdAt: Date;
  conversationId: string;
};

/** DM page sizes once there's a cursor: peek at one, then widen while it's all new. */
const DM_PAGE_STEPS = [1, 5, 20, 100];

/** Newer-than for X ids (snowflakes, too big for Number). */
export const xIdAfter = (a: string, b?: string | null) => !b || BigInt(a) > BigInt(b);

/**
 * One dm_events page → one-to-one messages newer than `afterId`, the people in
 * them, and how many billable items X returned. Group conversations are skipped.
 */
export function parseDmEvents(res: any, self: string, afterId?: string | null) {
  const users = new Map<string, any>((res?.includes?.users || []).map((u: any) => [u.id, u]));
  const messages: XDm[] = [];
  let reachedKnown = false;
  for (const e of res?.data || []) {
    if (!xIdAfter(e.id, afterId)) {
      reachedKnown = true;
      continue;
    }
    if (e.event_type && e.event_type !== 'MessageCreate') continue;
    // one-to-one conversation ids are "<smaller id>-<larger id>"
    const pair = String(e.dm_conversation_id || '').split('-');
    if (pair.length !== 2 || !pair.includes(self)) continue;
    const peer = pair[0] === self ? pair[1] : pair[0];
    messages.push({
      id: e.id,
      peer,
      direction: e.sender_id === self ? 'out' : 'in',
      text: e.text || '',
      createdAt: new Date(e.created_at),
      conversationId: e.dm_conversation_id,
    });
  }
  const people = new Map(
    [...users.values()].map((u) => [u.id, { id: u.id, handle: u.username, name: u.name, avatar: u.profile_image_url }])
  );
  const reads = (res?.data?.length || 0) + (res?.includes?.users?.length || 0);
  const resources: XResources = {
    dms: (res?.data || []).map((e: any) => e.id),
    users: (res?.includes?.users || []).map((u: any) => ({ id: u.id })),
  };
  // newest event of any kind (group chats included), so the cursor moves past it
  const newestId = (res?.data?.[0]?.id as string | undefined) || undefined;
  return { messages, people, reads, resources, reachedKnown, newestId, nextToken: res?.meta?.next_token as string | undefined };
}

/** X answers 403 when the app or the connection lacks Direct Message permission. */
export const isDmPermissionError = (err: any) => err?.code === 403 || err?.data?.status === 403;

export class XDms {
  private client: TwitterApi;

  constructor(token: string) {
    const [accessToken, accessSecret] = token.split(':');
    this.client = new TwitterApi({
      appKey: process.env.X_API_KEY!,
      appSecret: process.env.X_API_SECRET!,
      accessToken,
      accessSecret,
    });
  }

  /**
   * Newest-first pages until we reach what we already have, run out of budget, or pass `oldest`.
   * X has no "newer than" filter for DMs and bills every event it returns, so with a
   * cursor the pages grow 1, 5, 20…: a quiet check reads one event, and a couple of
   * new messages cost a handful of events instead of a full page.
   * `budget` is in items returned (events + profiles).
   */
  async since(self: string, opts: { afterId?: string | null; budget: number; oldest: Date }) {
    const messages: XDm[] = [];
    const people = new Map<string, { id: string; handle?: string; name?: string; avatar?: string }>();
    const resources: Required<Pick<XResources, 'dms' | 'users'>> = { dms: [], users: [] };
    let reads = 0;
    let pageNo = 0;
    let token: string | undefined;
    let newestId: string | undefined;
    while (reads < opts.budget) {
      const left = Math.max(1, opts.budget - reads);
      const size = opts.afterId ? Math.min(DM_PAGE_STEPS[Math.min(pageNo, DM_PAGE_STEPS.length - 1)], left) : Math.min(100, left);
      const res = await this.client.v2.get('dm_events', {
        max_results: size,
        event_types: 'MessageCreate',
        'dm_event.fields': 'id,text,event_type,dm_conversation_id,created_at,sender_id',
        expansions: 'sender_id',
        'user.fields': 'username,name,profile_image_url',
        ...(token ? { pagination_token: token } : {}),
      });
      pageNo++;
      const page = parseDmEvents(res, self, opts.afterId);
      newestId = newestId || page.newestId;
      reads += Math.max(1, page.reads);
      resources.dms.push(...(page.resources.dms || []));
      resources.users.push(...(page.resources.users || []));
      messages.push(...page.messages);
      page.people.forEach((v, k) => people.set(k, v));
      const oldestOnPage = page.messages[page.messages.length - 1]?.createdAt;
      token = page.nextToken;
      if (page.reachedKnown || !token || (oldestOnPage && oldestOnPage < opts.oldest)) break;
    }
    return { messages: messages.filter((m) => m.createdAt >= opts.oldest), people, reads, resources, newestId };
  }

  async send(peerId: string, text: string) {
    const r = await this.client.v2.sendDmToParticipant(peerId, { text });
    return { id: r.dm_event_id, conversationId: r.dm_conversation_id };
  }
}
