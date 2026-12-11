import { linkedinPageApp, linkedinPageScopes, memberFromMe } from '@gitroom/nestjs-libraries/integrations/social/linkedin.page.provider';

describe('LinkedIn Page app', () => {
  const env = { ...process.env };
  afterEach(() => (process.env = { ...env }));

  it('uses the shared LinkedIn app unless Pages have their own', () => {
    process.env.LINKEDIN_CLIENT_ID = 'main';
    process.env.LINKEDIN_CLIENT_SECRET = 'main-secret';
    delete process.env.LINKEDIN_PAGE_CLIENT_ID;
    expect(linkedinPageApp()).toEqual({ id: 'main', secret: 'main-secret' });
    process.env.LINKEDIN_PAGE_CLIENT_ID = 'page';
    process.env.LINKEDIN_PAGE_CLIENT_SECRET = 'page-secret';
    expect(linkedinPageApp()).toEqual({ id: 'page', secret: 'page-secret' });
  });

  it('asks for OpenID only on the shared app', () => {
    expect(linkedinPageScopes(false)).toEqual(expect.arrayContaining(['openid', 'profile', 'rw_organization_admin']));
    expect(linkedinPageScopes(true)).not.toEqual(expect.arrayContaining(['openid']));
    expect(linkedinPageScopes(true)).not.toContain('profile');
    expect(linkedinPageScopes(true)).toEqual(expect.arrayContaining(['r_basicprofile', 'w_organization_social', 'rw_organization_admin']));
  });

  it('reads the member from /v2/me', () => {
    const me = {
      id: 'abc123',
      localizedFirstName: 'Pat',
      localizedLastName: 'Lee',
      vanityName: 'patlee',
      profilePicture: { 'displayImage~': { elements: [{ identifiers: [{ identifier: 'https://small' }] }, { identifiers: [{ identifier: 'https://large' }] }] } },
    };
    expect(memberFromMe(me)).toEqual({ id: 'abc123', name: 'Pat Lee', picture: 'https://large', vanityName: 'patlee' });
    expect(memberFromMe({ id: 'x', localizedFirstName: 'Solo' })).toEqual({ id: 'x', name: 'Solo', picture: undefined, vanityName: undefined });
  });
});
