import { readFileSync } from 'fs';
import { join } from 'path';

// Upstream adds a new copy of the post workflow for each change and starts new
// posts on it, without our late-post step. An upstream merge has no conflict
// then, so this is what notices.
const root = join(__dirname, '../../../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('post workflow in use', () => {
  const started = [
    'libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts',
    'apps/orchestrator/src/activities/post.activity.ts',
  ].flatMap((f) => [...read(f).matchAll(/'postWorkflowV(\d)(\d)(\d)'/g)].map((m) => m.slice(1).join('.')));

  it('is the same wherever posts are started', () => {
    expect(started.length).toBeGreaterThanOrEqual(2);
    expect(new Set(started).size).toBe(1);
  });

  it('moves late posts to the next queue time before publishing', () => {
    const source = read(`apps/orchestrator/src/workflows/post-workflows/post.workflow.v${started[0]}.ts`);
    const step = source.indexOf('await boltRequeueIfLate(organizationId, postId)');
    expect(step).toBeGreaterThan(-1);
    expect(step).toBeLessThan(source.indexOf('// Captured AFTER the scheduling sleep'));
  });
});
