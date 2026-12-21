import {
  CastlingSpec,
  GameState,
  HexPiece,
  Move,
  PieceColor,
  PieceType,
  opponentOf,
} from './gameState';
import {
  DIAGONAL_DELTAS,
  HexCoord,
  KNIGHT_DELTAS,
  ORTHOGONAL_DELTAS,
  hexAdd,
  hexEqual,
  hexKey,
  hexThreeColorIndex,
  hexToCtl,
  isValidCtlHex,
  parseCtl,
} from './hexCoords';

const WHITE_TRIPLE_PAWN_HEXES = new Set([
  'B4',
  'C5',
  'D6',
  'E7',
  'G7',
  'H6',
  'I5',
  'K4',
]);

const BLACK_TRIPLE_PAWN_HEXES = new Set([
  'B24',
  'C23',
  'D22',
  'E21',
  'G21',
  'H22',
  'I23',
  'K24',
]);

const WHITE_KINGS_LEAP_HEXES = ['I5', 'H6', 'F6', 'E5', 'D2'] as const;
const BLACK_KINGS_LEAP_HEXES = ['I23', 'H22', 'F22', 'E23', 'D26'] as const;

interface CastlingTemplate {
  readonly code: string;
  readonly kind: 'KRK' | 'KRD' | 'KRR';
  readonly kingTo: string;
  readonly krTo?: string;
  readonly qrTo?: string;
}

const WHITE_CASTLING_TEMPLATES: readonly CastlingTemplate[] = [
  // I5 leap
  { code: 'KRK-II', kind: 'KRK', kingTo: 'I5', krTo: 'I7' },
  { code: 'KRK-IK', kind: 'KRK', kingTo: 'I5', krTo: 'K4' },
  { code: 'KRK-IH', kind: 'KRK', kingTo: 'I5', krTo: 'H4' },
  // D2 leap
  { code: 'KRD-DD', kind: 'KRD', kingTo: 'D2', qrTo: 'D4' },
  { code: 'KRD-DE', kind: 'KRD', kingTo: 'D2', qrTo: 'E1' },
  // H6 leap
  { code: 'KRK-HIO', kind: 'KRK', kingTo: 'H6', krTo: 'I5' },
  { code: 'KRK-HIOO', kind: 'KRK', kingTo: 'H6', krTo: 'I7' },
  { code: 'KRK-HH', kind: 'KRK', kingTo: 'H6', krTo: 'H4' },
  { code: 'KRK-HG', kind: 'KRK', kingTo: 'H6', krTo: 'G5' },
  { code: 'KRD-HH', kind: 'KRD', kingTo: 'H6', qrTo: 'H8' },
  { code: 'KRD-HG', kind: 'KRD', kingTo: 'H6', qrTo: 'G7' },
  // F6 leap
  { code: 'KRK-FG', kind: 'KRK', kingTo: 'F6', krTo: 'G5' },
  { code: 'KRK-FE', kind: 'KRK', kingTo: 'F6', krTo: 'E7' },
  { code: 'KRD-FG', kind: 'KRD', kingTo: 'F6', qrTo: 'G7' },
  { code: 'KRD-FE', kind: 'KRD', kingTo: 'F6', qrTo: 'E5' },
  // E5 leap
  { code: 'KRK-EF', kind: 'KRK', kingTo: 'E5', krTo: 'F6' },
  { code: 'KRK-EE', kind: 'KRK', kingTo: 'E5', krTo: 'E7' },
  { code: 'KRD-EF', kind: 'KRD', kingTo: 'E5', qrTo: 'F6' },
  { code: 'KRD-ED', kind: 'KRD', kingTo: 'E5', qrTo: 'D4' },
  // Double castling (5)
  { code: 'KRR-HIH', kind: 'KRR', kingTo: 'H6', krTo: 'I7', qrTo: 'H8' },
  { code: 'KRR-HGG', kind: 'KRR', kingTo: 'H6', krTo: 'G5', qrTo: 'G7' },
  { code: 'KRR-FGG', kind: 'KRR', kingTo: 'F6', krTo: 'G5', qrTo: 'G7' },
  { code: 'KRR-FEE', kind: 'KRR', kingTo: 'F6', krTo: 'E7', qrTo: 'E5' },
  { code: 'KRR-EEF', kind: 'KRR', kingTo: 'E5', krTo: 'E7', qrTo: 'F6' },
];

