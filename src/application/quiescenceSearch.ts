import { GameState, Move, opponentOf } from '../core/gameState';
import { PIECE_BASE_CP, getLowestAttackerValue } from '../core/heuristicFeatures';
import { HexCoord, hexEqual } from '../core/hexCoords';
import { formatCtlAnMove } from '../core/notation';
import {
  applyMoveUnchecked,
  findKingHex,
  generateAllLegalMoves,
  isHexAttackedBy,
  isKingInCheck,
} from '../core/ruleEngine';
import { assessMcCooeyEndgame } from '../core/endgameKnowledge';
import { CandidateMoveScore, IBatchEvaluator } from './ports';

interface QNode {
  readonly turn: 'w' | 'b';
  readonly terminalScore?: number; // Defined for immediate checkmate/stalemate
  readonly standPatLeafIdx?: number; // Omitted when inCheck and evasions are expanded (no stand-pat in check)
  readonly children: readonly QNode[];
}

interface TacticalEntry {
  readonly move: Move;
  readonly precomputedNext?: GameState;
  readonly givesCheck: boolean;
}

export interface QuiescenceMoveEvaluationRequest {
  readonly rootState: GameState;
  readonly moves: readonly Move[];
}

function isOnOrthogonalRay(a: HexCoord, b: HexCoord): boolean {
  const dq = b.q - a.q;
  const dl = b.line - a.line;
  return (dq === 0 && dl !== 0) || (dq !== 0 && Math.abs(dq) === Math.abs(dl));
}

function isOnDiagonalRay(a: HexCoord, b: HexCoord): boolean {
  const dq = b.q - a.q;
  const dl = b.line - a.line;
  return (dl === 0 && dq !== 0) || (dq !== 0 && Math.abs(dl) === 3 * Math.abs(dq));
}

function isKnightJump(a: HexCoord, b: HexCoord): boolean {
  const adq = Math.abs(b.q - a.q);
  const adl = Math.abs(b.line - a.line);
  return (adq === 1 && adl === 5) || (adq === 2 && adl === 4) || (adq === 3 && adl === 1);
}

export function couldMoveGiveCheck(move: Move, enemyKing: HexCoord): boolean {
  const movedType = move.promotion ?? move.piece.type;
  const dq = enemyKing.q - move.to.q;
  const dl = enemyKing.line - move.to.line;
  const dir = move.piece.color === 'w' ? 1 : -1;

  let directPossible = false;
  switch (movedType) {
    case 'P':
      directPossible = dl === 3 * dir && Math.abs(dq) === 1;
      break;
    case 'E':
      directPossible =
        (dq === 0 && (dl === 2 * dir || dl === 4 * dir)) ||
        (Math.abs(dq) === 1 && Math.abs(dl) === 3);
      break;
    case 'J':
      directPossible = isOnDiagonalRay(move.to, enemyKing);
      break;
    case 'N':
      directPossible = isKnightJump(move.to, enemyKing);
      break;
    case 'G':
      directPossible = isOnDiagonalRay(move.to, enemyKing) || isKnightJump(move.to, enemyKing);
      break;
    case 'R':
      directPossible = isOnOrthogonalRay(move.to, enemyKing);
      break;
    case 'V':
      directPossible = isOnOrthogonalRay(move.to, enemyKing) || isKnightJump(move.to, enemyKing);
      break;
    case 'D':
      directPossible = isOnOrthogonalRay(move.to, enemyKing) || isOnDiagonalRay(move.to, enemyKing);
      break;
    case 'K':
      directPossible = false;
      break;
  }

  if (directPossible) return true;
  // Potential discovered check along one of the 12 rays from enemyKing
  return isOnOrthogonalRay(move.from, enemyKing) || isOnDiagonalRay(move.from, enemyKing);
}

export function isDefendedCaptureMove(state: GameState, move: Move): boolean {
  if (!move.captured || move.captured.type === 'K') return false;
  const defenderColor = opponentOf(move.piece.color);
  if (move.capturedHex && isHexAttackedBy(state, move.capturedHex, defenderColor)) {
    return true;
  }
  return isHexAttackedBy(state, move.to, defenderColor);
}

