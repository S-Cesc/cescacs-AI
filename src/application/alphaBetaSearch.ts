import { FIFTY_MOVE_HALFCLOCK } from '../core/drawRules';
import { assessMcCooeyEndgame } from '../core/endgameKnowledge';
import { GameState, Move, opponentOf } from '../core/gameState';
import {
  PIECE_BASE_CP,
  evaluatePositionFastForOrdering,
  extractFastNodePhaseContext,
  scoreMoveFastIncremental,
} from '../core/heuristicFeatures';
import { formatCtlAnMove } from '../core/notation';
import {
  applyMoveUnchecked,
  findForcedDelayedPromotions,
  findKingHex,
  generateAllLegalMoves,
  generateAllPseudoMoves,
  hasAnyLegalMove,
  isKingInCheck,
} from '../core/ruleEngine';
import {
  evaluateSelectiveCaptureSee,
} from '../core/staticExchangeEval';
import { computeZobristKey } from '../core/zobrist';
import { CandidateMoveScore, IBatchEvaluator } from './ports';
import {
  couldMoveGiveCheck,
  getQuiescenceResolutionTarget,
  isPromotionMove,
  quiescenceAlphaBeta,
} from './quiescenceSearch';
import { HistoryTable } from './historyTable';
import {
  MATE_BOUND,
  MATE_PLY_STEP,
  MATE_SCORE,
  TTFlag,
  TranspositionTable,
} from './transpositionTable';

export const MIN_ALPHA_BETA_DEPTH = 1;
export const MAX_ALPHA_BETA_DEPTH = 10;
export const DEFAULT_ALPHA_BETA_DEPTH = 3;

export function clampAlphaBetaDepth(depth: number): number {
  if (!Number.isFinite(depth)) return DEFAULT_ALPHA_BETA_DEPTH;
  return Math.max(MIN_ALPHA_BETA_DEPTH, Math.min(MAX_ALPHA_BETA_DEPTH, Math.round(depth)));
}

export interface DepthScaledSearchBudget {
  readonly maxDepth: number;
  readonly timeBudgetMs: number;
  readonly maxNodes: number;
}

const STANDARD_BUDGET_BY_DEPTH: Readonly<Record<number, { timeBudgetMs: number; maxNodes: number }>> = {
  1: { timeBudgetMs: 450, maxNodes: 15_000 },
  2: { timeBudgetMs: 800, maxNodes: 25_000 },
  3: { timeBudgetMs: 1400, maxNodes: 40_000 },
  4: { timeBudgetMs: 3000, maxNodes: 100_000 },
  5: { timeBudgetMs: 6000, maxNodes: 250_000 },
  6: { timeBudgetMs: 12000, maxNodes: 600_000 },
  7: { timeBudgetMs: 22000, maxNodes: 1_400_000 },
  8: { timeBudgetMs: 36000, maxNodes: 3_000_000 },
  9: { timeBudgetMs: 55000, maxNodes: 6_000_000 },
  10: { timeBudgetMs: 80000, maxNodes: 12_000_000 },
};

const EXPLORATION_BUDGET_BY_DEPTH: Readonly<Record<number, { timeBudgetMs: number; maxNodes: number }>> = {
  1: { timeBudgetMs: 250, maxNodes: 10_000 },
  2: { timeBudgetMs: 350, maxNodes: 18_000 },
  3: { timeBudgetMs: 450, maxNodes: 30_000 },
  4: { timeBudgetMs: 1200, maxNodes: 70_000 },
  5: { timeBudgetMs: 2500, maxNodes: 160_000 },
  6: { timeBudgetMs: 5000, maxNodes: 350_000 },
  7: { timeBudgetMs: 9000, maxNodes: 800_000 },
  8: { timeBudgetMs: 14000, maxNodes: 1_600_000 },
  9: { timeBudgetMs: 20000, maxNodes: 3_000_000 },
  10: { timeBudgetMs: 28000, maxNodes: 5_000_000 },
};

export function computeSearchBudgetsForDepth(
  depth: number,
  profile: 'standard' | 'exploration' = 'standard'
): DepthScaledSearchBudget {
  const maxDepth = clampAlphaBetaDepth(depth);
  const table = profile === 'exploration' ? EXPLORATION_BUDGET_BY_DEPTH : STANDARD_BUDGET_BY_DEPTH;
  const entry = table[maxDepth] ?? table[DEFAULT_ALPHA_BETA_DEPTH];
  return {
    maxDepth,
    timeBudgetMs: entry.timeBudgetMs,
    maxNodes: entry.maxNodes,
  };
}

export interface AlphaBetaSearchOptions {
  readonly maxDepth?: number;
  readonly timeBudgetMs?: number;
  readonly maxNodes?: number;
  readonly maxQDepth?: number;
  readonly maxQBranch?: number;
  readonly maxQNodesPerLeaf?: number;
  readonly tt?: TranspositionTable;
  readonly history?: HistoryTable;
  /** Canonical 64-bit Zobrist keys `[initialKey, ..., rootKey]` for official repetition detection. */
  readonly positionHistoryKeys?: readonly bigint[];
}

export interface AlphaBetaSearchResult {
  readonly rankedMoves: CandidateMoveScore[];
  readonly completedDepth: number;
  readonly nodesVisited: number;
  readonly quiescenceLeavesTriggered: number;
  readonly quietLeavesEvaluated: number;
  readonly ttHits: number;
  readonly ttStores: number;
  readonly ttCollisions: number;
  readonly ttFillPermille: number;
  readonly ttGeneration: number;
  readonly ttStoresSkippedForPathDep: number;
  readonly repetitionDrawsDetected: number;
  readonly halfmoveDrawsDetected: number;
  readonly lmrReductions: number;
  readonly lmrResearches: number;
  readonly iirReductions: number;
  readonly lmrDampenedByIir: number;
  readonly nmpAttempts: number;
  readonly nmpCutoffs: number;
  readonly cutoffs: number;
  readonly elapsedMs: number;
}

