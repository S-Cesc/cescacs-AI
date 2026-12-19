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
  isHexAttackedBy,
  isKingInCheck,
} from '../core/ruleEngine';
import { computeZobristKey, formatZobristHex } from '../core/zobrist';
import { CandidateMoveScore, IBatchEvaluator } from './ports';
import {
  couldMoveGiveCheck,
  needsQuiescenceResolution,
  quiescenceAlphaBeta,
} from './quiescenceSearch';

export interface AlphaBetaSearchOptions {
  readonly maxDepth?: number;
  readonly timeBudgetMs?: number;
  readonly maxNodes?: number;
  readonly maxQDepth?: number;
  readonly maxQBranch?: number;
  readonly maxQNodesPerLeaf?: number;
}

export interface AlphaBetaSearchResult {
  readonly rankedMoves: CandidateMoveScore[];
  readonly completedDepth: number;
  readonly nodesVisited: number;
  readonly quiescenceLeavesTriggered: number;
  readonly quietLeavesEvaluated: number;
  readonly ttHits: number;
  readonly cutoffs: number;
  readonly elapsedMs: number;
}

type TTFlag = 'EXACT' | 'LOWER' | 'UPPER';

interface TTEntry {
  readonly depth: number;
  readonly score: number;
  readonly flag: TTFlag;
  readonly bestMoveNotation?: string;
}

interface OrderedPseudoMove {
  readonly move: Move;
  readonly notation: string;
  readonly orderScore: number;
}

interface OrderedRootMove {
  readonly move: Move;
  readonly notation: string;
  readonly nextState: GameState;
  readonly orderScore: number;
}

interface SearchContext {
  readonly startMs: number;
  readonly timeBudgetMs: number;
  readonly maxNodes: number;
  readonly maxQDepth: number;
  readonly maxQBranch: number;
  readonly maxQNodesPerLeaf: number;
  readonly staticEvalWhite: (state: GameState) => number;
  readonly tt: Map<string, TTEntry>;
  readonly killers: [string | null, string | null][];
  readonly history: Map<string, number>;
  readonly leafSamples: GameState[];
  nodesVisited: number;
  quiescenceLeavesTriggered: number;
  quietLeavesEvaluated: number;
  ttHits: number;
  cutoffs: number;
  aborted: boolean;
}

const INF = 1_000_000;
const MATE_SCORE = 20_000;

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

function recordHistory(ctx: SearchContext, notation: string, depth: number): void {
  const prev = ctx.history.get(notation) ?? 0;
  ctx.history.set(notation, Math.min(3000, prev + depth * depth * 12));
}

function generatePseudoMovesOrForced(state: GameState): Move[] {
  const forced = findForcedDelayedPromotions(state);
  if (forced.length > 0) return forced;
  return generateAllPseudoMoves(state);
}

