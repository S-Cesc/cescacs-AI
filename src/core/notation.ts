import { GameState, HexPiece, Move, PieceColor, PieceType } from './gameState';
import {
  CTL_COLUMNS,
  HexCoord,
  columnsForLine,
  hexToCtl,
  parseCtl,
} from './hexCoords';

const VALID_PIECES = new Set<string>(['P', 'E', 'J', 'N', 'G', 'R', 'V', 'D', 'K']);

export function formatCtlAnMove(move: Move): string {
  if (move.castling) {
    return move.castling.code;
  }

  const dest = hexToCtl(move.to);

  if (move.isDelayedPromotion) {
    return `${dest}=${move.promotion ?? ''}`;
  }

  const piecePrefix = move.piece.type === 'P' ? '' : move.piece.type;
  const origin = hexToCtl(move.from);
  const promoSuffix = move.awaitingPromotion
    ? '=&'
    : move.promotion
      ? `=${move.promotion}`
      : '';

  if (move.isTripleFirstHexEnPassant) {
    return `${origin}@@${dest}`;
  }
  if (move.isEnPassant) {
    return `${origin}@${dest}`;
  }
  if (move.isScornfulCapture) {
    // Scornful pawn capture can rarely reach a flank promotion hex (e.g. I23@K24=D)
    return `${origin}@${dest}${promoSuffix}`;
  }
  if (move.captured) {
    const capPrefix = move.captured.type === 'P' ? '' : move.captured.type;
    return `${piecePrefix}${origin}×${capPrefix}${dest}${promoSuffix}`;
  }
  return `${piecePrefix}${origin}‐${dest}${promoSuffix}`;
}

