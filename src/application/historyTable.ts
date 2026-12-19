import { Move, PieceType } from '../core/gameState';
import { HexCoord, generateCescacsBoard } from '../core/hexCoords';

export const HISTORY_MAX = 4096;
export const HISTORY_MIN = -4096;
export const HISTORY_BONUS_CAP = 1200;

const NUM_COLORS = 2;
const NUM_PIECE_TYPES = 9;
const NUM_HEXES = 169;
const PIECE_TYPE_INDEX: Record<PieceType, number> = {
  P: 0,
  E: 1,
  J: 2,
  N: 3,
  G: 4,
  R: 5,
  V: 6,
  D: 7,
  K: 8,
};

// Direct O(1) lookup from (q + 7) * 29 + line -> dense 0..168 board slot (no string allocation)
const HEX_SLOT_LUT: Int16Array = (() => {
  const lut = new Int16Array(15 * 29).fill(-1);
  const board = generateCescacsBoard();
  for (let i = 0; i < board.length; i++) {
    const c = board[i];
    lut[(c.q + 7) * 29 + c.line] = i;
  }
  return lut;
})();

function getHexSlot(coord: HexCoord): number {
  const idx = (coord.q + 7) * 29 + coord.line;
  if (idx < 0 || idx >= HEX_SLOT_LUT.length) return -1;
  return HEX_SLOT_LUT[idx];
}

function getHistoryIndex(move: Move): number {
  const slot = getHexSlot(move.to);
  if (slot < 0) return -1;
  const colorIdx = move.piece.color === 'w' ? 0 : 1;
  const pieceIdx = PIECE_TYPE_INDEX[move.piece.type];
  return (colorIdx * NUM_PIECE_TYPES + pieceIdx) * NUM_HEXES + slot;
}

export function computeHistoryBonus(depth: number): number {
  const d = Math.max(1, depth);
  return Math.min(HISTORY_BONUS_CAP, d * d * 32);
}

export interface HistoryStats {
  readonly capacity: number;
  readonly nonZeroEntries: number;
  readonly minScore: number;
  readonly maxScore: number;
  readonly bonusUpdates: number;
  readonly malusUpdates: number;
  readonly agingCount: number;
}

/**
 * Dense, cache-friendly History Heuristic table indexed by `[color][pieceType][toHex]`
 * (2 * 9 * 169 = 3,042 entries, ~12 KB, zero string allocation).
 *
 * Uses symmetric gravity updates inside `[-HISTORY_MAX, +HISTORY_MAX]`:
 *   - Bonus (+d^2 * 32) on quiet non-promotion beta cutoffs
 *   - Malus (-d^2 * 32) on earlier quiet non-promotion moves that failed to cut off
 *   - Bit-shift aging (`>> 1`) between turns so stale statistics decay gracefully
 */
export class HistoryTable {
  private readonly table = new Int32Array(NUM_COLORS * NUM_PIECE_TYPES * NUM_HEXES);
  private bonusUpdates = 0;
  private malusUpdates = 0;
  private agingCount = 0;

  public clear(): void {
    this.table.fill(0);
    this.bonusUpdates = 0;
    this.malusUpdates = 0;
    this.agingCount = 0;
  }

  public getScore(move: Move): number {
    const idx = getHistoryIndex(move);
    return idx >= 0 ? this.table[idx] : 0;
  }

  private applyGravity(idx: number, delta: number): void {
    if (idx < 0) return;
    const clamped = Math.max(HISTORY_MIN, Math.min(HISTORY_MAX, delta));
    const prev = this.table[idx];
    const next = prev + clamped - Math.trunc((prev * Math.abs(clamped)) / HISTORY_MAX);
    this.table[idx] = Math.max(HISTORY_MIN, Math.min(HISTORY_MAX, next));
  }

  public recordBonus(move: Move, depth: number): void {
    const idx = getHistoryIndex(move);
    if (idx < 0) return;
    this.applyGravity(idx, computeHistoryBonus(depth));
    this.bonusUpdates++;
  }

  public recordMalus(move: Move, depth: number): void {
    const idx = getHistoryIndex(move);
    if (idx < 0) return;
    this.applyGravity(idx, -computeHistoryBonus(depth));
    this.malusUpdates++;
  }

  /**
   * Updates history after a quiet non-promotion beta cutoff:
   * rewards `cutoffMove` with +bonus and penalizes every earlier quiet move in
   * `failedQuiets` with -bonus.
   */
  public recordCutoffBatch(
    cutoffMove: Move,
    failedQuiets: readonly Move[],
    depth: number
  ): void {
    const bonus = computeHistoryBonus(depth);
    const cutIdx = getHistoryIndex(cutoffMove);
    if (cutIdx >= 0) {
      this.applyGravity(cutIdx, bonus);
      this.bonusUpdates++;
    }
    for (let i = 0; i < failedQuiets.length; i++) {
      const failIdx = getHistoryIndex(failedQuiets[i]);
      if (failIdx >= 0 && failIdx !== cutIdx) {
        this.applyGravity(failIdx, -bonus);
        this.malusUpdates++;
      }
    }
  }

  /**
   * Halves all history scores using arithmetic right shift so positive and negative
   * entries decay smoothly toward zero without erasing useful ordering signals.
   */
  public age(): void {
    for (let i = 0; i < this.table.length; i++) {
      this.table[i] >>= 1;
    }
    this.agingCount++;
  }

  public getStats(): HistoryStats {
    let nonZeroEntries = 0;
    let minScore = 0;
    let maxScore = 0;
    for (let i = 0; i < this.table.length; i++) {
      const v = this.table[i];
      if (v !== 0) {
        nonZeroEntries++;
        if (v < minScore) minScore = v;
        if (v > maxScore) maxScore = v;
      }
    }
    return {
      capacity: this.table.length,
      nonZeroEntries,
      minScore,
      maxScore,
      bonusUpdates: this.bonusUpdates,
      malusUpdates: this.malusUpdates,
      agingCount: this.agingCount,
    };
  }
}
