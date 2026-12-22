jest.mock('@gitroom/nestjs-libraries/integrations/refresh.integration.service', () => ({ RefreshIntegrationService: class {} }));
jest.mock('@gitroom/nestjs-libraries/integrations/social/facebook.provider', () => ({ META_GRAPH_API_VERSION: 'v25.0' }));
jest.mock('@gitroom/nestjs-libraries/redis/redis.service', () => ({ ioRedis: {} }));
jest.mock('@gitroom/nestjs-libraries/database/prisma/prisma.service', () => ({ PrismaService: class {} }));
import { InboxService } from './inbox.service';

const make = () => {
  const calls: any = {};
  const s: any = Object.create(InboxService.prototype);
  s._prisma = {
    inboxPerson: { findMany: async () => [{ platform: 'x', authorId: 'm', muted: true, tags: null }] },
    inboxItem: {
      count: async (q: any) => ((calls.count = q), 0),
      findMany: async () => [],
      updateMany: async (q: any) => ((calls.update = q), { count: 3 }),
    },
  };
  return { s: s as InboxService, calls };
};

describe('flagged comments', () => {
  it('lists only flagged ones when asked', async () => {
    const { s, calls } = make();
    await s.list('org', { flaggedOnly: true });
    expect(calls.count.where.AND).toContainEqual({ alertWords: { not: null } });
    await s.list('org', {});
    expect(calls.count.where.AND).not.toContainEqual({ alertWords: { not: null } });
  });

  it('takes the flag off the picked comments and nothing else', async () => {
    const { s, calls } = make();
    expect(await s.mark('org', ['a', 'b'], 'unflag')).toEqual({ updated: 3 });
    expect(calls.update).toEqual({ where: { organizationId: 'org', id: { in: ['a', 'b'] } }, data: { alertWords: null } });
  });

  it('takes the flag off everything the filters match', async () => {
    const { s, calls } = make();
    await s.markMatching('org', { flaggedOnly: true, q: 'assault' }, 'unflag');
    expect(calls.update.data).toEqual({ alertWords: null });
    expect(calls.update.where).toMatchObject({ organizationId: 'org', archivedAt: null, content: { contains: 'assault' } });
    expect(calls.update.where.AND).toContainEqual({ alertWords: { not: null } });
  });
});
