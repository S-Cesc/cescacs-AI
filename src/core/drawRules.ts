import { assessMcCooeyEndgame } from './endgameKnowledge';
import { GameState, INITIAL_CESCACS_PDTL, Move } from './gameState';
import { parsePdtl } from './notation';
import { applyMoveUnchecked } from './ruleEngine';
import { computeZobristKey } from './zobrist';

/**
 * Official C'escacs draw rule thresholds (docs/rules.md & docs/openings-and-endgames.md):
 * - Threefold repetition (claimable draw 1-1) / Fivefold repetition (automatic draw 1-1)
 * - 50-move rule (100 half-moves without pawn move or capture, claimable 1-1)
 * - 75-move rule (150 half-moves without pawn move or capture, automatic 1-1)
 */
export const THREEFOLD_REPETITION_COUNT = 3;
export const FIVEFOLD_REPETITION_COUNT = 5;
export const FIFTY_MOVE_HALFCLOCK = 100;
export const SEVENTY_FIVE_MOVE_HALFCLOCK = 150;

export type DrawRuleReason =
  | 'insufficient-material'
  | 'threefold-repetition'
  | 'fivefold-repetition'
  | 'fifty-move'
  | 'seventy-five-move';

export interface DrawRuleMatch {
  readonly reason: DrawRuleReason;
  readonly isAutomatic: boolean;
  readonly label: string;
  readonly occurrences?: number;
}

/**
 * Counts how many times `key` appears in the reversible suffix of `positionKeys`
 * bounded by `halfmoveClock` (positions prior to the last pawn move or capture cannot repeat).
 * `positionKeys` includes the current position key as its final element.
 */
export function countReversibleOccurrences(
  key: bigint,
  positionKeys: readonly bigint[],
  halfmoveClock: number
): number {
  const len = positionKeys.length;
  if (len === 0) return 0;

  const minIdx = Math.max(0, len - 1 - Math.max(0, halfmoveClock));
  let count = 0;
  // Walk backwards stepping by 2 plies so only positions with the same side to move are compared
  for (let i = len - 1; i >= minIdx; i -= 2) {
    if (positionKeys[i] === key) {
      count++;
    }
  }
  return count;
}

/**
 * Checks official C'escacs draw rules for a position whose legal moves have already been
 * confirmed non-empty (checkmate and stalemate always take priority over draws).
 */
export function detectHistoryDrawRule(
  state: GameState,
  positionKeys: readonly bigint[]
): DrawRuleMatch | null {
  if (assessMcCooeyEndgame(state).isStrictInsufficientMaterial) {
    return {
      reason: 'insufficient-material',
      isAutomatic: true,
      label: 'Draw — Insufficient material (1-1)',
    };
  }

  const currentKey =
    positionKeys.length > 0 ? positionKeys[positionKeys.length - 1] : computeZobristKey(state);
  const occurrences = countReversibleOccurrences(currentKey, positionKeys, state.halfmoveClock);

  if (occurrences >= FIVEFOLD_REPETITION_COUNT) {
    return {
      reason: 'fivefold-repetition',
      isAutomatic: true,
      label: 'Draw — Fivefold repetition (1-1)',
      occurrences,
    };
  }

  if (occurrences >= THREEFOLD_REPETITION_COUNT) {
    return {
      reason: 'threefold-repetition',
      isAutomatic: false,
      label: 'Draw — Threefold repetition (1-1)',
      occurrences,
    };
  }

  if (state.halfmoveClock >= SEVENTY_FIVE_MOVE_HALFCLOCK) {
    return {
      reason: 'seventy-five-move',
      isAutomatic: true,
      label: 'Draw — 75-move rule (1-1)',
    };
  }

  if (state.halfmoveClock >= FIFTY_MOVE_HALFCLOCK) {
    return {
      reason: 'fifty-move',
      isAutomatic: false,
      label: 'Draw — 50-move rule (1-1)',
    };
  }

  return null;
}

/**
 * Reconstructs the canonical 64-bit Zobrist key history `[initialKey, ..., currentKey]`
 * from an initial PDTL string ('' = default starting position) and validated move history.
 */
export function rebuildPositionHistoryKeys(
  initialPdtl: string,
  history: readonly Move[],
  fallbackCurrentState?: GameState
): bigint[] {
  const basePdtl = initialPdtl.trim() === '' ? INITIAL_CESCACS_PDTL : initialPdtl.trim();
  const parsed = parsePdtl(basePdtl);
  if (!parsed.ok) {
    return fallbackCurrentState ? [computeZobristKey(fallbackCurrentState)] : [];
  }

  let running = parsed.state;
  const keys: bigint[] = [computeZobristKey(running)];
  for (let i = 0; i < history.length; i++) {
    running = applyMoveUnchecked(running, history[i]);
    keys.push(computeZobristKey(running));
  }
  return keys;
}