/**
 * Triggers Quiescence Search whenever:
 * 1) The root side is currently in check (all evasions resolve follow-up checks/captures), OR
 * 2) The move delivers check (threat to the enemy King) — resolving checkmates & evasions, OR
 * 3) A capture hits a defended/attacked hex, OR
 * 4) A quiet move walks onto an opponent-attacked hex where the moved piece is undefended.
 */
export function needsQuiescenceResolution(
  rootState: GameState,
  move: Move,
  nextState: GameState,
  rootInCheck = isKingInCheck(rootState, rootState.turn)
): boolean {
  if (move.captured?.type === 'K') return false;
  if (rootInCheck) return true;
  if (isKingInCheck(nextState, nextState.turn)) return true;
  if (isDefendedCaptureMove(rootState, move)) return true;
  const opp = opponentOf(move.piece.color);
  if (!isHexAttackedBy(nextState, move.to, opp)) return false;
  if (move.captured) return true;
  if (!isHexAttackedBy(nextState, move.to, move.piece.color)) return true;
  // Even if defended, trigger Q-search if lowest attacker is strictly lower value than moved piece
  return getLowestAttackerValue(nextState, move.to, opp) < PIECE_BASE_CP[move.piece.type];
}

function scoreTacticalEntry(entry: TacticalEntry, focusHex: HexCoord): number {
  const m = entry.move;
  const focusBonus = hexEqual(m.to, focusHex) ? 5000 : 0;
  const capScore = m.captured ? PIECE_BASE_CP[m.captured.type] : 0;
  const promoScore = m.promotion ? PIECE_BASE_CP[m.promotion] : 0;
  const checkBonus = entry.givesCheck ? 250 : 0;
  const moverCost = PIECE_BASE_CP[m.piece.type] * 0.1;
  return focusBonus + capScore + promoScore + checkBonus - moverCost;
}

export function orderInCheckEvasions(
  state: GameState,
  legal: readonly Move[],
  focusHex: HexCoord,
  maxEvasions: number
): TacticalEntry[] {
  const opp = opponentOf(state.turn);
  const enemyKing = findKingHex(state, opp);

  const scored = legal.map((m) => {
    const next = applyMoveUnchecked(state, m);
    const givesCheck =
      enemyKing && couldMoveGiveCheck(m, enemyKing) ? isKingInCheck(next, opp) : false;

    const focusBonus = hexEqual(m.to, focusHex) ? 5000 : 0;
    const capScore = m.captured ? PIECE_BASE_CP[m.captured.type] : 0;
    const moverCost = m.piece.type === 'K' ? 0 : PIECE_BASE_CP[m.piece.type];
    const isAttackedAfter = isHexAttackedBy(next, m.to, opp);
    const isDefendedAfter =
      m.piece.type === 'K' ? true : isHexAttackedBy(next, m.to, state.turn);

    // Penalize hanging a non-King piece onto an attacked hex; reward safe King escapes & safe blocks
    const safetyBonus = isAttackedAfter
      ? isDefendedAfter
        ? -moverCost * 0.25
        : -moverCost
      : m.piece.type === 'K'
        ? 300
        : 200;
    const promoScore = m.promotion ? PIECE_BASE_CP[m.promotion] : 0;
    const checkBonus = givesCheck ? 250 : 0;

    return {
      entry: { move: m, precomputedNext: next, givesCheck } as TacticalEntry,
      sortScore: focusBonus + capScore + promoScore + checkBonus + safetyBonus,
    };
  });

  scored.sort((a, b) => b.sortScore - a.sortScore);
  return scored.slice(0, maxEvasions).map((s) => s.entry);
}

