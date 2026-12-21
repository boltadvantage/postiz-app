// Bolt Advantage: when X stats and X follower lists are pulled. X bills every
// item it returns, so instead of re-reading all the time each pull happens at
// set times: a default for everyone, and an override per client (Postiz
// customer) for clients whose reports or follow-backs run on another day.
// Times are local to the X budget's time zone.
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';
import type { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

dayjs.extend(utc);
dayjs.extend(timezone);

/** days: 0 = Sunday … 6 = Saturday (none = never); minute: minutes after midnight */
export type PullTime = { days: number[]; minute: number };
export type PullKind = 'stats' | 'follows';
export type PullSchedule = { default: PullTime; clients: Record<string, PullTime> };
export type XSchedules = Record<PullKind, PullSchedule>;

const SETTINGS_KEY = 'x-schedules';
const CACHE_MS = 30_000;

/** Friday 4 PM for stats (before the weekly reports), Monday 8 AM for new followers. */
export const DEFAULT_SCHEDULES: XSchedules = {
  stats: { default: { days: [5], minute: 16 * 60 }, clients: {} },
  follows: { default: { days: [1], minute: 8 * 60 }, clients: {} },
};

/** A valid pull time, or null. */
export function normalizePullTime(raw: any): PullTime | null {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.days)) return null;
  const minute = Number(raw.minute);
  if (!Number.isInteger(minute) || minute < 0 || minute > 1439) return null;
  const nums = raw.days.map(Number);
  if (nums.some((d: number) => !Number.isInteger(d) || d < 0 || d > 6)) return null;
  return { days: [...new Set<number>(nums)].sort((a, b) => a - b), minute };
}

function normalizeSchedule(raw: any, fallback: PullSchedule): PullSchedule {
  const clients: Record<string, PullTime> = {};
  for (const [id, t] of Object.entries(raw?.clients || {})) {
    const pt = normalizePullTime(t);
    if (id && pt) clients[id] = pt;
  }
  return { default: normalizePullTime(raw?.default) || fallback.default, clients };
}

export const mergeSchedules = (saved: any): XSchedules => ({
  stats: normalizeSchedule(saved?.stats, DEFAULT_SCHEDULES.stats),
  follows: normalizeSchedule(saved?.follows, DEFAULT_SCHEDULES.follows),
});

let cache: { at: number; value: XSchedules } | null = null;

export async function xSchedules(prisma: PrismaService): Promise<XSchedules> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const row = await prisma.boltSetting.findUnique({ where: { key: SETTINGS_KEY } });
  let saved: any = null;
  try {
    saved = row ? JSON.parse(row.value) : null;
  } catch {
    saved = null;
  }
  const value = mergeSchedules(saved);
  cache = { at: Date.now(), value };
  return value;
}

/**
 * Checks and saves an admin's schedules. `clientIds` are the clients the admin
 * may set; overrides for other clients (another workspace's) are kept as they are.
 */
export async function saveXSchedules(prisma: PrismaService, input: any, clientIds: Set<string>) {
  const current = await xSchedules(prisma);
  const next: XSchedules = JSON.parse(JSON.stringify(current));
  for (const kind of ['stats', 'follows'] as PullKind[]) {
    const raw = input?.[kind];
    if (raw === undefined) continue;
    if (raw.default !== undefined) {
      const pt = normalizePullTime(raw.default);
      if (!pt) throw new Error('Pick the days and a time');
      next[kind].default = pt;
    }
    if (raw.clients !== undefined) {
      if (typeof raw.clients !== 'object' || raw.clients === null) throw new Error('Bad client times');
      // replace this workspace's overrides, keep everyone else's
      for (const id of Object.keys(next[kind].clients)) if (clientIds.has(id)) delete next[kind].clients[id];
      for (const [id, t] of Object.entries(raw.clients)) {
        if (!clientIds.has(id)) throw new Error('Pick one of your clients');
        const pt = normalizePullTime(t);
        if (!pt) throw new Error('Pick the days and a time for each client');
        next[kind].clients[id] = pt;
      }
    }
  }
  await prisma.boltSetting.upsert({
    where: { key: SETTINGS_KEY },
    create: { key: SETTINGS_KEY, value: JSON.stringify(next) },
    update: { value: JSON.stringify(next) },
  });
  cache = { at: Date.now(), value: next };
  return next;
}

/** The client's own time, else the default. */
export const pullTimeFor = (s: XSchedules, kind: PullKind, customerId?: string | null) =>
  (customerId && s[kind].clients[customerId]) || s[kind].default;

/** The scheduled moment on each local day from `from` stepping by `step` days, first match wins. */
function findSlot(now: Date, pt: PullTime, zone: string, step: 1 | -1, accept: (at: number) => boolean): Date | null {
  if (!pt.days.length) return null;
  const hh = String(Math.floor(pt.minute / 60)).padStart(2, '0');
  const mm = String(pt.minute % 60).padStart(2, '0');
  const local = dayjs(now).tz(zone);
  for (let i = 0; i <= 8; i++) {
    const day = local.add(i * step, 'day');
    if (!pt.days.includes(day.day())) continue;
    const at = dayjs.tz(`${day.format('YYYY-MM-DD')} ${hh}:${mm}`, zone).valueOf();
    if (accept(at)) return new Date(at);
  }
  return null;
}

/** The latest scheduled moment at or before `now`, or null if there's none. */
export const lastSlot = (now: Date, pt: PullTime, zone: string) => findSlot(now, pt, zone, -1, (at) => at <= now.getTime());

/** The next scheduled moment after `now`, for showing in Settings. */
export const nextSlot = (now: Date, pt: PullTime, zone: string) => findSlot(now, pt, zone, 1, (at) => at > now.getTime());

/** Has a scheduled moment passed since the last pull? */
export function isPullDue(now: Date, lastRunAt: Date | null | undefined, pt: PullTime, zone: string) {
  const slot = lastSlot(now, pt, zone);
  return !!slot && (!lastRunAt || lastRunAt.getTime() < slot.getTime());
}
