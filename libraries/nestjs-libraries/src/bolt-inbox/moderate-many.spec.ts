jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('@gitroom/nestjs-libraries/integrations/refresh.integration.service', () => ({ RefreshIntegrationService: class {} }));
import { InboxService } from './inbox.service';
import { isMetaLimitText, metaUsage, noteMetaUsage } from '@gitroom/nestjs-libraries/bolt-meta/usage';

/** Items waiting to be moderated, in memory. */
const setup = (ids: string[], fail: (id: string) => string | null = () => null) => {
  const items = ids.map((id) => ({ id, organizationId: 'o', moderate: 'delete' as string | null, moderateError: null as string | null }));
  const prisma = {
    inboxItem: {
      findFirst: async () => items.find((i) => i.moderate) || null,
      updateMany: async ({ where, data }: any) => {
        const hit = items.filter((i) => i.id === where.id);
        hit.forEach((i) => Object.assign(i, data));
        return { count: hit.length };
      },
    },
  };
  const service = new InboxService(prisma as any, {} as any);
  const done: string[] = [];
  service.moderate = (async (_org: string, id: string) => {
    const why = fail(id);
    if (why) throw new Error(why);
    done.push(id);
    items.splice(items.findIndex((i) => i.id === id), 1);
    return { ok: true };
  }) as any;
  return { service, items, done };
};

describe('bulk hide and delete', () => {
  beforeEach(() => noteMetaUsage(0));

  it('works through what waits, and gives back what the network refuses', async () => {
    const { service, items, done } = setup(['a', 'b', 'c'], (id) => (id === 'b' ? 'Facebook refused (no permission)' : null));
    await service.runModeration();
    expect(done).toEqual(['a', 'c']);
    expect(items).toEqual([expect.objectContaining({ id: 'b', moderate: null, moderateError: 'Facebook refused (no permission)' })]);
  });

  it("keeps the rest waiting when Meta's limit is reached, and doesn't call again until it eases", async () => {
    let limited = true;
    const { service, items, done } = setup(['a', 'b'], (id) => (limited && id === 'b' ? 'Facebook: (#4) Application request limit reached (code 4)' : null));
    await service.runModeration();
    expect(done).toEqual(['a']);
    expect(items).toEqual([expect.objectContaining({ id: 'b', moderate: 'delete', moderateError: null })]);
    expect(await metaUsage()).toBeGreaterThanOrEqual(95);
    limited = false;
    await service.runModeration();
    expect(done).toEqual(['a']);
    await noteMetaUsage(10);
    await service.runModeration();
    expect(done).toEqual(['a', 'b']);
  });

  it('knows a limit from other refusals', () => {
    expect(isMetaLimitText('Facebook: (#32) Page request limit reached')).toBe(true);
    expect(isMetaLimitText('Facebook refused (Permissions error). Reconnect this Page in Postiz.')).toBe(false);
  });
});
