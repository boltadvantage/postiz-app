'use client';

// Bolt Advantage: when X stats and new X followers are pulled. X bills every
// item it returns, so these run at set times: a default, and per client.
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Button } from '@gitroom/react/form/button';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useUser } from '@gitroom/frontend/components/layout/user.context';

type PullTime = { days: number[]; minute: number };
type Kind = 'stats' | 'follows';
type Pulls = { lastAt: string | null; nextAt: string | null };
interface Schedules {
  timeZone: string;
  stats: { default: PullTime; clients: Record<string, PullTime> };
  follows: { default: PullTime; clients: Record<string, PullTime> };
  clients: { id: string; name: string }[];
  xChannels: { id: string; name: string; customerId: string | null; stats: Pulls; follows: Pulls }[];
}

const btn = 'rounded-[8px] !h-[36px] !px-[16px] text-[14px] whitespace-nowrap shrink-0';
const input =
  'bg-newBgColorInner h-[38px] border-newTableBorder border rounded-[8px] px-[12px] text-[14px] text-textColor outline-none';
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const toClock = (minute: number) => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
const fromClock = (v: string) => {
  const [h, m] = v.split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : 0;
};

const When = ({ value, onChange }: { value: PullTime; onChange: (v: PullTime) => void }) => (
  <div className="flex flex-wrap items-center gap-[6px]">
    {DAYS.map((d, i) => {
      const on = value.days.includes(i);
      return (
        <button
          key={d}
          type="button"
          onClick={() => onChange({ ...value, days: on ? value.days.filter((x) => x !== i) : [...value.days, i].sort() })}
          className={`h-[32px] px-[10px] rounded-[6px] border text-[13px] ${
            on ? 'bg-[#612BD3] border-[#612BD3] text-white' : 'border-newTableBorder text-textItemBlur'
          }`}
        >
          {d}
        </button>
      );
    })}
    <input
      type="time"
      value={toClock(value.minute)}
      onChange={(e) => onChange({ ...value, minute: fromClock(e.target.value) })}
      className={`${input} w-[130px] ml-[6px]`}
    />
  </div>
);

