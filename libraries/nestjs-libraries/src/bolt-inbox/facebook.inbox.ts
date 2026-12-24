// Bolt Advantage: Facebook Page inbox — comments (and replies to comments) on
// the Page's recent posts, and replying to or liking them. Uses the Page token
// Postiz already holds (pages_read_engagement + pages_manage_engagement), and
// costs nothing: Meta doesn't charge for the Graph API, it only rate-limits.
import { META_GRAPH_API_VERSION } from '@gitroom/nestjs-libraries/integrations/social/facebook.provider';
import { unreachable } from '@gitroom/nestjs-libraries/bolt-inbox/meta.dm';
import { facebookToUs } from '@gitroom/nestjs-libraries/bolt-inbox/to-us';

const GRAPH = `https://graph.facebook.com/${META_GRAPH_API_VERSION}`;
/** How far back to look for posts that may have new comments. */
export const FB_POST_DAYS = 30;
const POSTS = 25;
const COMMENTS_PER_PAGE = 100;
// a very busy post in one check; anything past this is dropped
const COMMENT_PAGES = 10;

export type IncomingFacebook = {
  id: string;
  text: string;
  createdAt: Date;
  url: string;
  author: { id: string; name?: string };
  /** the comment it answers, or the Page post for a top-level comment */
  targetId: string;
  targetText: string | null;
  /** Facebook threads are one level deep: replies go on the top-level comment */
  threadId: string;
  /** aimed at the Page (see to-us.ts) */
  toUs: boolean | null;
};

const local = (id: string) => (id.includes('_') ? id.split('_').pop()! : id);

/**
 * A link that opens the comment on Facebook. Built from ids rather than
 * Facebook's permalink_url, which it leaves out (or points at something the
 * viewer can't open) when the app can't read user content.
 */
export function commentUrl(pageId: string, postId: string, commentId: string, threadId: string) {
  const base = `https://www.facebook.com/${pageId}/posts/${local(postId)}?comment_id=${local(threadId)}`;
  return threadId === commentId ? base : `${base}&reply_comment_id=${local(commentId)}`;
}

/** The feed answer → comments by other people newer than `since`, oldest first. */
export function parseFeed(res: any, pageId: string, since: Date) {
  const items: IncomingFacebook[] = [];
  let newest = since.getTime();
  for (const post of res?.data || []) {
    const comments: any[] = post?.comments?.data || [];
    const byId = new Map(comments.map((c) => [c.id, c]));
    for (const c of comments) {
      const at = new Date(c.created_time).getTime();
      if (!Number.isFinite(at) || at <= since.getTime()) continue;
      newest = Math.max(newest, at);
      // the Page's own comments and replies aren't inbox items
      if (c.from?.id === pageId) continue;
      const parent = c.parent?.id ? byId.get(c.parent.id) || c.parent : null;
      items.push({
        id: c.id,
        text: c.message || (c.attachment ? '[attachment]' : ''),
        createdAt: new Date(at),
        url: commentUrl(pageId, post.id, c.id, parent?.id || c.id),
        // Facebook leaves out who wrote it unless the app has pages_read_user_content;
        // keep the comment anyway, as an unnamed person of its own
        author: c.from?.id ? { id: c.from.id, name: c.from.name } : { id: `anon:${c.id}`, name: 'Facebook user' },
        targetId: parent?.id || post.id,
        targetText: (parent ? parent.message : post.message) || null,
        threadId: parent?.id || c.id,
        toUs: facebookToUs(c, parent, pageId),
      });
    }
  }
  items.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return { items, newest: new Date(newest) };
}

/** Graph API errors come back as JSON with an `error` object. */
const graphError = (body: any, fallback: string) => {
  const e = body?.error;
  if (!e) return new Error(fallback);
  if (e.code === 10 || e.code === 200 || e.code === 190) {
    return new Error(`Facebook refused (${e.message}). Reconnect this Page in Postiz.`);
  }
  // Facebook's generic "unknown error" says nothing on its own; the codes help
  const codes = [e.code, e.error_subcode].filter((c) => c !== undefined && c !== null).join('/');
  return new Error(`Facebook: ${e.error_user_msg || e.message || fallback}${codes ? ` (code ${codes})` : ''}`);
};

