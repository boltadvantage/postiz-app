// Bolt Advantage: keeps the worker from silently dying. After a NAS reboot the
// worker can come up before Temporal is ready, or hang later (every task slot
// stuck), and then nothing publishes until someone restarts the container.
// Here: every 5 minutes make sure our background loops are running, and if the
// inbox loop (every 10 minutes) hasn't run in 45, exit so pm2 starts a fresh
// worker. Exiting is safe: Temporal keeps every waiting post.
import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { TemporalService } from 'nestjs-temporal-core';
import { isStale } from '@gitroom/orchestrator/bolt.watchdog.rules';

const TICK_MS = 5 * 60_000;
const STALE_MS = 45 * 60_000;

let lastBeat = Date.now();
/** Called by activities that run on a schedule: proof the worker still takes tasks. */
export function boltWorkerBeat() {
  lastBeat = Date.now();
}

const LOOPS = [
  { type: 'boltInboxWorkflow', id: 'bolt-inbox' },
  { type: 'boltAnalyticsWorkflow', id: 'bolt-analytics' },
];

@Injectable()
export class BoltWatchdog implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly _logger = new Logger('BoltWatchdog');
  private _timer?: NodeJS.Timeout;
  private readonly _started = Date.now();

  constructor(private _temporal: TemporalService) {}

  onApplicationBootstrap() {
    if (process.env.BOLT_WATCHDOG === 'false') return;
    lastBeat = Date.now();
    this._timer = setInterval(() => this.tick().catch(() => undefined), TICK_MS);
    this._timer.unref?.();
  }

  onModuleDestroy() {
    if (this._timer) clearInterval(this._timer);
  }

  private async tick() {
    await this.ensureLoops();
    if (isStale({ now: Date.now(), started: this._started, lastBeat, staleMs: STALE_MS })) {
      this._logger.error(`no scheduled task has run for ${Math.round((Date.now() - lastBeat) / 60_000)} minutes: restarting the worker`);
      // pm2 restarts the process; give the log a moment to flush
      setTimeout(() => process.exit(1), 2000);
    }
  }

  /** Start our loops if they aren't running (the app may have started them before Temporal was up). */
  private async ensureLoops() {
    const client = this._temporal.client?.getRawClient();
    if (!client) return;
    for (const w of LOOPS) {
      try {
        await client.workflow.start(w.type, { workflowId: w.id, taskQueue: 'main', workflowIdConflictPolicy: 'USE_EXISTING' });
      } catch (err: any) {
        this._logger.warn(`could not check ${w.id}: ${err?.message || err}`);
      }
    }
  }
}
