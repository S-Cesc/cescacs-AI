import { GameState, HexPiece, Move, PieceColor, PieceType, opponentOf } from './gameState';
import {
  DIAGONAL_DELTAS,
  HexCoord,
  KNIGHT_DELTAS,
  ORTHOGONAL_DELTAS,
  generateCescacsBoard,
  hexAdd,
  hexEqual,
  hexKey,
  isValidCtlHex,
  parseCtl,
} from './hexCoords';
import {
  findKingHex,
  generateAllLegalMoves,
  isHexAttackedBy,
} from './ruleEngine';

export const PIECE_BASE_CP: Record<PieceType, number> = {
  P: 100,
  E: 200,
  J: 300,
  N: 400,
  G: 800,
  R: 1000,
  V: 1500,
  D: 1600,
  K: 20000,
};

const ALL_HEXES = generateCescacsBoard();
const WHITE_COURT_HEXES = ALL_HEXES.filter((c) => c.line <= 8).map((c) => hexKey(c));
const BLACK_COURT_HEXES = ALL_HEXES.filter((c) => c.line >= 20).map((c) => hexKey(c));

export interface SoftPinInfo {
  readonly pinnedHex: string;
  readonly attackerHex: string;
  readonly protectedHex: string;
  readonly pinRayKeys: ReadonlySet<string>;
  readonly riskUnits: number;
}

export interface PositionHeuristicFeatures {
  readonly activeEffectiveMobility: number;
  readonly whiteKingMobility: number;
  readonly blackKingMobility: number;
  readonly kingMobilityDiff: number;
  readonly whiteOwnCourtDominance: number;
  readonly blackOwnCourtDominance: number;
  readonly ownCourtDiff: number;
  readonly whiteSoftPinUnits: number;
  readonly blackSoftPinUnits: number;
  readonly softPinDiff: number;
  readonly uncoveredPinMoveCount: number;
}

function addAttackedHexesForPiece(
  state: GameState,
  from: HexCoord,
  piece: HexPiece,
  attackCounts: Map<string, number>
): void {
  const bump = (coord: HexCoord) => {
    const k = hexKey(coord);
    attackCounts.set(k, (attackCounts.get(k) ?? 0) + 1);
  };

  const traceRays = (deltas: readonly HexCoord[]) => {
    for (const dir of deltas) {
      let cur = hexAdd(from, dir);
      while (isValidCtlHex(cur)) {
        bump(cur);
        if (state.board.has(hexKey(cur))) break;
        cur = hexAdd(cur, dir);
      }
    }
  };

  const traceJumps = (deltas: readonly HexCoord[]) => {
    for (const d of deltas) {
      const cur = hexAdd(from, d);
      if (isValidCtlHex(cur)) bump(cur);
    }
  };

  switch (piece.type) {
    case 'P': {
      const dir = piece.color === 'w' ? 1 : -1;
      for (const dq of [-1, 1] as const) {
        const cap: HexCoord = { q: from.q + dq, line: from.line + 3 * dir };
        if (isValidCtlHex(cap)) bump(cap);
      }
      break;
    }
    case 'E': {
      const dir = piece.color === 'w' ? 1 : -1;
      const f1: HexCoord = { q: from.q, line: from.line + 2 * dir };
      if (isValidCtlHex(f1)) {
        bump(f1);
        if (!state.board.has(hexKey(f1))) {
          const f2: HexCoord = { q: from.q, line: from.line + 4 * dir };
          if (isValidCtlHex(f2)) bump(f2);
        }
      }
      traceJumps([
        { q: 1, line: 3 },
        { q: -1, line: 3 },
        { q: 1, line: -3 },
        { q: -1, line: -3 },
      ]);
      break;
    }
    case 'J':
      traceRays(DIAGONAL_DELTAS);
      break;
    case 'N':
      traceJumps(KNIGHT_DELTAS);
      break;
    case 'G':
      traceRays(DIAGONAL_DELTAS);
      traceJumps(KNIGHT_DELTAS);
      break;
    case 'R':
      traceRays(ORTHOGONAL_DELTAS);
      break;
    case 'V':
      traceRays(ORTHOGONAL_DELTAS);
      traceJumps(KNIGHT_DELTAS);
      break;
    case 'D':
      traceRays(ORTHOGONAL_DELTAS);
      traceRays(DIAGONAL_DELTAS);
      break;
    case 'K':
      traceJumps(ORTHOGONAL_DELTAS);
      traceJumps(DIAGONAL_DELTAS);
      break;
  }
}

export function buildSideAttackCounts(state: GameState): {
  w: Map<string, number>;
  b: Map<string, number>;
} {
  const w = new Map<string, number>();
  const b = new Map<string, number>();

  for (const [key, piece] of state.board.entries()) {
    const coord = parseCtl(key);
    if (!coord) continue;
    addAttackedHexesForPiece(state, coord, piece, piece.color === 'w' ? w : b);
  }

  return { w, b };
}