function mirrorCtlForBlack(ctl: string): string {
  const coord = parseCtl(ctl);
  if (!coord) return ctl;
  return hexToCtl({ q: coord.q, line: 28 - coord.line });
}

export interface CastlingFlags {
  qr: boolean;
  k: boolean;
  kr: boolean;
}

export function parseCastlingFlags(status: string): { w: CastlingFlags; b: CastlingFlags } {
  const w: CastlingFlags = { qr: false, k: false, kr: false };
  const b: CastlingFlags = { qr: false, k: false, kr: false };

  // Split uppercase prefix (White) and lowercase suffix (Black) or hyphens
  let idx = 0;
  if (status[idx] === '-' || status[idx] === '‐') {
    idx++;
  } else {
    let whitePart = '';
    while (idx < status.length && /[A-Z]/.test(status[idx])) {
      whitePart += status[idx++];
    }
    if (whitePart.includes('K')) {
      w.k = true;
      const kIdx = whitePart.indexOf('K');
      w.qr = whitePart.slice(0, kIdx).includes('R');
      w.kr = whitePart.slice(kIdx + 1).includes('R');
    }
  }

  const rest = status.slice(idx);
  if (rest && rest !== '-' && rest !== '‐') {
    if (rest.includes('k')) {
      b.k = true;
      const kIdx = rest.indexOf('k');
      b.qr = rest.slice(0, kIdx).includes('r');
      b.kr = rest.slice(kIdx + 1).includes('r');
    }
  }

  return { w, b };
}

export function formatCastlingFlags(flags: { w: CastlingFlags; b: CastlingFlags }): string {
  const fmtSide = (f: CastlingFlags, rChar: string, kChar: string) => {
    if (!f.k) return '-';
    return `${f.qr ? rChar : ''}${kChar}${f.kr ? rChar : ''}`;
  };
  return `${fmtSide(flags.w, 'R', 'K')}${fmtSide(flags.b, 'r', 'k')}`;
}

export function isPromotionHex(coord: HexCoord, color: PieceColor): boolean {
  const absQ = Math.abs(coord.q);
  return color === 'w' ? coord.line === 28 - absQ : coord.line === absQ;
}

export function getRegainablePromotionTypes(
  state: GameState,
  color: PieceColor,
  targetHex: HexCoord
): PieceType[] {
  const initialCounts: Record<'D' | 'V' | 'R' | 'G' | 'N', number> = {
    D: 1,
    V: 1,
    R: 2,
    G: 2,
    N: 2,
  };
  const currentCounts: Record<string, number> = {
    D: 0,
    V: 0,
    R: 0,
    G: 0,
    N: 0,
  };
  const bishopColorsOnBoard = new Set<0 | 1 | 2>();

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== color) continue;
    if (piece.type in currentCounts) {
      currentCounts[piece.type]++;
    } else if (piece.type === 'J') {
      const c = parseCtl(key);
      if (c) bishopColorsOnBoard.add(hexThreeColorIndex(c));
    }
  }

  const regainable: PieceType[] = [];
  for (const t of ['D', 'V', 'R', 'G', 'N'] as const) {
    if (currentCounts[t] < initialCounts[t]) {
      regainable.push(t);
    }
  }

  const targetColorIdx = hexThreeColorIndex(targetHex);
  if (!bishopColorsOnBoard.has(targetColorIdx)) {
    regainable.push('J');
  }

  return regainable;
}

function isOrthogonalPathClear(state: GameState, from: HexCoord, to: HexCoord): boolean {
  for (const dir of ORTHOGONAL_DELTAS) {
    let cur = hexAdd(from, dir);
    while (isValidCtlHex(cur)) {
      if (hexEqual(cur, to)) {
        return !state.board.has(hexKey(to));
      }
      if (state.board.has(hexKey(cur))) {
        break;
      }
      cur = hexAdd(cur, dir);
    }
  }
  return false;
}