interface OrderedPseudoMove {
  readonly move: Move;
  readonly notation: string;
  readonly orderScore: number;
  readonly isKiller: boolean;
  readonly isLosingCapture: boolean;
}

interface OrderedRootMove {
  readonly move: Move;
  readonly notation: string;
  readonly nextState: GameState;
  readonly orderScore: number;
}

interface SearchNodeResult {
  readonly score: number;
  readonly usedQuiescence: boolean;
  readonly hasPathDependency: boolean;
}

interface SearchContext {
  readonly startMs: number;
  readonly timeBudgetMs: number;
  readonly maxNodes: number;
  readonly maxQDepth: number;
  readonly maxQBranch: number;
  readonly maxQNodesPerLeaf: number;
  readonly staticEvalWhite: (state: GameState) => number;
  readonly tt: TranspositionTable;
  readonly killers: [string | null, string | null][];
  readonly history: HistoryTable;
  readonly repetitionStack: bigint[];
  readonly rootStackIdx: number;
  readonly leafSamples: GameState[];
  nodesVisited: number;
  quiescenceLeavesTriggered: number;
  quietLeavesEvaluated: number;
  ttStoresSkippedForPathDep: number;
  repetitionDrawsDetected: number;
  halfmoveDrawsDetected: number;
  lmrReductions: number;
  lmrResearches: number;
  iirReductions: number;
  lmrDampenedByIir: number;
  nmpAttempts: number;
  nmpCutoffs: number;
  cutoffs: number;
  aborted: boolean;
}

const INF = 1_000_000;

/**
 * Precomputed 64x64 Late Move Reductions table:
 *   R = floor(0.75 + ln(depth) * ln(moveIndex) / 2.25)
 */
export const LMR_TABLE: readonly (readonly number[])[] = (() => {
  const table: number[][] = Array.from({ length: 64 }, () => new Array<number>(64).fill(0));
  for (let d = 1; d < 64; d++) {
    for (let m = 1; m < 64; m++) {
      table[d][m] = Math.floor(0.75 + (Math.log(d) * Math.log(m)) / 2.25);
    }
  }
  return table;
})();

export interface LmrConditionParams {
  readonly isPV: boolean;
  readonly remainingDepth: number;
  readonly legalExpanded: number; // 1-indexed count of legal moves searched at this node
  readonly inCheck: boolean;
  readonly givesCheck: boolean;
  readonly isCapture: boolean;
  readonly isLosingCapture: boolean; // true only when selective SEE returned < 0
  readonly isPromotion: boolean;
  readonly isKiller: boolean;
  readonly historyScore: number;
  readonly iirApplied?: boolean; // true when this node was already reduced by 1 via IIR
}

/**
 * Computes the safe LMR depth reduction R (>= 0).
 * Strictly returns 0 (no reduction) when:
 *  - node is a PV node (beta - alpha > 1)
 *  - remainingDepth < 3 or within first 3 legal moves
 *  - either side is in check (inCheck || givesCheck)
 *  - move is a good/equal/undefended capture (SEE >= 0) or a promotion
 *  - move is a ply-indexed Killer move
 * When IIR already reduced this node (`iirApplied`), subtracts 1 ply from R
 * so late moves do not suffer excessive double reduction (IIR + full LMR).
 * Clamps R to [0, remainingDepth - 2] so LMR never drops directly into Quiescence.
 */
export function computeLmrReduction(params: LmrConditionParams): number {
  if (params.isPV) return 0;
  if (params.remainingDepth < 3) return 0;
  if (params.legalExpanded < 4) return 0;
  if (params.inCheck || params.givesCheck) return 0;
  if (params.isPromotion) return 0;
  if (params.isCapture && !params.isLosingCapture) return 0;
  if (params.isKiller) return 0;

  let r =
    LMR_TABLE[Math.min(params.remainingDepth, 63)][Math.min(params.legalExpanded - 1, 63)];
  if (!params.isCapture) {
    if (params.historyScore >= 800) {
      r -= 1;
    } else if (params.historyScore <= -1200) {
      r += 1;
    }
  }
  if (params.iirApplied) {
    // Compensate for the 1-ply IIR reduction already applied at this node
    r -= 1;
  }
  return Math.max(0, Math.min(params.remainingDepth - 2, r));
}

export const IIR_MIN_DEPTH = 4;
export const IIR_PV_MIN_DEPTH = 6;

export interface IirConditionParams {
  readonly hasTtMove: boolean;
  readonly remainingDepth: number;
  readonly isPV: boolean;
  readonly inCheck: boolean;
  readonly hasForcedDelayedPromotion: boolean;
}

/**
 * Internal Iterative Reductions (IIR):
 * When a deep node lacks a TT best move for move ordering, reduce its depth by 1
 * so it fills the TT faster for the next iterative-deepening pass.
 * Never reduces in check, during forced delayed promotions, or shallow PV nodes.
 */
export function shouldApplyIir(params: IirConditionParams): boolean {
  if (params.hasTtMove) return false;
  if (params.inCheck) return false;
  if (params.hasForcedDelayedPromotion) return false;
  const minDepth = params.isPV ? IIR_PV_MIN_DEPTH : IIR_MIN_DEPTH;
  return params.remainingDepth >= minDepth;
}

export const NMP_MIN_DEPTH = 3;
export const NMP_EVAL_MARGIN_CP = 60;
export const NMP_MIN_TOTAL_PIECES = 12;
export const NMP_MIN_SIDE_NON_PAWN_MAT_CP = 400;

/**
 * Disables Null Move Pruning when few pieces remain or non-pawn material is depleted
 * (classic Zugzwang risk):
 * - Total pieces on the hexboard <= NMP_MIN_TOTAL_PIECES (12), OR
 * - Side to move has <= 400 cp of non-pawn/non-halberdier material (only King + P/E + <=1 minor), OR
 * - Opponent has no non-pawn/non-halberdier pieces remaining.
 */
