'use client';
// Bolt Advantage: bring scheduled posts that aren't on a channel's queue times
// into its queue, such as ones left at old times. Shows every old and new time
// first. (Queued posts follow a change of times by themselves.)
import React, { FC, useCallback, useEffect, useState } from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

type Plan = {
  timeZone?: string;
  outside: { id: string; at: string; text: string; dayOff: boolean; included: boolean }[];
  moves: { id: string; from: string; to: string; text: string }[];
  noRoom: boolean;
};

export const LineUp: FC<{ integrationId: string; version: string; open: boolean; onChanged: () => void }> = ({ integrationId, version, open, onChanged }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const [show, setShow] = useState(open);
  const [ids, setIds] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setShow(true);
  }, [open]);
  // the queue or its posts changed: start again from what the server suggests
  useEffect(() => setIds(null), [version]);

  const load = useCallback(async (): Promise<Plan> => {
    const res = await fetch(`/queue/${integrationId}/line-up/preview`, { method: 'POST', body: JSON.stringify(ids ? { ids } : {}) });
    if (!res.ok) throw new Error('preview');
    return res.json();
  }, [integrationId, ids]);
  const { data, isValidating, mutate } = useSWR(['line-up', integrationId, version, ids?.join() ?? null], load, { revalidateOnFocus: false, keepPreviousData: true });
  if (!data?.outside.length) return null;

  const when = (iso: string) =>
    new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
  const day = (iso: string) => new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone, dateStyle: 'short' }).format(new Date(iso));
  const included = data.outside.filter((p) => p.included).map((p) => p.id);
  const toggle = (id: string) => setIds(included.includes(id) ? included.filter((x) => x !== id) : [...included, id]);
  const target = (id: string) => data.moves.find((m) => m.id === id);
  const others = data.moves.filter((m) => !data.outside.some((p) => p.id === m.id));

  const apply = async () => {
    setBusy(true);
    const res = await fetch(`/queue/${integrationId}/line-up`, {
      method: 'POST',
      body: JSON.stringify({ ids: included, moves: data.moves.map(({ id, to }) => ({ id, to })) }),
    });
    setBusy(false);
    const body = await res.json().catch(() => ({}));
    if (res.ok) {
      toaster.show(t('line_up_done', 'Moved {{n}} posts onto the queue times', { n: body.moved?.length || 0 }), 'success');
      setShow(false);
    } else {
      toaster.show(body?.message || t('line_up_failed', 'Could not move the posts'), 'warning');
    }
    setIds(null);
    mutate();
    onChanged();
  };

  const change = (from: string, to: string) => (
    <span className="text-[12px]">
      <span className="text-textItemBlur">{when(from)}</span> → <span className={clsx(day(from) !== day(to) && 'text-amber-400')}>{when(to)}</span>
    </span>
  );

  return (
    <div className="rounded-[8px] border border-newTableBorder p-[10px] flex flex-col gap-[8px] text-[13px]">
      <div className="flex items-center gap-[8px]">
        <span>{t('line_up_count', "Scheduled posts not on this channel's queue times: {{n}}", { n: data.outside.length })}</span>
        <button type="button" onClick={() => setShow(!show)} className="ms-auto px-[10px] h-[28px] rounded-[6px] border border-newTableBorder whitespace-nowrap">
          {show ? t('hide', 'Hide') : t('line_up_posts', 'Line up posts')}
        </button>
      </div>
      {show && (
        <>
          <div className="text-[12px] text-textItemBlur">
            {t('line_up_hint', 'Ticked posts join the queue: posts fill its times in order. Untick any you scheduled for that exact time on purpose. Yellow: a different day.')}
          </div>
          <div className="flex flex-col gap-[6px] max-h-[360px] overflow-y-auto">
            {data.outside.map((p) => {
              const to = p.included ? target(p.id) : undefined;
              return (
                <label key={p.id} className="flex gap-[8px] cursor-pointer rounded-[6px] bg-newBgColorInner p-[8px]">
                  <input type="checkbox" className="mt-[3px]" checked={p.included} disabled={busy || isValidating} onChange={() => toggle(p.id)} />
                  <span className="flex flex-col min-w-0">
                    <span className="truncate">{p.text || t('untitled_post', '(no text)')}</span>
                    {to ? (
                      change(to.from, to.to)
                    ) : (
                      <span className="text-[12px] text-textItemBlur">
                        {when(p.at)} · {p.dayOff ? t('line_up_day_off', 'stays (day off)') : t('line_up_stays', 'stays')}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
            {!!others.length && <div className="text-[12px] text-textItemBlur">{t('line_up_others', 'Already queued, moving too:')}</div>}
            {others.map((m) => (
              <div key={m.id} className="flex flex-col min-w-0 rounded-[6px] bg-newBgColorInner p-[8px] ps-[29px]">
                <span className="truncate">{m.text || t('untitled_post', '(no text)')}</span>
                {change(m.from, m.to)}
              </div>
            ))}
          </div>
          {data.noRoom && <div className="text-amber-400 text-[12px]">{t('line_up_no_room', 'There are not enough queue times for these posts.')}</div>}
          <button
            type="button"
            disabled={busy || isValidating || !data.moves.length}
            onClick={apply}
            className="px-[14px] h-[32px] rounded-[6px] bg-[#612BD3] text-white disabled:opacity-40"
          >
            {busy ? t('working', 'Working…') : t('line_up_apply', 'Move posts ({{n}})', { n: data.moves.length })}
          </button>
        </>
      )}
    </div>
  );
};
