'use client';

// Bolt Advantage: inbox — mentions, replies and quotes across channels, with
// private tags and mutes per person, and reply / quote / repost / like in place,
// plus direct messages (see messages.tsx).
import React, { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { LoadingComponent } from '@gitroom/frontend/components/layout/loading';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { Channel, ChannelSwitches, FollowSetting, HoldButton, Pager, Person, PersonPanel, pretty, ProblemNote, SelectionBar, selectedPeople, Status } from '@gitroom/frontend/components/bolt-inbox/shared';
import { Follows } from '@gitroom/frontend/components/bolt-inbox/follows';
import { AlertWords } from '@gitroom/frontend/components/bolt-inbox/alert.words';
import { alertRanges, safeForm } from '@gitroom/nestjs-libraries/bolt-inbox/alert-words';
import { sortByChannelOrder, useChannelOrder } from '@gitroom/frontend/components/bolt-shared/channel.order';
import { Messages } from '@gitroom/frontend/components/bolt-inbox/messages';
import { useIntegrationList } from '@gitroom/frontend/components/launches/helpers/use.integration.list';
import { ChannelAvatar } from '@gitroom/frontend/components/bolt-shared/channel.avatar';
dayjs.extend(relativeTime);

/** One marked word. Clicking it offers to mark it safe. */
const FlaggedWord: FC<{ word: string; entries: string[]; onSafe: (word: string) => Promise<void> }> = ({ word, entries, onSafe }) => {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  // moves the popup left when the word sits near the right edge (phones)
  const [shift, setShift] = useState(0);
  const ref = useRef<HTMLSpanElement>(null);
  const safe = safeForm(word);
  const itself = entries.some((e) => e.replace(/"/g, '') === safe);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <span ref={ref} className="relative inline-block">
      <button
        type="button"
        onClick={() => {
          const left = ref.current?.getBoundingClientRect().left || 0;
          setShift(Math.min(0, document.documentElement.clientWidth - 12 - 250 - left));
          setOpen(!open);
        }}
        aria-expanded={open}
        title={t('flagged_word_hint', 'Not a problem word? Click to mark it safe')}
        className="bg-red-600 text-white rounded-[3px] px-[2px] hover:bg-red-500 cursor-pointer"
      >
        ⚠ {word}
      </button>
      {open && (
        <span style={{ left: shift }} className="absolute z-[20] top-full mt-[4px] w-[250px] rounded-[8px] border border-newTableBorder bg-newBgColorInner p-[10px] flex flex-col gap-[8px] text-[12px] whitespace-normal shadow-lg">
          <span>
            {itself
              ? t('safe_word_itself', '“{{word}}” is an alert word itself. If you mark it safe, comments that say just that aren’t flagged any more, on any channel.', { word: safe, interpolation: { escapeValue: false } })
              : t('safe_word_explain', '“{{word}}” won’t be flagged again on any channel. Comments flagged only for it lose their flag.', { word: safe, interpolation: { escapeValue: false } })}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await onSafe(safe);
              setBusy(false);
              setOpen(false);
            }}
            className="h-[28px] px-[8px] rounded-[6px] bg-[#612BD3] text-white disabled:opacity-50 truncate"
          >
            {t('mark_word_safe', 'Mark “{{word}}” safe', { word: safe, interpolation: { escapeValue: false } })}
          </button>
        </span>
      )}
    </span>
  );
};

/** The comment text with its alert words marked, so it's clear what flagged it. */
const Marked: FC<{ text: string; words?: string | null; safeList: string[]; onSafe: (word: string) => Promise<void> }> = ({ text, words, safeList, onSafe }) => {
  const entries = words ? words.split(',') : [];
  const ranges = entries.length ? alertRanges(entries, text, safeList) : [];
  if (!ranges.length) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => {
    if (a > at) parts.push(text.slice(at, a));
    parts.push(<FlaggedWord key={i} word={text.slice(a, b)} entries={entries} onSafe={onSafe} />);
    at = b;
  });
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts}</>;
};

type Item = {
  id: string;
  integrationId: string;
  platform: string;
  authorId?: string;
  kind: 'mention' | 'reply' | 'quote';
  content: string;
  url: string | null;
  inReplyToText: string | null;
  publishedAt: string;
  readAt: string | null;
  archivedAt: string | null;
  repliedAt: string | null;
  repostedAt: string | null;
  quotedAt: string | null;
  likedAt: string | null;
  /** alert words it contains, comma-separated */
  alertWords?: string | null;
  /** false: answers another commenter in the thread, not the client */
  toUs?: boolean | null;
  /** why a bulk hide or delete of it failed */
  moderateError?: string | null;
  person: Person | null;
};

const DM_PLATFORMS = ['nostr', 'x', 'facebook', 'instagram'];
const MENTION_PLATFORMS = ['nostr', 'x', 'facebook', 'instagram'];
// comment-style platforms: no quotes or reposts
const COMMENT_PLATFORMS = ['facebook', 'instagram'];
/** A comment on our own Facebook or Instagram post, which can be hidden or deleted there. */
const moderatable = (item: Item) => item.platform === 'facebook' || (item.platform === 'instagram' && item.kind !== 'mention');
const FOLLOW_PLATFORMS = ['x', 'nostr'];
const KINDS: Array<{ value: Item['kind']; label: string }> = [
  { value: 'mention', label: 'Mentions' },
  { value: 'reply', label: 'Replies' },
  { value: 'quote', label: 'Quotes' },
];
// X Premium ("Verified" in the channel's preferences) allows 25,000 characters
const X_LIMIT = 280;
const X_PREMIUM_LIMIT = 25000;
const isPremium = (channel?: Channel) => {
  try {
    const s = JSON.parse(channel?.additionalSettings || '[]');
    return Array.isArray(s) && !!s.find((x: any) => x?.title === 'Verified')?.value;
  } catch {
    return false;
  }
};
const limitFor = (platform: string, channel?: Channel) =>
  platform === 'x' ? (isPremium(channel) ? X_PREMIUM_LIMIT : X_LIMIT) : undefined;
