'use client';

// Bolt Advantage: the private team note on a post. Shown under the post
// preview in the editor and as a marker on the calendar. Never published.
import React, { FC } from 'react';
import useSWR from 'swr';
import dayjs from 'dayjs';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

export type SavedNote = { group: string; text: string; updatedBy: string | null; updatedAt: string | null };
export const NOTES_KEY = '/bolt-notes';

/** The saved note of a post group (null while loading or for a new post). */
export const useSavedNote = (group?: string | null, off?: boolean) => {
  const fetch = useFetch();
  return useSWR<SavedNote>(!off && group ? `/bolt-notes/${group}` : null, (u: string) => fetch(u).then((r) => r.json()), {
    revalidateOnFocus: false,
  });
};

/** Every note in the workspace, by post group (for the calendar markers). */
export const useAllNotes = () => {
  const fetch = useFetch();
  return useSWR<Record<string, { text: string; updatedBy: string | null }>>(NOTES_KEY, (u: string) => fetch(u).then((r) => r.json()), {
    revalidateOnFocus: false,
    dedupingInterval: 30000,
  });
};

export const TeamNotePanel: FC<{ value: string; onChange: (v: string) => void; saved?: SavedNote }> = ({ value, onChange, saved }) => {
  const t = useT();
  return (
    <div className="mt-[20px] rounded-[12px] border border-yellow-500/40 bg-yellow-500/5 p-[12px] flex flex-col gap-[8px]">
      <div className="flex items-center gap-[8px]">
        <span aria-hidden>📝</span>
        <div className="font-[600] text-[14px]">{t('team_note', 'Team note')}</div>
        <div className="text-[12px] text-textItemBlur">{t('team_note_private', 'Only your team sees this. It is never posted.')}</div>
      </div>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        maxLength={5000}
        rows={4}
        placeholder={t('team_note_placeholder', 'Image ideas, who needs to approve it, links, reminders…')}
        className="w-full resize-y rounded-[8px] bg-newBgColorInner border border-newBorder p-[8px] text-[14px] outline-none focus:border-yellow-500/60"
      />
      {!!saved?.updatedAt && (
        <div className="text-[11px] text-textItemBlur">
          {t('team_note_last', 'Last changed by {{who}}, {{when}}', {
            who: saved.updatedBy || t('someone', 'someone'),
            when: dayjs(saved.updatedAt).format('MMM D, h:mm A'),
          })}
        </div>
      )}
      <div className="text-[11px] text-textItemBlur">{t('team_note_saves', 'Saved when you save the post.')}</div>
    </div>
  );
};
