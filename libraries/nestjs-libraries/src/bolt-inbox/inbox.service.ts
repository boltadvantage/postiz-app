// Bolt Advantage: the inbox — collects mentions, replies and quotes per channel,
// keeps private tags/mutes per person, and replies, reposts, quotes or likes.
import { anyOf, filterPeople } from './people.filter';
import { Injectable, Logger } from '@nestjs/common';
import { Integration } from '@prisma/client';
import dayjs from 'dayjs';
import type { Event } from 'nostr-tools';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { RefreshIntegrationService } from '@gitroom/nestjs-libraries/integrations/refresh.integration.service';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { isMeta, isMetaLimitText, metaInboxWait, metaShouldWait, META_FULL, META_MODERATE_MAX, noteMetaUsage } from '@gitroom/nestjs-libraries/bolt-meta/usage';
import { isLocked, withLock } from '@gitroom/nestjs-libraries/redis/bolt.lock';
import { buildLike, buildQuote, buildReply, buildRepost, InboxKind, NostrInbox } from '@gitroom/nestjs-libraries/bolt-inbox/nostr.inbox';
import { XInbox } from '@gitroom/nestjs-libraries/bolt-inbox/x.inbox';
import { FacebookInbox } from '@gitroom/nestjs-libraries/bolt-inbox/facebook.inbox';
import { WebhookComment } from '@gitroom/nestjs-libraries/bolt-inbox/facebook.webhook';
import { replyToUs } from '@gitroom/nestjs-libraries/bolt-inbox/to-us';
import { IncomingInstagram, InstagramInbox } from '@gitroom/nestjs-libraries/bolt-inbox/instagram.inbox';
import { switchChecker } from '@gitroom/nestjs-libraries/bolt-inbox/switches';
import { alertMatcher, alertWords, cleanSafeWords, safeWords, saveSafeWords } from '@gitroom/nestjs-libraries/bolt-inbox/alert-words';
import { personChange } from '@gitroom/nestjs-libraries/bolt-inbox/people';
import { UsageKind } from '@gitroom/nestjs-libraries/bolt-costs/usage';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { chargeX, hasLink, worstItem, xBudgetLeft, xBudgetSettings, XPool, XResources } from '@gitroom/nestjs-libraries/bolt-costs/x-billing';

/** Channels with direct messages, and channels with mentions/comments. */
export const INBOX_PROVIDERS = ['nostr', 'x', 'facebook', 'instagram'];
export const MENTION_PROVIDERS = ['nostr', 'x', 'facebook', 'instagram'];
const LOCK_KEY = 'bolt-inbox:lock';
const NOSTR_FIRST_RUN_DAYS = 14;
const X_FIRST_RUN_DAYS = 7;
const FACEBOOK_FIRST_RUN_DAYS = 14;
const INSTAGRAM_FIRST_RUN_DAYS = 14;
// X costs money per item read, so check it less often than Nostr
const X_MIN_INTERVAL_MIN = 30;
const PAGE = 50;
/** Comments are saved up to this long. */
const CONTENT_MAX = 5000;
/** Below this many dollars left for today, X checks wait for tomorrow. */
export const X_MIN_CHECK_USD = 0.03;

export type InboxFilters = {
  integrationIds?: string[];
  kinds?: InboxKind[];
  status?: 'unread' | 'open' | 'archived' | 'all';
  tag?: string;
  showMuted?: boolean;
  /** leave out Facebook comments whose writer we don't know yet */
  hideUnnamed?: boolean;
  /** only items aimed at the client, leaving out replies to other commenters (flagged ones always show) */
  toUsOnly?: boolean;
  /** only comments flagged for an alert word */
  flaggedOnly?: boolean;
  q?: string;
  page?: number;
  /** only items that reached the inbox by this time (so "all matching" doesn't sweep up newer ones) */
  upTo?: Date;
};