const short = (s: string | null, n = 140) => (s && s.length > n ? `${s.slice(0, n)}…` : s || '');
const Composer: FC<{ mode: 'reply' | 'quote'; limit?: number; busy: boolean; onSend: (text: string) => void; onCancel: () => void }> = ({
  mode,
  limit,
  busy,
  onSend,
  onCancel,
}) => {
  const t = useT();
  const [text, setText] = useState('');
  const over = !!limit && text.length > limit;
  return (
    <div className="flex flex-col gap-[6px] mt-[8px]">
      <textarea
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={3}
        placeholder={mode === 'reply' ? t('write_reply', 'Write a reply…') : t('add_comment_quote', 'Add your comment…')}
        className="bg-newBgColorInner border border-newTableBorder rounded-[8px] p-[10px] text-[14px] outline-none resize-y"
      />
      <div className="flex items-center gap-[8px] text-[12px]">
        {limit && <span className={clsx(over ? 'text-red-400' : 'text-textItemBlur')}>{text.length.toLocaleString()}/{limit.toLocaleString()}</span>}
        <button type="button" onClick={onCancel} className="ms-auto px-[12px] h-[30px] rounded-[6px] border border-newTableBorder">
          {t('cancel', 'Cancel')}
        </button>
        <button
          type="button"
          disabled={busy || !text.trim() || over}
          onClick={() => onSend(text)}
          className="px-[14px] h-[30px] rounded-[6px] bg-[#612BD3] text-white disabled:opacity-40"
        >
          {busy ? t('sending', 'Sending…') : mode === 'reply' ? t('send_reply', 'Reply') : t('send_quote', 'Quote')}
        </button>
      </div>
    </div>
  );
};

type MarkAction = 'read' | 'unread' | 'archive' | 'unarchive' | 'unflag';
/** What just happened to which comments, so the list can show it before the server is asked again. */
type Done = { action: MarkAction | 'delete' | 'hide' | 'ban'; ids: string[]; authorId?: string };

