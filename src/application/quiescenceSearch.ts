import { GameState, Move, PieceColor, opponentOf } from '../core/gameState';
import {
  PIECE_BASE_CP,
  buildSideAttackCounts,
  computeGamePhases,
  getLowestAttackerValue,
} from '../core/heuristicFeatures';
import { HexCoord, hexEqual, parseCtl } from '../core/hexCoords';
import { formatCtlAnMove } from '../core/notation';
import {
  applyMoveUnchecked,
  doesPieceAttackHex,
  findKingHex,
  generateAllLegalMoves,
  isHexAttackedBy,
  isKingInCheck,
} from '../core/ruleEngine';
import { assessMcCooeyEndgame } from '../core/endgameKnowledge';
import {
  evaluateSelectiveCaptureSee,
  getMvvLvaScore,
} from '../core/staticExchangeEval';
import { CandidateMoveScore, IBatchEvaluator } from './ports';

export const DELTA_PRUNING_MARGIN_CP = 200;
export const ENDGAME_DELTA_MIN_TOTAL_PIECES = 10;
export const ENDGAME_DELTA_MIN_SIDE_NON_PAWN_MAT_CP = 400;

/**
 * Detects low-piece endgames where Zugzwang and promotion tactics make
 * aggressive pruning (Delta Pruning / Null Move Pruning) unsafe.
 */
export function isLowPieceEndgame(state: GameState): boolean {
  let totalPieces = 0;
  let wNonPawnMat = 0;
  let bNonPawnMat = 0;

  for (const piece of state.board.values()) {
    totalPieces++;
    if (piece.type === 'K' || piece.type === 'P' || piece.type === 'E') continue;
    const cp = PIECE_BASE_CP[piece.type];
    if (piece.color === 'w') wNonPawnMat += cp;
    else bNonPawnMat += cp;
  }

  if (totalPieces <= ENDGAME_DELTA_MIN_TOTAL_PIECES) return true;
  if (Math.min(wNonPawnMat, bNonPawnMat) <= ENDGAME_DELTA_MIN_SIDE_NON_PAWN_MAT_CP) return true;
  if (computeGamePhases(state).endgame >= 0.85) return true;

  return false;
}

/**
 * Delta Pruning MUST be disabled in two situations:
 * 1) When the side to move is in check (stand-pat & delta bounds are illegal).
 * 2) In endgames when very few pieces remain (or high endgame phase / promotion danger).
 */
export function shouldDisableDeltaPruning(state: GameState, inCheck: boolean): boolean {
  if (inCheck) return true;
  return isLowPieceEndgame(state);
}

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
  readonly mvvLvaScore: number;
  readonly seeIsLosing: boolean;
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
 * Identifies any C'escacs promotion move:
 *  - `promotion`: concrete promoted piece chosen
 *  - `awaitingPromotion`: pawn reaching promotion rank awaiting choice
 *  - `isDelayedPromotion`: forced delayed promotion of a previously promoted-zone pawn
 */
export function isPromotionMove(move: Move): boolean {
  return Boolean(move.promotion || move.awaitingPromotion || move.isDelayedPromotion);
}

function isOnlyKingDefendingHex(
  state: GameState,
  target: HexCoord,
  defenderColor: PieceColor
): boolean {
  let hasKingDefender = false;
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== defenderColor) continue;
    const from = parseCtl(key);
    if (!from) continue;
    if (!doesPieceAttackHex(state, from, piece, target)) continue;
    if (piece.type === 'K') {
      hasKingDefender = true;
    } else {
      return false;
    }
  }
  return hasKingDefender;
}

/**
 * Finds the highest-value non-King piece belonging to `targetColor` that is
 * left hanging or tactically threatened in `state`:
 *  1) Undefended while attacked by any opponent piece
 *  2) Defended, but attacked by a strictly lower-value opponent piece
 *  3) Defended ONLY by the King (which cannot legally recapture onto a defended hex)
 *  4) Active en passant / scornful pawn capture threat (`state.enPassantField`)
 *
 * Returns the hex coordinate of the most valuable threatened piece (used as `focusHex`
 * so Quiescence Search prioritizes resolving that threat first), or `null` if safe.
 */
export function findCriticalThreatHex(
  state: GameState,
  targetColor: PieceColor
): HexCoord | null {
  const attacks = buildSideAttackCounts(state);
  const friendlyAttacks = targetColor === 'w' ? attacks.w : attacks.b;
  const enemyLowest = targetColor === 'w' ? attacks.bLowest : attacks.wLowest;

  let bestHex: HexCoord | null = null;
  let bestVal = -1;

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== targetColor || piece.type === 'K') continue;
    const minAtt = enemyLowest.get(key);
    if (minAtt === undefined) continue;

    const val = PIECE_BASE_CP[piece.type];
    if (val <= bestVal) continue;

    const coord = parseCtl(key);
    if (!coord) continue;

    const defCount = friendlyAttacks.get(key) ?? 0;
    const isCritical =
      defCount === 0 ||
      minAtt < val ||
      (defCount === 1 && isOnlyKingDefendingHex(state, coord, targetColor));

    if (isCritical) {
      bestVal = val;
      bestHex = coord;
    }
  }

  // Catch active en passant (@ / @@) and scornful pawn captures when enPassantField is set
  if (
    bestHex === null &&
    state.enPassantField &&
    state.enPassantField !== '-' &&
    state.enPassantField !== '‐' &&
    state.turn === opponentOf(targetColor)
  ) {
    const legal = generateAllLegalMoves(state);
    for (const m of legal) {
      if ((m.isEnPassant || m.isScornfulCapture) && m.capturedHex) {
        return m.capturedHex;
      }
    }
  }

  return bestHex;
}

