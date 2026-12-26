// Bolt Advantage: the Bolt features on the API-key public API (/public/v1/bolt/...),
// for bots and automations (n8n, Make, scripts). Same data and rules as the
// MCP tools — both go through BoltApiService.
import { Body, Controller, Delete, Get, HttpException, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { BoltApiService } from '@gitroom/nestjs-libraries/bolt-api/bolt.api.service';

const list = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
const wrap = async <T>(fn: () => Promise<T>) => {
  try {
    return await fn();
  } catch (e: any) {
    throw new HttpException(e?.message || 'Something went wrong', 400);
  }
};
const ids = (body: any) => {
  if (!Array.isArray(body?.ids) || typeof body?.action !== 'string') throw new HttpException('Send { ids: [...], action }', 400);
  return body.ids.map(String) as string[];
};

@ApiTags('Public API')
@Controller('/public/v1/bolt')
export class PublicBoltController {
  constructor(private _api: BoltApiService) {}

  // ---------- inbox ----------

  @Get('/inbox')
  inbox(
    @GetOrgFromRequest() org: Organization,
    @Query('status') status?: string,
    @Query('channels') channels?: string,
    @Query('kinds') kinds?: string,
    @Query('tag') tag?: string,
    @Query('q') q?: string,
    @Query('showMuted') showMuted?: string,
    @Query('page') page?: string,
    @Query('toUsOnly') toUsOnly?: string,
    @Query('hideUnnamed') hideUnnamed?: string,
    @Query('flaggedOnly') flaggedOnly?: string
  ) {
    return this._api.inbox(org.id, {
      status,
      channels: list(channels),
      kinds: list(kinds),
      tag,
      q,
      showMuted: showMuted === 'true',
      page: Number(page) || 0,
      toUsOnly: toUsOnly === 'true',
      hideUnnamed: hideUnnamed === 'true',
      flaggedOnly: flaggedOnly === 'true',
    });
  }

  /** Body: the same filters as GET /inbox (channels and kinds as arrays) plus action. Applies to every page. */
  @Post('/inbox/mark-matching')
  markInboxMatching(@GetOrgFromRequest() org: Organization, @Body() body: any) {
    return wrap(() => this._api.markInboxMatching(org.id, body || {}, body?.action));
  }

  /**
   * Hide or delete many Facebook/Instagram comments on the network itself, in the background.
   * Body: { action: "hide" | "delete", ids } or { action, matching: true, ...the same filters as GET /inbox (channels and kinds as arrays) }.
   */
  @Post('/inbox/moderate')
  moderateMany(@GetOrgFromRequest() org: Organization, @Body() body: any) {
    return wrap(async () => this._api.moderateMany(org.id, body || {}));
  }

  /** Stop a bulk hide or delete: comments still waiting go back to the inbox. */
  @Post('/inbox/moderate-cancel')
  cancelModeration(@GetOrgFromRequest() org: Organization) {
    return this._api.cancelModeration(org.id);
  }

  /** action: read, unread, archive, unarchive, or unflag (takes off the alert-word flag). */
  @Post('/inbox/mark')
  markInbox(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    return wrap(() => this._api.markInbox(org.id, ids(body), body.action!));
  }

  /** Words that never count as an alert word, on any channel. */
  @Get('/inbox/safe-words')
  safeWords(@GetOrgFromRequest() org: Organization) {
    return this._api.safeWords(org.id, 'list');
  }

  /** Body: { words: [...] }. Also takes the flag off comments that were only flagged for these. */
  @Post('/inbox/safe-words')
  addSafeWords(@GetOrgFromRequest() org: Organization, @Body() body: { words?: unknown }) {
    return wrap(() => this._api.safeWords(org.id, 'add', body?.words));
  }

  /** Body: { words: [...] }. New comments with them are flagged again. */
  @Post('/inbox/safe-words/remove')
  removeSafeWords(@GetOrgFromRequest() org: Organization, @Body() body: { words?: unknown }) {
    return wrap(() => this._api.safeWords(org.id, 'remove', body?.words));
  }

  /** action: reply, repost, quote or like (body { text } for reply and quote); hide, delete or ban for Facebook/Instagram comments. */
  @Post('/inbox/:id/:action')
  respond(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Param('action') action: string, @Body() body: { text?: string }) {
    return wrap(() => this._api.respond(org.id, id, action, body?.text));
  }

  // ---------- team notes ----------

  /** The private team note on a post (post id or group). Never published. */
  @Get('/posts/:id/note')
  postNote(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return wrap(() => this._api.postNote(org.id, id));
  }

  /** Body: { text }. Empty text removes the note. */
  @Put('/posts/:id/note')
  setPostNote(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { text?: string }) {
    return wrap(() => this._api.setPostNote(org.id, id, body?.text));
  }

  // ---------- post tags ----------

  /** The tags posts can have: id, name, color. */
  @Get('/tags')
  postTags(@GetOrgFromRequest() org: Organization) {
    return this._api.postTags(org.id);
  }

  /** Body: { name, color? } (color as #rrggbb). A name that exists returns that tag, with created: false. */
  @Post('/tags')
  createPostTag(@GetOrgFromRequest() org: Organization, @Body() body: { name?: string; color?: string }) {
    return wrap(() => this._api.createPostTag(org.id, body || {}));
  }

  /** Body: { name?, color? } */
  @Put('/tags/:id')
  updatePostTag(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { name?: string; color?: string }) {
    return wrap(() => this._api.updatePostTag(org.id, id, body || {}));
  }

  /** Deletes the tag and takes it off every post. The posts stay. */
  @Delete('/tags/:id')
  deletePostTag(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return wrap(() => this._api.deletePostTag(org.id, id));
  }

  /** Body: { ids: [post ids], action: add | remove | set, tags: [names or ids] }. Up to 200 posts. */
  @Post('/posts/tags')
  changeTagsOnPosts(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string; tags?: string[] }) {
    return wrap(() => this._api.changeTagsOnPosts(org.id, ids(body), body.action, body.tags));
  }

  /** The tags on a post (post id or group), for each channel it goes to. */
  @Get('/posts/:id/tags')
  tagsOnPost(@GetOrgFromRequest() org: Organization, @Param('id') id: string) {
    return wrap(() => this._api.tagsOnPosts(org.id, [id]));
  }

  /** Body: { tags: [names or ids] }. The post ends up with exactly these; an empty list clears them. */
  @Put('/posts/:id/tags')
  setTagsOnPost(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { tags?: string[] }) {
    return wrap(() => this._api.changeTagsOnPosts(org.id, [id], 'set', body?.tags));
  }

  // ---------- competitors ----------

  @Get('/competitors')
  competitors(@GetOrgFromRequest() org: Organization, @Query('clientId') clientId?: string, @Query('days') days?: string) {
    return this._api.competitors(org.id, { clientId, days: Number(days) || 30 });
  }

  @Post('/competitors')
  addCompetitor(@GetOrgFromRequest() org: Organization, @Body() body: { platform?: string; handle?: string; clientId?: string | null }) {
    return wrap(() => this._api.addCompetitor(org.id, body || {}));
  }

  // ---------- follows ----------

  @Get('/follows')
  follows(
    @GetOrgFromRequest() org: Organization,
    @Query('status') status?: string,
    @Query('channels') channels?: string,
    @Query('tag') tag?: string,
    @Query('q') q?: string,
    @Query('showMuted') showMuted?: string,
    @Query('page') page?: string
  ) {
    return this._api.follows(org.id, { status, channels: list(channels), tag, q, showMuted: showMuted === 'true', page: Number(page) || 0 });
  }

  @Post('/follows/mark')
  markFollows(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    return wrap(() => this._api.markFollows(org.id, ids(body), body.action!));
  }

  /** Body: { followId } to follow back, or { channelId, personId } to follow anyone in the inbox. */
  @Post('/follow')
  follow(@GetOrgFromRequest() org: Organization, @Body() body: { followId?: string; channelId?: string; personId?: string }) {
    return wrap(() => this._api.follow(org.id, body || {}));
  }

  // ---------- direct messages ----------

  @Get('/messages')
  conversations(
    @GetOrgFromRequest() org: Organization,
    @Query('status') status?: string,
    @Query('channels') channels?: string,
    @Query('tag') tag?: string,
    @Query('q') q?: string,
    @Query('showMuted') showMuted?: string,
    @Query('page') page?: string
  ) {
    return this._api.conversations(org.id, { status, channels: list(channels), tag, q, showMuted: showMuted === 'true', page: Number(page) || 0 });
  }

  @Post('/messages/mark')
  markConversations(@GetOrgFromRequest() org: Organization, @Body() body: { ids?: string[]; action?: string }) {
    return wrap(() => this._api.markConversations(org.id, ids(body), body.action!));
  }

  @Get('/messages/:id')
  conversation(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Query('before') before?: string, @Query('markRead') markRead?: string) {
    return wrap(() => this._api.conversation(org.id, id, { before, markRead: markRead === 'true' }));
  }

  @Post('/messages/:id/send')
  send(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { text?: string }) {
    return wrap(() => this._api.sendMessage(org.id, id, String(body?.text || '')));
  }

  // ---------- people ----------

  @Get('/people')
  async people(@GetOrgFromRequest() org: Organization, @Query('muted') muted?: string, @Query('tag') tag?: string) {
    return { people: await this._api.people(org.id, { muted: muted === undefined ? undefined : muted === 'true', tag }), tags: await this._api.tags(org.id) };
  }

  /** Many people at once: { ids, addTags?, removeTags?, muted?, note?, noteMode?: "append" | "replace" }. */
  @Put('/people')
  peopleBulk(
    @GetOrgFromRequest() org: Organization,
    @Body() body: { ids?: string[]; addTags?: unknown; removeTags?: unknown; muted?: boolean; note?: string | null; noteMode?: 'append' | 'replace' }
  ) {
    if (!Array.isArray(body?.ids) || !body.ids.length) throw new HttpException('Send { ids: [...] }', 400);
    return wrap(() => this._api.updatePeople(org.id, body.ids!, body));
  }

  @Put('/people/:id')
  person(@GetOrgFromRequest() org: Organization, @Param('id') id: string, @Body() body: { tags?: unknown; muted?: boolean; note?: string | null }) {
    return wrap(() => this._api.updatePerson(org.id, id, body || {}));
  }

  // ---------- queue and pause ----------

  @Get('/queue')
  queues(@GetOrgFromRequest() org: Organization, @Query('next') next?: string) {
    return this._api.queues(org.id, Number(next) || 5);
  }

  @Put('/queue/pause')
  pause(@GetOrgFromRequest() org: Organization, @Body() body: { paused?: boolean }) {
    if (typeof body?.paused !== 'boolean') throw new HttpException('Send { paused: true | false }', 400);
    return wrap(() => this._api.setPaused(org.id, body.paused!));
  }

  @Get('/queue/:integrationId/next')
  next(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Query('count') count?: string) {
    return this._api.nextOpenTimes(org.id, integrationId, Number(count) || 1);
  }

  /** Body: { postId, to } — to is one of the channel's queue times (UTC). The queued posts in between shift by one. */
  @Post('/queue/move')
  moveQueued(@GetOrgFromRequest() org: Organization, @Body() body: { postId?: string; to?: string }) {
    return wrap(() => this._api.queueMove(org.id, String(body?.postId || ''), body?.to));
  }

  /** Body: { ids?, apply? }. Puts posts left outside the queue times back on them; only a preview unless apply is true. */
  @Post('/queue/:integrationId/line-up')
  lineUp(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Body() body: { ids?: string[]; apply?: boolean }) {
    return wrap(() => this._api.queueLineUp(org.id, integrationId, Array.isArray(body?.ids) ? body.ids.map(String) : undefined, body?.apply === true));
  }

  /** Body: { postId? } — an already scheduled post that will take the front, so its own time counts as open. */
  @Post('/queue/:integrationId/front')
  front(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Body() body?: { postId?: string }) {
    return wrap(() => this._api.queueFront(org.id, integrationId, body?.postId ? String(body.postId) : undefined));
  }

  @Put('/queue/:integrationId')
  updateQueue(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Body() body: any) {
    return wrap(() => this._api.updateQueue(org.id, integrationId, body || {}));
  }

  // ---------- client costs ----------

  @Get('/costs')
  costs(@GetOrgFromRequest() org: Organization, @Query('from') from?: string, @Query('to') to?: string) {
    return wrap(() => this._api.costs(org.id, from, to));
  }

  // ---------- saved analytics ----------

  @Get('/analytics')
  analytics(
    @GetOrgFromRequest() org: Organization,
    @Query('days') days?: string,
    @Query('integrationId') integrationId?: string,
    @Query('timeZone') timeZone?: string,
    @Query('include') include?: string
  ) {
    return this._api.analytics(org.id, { days: Number(days) || undefined, integrationId, timeZone, include: list(include) });
  }

  // ---------- Canva ----------

  @Get('/canva')
  canvaStatus(@GetOrgFromRequest() org: Organization) {
    return this._api.canvaStatus(org.id);
  }

  @Get('/canva/designs')
  canvaDesigns(@GetOrgFromRequest() org: Organization, @Query('q') q?: string, @Query('continuation') continuation?: string) {
    return wrap(() => this._api.canvaDesigns(org.id, q || undefined, continuation || undefined));
  }

  @Post('/canva/designs')
  canvaNewDesign(@GetOrgFromRequest() org: Organization, @Body() body: { size?: string; width?: number; height?: number; title?: string }) {
    return wrap(() => this._api.canvaNewDesign(org.id, body || {}));
  }

  @Post('/canva/import')
  canvaImport(@GetOrgFromRequest() org: Organization, @Body() body: { designId?: string; pages?: number[]; format?: 'jpg' | 'png' }) {
    if (!body?.designId) throw new HttpException('designId is required', 400);
    const pages = Array.isArray(body.pages) ? body.pages.map(Number).filter((n) => Number.isFinite(n)) : undefined;
    return wrap(() => this._api.canvaImport(org.id, String(body.designId), { pages, format: body.format }));
  }
}
