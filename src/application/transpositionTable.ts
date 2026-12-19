export type TTFlag = 'EXACT' | 'LOWER' | 'UPPER';

export interface TTEntry {
  readonly key: bigint; // Full 64-bit Zobrist key for collision verification
  readonly depth: number;
  readonly score: number; // Stored normalized relative to the current node when |score| >= MATE_BOUND
  readonly flag: TTFlag;
  readonly generation: number;
  readonly bestMoveNotation?: string;
}

export interface TTStats {
  readonly buckets: number;
  readonly capacity: number;
  readonly entriesUsed: number;
  readonly fillPermille: number;
  readonly generation: number;
  readonly hits: number;
  readonly cutoffs: number;
  readonly stores: number;
  readonly collisions: number;
  readonly weightsVersion: string | null;
}

export const MATE_SCORE = 20_000;
export const MATE_PLY_STEP = 10;
export const MATE_BOUND = 18_500;

/**
 * Converts a root-relative mate score (+/- (MATE_SCORE - ply * MATE_PLY_STEP))
 * into a node-relative distance-to-mate score before storing in the TT.
 * Non-mate scores (including C'escacs stalemate +/-500) are stored unchanged.
 */
export function normalizeMateScoreForTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score + ply * MATE_PLY_STEP;
  if (score <= -MATE_BOUND) return score - ply * MATE_PLY_STEP;
  return score;
}

/**
 * Restores a node-relative mate score retrieved from the TT back to
 * the current node's root-relative distance-to-mate.
 */
