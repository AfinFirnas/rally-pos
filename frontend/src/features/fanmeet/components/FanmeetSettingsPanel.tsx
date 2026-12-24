import React, { useEffect, useId, useState } from 'react';
import { ChevronDown, Plus, RotateCcw, SlidersHorizontal, Trash2 } from 'lucide-react';
import { IdrInput } from '../../../components/IdrInput';
import type { FanmeetSettings, FanmeetSettingsChange } from '../fanmeetContracts';
import {
  DEFAULT_SUPPORTER_TIERS,
  formatRupiah,
  GOAL_LABEL_MAX_LENGTH,
  MAX_SUPPORTER_TIERS,
  TIER_NAME_MAX_LENGTH,
} from '../fanmeetRules';
import { fanmeetDraftFor, parseFanmeetDraft, tierDrafts, type TierDraft } from '../fanmeetSettingsDraft';

const LABEL_CLASS = 'mb-1 block text-xs font-semibold text-ink';

export interface FanmeetSettingsPanelProps {
  settings: FanmeetSettings;
  saving: boolean;
  /** Resolves to true when saved; the caller shows server errors. */
  onSave: (change: FanmeetSettingsChange) => Promise<boolean>;
  defaultOpen?: boolean;
}

/** Seller Console: the milestone goal and supporter tiers of the fanmeet page. */
export const FanmeetSettingsPanel: React.FC<FanmeetSettingsPanelProps> = ({
  settings,
  saving,
  onSave,
  defaultOpen = false,
}) => {
  const id = useId();
  const [open, setOpen] = useState(defaultOpen);
  const [draft, setDraft] = useState(() => fanmeetDraftFor(settings));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Live refreshes re-send equal settings: only a real change replaces what is being typed.
  const settingsKey = JSON.stringify([settings.fanmeet_goal, settings.supporter_tiers]);
  useEffect(() => {
    setDraft(fanmeetDraftFor(settings));
    setError(null);
  }, [settingsKey]);

  const change = (patch: Partial<typeof draft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError(null);
    setSaved(false);
  };
  const changeTier = (index: number, patch: Partial<TierDraft>) =>
    change({ tiers: draft.tiers.map((tier, i) => (i === index ? { ...tier, ...patch } : tier)) });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = parseFanmeetDraft(draft);
      setError(null);
      setSaved(await onSave(parsed));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Check the fanmeet settings.');
    }
  };

  const goal = settings.fanmeet_goal;
  return (
    <section className="rounded-2xl border border-line bg-surface">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-controls={`${id}-form`}
        className="flex min-h-[56px] w-full items-center gap-3 px-4 py-3 text-left sm:px-5"
      >
        <SlidersHorizontal className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-ink">Fanmeet Settings</span>
          <span className="block truncate text-xs text-ink-muted">
            {goal ? `Goal ${formatRupiah(goal.target_idr)}` : 'No milestone goal'} &middot;{' '}
            {settings.uses_default_tiers ? 'Default tiers' : `${settings.supporter_tiers.length} custom tiers`}
          </span>
        </span>
        <ChevronDown
          className={`h-4 w-4 shrink-0 text-ink-muted transition ${open ? 'rotate-180' : ''}`}
          aria-hidden="true"
        />
      </button>

      {open && (
        <form
          id={`${id}-form`}
          onSubmit={(e) => void submit(e)}
          noValidate
          className="space-y-5 border-t border-line px-4 py-4 sm:px-5"
        >
          <fieldset className="min-w-0">
            <legend className="text-sm font-semibold text-ink">Milestone Goal</legend>
            <p id={`${id}-goal-note`} className="mt-0.5 text-xs text-ink-muted">
              Optional. A progress bar on your fanmeet page, filled by your confirmed sales to supporters. The amount
              raised is public while your board is.
            </p>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <div className="min-w-0">
                <label htmlFor={`${id}-target`} className={LABEL_CLASS}>
                  Target
                </label>
                <IdrInput
                  id={`${id}-target`}
                  value={draft.goalTargetIdr}
                  onValueChange={(goalTargetIdr) => change({ goalTargetIdr })}
                  placeholder="3.000.000"
                  aria-describedby={`${id}-goal-note`}
                  className="min-h-[44px]"
                />
              </div>
              <div className="min-w-0">
                <label htmlFor={`${id}-label`} className={LABEL_CLASS}>
                  What it unlocks
                </label>
                <input
                  id={`${id}-label`}
                  type="text"
                  value={draft.goalLabel}
                  maxLength={GOAL_LABEL_MAX_LENGTH}
                  onChange={(e) => change({ goalLabel: e.target.value })}
                  placeholder="Special Group Pose Session"
                  className="tm-input min-h-[44px] w-full px-3 text-xs"
                />
              </div>
            </div>
            {(draft.goalTargetIdr !== null || draft.goalLabel) && (
              <button
                type="button"
                onClick={() => change({ goalTargetIdr: null, goalLabel: '' })}
                className="mt-1 inline-flex min-h-[40px] items-center gap-1.5 text-xs font-semibold text-ink-muted hover:text-ink"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Remove goal
              </button>
            )}
          </fieldset>

          <fieldset className="min-w-0">
            <legend className="text-sm font-semibold text-ink">Supporter Tiers</legend>
            <p className="mt-0.5 text-xs text-ink-muted">
              Badges for fans who spent at least this much at your booth, from the lowest to the highest.
            </p>
            <ol className="mt-3 space-y-2">
              {draft.tiers.map((tier, index) => (
                <li key={index} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={tier.name}
                    maxLength={TIER_NAME_MAX_LENGTH}
                    onChange={(e) => changeTier(index, { name: e.target.value })}
                    placeholder="Tier name"
                    aria-label={`Tier ${index + 1} name`}
                    className="tm-input min-h-[44px] min-w-0 flex-1 px-3 text-xs"
                  />
                  <IdrInput
                    value={tier.minSpendIdr}
                    onValueChange={(minSpendIdr) => changeTier(index, { minSpendIdr })}
                    aria-label={`Tier ${index + 1} minimum spend`}
                    className="min-h-[44px] w-[7.5rem] shrink-0 sm:w-40"
                  />
                  <button
                    type="button"
                    onClick={() => change({ tiers: draft.tiers.filter((_, i) => i !== index) })}
                    disabled={draft.tiers.length <= 1}
                    aria-label={`Remove tier ${index + 1}`}
                    className="tm-disabled flex h-11 w-9 shrink-0 items-center justify-center rounded-lg text-ink-muted hover:bg-raised hover:text-ink"
                  >
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ol>
            <div className="mt-2 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => change({ tiers: [...draft.tiers, { name: '', minSpendIdr: null }] })}
                disabled={draft.tiers.length >= MAX_SUPPORTER_TIERS}
                className="tm-btn-ghost tm-disabled min-h-[40px] gap-1.5 px-3 text-xs"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                Add tier
              </button>
              <button
                type="button"
                onClick={() => change({ tiers: tierDrafts(DEFAULT_SUPPORTER_TIERS) })}
                className="tm-btn-ghost min-h-[40px] gap-1.5 px-3 text-xs"
              >
                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                Use defaults
              </button>
            </div>
          </fieldset>

          {error && (
            <p role="alert" className="rounded-xl border border-danger/40 bg-danger/10 px-3 py-2 text-xs text-ink">
              {error}
            </p>
          )}
          <div className="flex items-center gap-3">
            <button type="submit" disabled={saving} className="tm-btn-primary tm-disabled min-h-[44px] px-5 text-sm">
              {saving ? 'Saving...' : 'Save settings'}
            </button>
            <span role="status" className="text-xs font-semibold text-money">
              {saved ? 'Saved' : ''}
            </span>
          </div>
        </form>
      )}
    </section>
  );
};