export function orderTacticalMoves(
  state: GameState,
  moves: readonly Move[],
  focusHex: HexCoord,
  depth: number,
  maxBranch: number
): TacticalEntry[] {
  const opp = opponentOf(state.turn);
  const enemyKing = depth <= 1 ? findKingHex(state, opp) : null;
  const tactical: TacticalEntry[] = [];

  for (const m of moves) {
    const isCapture = Boolean(m.captured);
    const isPromo = m.promotion !== undefined;
    let isGoodTactical = isPromo;

    if (isCapture) {
      if (hexEqual(m.to, focusHex) || depth === 0) {
        isGoodTactical = true;
      } else {
        const capVal = PIECE_BASE_CP[m.captured!.type];
        const moverVal = PIECE_BASE_CP[m.piece.type];
        isGoodTactical = capVal >= moverVal || !isHexAttackedBy(state, m.to, opp);
      }
    }

    let precomputedNext: GameState | undefined;
    let givesCheck = false;
    if (enemyKing && couldMoveGiveCheck(m, enemyKing)) {
      precomputedNext = applyMoveUnchecked(state, m);
      givesCheck = isKingInCheck(precomputedNext, opp);
      if (givesCheck) {
        isGoodTactical = true;
      }
    }

    if (isGoodTactical) {
      tactical.push({ move: m, precomputedNext, givesCheck });
    }
  }

  tactical.sort((a, b) => scoreTacticalEntry(b, focusHex) - scoreTacticalEntry(a, focusHex));
  return tactical.slice(0, maxBranch);
}

function buildQuiescenceTree(
  state: GameState,
  focusHex: HexCoord,
  depth: number,
  maxDepth: number,
  maxBranch: number,
  leafStates: GameState[],
  moveNodeBudget: { remaining: number }
): QNode {
  if (assessMcCooeyEndgame(state).isStrictInsufficientMaterial) {
    return { turn: state.turn, terminalScore: 0, children: [] };
  }

  const legal = generateAllLegalMoves(state);
  const inCheck = isKingInCheck(state, state.turn);

  if (legal.length === 0) {
    const terminalScore = inCheck
      ? (state.turn === 'w' ? -20000 + depth * 10 : 20000 - depth * 10)
      : state.turn === 'w'
        ? -500 + depth * 5
        : 500 - depth * 5;
    return { turn: state.turn, terminalScore, children: [] };
  }

  // Allow +1 check extension when inCheck so forced check evasions resolve cleanly
  const effectiveMaxDepth = inCheck ? maxDepth + 1 : maxDepth;
  const budgetExhausted = depth > 0 && moveNodeBudget.remaining <= 0;

  if (depth >= effectiveMaxDepth || budgetExhausted) {
    const standPatLeafIdx = leafStates.length;
    leafStates.push(state);
    return { turn: state.turn, standPatLeafIdx, children: [] };
  }

  // Critical chess rule: when in check, stand-pat is illegal; expand legal evasions instead.
  if (inCheck) {
    const maxEvasions = depth === 0 ? Math.max(maxBranch + 4, 8) : Math.max(maxBranch + 2, 6);
    const evasions = orderInCheckEvasions(state, legal, focusHex, maxEvasions);
    const children: QNode[] = [];
    for (const entry of evasions) {
      if (depth > 0 && moveNodeBudget.remaining <= 0) break;
      moveNodeBudget.remaining--;
      const next = entry.precomputedNext ?? applyMoveUnchecked(state, entry.move);
      children.push(
        buildQuiescenceTree(
          next,
          entry.move.to,
          depth + 1,
          maxDepth,
          Math.max(2, maxBranch - 1),
          leafStates,
          moveNodeBudget
        )
      );
    }

    if (children.length === 0) {
      const standPatLeafIdx = leafStates.length;
      leafStates.push(state);
      return { turn: state.turn, standPatLeafIdx, children: [] };
    }

    return { turn: state.turn, children };
  }

  const standPatLeafIdx = leafStates.length;
  leafStates.push(state);

  const tacticalEntries = orderTacticalMoves(state, legal, focusHex, depth, maxBranch);
  if (tacticalEntries.length === 0) {
    return { turn: state.turn, standPatLeafIdx, children: [] };
  }

  const children: QNode[] = [];
  for (const entry of tacticalEntries) {
    if (depth > 0 && moveNodeBudget.remaining <= 0) break;
    moveNodeBudget.remaining--;
    const next = entry.precomputedNext ?? applyMoveUnchecked(state, entry.move);
    children.push(
      buildQuiescenceTree(
        next,
        entry.move.to,
        depth + 1,
        maxDepth,
        Math.max(2, maxBranch - 1),
        leafStates,
        moveNodeBudget
      )
    );
  }

  return { turn: state.turn, standPatLeafIdx, children };
}