export function isNmpEndgameZugzwang(state: GameState): boolean {
  let totalPieces = 0;
  let stmNonPawnMat = 0;
  let oppNonPawnMat = 0;

  for (const piece of state.board.values()) {
    totalPieces++;
    if (piece.type === 'K' || piece.type === 'P' || piece.type === 'E') continue;
    const cp = PIECE_BASE_CP[piece.type];
    if (piece.color === state.turn) stmNonPawnMat += cp;
    else oppNonPawnMat += cp;
  }

  return (
    totalPieces <= NMP_MIN_TOTAL_PIECES ||
    stmNonPawnMat <= NMP_MIN_SIDE_NON_PAWN_MAT_CP ||
    oppNonPawnMat <= 0
  );
}

/**
 * Produces the Null Move state (passing the turn to the opponent).
 * - Flips `turn`
 * - Clears `enPassantField` to `'-'` (forfeits any en passant / scornful pawn target)
 * - Increments `halfmoveClock` (and `moveNumber` when Black passes)
 * - Clears `lastMove` so downstream horizon logic never inspects a stale move
 * `computeZobristKey(nullState)` automatically hashes both flipped turn and cleared en passant.
 */
export function applyNullMove(state: GameState): GameState {
  return {
    turn: opponentOf(state.turn),
    castlingStatus: state.castlingStatus,
    enPassantField: '-',
    halfmoveClock: state.halfmoveClock + 1,
    moveNumber: state.turn === 'b' ? state.moveNumber + 1 : state.moveNumber,
    board: state.board,
    history: state.history,
    lastMove: undefined,
  };
}

export interface NmpConditionParams {
  readonly allowNullMove: boolean;
  readonly isPV: boolean;
  readonly remainingDepth: number;
  readonly inCheck: boolean;
  readonly isEndgameZugzwang: boolean;
  readonly hasForcedDelayedPromotion: boolean;
  readonly beta: number;
  readonly staticEval: number;
  readonly marginCp?: number;
}

/**
 * Returns the Null Move depth reduction R (>= 2) when ALL NMP guards pass,
 * or 0 when Null Move Pruning MUST be skipped:
 *  - Consecutive null moves (`!allowNullMove`)
 *  - PV nodes (`isPV`: exact score required, not just a lower bound)
 *  - Shallow nodes (`remainingDepth < NMP_MIN_DEPTH`)
 *  - In check (zugzwang / illegal pass)
 *  - Low-piece endgame (zugzwang risk)
 *  - Forced delayed promotion pending (cannot pass in C'escacs)
 *  - Searching near mate (`|beta| >= MATE_BOUND`)
 *  - Static evaluation below `beta + margin`
 */
