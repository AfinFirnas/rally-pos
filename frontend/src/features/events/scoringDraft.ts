/**
 * Leaderboard scoring fields of the organizer's event forms (create + edit).
 * Limits mirror backend/app/schema_modules/common.py.
 */
import { formatIdr, parseIdrInput } from '../sales/ledgerEngine';
import { scoringRules } from '../sales/scoring';
import type { Event } from '../../types/types';

const MAX_STAMP_BONUS_POINTS = 1_000_000;
const MAX_SCORING_IDR = 1_000_000_000;

export interface EventScoringInput {
  stamp_bonus_points: number;
  spend_point_step: number;
  /** null = no cap. */
  max_pointable_spend_per_booth: number | null;
}

/** Raw text of the inputs. */
export interface ScoringDraft {
  cap: string;
  noCap: boolean;
  stampBonus: string;
  spendStep: string;
}

export function scoringDraftFor(event?: Event): ScoringDraft {
  const rules = scoringRules(event ?? { min_stamp_spend_idr: 0 });
  const cap = rules.maxPointableSpendPerBooth;
  return {
    // "No cap" keeps the default in the input, ready for when it is unticked.
    cap: String(cap ?? scoringRules({ min_stamp_spend_idr: 0 }).maxPointableSpendPerBooth),
    noCap: cap === null,
    stampBonus: String(rules.stampBonusPoints),
    spendStep: String(rules.spendPointStep),
  };
}

/** Throws an Error with a user-facing message. */
export function parseScoringDraft(draft: ScoringDraft): EventScoringInput {
  const cap = parseIdrInput(draft.cap);
  const stampBonus = parseIdrInput(draft.stampBonus);
  const spendStep = parseIdrInput(draft.spendStep);
  if (!draft.noCap && cap > MAX_SCORING_IDR) {
    throw new Error(`Max pointable spend can be at most ${formatIdr(MAX_SCORING_IDR)}. Tick "No cap" instead.`);
  }
  if (stampBonus > MAX_STAMP_BONUS_POINTS) {
    throw new Error('Stamp bonus can be at most 1.000.000 points.');
  }
  if (spendStep < 1 || spendStep > MAX_SCORING_IDR) {
    throw new Error(`Rupiah per spend point must be between Rp 1 and ${formatIdr(MAX_SCORING_IDR)}.`);
  }
  return {
    stamp_bonus_points: stampBonus,
    spend_point_step: spendStep,
    max_pointable_spend_per_booth: draft.noCap ? null : cap,
  };
}

/** Most points one booth can give a visitor before streaks; null = unlimited or not valid yet. */
export function maxPointsPerBooth(draft: ScoringDraft): number | null {
  const step = parseIdrInput(draft.spendStep);
  if (draft.noCap || step < 1) return null;
  return parseIdrInput(draft.stampBonus) + Math.floor(parseIdrInput(draft.cap) / step);
}