function resolveQuiescenceNode(node: QNode, leafScores: readonly number[]): number {
  if (node.terminalScore !== undefined) {
    return node.terminalScore;
  }

  const hasStandPat = node.standPatLeafIdx !== undefined;
  const standPat = hasStandPat ? leafScores[node.standPatLeafIdx!] : 0;

  if (node.children.length === 0) {
    return standPat;
  }

  if (node.turn === 'w') {
    let best = hasStandPat ? standPat : -Infinity;
    for (const child of node.children) {
      const val = resolveQuiescenceNode(child, leafScores);
      if (val > best) best = val;
    }
    return best;
  } else {
    let best = hasStandPat ? standPat : Infinity;
    for (const child of node.children) {
      const val = resolveQuiescenceNode(child, leafScores);
      if (val < best) best = val;
    }
    return best;
  }
}

/**
 * Evaluates multiple move sets simultaneously in ONE batched IBatchEvaluator call:
 * - Quiet moves onto safe hexes and undefended non-checking captures use direct static evaluation.
 * - Checks (both delivered and faced), captures of defended pieces, and undefended hanging moves
 *   are resolved via a per-move budgeted Quiescence Search tree where stand-pat is forbidden in check.
 */
export async function evaluateMoveSetsWithQuiescence(
  requests: readonly QuiescenceMoveEvaluationRequest[],
  evaluator: IBatchEvaluator,
  options?: { maxQDepth?: number; maxBranch?: number; maxNodesPerMove?: number }
): Promise<CandidateMoveScore[][]> {
  const maxQDepth = options?.maxQDepth ?? 4;
  const maxBranch = options?.maxBranch ?? 4;
  const maxNodesPerMove = options?.maxNodesPerMove ?? 24;

  const leafStates: GameState[] = [];

  type MoveEntry =
    | { kind: 'direct'; move: Move; leafIdx: number }
    | { kind: 'qsearch'; move: Move; tree: QNode };

  const requestPlans: MoveEntry[][] = requests.map(({ rootState, moves }) => {
    const rootInCheck = isKingInCheck(rootState, rootState.turn);
    return moves.map((move) => {
      const nextState = applyMoveUnchecked(rootState, move);
      if (!needsQuiescenceResolution(rootState, move, nextState, rootInCheck)) {
        const leafIdx = leafStates.length;
        leafStates.push(nextState);
        return { kind: 'direct', move, leafIdx };
      }

      const tree = buildQuiescenceTree(
        nextState,
        move.to,
        0,
        maxQDepth,
        maxBranch,
        leafStates,
        { remaining: maxNodesPerMove }
      );
      return { kind: 'qsearch', move, tree };
    });
  });

  const leafScores =
    leafStates.length > 0 ? await evaluator.evaluateBatch(leafStates) : [];

  return requests.map(({ rootState }, reqIdx) => {
    const sideMultiplier = rootState.turn === 'w' ? 1 : -1;
    const entries = requestPlans[reqIdx];

    return entries
      .map((entry) => {
        const rawWhiteScore =
          entry.kind === 'direct'
            ? leafScores[entry.leafIdx]
            : resolveQuiescenceNode(entry.tree, leafScores);
        return {
          move: entry.move,
          scoreCentipawns: Math.round(rawWhiteScore * sideMultiplier),
          notation: formatCtlAnMove(entry.move),
          resolvedViaQuiescence: entry.kind === 'qsearch',
        };
      })
      .sort((a, b) => b.scoreCentipawns - a.scoreCentipawns);
  });
}

