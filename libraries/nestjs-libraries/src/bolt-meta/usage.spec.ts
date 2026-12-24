jest.mock('@gitroom/helpers/utils/timer', () => ({ timer: jest.fn(async () => undefined) }));
jest.mock('@gitroom/nestjs-libraries/bolt-media/instagram.fit', () => ({ fitForInstagram: async (u: string) => u }));
import * as diagnostics from 'diagnostics_channel';
import { timer } from '@gitroom/helpers/utils/timer';
import { BadBody } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { InstagramProvider } from '@gitroom/nestjs-libraries/integrations/social/instagram.provider';
import { FacebookInbox } from '@gitroom/nestjs-libraries/bolt-inbox/facebook.inbox';
import { InstagramInbox } from '@gitroom/nestjs-libraries/bolt-inbox/instagram.inbox';
import { isMetaLimit, metaInboxWait, META_LIMIT_MESSAGE, metaShouldWait, metaUsage, noteMetaUsage, parseUsage } from './usage';

const LIMIT = '{"error":{"message":"(#4) Application request limit reached","type":"OAuthException","is_transient":true,"code":4,"fbtrace_id":"x"}}';
const BLOCKED = '{"error":{"message":"Application request limit reached","type":"OAuthException","code":4,"error_subcode":2207051}}';

const answer = (status: number, body: string) => ({ status, text: async () => body, json: async () => JSON.parse(body) });
const channel = { internalId: 'ig1', profile: 'me' } as any;
const single = { type: 'graph.facebook.com', postType: 'single', containers: ['c1'], message: 'hi' } as any;

describe('Meta limit', () => {
  const realFetch = global.fetch;
  let answers: any[];
  let urls: string[];
  beforeEach(async () => {
    (timer as jest.Mock).mockClear();
    await noteMetaUsage(0);
    answers = [];
    urls = [];
    global.fetch = jest.fn(async (url: any) => {
      urls.push(String(url));
      return answers.shift();
    }) as any;
  });
  afterAll(() => {
    global.fetch = realFetch;
  });

  it('tells the call limit from a blocked action', () => {
    expect(isMetaLimit(LIMIT)).toBe(true);
    expect(isMetaLimit(BLOCKED)).toBe(false);
    expect(isMetaLimit('{"error":{"code":400}}')).toBe(false);
    const ig = new InstagramProvider();
    expect(ig.handleErrors(LIMIT, 403)?.value).toBe(META_LIMIT_MESSAGE);
    expect(ig.handleErrors(BLOCKED, 403)?.value).toBe('Instagram blocked your request');
  });

  it('keeps a post pending when the status check is refused, then finishes', async () => {
    const ig = new InstagramProvider();
    answers = [answer(403, LIMIT), answer(200, '{"status_code":"FINISHED"}')];
    expect(await ig.checkPostStatus('t', single, channel)).toEqual({ status: 'pending', pendingData: single });
    expect(timer).toHaveBeenCalledTimes(1);
    expect(await metaShouldWait('instagram', 80)).toBe(true);
    expect(await metaShouldWait('x', 80)).toBe(false);
    expect((await ig.checkPostStatus('t', single, channel)).status).toBe('ready');
  });

  it('does not fail a post whose publish call was refused', async () => {
    const ig = new InstagramProvider();
    answers = [answer(403, LIMIT)];
    expect((await ig.finalizePost('t', single, channel)).status).toBe('pending');
    expect(urls).toHaveLength(1);
  });

  it('still fails a post Instagram rejects', async () => {
    const ig = new InstagramProvider();
    answers = [answer(400, '{"error":{"code":36003,"error_subcode":2207009}}')];
    await expect(ig.finalizePost('t', single, channel)).rejects.toBeInstanceOf(BadBody);
  });

  it('waits to create the photo, and gives up after a while', async () => {
    const ig = new InstagramProvider();
    const post = [{ id: 'p', message: 'hi', media: [{ path: 'https://x.test/a.mp4' }], settings: { post_type: 'post' } }] as any;
    answers = [answer(403, LIMIT), answer(403, LIMIT), answer(200, '{"id":"c9"}')];
    const [r] = await ig.postPending('ig1', 't', post, channel);
    expect((r as any).pendingData.containers).toEqual(['c9']);
    answers = Array.from({ length: 30 }, () => answer(403, LIMIT));
    await expect(ig.postPending('ig1', 't', post, channel)).rejects.toThrow(META_LIMIT_MESSAGE);
    expect(answers.length).toBe(15);
  });

  it('checks Meta inboxes hourly, and not when the allowance runs low', async () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000);
    expect(await metaInboxWait('facebook', ago(10))).toBe(true);
    expect(await metaInboxWait('facebook', ago(60))).toBe(false);
    expect(await metaInboxWait('instagram', null)).toBe(false);
    expect(await metaInboxWait('x', ago(1))).toBe(false);
    await noteMetaUsage(85);
    expect(await metaInboxWait('facebook', ago(60))).toBe(true);
  });

  it('reads past the first page of new comments on a busy post', async () => {
    const since = new Date('2026-12-24T10:00:00Z');
    const ok = (o: any) => ({ ok: true, ...answer(200, JSON.stringify(o)) });
    const more = { next: 'https://x', cursors: { after: 'CUR' } };
    const fbC = (id: string, h: number) => ({ id, message: 'm', created_time: `2026-12-24T${h}:00:00Z`, from: { id: 'u' } });
    answers = [
      ok({ data: [{ id: 'p1', updated_time: '2026-12-24T13:00:00Z' }] }),
      ok({ data: [fbC('a', 13)], paging: more }),
      ok({ data: [fbC('b', 12), fbC('old', '09' as any)], paging: more }),
    ];
    expect((await new FacebookInbox('pg', 't').comments(since)).items.map((i) => i.id)).toEqual(['b', 'a']);
    expect(urls[2]).toContain('&after=CUR');
    const igC = (id: string, h: number) => ({ id, text: 'm', timestamp: `2026-12-24T${h}:00:00Z`, username: 'u' });
    answers = [
      ok({ data: [{ id: 'm1', timestamp: new Date().toISOString(), comments: { data: [igC('a', 13)], paging: more } }] }),
      ok({ data: [igC('b', 12)] }),
    ];
    expect((await new InstagramInbox('ig1', 't').comments(since, { id: 'ig1' })).items.map((i) => i.id)).toEqual(['b', 'a']);
  });

  it('reads the usage Meta reports on every answer', async () => {
    expect(parseUsage('{"call_count":28,"total_time":61,"total_cputime":3}')).toBe(61);
    expect(parseUsage('nope')).toBeNull();
    const send = (origin: string, percent: number) =>
      diagnostics.channel('undici:request:headers').publish({
        request: { origin },
        response: { headers: [Buffer.from('X-App-Usage'), Buffer.from(`{"call_count":${percent}}`)] },
      });
    send('https://graph.facebook.com', 72);
    send('https://example.com', 99);
    await new Promise((r) => setTimeout(r, 5));
    expect(await metaUsage()).toBe(72);
  });
});