function computeSafeKingMobility(state: GameState, color: PieceColor): number {
  const kingCoord = findKingHex(state, color);
  if (!kingCoord) return 0;

  const enemy = opponentOf(color);
  // Temporarily remove the King so sliding rays through the King's square are detected accurately
  const boardWithoutKing = new Map(state.board);
  boardWithoutKing.delete(hexKey(kingCoord));
  const stateWithoutKing: GameState = { ...state, board: boardWithoutKing };

  let safeMoves = 0;
  const kingSteps = [...ORTHOGONAL_DELTAS, ...DIAGONAL_DELTAS];
  for (const d of kingSteps) {
    const target = hexAdd(kingCoord, d);
    if (!isValidCtlHex(target)) continue;
    const occ = state.board.get(hexKey(target));
    if (occ && occ.color === color) continue;
    if (!isHexAttackedBy(stateWithoutKing, target, enemy)) {
      safeMoves++;
    }
  }

  return safeMoves;
}

function computeOwnCourtDominance(
  state: GameState,
  color: PieceColor,
  friendlyAttacks: ReadonlyMap<string, number>,
  enemyAttacks: ReadonlyMap<string, number>
): number {
  const courtHexes = color === 'w' ? WHITE_COURT_HEXES : BLACK_COURT_HEXES;
  let dom = 0;

  for (const key of courtHexes) {
    const occ = state.board.get(key);
    const fAtk = friendlyAttacks.get(key) ?? 0;
    const eAtk = enemyAttacks.get(key) ?? 0;

    if (occ) {
      if (occ.color === color) {
        dom += 1;
      } else {
        // Enemy occupation inside our court penalizes court control strongly
        dom -= 2;
      }
    }

    if (fAtk > 0) {
      dom += 1;
    }
    if (eAtk > fAtk) {
      dom -= 1;
    }
  }

  return dom;
}

function doesPieceAttackTargetHex(from: HexCoord, piece: HexPiece, target: HexCoord): boolean {
  const dq = target.q - from.q;
  const dl = target.line - from.line;
  switch (piece.type) {
    case 'P': {
      const dir = piece.color === 'w' ? 1 : -1;
      return dl === 3 * dir && (dq === 1 || dq === -1);
    }
    case 'E': {
      const dir = piece.color === 'w' ? 1 : -1;
      return (
        (dq === 0 && (dl === 2 * dir || dl === 4 * dir)) ||
        ((dq === 1 || dq === -1) && (dl === 3 || dl === -3))
      );
    }
    case 'N':
      return KNIGHT_DELTAS.some((d) => d.q === dq && d.line === dl);
    case 'K':
      return (
        ORTHOGONAL_DELTAS.some((d) => d.q === dq && d.line === dl) ||
        DIAGONAL_DELTAS.some((d) => d.q === dq && d.line === dl)
      );
    default:
      // Sliders along the same pin ray that do not jump over X cannot defend Y behind X, except D/R/J/G/V orthogonal/diagonal adjacents
      return false;
  }
}