export class FacebookInbox {
  constructor(private pageId: string, private token: string) {}

  private async call(path: string, init?: RequestInit) {
    const url = `${GRAPH}/${path}${path.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(this.token)}`;
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) });
    } catch (err) {
      throw unreachable('Facebook', err);
    }
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body?.error) throw graphError(body, `HTTP ${res.status}`);
    return body;
  }

  /**
   * New comments on the Page's posts from the last FB_POST_DAYS days. A busy
   * Page's posts-with-comments in one request can take Facebook longer than
   * the timeout, so: list recent posts (small), then read comments only for
   * posts with activity since the last check, one post at a time.
   */
  async comments(since: Date) {
    const postsSince = Math.floor((Date.now() - FB_POST_DAYS * 86400_000) / 1000);
    const list = await this.call(`${this.pageId}/feed?fields=${encodeURIComponent('id,message,permalink_url,updated_time')}&limit=${POSTS}&since=${postsSince}`);
    // a post's updated_time moves when someone comments on it
    const active = (list?.data || []).filter((p: any) => !p.updated_time || Date.parse(p.updated_time) > since.getTime() - 60_000);
    const commentFields = 'id,message,created_time,permalink_url,attachment{type},from{id,name},message_tags,parent{id,message,from{id}}';
    const after = Math.floor(since.getTime() / 1000) - 60;
    for (const post of active) {
      const data: any[] = [];
      let next = '';
      for (let page = 0; page < COMMENT_PAGES; page++) {
        const res: any = await this.call(
          `${post.id}/comments?filter=stream&order=reverse_chronological&limit=${COMMENTS_PER_PAGE}&since=${after}&fields=${encodeURIComponent(commentFields)}${next}`
        );
        data.push(...(res?.data || []));
        const cursor: string | undefined = res?.paging?.next && res.paging.cursors?.after;
        const oldest = Date.parse(res?.data?.[res.data.length - 1]?.created_time);
        if (!cursor || !(oldest > since.getTime())) break;
        next = `&after=${encodeURIComponent(cursor)}`;
      }
      post.comments = { data };
    }
    return parseFeed({ data: active }, this.pageId, since);
  }

  async reply(commentId: string, text: string) {
    const body = await this.call(`${commentId}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: text }),
    });
    return String(body?.id || '') || null;
  }

  async like(commentId: string) {
    await this.call(`${commentId}/likes`, { method: 'POST' });
  }

  /** Hide a comment: only its writer and their friends still see it. */
  async hide(commentId: string) {
    // a plain form-style parameter: the comment endpoint doesn't reliably read JSON
    await this.call(`${commentId}?is_hidden=true`, { method: 'POST' });
  }

  async remove(commentId: string) {
    await this.call(commentId, { method: 'DELETE' });
  }

  /**
   * Have Facebook push this Page's new comments to our webhook (with who wrote
   * them). The list replaces what was there, so messages stay on it.
   */
  async subscribe() {
    const body = await this.call(`${this.pageId}/subscribed_apps?subscribed_fields=feed,messages`, { method: 'POST' });
    return !!body?.success;
  }

  /** Ban someone from the Page: they can't comment, react or message it any more. */
  async ban(userId: string) {
    // Facebook answers with a map keyed by its own id for the person, not
    // always the one we sent, so any answer without an error means it worked
    const tryAs = (param: 'user' | 'asid') =>
      this.call(`${this.pageId}/blocked`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ [param]: [userId] }),
      });
    try {
      await tryAs('user');
    } catch {
      // webhook ids are app-scoped on some apps: those need asid
      await tryAs('asid');
    }
  }
}
