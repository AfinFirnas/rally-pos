import React from 'react';
import { Eye, Lock } from 'lucide-react';
import type { SupporterBoardVisibility } from '../../../types/types';
import type { FanmeetSettingsChange } from '../fanmeetContracts';
import { PUBLIC_BOARD_SIZE } from '../fanmeetRules';

const VISIBILITIES: ReadonlyArray<{ value: SupporterBoardVisibility; label: string }> = [
  { value: 'private', label: 'Private (Only Me)' },
  { value: 'top3', label: 'Public Top 3' },
  { value: 'top10', label: 'Public Top 10' },
  { value: 'top20', label: 'Public Top 20' },
];

interface BoardVisibilityFieldProps {
  /** null until loaded. */
  visibility: SupporterBoardVisibility | null;
  saving: boolean;
  onChange: (change: FanmeetSettingsChange) => Promise<boolean>;
}

/** Seller: how much of the supporter board everybody else can see. Saves at once. */
export const BoardVisibilityField: React.FC<BoardVisibilityFieldProps> = ({ visibility, saving, onChange }) => (
  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
    <div className="min-w-0 flex-1 basis-56">
      <p className="flex items-center gap-1.5 text-xs font-semibold text-ink">
        {visibility === null || visibility === 'private' ? (
          <Lock className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
        ) : (
          <Eye className="h-3.5 w-3.5 text-ink-muted" aria-hidden="true" />
        )}
        Public visibility
      </p>
      <p className="mt-0.5 text-[11px] text-ink-muted">
        {visibility === null || visibility === 'private'
          ? 'Only you see this board. Your fanmeet page says that it is private.'
          : `Anyone with the link sees your Top ${PUBLIC_BOARD_SIZE[visibility]} with exact Rupiah totals. Your menu stays hidden.`}
      </p>
    </div>
    <div className="tm-seg grid w-full grid-cols-2 sm:flex sm:w-auto" role="group" aria-label="Public visibility">
      {VISIBILITIES.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={visibility === option.value}
          disabled={saving || visibility === null}
          onClick={() => {
            if (visibility !== option.value) void onChange({ supporter_board_visibility: option.value });
          }}
          className={`tm-seg-btn min-h-[40px] flex-auto whitespace-nowrap px-1.5 sm:flex-none sm:px-3 ${
            visibility === option.value ? 'tm-seg-btn-active' : ''
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  </div>
);
