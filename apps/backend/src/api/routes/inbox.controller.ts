// Bolt Advantage: the inbox (mentions, replies, quotes, direct messages) with private people tags and mutes.
import { Body, Controller, Get, HttpException, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { BULK_MODERATE_ACTIONS, INBOX_ACTIONS, InboxFilters, InboxService, MARK_ACTIONS, MENTION_PROVIDERS, MODERATE_ACTIONS } from '@gitroom/nestjs-libraries/bolt-inbox/inbox.service';
import { DmService } from '@gitroom/nestjs-libraries/bolt-inbox/dm.service';
import { inboxSwitches, setInboxSwitch } from '@gitroom/nestjs-libraries/bolt-inbox/switches';
import { FollowsService } from '@gitroom/nestjs-libraries/bolt-inbox/follows.service';
import { FOLLOW_PLATFORMS, saveFollowSetting } from '@gitroom/nestjs-libraries/bolt-inbox/follows';
import { requireOrgAdmin } from '@gitroom/nestjs-libraries/user/require.org.admin';
import { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { alertWords, saveAlertWords } from '@gitroom/nestjs-libraries/bolt-inbox/alert-words';
import { xBudgetSettings } from '@gitroom/nestjs-libraries/bolt-costs/x-billing';

const list = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);

/** The inbox filters from a query string or body (the same names the page uses). */
const filtersFrom = (q: Record<string, any>): InboxFilters => {
  const upTo = q.upTo ? new Date(String(q.upTo)) : undefined;
  return {
    hideUnnamed: String(q.hideUnnamed) === 'true',
    toUsOnly: String(q.toUsOnly) === 'true',
    flaggedOnly: String(q.flaggedOnly) === 'true',
    integrationIds: list(q.channels ? String(q.channels) : undefined),
    kinds: list(q.kinds ? String(q.kinds) : undefined)?.filter((k) => ['mention', 'reply', 'quote'].includes(k)) as any,
    status: (['unread', 'open', 'archived', 'all'].includes(String(q.status || '')) ? q.status : 'open') as any,
    tag: q.tag ? String(q.tag) : undefined,
    showMuted: String(q.showMuted) === 'true',
    q: q.q ? String(q.q).slice(0, 200) : undefined,
    page: Number(q.page) || 0,
    upTo: upTo && !isNaN(upTo.getTime()) ? upTo : undefined,
  };
};
const wrap = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (e: any) {
    throw new HttpException(e?.message || 'Something went wrong', 400);
  }
};

@ApiTags('Inbox')
@Controller('/inbox')
export class InboxController {
  constructor(
    private _inbox: InboxService,
    private _dms: DmService,
    private _prisma: PrismaService,
    private _follows: FollowsService
  ) {}

  private ids = (body: { ids?: unknown }) => {
    if (!Array.isArray(body?.ids)) throw new HttpException('Bad request', 400);
    return body.ids.map(String);
  };

  /** Which channels have mentions or messages switched off. */
  @Get('/switches')
  switches(@GetOrgFromRequest() org: Organization) {
    return inboxSwitches(this._prisma, org.id);
  }

  @Put('/switches/:id')
  async setSwitch(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { mentions?: boolean; messages?: boolean }) {
    requireOrgAdmin(org);
    const channel = await this._prisma.integration.findFirst({ where: { id, organizationId: org.id, deletedAt: null }, select: { id: true } });
    if (!channel) throw new HttpException('Channel not found', 404);
    let next = await inboxSwitches(this._prisma, org.id);
    if (typeof body?.mentions === 'boolean') next = await setInboxSwitch(this._prisma, org.id, id, 'mentions', body.mentions);
    if (typeof body?.messages === 'boolean') next = await setInboxSwitch(this._prisma, org.id, id, 'messages', body.messages);
    return next;
  }

  @Get('/')
  items(@GetOrgFromRequest() org: Organization, @Query() query: Record<string, string>) {
    return this._inbox.list(org.id, filtersFrom(query));
  }

  /** "Select everything": who wrote what these filters match, for tagging, muting or noting them all. */
  @Get('/matching-people')
  matchingPeople(@GetOrgFromRequest() org: Organization, @Query() query: Record<string, string>) {
    return this._inbox.matchingPeople(org.id, filtersFrom(query));
  }

  /** "Select everything": mark, archive or delete everything these filters match, on every page. */
  @Post('/mark-matching')
  markMatching(@GetOrgFromRequest() org: Organization, @Body() body: Record<string, string> & { action?: string }) {
    const action = body?.action;
    if (![...MARK_ACTIONS, 'delete'].includes(action || '')) throw new HttpException('Bad request', 400);
    return this._inbox.markMatching(org.id, filtersFrom(body || {}), action as any);
  }

