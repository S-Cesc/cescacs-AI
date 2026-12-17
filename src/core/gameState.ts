import { HexCoord } from './hexCoords';

export type PieceColor = 'w' | 'b';

/**
 * Official C'escacs piece identification letters:
 * P = Pawn, E = Elephant (Halberdier), J = Bishop, N = Knight,
 * G = Pegasus, R = Rook, V = Wyvern (Dragon), D = Queen, K = King
 */
export type PieceType = 'P' | 'E' | 'J' | 'N' | 'G' | 'R' | 'V' | 'D' | 'K';

export interface HexPiece {
  readonly color: PieceColor;
  readonly type: PieceType;
}

export interface CastlingRookStep {
  readonly from: HexCoord;
  readonly to: HexCoord;
}

export interface CastlingSpec {
  readonly code: string; // e.g. 'KRK-II', 'KRD-DE', 'KRR-FGG'
  readonly kind: 'KRK' | 'KRD' | 'KRR';
  readonly rooks: readonly CastlingRookStep[];
}

export interface Move {
  readonly from: HexCoord;
  readonly to: HexCoord;
  readonly piece: HexPiece;
  readonly captured?: HexPiece;
  readonly capturedHex?: HexCoord;
  readonly promotion?: PieceType;
  readonly awaitingPromotion?: boolean;
  readonly isDelayedPromotion?: boolean;
  readonly isEnPassant?: boolean;
  readonly isTripleFirstHexEnPassant?: boolean;
  readonly isScornfulCapture?: boolean;
  readonly isRide?: boolean;
  readonly isKingsLeap?: boolean;
  readonly castling?: CastlingSpec;
  readonly doubleMoveCrossedLine?: number;
  readonly tripleMoveCrossedLines?: readonly [number, number];
  readonly isScornfulMove?: boolean;
}

export interface GameState {
  readonly turn: PieceColor;
  readonly castlingStatus: string;
  readonly enPassantField: string;
  readonly halfmoveClock: number;
  readonly moveNumber: number;
  readonly board: ReadonlyMap<string, HexPiece>;
  readonly history: readonly Move[];
  readonly lastMove?: Move;
}

export function opponentOf(color: PieceColor): PieceColor {
  return color === 'w' ? 'b' : 'w';
}

export const INITIAL_CESCACS_PDTL =
  '/28:v/27:dk/26:gjg/25:rnnr/24:pejep/23:ppeepp/22:2pjp2/21:3pp3/20:3p3/8:3P3/7:3PP3/6:2PJP2/5:PPEEPP/4:PEJEP/3:RNNR/2:GJG/1:DK/0:V/ w RKRrkr - 0 1';
