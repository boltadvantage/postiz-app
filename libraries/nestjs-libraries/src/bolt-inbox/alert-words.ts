// Bolt Advantage: alert words, set per channel. A comment on that channel containing one is flagged in the
// inbox, and one from a muted person comes through anyway (with a
// notification) so they can be banned. Matching sees through the usual
// disguises: any letter after the first may be a symbol (f**k, f*ck), symbols
// may sit between letters (f.u.c.k), and longer forms count (fucking).
// A word in quotes ("ass") matches only on its own, not inside assist.
// Ordinary words that merely start with one (assault, hello, cocktail) are
// left alone; see ORDINARY. Others can be marked safe from the inbox, for the
// whole workspace: only that exact word (heller), never the alert word inside it.
import type { PrismaService } from '@gitroom/nestjs-libraries/database/prisma/prisma.service';

const key = (organizationId: string) => `inbox-alert-words:${organizationId}`;
const MAX_WORDS = 100;
const STAND_IN = '[*#@$%!\\-]';
const BETWEEN = '[*._\\-#@$%!]*';

/**
 * Letters and digits only, 2–30 long, lowercase, no repeats; "quoted" means
 * whole word only. Words typed with symbols inside (f**k) are dropped: the
 * plain word already catches them, and the letters behind a symbol are unknown.
 */
export function cleanWords(input: unknown): string[] {
  const list = Array.isArray(input) ? input : typeof input === 'string' ? input.split(/[\s,]+/) : [];
  const out = new Set<string>();
  for (const w of list) {
    const raw = String(w ?? '').toLowerCase().trim();
    const whole = /^["\u201c\u201d].*["\u201c\u201d]$/.test(raw) && raw.length > 2;
    // punctuation at the ends goes; inside the word it means a disguise
    const word = raw.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '');
    if (!/^[a-z0-9]{2,30}$/.test(word)) continue;
    out.add(whole ? `"${word}"` : word);
    if (out.size >= MAX_WORDS) break;
  }
  return [...out].sort((a, b) => a.replace(/"/g, '').localeCompare(b.replace(/"/g, '')));
}

/** Each channel has its own list: integration id → words. */
export type AlertWords = Record<string, string[]>;

export async function alertWords(prisma: PrismaService, organizationId: string): Promise<AlertWords> {
  const row = await prisma.boltSetting.findUnique({ where: { key: key(organizationId) } });
  try {
    const v = JSON.parse(row?.value || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v).map(([id, w]) => [id, cleanWords(w)]).filter(([, w]) => w.length));
  } catch {
    return {};
  }
}

export async function saveAlertWords(prisma: PrismaService, organizationId: string, integrationId: string, input: unknown) {
  const all = await alertWords(prisma, organizationId);
  const words = cleanWords(input);
  if (words.length) all[integrationId] = words;
  else delete all[integrationId];
  await prisma.boltSetting.upsert({
    where: { key: key(organizationId) },
    create: { key: key(organizationId), value: JSON.stringify(all) },
    update: { value: JSON.stringify(all) },
  });
  return all;
}

const safeKey = (organizationId: string) => `inbox-safe-words:${organizationId}`;
const MAX_SAFE = 500;

/** A flagged word as it's compared: lowercase, without a trailing "!" (Heller! = heller). */
export const safeForm = (word: unknown) => String(word ?? '').toLowerCase().trim().replace(/!+$/, '');

/** One word each, 2-40 long, starting with a letter or digit; symbols inside are kept, as a disguise is its own word. */
export function cleanSafeWords(input: unknown): string[] {
  const words = (Array.isArray(input) ? input : []).map(safeForm).filter((w) => /^[a-z0-9][a-z0-9*#@$%!._-]{1,39}$/.test(w));
  return [...new Set(words)].sort().slice(0, MAX_SAFE);
}

export async function safeWords(prisma: PrismaService, organizationId: string): Promise<string[]> {
  const row = await prisma.boltSetting.findUnique({ where: { key: safeKey(organizationId) } });
  try {
    return cleanSafeWords(JSON.parse(row?.value || '[]'));
  } catch {
    return [];
  }
}

export async function saveSafeWords(prisma: PrismaService, organizationId: string, words: string[]) {
  const value = JSON.stringify(cleanSafeWords(words));
  await prisma.boltSetting.upsert({ where: { key: safeKey(organizationId) }, create: { key: safeKey(organizationId), value }, update: { value } });
  return JSON.parse(value) as string[];
}

const pattern = (entry: string) => {
  const whole = entry.startsWith('"');
  const [first, ...rest] = [...entry.replace(/"/g, '')];
  return `(?<![a-z0-9])${first}${rest.map((c) => `${BETWEEN}(?:${c}|${STAND_IN})`).join('')}${whole ? '(?![a-z0-9])' : ''}`;
};

/**
 * Everyday words that begin like an alert word but have nothing to do with it.
 * Only spelled plainly: a$$ault still counts.
 */
const ORDINARY: Record<string, RegExp> = {
  ass: /^ass(a(d|il|m|nge|ssin|ult|y)|e(mbl|nt|rt|ss|t)|i(duous|gn|mil|st)|o(ciat|rt)|u(ag|m|r))/,
  hell: /^hell(o|en|er)/,
  cock: /^cock(atoo|erel|ney|pit|roach|tail)/,
  tit: /^tit(an|h|l|ra|ul)/,
  cum: /^cum(berland|bersome|in$|mings|mins|ul)/,
  dick: /^dick(ens|inson|son)/,
  anal: /^anal(ges|og|y[stz])/,
  butt: /^butt(e|on|ress)/,
  spic: /^spic(e|y)/,
  retard: /^retardant/,
  nig: /^nig(er(ia|$)|h)/,
  dumb: /^dumb(bell|found)/,
};
const isOrdinary = (entry: string, word: string) => !!ORDINARY[entry]?.test(word.toLowerCase());
// a match runs on to the end of its word
const wholeWord = (entry: string) => new RegExp(`${pattern(entry)}[a-z0-9*#@$%!]*`, 'gi');

/** text → the alert words it contains (empty when none, or no words are set). Words marked safe don't count. */
export function alertMatcher(words: string[], safe: string[] = []) {
  const ok = new Set(safe);
  const tests = words.map((w) => ({ w, re: wholeWord(w) }));
  return (text: string | null | undefined): string[] => {
    if (!text || !tests.length) return [];
    return tests.filter((t) => [...text.matchAll(t.re)].some((m) => !isOrdinary(t.w, m[0]) && !ok.has(safeForm(m[0])))).map((t) => t.w);
  };
}

/**
 * Where the alert words sit in a text, for highlighting: [start, end) pairs,
 * in order, not overlapping. A match runs on to the end of the word, so
 * "fucking" is marked whole, not just "fuck".
 */
export function alertRanges(entries: string[], text: string, safe: string[] = []): Array<[number, number]> {
  const ok = new Set(safe);
  const found: Array<[number, number]> = [];
  for (const entry of entries) {
    if (!/^"?[a-z0-9]{2,30}"?$/.test(entry)) continue;
    const hits = [...text.matchAll(wholeWord(entry))];
    const real = hits.filter((m) => !isOrdinary(entry, m[0]) && !ok.has(safeForm(m[0])));
    // comments flagged before ordinary words were left alone still show why
    for (const m of real.length ? real : hits) found.push([m.index!, m.index! + m[0].length]);
  }
  found.sort((a, b) => a[0] - b[0]);
  const out: Array<[number, number]> = [];
  for (const r of found) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}