export function doesPieceAttackHex(
  state: GameState,
  from: HexCoord,
  piece: HexPiece,
  target: HexCoord
): boolean {
  const dq = target.q - from.q;
  const dl = target.line - from.line;

  const checkRay = (deltas: readonly HexCoord[], maxSteps = 20): boolean => {
    for (const dir of deltas) {
      let cur = hexAdd(from, dir);
      let steps = 0;
      while (isValidCtlHex(cur) && steps < maxSteps) {
        if (hexEqual(cur, target)) return true;
        if (state.board.has(hexKey(cur))) break;
        cur = hexAdd(cur, dir);
        steps++;
      }
    }
    return false;
  };

  switch (piece.type) {
    case 'P': {
      const dir = piece.color === 'w' ? 1 : -1;
      return dl === 3 * dir && (dq === 1 || dq === -1);
    }
    case 'E': {
      const dir = piece.color === 'w' ? 1 : -1;
      if (dq === 0 && dl === 2 * dir) return true;
      if (dq === 0 && dl === 4 * dir) {
        const mid = { q: from.q, line: from.line + 2 * dir };
        return !state.board.has(hexKey(mid));
      }
      return (dq === 1 || dq === -1) && (dl === 3 || dl === -3);
    }
    case 'J':
      return checkRay(DIAGONAL_DELTAS);
    case 'N':
      return KNIGHT_DELTAS.some((d) => d.q === dq && d.line === dl);
    case 'G':
      return (
        KNIGHT_DELTAS.some((d) => d.q === dq && d.line === dl) || checkRay(DIAGONAL_DELTAS)
      );
    case 'R':
      return checkRay(ORTHOGONAL_DELTAS);
    case 'V':
      return (
        KNIGHT_DELTAS.some((d) => d.q === dq && d.line === dl) || checkRay(ORTHOGONAL_DELTAS)
      );
    case 'D':
      return checkRay(ORTHOGONAL_DELTAS) || checkRay(DIAGONAL_DELTAS);
    case 'K':
      return (
        ORTHOGONAL_DELTAS.some((d) => d.q === dq && d.line === dl) ||
        DIAGONAL_DELTAS.some((d) => d.q === dq && d.line === dl)
      );
  }
}

export function isHexAttackedBy(
  state: GameState,
  target: HexCoord,
  attackerColor: PieceColor
): boolean {
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== attackerColor) continue;
    const from = parseCtl(key);
    if (from && doesPieceAttackHex(state, from, piece, target)) {
      return true;
    }
  }
  return false;
}

export function findKingHex(state: GameState, color: PieceColor): HexCoord | null {
  for (const [key, piece] of state.board.entries()) {
    if (piece.color === color && piece.type === 'K') {
      return parseCtl(key);
    }
  }
  return null;
}

export function isKingInCheck(state: GameState, color: PieceColor): boolean {
  const kingHex = findKingHex(state, color);
  if (!kingHex) return false;
  return isHexAttackedBy(state, kingHex, opponentOf(color));
}

export type CheckStatusSymbol = '#' | '++' | '+^' | '+∞';

export interface CheckStatusInfo {
  readonly symbol: CheckStatusSymbol;
  readonly label: string;
  readonly isCheckmate: boolean;
  readonly attackerCount: number;
}

/**
 * Classifies the check state of `color`'s King using standard C'escacs notation:
 * - `#`  : Checkmate (king in check and side to move has no legal moves)
 * - `++` : Double check (2+ distinct attacking pieces)
 * - `+^` : Adjoining check (orthogonally or diagonally adjacent) or Knight's leap check
 * - `+∞` : Distant check (non-adjacent sliding/elephant check that may be covered)
 */
export function getKingCheckStatus(
  state: GameState,
  color: PieceColor = state.turn
): CheckStatusInfo | null {
  const kingHex = findKingHex(state, color);
  if (!kingHex) return null;

  const attackerColor = opponentOf(color);
  const attackerHexes: HexCoord[] = [];
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== attackerColor) continue;
    const from = parseCtl(key);
    if (from && doesPieceAttackHex(state, from, piece, kingHex)) {
      attackerHexes.push(from);
    }
  }

  if (attackerHexes.length === 0) return null;

  if (color === state.turn && !hasAnyLegalMove(state)) {
    return {
      symbol: '#',
      label: 'Checkmate (#)',
      isCheckmate: true,
      attackerCount: attackerHexes.length,
    };
  }

  if (attackerHexes.length >= 2) {
    return {
      symbol: '++',
      label: 'Double check (++)',
      isCheckmate: false,
      attackerCount: attackerHexes.length,
    };
  }

  const attacker = attackerHexes[0];
  const dq = kingHex.q - attacker.q;
  const dl = kingHex.line - attacker.line;
  const isAdjacentOrKnight =
    ORTHOGONAL_DELTAS.some((d) => d.q === dq && d.line === dl) ||
    DIAGONAL_DELTAS.some((d) => d.q === dq && d.line === dl) ||
    KNIGHT_DELTAS.some((d) => d.q === dq && d.line === dl);

  if (isAdjacentOrKnight) {
    return {
      symbol: '+^',
      label: 'Adjoining / Knight check (+^)',
      isCheckmate: false,
      attackerCount: 1,
    };
  }

  return {
    symbol: '+∞',
    label: 'Distant check (+∞)',
    isCheckmate: false,
    attackerCount: 1,
  };
}