const clip = (s: string | null | undefined, n: number) => (s ? s.slice(0, n) : null);
const parseTags = (s: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(s || '[]');
    return Array.isArray(v) ? v.filter((t) => typeof t === 'string') : [];
  } catch {
    return [];
  }
};
/** Tags are short labels: trimmed, lowercased, unique, at most 20 of 30 chars each. */
export const cleanTags = (tags: unknown) =>
  [...new Set((Array.isArray(tags) ? tags : []).map((t) => String(t).trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 20);

export const INBOX_ACTIONS = ['reply', 'repost', 'quote', 'like'] as const;
export type InboxAction = (typeof INBOX_ACTIONS)[number];
/** Moderating a comment on our own post (Facebook and Instagram). */
export const MODERATE_ACTIONS = ['hide', 'delete', 'ban'] as const;
/** "unflag" takes off the alert-word flag; it stays off, as only new comments are checked. */
export const MARK_ACTIONS = ['read', 'unread', 'archive', 'unarchive', 'unflag'] as const;
export type MarkAction = (typeof MARK_ACTIONS)[number];
export const markData = (action: MarkAction, now = new Date()) =>
  ({
    read: { readAt: now },
    unread: { readAt: null },
    archive: { archivedAt: now, readAt: now },
    unarchive: { archivedAt: null },
    unflag: { alertWords: null },
  }[action]);
const FB_AUTHOR_KEY = (commentId: string) => `bolt:fb-author:${commentId}`;
const FB_WEBHOOK_STATUS = 'fb-webhook-status';
/** What can be done to many comments at once, in the background. */
export const BULK_MODERATE_ACTIONS = ['hide', 'delete'] as const;
export type BulkModerateAction = (typeof BULK_MODERATE_ACTIONS)[number];
const MODERATE_LOCK = 'bolt-inbox:moderate';
const MODERATE_RUN_MS = 10 * 60_000;
/** Comments on our own Facebook and Instagram posts; tags and other networks can't be moderated. */
const CAN_MODERATE = { OR: [{ platform: 'facebook' }, { platform: 'instagram', kind: { not: 'mention' } }] };
export type ModerateAction = (typeof MODERATE_ACTIONS)[number];
const ACTION_STAMP = { reply: 'repliedAt', repost: 'repostedAt', quote: 'quotedAt', like: 'likedAt' } as const;

/** X Premium ("Verified" in the channel's preferences) allows 25,000 characters. */
export const xIsPremium = (integration: Pick<Integration, 'additionalSettings'>) => {
  try {
    const s = JSON.parse(integration.additionalSettings || '[]');
    return Array.isArray(s) && !!s.find((x: any) => x?.title === 'Verified')?.value;
  } catch {
    return false;
  }
};

@Injectable()
export class InboxService {
  private readonly _logger = new Logger('BoltInbox');

  constructor(
    private _prisma: PrismaService,
    private _refreshIntegrationService: RefreshIntegrationService
  ) {}

  // ---------- sync ----------

  async syncAll(organizationId?: string, force = false) {
    const ran = await withLock(LOCK_KEY, async () => {
      const integrations = await this._prisma.integration.findMany({
        where: {
          deletedAt: null,
          disabled: false,
          inBetweenSteps: false,
          refreshNeeded: false,
          type: 'social',
          providerIdentifier: { in: MENTION_PROVIDERS },
          ...(organizationId ? { organizationId } : {}),
        },
      });
      const isOff = switchChecker(this._prisma, 'mentions');
      for (const integration of integrations) {
        try {
          if (await isOff(integration)) continue;
          // hourly, and not when Meta's allowance runs low: posts need it more
          if (!force && isMeta(integration.providerIdentifier) && (await metaInboxWait(integration.providerIdentifier, (await this.cursor(integration.id))?.lastRunAt))) continue;
          if (integration.providerIdentifier === 'nostr') await this.syncNostr(integration);
          if (integration.providerIdentifier === 'x') await this.syncX(integration, force);
          if (integration.providerIdentifier === 'facebook') await this.syncFacebook(integration);
          if (integration.providerIdentifier === 'instagram') await this.syncInstagram(integration);
        } catch (err: any) {
          this._logger.warn(`${integration.providerIdentifier} ${integration.id}: ${err?.message || err}`);
        }
      }
      await this.settleToUs().catch((err) => this._logger.warn(`to-us: ${err?.message || err}`));
      return true;
    });
    return ran === true;
  }

  /**
   * Items whose target couldn't be told from the comment alone (and items from
   * before this was kept): a reply answers someone else when what it replies to
   * is in the inbox, written by another person. Our own posts and comments are
   * never inbox items, so a reply to something that isn't here is to us.
   * Unnamed Facebook writers wait until the webhook names them.
   */
  async settleToUs() {
    await this._prisma.$executeRaw`
      UPDATE "InboxItem" a SET "toUs" = CASE
        WHEN a.kind <> 'reply' OR a."inReplyToId" IS NULL THEN true
        ELSE NOT EXISTS (
          SELECT 1 FROM "InboxItem" b
          WHERE b."integrationId" = a."integrationId" AND b."externalId" = a."inReplyToId" AND b."authorId" <> a."authorId"
        )
      END
      WHERE a."toUs" IS NULL
        AND (
          a.kind <> 'reply' OR a."inReplyToId" IS NULL OR (
            a."authorId" NOT LIKE 'anon:%' AND NOT EXISTS (
              SELECT 1 FROM "InboxItem" c
              WHERE c."integrationId" = a."integrationId" AND c."externalId" = a."inReplyToId" AND c."authorId" LIKE 'anon:%'
            )
          )
        )`;
  }

  isRunning() {
    return isLocked(LOCK_KEY);
  }

  cursor(integrationId: string) {
    return this._prisma.inboxCursor.findUnique({ where: { integrationId } });
  }

  saveCursor(integrationId: string, data: { cursor?: string | null; since?: Date | null; error?: string | null }) {
    return this._prisma.inboxCursor.upsert({
      where: { integrationId },
      create: { integrationId, ...data, lastRunAt: new Date() },
      update: { ...data, lastRunAt: new Date() },
    });
  }

  async mutedAuthors(organizationId: string, platform: string) {
    const rows = await this._prisma.inboxPerson.findMany({
      where: { organizationId, platform, muted: true },
      select: { authorId: true },
    });
    return new Set(rows.map((r) => r.authorId));
  }

  /** text → alert words in it, from this channel's list. */
  async alerts(integration: Integration) {
    const [words, safe] = await Promise.all([alertWords(this._prisma, integration.organizationId), safeWords(this._prisma, integration.organizationId)]);
    return alertMatcher(words[integration.id] || [], safe);
  }

  /**
   * A muted person used an alert word: their comment comes in anyway, and the
   * first time it's seen, Postiz notifies (in the bell and as a desktop notice).
   */
  private async alertMuted(integration: Integration, externalId: string, who: string | undefined, platform: string, text: string, words: string[]) {
    const seen = await this._prisma.inboxItem.findUnique({ where: { integrationId_externalId: { integrationId: integration.id, externalId } }, select: { id: true } });
    if (seen) return;
    const name = (who || 'Someone').slice(0, 60);
    const place = { x: 'X', facebook: 'Facebook', instagram: 'Instagram', nostr: 'Nostr' }[platform] || platform;
    await this._prisma.notifications.create({
      data: {
        organizationId: integration.organizationId,
        content: `Muted ${name} on ${place} used an alert word (${words.join(', ')}): "${(clip(text, 140) || '').replace(/\s+/g, ' ')}" Check the inbox to ban them.`,
      },
    }).catch(() => undefined);
  }

  async upsertPerson(organizationId: string, platform: string, authorId: string, p: { handle?: string; name?: string; avatar?: string }) {
    const data = {
      ...(p.handle ? { handle: clip(p.handle, 100) } : {}),
      ...(p.name ? { name: clip(p.name, 100) } : {}),
      // profile pictures come from strangers: only plain https images
      ...(p.avatar && /^https:\/\/[^\s"'<>]+$/i.test(p.avatar) ? { avatar: clip(p.avatar, 500) } : {}),
    };
    await this._prisma.inboxPerson.upsert({
      where: { organizationId_platform_authorId: { organizationId, platform, authorId } },
      create: { organizationId, platform, authorId, ...data },
      update: data,
    });
  }

  private async syncNostr(integration: Integration) {
    const state = await this.cursor(integration.id);
    const since = state?.since || dayjs().subtract(NOSTR_FIRST_RUN_DAYS, 'day').toDate();
    const nostr = new NostrInbox();
    const relays = await nostr.relays(integration.internalId);
    try {
      const incoming = await nostr.incoming(relays, integration.internalId, since);
      const muted = await this.mutedAuthors(integration.organizationId, 'nostr');
      const alert = await this.alerts(integration);
      const keep = incoming.filter((i) => !muted.has(i.event.pubkey) || alert(i.event.content).length);
      const profiles = await nostr.profiles(relays, [...new Set(keep.map((i) => i.event.pubkey))]);
      const targets = await nostr.events(relays, [...new Set(keep.map((i) => i.targetId).filter(Boolean) as string[])]);
      for (const i of keep) {
        const e = i.event;
        await this.upsertPerson(integration.organizationId, 'nostr', e.pubkey, profiles.get(e.pubkey) || {});
        const words = alert(e.content);
        if (muted.has(e.pubkey)) await this.alertMuted(integration, e.id, profiles.get(e.pubkey)?.name, 'nostr', e.content, words);
        await this._prisma.inboxItem.upsert({
          where: { integrationId_externalId: { integrationId: integration.id, externalId: e.id } },
          create: {
            organizationId: integration.organizationId,
            integrationId: integration.id,
            platform: 'nostr',
            externalId: e.id,
            kind: i.kind,
            authorId: e.pubkey,
            content: clip(e.content, CONTENT_MAX) || '',
            url: `https://primal.net/e/${e.id}`,
            inReplyToId: i.targetId,
            inReplyToText: clip(targets.get(i.targetId || '')?.content, 280),
            raw: JSON.stringify(e),
            alertWords: words.join(',') || null,
            toUs: replyToUs(i.kind, targets.get(i.targetId || '')?.pubkey, integration.internalId),
            publishedAt: new Date(e.created_at * 1000),
          },
          update: {},
        });
      }
      const newest = incoming.reduce((m, i) => Math.max(m, i.event.created_at), Math.floor(since.getTime() / 1000));
      // small overlap: relays can be a little behind each other
      await this.saveCursor(integration.id, { since: new Date((newest - 120) * 1000) });
    } finally {
      nostr.close(relays);
    }
  }

  /** Dollars left of the inbox's share of today's X budget. */
  xBudgetLeft() {
    return xBudgetLeft(this._prisma, 'x-inbox');
  }

  /** True when the org has X connected and today's inbox share is spent, so X checks are skipped. */
  async xPaused(organizationId: string) {
    if ((await this.xBudgetLeft()) >= X_MIN_CHECK_USD) return false;
    const x = await this._prisma.integration.count({
      where: { organizationId, providerIdentifier: 'x', deletedAt: null, disabled: false, type: 'social' },
    });
    return x > 0;
  }

  /** Price what X returned or what was sent, against today's budget and the channel's cost ledger. */
  charge(integration: Integration, kind: UsageKind, pool: XPool, r: XResources) {
    return chargeX(this._prisma, integration, kind, pool, r);
  }

  async token(integration: Integration) {
    if (!integration.tokenExpiration || dayjs(integration.tokenExpiration).isAfter(dayjs())) return integration.token;
    const r = await this._refreshIntegrationService.refresh(integration, 'bolt-inbox');
    if (!r) throw new Error('Reconnect this channel');
    return r.accessToken;
  }

  /**
   * The text of X posts a mention answers, from what we already hold (the
   * client's posts and earlier inbox items), so X isn't billed for them again.
   */
  private async knownXTexts(integrationId: string, ids: string[]) {
    const out = new Map<string, string>();
    if (!ids.length) return out;
    const [saved, inbox, published] = await Promise.all([
      this._prisma.analyticsPost.findMany({ where: { integrationId, externalId: { in: ids } }, select: { externalId: true, content: true } }),
      this._prisma.inboxItem.findMany({ where: { integrationId, externalId: { in: ids } }, select: { externalId: true, content: true } }),
      this._prisma.post.findMany({ where: { integrationId, releaseId: { in: ids }, deletedAt: null }, select: { releaseId: true, content: true } }),
    ]);
    for (const p of published) if (p.releaseId && p.content) out.set(p.releaseId, stripHtmlValidation('normal', p.content, true));
    for (const r of [...inbox, ...saved]) if (r.content) out.set(r.externalId, r.content);
    return out;
  }

  private async syncX(integration: Integration, force: boolean) {
    const state = await this.cursor(integration.id);
    if (!force && state?.lastRunAt && dayjs().diff(state.lastRunAt, 'minute') < X_MIN_INTERVAL_MIN) return;
    const budget = await this.xBudgetLeft();
    if (budget < X_MIN_CHECK_USD) return; // out of the inbox's share for today; try again tomorrow
    const { prices } = await xBudgetSettings(this._prisma);
    const x = new XInbox(await this.token(integration));
    const page = await x.mentions(integration.internalId, {
      sinceId: state?.cursor || undefined,
      max: Math.min(100, Math.floor(budget / worstItem(prices, 'mention'))),
      firstRunDays: X_FIRST_RUN_DAYS,
    });
    await this.charge(integration, 'inbox', 'x-inbox', page.resources);
    const known = await this.knownXTexts(integration.id, page.items.map((i) => i.targetId).filter((t): t is string => !!t));
    for (const m of page.items) if (m.targetId && !m.targetText) m.targetText = known.get(m.targetId) || null;
    const muted = await this.mutedAuthors(integration.organizationId, 'x');
    const alert = await this.alerts(integration);
    for (const m of page.items.filter((i) => !muted.has(i.author.id) || alert(i.text).length)) {
      await this.upsertPerson(integration.organizationId, 'x', m.author.id, m.author);
      const words = alert(m.text);
      if (muted.has(m.author.id)) await this.alertMuted(integration, m.id, m.author.name || m.author.handle, 'x', m.text, words);
      await this._prisma.inboxItem.upsert({
        where: { integrationId_externalId: { integrationId: integration.id, externalId: m.id } },
        create: {
          organizationId: integration.organizationId,
          integrationId: integration.id,
          platform: 'x',
          externalId: m.id,
          kind: m.kind,
          authorId: m.author.id,
          content: clip(m.text, CONTENT_MAX) || '',
          url: `https://x.com/${m.author.handle || 'i'}/status/${m.id}`,
          inReplyToId: m.targetId,
          inReplyToText: clip(m.targetText, 280),
          alertWords: words.join(',') || null,
          toUs: replyToUs(m.kind, m.targetAuthor, integration.internalId),
          publishedAt: m.createdAt,
        },
        update: {},
      });
    }
    await this.saveCursor(integration.id, { cursor: page.newestId || state?.cursor || null });
  }

  private async syncFacebook(integration: Integration) {
    const state = await this.cursor(integration.id);
    const since = state?.since || dayjs().subtract(FACEBOOK_FIRST_RUN_DAYS, 'day').toDate();
    const fb = new FacebookInbox(integration.internalId, await this.token(integration));
    await this.ensureFeedPushes(integration, fb);
    let page;
    try {
      page = await fb.comments(since);
    } catch (err: any) {
      await this.saveCursor(integration.id, { error: clip(err?.message || String(err), 500) });
      throw err;
    }
    const muted = await this.mutedAuthors(integration.organizationId, 'facebook');
    for (const c of page.items) {
      // the webhook may already have said who wrote it
      if (c.author.id.startsWith('anon:')) {
        const known = await ioRedis.get(FB_AUTHOR_KEY(c.id)).catch(() => null);
        if (known) {
          try {
            c.author = JSON.parse(known);
          } catch {
            // keep it unnamed
          }
        }
      }
    }
    const alert = await this.alerts(integration);
    for (const c of page.items.filter((i) => !muted.has(i.author.id) || alert(i.text).length)) {
      await this.upsertPerson(integration.organizationId, 'facebook', c.author.id, { name: c.author.name });
      const words = alert(c.text);
      if (muted.has(c.author.id)) await this.alertMuted(integration, c.id, c.author.name, 'facebook', c.text, words);
      await this._prisma.inboxItem.upsert({
        where: { integrationId_externalId: { integrationId: integration.id, externalId: c.id } },
        create: {
          organizationId: integration.organizationId,
          integrationId: integration.id,
          platform: 'facebook',
          externalId: c.id,
          kind: 'reply',
          authorId: c.author.id,
          content: clip(c.text, CONTENT_MAX) || '',
          url: c.url,
          inReplyToId: c.targetId,
          inReplyToText: clip(c.targetText, 280),
          raw: JSON.stringify({ thread: c.threadId }),
          alertWords: words.join(',') || null,
          toUs: c.toUs,
          publishedAt: c.createdAt,
        },
        update: { url: c.url },
      });
    }
    await this.saveCursor(integration.id, { since: page.newest, error: null });
  }

  /** Comments on the account's recent posts, and posts it's tagged in. */
  private async syncInstagram(integration: Integration) {
    const ig = new InstagramInbox(integration.internalId, await this.token(integration));
    const self = { id: integration.internalId, username: integration.profile || undefined };
    const tagsCursor = `ig-tags:${integration.id}`;
    const [state, tagState] = await Promise.all([this.cursor(integration.id), this.cursor(tagsCursor)]);
    const first = dayjs().subtract(INSTAGRAM_FIRST_RUN_DAYS, 'day').toDate();
    try {
      const comments = await ig.comments(state?.since || first, self);
      await this.storeInstagram(integration, comments.items);
      await this.saveCursor(integration.id, { since: comments.newest, error: null });
      // tags are a bonus: a problem there doesn't hold up comments
      try {
        const tags = await ig.tags(tagState?.since || first);
        await this.storeInstagram(integration, tags.items);
        await this.saveCursor(tagsCursor, { since: tags.newest, error: null });
      } catch (err: any) {
        await this.saveCursor(tagsCursor, { error: clip(err?.message || String(err), 500) });
      }
    } catch (err: any) {
      await this.saveCursor(integration.id, { error: clip(err?.message || String(err), 500) });
      throw err;
    }
  }

  private async storeInstagram(integration: Integration, items: IncomingInstagram[]) {
    const muted = await this.mutedAuthors(integration.organizationId, 'instagram');
    const alert = await this.alerts(integration);
    for (const c of items.filter((i) => !muted.has(i.author.id) || alert(i.text).length)) {
      await this.upsertPerson(integration.organizationId, 'instagram', c.author.id, { handle: c.author.handle, name: c.author.handle });
      const words = alert(c.text);
      if (muted.has(c.author.id)) await this.alertMuted(integration, c.id, c.author.handle, 'instagram', c.text, words);
      await this._prisma.inboxItem.upsert({
        where: { integrationId_externalId: { integrationId: integration.id, externalId: c.id } },
        create: {
          organizationId: integration.organizationId,
          integrationId: integration.id,
          platform: 'instagram',
          externalId: c.id,
          kind: c.kind,
          authorId: c.author.id,
          content: clip(c.text, CONTENT_MAX) || '',
          url: c.url,
          inReplyToId: c.targetId,
          inReplyToText: clip(c.targetText, 280),
          raw: c.threadId ? JSON.stringify({ thread: c.threadId }) : null,
          alertWords: words.join(',') || null,
          toUs: c.toUs,
          publishedAt: c.createdAt,
        },
        update: {},
      });
    }
  }

  // ---------- reading ----------

  /** The database filter for what the inbox shows with these filters. */
  private whereFor(organizationId: string, f: InboxFilters, people: Array<{ platform: string; authorId: string; muted: boolean; tags: string | null }>) {
    const muted = people.filter((p) => p.muted);
    const tagged = f.tag ? people.filter((p) => parseTags(p.tags).includes(f.tag!.toLowerCase())) : null;

    const and: any[] = [];
    if (!f.showMuted && muted.length) {
      // a muted person's alert-word comments still show
      and.push({ NOT: { AND: [{ OR: anyOf(muted) }, { alertWords: null }] } });
    }
    if (f.hideUnnamed) {
      and.push({ NOT: { platform: 'facebook', authorId: { startsWith: 'anon:' } } });
    }
    if (f.toUsOnly) {
      // not yet known counts as to us; alert-word comments always show so they can be removed
      and.push({ OR: [{ toUs: true }, { toUs: null }, { alertWords: { not: null } }] });
    }
    if (f.flaggedOnly) and.push({ alertWords: { not: null } });
    if (tagged) {
      and.push(tagged.length ? { OR: anyOf(tagged) } : { id: '__none__' });
    }
    const status = f.status || 'open';
    const where: any = {
      organizationId,
      moderate: null,
      ...(f.integrationIds?.length ? { integrationId: { in: f.integrationIds } } : {}),
      ...(f.kinds?.length ? { kind: { in: f.kinds } } : {}),
      ...(status === 'unread' ? { readAt: null, archivedAt: null } : status === 'open' ? { archivedAt: null } : status === 'archived' ? { archivedAt: { not: null } } : {}),
      ...(f.q ? { content: { contains: f.q, mode: 'insensitive' } } : {}),
      ...(f.upTo ? { createdAt: { lte: f.upTo } } : {}),
      ...(and.length ? { AND: and } : {}),
    };
    return where;
  }

  async list(organizationId: string, f: InboxFilters) {
    const people = await this._prisma.inboxPerson.findMany({ where: filterPeople(organizationId, f) });
    const where = this.whereFor(organizationId, f, people);
    const page = Math.max(0, f.page || 0);
    const [total, rows] = await Promise.all([
      this._prisma.inboxItem.count({ where }),
      this._prisma.inboxItem.findMany({ where, orderBy: { publishedAt: 'desc' }, skip: page * PAGE, take: PAGE, omit: { raw: true } } as any) as Promise<any[]>,
    ]);
    const writers = rows.length ? await this._prisma.inboxPerson.findMany({ where: { organizationId, OR: anyOf(rows) } }) : [];
    const byKey = new Map(writers.map((p) => [`${p.platform}:${p.authorId}`, { ...p, tags: parseTags(p.tags) }]));
    return {
      total,
      pages: Math.ceil(total / PAGE),
      items: rows.map((r) => ({ ...r, person: byKey.get(`${r.platform}:${r.authorId}`) || null })),
    };
  }

  async counts(organizationId: string) {
    const muted = await this._prisma.inboxPerson.findMany({ where: { organizationId, muted: true }, select: { platform: true, authorId: true } });
    const rows = await this._prisma.inboxItem.groupBy({
      by: ['integrationId'],
      where: {
        organizationId,
        moderate: null,
        readAt: null,
        archivedAt: null,
        ...(muted.length ? { NOT: { AND: [{ OR: anyOf(muted) }, { alertWords: null }] } } : {}),
      },
      _count: { _all: true },
    });
    const byChannel = Object.fromEntries(rows.map((r) => [r.integrationId, r._count._all]));
    // flagged comments always show, a muted person's too
    const flagged = await this._prisma.inboxItem.count({ where: { organizationId, moderate: null, archivedAt: null, alertWords: { not: null } } });
    const moderating = await this._prisma.inboxItem.count({ where: { organizationId, moderate: { not: null } } });
    return { unread: rows.reduce((s, r) => s + r._count._all, 0), byChannel, flagged, moderating, problems: await this.problems(organizationId) };
  }

  /** Last fetch problem per Facebook channel (e.g. a permission Meta took away). */
  async problems(organizationId: string): Promise<Record<string, string>> {
    const channels = await this._prisma.integration.findMany({
      where: { organizationId, deletedAt: null, providerIdentifier: { in: ['facebook', 'instagram'] } },
      select: { id: true, updatedAt: true },
    });
    if (!channels.length) return {};
    const rows = await this._prisma.inboxCursor.findMany({ where: { integrationId: { in: channels.map((c) => c.id) }, error: { not: null } } });
    const changed = new Map(channels.map((c) => [c.id, c.updatedAt]));
    // a reconnect after the failed check may already have fixed it; the next check will say
    const current = rows.filter((r) => !r.lastRunAt || r.lastRunAt >= (changed.get(r.integrationId) || new Date(0)));
    return Object.fromEntries(current.map((r) => [r.integrationId, r.error as string]));
  }

  async tags(organizationId: string) {
    const people = await this._prisma.inboxPerson.findMany({ where: { organizationId, tags: { not: '[]' } }, select: { tags: true } });
    const counts = new Map<string, number>();
    for (const p of people) for (const t of parseTags(p.tags)) counts.set(t, (counts.get(t) || 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag, people]) => ({ tag, people }));
  }

  async people(organizationId: string, filter: { muted?: boolean; tag?: string }) {
    const rows = await this._prisma.inboxPerson.findMany({
      where: { organizationId, ...(filter.muted !== undefined ? { muted: filter.muted } : {}) },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
    return rows.map((p) => ({ ...p, tags: parseTags(p.tags) })).filter((p) => !filter.tag || p.tags.includes(filter.tag.toLowerCase()));
  }

  async updatePerson(organizationId: string, personId: string, body: { tags?: unknown; muted?: boolean; note?: string | null }) {
    const person = await this._prisma.inboxPerson.findFirst({ where: { id: personId, organizationId } });
    if (!person) throw new Error('Person not found');
    const updated = await this._prisma.inboxPerson.update({
      where: { id: person.id },
      data: {
        ...(body.tags !== undefined ? { tags: JSON.stringify(cleanTags(body.tags)) } : {}),
        ...(body.muted !== undefined ? { muted: !!body.muted } : {}),
        ...(body.note !== undefined ? { note: body.note ? String(body.note).slice(0, 1000) : null } : {}),
      },
    });
    return { ...updated, tags: parseTags(updated.tags) };
  }

  /**
   * The same change for many people at once: add or remove tags (their other
   * tags stay), mute or unmute, and add a note line or replace the note.
   */
  async updatePeople(
    organizationId: string,
    ids: string[],
    body: { addTags?: unknown; removeTags?: unknown; muted?: boolean; note?: string | null; noteMode?: 'append' | 'replace' }
  ) {
    const people = await this._prisma.inboxPerson.findMany({ where: { organizationId, id: { in: ids.map(String).slice(0, CONTENT_MAX) } } });
    if (!people.length) throw new Error('Nobody selected');
    for (const p of people) {
      const data = personChange(p, body);
      if (Object.keys(data).length) await this._prisma.inboxPerson.update({ where: { id: p.id }, data });
    }
    return { updated: people.length };
  }

  async mark(organizationId: string, ids: string[], action: MarkAction) {
    const data = markData(action);
    const r = await this._prisma.inboxItem.updateMany({ where: { organizationId, id: { in: ids.slice(0, 500) } }, data });
    return { updated: r.count };
  }

  /**
   * Mark or delete everything the inbox shows with these filters, every page
   * at once (not only the 50 on screen). Inbox only; nothing changes on the
   * social network.
   */
  async markMatching(organizationId: string, f: InboxFilters, action: MarkAction | 'delete') {
    const people = await this._prisma.inboxPerson.findMany({ where: filterPeople(organizationId, f) });
    const where = this.whereFor(organizationId, { ...f, page: undefined }, people);
    if (action === 'delete') {
      const r = await this._prisma.inboxItem.deleteMany({ where });
      return { deleted: r.count };
    }
    const r = await this._prisma.inboxItem.updateMany({ where, data: markData(action) });
    return { updated: r.count };
  }

  safeWords(organizationId: string) {
    return safeWords(this._prisma, organizationId);
  }

  /** Mark words safe on every channel, and take the flag off comments that have nothing else wrong with them. */
  async addSafeWords(organizationId: string, input: unknown) {
    const add = cleanSafeWords(input);
    if (!add.length) throw new Error('That can’t be marked safe: send single words of 2 to 40 letters');
    const words = await saveSafeWords(this._prisma, organizationId, [...(await safeWords(this._prisma, organizationId)), ...add]);
    if (!add.every((w) => words.includes(w))) throw new Error('There’s no room for more safe words. Remove some first.');
    return { words, unflagged: await this.recheckFlags(organizationId, words) };
  }

  /** From now on these count again; comments already unflagged stay that way. */
  async removeSafeWords(organizationId: string, input: unknown) {
    const drop = new Set(cleanSafeWords(input));
    const words = await saveSafeWords(this._prisma, organizationId, (await safeWords(this._prisma, organizationId)).filter((w) => !drop.has(w)));
    return { words };
  }

  /** Look at every flagged comment again: keep only the alert words that still count. Never adds a flag. */
  private async recheckFlags(organizationId: string, safe: string[]) {
    const flagged = await this._prisma.inboxItem.findMany({ where: { organizationId, alertWords: { not: null } }, select: { id: true, content: true, alertWords: true } });
    const matchers = new Map<string, ReturnType<typeof alertMatcher>>();
    const changes = new Map<string, string[]>();
    let unflagged = 0;
    for (const item of flagged) {
      // cut off when saved: the word may be in the part we don't have
      if (item.content.length >= CONTENT_MAX) continue;
      const had = item.alertWords!;
      if (!matchers.has(had)) matchers.set(had, alertMatcher(had.split(','), safe));
      const now = matchers.get(had)!(item.content).join(',');
      if (now === had) continue;
      if (!now) unflagged++;
      changes.set(now, [...(changes.get(now) || []), item.id]);
    }
    for (const [now, ids] of changes) {
      for (let i = 0; i < ids.length; i += 1000) {
        await this._prisma.inboxItem.updateMany({ where: { organizationId, id: { in: ids.slice(i, i + 1000) } }, data: { alertWords: now || null } });
      }
    }
    return unflagged;
  }

  /** Everyone who wrote something the inbox shows with these filters (named people only). */
  async matchingPeople(organizationId: string, f: InboxFilters) {
    const people = await this._prisma.inboxPerson.findMany({ where: filterPeople(organizationId, f) });
    const where = this.whereFor(organizationId, { ...f, page: undefined }, people);
    const authors = await this._prisma.inboxItem.findMany({ where, distinct: ['platform', 'authorId'], select: { platform: true, authorId: true }, take: 5000 });
    if (!authors.length) return [];
    const writers = await this._prisma.inboxPerson.findMany({ where: { organizationId, OR: anyOf(authors) } });
    return writers.map((p) => ({ ...p, tags: parseTags(p.tags) }));
  }

  /** Removes items from the inbox only; nothing changes on the social network. */
  async remove(organizationId: string, ids: string[]) {
    const r = await this._prisma.inboxItem.deleteMany({ where: { organizationId, id: { in: ids.slice(0, 500) } } });
    return { deleted: r.count };
  }

  // ---------- acting ----------

  private async itemWithChannel(organizationId: string, itemId: string) {
    const item = await this._prisma.inboxItem.findFirst({ where: { id: itemId, organizationId } });
    if (!item) throw new Error('Item not found');
    const integration = await this._prisma.integration.findFirst({ where: { id: item.integrationId, organizationId, deletedAt: null } });
    if (!integration) throw new Error('That channel is no longer connected');
    return { item, integration };
  }

  nostrSecret(integration: Integration) {
    const { password } = (AuthService.verifyJWT(integration.token) as any) || {};
    return String(password || '');
  }

  /** Once per connection: ask Facebook to push this Page's comments to the webhook. */
  private async ensureFeedPushes(integration: Integration, fb: FacebookInbox) {
    const id = `fb-feed-sub:${integration.id}`;
    const state = await this.cursor(id);
    if (state?.cursor === 'ok' && state.lastRunAt && state.lastRunAt >= integration.updatedAt) return;
    try {
      await fb.subscribe();
      await this.saveCursor(id, { cursor: 'ok', error: null });
    } catch (err: any) {
      // comments still arrive every hour without it, just unnamed
      await this.saveCursor(id, { cursor: null, error: clip(err?.message || String(err), 500) });
    }
  }

  /**
   * From a webhook push: who wrote which comment. Remembered for a month so
   * the regular pass can name new comments, and applied to comments already
   * in the inbox.
   */
  async learnFacebookAuthors(comments: WebhookComment[]) {
    const named = comments.filter((c) => c.from && c.verb !== 'remove');
    await this._prisma.boltSetting.upsert({
      where: { key: FB_WEBHOOK_STATUS },
      create: { key: FB_WEBHOOK_STATUS, value: JSON.stringify({ at: new Date(), comments: comments.length, withAuthor: named.length }) },
      update: { value: JSON.stringify({ at: new Date(), comments: comments.length, withAuthor: named.length }) },
    });
    for (const c of named) {
      const author = { id: c.from!.id, name: c.from!.name };
      // our own Page's comments aren't inbox items
      if (author.id === c.pageId) continue;
      await ioRedis.set(FB_AUTHOR_KEY(c.commentId), JSON.stringify(author), 'EX', 30 * 86400).catch(() => undefined);
      const items = await this._prisma.inboxItem.findMany({ where: { platform: 'facebook', externalId: c.commentId, authorId: { startsWith: 'anon:' } } });
      for (const item of items) {
        await this.upsertPerson(item.organizationId, 'facebook', author.id, { name: author.name });
        await this._prisma.inboxItem.update({ where: { id: item.id }, data: { authorId: author.id } });
        // named only now: a muted person's alert-word comment still needs its notice
        if (item.alertWords) {
          const person = await this._prisma.inboxPerson.findUnique({
            where: { organizationId_platform_authorId: { organizationId: item.organizationId, platform: 'facebook', authorId: author.id } },
            select: { muted: true },
          });
          if (person?.muted) {
            await this._prisma.notifications.create({
              data: {
                organizationId: item.organizationId,
                content: `Muted ${(author.name || 'Someone').slice(0, 60)} on Facebook used an alert word (${item.alertWords.split(',').join(', ')}): "${(clip(item.content, 140) || '').replace(/\s+/g, ' ')}" Check the inbox to ban them.`,
              },
            }).catch(() => undefined);
          }
        }
      }
    }
  }

  /**
   * Hide or delete a comment someone left on one of our posts. Works by the
   * comment's id, so it doesn't need to know who wrote it. Hidden comments
   * are archived here; deleted ones are removed from the inbox.
   */
  async moderate(organizationId: string, itemId: string, action: ModerateAction) {
    const { item, integration } = await this.itemWithChannel(organizationId, itemId);
    const token = await this.token(integration);
    if (action === 'ban') {
      if (item.platform !== 'facebook') throw new Error('Banning is only possible on Facebook Pages');
      if (item.authorId.startsWith('anon:')) {
        throw new Error("Facebook hasn't said who wrote this comment yet, so they can't be banned from here. Hide or delete it instead.");
      }
      const fb = new FacebookInbox(integration.internalId, token);
      await fb.ban(item.authorId);
      // their comment goes too: hidden, so they don't notice
      await fb.hide(item.externalId).catch(() => undefined);
      await this._prisma.inboxPerson.updateMany({ where: { organizationId, platform: 'facebook', authorId: item.authorId }, data: { muted: true } });
      const stamp = new Date();
      await this._prisma.inboxItem.updateMany({
        where: { organizationId, platform: 'facebook', authorId: item.authorId, archivedAt: null },
        data: { archivedAt: stamp, readAt: stamp },
      });
      return { ok: true };
    }
    const target =
      item.platform === 'facebook'
        ? new FacebookInbox(integration.internalId, token)
        : item.platform === 'instagram' && item.kind !== 'mention'
        ? new InstagramInbox(integration.internalId, token)
        : null;
    if (!target) throw new Error('Only comments on your Facebook and Instagram posts can be hidden or deleted');
    try {
      if (action === 'hide') await target.hide(item.externalId);
      else await target.remove(item.externalId);
    } catch (err: any) {
      // already gone (or, for Hide, already hidden by Facebook's spam filter): just tidy up here
      const done = /does not exist|cannot be loaded|Unsupported (post|delete) request/i.test(err?.message || '');
      const alreadyHidden = action === 'hide' && /already marked as spam|already hidden|1446036/i.test(err?.message || '');
      if (!done && !alreadyHidden) throw err;
    }
    if (action === 'delete') {
      await this._prisma.inboxItem.delete({ where: { id: item.id } });
    } else {
      const stamp = new Date();
      let raw: any = {};
      try {
        raw = JSON.parse(item.raw || '{}');
      } catch {
        raw = {};
      }
      await this._prisma.inboxItem.update({
        where: { id: item.id },
        data: { readAt: item.readAt || stamp, archivedAt: stamp, moderate: null, moderateError: null, raw: JSON.stringify({ ...raw, hidden: true }) },
      });
    }
    return { ok: true };
  }

  /**
   * Hide or delete many comments on Facebook and Instagram. Meta counts every
   * comment as a call, so they're set aside here (they leave the lists at once)
   * and worked through in the background. Pass ids, or filters for everything
   * the inbox shows with them.
   */
  async moderateMany(organizationId: string, what: { ids?: string[]; filters?: InboxFilters }, action: BulkModerateAction) {
    let where: any;
    if (what.filters) {
      const people = await this._prisma.inboxPerson.findMany({ where: filterPeople(organizationId, what.filters) });
      where = this.whereFor(organizationId, { ...what.filters, page: undefined }, people);
    } else {
      where = { organizationId, moderate: null, id: { in: (what.ids || []).slice(0, 500) } };
    }
    const total = await this._prisma.inboxItem.count({ where });
    const r = await this._prisma.inboxItem.updateMany({ where: { AND: [where, CAN_MODERATE] }, data: { moderate: action, moderateError: null } });
    if (r.count) this.runModeration().catch((err) => this._logger.warn(`moderate: ${err?.message || err}`));
    return { queued: r.count, skipped: Math.max(0, total - r.count) };
  }

  /** Stop: comments still waiting go back to the lists. Those already done stay done. */
  async cancelModeration(organizationId: string) {
    const r = await this._prisma.inboxItem.updateMany({ where: { organizationId, moderate: { not: null } }, data: { moderate: null } });
    return { cancelled: r.count };
  }

  /**
   * Work through the waiting comments, one at a time. Stops when Meta's hourly
   * allowance runs low or it can't be reached; the inbox's 10-minute pass (and a
   * restart) picks up what's left.
   */
  async runModeration(maxMs = MODERATE_RUN_MS) {
    return withLock(MODERATE_LOCK, async () => {
      const until = Date.now() + maxMs;
      let done = 0;
      while (Date.now() < until) {
        if (await metaShouldWait('facebook', META_MODERATE_MAX)) break;
        const item = await this._prisma.inboxItem.findFirst({ where: { moderate: { not: null } }, orderBy: { publishedAt: 'desc' }, select: { id: true, organizationId: true, moderate: true } });
        if (!item) break;
        try {
          await this.moderate(item.organizationId, item.id, item.moderate as BulkModerateAction);
          done++;
        } catch (err: any) {
          const message = String(err?.message || err);
          if (isMetaLimitText(message)) {
            await noteMetaUsage(META_FULL);
            break;
          }
          if (/^Couldn't reach/.test(message)) break;
          // it can't be done: back to the lists, saying why
          await this._prisma.inboxItem.updateMany({ where: { id: item.id }, data: { moderate: null, moderateError: clip(message, 500) } });
        }
      }
      return done;
    });
  }

  async act(organizationId: string, itemId: string, action: InboxAction, text?: string) {
    const clean = (text || '').trim();
    const needsText = action === 'reply' || action === 'quote';
    if (needsText && !clean) throw new Error('Write something first');
    const { item, integration } = await this.itemWithChannel(organizationId, itemId);

    let externalId: string | null = null;
    if (item.platform === 'nostr') {
      if (!item.raw) throw new Error('Original note missing; sync again');
      const target = JSON.parse(item.raw) as Event;
      const nostr = new NostrInbox();
      const relays = await nostr.relays(integration.internalId);
      try {
        const template =
          action === 'reply'
            ? buildReply(target, clean, integration.internalId, relays)
            : action === 'quote'
            ? buildQuote(target, clean, relays)
            : action === 'like'
            ? buildLike(target, relays)
            : buildRepost(target, relays);
        externalId = (await nostr.publish(relays, template, this.nostrSecret(integration))).id;
      } finally {
        nostr.close(relays);
      }
    } else if (item.platform === 'x') {
      const limit = xIsPremium(integration) ? 25000 : 280;
      if (needsText && clean.length > limit) {
        throw new Error(`X posts are limited to ${limit.toLocaleString()} characters${limit === 280 ? ' (tick Verified in the channel preferences if this account has X Premium)' : ''}`);
      }
      const x = new XInbox(await this.token(integration));
      if (action === 'reply') externalId = await x.reply(item.externalId, clean);
      if (action === 'quote') externalId = await x.quote(item.externalId, clean);
      if (action === 'repost') await x.repost(integration.internalId, item.externalId);
      if (action === 'like') await x.like(integration.internalId, item.externalId);
      const link = (action === 'reply' || action === 'quote') && hasLink(clean);
      await this.charge(integration, 'write', 'x-write', link ? { urlWrites: 1 } : { writes: 1 });
    } else if (item.platform === 'facebook') {
      if (action === 'repost' || action === 'quote') throw new Error('Facebook comments can be replied to or liked');
      const fb = new FacebookInbox(integration.internalId, await this.token(integration));
      let thread = item.externalId;
      try {
        thread = JSON.parse(item.raw || '{}').thread || thread;
      } catch {
        // keep the comment itself
      }
      if (action === 'reply') externalId = await fb.reply(thread, clean);
      if (action === 'like') await fb.like(item.externalId);
    } else if (item.platform === 'instagram') {
      if (action !== 'reply') throw new Error('Instagram comments can be replied to; liking them isn’t possible through Instagram’s API');
      const ig = new InstagramInbox(integration.internalId, await this.token(integration));
      if (item.kind === 'mention') {
        // a tag: only possible when the caption @mentions the account
        try {
          externalId = await ig.replyToMention(item.inReplyToId || item.externalId.replace(/^tag:/, ''), clean);
        } catch (err: any) {
          throw new Error(`Instagram only allows replying when the caption @mentions you; open the post to comment instead. (${err?.message || err})`);
        }
      } else {
        let thread = item.externalId;
        try {
          thread = JSON.parse(item.raw || '{}').thread || thread;
        } catch {
          // keep the comment itself
        }
        externalId = await ig.reply(thread, clean);
      }
    } else {
      throw new Error('This channel does not support that yet');
    }

    const stamp = new Date();
    await this._prisma.inboxItem.update({
      where: { id: item.id },
      data: {
        readAt: item.readAt || stamp,
        [ACTION_STAMP[action]]: stamp,
      },
    });
    return { ok: true, externalId };
  }
}