  /** Hide or delete many comments on Facebook and Instagram: { action, ids } or { action, matching: true, ...filters }. */
  @Post('/moderate')
  moderateMany(@GetOrgFromRequest() org: Organization, @Body() body: Record<string, any>) {
    const action = body?.action;
    if (!(BULK_MODERATE_ACTIONS as readonly string[]).includes(action)) throw new HttpException('Bad request', 400);
    return this._inbox.moderateMany(org.id, body.matching === true ? { filters: filtersFrom(body) } : { ids: this.ids(body) }, action);
  }

  @Post('/moderate-cancel')
  cancelModeration(@GetOrgFromRequest() org: Organization) {
    return this._inbox.cancelModeration(org.id);
  }

  @Get('/counts')
  async counts(@GetOrgFromRequest() org: Organization) {
    const [items, messages, xPaused, follows, budget] = await Promise.all([
      this._inbox.counts(org.id),
      this._dms.unreadCount(org.id),
      this._inbox.xPaused(org.id),
      this._follows.unreadCount(org.id),
      xBudgetSettings(this._prisma),
    ]);
    return { ...items, messages, xPaused, xBudgetZone: budget.timeZone, follows };
  }

  @Get('/tags')
  tags(@GetOrgFromRequest() org: Organization) {
    return this._inbox.tags(org.id);
  }

  @Get('/people')
  people(@GetOrgFromRequest() org: Organization, @Query('muted') muted?: string, @Query('tag') tag?: string) {
    return this._inbox.people(org.id, { muted: muted === undefined ? undefined : muted === 'true', tag });
  }

  /** Many people at once: { ids, addTags?, removeTags?, muted?, note?, noteMode?: "append" | "replace" }. */
  @Put('/people')
  people_bulk(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { ids?: string[]; addTags?: unknown; removeTags?: unknown; muted?: boolean; note?: string | null; noteMode?: 'append' | 'replace' }
  ) {
    if (!Array.isArray(body?.ids) || !body.ids.length) throw new HttpException('Send { ids: [...] }', 400);
    return wrap(() => this._inbox.updatePeople(org.id, body.ids!, body));
  }

  @Put('/people/:id')
  person(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Body() body: { tags?: unknown; muted?: boolean; note?: string | null }
  ) {
    return wrap(() => this._inbox.updatePerson(org.id, id, body || {}));
  }

  /** Alert words per channel: a muted person's comment with one still comes in, with a notification. */
  @Get('/alert-words')
  alertWords(@GetOrgFromRequest() org: Organization) {
    return alertWords(this._prisma, org.id);
  }

  @Put('/alert-words/:id')
  async saveAlertWords(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { words?: unknown }) {
    requireOrgAdmin(org);
    const channel = await this._prisma.integration.findFirst({
      where: { id, organizationId: org.id, deletedAt: null, providerIdentifier: { in: MENTION_PROVIDERS } },
      select: { id: true },
    });
    if (!channel) throw new HttpException('Channel not found', 404);
    return saveAlertWords(this._prisma, org.id, id, body?.words);
  }

  /** Words that never count as an alert word, on any channel. */
  @Get('/safe-words')
  safeWords(@GetOrgFromRequest() org: Organization) {
    return this._inbox.safeWords(org.id);
  }

  @Post('/safe-words')
  addSafeWords(@GetOrgFromRequest() org: Organization, @Body() body: { words?: unknown }) {
    requireOrgAdmin(org);
    return wrap(() => this._inbox.addSafeWords(org.id, body?.words));
  }

  @Post('/safe-words/remove')
  removeSafeWords(@GetOrgFromRequest() org: Organization, @Body() body: { words?: unknown }) {
    requireOrgAdmin(org);
    return this._inbox.removeSafeWords(org.id, body?.words);
  }

  @Post('/sync')
  async sync(@GetOrgFromRequest() org: Organization) {
    // "Check now" spends the install-wide X budget: once a minute per workspace
    if (!(await ioRedis.set(`bolt-inbox:check-now:${org.id}`, '1', 'EX', 60, 'NX'))) {
      return { started: false, running: false, wait: true };
    }
    if ((await this._inbox.isRunning()) || (await this._dms.isRunning())) return { started: false, running: true };
    this._inbox
      .syncAll(org.id, true)
      .then(() => this._dms.syncAll(org.id, true))
      .then(() => this._follows.syncAll(org.id, true))
      .catch(() => undefined);
    return { started: true };
  }

  // ---------- follows (declared before /:id/:action) ----------