export function getKingCheckSymbol(
  state: GameState,
  color: PieceColor = state.turn
): CheckStatusSymbol | null {
  return getKingCheckStatus(state, color)?.symbol ?? null;
}

function addPawnDestinationWithPromotion(
  state: GameState,
  baseMove: Omit<Move, 'promotion' | 'awaitingPromotion'>,
  out: Move[]
): void {
  if (!isPromotionHex(baseMove.to, baseMove.piece.color)) {
    out.push(baseMove);
    return;
  }

  const regainable = getRegainablePromotionTypes(state, baseMove.piece.color, baseMove.to);
  if (regainable.length === 0) {
    out.push({ ...baseMove, awaitingPromotion: true });
  } else {
    for (const promo of regainable) {
      out.push({ ...baseMove, promotion: promo });
    }
  }
}

function generatePseudoMovesForSquare(state: GameState, from: HexCoord, piece: HexPiece): Move[] {
  const moves: Move[] = [];

  const trySlide = (directions: readonly HexCoord[]) => {
    for (const dir of directions) {
      let cur = hexAdd(from, dir);
      while (isValidCtlHex(cur)) {
        const target = state.board.get(hexKey(cur));
        if (!target) {
          moves.push({ from, to: cur, piece });
        } else {
          if (target.color !== piece.color) {
            moves.push({ from, to: cur, piece, captured: target, capturedHex: cur });
          }
          break;
        }
        cur = hexAdd(cur, dir);
      }
    }
  };

  const tryJump = (offsets: readonly HexCoord[]) => {
    for (const offset of offsets) {
      const cur = hexAdd(from, offset);
      if (!isValidCtlHex(cur)) continue;
      const target = state.board.get(hexKey(cur));
      if (!target || target.color !== piece.color) {
        moves.push({ from, to: cur, piece, captured: target, capturedHex: target ? cur : undefined });
      }
    }
  };

  switch (piece.type) {
    case 'R':
      trySlide(ORTHOGONAL_DELTAS);
      break;
    case 'J':
      trySlide(DIAGONAL_DELTAS);
      break;
    case 'D':
      trySlide(ORTHOGONAL_DELTAS);
      trySlide(DIAGONAL_DELTAS);
      break;
    case 'G':
      // Pegasus: Bishop diagonal slides + Knight Jump (cannot ride)
      trySlide(DIAGONAL_DELTAS);
      tryJump(KNIGHT_DELTAS);
      break;
    case 'V':
      // Wyvern (Dragon): Rook orthogonal slides + Knight Jump (cannot ride)
      trySlide(ORTHOGONAL_DELTAS);
      tryJump(KNIGHT_DELTAS);
      break;
    case 'N': {
      // Knight: 12 Knight Jumps (can capture) + 12 Knight Rides (double jump, intermediate & dest empty, no capture)
      tryJump(KNIGHT_DELTAS);
      for (const delta of KNIGHT_DELTAS) {
        const mid = hexAdd(from, delta);
        if (!isValidCtlHex(mid) || state.board.has(hexKey(mid))) continue;
        const dest = hexAdd(mid, delta);
        if (!isValidCtlHex(dest) || state.board.has(hexKey(dest))) continue;
        moves.push({ from, to: dest, piece, isRide: true });
      }
      break;
    }
    case 'E': {
      // Elephant (Halberdier): 1 or 2 steps orthogonal straight forward + 4 diagonal legs (±1 col, ±3 line)
      const dir = piece.color === 'w' ? 1 : -1;
      const oneForward: HexCoord = { q: from.q, line: from.line + 2 * dir };
      if (isValidCtlHex(oneForward)) {
        const t1 = state.board.get(hexKey(oneForward));
        if (!t1 || t1.color !== piece.color) {
          moves.push({
            from,
            to: oneForward,
            piece,
            captured: t1,
            capturedHex: t1 ? oneForward : undefined,
          });
        }
        if (!t1) {
          const twoForward: HexCoord = { q: from.q, line: from.line + 4 * dir };
          if (isValidCtlHex(twoForward)) {
            const t2 = state.board.get(hexKey(twoForward));
            if (!t2 || t2.color !== piece.color) {
              moves.push({
                from,
                to: twoForward,
                piece,
                captured: t2,
                capturedHex: t2 ? twoForward : undefined,
              });
            }
          }
        }
      }
      const elephantDiags: readonly HexCoord[] = [
        { q: 1, line: 3 },
        { q: -1, line: 3 },
        { q: 1, line: -3 },
        { q: -1, line: -3 },
      ];
      tryJump(elephantDiags);
      break;
    }
    case 'K': {
      tryJump(ORTHOGONAL_DELTAS);
      tryJump(DIAGONAL_DELTAS);

      // King's Leap (first move, not in check, may capture)
      const flags = parseCastlingFlags(state.castlingStatus)[piece.color];
      const expectedKingCtl = piece.color === 'w' ? 'G1' : 'G27';
      if (flags.k && hexKey(from) === expectedKingCtl && !isKingInCheck(state, piece.color)) {
        const leapHexes =
          piece.color === 'w' ? WHITE_KINGS_LEAP_HEXES : BLACK_KINGS_LEAP_HEXES;
        for (const ctl of leapHexes) {
          const to = parseCtl(ctl);
          if (!to) continue;
          const target = state.board.get(ctl);
          if (target && target.color === piece.color) continue;
          if (isHexAttackedBy(state, to, opponentOf(piece.color))) continue;
          moves.push({
            from,
            to,
            piece,
            captured: target,
            capturedHex: target ? to : undefined,
            isKingsLeap: true,
          });
        }

        // Simple Castling & Double Castling
        const krOriginCtl = piece.color === 'w' ? 'I3' : 'I25';
        const qrOriginCtl = piece.color === 'w' ? 'C3' : 'C25';
        const krOrigin = parseCtl(krOriginCtl)!;
        const qrOrigin = parseCtl(qrOriginCtl)!;
        const krPiece = state.board.get(krOriginCtl);
        const qrPiece = state.board.get(qrOriginCtl);
        const hasValidKr =
          flags.kr && krPiece?.color === piece.color && krPiece.type === 'R';
        const hasValidQr =
          flags.qr && qrPiece?.color === piece.color && qrPiece.type === 'R';

        for (const tmpl of WHITE_CASTLING_TEMPLATES) {
          if (tmpl.kind === 'KRK' && !hasValidKr) continue;
          if (tmpl.kind === 'KRD' && !hasValidQr) continue;
          if (tmpl.kind === 'KRR' && (!hasValidKr || !hasValidQr)) continue;

          const kingToCtl =
            piece.color === 'w' ? tmpl.kingTo : mirrorCtlForBlack(tmpl.kingTo);
          const kingTo = parseCtl(kingToCtl)!;
          // No captures in castling, and King destination must not be attacked BEFORE castling
          if (state.board.has(kingToCtl)) continue;
          if (isHexAttackedBy(state, kingTo, opponentOf(piece.color))) continue;

          const rooks: { from: HexCoord; to: HexCoord }[] = [];
          let pathsValid = true;

          if (tmpl.krTo) {
            const krToCtl =
              piece.color === 'w' ? tmpl.krTo : mirrorCtlForBlack(tmpl.krTo);
            const krTo = parseCtl(krToCtl)!;
            if (!isOrthogonalPathClear(state, krOrigin, krTo)) {
              pathsValid = false;
            } else {
              rooks.push({ from: krOrigin, to: krTo });
            }
          }
          if (pathsValid && tmpl.qrTo) {
            const qrToCtl =
              piece.color === 'w' ? tmpl.qrTo : mirrorCtlForBlack(tmpl.qrTo);
            const qrTo = parseCtl(qrToCtl)!;
            if (!isOrthogonalPathClear(state, qrOrigin, qrTo)) {
              pathsValid = false;
            } else {
              rooks.push({ from: qrOrigin, to: qrTo });
            }
          }

          if (pathsValid) {
            const castling: CastlingSpec = {
              code: tmpl.code,
              kind: tmpl.kind,
              rooks,
            };
            moves.push({
              from,
              to: kingTo,
              piece,
              castling,
            });
          }
        }
      }
      break;
    }
    case 'P': {
      const dir = piece.color === 'w' ? 1 : -1;
      const fromKey = hexKey(from);
      const facingEnemyPawn = state.board.get(
        hexKey({ q: from.q, line: from.line + 2 * dir })
      );
      const isFacingOpponentPawn =
        facingEnemyPawn?.color === opponentOf(piece.color) && facingEnemyPawn.type === 'P';

      // 1. Forward 1, 2 (anywhere), and 3 (from the 8 initial non-A/F/L hexes)
      const oneForward: HexCoord = { q: from.q, line: from.line + 2 * dir };
      if (isValidCtlHex(oneForward) && !state.board.has(hexKey(oneForward))) {
        addPawnDestinationWithPromotion(state, { from, to: oneForward, piece }, moves);

        const twoForward: HexCoord = { q: from.q, line: from.line + 4 * dir };
        if (isValidCtlHex(twoForward) && !state.board.has(hexKey(twoForward))) {
          addPawnDestinationWithPromotion(
            state,
            {
              from,
              to: twoForward,
              piece,
              doubleMoveCrossedLine: oneForward.line,
            },
            moves
          );

          const tripleSet =
            piece.color === 'w' ? WHITE_TRIPLE_PAWN_HEXES : BLACK_TRIPLE_PAWN_HEXES;
          const threeForward: HexCoord = { q: from.q, line: from.line + 6 * dir };
          if (
            tripleSet.has(fromKey) &&
            isValidCtlHex(threeForward) &&
            !state.board.has(hexKey(threeForward))
          ) {
            addPawnDestinationWithPromotion(
              state,
              {
                from,
                to: threeForward,
                piece,
                tripleMoveCrossedLines: [oneForward.line, twoForward.line],
              },
              moves
            );
          }
        }
      }

      // 2. Oblique 60-degree non-capture forward moves (±1 col, ±1 line)
      for (const dq of [-1, 1] as const) {
        const oblique: HexCoord = { q: from.q + dq, line: from.line + dir };
        if (!isValidCtlHex(oblique) || state.board.has(hexKey(oblique))) continue;
        addPawnDestinationWithPromotion(
          state,
          {
            from,
            to: oblique,
            piece,
            isScornfulMove: isFacingOpponentPawn,
          },
          moves
        );
      }

      // 3. Diagonal 30-degree capture moves (±1 col, ±3 line)
      for (const dq of [-1, 1] as const) {
        const capHex: HexCoord = { q: from.q + dq, line: from.line + 3 * dir };
        if (!isValidCtlHex(capHex)) continue;
        const target = state.board.get(hexKey(capHex));
        if (target && target.color !== piece.color) {
          addPawnDestinationWithPromotion(
            state,
            {
              from,
              to: capHex,
              piece,
              captured: target,
              capturedHex: capHex,
            },
            moves
          );
        }
      }

      // 4. En passant (@ / @@) or Scornful pawn capture (@)
      if (state.enPassantField && state.enPassantField !== '-' && state.enPassantField !== '‐') {
        if (state.enPassantField.includes('@')) {
          const [pawnCtl, linesSpec] = state.enPassantField.split('@');
          const pawnCoord = parseCtl(pawnCtl);
          const victim = pawnCoord ? state.board.get(pawnCtl) : undefined;
          if (pawnCoord && victim && victim.color !== piece.color) {
            const crossedLines = linesSpec
              .split('-')
              .map(Number)
              .filter((n) => !Number.isNaN(n));
            for (let i = 0; i < crossedLines.length; i++) {
              const targetHex: HexCoord = { q: pawnCoord.q, line: crossedLines[i] };
              const dq = targetHex.q - from.q;
              const dl = targetHex.line - from.line;
              if (dl === 3 * dir && (dq === 1 || dq === -1)) {
                addPawnDestinationWithPromotion(
                  state,
                  {
                    from,
                    to: targetHex,
                    piece,
                    captured: victim,
                    capturedHex: pawnCoord,
                    isEnPassant: true,
                    isTripleFirstHexEnPassant: crossedLines.length === 2 && i === 0,
                  },
                  moves
                );
              }
            }
          }
        } else {
          // Scornful pawn orthogonal capture
          const scornCoord = parseCtl(state.enPassantField);
          const victim = scornCoord ? state.board.get(state.enPassantField) : undefined;
          if (scornCoord && victim && victim.color !== piece.color) {
            const dq = scornCoord.q - from.q;
            const dl = scornCoord.line - from.line;
            if (dl === dir && (dq === 1 || dq === -1)) {
              const facedColumnOk = state.lastMove
                ? state.lastMove.from.q === from.q
                : true;
              if (facedColumnOk) {
                addPawnDestinationWithPromotion(
                  state,
                  {
                    from,
                    to: scornCoord,
                    piece,
                    captured: victim,
                    capturedHex: scornCoord,
                    isScornfulCapture: true,
                  },
                  moves
                );
              }
            }
          }
        }
      }
      break;
    }
  }

  return moves;
}

