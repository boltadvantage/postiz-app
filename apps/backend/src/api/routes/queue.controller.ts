// Bolt Advantage: posting queues (per-weekday times per channel).
import { Body, Controller, Get, HttpException, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@gitroom/nestjs-libraries/user/org.from.request';
import { requireOrgAdmin } from '@gitroom/nestjs-libraries/user/require.org.admin';
import { GetUserFromRequest } from '@gitroom/nestjs-libraries/user/user.from.request';
import { QueueService } from '@gitroom/nestjs-libraries/bolt-queue/queue.service';
import { PauseService } from '@gitroom/nestjs-libraries/bolt-queue/pause.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { isValidTimeZone } from '@gitroom/nestjs-libraries/bolt-queue/slots';

@ApiTags('Queue')
@Controller('/queue')
export class QueueController {
  constructor(
    private _queue: QueueService,
    private _pause: PauseService,
    private _posts: PostsService
  ) {}

  /** Make a change and let the channel's queued posts follow; moved: how many did. */
  private async follow<T>(orgId: string, integrationId: string, change: () => Promise<T>) {
    const { result, moved } = await this._posts.boltChangeQueue(orgId, integrationId, change);
    return { ...result, moved };
  }

  @Get('/')
  list(@GetOrgFromRequest() org: Organization) {
    return this._queue.list(org.id);
  }

  // declared before the /:integrationId routes so "pause" isn't read as an id
  @Get('/pause')
  pauseStatus(@GetOrgFromRequest() org: Organization) {
    return this._pause.status(org.id);
  }

  /** Pause stops every scheduled post now; resume restarts them (missed ones go into the queue). */
  @Put('/pause')
  async setPause(@GetOrgFromRequest() org: Organization, @Body() body: { paused?: boolean }) {
    requireOrgAdmin(org);
    if (body?.paused) {
      return { paused: true, ...(await this._pause.pause(org.id)) };
    }
    return { paused: false, ...(await this._posts.resumePosting(org.id)) };
  }

  @Put('/:integrationId/days-off')
  async daysOff(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Body() body: { daysOff?: unknown; timeZone?: string }
  ) {
    try {
      return await this.follow(org.id, integrationId, () => this._queue.setDaysOff(org.id, integrationId, body?.daysOff, body?.timeZone));
    } catch (e: any) {
      throw new HttpException(e.message, 400);
    }
  }

  @Post('/:integrationId/auto-pick')
  async autoPick(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Body() body: { perDay?: unknown }
  ) {
    try {
      return await this.follow(org.id, integrationId, () => this._queue.autoPick(org.id, integrationId, body?.perDay));
    } catch (e: any) {
      throw new HttpException(e.message, 400);
    }
  }

  @Put('/:integrationId')
  async save(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Body() body: { timeZone?: string; slots?: unknown; paused?: boolean; daysOff?: unknown; perDay?: unknown; autoAdjust?: boolean }
  ) {
    try {
      return await this.follow(org.id, integrationId, () => this._queue.save(org.id, integrationId, body || {}));
    } catch (e: any) {
      throw new HttpException(e.message, 400);
    }
  }

  @Get('/:integrationId/suggestions')
  suggestions(
    @GetOrgFromRequest() org: Organization,
    @GetUserFromRequest() user: User,
    @Param('integrationId') integrationId: string,
    @Query('timeZone') timeZone?: string
  ) {
    const tz = [timeZone, user.timezoneName, 'UTC'].find((z) => z && isValidTimeZone(z))!;
    return this._queue.suggestions(org.id, integrationId, tz);
  }

  /** Free the channel's first queue time by pushing its queued posts back one time each. Body: { postId? } a scheduled post that will take it. */
  @Post('/:integrationId/front')
  async front(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Body() body?: { postId?: string }) {
    const res = await this._posts.boltQueueFront(org.id, integrationId, body?.postId ? String(body.postId) : undefined);
    if (!res) throw new HttpException('This channel has no active queue times', 400);
    return res;
  }

  /** Posts outside the channel's queue times, and where they would go. Body: { ids? } picks which ones. Changes nothing. */
  @Post('/:integrationId/line-up/preview')
  async lineUpPreview(@GetOrgFromRequest() org: Organization, @Param('integrationId') integrationId: string, @Body() body: { ids?: string[] }) {
    return (await this._queue.lineUpPlan(org.id, integrationId, Array.isArray(body?.ids) ? body.ids.map(String) : undefined)) || { outside: [] as unknown[], moves: [] as unknown[], noRoom: false };
  }

  /** Move them. moves: the preview's, so nothing moves if the queue changed since. */
  @Post('/:integrationId/line-up')
  lineUp(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Body() body: { ids?: string[]; moves?: { id: string; to: string }[] }
  ) {
    if (!Array.isArray(body?.ids) || !Array.isArray(body?.moves)) throw new HttpException('Send ids and moves from the preview', 400);
    return this._posts.boltQueueLineUp(org.id, integrationId, body.ids.map(String), body.moves);
  }

  /** Drag a queued post to the first queue time in [from, to); the ones in between shift by one. */
  @Post('/move/:postId')
  move(@GetOrgFromRequest() org: Organization, @Param('postId') postId: string, @Body() body: { from?: string; to?: string }) {
    return this._posts.boltQueueMove(org.id, postId, String(body?.from), String(body?.to));
  }

  @Get('/:integrationId/next')
  async next(
    @GetOrgFromRequest() org: Organization,
    @Param('integrationId') integrationId: string,
    @Query('count') count?: string
  ) {
    const n = Math.min(20, Math.max(1, Number(count) || 1));
    return { dates: (await this._queue.next(org.id, integrationId, n)) || [] };
  }
}
