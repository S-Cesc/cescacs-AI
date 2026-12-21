import { GameState, HexPiece, PieceColor, PieceType, opponentOf } from './gameState';
import { HexCoord, hexKey, parseCtl } from './hexCoords';
import { doesPieceAttackHex, generateLegalMovesFrom } from './ruleEngine';

export interface ThreatAttackerInfo {
  readonly hexKey: string;
  readonly coord: HexCoord;
  readonly piece: HexPiece;
  readonly viaSpecialRule?: 'en-passant' | 'scornful';
}

export interface ThreatenedPieceInfo {
  readonly hexKey: string;
  readonly coord: HexCoord;
  readonly piece: HexPiece;
  readonly attackers: readonly ThreatAttackerInfo[];
  readonly defendersCount: number;
  readonly isUndefended: boolean;
}

export interface BoardThreatAnalysis {
  readonly white: readonly ThreatenedPieceInfo[];
  readonly black: readonly ThreatenedPieceInfo[];
  readonly byHex: ReadonlyMap<string, ThreatenedPieceInfo>;
}

const PIECE_THREAT_PRIORITY: Record<PieceType, number> = {
  K: 9,
  D: 8,
  V: 7,
  R: 6,
  G: 5,
  N: 4,
  J: 3,
  E: 2,
  P: 1,
};

export function getAttackersOfHex(
  state: GameState,
  target: HexCoord,
  attackerColor: PieceColor
): ThreatAttackerInfo[] {
  const attackers: ThreatAttackerInfo[] = [];

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== attackerColor) continue;
    const from = parseCtl(key);
    if (!from) continue;
    if (doesPieceAttackHex(state, from, piece, target)) {
      attackers.push({ hexKey: key, coord: from, piece });
    }
  }

  return attackers;
}

export function analyzeThreatenedPieces(state: GameState): BoardThreatAnalysis {
  const specialCaptureAttackersByVictimHex = new Map<string, ThreatAttackerInfo[]>();

  // Include active en-passant (@ / @@) and scornful pawn captures as immediate threats
  // Scan only pawns of the active side instead of generating legal moves for all pieces
  if (state.enPassantField && state.enPassantField !== '-' && state.enPassantField !== '‐') {
    for (const [key, piece] of state.board.entries()) {
      if (piece.color !== state.turn || piece.type !== 'P') continue;
      const from = parseCtl(key);
      if (!from) continue;
      const pawnMoves = generateLegalMovesFrom(state, from);
      for (const move of pawnMoves) {
        if ((move.isEnPassant || move.isScornfulCapture) && move.capturedHex) {
          const victimKey = hexKey(move.capturedHex);
          const list = specialCaptureAttackersByVictimHex.get(victimKey) ?? [];
          const attackerKey = hexKey(move.from);
          if (!list.some((a) => a.hexKey === attackerKey)) {
            list.push({
              hexKey: attackerKey,
              coord: move.from,
              piece: move.piece,
              viaSpecialRule: move.isEnPassant ? 'en-passant' : 'scornful',
            });
            specialCaptureAttackersByVictimHex.set(victimKey, list);
          }
        }
      }
    }
  }

  const white: ThreatenedPieceInfo[] = [];
  const black: ThreatenedPieceInfo[] = [];
  const byHex = new Map<string, ThreatenedPieceInfo>();

  for (const [key, piece] of state.board.entries()) {
    const coord = parseCtl(key);
    if (!coord) continue;

    const enemyColor = opponentOf(piece.color);
    const directAttackers = getAttackersOfHex(state, coord, enemyColor);
    const specialAttackers = specialCaptureAttackersByVictimHex.get(key) ?? [];

    const combinedAttackers = [...directAttackers];
    for (const sp of specialAttackers) {
      if (!combinedAttackers.some((a) => a.hexKey === sp.hexKey)) {
        combinedAttackers.push(sp);
      }
    }

    if (combinedAttackers.length === 0) continue;

    const defendersCount = getAttackersOfHex(state, coord, piece.color).length;
    const info: ThreatenedPieceInfo = {
      hexKey: key,
      coord,
      piece,
      attackers: combinedAttackers,
      defendersCount,
      isUndefended: defendersCount === 0,
    };

    byHex.set(key, info);
    if (piece.color === 'w') {
      white.push(info);
    } else {
      black.push(info);
    }
  }

  const sortByImportance = (a: ThreatenedPieceInfo, b: ThreatenedPieceInfo) => {
    const pDiff = PIECE_THREAT_PRIORITY[b.piece.type] - PIECE_THREAT_PRIORITY[a.piece.type];
    if (pDiff !== 0) return pDiff;
    if (a.isUndefended !== b.isUndefended) return a.isUndefended ? -1 : 1;
    return a.hexKey.localeCompare(b.hexKey);
  };

  white.sort(sortByImportance);
  black.sort(sortByImportance);

  return { white, black, byHex };
}