export function applyMoveUnchecked(state: GameState, move: Move): GameState {
  const nextBoard = new Map(state.board);

  if (move.isDelayedPromotion) {
    nextBoard.set(hexKey(move.to), {
      color: move.piece.color,
      type: move.promotion ?? move.piece.type,
    });
  } else {
    nextBoard.delete(hexKey(move.from));
    if (move.capturedHex && !hexEqual(move.capturedHex, move.to)) {
      nextBoard.delete(hexKey(move.capturedHex));
    }
    const placedPiece: HexPiece = move.promotion
      ? { color: move.piece.color, type: move.promotion }
      : move.piece;
    nextBoard.set(hexKey(move.to), placedPiece);

    if (move.castling) {
      for (const rookStep of move.castling.rooks) {
        const rookPiece = nextBoard.get(hexKey(rookStep.from));
        nextBoard.delete(hexKey(rookStep.from));
        if (rookPiece) {
          nextBoard.set(hexKey(rookStep.to), rookPiece);
        }
      }
    }
  }

  // Update castling flags
  const flags = parseCastlingFlags(state.castlingStatus);
  const sideFlags = flags[move.piece.color];
  const fromKey = hexKey(move.from);
  if (move.piece.type === 'K') {
    sideFlags.k = false;
    sideFlags.qr = false;
    sideFlags.kr = false;
  } else if (move.piece.type === 'R') {
    if (move.piece.color === 'w') {
      if (fromKey === 'C3') sideFlags.qr = false;
      if (fromKey === 'I3') sideFlags.kr = false;
    } else {
      if (fromKey === 'C25') sideFlags.qr = false;
      if (fromKey === 'I25') sideFlags.kr = false;
    }
  }
  if (move.capturedHex) {
    const capKey = hexKey(move.capturedHex);
    const oppFlags = flags[opponentOf(move.piece.color)];
    if (move.piece.color === 'w') {
      if (capKey === 'C25') oppFlags.qr = false;
      if (capKey === 'I25') oppFlags.kr = false;
    } else {
      if (capKey === 'C3') oppFlags.qr = false;
      if (capKey === 'I3') oppFlags.kr = false;
    }
  }

  // Update PDTL en passant / scornful field
  let nextEp = '-';
  if (move.doubleMoveCrossedLine !== undefined) {
    nextEp = `${hexToCtl(move.to)}@${move.doubleMoveCrossedLine}`;
  } else if (move.tripleMoveCrossedLines) {
    nextEp = `${hexToCtl(move.to)}@${move.tripleMoveCrossedLines[0]}-${move.tripleMoveCrossedLines[1]}`;
  } else if (move.isScornfulMove) {
    nextEp = hexToCtl(move.to);
  }

  const isReset = move.piece.type === 'P' || Boolean(move.captured);

  return {
    turn: opponentOf(state.turn),
    castlingStatus: formatCastlingFlags(flags),
    enPassantField: nextEp,
    halfmoveClock: isReset ? 0 : state.halfmoveClock + 1,
    moveNumber: state.turn === 'b' ? state.moveNumber + 1 : state.moveNumber,
    board: nextBoard,
    history: [...state.history, move],
    lastMove: move,
  };
}