const Row: FC<{ item: Item; channel?: Channel; allTags: string[]; safeList: string[]; onSafe: (word: string) => Promise<void>; refresh: () => void; onDone: (done: Done) => void; selected: boolean; onSelect: (on: boolean) => void }> = ({
  item,
  channel,
  allTags,
  safeList,
  onSafe,
  refresh,
  onDone,
  selected,
  onSelect,
}) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const [open, setOpen] = useState<null | 'reply' | 'quote' | 'person'>(null);
  const [busy, setBusy] = useState(false);
  const p = item.person;

  const act = async (action: 'reply' | 'quote' | 'repost' | 'like', text?: string) => {
    setBusy(true);
    const res = await fetch(`/inbox/${item.id}/${action}`, { method: 'POST', body: JSON.stringify({ text }) });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return toaster.show(body?.message || t('could_not_send', 'Could not send'), 'warning');
    }
    toaster.show(action === 'reply' ? t('reply_sent', 'Reply sent') : action === 'quote' ? t('quote_sent', 'Quote posted') : action === 'like' ? t('liked', 'Liked') : t('reposted', 'Reposted'), 'success');
    setOpen(null);
    refresh();
  };
  const canModerate = moderatable(item);
  const canBan = item.platform === 'facebook' && !item.authorId?.startsWith('anon:');
  const moderate = async (action: 'hide' | 'delete' | 'ban') => {
    const where = item.platform === 'facebook' ? 'Facebook' : 'Instagram';
    // Ban is held down instead (see HoldButton), so it needs no second question
    const ok =
      action === 'ban' ||
      (await deleteDialog(
      action === 'hide'
        ? t('hide_comment_confirm', 'Hide this comment on {{where}}? Only the person who wrote it (and their friends) will still see it.', { where })
        : t('delete_comment_confirm', 'Delete this comment from {{where}}? This can’t be undone.', { where }),
      action === 'hide' ? t('yes_hide', 'Yes, hide it') : t('yes_delete_it', 'Yes, delete it!'),
      undefined,
      undefined,
      action === 'delete'
    ));
    if (!ok) return;
    setBusy(true);
    const res = await fetch(`/inbox/${item.id}/${action}`, { method: 'POST', body: JSON.stringify({}) });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return toaster.show(body?.message || t('could_not_do_that', 'Could not do that'), 'warning');
    }
    toaster.show(action === 'hide' ? t('comment_hidden', 'Comment hidden') : action === 'ban' ? t('person_banned', 'Banned from the Page') : t('comment_deleted', 'Comment deleted'), 'success');
    onDone({ action, ids: [item.id], ...(action === 'ban' ? { authorId: item.authorId } : {}) });
  };
  const mark = async (action: MarkAction) => {
    const res = await fetch('/inbox/mark', { method: 'POST', body: JSON.stringify({ ids: [item.id], action }) });
    if (!res.ok) return toaster.show(t('could_not_save', 'Could not save'), 'warning');
    if (action === 'unflag') toaster.show(t('flag_removed', 'Flag removed'), 'success');
    onDone({ action, ids: [item.id] });
  };

  return (
    <div className={clsx('rounded-[8px] p-[12px] border', selected ? 'border-[#612BD3]' : item.alertWords ? 'border-red-600' : item.readAt ? 'border-transparent' : 'border-[#612BD3]/50', item.readAt ? 'bg-newTableHeader/50' : 'bg-newTableHeader')}>
      <div className="flex gap-[10px]">
        <input type="checkbox" checked={selected} onChange={(e) => onSelect(e.target.checked)} className="self-start mt-[10px] shrink-0 cursor-pointer" aria-label={t('select', 'Select')} />
        <div className="relative shrink-0 w-[36px] h-[36px]">
          <img src={p?.avatar || `/icons/platforms/${item.platform}.png`} className="w-[36px] h-[36px] rounded-full object-cover" alt="" />
          <img src={`/icons/platforms/${item.platform}.png`} className="w-[18px] h-[18px] rounded-[6px] absolute -bottom-[3px] -end-[5px] border border-fifth" alt={item.platform} />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-center gap-x-[8px] gap-y-[2px] text-[13px]">
            <button type="button" onClick={() => setOpen(open === 'person' ? null : 'person')} className="font-[500] hover:underline truncate max-w-[220px]">
              {p?.name || p?.handle || t('unknown', 'Unknown')}
            </button>
            {p?.handle && <span className="text-textItemBlur truncate max-w-[160px]">@{p.handle}</span>}
            {p?.tags.map((tag) => (
              <span key={tag} className="rounded-full bg-[#612BD3]/30 px-[8px] h-[20px] text-[11px] flex items-center">{tag}</span>
            ))}
            {p?.muted && <span className="rounded-full bg-red-900/50 px-[8px] h-[20px] text-[11px] flex items-center">{t('muted', 'muted')}</span>}
            {item.toUs === false && (
              <span className="rounded-full bg-newBgLineColor px-[8px] h-[20px] text-[11px] flex items-center text-textItemBlur">
                {t('reply_to_someone_else', 'Reply to someone else')}
              </span>
            )}
            {!!item.alertWords && (
              <span className="rounded-full bg-red-600 text-white px-[8px] h-[20px] text-[11px] flex items-center" title={item.alertWords}>
                ⚠ {item.alertWords.split(',').join(', ')}
                <button
                  type="button"
                  onClick={() => mark('unflag')}
                  title={t('remove_flag_hint', 'Not a problem: take the flag off. The comment stays.')}
                  aria-label={t('remove_flag', 'Remove flag')}
                  className="ms-[6px] -me-[4px] w-[16px] h-[16px] rounded-full hover:bg-white/25 leading-none"
                >
                  ✕
                </button>
              </span>
            )}
            <span className="ms-auto flex items-center gap-[6px] text-[12px] text-textItemBlur whitespace-nowrap">
              <img src={channel?.picture || `/icons/platforms/${item.platform}.png`} className="w-[16px] h-[16px] rounded-full" alt="" />
              {item.platform === 'instagram' && item.kind === 'mention'
                ? t('tagged_you', 'Tagged you')
                : COMMENT_PLATFORMS.includes(item.platform)
                ? t('comment', 'Comment')
                : item.kind === 'reply' ? t('reply', 'Reply') : item.kind === 'quote' ? t('quote', 'Quote') : t('mention', 'Mention')} · {dayjs(item.publishedAt).fromNow()}
            </span>
          </div>
          {item.inReplyToText && (
            <div className="mt-[4px] text-[12px] text-textItemBlur border-s-2 border-newTableBorder ps-[8px]">
              {item.kind === 'quote' ? t('quoted_your_post', 'Quoted your post:') : COMMENT_PLATFORMS.includes(item.platform) ? t('commenting_on', 'On:') : t('replying_to_you', 'Replying to your post:')} {short(item.platform === 'nostr' ? pretty(item.inReplyToText || '') : item.inReplyToText)}
            </div>
          )}
          <div className="mt-[6px] text-[14px] whitespace-pre-wrap break-words">
            <Marked text={item.platform === 'nostr' ? pretty(item.content) : item.content} words={item.alertWords} safeList={safeList} onSafe={onSafe} />
          </div>
          {!!item.moderateError && <div className="mt-[6px] text-[12px] text-red-400">{t('moderate_failed', 'Couldn’t hide or delete it:')} {item.moderateError}</div>}
          <div className="mt-[8px] flex flex-wrap items-center gap-[6px] text-[12px]">
            <button type="button" onClick={() => setOpen(open === 'reply' ? null : 'reply')} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder">
              {item.platform === 'instagram' && item.kind === 'mention' ? t('comment_on_post', 'Comment') : t('reply', 'Reply')}
              {item.repliedAt ? ' ✓' : ''}
            </button>
            {!COMMENT_PLATFORMS.includes(item.platform) && (
              <button type="button" onClick={() => setOpen(open === 'quote' ? null : 'quote')} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder">
                {t('quote', 'Quote')}{item.quotedAt ? ' ✓' : ''}
              </button>
            )}
            {item.platform !== 'instagram' && (
              <button type="button" disabled={busy || !!item.likedAt} onClick={() => act('like')} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder disabled:opacity-50">
                {item.likedAt ? `♥ ${t('liked', 'Liked')}` : `♡ ${t('like', 'Like')}`}
              </button>
            )}
            {!COMMENT_PLATFORMS.includes(item.platform) && (
              <button type="button" disabled={busy || !!item.repostedAt} onClick={() => act('repost')} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder disabled:opacity-50">
                {item.repostedAt ? t('reposted', 'Reposted') : t('repost', 'Repost')}
              </button>
            )}
            {item.url && (
              <a href={item.url} target="_blank" rel="noreferrer" className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder flex items-center">
                {t('open', 'Open')}
              </a>
            )}
            {canModerate && (
              <>
                <button type="button" disabled={busy} onClick={() => moderate('hide')} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder disabled:opacity-50">
                  {t('hide', 'Hide')}
                </button>
                <button type="button" disabled={busy} onClick={() => moderate('delete')} className="px-[10px] h-[28px] rounded-[6px] border border-red-500/40 text-red-400 disabled:opacity-50">
                  {t('delete', 'Delete')}
                </button>
                {canBan && (
                  <HoldButton
                    label={t('ban', 'Ban')}
                    hint={t('hold_to_ban', 'Hold to ban')}
                    disabled={busy}
                    onConfirm={() => moderate('ban')}
                    className="px-[10px] h-[28px] rounded-[6px] border border-red-500/40 text-red-400 disabled:opacity-50"
                  />
                )}
              </>
            )}
            <span className="ms-auto flex gap-[6px]">
              <button type="button" onClick={() => mark(item.readAt ? 'unread' : 'read')} className="px-[10px] h-[28px] rounded-[6px] hover:bg-newBgColorInner">
                {item.readAt ? t('mark_unread', 'Mark unread') : t('mark_read', 'Mark read')}
              </button>
              <button type="button" onClick={() => mark(item.archivedAt ? 'unarchive' : 'archive')} className="px-[10px] h-[28px] rounded-[6px] hover:bg-newBgColorInner">
                {item.archivedAt ? t('unarchive', 'Unarchive') : t('archive', 'Archive')}
              </button>
              {p && (
                <button type="button" onClick={() => setOpen(open === 'person' ? null : 'person')} className="px-[10px] h-[28px] rounded-[6px] hover:bg-newBgColorInner">
                  {t('tag_or_mute', 'Tag / mute')}
                </button>
              )}
            </span>
          </div>
          {(open === 'reply' || open === 'quote') && (
            <Composer key={open} mode={open} limit={limitFor(item.platform, channel)} busy={busy} onSend={(text) => act(open, text)} onCancel={() => setOpen(null)} />
          )}
          {open === 'person' && p && <PersonPanel person={p} allTags={allTags} onSaved={refresh} onClose={() => setOpen(null)} />}
        </div>
      </div>
    </div>
  );
};