  @Get('/follows')
  follows(
    @GetOrgFromRequest() org: Organization,
    @Query('channels') channels?: string,
    @Query('status') status?: string,
    @Query('tag') tag?: string,
    @Query('showMuted') showMuted?: string,
    @Query('q') q?: string,
    @Query('page') page?: string
  ) {
    return this._follows.list(org.id, {
      integrationIds: list(channels),
      status: (['unread', 'open', 'archived', 'all'].includes(status || '') ? status : 'open') as any,
      tag: tag || undefined,
      showMuted: showMuted === 'true',
      q: q ? q.slice(0, 200) : undefined,
      page: Number(page) || 0,
    });
  }

  @Get('/follows/settings')
  followSettings(@GetOrgFromRequest() org: Organization) {
    return this._follows.settings(org.id);
  }

  @Put('/follows/settings/:id')
  async saveFollowSettings(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { on?: boolean; verified?: boolean; minFollowers?: number }) {
    requireOrgAdmin(org);
    const channel = await this._prisma.integration.findFirst({
      where: { id, organizationId: org.id, deletedAt: null, providerIdentifier: { in: FOLLOW_PLATFORMS } },
      select: { id: true },
    });
    if (!channel) throw new HttpException('Channel not found', 404);
    const input: any = {};
    if (typeof body?.on === 'boolean') input.on = body.on;
    if (typeof body?.verified === 'boolean') input.verified = body.verified;
    if (body?.minFollowers !== undefined) input.minFollowers = Number(body.minFollowers) || 0;
    return saveFollowSetting(this._prisma, org.id, id, input);
  }

  @Post('/follows/mark')
  markFollows(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    const action = body?.action;
    if (!['read', 'unread', 'archive', 'unarchive'].includes(action || '')) throw new HttpException('Bad request', 400);
    return this._follows.mark(org.id, this.ids(body), action as any);
  }

  @Post('/follows/delete')
  deleteFollows(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[] }) {
    return this._follows.remove(org.id, this.ids(body));
  }

  @Post('/follows/:id/follow-back')
  followBack(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return wrap(() => this._follows.followBack(org.id, id));
  }

  // ---------- direct messages (declared before /:id/:action so /dm/mark isn't taken for an item action) ----------

  @Get('/dm')
  conversations(
    @GetOrgFromRequest() org: Organization,
    @Query('channels') channels?: string,
    @Query('status') status?: string,
    @Query('tag') tag?: string,
    @Query('showMuted') showMuted?: string,
    @Query('q') q?: string,
    @Query('page') page?: string
  ) {
    return this._dms.conversations(org.id, {
      integrationIds: list(channels),
      status: (['unread', 'open', 'archived', 'all'].includes(status || '') ? status : 'open') as any,
      tag: tag || undefined,
      showMuted: showMuted === 'true',
      q: q ? q.slice(0, 200) : undefined,
      page: Number(page) || 0,
    });
  }

  @Get('/dm/problems')
  problems(@GetOrgFromRequest() org: Organization) {
    return this._dms.problems(org.id);
  }

  @Post('/dm/mark')
  markConversations(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    const action = body?.action;
    if (!['read', 'unread', 'archive', 'unarchive'].includes(action || '') || !Array.isArray(body?.ids)) {
      throw new HttpException('Bad request', 400);
    }
    return this._dms.mark(org.id, body.ids.map(String), action as any);
  }

  @Post('/dm/delete')
  deleteConversations(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[] }) {
    return this._dms.remove(org.id, this.ids(body));
  }

  @Get('/dm/:id')
  messages(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Query('before') before?: string) {
    return wrap(() => this._dms.messages(org.id, id, before && !isNaN(Date.parse(before)) ? before : undefined));
  }

  @Post('/dm/:id/send')
  send(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { text?: string }) {
    return wrap(() => this._dms.send(org.id, id, String(body?.text || '')));
  }

  @Post('/mark')
  mark(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    const action = body?.action;
    if (!(MARK_ACTIONS as readonly string[]).includes(action || '') || !Array.isArray(body?.ids)) {
      throw new HttpException('Bad request', 400);
    }
    return this._inbox.mark(org.id, body.ids.map(String), action as any);
  }

  @Post('/delete')
  deleteItems(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[] }) {
    return this._inbox.remove(org.id, this.ids(body));
  }

  @Post('/:id/:action')
  act(
    @GetOrgFromRequest() org: Organization,
    @Param('id') id: string,
    @Param('action') action: string,
    @Body() body: { text?: string }
  ) {
    if ((MODERATE_ACTIONS as readonly string[]).includes(action)) return wrap(() => this._inbox.moderate(org.id, id, action as any));
    if (!(INBOX_ACTIONS as readonly string[]).includes(action)) throw new HttpException('Unknown action', 400);
    return wrap(() => this._inbox.act(org.id, id, action as any, body?.text));
  }
}