/**
 * Orders moves in O(1) per move (zero board Map cloning during interior ordering!)
 * combining TT best move, MVV-LVA + single-hex destination check, check geometry,
 * Killer/History, and `scoreMoveFastIncremental` (material, phase center, opening discipline,
 * local pawn/elephant links, court safety).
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
    let priority = 0;

    if (ttBestNotation && notation === ttBestNotation) {
      priority += 200_000;
    } else {
      if (move.captured) {
        const capVal = PIECE_BASE_CP[move.captured.type];
        const moverVal = PIECE_BASE_CP[move.piece.type];
        priority += 8_000 + capVal * 4 - moverVal;
        if (capVal < moverVal && isHexAttackedBy(state, move.to, opp)) {
          priority -= 8_500 + (moverVal - capVal);
        }
      }

      if (move.promotion) {
        priority += 7_000 + PIECE_BASE_CP[move.promotion] * 2;
      }

      if (enemyKing && couldMoveGiveCheck(move, enemyKing)) {
        priority += 1_800;
      }

      if (!move.captured) {
        if (notation === killer0) priority += 4_500;
        else if (notation === killer1) priority += 3_500;
        const hist = ctx.history.get(notation);
        if (hist) priority += hist;
      }
    }

    const fastDelta = scoreMoveFastIncremental(state, move, phaseCtx);
    entries[i] = {
      move,
      notation,
      orderScore: priority + fastDelta,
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
  lastMove: Move,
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

  if (needsQuiescenceResolution(parentState, lastMove, leafState, parentInCheck)) {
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
      lastMove.to,
      0,
      ply,
      qCtx
    );
    ctx.nodesVisited += Math.max(0, qCtx.nodesVisited - 1);
    return { score: qScore, usedQuiescence: true };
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

function negamaxAlphaBeta(
  parentState: GameState,
  lastMove: Move,
  state: GameState,
  parentInCheck: boolean,
  remainingDepth: number,
  alpha: number,
  beta: number,
  ply: number,
  ctx: SearchContext
): { score: number; usedQuiescence: boolean } {
  ctx.nodesVisited++;

  if (assessMcCooeyEndgame(state).isStrictInsufficientMaterial) {
    return { score: 0, usedQuiescence: false };
  }

  if (remainingDepth <= 0 || isTimeOrBudgetExceeded(ctx)) {
    return evaluateAlphaBetaHorizonLeaf(
      parentState,
      lastMove,
      state,
      parentInCheck,
      alpha,
      beta,
      ply,
      ctx
    );
  }

  const zobristHex = formatZobristHex(computeZobristKey(state));
  const ttEntry = ctx.tt.get(zobristHex);
  const origAlpha = alpha;

  if (ttEntry && ttEntry.depth >= remainingDepth) {
    ctx.ttHits++;
    if (ttEntry.flag === 'EXACT') {
      return { score: ttEntry.score, usedQuiescence: false };
    }
    if (ttEntry.flag === 'LOWER' && ttEntry.score > alpha) {
      alpha = ttEntry.score;
    } else if (ttEntry.flag === 'UPPER' && ttEntry.score < beta) {
      beta = ttEntry.score;
    }
    if (alpha >= beta) {
      ctx.cutoffs++;
      return { score: ttEntry.score, usedQuiescence: false };
    }
  }

  const pseudo = generatePseudoMovesOrForced(state);
  const inCheck = isKingInCheck(state, state.turn);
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
  let legalExpanded = 0;

  for (let i = 0; i < ordered.length; i++) {
    if (legalExpanded > 0 && isTimeOrBudgetExceeded(ctx)) break;

    const entry = ordered[i];
    const nextState = applyMoveUnchecked(state, entry.move);
    // Lazy legality check: skip cloning/check-testing moves after a beta cutoff!
    if (isKingInCheck(nextState, state.turn)) {
      continue;
    }

    legalExpanded++;
    let childRes: { score: number; usedQuiescence: boolean };

    if (legalExpanded === 1) {
      const res = negamaxAlphaBeta(
        state,
        entry.move,
        nextState,
        inCheck,
        remainingDepth - 1,
        -beta,
        -alpha,
        ply + 1,
        ctx
      );
      childRes = { score: -res.score, usedQuiescence: res.usedQuiescence };
    } else {
      // Principal Variation Search (PVS)
      const nullRes = negamaxAlphaBeta(
        state,
        entry.move,
        nextState,
        inCheck,
        remainingDepth - 1,
        -alpha - 1,
        -alpha,
        ply + 1,
        ctx
      );
      const probeScore = -nullRes.score;
      if (probeScore > alpha && probeScore < beta && !ctx.aborted) {
        const fullRes = negamaxAlphaBeta(
          state,
          entry.move,
          nextState,
          inCheck,
          remainingDepth - 1,
          -beta,
          -alpha,
          ply + 1,
          ctx
        );
        childRes = { score: -fullRes.score, usedQuiescence: fullRes.usedQuiescence };
      } else {
        childRes = { score: probeScore, usedQuiescence: nullRes.usedQuiescence };
      }
    }

    if (childRes.score > bestScore) {
      bestScore = childRes.score;
      bestNotation = entry.notation;
      bestUsedQuiescence = childRes.usedQuiescence;
    }

    if (childRes.score > alpha) {
      alpha = childRes.score;
    }

    if (alpha >= beta) {
      ctx.cutoffs++;
      if (!entry.move.captured) {
        recordKiller(ctx, ply, entry.notation);
        recordHistory(ctx, entry.notation, remainingDepth);
      }
      break;
    }
  }

  if (legalExpanded === 0 && !ctx.aborted) {
    return {
      score: inCheck ? -MATE_SCORE + ply * 10 : -500 + ply * 5,
      usedQuiescence: false,
    };
  }

  if (!ctx.aborted && bestScore > -INF) {
    const flag: TTFlag =
      bestScore <= origAlpha ? 'UPPER' : bestScore >= beta ? 'LOWER' : 'EXACT';
    ctx.tt.set(zobristHex, {
      depth: remainingDepth,
      score: bestScore,
      flag,
      bestMoveNotation: bestNotation,
    });
  }

  return { score: bestScore, usedQuiescence: bestUsedQuiescence };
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

  const legalMoves = generateAllLegalMoves(rootState);
  if (legalMoves.length === 0) {
    return {
      rankedMoves: [],
      completedDepth: 0,
      nodesVisited: 0,
      quiescenceLeavesTriggered: 0,
      quietLeavesEvaluated: 0,
      ttHits: 0,
      cutoffs: 0,
      elapsedMs: 0,
    };
  }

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
    tt: new Map<string, TTEntry>(),
    killers: Array.from({ length: maxDepth + 8 }, () => [null, null]),
    history: new Map<string, number>(),
    leafSamples: [],
    nodesVisited: 0,
    quiescenceLeavesTriggered: 0,
    quietLeavesEvaluated: 0,
    ttHits: 0,
    cutoffs: 0,
    aborted: false,
  };

  const rootInCheck = isKingInCheck(rootState, rootState.turn);
  const orderedPseudoRoot = orderPseudoMovesFast(rootState, legalMoves, 0, undefined, ctx);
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
    let bestSoFarIdx = -1;

    for (let i = 0; i < orderedRoot.length; i++) {
      if (depth > 1 && isTimeOrBudgetExceeded(ctx)) {
        iterationComplete = false;
        break;
      }

      const entry = orderedRoot[i];
      let score: number;
      let usedQuiescence: boolean;
      let raisedAlpha = false;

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
          ctx
        );
        score = -res.score;
        usedQuiescence = res.usedQuiescence;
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
          ctx
        );
        score = -res.score;
        usedQuiescence = res.usedQuiescence;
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
          ctx
        );
        const probeScore = -probe.score;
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
            ctx
          );
          score = -full.score;
          usedQuiescence = full.usedQuiescence;
          raisedAlpha = score > alpha;
        } else {
          // Move failed low against current alpha: preserve accurate prior-depth estimate below alpha
          const prev = prevScoreByNotation.get(entry.notation);
          score = prev !== undefined ? Math.min(prev, alpha - 1) : Math.min(probeScore, alpha - 1);
          usedQuiescence = probe.usedQuiescence;
        }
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

  return {
    rankedMoves: latestCompletedCandidates,
    completedDepth,
    nodesVisited: ctx.nodesVisited,
    quiescenceLeavesTriggered: ctx.quiescenceLeavesTriggered,
    quietLeavesEvaluated: ctx.quietLeavesEvaluated,
    ttHits: ctx.ttHits,
    cutoffs: ctx.cutoffs,
    elapsedMs: Math.round(nowMs() - startMs),
  };
}
