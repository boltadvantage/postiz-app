'use client';
// Bolt Advantage: reorder a channel's queue by dragging posts on the calendar
// and in the list. The server decides which queue time a drop means and shifts
// the queued posts in between.
import React, { FC, ReactNode, useCallback } from 'react';
import dayjs from 'dayjs';
import clsx from 'clsx';
import { useDrop } from 'react-dnd';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useCalendar } from '@gitroom/frontend/components/launches/calendar.context';

type MoveStatus = 'moved' | 'same' | 'custom' | 'no-slot' | 'repeating' | 'error';

/** Waiting to go out, and not repeating. The server checks whether it's on a queue time. */
export const isQueuedPost = (post: { state?: string; publishDate: any; intervalInDays?: number | null }) =>
  post.state === 'QUEUE' && !post.intervalInDays && dayjs.utc(post.publishDate).isAfter(dayjs());

/** Move a queued post to its channel's first queue time from `from` through `to`. */
export const useQueueMove = () => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const { reloadCalendarView } = useCalendar();
  return useCallback(
    async (postId: string, from: dayjs.Dayjs, to: dayjs.Dayjs): Promise<MoveStatus> => {
      let status: MoveStatus = 'error';
      let shifted = 0;
      try {
        const res = await fetch(`/queue/move/${postId}`, {
          method: 'POST',
          // the calendar's dates are shifted to the user's timezone; valueOf is the real instant
          body: JSON.stringify({ from: new Date(from.valueOf()).toISOString(), to: new Date(to.valueOf()).toISOString() }),
        });
        if (res.ok) {
          const data = await res.json();
          status = data.status;
          shifted = Math.max(0, (data.moved?.length || 0) - 1);
        }
      } catch {
        /* reported below */
      }
      if (status === 'moved') {
        toast.show(
          shifted
            ? t('queue_moved_shifted', 'Moved. Other queued posts shifted: {{count}}', { count: shifted })
            : t('queue_moved', 'Moved'),
          'success'
        );
      } else if (status === 'repeating') {
        toast.show(t('queue_move_repeating', 'A repeating post holds that queue time'), 'warning');
      } else if (status === 'error') {
        toast.show(t('queue_move_failed', "Couldn't move the post"), 'warning');
      }
      // after an error too: some posts may have shifted before it
      if (status === 'moved' || status === 'error') reloadCalendarView();
      return status;
    },
    [fetch, toast, t, reloadCalendarView]
  );
};

/** List view: a day heading or a post that queued posts can be dropped on. */
export const QueueDropRow: FC<{ postId?: string; from: dayjs.Dayjs; to: dayjs.Dayjs; children: ReactNode }> = ({ postId, from, to, children }) => {
  const toast = useToaster();
  const t = useT();
  const queueMove = useQueueMove();
  const [{ over }, drop] = useDrop(
    () => ({
      accept: 'post',
      canDrop: (item: any) => item.id !== postId,
      drop: async (item: any) => {
        const status = await queueMove(item.id, from, to);
        if (status === 'custom') {
          toast.show(t('queue_move_custom', "This post isn't at one of its channel's queue times. Open it to change its time."), 'warning');
        } else if (status === 'no-slot') {
          toast.show(t('queue_move_no_slot', 'This channel has no queue time left there'), 'warning');
        }
      },
      collect: (monitor) => ({ over: monitor.isOver() && monitor.canDrop() }),
    }),
    [postId, from.valueOf(), to.valueOf(), queueMove]
  );
  return (
    <div ref={drop as any} className={clsx('rounded-[10px]', over && 'ring-2 ring-[#612BD3]')}>
      {children}
    </div>
  );
};
