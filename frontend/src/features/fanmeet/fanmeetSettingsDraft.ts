/** The seller's Fanmeet Settings form: from saved settings to inputs and back. */
import type { FanmeetSettings, FanmeetSettingsChange } from './fanmeetContracts';
import { DEFAULT_SUPPORTER_TIERS, supporterTiersError } from './fanmeetRules';
import type { SupporterTier } from '../../types/types';

/** null = an empty Rupiah input. */
export interface TierDraft {
  name: string;
  minSpendIdr: number | null;
}

export interface FanmeetDraft {
  goalTargetIdr: number | null;
  goalLabel: string;
  tiers: TierDraft[];
}

export function tierDrafts(tiers: readonly SupporterTier[]): TierDraft[] {
  return tiers.map((tier) => ({ name: tier.name, minSpendIdr: tier.min_spend_idr }));
}

export function fanmeetDraftFor(settings: FanmeetSettings): FanmeetDraft {
  return {
    goalTargetIdr: settings.fanmeet_goal?.target_idr ?? null,
    goalLabel: settings.fanmeet_goal?.label ?? '',
    tiers: tierDrafts(settings.supporter_tiers),
  };
}

const isDefault = (tiers: readonly SupporterTier[]) =>
  tiers.length === DEFAULT_SUPPORTER_TIERS.length &&
  tiers.every(
    (tier, i) =>
      tier.name === DEFAULT_SUPPORTER_TIERS[i].name && tier.min_spend_idr === DEFAULT_SUPPORTER_TIERS[i].min_spend_idr
  );

/** Throws an Error with a user-facing message. An empty goal removes it. */
export function parseFanmeetDraft(draft: FanmeetDraft): FanmeetSettingsChange {
  const label = draft.goalLabel.trim();
  const target = draft.goalTargetIdr ?? 0;
  if (target > 0 && !label) throw new Error('Say what the milestone goal unlocks.');
  if (target <= 0 && label) throw new Error('Enter the Rupiah target of the milestone goal.');

  const tiers = draft.tiers.map((tier) => ({ name: tier.name.trim(), min_spend_idr: tier.minSpendIdr ?? 0 }));
  const problem = supporterTiersError(tiers);
  if (problem) throw new Error(problem);

  return {
    fanmeet_goal: target > 0 ? { target_idr: target, label } : null,
    // Untouched tiers keep following the app's defaults.
    supporter_tiers: isDefault(tiers) ? null : tiers,
  };
}