export type ParsedCtlAnInput =
  | {
      readonly ok: true;
      readonly kind: 'CASTLING';
      readonly code: string;
    }
  | {
      readonly ok: true;
      readonly kind: 'DELAYED_PROMOTION';
      readonly hex: HexCoord;
      readonly promotion: PieceType;
    }
  | {
      readonly ok: true;
      readonly kind: 'MOVE';
      readonly from: HexCoord;
      readonly to: HexCoord;
      readonly promotion?: PieceType;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export function parseCtlAnMove(raw: string): ParsedCtlAnInput {
  const withoutMoveNumber = raw
    .trim()
    .replace(/^\d+\s*(?:\.{1,3}|\?|…)\s*/, '')
    .replace(/^(?:\.{3}|…)\s*,?\s*/, '')
    .replace(/\(=\)/g, '');
  const cleaned = withoutMoveNumber.replace(/[+#∞^!?◇:,()]/g, '').trim();

  // 1. Castling: KRK-II, KRD-DE, KRR-FGG, etc.
  const castlingMatch = cleaned.match(/^(KR[KDR])[-‐–—]([A-Z]{2,4})$/i);
  if (castlingMatch) {
    return {
      ok: true,
      kind: 'CASTLING',
      code: `${castlingMatch[1].toUpperCase()}-${castlingMatch[2].toUpperCase()}`,
    };
  }

  // 2. Forced delayed promotion: e.g. F28=D
  const delayedPromoMatch = cleaned.match(/^([PTABCDEFGHIKLXZ]\d{1,2})=([EJNGRVD])$/i);
  if (delayedPromoMatch) {
    const hex = parseCtl(delayedPromoMatch[1]);
    if (!hex) {
      return { ok: false, error: `Invalid CTL hex "${delayedPromoMatch[1]}".` };
    }
    return {
      ok: true,
      kind: 'DELAYED_PROMOTION',
      hex,
      promotion: delayedPromoMatch[2].toUpperCase() as PieceType,
    };
  }

  // 3. Standard CTL-AN move (with optional promotion =D or =& )
  const moveMatch = cleaned.match(
    /^([PEJNGRVDK])?([PTABCDEFGHIKLXZ]\d{1,2})\s*(?:[-‐–—×x*@]+)\s*([PEJNGRVDK])?([PTABCDEFGHIKLXZ]\d{1,2})(?:=([EJNGRVD]|&))?$/i
  );

  if (!moveMatch) {
    return {
      ok: false,
      error:
        'Invalid CTL-AN move. Examples: "E7-E13", "1. E7-E13", "GD2-E5", "JF6×G9", "KRD-DE", "F26-F28=D".',
    };
  }

  const from = parseCtl(moveMatch[2]);
  const to = parseCtl(moveMatch[4]);
  if (!from || !to) {
    return {
      ok: false,
      error: `Invalid CTL hex coordinate in "${raw.trim()}".`,
    };
  }

  const promoRaw = moveMatch[5]?.toUpperCase();
  const promotion =
    promoRaw && promoRaw !== '&' ? (promoRaw as PieceType) : undefined;

  return { ok: true, kind: 'MOVE', from, to, promotion };
}

export function serializePdtl(state: GameState): string {
  const lineStrings: string[] = [];

  for (let line = 28; line >= 0; line--) {
    const cols = columnsForLine(line);
    let emptyRun = 0;
    let row = '';
    let hasPiece = false;

    for (const col of cols) {
      const key = `${col}${line}`;
      const piece = state.board.get(key);
      if (!piece) {
        emptyRun++;
      } else {
        hasPiece = true;
        if (emptyRun > 0) {
          row += String(emptyRun);
          emptyRun = 0;
        }
        row += piece.color === 'w' ? piece.type : piece.type.toLowerCase();
      }
    }

    if (hasPiece) {
      if (emptyRun > 0) {
        row += String(emptyRun);
      }
      lineStrings.push(`${line}:${row}`);
    }
  }

  const boardPart = lineStrings.length > 0 ? `/${lineStrings.join('/')}/` : '//';
  return `${boardPart} ${state.turn} ${state.castlingStatus} ${state.enPassantField} ${state.halfmoveClock} ${state.moveNumber}`;
}

export function parsePdtl(
  raw: string
): { ok: true; state: GameState } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const parts = trimmed.split(/\s+/);
  if (parts.length < 2) {
    return {
      ok: false,
      error: 'PDTL must include board lines and active turn (e.g. "/.../ w RKRrkr - 0 1").',
    };
  }

  const boardStr = parts[0];
  const turnRaw = parts[1];
  if (turnRaw !== 'w' && turnRaw !== 'b') {
    return { ok: false, error: `Invalid PDTL turn "${turnRaw}". Expected "w" or "b".` };
  }

  const castlingStatus = parts[2] || '--';
  const enPassantField = parts[3] || '-';
  const halfmoveClock = parts[4] && !Number.isNaN(Number(parts[4])) ? Number(parts[4]) : 0;
  const moveNumber =
    parts[5] && parts[5] !== '?' && !Number.isNaN(Number(parts[5])) ? Number(parts[5]) : 1;

  if (!boardStr.startsWith('/') || !boardStr.endsWith('/')) {
    return { ok: false, error: 'PDTL board section must start and end with "/".' };
  }

  const board = new Map<string, HexPiece>();
  const lineTokens = boardStr.slice(1, -1).split('/').filter(Boolean);
  let whiteKings = 0;
  let blackKings = 0;

  for (const token of lineTokens) {
    const colonIdx = token.indexOf(':');
    if (colonIdx <= 0) {
      return { ok: false, error: `Invalid PDTL line segment "${token}".` };
    }

    const line = Number(token.slice(0, colonIdx));
    if (Number.isNaN(line) || line < 0 || line > 28) {
      return { ok: false, error: `Invalid transversal line number in "${token}".` };
    }

    const cols = columnsForLine(line);
    const content = token.slice(colonIdx + 1);
    let colPos = 0;
    let i = 0;

    while (i < content.length) {
      const ch = content[i];
      if (ch >= '0' && ch <= '9') {
        let numStr = ch;
        while (i + 1 < content.length && content[i + 1] >= '0' && content[i + 1] <= '9') {
          i++;
          numStr += content[i];
        }
        colPos += Number(numStr);
      } else {
        const upper = ch.toUpperCase();
        if (!VALID_PIECES.has(upper)) {
          return { ok: false, error: `Unknown piece letter "${ch}" in PDTL line ${line}.` };
        }
        if (colPos >= cols.length) {
          return {
            ok: false,
            error: `PDTL line ${line} overflows column count (${cols.length}).`,
          };
        }
        const color: PieceColor = ch === upper ? 'w' : 'b';
        const type = upper as PieceType;
        if (type === 'K') {
          if (color === 'w') whiteKings++;
          else blackKings++;
        }
        const coord: HexCoord = { q: CTL_COLUMNS.indexOf(cols[colPos]) - 7, line };
        board.set(hexToCtl(coord), { color, type });
        colPos++;
      }
      i++;
    }

    if (colPos !== cols.length) {
      return {
        ok: false,
        error: `PDTL line ${line} describes ${colPos} hexes, expected ${cols.length}.`,
      };
    }
  }

  if (whiteKings !== 1 || blackKings !== 1) {
    return {
      ok: false,
      error: `PDTL must have 1 White King and 1 Black King (found w:${whiteKings}, b:${blackKings}).`,
    };
  }

  return {
    ok: true,
    state: {
      turn: turnRaw,
      castlingStatus,
      enPassantField,
      halfmoveClock,
      moveNumber,
      board,
      history: [],
    },
  };
}
