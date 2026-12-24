// Bolt Advantage: Meta gives the whole app one hourly allowance of Graph calls,
// shared by publishing, stats and the inbox. Every Graph answer says how much of
// it is used (x-app-usage, in percent). This keeps the latest reading, so
// background jobs stop early and leave room for posts to go out.
import * as diagnostics from 'diagnostics_channel';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

const KEY = 'bolt-meta:usage';
// Meta counts a rolling hour. An old reading lapses, so a paused job tries again
// (just under the inbox's 10-minute beat).
const READING_SECONDS = 9 * 60;
/** Stats can wait for the next pass, so they stop first. */
export const META_STATS_MAX = 60;
/** Inbox checks go on a little longer; past this, only publishing and what a person asks for. */
export const META_INBOX_MAX = 80;
/** Bulk hiding and deleting pauses here and goes on later, so posts keep their share. */
export const META_MODERATE_MAX = 70;
/** Facebook and Instagram inboxes are checked hourly in the background (a little under, as passes run every 10 minutes). */
export const META_INBOX_EVERY_MIN = 55;
/** From here on Meta refuses calls. */
export const META_FULL = 95;

/** What a post says when Meta kept refusing, and how the publisher recognizes that refusal. */
export const META_LIMIT_MESSAGE = 'Meta’s hourly limit for this app was reached, please try again in an hour';

/**
 * Meta's "too many calls" answers: 4 app, 17 user, 32 page, 613 custom, 80001/80002
 * Page and Instagram. Instagram also uses code 4 with a subcode for "action blocked",
 * which is about the content or the account, not about calls.
 */
export function isMetaLimit(body: string) {
  return /"code":\s*(4|17|32|613|80001|80002)\s*[,}]/.test(body) && !/"error_subcode":\s*22070\d\d/.test(body);
}

/** The same refusal once only its words are left (the inbox's own error messages). */
export const isMetaLimitText = (message: string) => /request limit reached|rate limit|too many calls/i.test(message);

/** x-app-usage → the highest of its percentages, or null. */
export function parseUsage(header: string | null | undefined) {
  try {
    const u = JSON.parse(header || '');
    const values = [u.call_count, u.total_time, u.total_cputime].map(Number).filter(Number.isFinite);
    return values.length ? Math.max(...values) : null;
  } catch {
    return null;
  }
}

export async function noteMetaUsage(percent: number) {
  try {
    await ioRedis.set(KEY, JSON.stringify({ percent, at: Date.now() }), 'EX', READING_SECONDS);
  } catch {
    // only a reading
  }
}

/** The latest reading in percent; 0 when there is none from the last few minutes. */
export async function metaUsage() {
  try {
    const { percent, at } = JSON.parse((await ioRedis.get(KEY)) || '{}');
    return Date.now() - at < READING_SECONDS * 1000 ? Number(percent) || 0 : 0;
  } catch {
    return 0;
  }
}

export const isMeta = (provider: string) => provider === 'facebook' || provider === 'instagram';

/** True when a background job for this channel should wait for a later pass. */
export async function metaShouldWait(provider: string, max: number) {
  return isMeta(provider) && (await metaUsage()) >= max;
}

/** True when a background inbox check of this channel should be skipped: checked within the hour, or little allowance left. */
export async function metaInboxWait(provider: string, lastRunAt: Date | null | undefined, now = Date.now()) {
  if (!isMeta(provider)) return false;
  if (lastRunAt && now - lastRunAt.getTime() < META_INBOX_EVERY_MIN * 60_000) return true;
  return metaShouldWait(provider, META_INBOX_MAX);
}

// Graph calls are made all over the app (most of them upstream code), so the
// header is read where every fetch passes: undici's own diagnostics channel.
const flag = Symbol.for('bolt-meta-usage');
if (!(globalThis as any)[flag]) {
  (globalThis as any)[flag] = true;
  diagnostics.subscribe('undici:request:headers', (message: any) => {
    try {
      if (!/^https:\/\/graph\.facebook\.com/.test(String(message?.request?.origin))) return;
      const headers: any[] = message.response?.headers || [];
      for (let i = 0; i + 1 < headers.length; i += 2) {
        if (String(headers[i]).toLowerCase() !== 'x-app-usage') continue;
        const percent = parseUsage(String(headers[i + 1]));
        if (percent !== null) noteMetaUsage(percent);
      }
    } catch {
      // only a reading; never in the way of the request
    }
  });
}
