// Bolt Advantage: one inbox sync pass.
import { Injectable } from '@nestjs/common';
import { Activity, ActivityMethod } from 'nestjs-temporal-core';
import { InboxService } from '@gitroom/nestjs-libraries/bolt-inbox/inbox.service';
import { DmService } from '@gitroom/nestjs-libraries/bolt-inbox/dm.service';
import { FollowsService } from '@gitroom/nestjs-libraries/bolt-inbox/follows.service';
import { CompetitorsService } from '@gitroom/nestjs-libraries/bolt-competitors/competitors.service';
import { QueueService } from '@gitroom/nestjs-libraries/bolt-queue/queue.service';
import { BoltAnalyticsService } from '@gitroom/nestjs-libraries/bolt-analytics/bolt-analytics.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { boltWorkerBeat } from '@gitroom/orchestrator/bolt.watchdog';

@Injectable()
@Activity()
export class BoltInboxActivity {
  constructor(
    private _inbox: InboxService,
    private _dms: DmService,
    private _follows: FollowsService,
    private _competitors: CompetitorsService,
    private _queue: QueueService,
    private _analytics: BoltAnalyticsService,
    private _posts: PostsService
  ) {}

  @ActivityMethod()
  async syncBoltInbox() {
    boltWorkerBeat();
    // bulk hides and deletes that were paused (or cut off by a restart)
    await this._inbox.runModeration(5 * 60_000).catch(() => undefined);
    await this._inbox.syncAll();
    await this._dms.syncAll();
    await this._follows.syncAll();
    // once a day each; cheap to ask every pass
    await this._competitors.syncDue().catch(() => undefined);
    // X stats at each client's scheduled time; nothing happens until a time passes
    await this._analytics.xScheduledPull().catch(() => undefined);
  }

  /** Sunday-morning refresh of queues set to keep their times updated. */
  @ActivityMethod()
  async adjustBoltQueues() {
    await this._queue.adjustDue(new Date(), (org, integration, change) => this._posts.boltChangeQueue(org, integration, change));
  }
}
