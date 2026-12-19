import { GameState, HexPiece, Move, PieceColor, PieceType, opponentOf } from './gameState';
import { PIECE_BASE_CP } from './heuristicFeatures';
import { HexCoord, hexKey, parseCtl } from './hexCoords';
import { doesPieceAttackHex, isHexAttackedBy } from './ruleEngine';

const PIECE_ORDER: readonly PieceType[] = ['P', 'E', 'J', 'N', 'G', 'R', 'V', 'D', 'K'];

const PIECE_RANK: Record<PieceType, number> = {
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

/**
 * Precomputed 9x9 C'escacs MVV-LVA lookup table: MVV_LVA_TABLE[victimRank][attackerRank].
 * Small non-overlapping range (0..136) so it never collides with TT, Killer, or History bands.
 * Higher score = more valuable victim captured by less valuable attacker.
 */
export const MVV_LVA_TABLE: readonly (readonly number[])[] = PIECE_ORDER.map((victim) =>
  PIECE_ORDER.map((attacker) => PIECE_RANK[victim] * 16 + (8 - PIECE_RANK[attacker]))
);

export function getMvvLvaScore(victim: PieceType, attacker: PieceType): number {
  return MVV_LVA_TABLE[PIECE_RANK[victim]][PIECE_RANK[attacker]];
}

interface AttackerHit {
  readonly fromKey: string;
  readonly piece: HexPiece;
  readonly value: number;
}

const MAX_SEE_DEPTH = 32;

function findLeastValuableAttacker(
  workingState: GameState,
  target: HexCoord,
  attackerColor: PieceColor
): AttackerHit | null {
  let best: AttackerHit | null = null;
  let bestVal = Infinity;

  for (const [fromKey, piece] of workingState.board.entries()) {
    if (piece.color !== attackerColor) continue;
    const val = PIECE_BASE_CP[piece.type];
    if (val >= bestVal) continue;
    const fromCoord = parseCtl(fromKey);
    if (!fromCoord) continue;
    if (doesPieceAttackHex(workingState, fromCoord, piece, target)) {
      bestVal = val;
      best = { fromKey, piece, value: val };
      if (val === PIECE_BASE_CP.P) {
        // Cannot find a cheaper attacker than a Pawn
        break;
      }
    }
  }

  return best;
}

function seeRecursive(
  workingState: GameState,
  workingBoard: Map<string, HexPiece>,
  target: HexCoord,
  targetKey: string,
  sideToMove: PieceColor,
  pieceOnTargetValue: number,
  depth: number
): number {
  if (depth >= MAX_SEE_DEPTH) return 0;

  const lva = findLeastValuableAttacker(workingState, target, sideToMove);
  if (!lva) return 0;

  const opp = opponentOf(sideToMove);
  const prevTargetPiece = workingBoard.get(targetKey);

  // Apply recapture on the single mutable working board to reveal X-ray attackers
  workingBoard.delete(lva.fromKey);
  workingBoard.set(targetKey, lva.piece);

  let gain = 0;
  // A King cannot legally recapture onto a hex still attacked by the opponent
  if (lva.piece.type === 'K' && isHexAttackedBy(workingState, target, opp)) {
    gain = 0;
  } else {
    const childGain = seeRecursive(
      workingState,
      workingBoard,
      target,
      targetKey,
      opp,
      lva.value,
      depth + 1
    );
    gain = Math.max(0, pieceOnTargetValue - childGain);
  }

  // Undo recapture
  workingBoard.set(lva.fromKey, lva.piece);
  if (prevTargetPiece !== undefined) {
    workingBoard.set(targetKey, prevTargetPiece);
  } else {
    workingBoard.delete(targetKey);
  }

  return gain;
}

/**
 * Full recursive Static Exchange Evaluation (SEE) for a capture move on `move.to`.
 * Models optimal stand-pat recaptures by both sides and automatically reveals X-ray
 * sliding attackers (`J`, `R`, `G`, `V`, `D`, and `E` forward trunk) after each removal.
 *
 * Returns net material gain in centipawns from `move.piece.color`'s perspective.
 */
export function computeFullRecursiveSee(state: GameState, move: Move): number {
  if (!move.captured || move.captured.type === 'K') return 0;

  const workingBoard = new Map<string, HexPiece>(state.board);
  const workingState: GameState = { ...state, board: workingBoard };

  const fromKey = hexKey(move.from);
  const toKey = hexKey(move.to);
  const capturedKey = move.capturedHex ? hexKey(move.capturedHex) : toKey;

  const placedType: PieceType = move.promotion ?? move.piece.type;
  const placedPiece: HexPiece = { color: move.piece.color, type: placedType };

  const capturedValue = PIECE_BASE_CP[move.captured.type];
  const promoGain = move.promotion
    ? PIECE_BASE_CP[move.promotion] - PIECE_BASE_CP[move.piece.type]
    : 0;
  const placedValue = PIECE_BASE_CP[placedType];

  workingBoard.delete(fromKey);
  if (capturedKey !== toKey) {
    workingBoard.delete(capturedKey);
  }
  workingBoard.set(toKey, placedPiece);

  const opp = opponentOf(move.piece.color);
  const replyGain = seeRecursive(workingState, workingBoard, move.to, toKey, opp, placedValue, 0);

  return capturedValue + promoGain - replyGain;
}

export interface SelectiveSeeResult {
  readonly mvvLvaScore: number;
  readonly seeEvaluated: boolean;
  readonly seeScore: number;
  readonly isLosing: boolean;
}

/**
 * Hybrid MVV-LVA + Selective Recursive SEE filter:
 * 1. Always computes the O(1) MVV-LVA lookup table score first.
 * 2. Runs full recursive SEE ONLY when:
 *    - Attacker base value is strictly greater than victim base value, AND
 *    - The capture target square is defended by the opponent.
 */
export function evaluateSelectiveCaptureSee(state: GameState, move: Move): SelectiveSeeResult {
  if (!move.captured) {
    return {
      mvvLvaScore: 0,
      seeEvaluated: false,
      seeScore: 0,
      isLosing: false,
    };
  }

  const mvvLvaScore = getMvvLvaScore(move.captured.type, move.piece.type);
  const attackerVal = PIECE_BASE_CP[move.piece.type];
  const victimVal = PIECE_BASE_CP[move.captured.type];

  if (move.captured.type === 'K' || attackerVal <= victimVal) {
    return {
      mvvLvaScore,
      seeEvaluated: false,
      seeScore: victimVal - attackerVal,
      isLosing: false,
    };
  }

  const defenderColor = opponentOf(move.piece.color);
  const targetDefended = isHexAttackedBy(state, move.to, defenderColor);

  if (!targetDefended) {
    return {
      mvvLvaScore,
      seeEvaluated: false,
      seeScore: victimVal,
      isLosing: false,
    };
  }

  const seeScore = computeFullRecursiveSee(state, move);
  return {
    mvvLvaScore,
    seeEvaluated: true,
    seeScore,
    isLosing: seeScore < 0,
  };
}