export function detectSoftPinsForSide(
  state: GameState,
  color: PieceColor,
  friendlyAttacks: ReadonlyMap<string, number>
): SoftPinInfo[] {
  const enemy = opponentOf(color);
  const pins: SoftPinInfo[] = [];

  const scanAxisPairs = (
    deltas: readonly HexCoord[],
    sliderTypes: ReadonlySet<PieceType>
  ) => {
    for (const [xKey, xPiece] of state.board.entries()) {
      if (xPiece.color !== color || xPiece.type === 'K') continue;
      const xCoord = parseCtl(xKey);
      if (!xCoord) continue;

      for (let i = 0; i < deltas.length; i += 2) {
        const dirA = deltas[i];
        const dirB = deltas[i + 1];

        for (const [towardsAttacker, towardsShielded] of [
          [dirA, dirB],
          [dirB, dirA],
        ] as const) {
          // 1. Find first piece in direction towards potential enemy slider
          let attackerCoord: HexCoord | null = null;
          let attackerPiece: HexPiece | null = null;
          const rayKeys = new Set<string>([xKey]);

          let cur = hexAdd(xCoord, towardsAttacker);
          while (isValidCtlHex(cur)) {
            const k = hexKey(cur);
            rayKeys.add(k);
            const occ = state.board.get(k);
            if (occ) {
              if (occ.color === enemy && sliderTypes.has(occ.type)) {
                attackerCoord = cur;
                attackerPiece = occ;
              }
              break;
            }
            cur = hexAdd(cur, towardsAttacker);
          }

          if (!attackerCoord || !attackerPiece) continue;

          // 2. Find first piece behind X in opposite direction (potential shielded valuable piece Y)
          let shieldedCoord: HexCoord | null = null;
          let shieldedPiece: HexPiece | null = null;
          cur = hexAdd(xCoord, towardsShielded);
          while (isValidCtlHex(cur)) {
            const k = hexKey(cur);
            const occ = state.board.get(k);
            if (occ) {
              if (occ.color === color && occ.type !== 'K') {
                shieldedCoord = cur;
                shieldedPiece = occ;
              }
              break;
            }
            rayKeys.add(k);
            cur = hexAdd(cur, towardsShielded);
          }

          if (!shieldedCoord || !shieldedPiece) continue;

          const valX = PIECE_BASE_CP[xPiece.type];
          const valY = PIECE_BASE_CP[shieldedPiece.type];
          const valA = PIECE_BASE_CP[attackerPiece.type];

          const yKey = hexKey(shieldedCoord);
          const rawDefenders = friendlyAttacks.get(yKey) ?? 0;
          const xDefendsY = doesPieceAttackTargetHex(xCoord, xPiece, shieldedCoord) ? 1 : 0;
          const defendersExcludingX = Math.max(0, rawDefenders - xDefendsY);

          const exposesHigherUndefended = valY > valX && defendersExcludingX === 0;
          const exposesToLowerAttacker = valA < valY;

          if (exposesHigherUndefended || exposesToLowerAttacker) {
            const netRiskCp =
              defendersExcludingX > 0 ? Math.max(100, valY - valA) : valY;
            const riskUnits = Math.min(6, Math.max(1, Math.round(netRiskCp / 300)));

            pins.push({
              pinnedHex: xKey,
              attackerHex: hexKey(attackerCoord),
              protectedHex: yKey,
              pinRayKeys: rayKeys,
              riskUnits,
            });
          }
        }
      }
    }
  };

  scanAxisPairs(ORTHOGONAL_DELTAS, new Set<PieceType>(['R', 'V', 'D']));
  scanAxisPairs(DIAGONAL_DELTAS, new Set<PieceType>(['J', 'G', 'D']));

  return pins;
}

export function extractPositionHeuristicFeatures(
  state: GameState,
  precomputedActiveLegalMoves?: readonly Move[]
): PositionHeuristicFeatures {
  const attacks = buildSideAttackCounts(state);

  const whiteKingMobility = computeSafeKingMobility(state, 'w');
  const blackKingMobility = computeSafeKingMobility(state, 'b');

  const whiteOwnCourtDominance = computeOwnCourtDominance(state, 'w', attacks.w, attacks.b);
  const blackOwnCourtDominance = computeOwnCourtDominance(state, 'b', attacks.b, attacks.w);

  const whitePins = detectSoftPinsForSide(state, 'w', attacks.w);
  const blackPins = detectSoftPinsForSide(state, 'b', attacks.b);

  const whiteSoftPinUnits = whitePins.reduce((acc, p) => acc + p.riskUnits, 0);
  const blackSoftPinUnits = blackPins.reduce((acc, p) => acc + p.riskUnits, 0);

  const activeLegalMoves = precomputedActiveLegalMoves ?? generateAllLegalMoves(state);
  const activePins = state.turn === 'w' ? whitePins : blackPins;
  const activePinMap = new Map<string, SoftPinInfo[]>();
  for (const pin of activePins) {
    const list = activePinMap.get(pin.pinnedHex) ?? [];
    list.push(pin);
    activePinMap.set(pin.pinnedHex, list);
  }

  let uncoveredPinMoveCount = 0;
  for (const move of activeLegalMoves) {
    if (move.castling || move.isDelayedPromotion) continue;
    const pinsForOrigin = activePinMap.get(hexKey(move.from));
    if (!pinsForOrigin || pinsForOrigin.length === 0) continue;

    const toKey = hexKey(move.to);
    const uncoversProtectedPiece = pinsForOrigin.some(
      (pin) => !pin.pinRayKeys.has(toKey) && !hexEqual(move.to, parseCtl(pin.attackerHex)!)
    );
    if (uncoversProtectedPiece) {
      uncoveredPinMoveCount++;
    }
  }

  const activeEffectiveMobility = Math.max(
    0,
    activeLegalMoves.length - uncoveredPinMoveCount
  );

  return {
    activeEffectiveMobility,
    whiteKingMobility,
    blackKingMobility,
    kingMobilityDiff: whiteKingMobility - blackKingMobility,
    whiteOwnCourtDominance,
    blackOwnCourtDominance,
    ownCourtDiff: whiteOwnCourtDominance - blackOwnCourtDominance,
    whiteSoftPinUnits,
    blackSoftPinUnits,
    softPinDiff: blackSoftPinUnits - whiteSoftPinUnits,
    uncoveredPinMoveCount,
  };
}