export const Inbox = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const [view, setView] = useState<'mentions' | 'messages' | 'follows'>('mentions');
  const [status, setStatus] = useState<Status>('open');
  const [channels, setChannels] = useState<string[]>([]);
  // Bolt Advantage: narrow everything to one client's channels
  const [client, setClient] = useState('');
  // the app's shared channel list (other screens cache this key as a plain array)
  const { data: integrations } = useIntegrationList();
  const { order: channelOrder } = useChannelOrder();
  const allInboxChannels = useMemo(
    () =>
      sortByChannelOrder(
        ((integrations || []) as Channel[]).filter((c) => MENTION_PLATFORMS.includes(c.identifier) || DM_PLATFORMS.includes(c.identifier)),
        channelOrder
      ),
    [integrations, channelOrder]
  );
  const clients = useMemo(() => {
    const seen = new Map<string, string>();
    for (const c of allInboxChannels) if (c.customer?.id) seen.set(c.customer.id, c.customer.name);
    return [...seen.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [allInboxChannels]);
  const clientIds = useMemo(() => (client ? allInboxChannels.filter((c) => (c.customer?.id || '') === client).map((c) => c.id) : null), [allInboxChannels, client]);
  // channels picked in the sidebar, kept inside the chosen client
  const activeChannels = clientIds ? (channels.length ? channels.filter((id) => clientIds.includes(id)) : clientIds.length ? clientIds : ['__none__']) : channels;
  const [kinds, setKinds] = useState<string[]>([]);
  const [tag, setTag] = useState('');
  const [showMuted, setShowMuted] = useState(false);
  // Facebook comments wait as "Facebook user" until the webhook says who wrote them
  const [hideUnnamed, setHideUnnamedState] = useState<boolean>(() => {
    try {
      return localStorage.getItem('bolt-inbox-hide-unnamed') === '1';
    } catch {
      return false;
    }
  });
  const setHideUnnamed = (on: boolean) => {
    setHideUnnamedState(on);
    try {
      localStorage.setItem('bolt-inbox-hide-unnamed', on ? '1' : '0');
    } catch {
      // not remembered, still applied
    }
  };
  // replies to other commenters in the client's threads; flagged ones still show
  const [toUsOnly, setToUsOnlyState] = useState<boolean>(() => {
    try {
      return localStorage.getItem('bolt-inbox-to-us-only') === '1';
    } catch {
      return false;
    }
  });
  const setToUsOnly = (on: boolean) => {
    setToUsOnlyState(on);
    try {
      localStorage.setItem('bolt-inbox-to-us-only', on ? '1' : '0');
    } catch {
      // not remembered, still applied
    }
  };
  const [flaggedOnly, setFlaggedOnly] = useState(false);
  const [q, setQ] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  // "select everything": every item these filters match, on every page, up to this moment
  const [allMatching, setAllMatching] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const get = useCallback(async (url: string) => (await fetch(url)).json(), []);
  const query = new URLSearchParams({
    status,
    page: String(page),
    ...(activeChannels.length ? { channels: activeChannels.join(',') } : {}),
    ...(kinds.length ? { kinds: kinds.join(',') } : {}),
    ...(tag ? { tag } : {}),
    ...(showMuted ? { showMuted: 'true' } : {}),
    ...(hideUnnamed ? { hideUnnamed: 'true' } : {}),
    ...(toUsOnly ? { toUsOnly: 'true' } : {}),
    ...(flaggedOnly ? { flaggedOnly: 'true' } : {}),
    ...(search ? { q: search } : {}),
  }).toString();
  const { data, mutate, isLoading } = useSWR<{ total: number; pages: number; items: Item[] }>(view === 'mentions' ? `/inbox?${query}` : null, get, { refreshInterval: 60000 });
  const { data: counts, mutate: mutateCounts } = useSWR<{ unread: number; flagged?: number; moderating?: number; byChannel: Record<string, number>; messages: number; follows?: number; xPaused?: boolean; xBudgetZone?: string; problems?: Record<string, string> }>('/inbox/counts', get, { refreshInterval: (d) => (d?.moderating ? 5000 : 60000) });
  const { data: tags, mutate: mutateTags } = useSWR<Array<{ tag: string; people: number }>>('/inbox/tags', get);
  const { data: muted, mutate: mutateMuted } = useSWR<Person[]>('/inbox/people?muted=true', get);
  const { data: switches, mutate: mutateSwitches } = useSWR<{ mentions: string[]; messages: string[] }>('/inbox/switches', get);
  const { data: safeList, mutate: mutateSafe } = useSWR<string[]>('/inbox/safe-words', get);
  const { data: followSettings, mutate: mutateFollowSettings } = useSWR<Record<string, FollowSetting>>('/inbox/follows/settings', get);
  const filterQuery = query.replace(/(^|&)page=\d+/, '');
  useEffect(() => setSelected([]), [query, view]);
  useEffect(() => setAllMatching(null), [filterQuery, view]);
  const { data: matchingPeople, mutate: mutateMatchingPeople } = useSWR<Person[]>(
    allMatching ? `/inbox/matching-people?${filterQuery}&upTo=${encodeURIComponent(allMatching)}` : null,
    get
  );
  // every channel this view covers; the sidebar groups them by client
  const channelList = useMemo(
    () => allInboxChannels.filter((c) => (view === 'messages' ? DM_PLATFORMS : view === 'follows' ? FOLLOW_PLATFORMS : MENTION_PLATFORMS).includes(c.identifier)),
    [allInboxChannels, view]
  );
  const channelGroups = useMemo(() => {
    const groups = clients
      .map((cl) => ({ id: cl.id, name: cl.name, channels: channelList.filter((c) => c.customer?.id === cl.id) }))
      .filter((g) => g.channels.length);
    const loose = channelList.filter((c) => !c.customer?.id);
    return loose.length ? [...groups, { id: '', name: groups.length ? t('no_client', 'No client') : '', channels: loose }] : groups;
  }, [clients, channelList]);
  // folded client groups, remembered in this browser like the calendar's
  const [folded, setFolded] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem('bolt-inbox-folded') || '[]');
    } catch {
      return [];
    }
  });
  const fold = (id: string) => {
    const next = folded.includes(id) ? folded.filter((x) => x !== id) : [...folded, id];
    setFolded(next);
    try {
      localStorage.setItem('bolt-inbox-folded', JSON.stringify(next));
    } catch {
      /* private window */
    }
  };
  const pickClient = (id: string) => {
    setClient(client === id ? '' : id);
    setChannels([]);
    setPage(0);
  };
  const pickChannel = (c: Channel) => {
    // a channel outside the chosen client switches back to all clients
    if (client && (c.customer?.id || '') !== client) {
      setClient('');
      setChannels([c.id]);
      setPage(0);
      return;
    }
    toggle(channels, setChannels, c.id);
  };
  const channelById = useMemo(() => new Map(channelList.map((c) => [c.id, c])), [channelList]);
  const refresh = useCallback(() => {
    mutate();
    mutateCounts();
    mutateTags();
    mutateMuted();
  }, []);
  // show what was just done right away, then check with the server
  const onDone = ({ action, ids, authorId }: Done) => {
    const hit = (i: Item) => ids.includes(i.id) || (!!authorId && i.platform === 'facebook' && i.authorId === authorId);
    const leaves =
      action === 'delete' ||
      (['archive', 'hide', 'ban'].includes(action) && (status === 'open' || status === 'unread')) ||
      (action === 'unarchive' && status === 'archived') ||
      (action === 'read' && status === 'unread') ||
      (action === 'unflag' && flaggedOnly);
    const now = new Date().toISOString();
    const change: Partial<Item> =
      action === 'read' ? { readAt: now } : action === 'unread' ? { readAt: null } : action === 'unarchive' ? { archivedAt: null } : action === 'unflag' ? { alertWords: null } : { readAt: now, archivedAt: now };
    mutate(
      (d) => {
        if (!d?.items) return d;
        if (!leaves) return { ...d, items: d.items.map((i) => (hit(i) ? { ...i, ...change } : i)) };
        const items = d.items.filter((i) => !hit(i));
        return { ...d, items, total: Math.max(0, d.total - (d.items.length - items.length)) };
      },
      { revalidate: true }
    );
    if (leaves) setSelected((s) => s.filter((id) => !ids.includes(id)));
    mutateCounts();
    // a ban also mutes them
    if (action === 'ban') mutateMuted();
  };
  const toggle = (list: string[], set: (v: string[]) => void, v: string) => {
    set(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
    setPage(0);
  };

  const syncNow = async () => {
    const r = await (await fetch('/inbox/sync', { method: 'POST' })).json();
    toaster.show(
      r.started
        ? t('checking_inbox', 'Checking for new mentions and messages…')
        : r.wait
        ? t('check_wait', 'Checked less than a minute ago. Try again in a moment.')
        : t('sync_running', 'A check is already running.'),
      'success'
    );
    setTimeout(refresh, 8000);
  };
  const markAllRead = async () => {
    const ids = (data?.items || []).filter((i) => !i.readAt).map((i) => i.id);
    if (!ids.length) return;
    const res = await fetch('/inbox/mark', { method: 'POST', body: JSON.stringify({ ids, action: 'read' }) });
    if (!res.ok) return toaster.show(t('could_not_save', 'Could not save'), 'warning');
    onDone({ action: 'read', ids });
  };
  const bulk = async (action: 'read' | 'archive' | 'unarchive' | 'unflag' | 'delete') => {
    if (!selected.length && !allMatching) return;
    setBulkBusy(true);
    const res = allMatching
      ? await fetch('/inbox/mark-matching', {
          method: 'POST',
          body: JSON.stringify({ ...Object.fromEntries(new URLSearchParams(filterQuery)), upTo: allMatching, action }),
        })
      : await fetch(action === 'delete' ? '/inbox/delete' : '/inbox/mark', { method: 'POST', body: JSON.stringify({ ids: selected, action }) });
    setBulkBusy(false);
    if (!res.ok) return toaster.show(t('could_not_save', 'Could not save'), 'warning');
    if (allMatching) {
      const r = await res.json().catch(() => ({}));
      toaster.show(t('bulk_done', 'Done: {{n}} items', { n: r?.updated ?? r?.deleted ?? 0 }), 'success');
    }
    if (action !== 'read') (setSelected([]), setAllMatching(null), setPage(0));
    if (allMatching) refresh();
    else onDone({ action, ids: selected });
  };
  const chosen = (data?.items || []).filter((i) => moderatable(i) && (allMatching || selected.includes(i.id)));
  // everything matching can reach past this page, so it names both unless one is certain
  const moderateOn = (allMatching && (data?.total || 0) > (data?.items.length || 0) ? COMMENT_PLATFORMS : COMMENT_PLATFORMS.filter((p) => chosen.some((i) => i.platform === p)))
    .map((p) => (p === 'facebook' ? 'Facebook' : 'Instagram'))
    .join(' / ');
  const moderateMany = async (action: 'hide' | 'delete') => {
    const n = allMatching ? data?.total || 0 : chosen.length;
    const vars = { n, where: moderateOn, interpolation: { escapeValue: false } };
    const ok = await deleteDialog(
      `${
        action === 'hide'
          ? t('hide_many_confirm', 'Hide {{n}} comments on {{where}}? Only the people who wrote them (and their friends) will still see them.', vars)
          : t('delete_many_confirm', 'Delete {{n}} comments from {{where}} for good? This can’t be undone.', vars)
      }${allMatching ? ` ${t('moderate_skips', 'Anything from X or Nostr, and Instagram tags, is left alone.')}` : ''}`,
      action === 'hide' ? t('yes_hide_them', 'Yes, hide them') : t('yes_delete_them', 'Yes, delete them'),
      undefined,
      undefined,
      action === 'delete'
    );
    if (!ok) return;
    setBulkBusy(true);
    const res = await fetch('/inbox/moderate', {
      method: 'POST',
      body: JSON.stringify(allMatching ? { ...Object.fromEntries(new URLSearchParams(filterQuery)), upTo: allMatching, matching: true, action } : { ids: chosen.map((i) => i.id), action }),
    });
    setBulkBusy(false);
    if (!res.ok) return toaster.show(t('could_not_do_that', 'Could not do that'), 'warning');
    setSelected([]);
    setAllMatching(null);
    setPage(0);
    refresh();
  };
  const markSafe = async (word: string) => {
    const res = await fetch('/inbox/safe-words', { method: 'POST', body: JSON.stringify({ words: [word] }) });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) return toaster.show(r?.message || t('could_not_save', 'Could not save'), 'warning');
    mutateSafe(r.words, { revalidate: false });
    toaster.show(t('word_marked_safe', '“{{word}}” is safe now. Flags removed: {{n}}', { word, n: r.unflagged, interpolation: { escapeValue: false } }), 'success');
    refresh();
  };
  const cancelModeration = async () => {
    const res = await fetch('/inbox/moderate-cancel', { method: 'POST', body: JSON.stringify({}) });
    if (!res.ok) return toaster.show(t('could_not_do_that', 'Could not do that'), 'warning');
    refresh();
  };
  // the last one finished: failed ones are back in the list
  const moderating = counts?.moderating || 0;
  useEffect(() => {
    if (!moderating) mutate();
  }, [!moderating]);
  const unmute = async (p: Person) => {
    await fetch(`/inbox/people/${p.id}`, { method: 'PUT', body: JSON.stringify({ muted: false }) });
    refresh();
  };

  const side = 'flex flex-col gap-[4px] text-[13px]';
  const pill = (active: boolean) => clsx('text-start px-[10px] h-[30px] rounded-[6px] flex items-center gap-[8px]', active ? 'bg-[#612BD3] text-white' : 'hover:bg-newTableHeader');

  return (
    <div id="bolt-inbox" className="bg-newBgColorInner flex flex-1 min-h-0 mobile:flex-col">
      <div className="w-[230px] mobile:w-full shrink-0 p-[16px] flex flex-col gap-[18px] overflow-y-auto sticky top-0 self-start max-h-[100vh] mobile:static mobile:self-auto mobile:max-h-none">
        <div className="grid grid-cols-3 gap-[4px] p-[3px] rounded-[8px] bg-newTableHeader text-[12px]">
          {(['mentions', 'messages', 'follows'] as const).map((v) => {
            const n = v === 'mentions' ? counts?.unread : v === 'messages' ? counts?.messages : counts?.follows;
            return (
              <button key={v} type="button" onClick={() => (setView(v), setPage(0))} className={clsx('h-[30px] rounded-[6px] flex items-center justify-center gap-[6px]', view === v ? 'bg-[#612BD3] text-white' : 'hover:bg-newBgColorInner')}>
                {v === 'mentions' ? t('mentions', 'Mentions') : v === 'messages' ? t('messages', 'Messages') : t('follows', 'Follows')}
                {!!n && <span className="min-w-[16px] h-[16px] px-[4px] rounded-full bg-red-500 text-white text-[10px] font-[600] flex items-center justify-center">{n}</span>}
              </button>
            );
          })}
        </div>
        <div className={side}>
          {(['open', 'unread', 'archived', 'all'] as Status[]).map((s) => (
            <button key={s} type="button" onClick={() => (setStatus(s), setPage(0))} className={pill(status === s)}>
              {s === 'open' ? t('inbox', 'Inbox') : s === 'unread' ? t('unread', 'Unread') : s === 'archived' ? t('archived', 'Archived') : t('all', 'All')}
              {s === 'unread' && view === 'mentions' && !!counts?.unread && <span className="ms-auto text-[11px]">{counts.unread}</span>}
              {s === 'unread' && view === 'messages' && !!counts?.messages && <span className="ms-auto text-[11px]">{counts.messages}</span>}
              {s === 'unread' && view === 'follows' && !!counts?.follows && <span className="ms-auto text-[11px]">{counts.follows}</span>}
            </button>
          ))}
        </div>
        <div className={side}>
          <div className="flex items-center">
            <div className="text-[11px] uppercase text-textItemBlur tracking-wide">{t('channels', 'Channels')}</div>
            {(client || channels.length > 0) && (
              <button type="button" onClick={() => (setClient(''), setChannels([]), setPage(0))} className="ms-auto text-[11px] underline text-textItemBlur">
                {t('show_all', 'Show all')}
              </button>
            )}
          </div>
          {channelGroups.map((g) => {
            const dim = !!client && client !== g.id;
            return (
              <div key={g.id || 'none'} className={clsx('flex flex-col gap-[4px]', dim && 'opacity-50')}>
                {!!g.name && (
                  <div className={clsx('flex items-center gap-[6px] mt-[10px] rounded-[6px] text-[14px]', client === g.id && g.id && 'bg-[#612BD3] text-white')}>
                    <button
                      type="button"
                      onClick={() => fold(g.id || 'none')}
                      aria-label={folded.includes(g.id || 'none') ? t('expand', 'Expand') : t('collapse', 'Collapse')}
                      className="w-[18px] h-[28px] flex items-center justify-center shrink-0"
                    >
                      <svg width="11" height="6" viewBox="0 0 22 12" fill="none" className={clsx('transition-transform', folded.includes(g.id || 'none') && '-rotate-90')}>
                        <path d="M1 1l10 10L21 1H1z" fill="currentColor" stroke="currentColor" strokeLinejoin="round" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      onClick={() => g.id && pickClient(g.id)}
                      disabled={!g.id}
                      title={g.id ? t('show_only_client', 'Show only this client') : undefined}
                      className={clsx('flex-1 min-w-0 flex items-center gap-[6px] h-[28px] pe-[10px] text-start', !g.id && 'cursor-default')}
                    >
                      <span className="truncate">{g.name}</span>
                      {view === 'mentions' && (
                        <span className="ms-auto text-[11px]">{g.channels.reduce((n, c) => n + (counts?.byChannel[c.id] || 0), 0) || ''}</span>
                      )}
                    </button>
                  </div>
                )}
                {!folded.includes(g.id || 'none') && g.channels.map((c) => (
                  <button key={c.id} type="button" onClick={() => pickChannel(c)} className={clsx(pill(channels.includes(c.id)), '!h-[48px] !gap-[12px]')}>
                    <ChannelAvatar picture={c.picture} platform={c.identifier} />
                    <span className="flex flex-col min-w-0 leading-tight">
                      <span className="truncate">{c.name}</span>
                      {(view === 'follows' ? !followSettings?.[c.id]?.on : switches?.[view].includes(c.id)) && <span className="text-[11px] opacity-70">{t('channel_off', 'off')}</span>}
                    </span>
                    {view === 'mentions' && !!counts?.byChannel[c.id] && <span className="ms-auto text-[11px]">{counts.byChannel[c.id]}</span>}
                  </button>
                ))}
              </div>
            );
          })}
          {!channelList.length && <div className="text-[12px] text-textItemBlur">{t('inbox_no_channels', 'Connect X, Nostr, a Facebook Page or Instagram to use the inbox.')}</div>}
          {!!switches && (
            <ChannelSwitches
              channels={((integrations || []) as Channel[]).filter((c) => MENTION_PLATFORMS.includes(c.identifier) || DM_PLATFORMS.includes(c.identifier))}
              mentionPlatforms={MENTION_PLATFORMS}
              off={switches}
              dmPlatforms={DM_PLATFORMS}
              onChanged={() => mutateSwitches()}
              follows={followSettings}
              followPlatforms={FOLLOW_PLATFORMS}
              onFollowsChanged={() => {
                mutateFollowSettings();
                refresh();
              }}
            />
          )}
        </div>
        <div className={clsx(side, view !== 'mentions' && 'hidden')}>
          <div className="text-[11px] uppercase text-textItemBlur tracking-wide">{t('type', 'Type')}</div>
          {KINDS.map((k) => (
            <button key={k.value} type="button" onClick={() => toggle(kinds, setKinds, k.value)} className={pill(kinds.includes(k.value))}>
              {t(`inbox_kind_${k.value}`, k.label)}
            </button>
          ))}
          <button
            type="button"
            onClick={() => (setFlaggedOnly(!flaggedOnly), setPage(0))}
            className={pill(flaggedOnly)}
            title={t('flagged_only_hint', 'Only comments with one of your alert words')}
          >
            {t('flagged_only', '⚠ Flagged')}
            {!!counts?.flagged && <span className="ms-auto text-[11px]">{counts.flagged}</span>}
          </button>
        </div>
        <div className={side}>
          <div className="text-[11px] uppercase text-textItemBlur tracking-wide">{t('tags', 'Tags')}</div>
          {(tags || []).map((x) => (
            <button key={x.tag} type="button" onClick={() => (setTag(tag === x.tag ? '' : x.tag), setPage(0))} className={pill(tag === x.tag)}>
              <span className="truncate">{x.tag}</span>
              <span className="ms-auto text-[11px]">{x.people}</span>
            </button>
          ))}
          {!tags?.length && <div className="text-[12px] text-textItemBlur">{t('no_tags_yet', 'Tag people from any post to filter by them here.')}</div>}
        </div>
        <div className={side}>
          <label className="flex items-center gap-[8px] cursor-pointer px-[2px]">
            <input type="checkbox" checked={showMuted} onChange={(e) => (setShowMuted(e.target.checked), setPage(0))} />
            {t('show_muted', 'Show muted people')}
          </label>
          {view === 'mentions' && (
            <label className="flex items-center gap-[8px] cursor-pointer px-[2px]">
              <input type="checkbox" checked={hideUnnamed} onChange={(e) => (setHideUnnamed(e.target.checked), setPage(0))} />
              {t('hide_unnamed_facebook', 'Hide unnamed Facebook users')}
            </label>
          )}
          {view === 'mentions' && (
            <label
              className="flex items-start gap-[8px] cursor-pointer px-[2px]"
              title={t('to_us_only_hint', 'Leaves out people answering other commenters in the thread. Comments with alert words always show.')}
            >
              <input type="checkbox" className="mt-[3px]" checked={toUsOnly} onChange={(e) => (setToUsOnly(e.target.checked), setPage(0))} />
              <span>
                {t('to_us_only', 'Only replies to us')}
                <span className="block text-[11px] text-textItemBlur">{t('to_us_only_note', '⚠ flagged ones still show')}</span>
              </span>
            </label>
          )}
          {view === 'mentions' && <AlertWords channels={channelList} onChanged={refresh} />}
          {!!muted?.length && (
            <details className="text-[12px] text-textItemBlur">
              <summary className="cursor-pointer">{t('muted_count', '{{n}} muted', { n: muted.length })}</summary>
              <div className="flex flex-col gap-[4px] mt-[6px]">
                {muted.map((m) => (
                  <div key={m.id} className="flex items-center gap-[6px]">
                    <span className="truncate">{m.name || m.handle || m.authorId.slice(0, 10)}</span>
                    <button type="button" onClick={() => unmute(m)} className="ms-auto underline">{t('unmute', 'Unmute')}</button>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>

      <div className="flex-1 min-w-0 p-[16px] flex flex-col gap-[12px] overflow-y-auto border-s border-newTableBorder mobile:border-s-0">
        <div className="flex flex-wrap items-center gap-[10px]">
          <h2 className="text-[20px] font-[500] me-auto">{view === 'messages' ? t('messages', 'Messages') : view === 'follows' ? t('follows', 'Follows') : t('inbox', 'Inbox')}</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setSearch(q.trim());
              setPage(0);
            }}
          >
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={view === 'messages' ? t('search_messages', 'Search people or messages…') : view === 'follows' ? t('search_people', 'Search people…') : t('search_inbox', 'Search…')}
              className="bg-newTableHeader border border-newTableBorder rounded-[8px] h-[34px] px-[12px] text-[13px] outline-none w-[220px]"
            />
          </form>
          <button type="button" onClick={markAllRead} className={clsx('px-[12px] h-[34px] rounded-[8px] border border-newTableBorder text-[13px] whitespace-nowrap', view !== 'mentions' && 'hidden')}>
            {t('mark_page_read', 'Mark all read')}
          </button>
          <button type="button" onClick={syncNow} className="px-[12px] h-[34px] rounded-[8px] bg-[#612BD3] text-white text-[13px] whitespace-nowrap">
            {t('check_now', 'Check now')}
          </button>
        </div>
        {counts?.xPaused && (
          <div className="px-[12px] py-[8px] rounded-[8px] border border-amber-500/40 bg-amber-500/10 text-[13px]">
            {t('x_paused_budget', "X paused: the inbox's share of today's X budget is used up, so X isn't checked again until it resets at midnight ({{zone}}). Nostr is still checked. You can raise it in Settings.", { zone: counts?.xBudgetZone || 'UTC', interpolation: { escapeValue: false } })}
          </div>
        )}
        {view === 'mentions' && !!moderating && (
          <div className="px-[12px] py-[8px] rounded-[8px] border border-[#612BD3]/50 bg-[#612BD3]/10 text-[13px] flex items-center gap-[10px]">
            <span className="flex-1">
              {t('moderating_left', 'Hiding or deleting comments in the background: {{n}} left. You can leave this page. It pauses when Meta’s hourly limit runs low, so your posts can still go out.', { n: moderating })}
            </span>
            <button type="button" onClick={cancelModeration} className="px-[10px] h-[28px] rounded-[6px] border border-newTableBorder whitespace-nowrap">
              {t('stop', 'Stop')}
            </button>
          </div>
        )}
        {view === 'mentions' &&
          Object.entries(counts?.problems || {}).map(([id, msg]) => <ProblemNote key={id} channel={channelById.get(id)} message={msg} />)}
        {view === 'follows' ? (
          <Follows
            status={status}
            channels={activeChannels}
            tag={tag}
            showMuted={showMuted}
            search={search}
            channelById={channelById}
            allTags={(tags || []).map((x) => x.tag)}
            onChanged={refresh}
          />
        ) : view === 'messages' ? (
          <Messages
            status={status}
            channels={activeChannels}
            tag={tag}
            showMuted={showMuted}
            search={search}
            channelById={channelById}
            allTags={(tags || []).map((x) => x.tag)}
            onChanged={refresh}
          />
        ) : isLoading && !data ? (
          <LoadingComponent />
        ) : !data?.items.length ? (
          <div className="text-[14px] text-textItemBlur py-[24px] text-center">
            {search || tag || kinds.length || activeChannels.length || hideUnnamed || toUsOnly || flaggedOnly ? t('inbox_nothing_matches', 'Nothing matches these filters.') : t('inbox_empty', 'Nothing here yet. New mentions show up within about 10 minutes, or an hour for Facebook and Instagram.')}
          </div>
        ) : (
          <>
            <SelectionBar
              count={selected.length}
              pageCount={data.items.length}
              archived={status === 'archived'}
              busy={bulkBusy}
              onAll={(on) => (setSelected(on ? data.items.map((i) => i.id) : []), !on && setAllMatching(null))}
              onAction={bulk}
              onUnflag={(allMatching && flaggedOnly) || data.items.some((i) => i.alertWords && selected.includes(i.id)) ? () => bulk('unflag') : undefined}
              onModerate={chosen.length ? moderateMany : undefined}
              moderateOn={moderateOn}
              total={data.total}
              allMatching={!!allMatching}
              onAllMatching={(on) => {
                setAllMatching(on ? new Date().toISOString() : null);
                if (on) setSelected(data.items.map((i) => i.id));
              }}
              people={allMatching ? matchingPeople || [] : selectedPeople(data.items, selected)}
              allTags={(tags || []).map((x) => x.tag)}
              onPeopleSaved={() => (refresh(), mutateMatchingPeople())}
              pager={<Pager page={page} pages={data.pages} total={data.total} perPage={50} onPage={setPage} />}
            />
            {data.items.map((item) => (
              <Row
                key={item.id}
                item={item}
                channel={channelById.get(item.integrationId)}
                allTags={(tags || []).map((x) => x.tag)}
                safeList={Array.isArray(safeList) ? safeList : []}
                onSafe={markSafe}
                refresh={refresh}
                onDone={onDone}
                selected={selected.includes(item.id)}
                onSelect={(on) => setSelected((s) => (on ? [...s, item.id] : s.filter((x) => x !== item.id)))}
              />
            ))}
          </>
        )}
        {view === 'mentions' && !!data && data.pages > 1 && (
          <Pager page={page} pages={data.pages} total={data.total} perPage={50} onPage={setPage} toTop className="justify-end" />
        )}
      </div>
    </div>
  );
};