export function findForcedDelayedPromotions(state: GameState): Move[] {
  if (isKingInCheck(state, state.turn)) return [];

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== state.turn || piece.type !== 'P') continue;
    const coord = parseCtl(key);
    if (!coord || !isPromotionHex(coord, piece.color)) continue;

    const regainable = getRegainablePromotionTypes(state, piece.color, coord);
    if (regainable.length > 0) {
      return regainable.map((promo) => ({
        from: coord,
        to: coord,
        piece,
        promotion: promo,
        isDelayedPromotion: true,
      }));
    }
  }

  return [];
}

export function generateLegalMovesFrom(state: GameState, from: HexCoord): Move[] {
  const forced = findForcedDelayedPromotions(state);
  if (forced.length > 0) {
    return forced.filter((m) => hexEqual(m.from, from));
  }

  const piece = state.board.get(hexKey(from));
  if (!piece || piece.color !== state.turn) return [];

  const pseudo = generatePseudoMovesForSquare(state, from, piece);
  return pseudo.filter((move) => {
    const next = applyMoveUnchecked(state, move);
    return !isKingInCheck(next, piece.color);
  });
}

export function generateAllPseudoMoves(state: GameState): Move[] {
  const all: Move[] = [];
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== state.turn) continue;
    const from = parseCtl(key);
    if (from) {
      all.push(...generatePseudoMovesForSquare(state, from, piece));
    }
  }
  return all;
}

