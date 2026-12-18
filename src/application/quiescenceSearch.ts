import { GameState, Move, opponentOf } from '../core/gameState';
import { PIECE_BASE_CP } from '../core/heuristicFeatures';
import { HexCoord, hexEqual } from '../core/hexCoords';
import { formatCtlAnMove } from '../core/notation';
import {
  applyMoveUnchecked,
  generateAllLegalMoves,
  isHexAttackedBy,
  isKingInCheck,
} from '../core/ruleEngine';
import { CandidateMoveScore, IBatchEvaluator } from './ports';

interface QNode {
  readonly turn: 'w' | 'b';
  readonly terminalScore?: number; // Defined for immediate checkmate/stalemate
  readonly standPatLeafIdx?: number;
  readonly children: readonly QNode[];
}

export interface QuiescenceMoveEvaluationRequest {
  readonly rootState: GameState;
  readonly moves: readonly Move[];
}

export function isDefendedCaptureMove(state: GameState, move: Move): boolean {
  if (!move.captured || move.captured.type === 'K') return false;
  const defenderColor = opponentOf(move.piece.color);
  if (move.capturedHex && isHexAttackedBy(state, move.capturedHex, defenderColor)) {
    return true;
  }
  return isHexAttackedBy(state, move.to, defenderColor);
}

function orderTacticalCaptures(
  moves: readonly Move[],
  focusHex: HexCoord,
  maxBranch: number
): Move[] {
  const tactical = moves.filter((m) => m.captured !== undefined || m.promotion !== undefined);
  tactical.sort((a, b) => {
    const aFocus = hexEqual(a.to, focusHex) ? 1 : 0;
    const bFocus = hexEqual(b.to, focusHex) ? 1 : 0;
    if (aFocus !== bFocus) return bFocus - aFocus;

    const aGain =
      (a.captured ? PIECE_BASE_CP[a.captured.type] : 0) +
      (a.promotion ? PIECE_BASE_CP[a.promotion] : 0) -
      PIECE_BASE_CP[a.piece.type] * 0.1;
    const bGain =
      (b.captured ? PIECE_BASE_CP[b.captured.type] : 0) +
      (b.promotion ? PIECE_BASE_CP[b.promotion] : 0) -
      PIECE_BASE_CP[b.piece.type] * 0.1;
    return bGain - aGain;
  });
  return tactical.slice(0, maxBranch);
}

function buildQuiescenceTree(
  state: GameState,
  focusHex: HexCoord,
  depth: number,
  maxDepth: number,
  maxBranch: number,
  leafStates: GameState[],
  maxTotalLeaves: number
): QNode {
  const legal = generateAllLegalMoves(state);
  if (legal.length === 0) {
    const inCheck = isKingInCheck(state, state.turn);
    // Checkmate = +/-20000 - depth; Stalemate = 0 (or +/-100 in C'escacs 2-1 scoring)
    const terminalScore = inCheck
      ? (state.turn === 'w' ? -20000 + depth * 10 : 20000 - depth * 10)
      : state.turn === 'w'
        ? -100
        : 100;
    return { turn: state.turn, terminalScore, children: [] };
  }

  const standPatLeafIdx = leafStates.length;
  leafStates.push(state);

  if (depth >= maxDepth || leafStates.length >= maxTotalLeaves) {
    return { turn: state.turn, standPatLeafIdx, children: [] };
  }

  const tacticalMoves = orderTacticalCaptures(legal, focusHex, maxBranch);
  if (tacticalMoves.length === 0) {
    return { turn: state.turn, standPatLeafIdx, children: [] };
  }

  const children: QNode[] = [];
  for (const capMove of tacticalMoves) {
    if (leafStates.length >= maxTotalLeaves) break;
    const next = applyMoveUnchecked(state, capMove);
    children.push(
      buildQuiescenceTree(
        next,
        capMove.to,
        depth + 1,
        maxDepth,
        Math.max(3, maxBranch - 1),
        leafStates,
        maxTotalLeaves
      )
    );
  }

  return { turn: state.turn, standPatLeafIdx, children };
}

function resolveQuiescenceNode(node: QNode, leafScores: readonly number[]): number {
  if (node.terminalScore !== undefined) {
    return node.terminalScore;
  }

  const standPat =
    node.standPatLeafIdx !== undefined ? leafScores[node.standPatLeafIdx] : 0;

  if (node.children.length === 0) {
    return standPat;
  }

  if (node.turn === 'w') {
    let best = standPat;
    for (const child of node.children) {
      const val = resolveQuiescenceNode(child, leafScores);
      if (val > best) best = val;
    }
    return best;
  } else {
    let best = standPat;
    for (const child of node.children) {
      const val = resolveQuiescenceNode(child, leafScores);
      if (val < best) best = val;
    }
    return best;
  }
}

/**
 * Evaluates multiple move sets simultaneously in ONE batched IBatchEvaluator call:
 * - Quiet moves and captures of undefended pieces use direct static evaluation of the resulting position.
 * - Captures of defended pieces (or moves landing on defended squares) are resolved via a capture
 *   Quiescence Search tree so sacrificial/losing exchanges cannot appear artificially positive.
 */
export async function evaluateMoveSetsWithQuiescence(
  requests: readonly QuiescenceMoveEvaluationRequest[],
  evaluator: IBatchEvaluator,
  options?: { maxQDepth?: number; maxBranch?: number; maxLeavesPerRequest?: number }
): Promise<CandidateMoveScore[][]> {
  const maxQDepth = options?.maxQDepth ?? 6;
  const maxBranch = options?.maxBranch ?? 6;
  const maxLeavesPerRequest = options?.maxLeavesPerRequest ?? 1200;

  const leafStates: GameState[] = [];

  type MoveEntry =
    | { kind: 'direct'; move: Move; leafIdx: number }
    | { kind: 'qsearch'; move: Move; tree: QNode };

  const requestPlans: MoveEntry[][] = requests.map(({ rootState, moves }) => {
    const startLeaves = leafStates.length;
    return moves.map((move) => {
      const nextState = applyMoveUnchecked(rootState, move);
      if (!isDefendedCaptureMove(rootState, move)) {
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
        startLeaves + maxLeavesPerRequest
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