export interface QuiescenceResolutionTarget {
  readonly needed: boolean;
  readonly focusHex: HexCoord;
}

/**
 * Determines whether Quiescence Search must resolve the horizon leaf after `move`,
 * and returns the priority `focusHex` to explore first.
 *
 * Triggers whenever:
 * 1) The root side is currently in check (all evasions resolve follow-up checks/captures), OR
 * 2) The move delivers check (threat to the enemy King), OR
 * 3) The move is a promotion (direct, awaiting, or delayed), OR
 * 4) A capture hits a defended/attacked hex, OR
 * 5) The moved piece lands on an attacked hex (undefended, lower-value attacker, or King-only defense), OR
 * 6) ANY other friendly non-King piece is left hanging / critically threatened
 *    (ignored pre-existing threats, discovered attacks, removed defenders, en passant / scornful).
 */
export function getQuiescenceResolutionTarget(
  rootState: GameState,
  move: Move,
  nextState: GameState,
  rootInCheck = isKingInCheck(rootState, rootState.turn)
): QuiescenceResolutionTarget {
  if (move.captured?.type === 'K') {
    return { needed: false, focusHex: move.to };
  }
  if (rootInCheck || isKingInCheck(nextState, nextState.turn) || isPromotionMove(move)) {
    return { needed: true, focusHex: move.to };
  }
  if (isDefendedCaptureMove(rootState, move)) {
    return { needed: true, focusHex: move.to };
  }

  const opp = opponentOf(move.piece.color);
  if (isHexAttackedBy(nextState, move.to, opp)) {
    if (move.captured) {
      return { needed: true, focusHex: move.to };
    }
    if (
      !isHexAttackedBy(nextState, move.to, move.piece.color) ||
      getLowestAttackerValue(nextState, move.to, opp) < PIECE_BASE_CP[move.piece.type] ||
      isOnlyKingDefendingHex(nextState, move.to, move.piece.color)
    ) {
      return { needed: true, focusHex: move.to };
    }
  }

  // Catch ignored pre-existing threats, discovered attacks, removed defenders, and en passant/scornful
  const threatenedHex = findCriticalThreatHex(nextState, move.piece.color);
  if (threatenedHex !== null) {
    return { needed: true, focusHex: threatenedHex };
  }

  return { needed: false, focusHex: move.to };
}

export function needsQuiescenceResolution(
  rootState: GameState,
  move: Move,
  nextState: GameState,
  rootInCheck = isKingInCheck(rootState, rootState.turn)
): boolean {
  return getQuiescenceResolutionTarget(rootState, move, nextState, rootInCheck).needed;
}

function scoreTacticalEntry(entry: TacticalEntry, focusHex: HexCoord): number {
  const m = entry.move;
  const focusBonus = hexEqual(m.to, focusHex) ? 5000 : 0;
  const losingPenalty = entry.seeIsLosing ? -4000 : 0;
  const promoScore = m.promotion ? PIECE_BASE_CP[m.promotion] : isPromotionMove(m) ? 150 : 0;
  const checkBonus = entry.givesCheck ? 250 : 0;
  return focusBonus + losingPenalty + entry.mvvLvaScore * 10 + promoScore + checkBonus;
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
    const promoScore = m.promotion ? PIECE_BASE_CP[m.promotion] : isPromotionMove(m) ? 150 : 0;
    const checkBonus = givesCheck ? 250 : 0;
    const mvvLvaScore = m.captured ? getMvvLvaScore(m.captured.type, m.piece.type) : 0;

    return {
      entry: {
        move: m,
        precomputedNext: next,
        givesCheck,
        mvvLvaScore,
        seeIsLosing: false,
      } as TacticalEntry,
      sortScore: focusBonus + capScore + promoScore + checkBonus + safetyBonus,
    };
  });

  scored.sort((a, b) => b.sortScore - a.sortScore);
  return scored.slice(0, maxEvasions).map((s) => s.entry);
}

/**
 * Step 1 of the Quiescence pipeline: generates and sorts tactical candidates
 * (captures, promotions, and checks in qDepth <= 1) purely by MVV-LVA + recapture focus,
 * WITHOUT running SEE yet so Delta Pruning can run before SEE.
 */