export function computeNullMoveReduction(params: NmpConditionParams): number {
  if (!params.allowNullMove) return 0;
  if (params.isPV) return 0;
  if (params.remainingDepth < NMP_MIN_DEPTH) return 0;
  if (params.inCheck) return 0;
  if (params.isEndgameZugzwang) return 0;
  if (params.hasForcedDelayedPromotion) return 0;
  if (Math.abs(params.beta) >= MATE_BOUND) return 0;
  const margin = params.marginCp ?? NMP_EVAL_MARGIN_CP;
  if (params.staticEval < params.beta + margin) return 0;

  return params.remainingDepth >= 6 ? 3 : 2;
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function isTimeOrBudgetExceeded(ctx: SearchContext): boolean {
  if (ctx.aborted) return true;
  if (ctx.nodesVisited >= ctx.maxNodes) {
    ctx.aborted = true;
    return true;
  }
  if ((ctx.nodesVisited & 31) === 0 && nowMs() - ctx.startMs >= ctx.timeBudgetMs) {
    ctx.aborted = true;
    return true;
  }
  return false;
}

function recordKiller(ctx: SearchContext, ply: number, notation: string): void {
  if (ply >= ctx.killers.length) return;
  const slot = ctx.killers[ply];
  if (slot[0] !== notation) {
    slot[1] = slot[0];
    slot[0] = notation;
  }
}




/**
 * Orders moves in strict non-overlapping priority bands:
 *   1. TT Hash Move:                    1,000,000
 *   2. Winning / equal / safe captures: 100,000 + MVV-LVA (selective recursive SEE only if attacker > victim & defended)
 *   3. Non-capture promotions:          90,000 + promoted piece cp
 *   4. Killer moves (ply-indexed):      80,000 / 75,000
 *   5. Quiet moves (History + O(1) incremental static delta, clamped): 0..50,000
 *   6. Losing captures (SEE < 0):       -100,000 + MVV-LVA + clamped SEE
 */
function orderPseudoMovesFast(
  state: GameState,
  candidateMoves: readonly Move[],
  ply: number,
  ttBestNotation: string | undefined,
  ctx: SearchContext
): OrderedPseudoMove[] {
  const opp = opponentOf(state.turn);
  const enemyKing = findKingHex(state, opp);
  const phaseCtx = extractFastNodePhaseContext(state);
  const killer0 = ply < ctx.killers.length ? ctx.killers[ply][0] : null;
  const killer1 = ply < ctx.killers.length ? ctx.killers[ply][1] : null;

  const entries: OrderedPseudoMove[] = new Array(candidateMoves.length);

  for (let i = 0; i < candidateMoves.length; i++) {
    const move = candidateMoves[i];
    const notation = formatCtlAnMove(move);
    let orderScore = 0;
    let isKiller = false;
    let isLosingCapture = false;

    if (ttBestNotation && notation === ttBestNotation) {
      orderScore = 1_000_000;
    } else if (move.captured) {
      // Initial MVV-LVA table score + selective full recursive SEE (only when attacker > victim & defended)
      const capEval = evaluateSelectiveCaptureSee(state, move);
      isLosingCapture = capEval.isLosing;
      const checkBonus = enemyKing && couldMoveGiveCheck(move, enemyKing) ? 500 : 0;

      if (capEval.isLosing) {
        // Demote losing captures below quiet moves; order least bad first
        orderScore =
          -100_000 + capEval.mvvLvaScore + Math.max(-20_000, capEval.seeScore) + checkBonus;
      } else {
        orderScore = 100_000 + capEval.mvvLvaScore + checkBonus;
      }
    } else if (isPromotionMove(move)) {
      const checkBonus = enemyKing && couldMoveGiveCheck(move, enemyKing) ? 500 : 0;
      const promoCp = move.promotion ? PIECE_BASE_CP[move.promotion] : 150;
      orderScore = 90_000 + promoCp + checkBonus;
    } else if (notation === killer0) {
      isKiller = true;
      orderScore = 80_000;
    } else if (notation === killer1) {
      isKiller = true;
      orderScore = 75_000;
    } else {
      const hist = ctx.history.getScore(move);
      const checkBonus = enemyKing && couldMoveGiveCheck(move, enemyKing) ? 1_800 : 0;
      const fastDelta = scoreMoveFastIncremental(state, move, phaseCtx);
      // Clamp quiet move score strictly inside [0, 50_000] to avoid crossing into Killers or Losing Captures
      orderScore = Math.max(0, Math.min(50_000, 10_000 + hist + checkBonus + fastDelta));
    }

    entries[i] = {
      move,
      notation,
      orderScore,
      isKiller,
      isLosingCapture,
    };
  }

  entries.sort((a, b) => b.orderScore - a.orderScore);
  return entries;
}

/**
 * Evaluates a horizon leaf (remainingDepth === 0) of the Alpha-Beta tree:
 *  - Terminal checkmate / C'escacs 2-1 stalemate / McCooey strict insufficient material draw
 *  - Conflicting positions (in check, delivered check, capture of defended piece,
 *    or moved piece left threatened) -> delegated strictly to `quiescenceAlphaBeta`
 *  - Quiet positions -> evaluated directly with the full expensive static evaluator
 */
function evaluateAlphaBetaHorizonLeaf(
  parentState: GameState,
  lastMove: Move | null,
  leafState: GameState,
  parentInCheck: boolean,
  alpha: number,
  beta: number,
  ply: number,
  ctx: SearchContext
): { score: number; usedQuiescence: boolean } {
  if (assessMcCooeyEndgame(leafState).isStrictInsufficientMaterial) {
    return { score: 0, usedQuiescence: false };
  }

  if (lastMove) {
    const qTarget = getQuiescenceResolutionTarget(
      parentState,
      lastMove,
      leafState,
      parentInCheck
    );
    if (qTarget.needed) {
      ctx.quiescenceLeavesTriggered++;
      const qCtx = {
        nodesVisited: 0,
        budgetRemaining: ctx.maxQNodesPerLeaf,
        maxQDepth: ctx.maxQDepth,
        maxBranch: ctx.maxQBranch,
        staticEvalWhite: ctx.staticEvalWhite,
        leafSamples: ctx.leafSamples,
      };
      const qScore = quiescenceAlphaBeta(
        leafState,
        alpha,
        beta,
        qTarget.focusHex,
        0,
        ply,
        qCtx
      );
      ctx.nodesVisited += Math.max(0, qCtx.nodesVisited - 1);
      return { score: qScore, usedQuiescence: true };
    }
  }

  // Quiet non-conflicting horizon leaf: O(1)-early-exit stalemate check + full static evaluation
  if (!hasAnyLegalMove(leafState)) {
    return { score: -500 + ply * 5, usedQuiescence: false };
  }

  ctx.quietLeavesEvaluated++;
  if (ctx.leafSamples.length < 256) {
    ctx.leafSamples.push(leafState);
  }
  const sideSign = leafState.turn === 'w' ? 1 : -1;
  return {
    score: Math.round(ctx.staticEvalWhite(leafState) * sideSign),
    usedQuiescence: false,
  };
}

/**
 * Detects whether the current position (assumed already pushed at the top of `ctx.repetitionStack`)
 * is a repetition draw:
 * - 2-fold repetition within the current search path (index >= `rootStackIdx`), OR
 * - 3-fold repetition overall across game history + search path.
 * Only walks backwards within `halfmoveClock` plies and steps by 2 (same side to move).
 */
function isSearchRepetitionHit(
  zobristKey: bigint,
  halfmoveClock: number,
  ctx: SearchContext
): boolean {
  const stack = ctx.repetitionStack;
  const len = stack.length;
  if (len < 3) return false;

  const minIdx = Math.max(0, len - 1 - Math.max(0, halfmoveClock));
  let priorMatches = 0;
  for (let i = len - 3; i >= minIdx; i -= 2) {
    if (stack[i] === zobristKey) {
      priorMatches++;
      if (i >= ctx.rootStackIdx || priorMatches >= 2) {
        return true;
      }
    }
  }
  return false;
}

function negamaxAlphaBeta(
  parentState: GameState,
  lastMove: Move | null,
  state: GameState,
  parentInCheck: boolean,
  remainingDepth: number,
  alpha: number,
  beta: number,
  ply: number,
  allowNullMove: boolean,
  ctx: SearchContext,
  nodeKey?: bigint
): SearchNodeResult {
  ctx.nodesVisited++;

  if (assessMcCooeyEndgame(state).isStrictInsufficientMaterial) {
    return { score: 0, usedQuiescence: false, hasPathDependency: false };
  }

  const zobristKey = nodeKey ?? computeZobristKey(state);
  const isDirectNullMoveNode = lastMove === null && ply > 0;

  // Path-dependent draw detection BEFORE TT probe and horizon leaf evaluation:
  // Scores from repetition or halfmoveClock >= 100 MUST NEVER read or pollute the TT.
  // Checkmate and stalemate always take priority over draw rules.
  if (ply > 0 && !isDirectNullMoveNode) {
    if (isSearchRepetitionHit(zobristKey, state.halfmoveClock, ctx)) {
      if (hasAnyLegalMove(state)) {
        ctx.repetitionDrawsDetected++;
        return { score: 0, usedQuiescence: false, hasPathDependency: true };
      }
    } else if (state.halfmoveClock >= FIFTY_MOVE_HALFCLOCK) {
      if (hasAnyLegalMove(state)) {
        ctx.halfmoveDrawsDetected++;
        return { score: 0, usedQuiescence: false, hasPathDependency: true };
      }
    }
  }

  if (remainingDepth <= 0 || isTimeOrBudgetExceeded(ctx)) {
    const leaf = evaluateAlphaBetaHorizonLeaf(
      parentState,
      lastMove,
      state,
      parentInCheck,
      alpha,
      beta,
      ply,
      ctx
    );
    return { ...leaf, hasPathDependency: false };
  }

  const isPV = beta - alpha > 1;
  const ttEntry = ctx.tt.probe(zobristKey, ply);
  const origAlpha = alpha;

  // Reuse ttEntry.bestMoveNotation on all nodes (including PV),
  // but restrict TT score cutoffs strictly to non-PV nodes so PV lines stay accurate.
  if (!isPV && ttEntry && ttEntry.depth >= remainingDepth) {
    if (ttEntry.flag === 'EXACT') {
      ctx.tt.recordCutoff();
      ctx.cutoffs++;
      return { score: ttEntry.score, usedQuiescence: false, hasPathDependency: false };
    }
    if (ttEntry.flag === 'LOWER' && ttEntry.score > alpha) {
      alpha = ttEntry.score;
    } else if (ttEntry.flag === 'UPPER' && ttEntry.score < beta) {
      beta = ttEntry.score;
    }
    if (alpha >= beta) {
      ctx.tt.recordCutoff();
      ctx.cutoffs++;
      return { score: ttEntry.score, usedQuiescence: false, hasPathDependency: false };
    }
  }

  const inCheck = isKingInCheck(state, state.turn);
  const forcedPromotions = findForcedDelayedPromotions(state);
  const hasForcedDelayedPromotion = forcedPromotions.length > 0;

  // Null Move Pruning (NMP):
  // Checked strictly before move generation/ordering, guarded cheapest-first so PV nodes,
  // check nodes, consecutive null moves, low-piece endgames, and forced delayed promotions
  // pay zero static-eval overhead.
  if (
    allowNullMove &&
    !isPV &&
    remainingDepth >= NMP_MIN_DEPTH &&
    !inCheck &&
    !hasForcedDelayedPromotion &&
    Math.abs(beta) < MATE_BOUND &&
    !isNmpEndgameZugzwang(state)
  ) {
    const sideSign = state.turn === 'w' ? 1 : -1;
    const staticEval = Math.round(ctx.staticEvalWhite(state) * sideSign);
    const nmpReduction = computeNullMoveReduction({
      allowNullMove,
      isPV,
      remainingDepth,
      inCheck,
      isEndgameZugzwang: false,
      hasForcedDelayedPromotion,
      beta,
      staticEval,
    });

    if (nmpReduction > 0) {
      ctx.nmpAttempts++;
      const nullState = applyNullMove(state);
      const nullKey = computeZobristKey(nullState);
      // Clamp nullDepth >= 1 so the opponent always has at least 1 ply to refute hanging pieces
      const nullDepth = Math.max(1, remainingDepth - 1 - nmpReduction);
      ctx.repetitionStack.push(nullKey);
      let nullRes: SearchNodeResult;
      try {
        nullRes = negamaxAlphaBeta(
          state,
          null,
          nullState,
          false,
          nullDepth,
          -beta,
          -beta + 1,
          ply + 1,
          false, // Strictly forbids two consecutive null moves
          ctx,
          nullKey
        );
      } finally {
        ctx.repetitionStack.pop();
      }
      const nullScore = -nullRes.score;
      // Do not accept a null-move cutoff if the refutation subtree depended on repetition/halfmove
      if (!ctx.aborted && !nullRes.hasPathDependency && nullScore >= beta) {
        ctx.nmpCutoffs++;
        ctx.cutoffs++;
        // Fail-hard beta return prevents unverified mate scores from propagating or poisoning TT
        return { score: beta, usedQuiescence: false, hasPathDependency: false };
      }
    }
  }

  // Internal Iterative Reductions (IIR):
  // Applied after NMP (which doesn't depend on move ordering) when no TT hash move exists.
  // `effectiveDepth` is used consistently for child searches, history updates, and TT storage
  // (never overstating searched depth), and passed to LMR via `iirApplied` to prevent double reduction.
  const iirApplied = shouldApplyIir({
    hasTtMove: Boolean(ttEntry?.bestMoveNotation),
    remainingDepth,
    isPV,
    inCheck,
    hasForcedDelayedPromotion,
  });
  const effectiveDepth = iirApplied ? remainingDepth - 1 : remainingDepth;
  if (iirApplied) {
    ctx.iirReductions++;
  }

  const pseudo = hasForcedDelayedPromotion ? forcedPromotions : generateAllPseudoMoves(state);
  const opp = opponentOf(state.turn);
  const enemyKing = findKingHex(state, opp);
  const ordered = orderPseudoMovesFast(
    state,
    pseudo,
    ply,
    ttEntry?.bestMoveNotation,
    ctx
  );

  let bestScore = -INF;
  let bestNotation: string | undefined;
  let bestUsedQuiescence = false;
  let bestHasPathDep = false;
  let anyChildHasPathDep = false;
  let legalExpanded = 0;
  const triedQuiets: Move[] = [];

  for (let i = 0; i < ordered.length; i++) {
    if (legalExpanded > 0 && isTimeOrBudgetExceeded(ctx)) break;

    const entry = ordered[i];
    const nextState = applyMoveUnchecked(state, entry.move);
    // Lazy legality check: skip cloning/check-testing moves after a beta cutoff!
    if (isKingInCheck(nextState, state.turn)) {
      continue;
    }

    legalExpanded++;
    const isQuietNonPromo = !entry.move.captured && !isPromotionMove(entry.move);
    const childKey = computeZobristKey(nextState);
    let childRes: SearchNodeResult;

    ctx.repetitionStack.push(childKey);
    try {
      if (legalExpanded === 1) {
        const res = negamaxAlphaBeta(
          state,
          entry.move,
          nextState,
          inCheck,
          effectiveDepth - 1,
          -beta,
          -alpha,
          ply + 1,
          true,
          ctx,
          childKey
        );
        childRes = {
          score: -res.score,
          usedQuiescence: res.usedQuiescence,
          hasPathDependency: res.hasPathDependency,
        };
      } else {
        // 3-Stage PVS + LMR Waterfall:
        //   2a) Reduced-depth zero-window search ONLY when R > 0
        //   2b) Full-depth zero-window search (if LMR skipped, R === 0, or LMR beat alpha)
        //   2c) Full-depth full-window re-search (automatically only on PV nodes)
        const givesCheck =
          enemyKing !== null && couldMoveGiveCheck(entry.move, enemyKing)
            ? isKingInCheck(nextState, opp)
            : false;

        const lmrBaseParams = {
          isPV,
          remainingDepth: effectiveDepth,
          legalExpanded,
          inCheck,
          givesCheck,
          isCapture: Boolean(entry.move.captured),
          isLosingCapture: entry.isLosingCapture,
          isPromotion: isPromotionMove(entry.move),
          isKiller: entry.isKiller,
          historyScore: ctx.history.getScore(entry.move),
        };
        const reduction = computeLmrReduction({
          ...lmrBaseParams,
          iirApplied,
        });
        if (iirApplied && computeLmrReduction(lmrBaseParams) > reduction) {
          ctx.lmrDampenedByIir++;
        }

        let runFullZeroWindow = true;
        let probeRes: SearchNodeResult | null = null;
        let probeScore = -INF;
        let movePathDep = false;

        if (reduction > 0) {
          ctx.lmrReductions++;
          const lmrRes = negamaxAlphaBeta(
            state,
            entry.move,
            nextState,
            inCheck,
            effectiveDepth - 1 - reduction,
            -alpha - 1,
            -alpha,
            ply + 1,
            true,
            ctx,
            childKey
          );
          probeRes = lmrRes;
          probeScore = -lmrRes.score;
          movePathDep = lmrRes.hasPathDependency;
          runFullZeroWindow = probeScore > alpha && !ctx.aborted;
          if (runFullZeroWindow) {
            ctx.lmrResearches++;
          }
        }

        if (runFullZeroWindow) {
          const nullRes = negamaxAlphaBeta(
            state,
            entry.move,
            nextState,
            inCheck,
            effectiveDepth - 1,
            -alpha - 1,
            -alpha,
            ply + 1,
            true,
            ctx,
            childKey
          );
          probeRes = nullRes;
          probeScore = -nullRes.score;
          movePathDep = movePathDep || nullRes.hasPathDependency;

          if (probeScore > alpha && probeScore < beta && !ctx.aborted) {
            const fullRes = negamaxAlphaBeta(
              state,
              entry.move,
              nextState,
              inCheck,
              effectiveDepth - 1,
              -beta,
              -alpha,
              ply + 1,
              true,
              ctx,
              childKey
            );
            childRes = {
              score: -fullRes.score,
              usedQuiescence: fullRes.usedQuiescence,
              hasPathDependency: fullRes.hasPathDependency,
            };
          } else {
            childRes = {
              score: probeScore,
              usedQuiescence: nullRes.usedQuiescence,
              hasPathDependency: movePathDep,
            };
          }
        } else {
          childRes = {
            score: probeScore,
            usedQuiescence: probeRes!.usedQuiescence,
            hasPathDependency: movePathDep,
          };
        }
      }
    } finally {
      ctx.repetitionStack.pop();
    }

    if (childRes.hasPathDependency) {
      anyChildHasPathDep = true;
    }

    if (childRes.score > bestScore) {
      bestScore = childRes.score;
      bestNotation = entry.notation;
      bestUsedQuiescence = childRes.usedQuiescence;
      bestHasPathDep = childRes.hasPathDependency;
    }

    if (childRes.score > alpha) {
      alpha = childRes.score;
    }

    if (alpha >= beta) {
      ctx.cutoffs++;
      if (isQuietNonPromo) {
        recordKiller(ctx, ply, entry.notation);
        ctx.history.recordCutoffBatch(entry.move, triedQuiets, effectiveDepth);
      }
      break;
    }

    if (isQuietNonPromo) {
      triedQuiets.push(entry.move);
    }
  }

  if (legalExpanded === 0 && !ctx.aborted) {
    const terminalScore = inCheck ? -MATE_SCORE + ply * MATE_PLY_STEP : -500 + ply * 5;
    ctx.tt.store(zobristKey, effectiveDepth, terminalScore, 'EXACT', undefined, ply);
    return {
      score: terminalScore,
      usedQuiescence: false,
      hasPathDependency: false,
    };
  }

  if (!ctx.aborted && bestScore > -INF) {
    const flag: TTFlag =
      bestScore <= origAlpha ? 'UPPER' : bestScore >= beta ? 'LOWER' : 'EXACT';
    // TT safety:
    // - LOWER bound depends only on the cutoff move (`bestHasPathDep`).
    // - EXACT and UPPER bounds depend on every evaluated sibling (`anyChildHasPathDep`).
    const isPathDependent = flag === 'LOWER' ? bestHasPathDep : anyChildHasPathDep;
    if (isPathDependent) {
      ctx.ttStoresSkippedForPathDep++;
    } else {
      ctx.tt.store(zobristKey, effectiveDepth, bestScore, flag, bestNotation, ply);
    }
    return {
      score: bestScore,
      usedQuiescence: bestUsedQuiescence,
      hasPathDependency: isPathDependent,
    };
  }

  return {
    score: bestScore,
    usedQuiescence: bestUsedQuiescence,
    hasPathDependency: anyChildHasPathDep,
  };
}

/**
 * Runs Iterative Deepening Alpha-Beta Search on all legal root moves of `rootState`.
 * - Move ordering inside interior nodes uses O(1) incremental simplified static evaluation
 *   (`scoreMoveFastIncremental` + MVV-LVA/TT/Killers) without costly mobility/pin/attack-map scans.
 * - Quiescence Search is invoked ONLY at conflicting Alpha-Beta horizon leaves
 *   (check, defended capture, or moved piece left threatened).
 * - Quiet horizon leaves use the full static evaluation.
 */
export async function searchAlphaBetaWithQuiescence(
  rootState: GameState,
  evaluator: IBatchEvaluator,
  options?: AlphaBetaSearchOptions
): Promise<AlphaBetaSearchResult> {
  const startMs = nowMs();
  const maxDepth = Math.max(1, options?.maxDepth ?? 3);
  const timeBudgetMs = options?.timeBudgetMs ?? 900;
  const maxNodes = options?.maxNodes ?? 20_000;
  const maxQDepth = options?.maxQDepth ?? 4;
  const maxQBranch = options?.maxQBranch ?? 4;
  const maxQNodesPerLeaf = options?.maxQNodesPerLeaf ?? 20;

  const tt = options?.tt ?? new TranspositionTable();
  tt.beginSearch(evaluator.weightsVersion);

  const history = options?.history ?? new HistoryTable();
  if (options?.history) {
    history.age();
  }

  const legalMoves = generateAllLegalMoves(rootState);
  if (legalMoves.length === 0) {
    const ttStats = tt.getStats();
    return {
      rankedMoves: [],
      completedDepth: 0,
      nodesVisited: 0,
      quiescenceLeavesTriggered: 0,
      quietLeavesEvaluated: 0,
      ttHits: ttStats.hits,
      ttStores: ttStats.stores,
      ttCollisions: ttStats.collisions,
      ttFillPermille: ttStats.fillPermille,
      ttGeneration: ttStats.generation,
      ttStoresSkippedForPathDep: 0,
      repetitionDrawsDetected: 0,
      halfmoveDrawsDetected: 0,
      lmrReductions: 0,
      lmrResearches: 0,
      iirReductions: 0,
      lmrDampenedByIir: 0,
      nmpAttempts: 0,
      nmpCutoffs: 0,
      cutoffs: 0,
      elapsedMs: 0,
    };
  }

  const rootKey = computeZobristKey(rootState);
  const repetitionStack: bigint[] = options?.positionHistoryKeys?.length
    ? [...options.positionHistoryKeys]
    : [rootKey];
  if (repetitionStack[repetitionStack.length - 1] !== rootKey) {
    repetitionStack.push(rootKey);
  }
  const rootStackIdx = repetitionStack.length - 1;

  const staticEvalWhite: (s: GameState) => number = evaluator.evaluateSingleSync
    ? (s) => evaluator.evaluateSingleSync!(s)
    : (s) => evaluatePositionFastForOrdering(s);

  const ctx: SearchContext = {
    startMs,
    timeBudgetMs,
    maxNodes,
    maxQDepth,
    maxQBranch,
    maxQNodesPerLeaf,
    staticEvalWhite,
    tt,
    killers: Array.from({ length: maxDepth + 8 }, () => [null, null]),
    history,
    repetitionStack,
    rootStackIdx,
    leafSamples: [],
    nodesVisited: 0,
    quiescenceLeavesTriggered: 0,
    quietLeavesEvaluated: 0,
    ttStoresSkippedForPathDep: 0,
    repetitionDrawsDetected: 0,
    halfmoveDrawsDetected: 0,
    lmrReductions: 0,
    lmrResearches: 0,
    iirReductions: 0,
    lmrDampenedByIir: 0,
    nmpAttempts: 0,
    nmpCutoffs: 0,
    cutoffs: 0,
    aborted: false,
  };

  const rootInCheck = isKingInCheck(rootState, rootState.turn);
  const rootTtEntry = tt.probe(rootKey, 0);
  const orderedPseudoRoot = orderPseudoMovesFast(
    rootState,
    legalMoves,
    0,
    rootTtEntry?.bestMoveNotation,
    ctx
  );
  let orderedRoot: OrderedRootMove[] = orderedPseudoRoot.map((o) => ({
    move: o.move,
    notation: o.notation,
    nextState: applyMoveUnchecked(rootState, o.move),
    orderScore: o.orderScore,
  }));

  let latestCompletedCandidates: CandidateMoveScore[] = [];
  let completedDepth = 0;
  const prevScoreByNotation = new Map<string, number>();

  for (let depth = 1; depth <= maxDepth; depth++) {
    ctx.aborted = false;
    let alpha = -INF;
    const beta = INF;
    const iterationResults: CandidateMoveScore[] = [];
    let iterationComplete = true;
    let iterationHasPathDep = false;
    let bestSoFarIdx = -1;

    for (let i = 0; i < orderedRoot.length; i++) {
      if (depth > 1 && isTimeOrBudgetExceeded(ctx)) {
        iterationComplete = false;
        break;
      }

      const entry = orderedRoot[i];
      const childKey = computeZobristKey(entry.nextState);
      let score: number;
      let usedQuiescence: boolean;
      let raisedAlpha = false;
      let moveHasPathDep = false;

      ctx.repetitionStack.push(childKey);
      try {
        if (depth === 1) {
          // Depth 1 evaluates every root move with full [-INF, INF] window for exact baseline scores
          const res = negamaxAlphaBeta(
            rootState,
            entry.move,
            entry.nextState,
            rootInCheck,
            0,
            -INF,
            INF,
            1,
            true,
            ctx,
            childKey
          );
          score = -res.score;
          usedQuiescence = res.usedQuiescence;
          moveHasPathDep = res.hasPathDependency;
          raisedAlpha = score > alpha;
        } else if (i === 0) {
          const res = negamaxAlphaBeta(
            rootState,
            entry.move,
            entry.nextState,
            rootInCheck,
            depth - 1,
            -beta,
            -alpha,
            1,
            true,
            ctx,
            childKey
          );
          score = -res.score;
          usedQuiescence = res.usedQuiescence;
          moveHasPathDep = res.hasPathDependency;
          raisedAlpha = score > alpha;
        } else {
          const probe = negamaxAlphaBeta(
            rootState,
            entry.move,
            entry.nextState,
            rootInCheck,
            depth - 1,
            -alpha - 1,
            -alpha,
            1,
            true,
            ctx,
            childKey
          );
          const probeScore = -probe.score;
          moveHasPathDep = probe.hasPathDependency;
          if (probeScore > alpha && !ctx.aborted) {
            const full = negamaxAlphaBeta(
              rootState,
              entry.move,
              entry.nextState,
              rootInCheck,
              depth - 1,
              -beta,
              -alpha,
              1,
              true,
              ctx,
              childKey
            );
            score = -full.score;
            usedQuiescence = full.usedQuiescence;
            moveHasPathDep = full.hasPathDependency;
            raisedAlpha = score > alpha;
          } else {
            // Move failed low against current alpha: tighten upper bound so newly found blunders
            // never stay masked behind a stale higher prior-depth score.
            const prev = prevScoreByNotation.get(entry.notation);
            const upperBound = Math.min(probeScore, alpha - 1);
            score = prev !== undefined ? Math.min(prev, upperBound) : upperBound;
            usedQuiescence = probe.usedQuiescence;
          }
        }
      } finally {
        ctx.repetitionStack.pop();
      }

      if (moveHasPathDep) {
        iterationHasPathDep = true;
      }

      if (ctx.aborted && depth > 1) {
        iterationComplete = false;
        break;
      }

      if (raisedAlpha) {
        alpha = score;
        bestSoFarIdx = iterationResults.length;
      }

      iterationResults.push({
        move: entry.move,
        notation: entry.notation,
        scoreCentipawns: Math.round(score),
        resolvedViaQuiescence: usedQuiescence,
        searchDepth: depth,
      });
    }

    if (iterationComplete && iterationResults.length === orderedRoot.length) {
      const pvNotation = bestSoFarIdx >= 0 ? iterationResults[bestSoFarIdx].notation : null;
      iterationResults.sort((a, b) => {
        if (b.scoreCentipawns !== a.scoreCentipawns) {
          return b.scoreCentipawns - a.scoreCentipawns;
        }
        if (pvNotation) {
          if (a.notation === pvNotation) return -1;
          if (b.notation === pvNotation) return 1;
        }
        return 0;
      });
      latestCompletedCandidates = iterationResults;
      completedDepth = depth;

      if (iterationResults.length > 0) {
        if (iterationHasPathDep) {
          ctx.ttStoresSkippedForPathDep++;
        } else {
          tt.store(
            rootKey,
            depth,
            iterationResults[0].scoreCentipawns,
            'EXACT',
            pvNotation ?? iterationResults[0].notation,
            0
          );
        }
      }

      prevScoreByNotation.clear();
      for (const r of iterationResults) {
        prevScoreByNotation.set(r.notation, r.scoreCentipawns);
      }

      orderedRoot = [...orderedRoot].sort((a, b) => {
        const diff =
          (prevScoreByNotation.get(b.notation) ?? -INF) -
          (prevScoreByNotation.get(a.notation) ?? -INF);
        if (diff !== 0) return diff;
        if (pvNotation) {
          if (a.notation === pvNotation) return -1;
          if (b.notation === pvNotation) return 1;
        }
        return 0;
      });
    } else {
      break;
    }

    if (nowMs() - startMs >= timeBudgetMs * 0.65) {
      break;
    }
  }

  // Dispatch sampled PV/frontier leaves in a single SoA batch when running with CUDA or custom async evaluator
  if (
    ctx.leafSamples.length > 0 &&
    (evaluator.backendName.includes('CUDA') || !evaluator.evaluateSingleSync)
  ) {
    await evaluator.evaluateBatch(ctx.leafSamples);
  }

  const ttStats = tt.getStats();

  return {
    rankedMoves: latestCompletedCandidates,
    completedDepth,
    nodesVisited: ctx.nodesVisited,
    quiescenceLeavesTriggered: ctx.quiescenceLeavesTriggered,
    quietLeavesEvaluated: ctx.quietLeavesEvaluated,
    ttHits: ttStats.hits,
    ttStores: ttStats.stores,
    ttCollisions: ttStats.collisions,
    ttFillPermille: ttStats.fillPermille,
    ttGeneration: ttStats.generation,
    ttStoresSkippedForPathDep: ctx.ttStoresSkippedForPathDep,
    repetitionDrawsDetected: ctx.repetitionDrawsDetected,
    halfmoveDrawsDetected: ctx.halfmoveDrawsDetected,
    lmrReductions: ctx.lmrReductions,
    lmrResearches: ctx.lmrResearches,
    iirReductions: ctx.iirReductions,
    lmrDampenedByIir: ctx.lmrDampenedByIir,
    nmpAttempts: ctx.nmpAttempts,
    nmpCutoffs: ctx.nmpCutoffs,
    cutoffs: ctx.cutoffs,
    elapsedMs: Math.round(nowMs() - startMs),
  };
}