export interface QuiescenceAlphaBetaContext {
  nodesVisited: number;
  budgetRemaining: number;
  readonly maxQDepth: number;
  readonly maxBranch: number;
  readonly staticEvalWhite: (state: GameState) => number;
  readonly leafSamples?: GameState[];
}

/**
 * Recursive Negamax Alpha-Beta Quiescence Search invoked exclusively when
 * an Alpha-Beta horizon leaf triggers a conflicting tactical condition
 * (in check / delivered check, capture of a defended piece, or moved piece left threatened).
 * Returns score strictly from `state.turn`'s point of view.
 */
export function quiescenceAlphaBeta(
  state: GameState,
  alpha: number,
  beta: number,
  focusHex: HexCoord,
  qDepth: number,
  ply: number,
  ctx: QuiescenceAlphaBetaContext
): number {
  ctx.nodesVisited++;

  if (assessMcCooeyEndgame(state).isStrictInsufficientMaterial) {
    return 0;
  }

  const legal = generateAllLegalMoves(state);
  const inCheck = isKingInCheck(state, state.turn);

  if (legal.length === 0) {
    return inCheck ? -20000 + ply * 10 : -500 + ply * 5;
  }

  const sideSign = state.turn === 'w' ? 1 : -1;
  const effectiveMaxDepth = inCheck ? ctx.maxQDepth + 1 : ctx.maxQDepth;

  if (qDepth >= effectiveMaxDepth || (qDepth > 0 && ctx.budgetRemaining <= 0)) {
    if (ctx.leafSamples && ctx.leafSamples.length < 256) {
      ctx.leafSamples.push(state);
    }
    return Math.round(ctx.staticEvalWhite(state) * sideSign);
  }

  // Stand-pat is illegal when in check; expand ordered legal evasions instead.
  if (inCheck) {
    const maxEvasions = qDepth === 0 ? Math.max(ctx.maxBranch + 4, 8) : Math.max(ctx.maxBranch + 2, 6);
    const evasions = orderInCheckEvasions(state, legal, focusHex, maxEvasions);
    let best = -Infinity;
    for (const entry of evasions) {
      if (qDepth > 0 && ctx.budgetRemaining <= 0) break;
      ctx.budgetRemaining--;
      const next = entry.precomputedNext ?? applyMoveUnchecked(state, entry.move);
      const score = -quiescenceAlphaBeta(
        next,
        -beta,
        -alpha,
        entry.move.to,
        qDepth + 1,
        ply + 1,
        ctx
      );
      if (score > best) best = score;
      if (score > alpha) alpha = score;
      if (alpha >= beta) {
        return beta;
      }
    }
    if (best === -Infinity) {
      return Math.round(ctx.staticEvalWhite(state) * sideSign);
    }
    return alpha;
  }

  if (ctx.leafSamples && ctx.leafSamples.length < 256) {
    ctx.leafSamples.push(state);
  }
  const standPat = Math.round(ctx.staticEvalWhite(state) * sideSign);
  if (standPat >= beta) {
    return beta;
  }
  if (standPat > alpha) {
    alpha = standPat;
  }

  const branch = Math.max(2, ctx.maxBranch - Math.floor(qDepth / 2));
  const tacticalEntries = orderTacticalMoves(state, legal, focusHex, qDepth, branch);
  for (const entry of tacticalEntries) {
    if (qDepth > 0 && ctx.budgetRemaining <= 0) break;
    ctx.budgetRemaining--;
    const next = entry.precomputedNext ?? applyMoveUnchecked(state, entry.move);
    const score = -quiescenceAlphaBeta(
      next,
      -beta,
      -alpha,
      entry.move.to,
      qDepth + 1,
      ply + 1,
      ctx
    );
    if (score >= beta) {
      return beta;
    }
    if (score > alpha) {
      alpha = score;
    }
  }

  return alpha;
}