export function generateAllLegalMoves(state: GameState): Move[] {
  const forced = findForcedDelayedPromotions(state);
  if (forced.length > 0) return forced;

  const all: Move[] = [];
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== state.turn) continue;
    const from = parseCtl(key);
    if (from) {
      const pseudo = generatePseudoMovesForSquare(state, from, piece);
      for (const move of pseudo) {
        const next = applyMoveUnchecked(state, move);
        if (!isKingInCheck(next, piece.color)) {
          all.push(move);
        }
      }
    }
  }
  return all;
}

export function hasAnyLegalMove(state: GameState): boolean {
  const forced = findForcedDelayedPromotions(state);
  if (forced.length > 0) return true;

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== state.turn) continue;
    const from = parseCtl(key);
    if (!from) continue;
    const pseudo = generatePseudoMovesForSquare(state, from, piece);
    for (const move of pseudo) {
      const next = applyMoveUnchecked(state, move);
      if (!isKingInCheck(next, piece.color)) {
        return true;
      }
    }
  }
  return false;
}

export function validateAndApplyMove(
  state: GameState,
  from: HexCoord,
  to: HexCoord,
  options?: { promotion?: PieceType; castlingCode?: string }
): { ok: true; state: GameState; move: Move } | { ok: false; error: string } {
  const legal = generateLegalMovesFrom(state, from);
  const candidates = legal.filter((m) => {
    if (!hexEqual(m.to, to)) return false;
    if (options?.castlingCode) {
      return m.castling?.code.toUpperCase() === options.castlingCode.toUpperCase();
    }
    if (m.castling) return false; // Castling is disambiguated via castlingCode or explicit castling action
    if (options?.promotion) {
      return m.promotion === options.promotion;
    }
    return true;
  });

  if (candidates.length === 0) {
    return {
      ok: false,
      error: `Illegal move from ${hexKey(from)} to ${hexKey(to)}.`,
    };
  }

  if (candidates.length > 1 && candidates.every((c) => c.promotion !== undefined)) {
    const opts = candidates.map((c) => `=${c.promotion}`).join(', ');
    return {
      ok: false,
      error: `Ambiguous pawn promotion from ${hexKey(from)} to ${hexKey(to)}; specify ${opts}.`,
    };
  }

  const chosen = candidates[0];
  return {
    ok: true,
    state: applyMoveUnchecked(state, chosen),
    move: chosen,
  };
}

export function validateAndApplyCastling(
  state: GameState,
  castlingCode: string
): { ok: true; state: GameState; move: Move } | { ok: false; error: string } {
  const kingHex = findKingHex(state, state.turn);
  if (!kingHex) {
    return { ok: false, error: 'King not found on board.' };
  }
  const legal = generateLegalMovesFrom(state, kingHex);
  const match = legal.find(
    (m) => m.castling?.code.toUpperCase() === castlingCode.trim().toUpperCase()
  );
  if (!match) {
    return { ok: false, error: `Castling ${castlingCode} is not legal in the current position.` };
  }
  return {
    ok: true,
    state: applyMoveUnchecked(state, match),
    move: match,
  };
}