const XSchedulesComponent = () => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const user = useUser();
  const isAdmin = !!user && user.role !== 'USER';

  const load = useCallback(async () => {
    const res = await fetch('/bolt-costs/x-schedules');
    return res.status >= 400 ? null : res.json();
  }, []);
  const { data, mutate } = useSWR<Schedules | null>(isAdmin ? 'x-schedules' : null, load, { revalidateOnFocus: false });

  const [draft, setDraft] = useState<Pick<Schedules, Kind> | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (data) setDraft({ stats: data.stats, follows: data.follows });
  }, [data]);

  const fmt = useMemo(
    () =>
      new Intl.DateTimeFormat(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        timeZone: data?.timeZone || 'UTC',
      }),
    [data?.timeZone]
  );

  const save = useCallback(async () => {
    if (!draft) return;
    setBusy(true);
    setError('');
    const res = await fetch('/bolt-costs/x-schedules', { method: 'PUT', body: JSON.stringify(draft) });
    setBusy(false);
    if (res.status >= 400) {
      const text = await res.text();
      try {
        setError(JSON.parse(text).message || text);
      } catch {
        setError(text);
      }
      return;
    }
    await mutate(await res.json(), { revalidate: false });
    toaster.show(t('x_schedules_saved', 'X pull times saved'), 'success');
  }, [draft]);

  if (!isAdmin || !data || !draft) return null;

  const setDefault = (kind: Kind, v: PullTime) => setDraft((d) => d && { ...d, [kind]: { ...d[kind], default: v } });
  const setClient = (kind: Kind, id: string, v: PullTime | null) =>
    setDraft((d) => {
      if (!d) return d;
      const clients = { ...d[kind].clients };
      if (v) clients[id] = v;
      else delete clients[id];
      return { ...d, [kind]: { ...d[kind], clients } };
    });

  const section = (kind: Kind, title: string, help: string) => {
    const free = data.clients.filter((c) => !draft[kind].clients[c.id]);
    return (
      <div className="flex flex-col gap-[10px] text-[14px]">
        <div>
          <div>{title}</div>
          <div className="text-[13px] text-textItemBlur mt-[2px]">{help}</div>
        </div>
        <div className="flex flex-wrap items-center gap-[12px]">
          <span className="w-[120px] text-textItemBlur">{t('x_schedules_default', 'Everyone')}</span>
          <When value={draft[kind].default} onChange={(v) => setDefault(kind, v)} />
        </div>
        {Object.entries(draft[kind].clients).map(([id, v]) => (
          <div key={id} className="flex flex-wrap items-center gap-[12px]">
            <span className="w-[120px] truncate">{data.clients.find((c) => c.id === id)?.name || id}</span>
            <When value={v} onChange={(nv) => setClient(kind, id, nv)} />
            <button type="button" className="text-[13px] underline" onClick={() => setClient(kind, id, null)}>
              {t('x_schedules_use_default', 'Use the default')}
            </button>
          </div>
        ))}
        {free.length > 0 && (
          <select
            value=""
            onChange={(e) => e.target.value && setClient(kind, e.target.value, { ...draft[kind].default })}
            className={`${input} max-w-[260px]`}
          >
            <option value="">{t('x_schedules_add_client', '+ A different time for a client')}</option>
            {free.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        )}
      </div>
    );
  };

  const when = (iso: string | null) => (iso ? fmt.format(new Date(iso)) : '—');

  return (
    <div className="my-[16px] mt-[16px] bg-sixth border-fifth border rounded-[4px] p-[24px] flex flex-col gap-[20px]">
      <div>
        <div>{t('x_schedules_title', 'When X is read')}</div>
        <div className="text-[14px] text-textItemBlur mt-[4px]">
          {t(
            'x_schedules_intro',
            'X charges for every post and profile it sends back, so stats and new followers are pulled only at these times ({{zone}}). Mentions and messages are still checked through the day. Clients are your channel groups.',
            { zone: data.timeZone, interpolation: { escapeValue: false } }
          )}
        </div>
      </div>

      {section(
        'stats',
        t('x_schedules_stats', 'Post stats'),
        t(
          'x_schedules_stats_help',
          'Each pull refreshes likes, views and reposts for X posts from the last 35 days. Set it shortly before a client’s report goes out. Sync in History also refreshes X, at most once a day per post.'
        )
      )}
      {section(
        'follows',
        t('x_schedules_follows', 'New followers'),
        t(
          'x_schedules_follows_help',
          'Each check reads who followed since the last one. Only channels with follows turned on are checked. Check now in the inbox works any time.'
        )
      )}

      {data.xChannels.length > 0 && (
        <div className="flex flex-col gap-[6px] text-[13px]">
          <div className="text-[14px]">{t('x_schedules_channels', 'Your X channels')}</div>
          <div className="grid grid-cols-[auto_auto_auto] mobile:grid-cols-1 gap-x-[20px] gap-y-[4px] text-textItemBlur">
            <span />
            <span>{t('x_schedules_stats_col', 'Stats: last / next')}</span>
            <span>{t('x_schedules_follows_col', 'Followers: last / next')}</span>
            {data.xChannels.map((c) => (
              <React.Fragment key={c.id}>
                <span className="text-textColor">{c.name}</span>
                <span>
                  {when(c.stats.lastAt)} / {when(c.stats.nextAt)}
                </span>
                <span>
                  {when(c.follows.lastAt)} / {when(c.follows.nextAt)}
                </span>
              </React.Fragment>
            ))}
          </div>
        </div>
      )}

      {error && <div className="text-[14px] text-red-400">{error}</div>}
      <div>
        <Button className={btn} onClick={save} loading={busy}>
          {t('save', 'Save')}
        </Button>
      </div>
    </div>
  );
};

export default XSchedulesComponent;