export function orderTacticalCandidatesByMvvLva(
  state: GameState,
  moves: readonly Move[],
  focusHex: HexCoord,
  depth: number
): TacticalEntry[] {
  const opp = opponentOf(state.turn);
  const enemyKing = depth <= 1 ? findKingHex(state, opp) : null;
  const tactical: TacticalEntry[] = [];

  for (const m of moves) {
    const isCapture = Boolean(m.captured);
    const isPromo = isPromotionMove(m);
    let include = isCapture || isPromo;
    const mvvLvaScore = isCapture ? getMvvLvaScore(m.captured!.type, m.piece.type) : 0;

    let precomputedNext: GameState | undefined;
    let givesCheck = false;
    if (enemyKing && couldMoveGiveCheck(m, enemyKing)) {
      precomputedNext = applyMoveUnchecked(state, m);
      givesCheck = isKingInCheck(precomputedNext, opp);
      if (givesCheck) {
        include = true;
      }
    }

    if (include) {
      tactical.push({ move: m, precomputedNext, givesCheck, mvvLvaScore, seeIsLosing: false });
    }
  }

  tactical.sort((a, b) => scoreTacticalEntry(b, focusHex) - scoreTacticalEntry(a, focusHex));
  return tactical;
}

export function orderTacticalMoves(
  state: GameState,
  moves: readonly Move[],
  focusHex: HexCoord,
  depth: number,
  maxBranch: number
): TacticalEntry[] {
  const ordered = orderTacticalCandidatesByMvvLva(state, moves, focusHex, depth);
  const filtered: TacticalEntry[] = [];

  for (const entry of ordered) {
    if (entry.move.captured) {
      const capEval = evaluateSelectiveCaptureSee(state, entry.move);
      if (depth > 0 && !hexEqual(entry.move.to, focusHex) && capEval.isLosing) {
        continue;
      }
      filtered.push({ ...entry, seeIsLosing: capEval.isLosing });
    } else {
      filtered.push(entry);
    }
    if (filtered.length >= maxBranch) break;
  }

  return filtered;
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
      const qTarget = getQuiescenceResolutionTarget(rootState, move, nextState, rootInCheck);
      if (!qTarget.needed) {
        const leafIdx = leafStates.length;
        leafStates.push(nextState);
        return { kind: 'direct', move, leafIdx };
      }

      const tree = buildQuiescenceTree(
        nextState,
        qTarget.focusHex,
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
  readonly enableDeltaPruning?: boolean;
  readonly deltaMarginCp?: number;
  deltaPruned?: number;
  seePruned?: number;
}

/**
 * Recursive Negamax Alpha-Beta Quiescence Search invoked exclusively when
 * an Alpha-Beta horizon leaf triggers a conflicting tactical condition
 * (in check / delivered check, promotion, capture of a defended piece, or moved piece left threatened).
 *
 * Tactical pipeline order (when not in check):
 *   1. Ordering (MVV-LVA lookup table + recapture focus + promo/check)
 *   2. Delta Pruning (disabled in check and low-piece endgames; skipped on checks/promotions)
 *   3. Selective SEE filter (runs full recursive SEE only when attacker > victim & defended)
 *   4. Recursive exploration
 *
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

  // Stand-pat AND Delta Pruning are strictly disabled when in check; expand legal evasions.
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
  const allowDeltaPruning =
    ctx.enableDeltaPruning !== false && !shouldDisableDeltaPruning(state, inCheck);
  const deltaMarginCp = ctx.deltaMarginCp ?? DELTA_PRUNING_MARGIN_CP;

  // Step 1: Ordering (MVV-LVA + recapture focus + promo/check, zero SEE yet)
  const orderedCandidates = orderTacticalCandidatesByMvvLva(state, legal, focusHex, qDepth);
  let expanded = 0;

  for (const entry of orderedCandidates) {
    if (expanded >= branch) break;
    if (qDepth > 0 && ctx.budgetRemaining <= 0) break;

    const m = entry.move;

    // Step 2: Delta Pruning (disabled in check and low-piece endgames; skipped for promotions/checks)
    if (allowDeltaPruning && !isPromotionMove(m) && !entry.givesCheck) {
      const capturedGain = m.captured ? PIECE_BASE_CP[m.captured.type] : 0;
      if (standPat + capturedGain + deltaMarginCp < alpha) {
        if (ctx.deltaPruned !== undefined) ctx.deltaPruned++;
        continue;
      }
    }

    // Step 3: Selective SEE filter (only runs full recursive SEE when attacker > victim & defended)
    if (m.captured) {
      const seeResult = evaluateSelectiveCaptureSee(state, m);
      if (qDepth > 0 && !hexEqual(m.to, focusHex) && seeResult.isLosing) {
        if (ctx.seePruned !== undefined) ctx.seePruned++;
        continue;
      }
    }

    // Step 4: Recursive exploration
    expanded++;
    ctx.budgetRemaining--;
    const next = entry.precomputedNext ?? applyMoveUnchecked(state, m);
    const score = -quiescenceAlphaBeta(
      next,
      -beta,
      -alpha,
      m.to,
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