export function denormalizeMateScoreFromTT(score: number, ply: number): number {
  if (score >= MATE_BOUND) return score - ply * MATE_PLY_STEP;
  if (score <= -MATE_BOUND) return score + ply * MATE_PLY_STEP;
  return score;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Fixed-size, 2-way bucketed Zobrist Transposition Table (Layer 2 Application):
 * - Slot 0 (depth-preferred / same-generation): preserves deep search results.
 * - Slot 1 (always-replace / recent): keeps fresh transpositions from the current iteration.
 * - Full 64-bit `bigint` key verification prevents index hash collisions.
 * - Generation aging lets the table persist cleanly across turns without losing deep PV hits.
 * - Automatically invalidates entries if the evaluator `weightsVersion` changes.
 */
export class TranspositionTable {
  private readonly bucketCount: number;
  private readonly bucketMask: bigint;
  private readonly slot0: (TTEntry | undefined)[];
  private readonly slot1: (TTEntry | undefined)[];

  private generation = 0;
  private entriesUsed = 0;
  private weightsVersion: string | null = null;

  private hits = 0;
  private cutoffs = 0;
  private stores = 0;
  private collisions = 0;

  /**
   * @param requestedBuckets Number of 2-slot buckets (rounded up to a power of two).
   * Default: 65,536 buckets = 131,072 entries (lightweight for browser & Node).
   */
  constructor(requestedBuckets = 65_536) {
    this.bucketCount = Math.max(256, nextPowerOfTwo(Math.floor(requestedBuckets)));
    this.bucketMask = BigInt(this.bucketCount - 1);
    this.slot0 = new Array<TTEntry | undefined>(this.bucketCount);
    this.slot1 = new Array<TTEntry | undefined>(this.bucketCount);
  }

  public clear(): void {
    this.slot0.fill(undefined);
    this.slot1.fill(undefined);
    this.entriesUsed = 0;
    this.generation = 0;
    this.resetCounters();
  }

  public resetCounters(): void {
    this.hits = 0;
    this.cutoffs = 0;
    this.stores = 0;
    this.collisions = 0;
  }

  /**
   * Starts a new search generation so older entries age gracefully.
   * Clears the entire table if the evaluator weightsVersion changed.
   */
  public beginSearch(weightsVersion: string): void {
    if (this.weightsVersion !== null && this.weightsVersion !== weightsVersion) {
      this.clear();
    }
    this.weightsVersion = weightsVersion;
    this.generation = (this.generation + 1) & 0x7fff_ffff;
    if (this.generation === 0) {
      this.generation = 1;
    }
    this.resetCounters();
  }

  public recordCutoff(): void {
    this.cutoffs++;
  }

  /**
   * Probes both slots of the bucket matching `key`, verifying the full 64-bit Zobrist key.
   * Returns a shallow object with the score already denormalized for `ply`.
   */
  public probe(key: bigint, ply: number): TTEntry | undefined {
    const idx = Number(key & this.bucketMask);
    const e0 = this.slot0[idx];
    if (e0 !== undefined) {
      if (e0.key === key) {
        this.hits++;
        return {
          ...e0,
          score: denormalizeMateScoreFromTT(e0.score, ply),
        };
      }
      this.collisions++;
    }

    const e1 = this.slot1[idx];
    if (e1 !== undefined) {
      if (e1.key === key) {
        this.hits++;
        return {
          ...e1,
          score: denormalizeMateScoreFromTT(e1.score, ply),
        };
      }
      this.collisions++;
    }

    return undefined;
  }

  /**
   * Stores an entry using a 2-way depth-preferred + always-replace strategy.
   * Preserves existing `bestMoveNotation` when updating the same key without a new move.
   */
  public store(
    key: bigint,
    depth: number,
    score: number,
    flag: TTFlag,
    bestMoveNotation: string | undefined,
    ply: number
  ): void {
    const idx = Number(key & this.bucketMask);
    const normScore = normalizeMateScoreForTT(score, ply);
    const e0 = this.slot0[idx];
    const e1 = this.slot1[idx];

    this.stores++;

    // Case 1: Match in depth-preferred slot 0
    if (e0 !== undefined && e0.key === key) {
      const sameGen = e0.generation === this.generation;
      const shouldReplace =
        !sameGen ||
        depth > e0.depth ||
        (depth === e0.depth && (flag === 'EXACT' || e0.flag !== 'EXACT'));
      if (shouldReplace) {
        this.slot0[idx] = {
          key,
          depth,
          score: normScore,
          flag,
          generation: this.generation,
          bestMoveNotation: bestMoveNotation ?? e0.bestMoveNotation,
        };
      } else if (bestMoveNotation && !e0.bestMoveNotation) {
        this.slot0[idx] = { ...e0, bestMoveNotation };
      }
      return;
    }

    // Case 2: Match in always-replace slot 1 (promote to slot 0 if deeper or slot 0 is stale)
    if (e1 !== undefined && e1.key === key) {
      const mergedBestMove = bestMoveNotation ?? e1.bestMoveNotation;
      const updated: TTEntry = {
        key,
        depth,
        score: normScore,
        flag,
        generation: this.generation,
        bestMoveNotation: mergedBestMove,
      };
      if (e0 === undefined) {
        this.slot0[idx] = updated;
        this.slot1[idx] = undefined;
        return;
      }
      const e0Stale = e0.generation !== this.generation;
      if (depth >= e0.depth || (e0Stale && depth + 1 >= e0.depth)) {
        this.slot0[idx] = updated;
        this.slot1[idx] = e0;
      } else if (depth >= e1.depth || e1.generation !== this.generation || flag === 'EXACT') {
        this.slot1[idx] = updated;
      } else if (bestMoveNotation && !e1.bestMoveNotation) {
        this.slot1[idx] = { ...e1, bestMoveNotation };
      }
      return;
    }

    const newEntry: TTEntry = {
      key,
      depth,
      score: normScore,
      flag,
      generation: this.generation,
      bestMoveNotation,
    };

    // Case 3: Empty slot 0
    if (e0 === undefined) {
      this.slot0[idx] = newEntry;
      this.entriesUsed++;
      return;
    }

    // Case 4: Replace slot 0 if stale or strictly deeper (or equal depth with EXACT bound),
    // demoting the displaced entry into always-replace slot 1.
    const e0Stale = e0.generation !== this.generation;
    const replaceSlot0 =
      depth > e0.depth ||
      (e0Stale && depth + 1 >= e0.depth) ||
      (depth === e0.depth && flag === 'EXACT' && e0.flag !== 'EXACT');

    if (replaceSlot0) {
      if (e1 === undefined) this.entriesUsed++;
      this.slot1[idx] = e0;
      this.slot0[idx] = newEntry;
    } else {
      if (e1 === undefined) this.entriesUsed++;
      this.slot1[idx] = newEntry;
    }
  }

  public getStats(): TTStats {
    const capacity = this.bucketCount * 2;
    return {
      buckets: this.bucketCount,
      capacity,
      entriesUsed: this.entriesUsed,
      fillPermille: Math.round((this.entriesUsed / capacity) * 1000),
      generation: this.generation,
      hits: this.hits,
      cutoffs: this.cutoffs,
      stores: this.stores,
      collisions: this.collisions,
      weightsVersion: this.weightsVersion,
    };
  }
}
