import {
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
  generateCescacsBoard,
  hexAdd,
  hexDistance,
  hexEqual,
  hexKey,
  isValidCtlHex,
  parseCtl,
} from './hexCoords';
import {
  doesPieceAttackHex,
  findKingHex,
  generateAllPseudoMoves,
  isHexAttackedBy,
  parseCastlingFlags,
} from './ruleEngine';
import { McCooeyEndgameAssessment, assessMcCooeyEndgame } from './endgameKnowledge';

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

// Initial setup pawn hexes (defended initial pawns are excluded from island counting)
const INITIAL_WHITE_PAWN_HEXES = new Set([
  'F8',
  'E7',
  'G7',
  'D6',
  'H6',
  'A5',
  'C5',
  'I5',
  'L5',
  'B4',
  'K4',
]);

const INITIAL_BLACK_PAWN_HEXES = new Set([
  'F20',
  'E21',
  'G21',
  'D22',
  'H22',
  'A23',
  'C23',
  'I23',
  'L23',
  'B24',
  'K24',
]);

export interface SoftPinInfo {
  readonly pinnedHex: string;
  readonly attackerHex: string;
  readonly protectedHex: string;
  readonly pinRayKeys: ReadonlySet<string>;
  readonly riskUnits: number;
}

export interface GamePhaseWeights {
  readonly opening: number;
  readonly middlegame: number;
  readonly endgame: number;
  readonly centerScalePct: number;
}

export interface PositionHeuristicFeatures {
  readonly phases: GamePhaseWeights;
  readonly activeEffectiveMobility: number;
  readonly whiteEffectiveMobility: number;
  readonly blackEffectiveMobility: number;
  readonly mobilityDiff: number;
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
  readonly troopStructureDiff: number;
  readonly openingDisciplineDiff: number;
  readonly endgamePawnDiff: number;
  readonly threatPenaltyDiff: number;
  readonly kingSafetyRightsDiff: number;
  readonly endgameAssessment: McCooeyEndgameAssessment;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function addAttackedHexesForPiece(
  state: GameState,
  from: HexCoord,
  piece: HexPiece,
  attackCounts: Map<string, number>,
  lowestAttackerCp?: Map<string, number>
): void {
  const pieceCp = PIECE_BASE_CP[piece.type];
  const bump = (coord: HexCoord) => {
    const k = hexKey(coord);
    attackCounts.set(k, (attackCounts.get(k) ?? 0) + 1);
    if (lowestAttackerCp) {
      const prev = lowestAttackerCp.get(k);
      if (prev === undefined || pieceCp < prev) {
        lowestAttackerCp.set(k, pieceCp);
      }
    }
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

export function getLowestAttackerValue(
  state: GameState,
  target: HexCoord,
  attackerColor: PieceColor
): number {
  let lowest = Infinity;
  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== attackerColor) continue;
    const cp = PIECE_BASE_CP[piece.type];
    if (cp >= lowest) continue;
    const from = parseCtl(key);
    if (from && doesPieceAttackHex(state, from, piece, target)) {
      lowest = cp;
    }
  }
  return lowest;
}

export function buildSideAttackCounts(state: GameState): {
  w: Map<string, number>;
  b: Map<string, number>;
  wLowest: Map<string, number>;
  bLowest: Map<string, number>;
} {
  const w = new Map<string, number>();
  const b = new Map<string, number>();
  const wLowest = new Map<string, number>();
  const bLowest = new Map<string, number>();

  for (const [key, piece] of state.board.entries()) {
    const coord = parseCtl(key);
    if (!coord) continue;
    if (piece.color === 'w') {
      addAttackedHexesForPiece(state, coord, piece, w, wLowest);
    } else {
      addAttackedHexesForPiece(state, coord, piece, b, bLowest);
    }
  }

  return { w, b, wLowest, bLowest };
}

/**
 * Smooth continuous 3-phase weights (Opening -> Middlegame -> Endgame):
 * - Opening: ~first 15 moves (cosine ramp), modulated down if major trades happen early.
 * - Endgame: triggered progressively when either side reaches <= 1 major + support,
 *   or 2 majors without support, or heavy material depletion.
 */
export function computeGamePhases(state: GameState): GamePhaseWeights {
  let wMajors = 0;
  let wSupport = 0;
  let wNonKingMat = 0;
  let bMajors = 0;
  let bSupport = 0;
  let bNonKingMat = 0;

  for (const piece of state.board.values()) {
    if (piece.type === 'K') continue;
    const cp = PIECE_BASE_CP[piece.type];
    const isMajor = piece.type === 'R' || piece.type === 'V' || piece.type === 'D';
    const isSupport = piece.type === 'J' || piece.type === 'N' || piece.type === 'G';
    if (piece.color === 'w') {
      wNonKingMat += cp;
      if (isMajor) wMajors++;
      if (isSupport) wSupport++;
    } else {
      bNonKingMat += cp;
      if (isMajor) bMajors++;
      if (isSupport) bSupport++;
    }
  }

  const sideEndgame = (majors: number, support: number, nonKingMat: number): number => {
    if (majors === 0) return 1;
    if (majors === 1) {
      return support <= 3 ? 1 : Math.max(0.65, 1 - (support - 3) * 0.08);
    }
    if (majors === 2) {
      return support === 0 ? 0.95 : Math.max(0.25, 0.95 - support * 0.14);
    }
    const matRatio = nonKingMat / 10400;
    return clamp01((0.6 - matRatio) * 1.4);
  };

  const eW = sideEndgame(wMajors, wSupport, wNonKingMat);
  const eB = sideEndgame(bMajors, bSupport, bNonKingMat);
  const endgame = clamp01(0.7 * Math.max(eW, eB) + 0.3 * Math.min(eW, eB));

  const moveT = clamp01((state.moveNumber - 1) / 15);
  const smoothMoveOpen = 0.5 * (1 + Math.cos(Math.PI * moveT));
  const minMatRatio = Math.min(wNonKingMat, bNonKingMat) / 10400;
  const earlyTradeFactor = clamp01((minMatRatio - 0.55) / 0.35);

  const opening = clamp01(smoothMoveOpen * earlyTradeFactor * (1 - endgame * 1.2));
  const sumOE = opening + endgame;
  const normOpen = sumOE > 1 ? opening / sumOE : opening;
  const normEnd = sumOE > 1 ? endgame / sumOE : endgame;
  const middlegame = Math.max(0, 1 - normOpen - normEnd);

  const centerScalePct = Math.round((1.15 * normOpen + 1.0 * middlegame + 0.4 * normEnd) * 100);

  return {
    opening: normOpen,
    middlegame,
    endgame: normEnd,
    centerScalePct,
  };
}

function computeSafeKingMobility(state: GameState, color: PieceColor): number {
  const kingCoord = findKingHex(state, color);
  if (!kingCoord) return 0;

  const enemy = opponentOf(color);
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

function doesPieceAttackTargetDirect(from: HexCoord, piece: HexPiece, target: HexCoord): boolean {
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
          const xDefendsY = doesPieceAttackTargetDirect(xCoord, xPiece, shieldedCoord) ? 1 : 0;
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

/**
 * 1) C'escacs Troop Structure (Pawns + Elephants):
 * - Pawn chains & Elephant-supported walls blocking columns, oblique files & diagonals
 * - Islands separated by >1 open column (no penalty for doubled pawns)
 * - Defended initial-setup pawns excluded from islands; flank undefended isolanis penalized
 * - Backward pawns (>3 hex steps behind nearest neighbor ahead & undefended by troops) form separate islands
 * - >3 islands penalize pawns in smaller islands; <=3 islands reward chains/walls (penalizing undefended structure pawns)
 * - Passed pawns rewarded
 */
function evaluateTroopStructureForSide(
  state: GameState,
  color: PieceColor,
  friendlyAttacks: ReadonlyMap<string, number>,
  phases: GamePhaseWeights
): { structureUnits: number; endgamePawnUnits: number } {
  const dir = color === 'w' ? 1 : -1;
  const enemy = opponentOf(color);
  const initialPawnSet = color === 'w' ? INITIAL_WHITE_PAWN_HEXES : INITIAL_BLACK_PAWN_HEXES;

  interface TroopNode {
    readonly key: string;
    readonly coord: HexCoord;
    readonly type: 'P' | 'E';
    readonly defendedByAny: boolean;
    defendedByTroop: boolean;
  }

  const allFriendlyPawns: TroopNode[] = [];
  const allFriendlyElephants: TroopNode[] = [];
  const allFriendlyTroops: TroopNode[] = [];
  const enemyPawns: HexCoord[] = [];

  for (const [key, piece] of state.board.entries()) {
    const coord = parseCtl(key);
    if (!coord) continue;
    if (piece.color === enemy && piece.type === 'P') {
      enemyPawns.push(coord);
      continue;
    }
    if (piece.color === color && (piece.type === 'P' || piece.type === 'E')) {
      const node: TroopNode = {
        key,
        coord,
        type: piece.type,
        defendedByAny: (friendlyAttacks.get(key) ?? 0) > 0,
        defendedByTroop: false,
      };
      allFriendlyTroops.push(node);
      if (piece.type === 'P') allFriendlyPawns.push(node);
      else allFriendlyElephants.push(node);
    }
  }

  const troopByKey = new Map<string, TroopNode>(allFriendlyTroops.map((t) => [t.key, t]));

  // Pawn chains (30° diagonal pawn->pawn defense) & Elephant-supported walls
  let pawnChainLinks = 0;
  let elephantWallLinks = 0;
  let activeUsefulElephants = 0;
  let unusedElephants = 0;

  for (const p of allFriendlyPawns) {
    // Check backward diagonal hexes from which another friendly pawn could defend p
    let defendedByPawn = false;
    for (const dq of [-1, 1] as const) {
      const sup = troopByKey.get(hexKey({ q: p.coord.q + dq, line: p.coord.line - 3 * dir }));
      if (sup && sup.type === 'P') {
        defendedByPawn = true;
        p.defendedByTroop = true;
      }
    }
    if (defendedByPawn) pawnChainLinks++;
  }

  for (const e of allFriendlyElephants) {
    let protectsPawn = false;
    let wallSupport = false;

    for (const p of allFriendlyPawns) {
      if (doesPieceAttackTargetDirect(e.coord, { color, type: 'E' }, p.coord)) {
        p.defendedByTroop = true;
        protectsPawn = true;
        wallSupport = true;
      } else if (hexDistance(e.coord, p.coord) === 1) {
        // Adjacent blocking phalanx across column/oblique file
        wallSupport = true;
        protectsPawn = true;
      }
    }

    if (protectsPawn) activeUsefulElephants++;
    else unusedElephants++;
    if (wallSupport) elephantWallLinks++;
  }

  // Passed pawns & Endgame advanced pawn evaluation
  let passedPawnUnits = 0;
  let endgamePawnAdvUnits = 0;

  for (const p of allFriendlyPawns) {
    const isPassed = !enemyPawns.some(
      (ep) =>
        Math.abs(ep.q - p.coord.q) <= 1 &&
        (color === 'w' ? ep.line > p.coord.line : ep.line < p.coord.line)
    );
    const rankProgress =
      color === 'w'
        ? Math.max(0, p.coord.line - 6) / 22
        : Math.max(0, 22 - p.coord.line) / 22;

    if (isPassed) {
      passedPawnUnits += 2 + Math.round(rankProgress * 4) + (p.defendedByAny ? 1 : 0);
      endgamePawnAdvUnits += Math.round((3 + rankProgress * 9) * (p.defendedByAny ? 1.5 : 0.7));
    } else if ((color === 'w' && p.coord.line > 8) || (color === 'b' && p.coord.line < 20)) {
      const advSteps =
        color === 'w' ? (p.coord.line - 8) / 2 : (20 - p.coord.line) / 2;
      if (p.defendedByAny) {
        endgamePawnAdvUnits += Math.round(advSteps * 1.1);
      } else {
        endgamePawnAdvUnits += Math.round(advSteps * 0.25);
      }
    }
  }

  // Participate in islands: all Elephants + Pawns EXCEPT initial-setup defended pawns
  const islandParticipants: TroopNode[] = [];
  for (const t of allFriendlyTroops) {
    if (t.type === 'P' && initialPawnSet.has(t.key) && t.defendedByAny) {
      continue;
    }
    islandParticipants.push(t);
  }

  // Detect backward pawns (>3 hex steps behind nearest neighbor ahead & undefended by troop)
  const backwardPawns: TroopNode[] = [];
  const regularParticipants: TroopNode[] = [];

  for (const t of islandParticipants) {
    if (t.type === 'P' && !t.defendedByTroop) {
      let hasNeighbor = false;
      let allNeighborsStrictlyAhead = true;
      let minDistAhead = Infinity;

      for (const other of islandParticipants) {
        if (other.key === t.key) continue;
        const dq = Math.abs(other.coord.q - t.coord.q);
        if (dq > 2) continue;
        if (dq >= 1) hasNeighbor = true;

        const isAhead =
          color === 'w' ? other.coord.line > t.coord.line : other.coord.line < t.coord.line;
        if (!isAhead) {
          allNeighborsStrictlyAhead = false;
          break;
        }
        const d = hexDistance(t.coord, other.coord);
        if (d < minDistAhead) minDistAhead = d;
      }

      if (hasNeighbor && allNeighborsStrictlyAhead && minDistAhead > 3) {
        backwardPawns.push(t);
        continue;
      }
    }
    regularParticipants.push(t);
  }

  // Group regular participants into islands separated by >1 open column (|q_next - q_prev| > 2)
  regularParticipants.sort((a, b) => a.coord.q - b.coord.q);
  const islands: TroopNode[][] = [];
  for (const node of regularParticipants) {
    const lastIsland = islands[islands.length - 1];
    if (!lastIsland) {
      islands.push([node]);
    } else {
      const prevMaxQ = lastIsland[lastIsland.length - 1].coord.q;
      if (node.coord.q - prevMaxQ <= 2) {
        lastIsland.push(node);
      } else {
        islands.push([node]);
      }
    }
  }

  for (const bw of backwardPawns) {
    islands.push([bw]);
  }

  const islandCount = islands.length;
  let structureUnits = 0;

  // Chains and Elephant-supported walls
  const wallScale = Math.max(0.35, 1 - 0.5 * phases.endgame);
  structureUnits += Math.round((pawnChainLinks * 2 + elephantWallLinks * 3) * wallScale);

  // Passed pawns
  structureUnits += passedPawnUnits;

  // Backward pawns penalty
  structureUnits -= backwardPawns.length * 2;

  // Singleton pawn islands = isolanis
  let isolatedPawnCount = 0;
  let isolatedUndefendedCount = 0;
  let undefendedStructurePawns = 0;

  for (const isl of islands) {
    if (isl.length === 1 && isl[0].type === 'P') {
      isolatedPawnCount++;
      if (!isl[0].defendedByAny) isolatedUndefendedCount++;
    } else if (isl.length >= 2) {
      for (const member of isl) {
        if (member.type === 'P' && !member.defendedByAny) {
          undefendedStructurePawns++;
        }
      }
    }
  }

  structureUnits -= isolatedPawnCount * 2 + isolatedUndefendedCount * 2;

  // >3 islands penalty on smaller islands vs <=3 islands consolidation reward
  if (islandCount > 3) {
    const sortedBySize = [...islands].sort((a, b) => b.length - a.length);
    let unconnectedPawns = 0;
    for (const smallIsl of sortedBySize.slice(3)) {
      for (const m of smallIsl) {
        if (m.type === 'P') unconnectedPawns++;
      }
    }
    structureUnits -= unconnectedPawns * 2;
  } else if (pawnChainLinks + elephantWallLinks > 0 && islandCount > 0) {
    const islandsBelowThree = Math.max(0, 3 - islandCount);
    structureUnits += islandsBelowThree * 2;
    structureUnits -= undefendedStructurePawns * 2;
  }

  // Endgame elephant usefulness vs obsolescence
  const endgameElephantUnits = activeUsefulElephants * 2 - unusedElephants * 9;
  const rawEndgamePawnUnits = endgamePawnAdvUnits + endgameElephantUnits;

  return {
    structureUnits,
    endgamePawnUnits: Math.round(rawEndgamePawnUnits * phases.endgame),
  };
}

function isRearSupportPosition(
  state: GameState,
  from: HexCoord,
  piece: HexPiece,
  enemyAttacks: ReadonlyMap<string, number>,
  friendlyAttacks: ReadonlyMap<string, number>
): { inRearZone: boolean; supportsMinor: boolean; isSafe: boolean } {
  const inRearZone =
    piece.color === 'w'
      ? piece.type === 'G' || piece.type === 'R'
        ? from.line <= 8
        : from.line <= 7
      : piece.type === 'G' || piece.type === 'R'
        ? from.line >= 20
        : from.line >= 21;

  let supportsMinor = false;
  if (inRearZone) {
    for (const [k, other] of state.board.entries()) {
      if (
        other.color !== piece.color ||
        (other.type !== 'N' && other.type !== 'J' && other.type !== 'P' && other.type !== 'E')
      ) {
        continue;
      }
      const coord = parseCtl(k);
      if (coord && doesPieceAttackHex(state, from, piece, coord)) {
        supportsMinor = true;
        break;
      }
    }
  }

  const fKey = hexKey(from);
  const eAtk = enemyAttacks.get(fKey) ?? 0;
  const fAtk = friendlyAttacks.get(fKey) ?? 0;
  const isSafe = eAtk === 0 || fAtk >= eAtk;

  return { inRearZone, supportsMinor, isSafe };
}

/**
 * 2) Opening Discipline (first ~15 moves):
 * Penalizes prematurely mobilizing Major pieces (R, V, D) and Medium pieces (G)
 * outside rear support positions; rewards safe rear support for minor pieces.
 */
function evaluateOpeningDisciplineForSide(
  state: GameState,
  color: PieceColor,
  friendlyAttacks: ReadonlyMap<string, number>,
  enemyAttacks: ReadonlyMap<string, number>
): number {
  let score = 0;

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== color) continue;
    const isMajor = piece.type === 'R' || piece.type === 'V' || piece.type === 'D';
    const isMedium = piece.type === 'G';
    if (!isMajor && !isMedium) continue;

    const coord = parseCtl(key);
    if (!coord) continue;
    const rearInfo = isRearSupportPosition(state, coord, piece, enemyAttacks, friendlyAttacks);

    if (isMajor) {
      if (!rearInfo.inRearZone) {
        const depthIntoField =
          color === 'w' ? (coord.line > 11 ? 2 : 1) : coord.line < 17 ? 2 : 1;
        score -= 2 * depthIntoField;
      } else if (rearInfo.supportsMinor && rearInfo.isSafe) {
        score += 1;
      }
    } else if (isMedium) {
      if (!rearInfo.inRearZone) {
        score -= 2;
      } else if (!rearInfo.isSafe) {
        score -= 2;
      } else if (rearInfo.supportsMinor) {
        score += 1;
      }
    }
  }

  return score;
}

/**
 * 3) Threatened Pieces Penalty:
 * Piece X under threat incurs penalty if:
 * a) undefended -> proportional to value(X)
 * b) defended, lowest attacker < value(X) -> proportional to (value(X) - minAttackerValue)
 */
function evaluateThreatPenaltyForSide(
  state: GameState,
  color: PieceColor,
  friendlyAttacks: ReadonlyMap<string, number>,
  enemyLowestAttackers: ReadonlyMap<string, number>
): number {
  let riskUnitsDiv10 = 0;

  for (const [key, piece] of state.board.entries()) {
    if (piece.color !== color || piece.type === 'K') continue;
    const minAttacker = enemyLowestAttackers.get(key);
    if (minAttacker === undefined) continue;

    const valX = PIECE_BASE_CP[piece.type];
    const isDefended = (friendlyAttacks.get(key) ?? 0) > 0;

    if (!isDefended) {
      riskUnitsDiv10 += Math.round(valX / 10);
    } else if (minAttacker < valX) {
      riskUnitsDiv10 += Math.round((valX - minAttacker) / 10);
    }
  }

  return riskUnitsDiv10;
}

const KING_RING_DELTAS: readonly HexCoord[] = [...ORTHOGONAL_DELTAS, ...DIAGONAL_DELTAS];

/**
 * 4) King Special-Move Rights, Strategic King Safety & Castling Rook Coordination:
 * Purely state-based (TT-safe) evaluation in units scaled by kingSafetyRightsWeight (default 5 cp/unit):
 *  - Retained special-move rights on G1/G27 (King's Leap, QR/KR castling, double castling KRR).
 *    Moving the King forfeits these rights, but the magnitude (~20..45 cp) never blocks sound
 *    captures or strategically favorable castlings/leaps.
 *  - Resulting King strategic shelter (own court vs exposed midfield), friendly shield on the
 *    12-hex ring, enemy attack pressure on King & ring, and post-rights mobility weakness when
 *    the King has lost special moves and becomes cramped.
 *  - Affected Rook strategic position & castling fortress: orthogonal King-Rook shelter adjacency
 *    in own court, connected Rooks along orthogonal rays, and safe Rook activation off initial
 *    corners (C3/I3 or C25/I25).
 */
function evaluateKingSafetyAndSpecialRightsForSide(
  state: GameState,
  color: PieceColor,
  kingMobility: number,
  friendlyAttacks: ReadonlyMap<string, number>,
  enemyAttacks: ReadonlyMap<string, number>,
  phases: GamePhaseWeights
): number {
  const kingCoord = findKingHex(state, color);
  if (!kingCoord) return 0;

  const kingKey = hexKey(kingCoord);
  const flags = parseCastlingFlags(state.castlingStatus)[color];
  const kingInitKey = color === 'w' ? 'G1' : 'G27';
  const qrInitKey = color === 'w' ? 'C3' : 'C25';
  const krInitKey = color === 'w' ? 'I3' : 'I25';

  // A. Retained King special-move rights (tapers in endgame so King can freely activate)
  let rightsUnits = 0;
  if (flags.k && kingKey === kingInitKey) {
    rightsUnits += 4; // King's Leap right (~20 cp)
    const qrPiece = state.board.get(qrInitKey);
    const krPiece = state.board.get(krInitKey);
    const hasQr = flags.qr && qrPiece?.color === color && qrPiece.type === 'R';
    const hasKr = flags.kr && krPiece?.color === color && krPiece.type === 'R';
    if (hasQr) rightsUnits += 2; // Queenside castling (~10 cp)
    if (hasKr) rightsUnits += 2; // Kingside castling (~10 cp)
    if (hasQr && hasKr) rightsUnits += 1; // Double castling (KRR) synergy (~5 cp)
  }

  // B. Resulting King strategic safety, shelter & post-rights mobility
  let kingSafetyUnits = 0;
  const inOwnCourt = color === 'w' ? kingCoord.line <= 8 : kingCoord.line >= 20;
  const inTransitionZone =
    color === 'w'
      ? kingCoord.line > 8 && kingCoord.line <= 10
      : kingCoord.line < 20 && kingCoord.line >= 18;

  if (inOwnCourt) {
    kingSafetyUnits += 2;
  } else if (inTransitionZone) {
    kingSafetyUnits -= 1;
  } else {
    const distPastCourt = color === 'w' ? kingCoord.line - 10 : 18 - kingCoord.line;
    kingSafetyUnits -= 4 + Math.min(4, Math.floor(distPastCourt / 2));
  }

  // Friendly shield & enemy pressure on the King and its 12-hex ring
  let shieldCount = 0;
  let forwardShields = 0;
  let ringDanger = 0;

  if ((enemyAttacks.get(kingKey) ?? 0) > 0) {
    kingSafetyUnits -= 3;
  }

  for (const d of KING_RING_DELTAS) {
    const nCoord = hexAdd(kingCoord, d);
    if (!isValidCtlHex(nCoord)) continue;
    const nKey = hexKey(nCoord);
    const occ = state.board.get(nKey);
    if (occ && occ.color === color) {
      shieldCount++;
      const isForward = color === 'w' ? nCoord.line > kingCoord.line : nCoord.line < kingCoord.line;
      if (isForward) forwardShields++;
    }
    const eAtk = enemyAttacks.get(nKey) ?? 0;
    if (eAtk > 0) {
      const fAtk = friendlyAttacks.get(nKey) ?? 0;
      ringDanger += fAtk === 0 ? 2 : 1;
    }
  }

  kingSafetyUnits += Math.min(4, shieldCount) + Math.min(2, forwardShields);
  kingSafetyUnits -= Math.min(12, ringDanger);

  // Losing special moves weakens a cramped King that has few safe ring escapes
  if (!flags.k) {
    if (kingMobility === 0) {
      kingSafetyUnits -= 4;
    } else if (kingMobility === 1) {
      kingSafetyUnits -= 2;
    } else if (kingMobility >= 4) {
      kingSafetyUnits += 2;
    }
  }

  // C. Affected Rook strategic position & castling fortress coordination
  const friendlyRooks: Array<{ key: string; coord: HexCoord; isSafe: boolean }> = [];
  for (const [rKey, piece] of state.board.entries()) {
    if (piece.color !== color || piece.type !== 'R') continue;
    const rCoord = parseCtl(rKey);
    if (!rCoord) continue;
    const eAtk = enemyAttacks.get(rKey) ?? 0;
    const fAtk = friendlyAttacks.get(rKey) ?? 0;
    friendlyRooks.push({ key: rKey, coord: rCoord, isSafe: eAtk === 0 || fAtk >= eAtk });
  }

  let fortressRookUnits = 0;
  let activeRookUnits = 0;

  // Orthogonal King-Rook shelter adjacency in own court (rewarded for KRK, KRD, and 2x for KRR)
  if (inOwnCourt) {
    for (const r of friendlyRooks) {
      if (!r.isSafe) continue;
      const dq = r.coord.q - kingCoord.q;
      const dl = r.coord.line - kingCoord.line;
      const isOrthAdj = ORTHOGONAL_DELTAS.some((d) => d.q === dq && d.line === dl);
      if (isOrthAdj) {
        fortressRookUnits += 3;
      }
    }
  }

  // Connected Rooks along an unobstructed orthogonal ray
  if (friendlyRooks.length >= 2) {
    let connected = false;
    for (let i = 0; i < friendlyRooks.length && !connected; i++) {
      for (let j = i + 1; j < friendlyRooks.length; j++) {
        if (
          doesPieceAttackHex(
            state,
            friendlyRooks[i].coord,
            { color, type: 'R' },
            friendlyRooks[j].coord
          )
        ) {
          connected = true;
          break;
        }
      }
    }
    if (connected) activeRookUnits += 3;
  }

  // Activated safe Rooks off their initial corners (C3/I3 or C25/I25) with open orthogonal reach
  let mobilizedRookBonus = 0;
  for (const r of friendlyRooks) {
    if (!r.isSafe || r.key === qrInitKey || r.key === krInitKey) continue;
    let reach = 0;
    for (const dir of ORTHOGONAL_DELTAS) {
      let cur = hexAdd(r.coord, dir);
      while (isValidCtlHex(cur)) {
        const occ = state.board.get(hexKey(cur));
        if (!occ) {
          reach++;
        } else {
          if (occ.color !== color) reach++;
          break;
        }
        cur = hexAdd(cur, dir);
      }
    }
    if (reach >= 8) {
      mobilizedRookBonus += 3;
    } else if (reach >= 5) {
      mobilizedRookBonus += 2;
    }
  }
  activeRookUnits += Math.min(6, mobilizedRookBonus);

  const rightsScale = 1 - 0.8 * phases.endgame;
  const safetyScale = 1 - phases.endgame;
  const rookActivityScale = Math.max(0.35, 1 - 0.5 * phases.endgame);

  return Math.round(
    rightsUnits * rightsScale +
      (kingSafetyUnits + fortressRookUnits) * safetyScale +
      activeRookUnits * rookActivityScale
  );
}

function computePinAndPhaseWeightedMobility(
  state: GameState,
  legalMoves: readonly Move[],
  pins: readonly SoftPinInfo[],
  phases: GamePhaseWeights,
  friendlyAttacks: ReadonlyMap<string, number>,
  enemyAttacks: ReadonlyMap<string, number>
): { effectiveMobility: number; uncoveredPinCount: number } {
  const pinMap = new Map<string, SoftPinInfo[]>();
  for (const pin of pins) {
    const list = pinMap.get(pin.pinnedHex) ?? [];
    list.push(pin);
    pinMap.set(pin.pinnedHex, list);
  }

  // Cache rear-support lookup per origin square so we inspect each Major/Medium piece once
  const pieceMobilizedFactorCache = new Map<string, number>();
  const getMobilityFactor = (move: Move): number => {
    const t = move.piece.type;
    if (t !== 'R' && t !== 'V' && t !== 'D' && t !== 'G') return 1;

    const originKey = hexKey(move.from);
    const cached = pieceMobilizedFactorCache.get(originKey);
    if (cached !== undefined) return cached;

    const info = isRearSupportPosition(
      state,
      move.from,
      move.piece,
      enemyAttacks,
      friendlyAttacks
    );

    let factor: number;
    if (t === 'G') {
      factor =
        info.inRearZone && info.supportsMinor && info.isSafe
          ? 1
          : Math.max(0.15, 1 - phases.opening * 0.85);
    } else {
      // Major pieces: in Opening ignore mobility unless participating from rear support
      factor =
        info.inRearZone && info.supportsMinor
          ? 1
          : Math.max(0, 1 - phases.opening);
    }

    pieceMobilizedFactorCache.set(originKey, factor);
    return factor;
  };

  let weightedMobility = 0;
  let uncoveredCount = 0;

  for (const move of legalMoves) {
    if (!move.castling && !move.isDelayedPromotion && pins.length > 0) {
      const pinsForOrigin = pinMap.get(hexKey(move.from));
      if (pinsForOrigin && pinsForOrigin.length > 0) {
        const toKey = hexKey(move.to);
        const uncoversProtectedPiece = pinsForOrigin.some(
          (pin) => !pin.pinRayKeys.has(toKey) && !hexEqual(move.to, parseCtl(pin.attackerHex)!)
        );
        if (uncoversProtectedPiece) {
          uncoveredCount++;
          continue;
        }
      }
    }

    weightedMobility += getMobilityFactor(move);
  }

  return {
    effectiveMobility: Math.max(0, Math.round(weightedMobility)),
    uncoveredPinCount: uncoveredCount,
  };
}

export function extractPositionHeuristicFeatures(
  state: GameState,
  precomputedActiveLegalMoves?: readonly Move[]
): PositionHeuristicFeatures {
  const attacks = buildSideAttackCounts(state);
  const phases = computeGamePhases(state);

  const whiteKingMobility = computeSafeKingMobility(state, 'w');
  const blackKingMobility = computeSafeKingMobility(state, 'b');

  const whiteOwnCourtDominance = computeOwnCourtDominance(state, 'w', attacks.w, attacks.b);
  const blackOwnCourtDominance = computeOwnCourtDominance(state, 'b', attacks.b, attacks.w);

  const whitePins = detectSoftPinsForSide(state, 'w', attacks.w);
  const blackPins = detectSoftPinsForSide(state, 'b', attacks.b);

  const whiteSoftPinUnits = whitePins.reduce((acc, p) => acc + p.riskUnits, 0);
  const blackSoftPinUnits = blackPins.reduce((acc, p) => acc + p.riskUnits, 0);

  const whiteMoves =
    state.turn === 'w' && precomputedActiveLegalMoves
      ? precomputedActiveLegalMoves
      : generateAllPseudoMoves({ ...state, turn: 'w', enPassantField: '-' });

  const blackMoves =
    state.turn === 'b' && precomputedActiveLegalMoves
      ? precomputedActiveLegalMoves
      : generateAllPseudoMoves({ ...state, turn: 'b', enPassantField: '-' });

  const wMob = computePinAndPhaseWeightedMobility(
    state,
    whiteMoves,
    whitePins,
    phases,
    attacks.w,
    attacks.b
  );
  const bMob = computePinAndPhaseWeightedMobility(
    state,
    blackMoves,
    blackPins,
    phases,
    attacks.b,
    attacks.w
  );

  const whiteTroop = evaluateTroopStructureForSide(state, 'w', attacks.w, phases);
  const blackTroop = evaluateTroopStructureForSide(state, 'b', attacks.b, phases);

  const wOpenDisc = evaluateOpeningDisciplineForSide(state, 'w', attacks.w, attacks.b);
  const bOpenDisc = evaluateOpeningDisciplineForSide(state, 'b', attacks.b, attacks.w);
  const openingDisciplineDiff = Math.round((wOpenDisc - bOpenDisc) * phases.opening);

  const wThreat = evaluateThreatPenaltyForSide(state, 'w', attacks.w, attacks.bLowest);
  const bThreat = evaluateThreatPenaltyForSide(state, 'b', attacks.b, attacks.wLowest);

  const wKingSafetyRights = evaluateKingSafetyAndSpecialRightsForSide(
    state,
    'w',
    whiteKingMobility,
    attacks.w,
    attacks.b,
    phases
  );
  const bKingSafetyRights = evaluateKingSafetyAndSpecialRightsForSide(
    state,
    'b',
    blackKingMobility,
    attacks.b,
    attacks.w,
    phases
  );

  const endgameAssessment = assessMcCooeyEndgame(state);
  const mccooeyEndgameUnits = Math.round(endgameAssessment.adjustmentCp / 10);

  const uncoveredPinMoveCount =
    state.turn === 'w' ? wMob.uncoveredPinCount : bMob.uncoveredPinCount;
  const activeEffectiveMobility =
    state.turn === 'w' ? wMob.effectiveMobility : bMob.effectiveMobility;

  return {
    phases,
    activeEffectiveMobility,
    whiteEffectiveMobility: wMob.effectiveMobility,
    blackEffectiveMobility: bMob.effectiveMobility,
    mobilityDiff: wMob.effectiveMobility - bMob.effectiveMobility,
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
    troopStructureDiff: whiteTroop.structureUnits - blackTroop.structureUnits,
    openingDisciplineDiff,
    endgamePawnDiff:
      whiteTroop.endgamePawnUnits - blackTroop.endgamePawnUnits + mccooeyEndgameUnits,
    threatPenaltyDiff: bThreat - wThreat,
    kingSafetyRightsDiff: wKingSafetyRights - bKingSafetyRights,
    endgameAssessment,
  };
}

const CENTER_F14_HEX = { q: 0, line: 14 };

/**
 * Simplified fast static evaluation designed strictly for Alpha-Beta move ordering.
 * Discards costly O(V+E) calculations reserved for Alpha-Beta / Quiescence leaves:
 *  - NO generateAllPseudoMoves (mobilityDiff)
 *  - NO buildSideAttackCounts / 169-hex attack maps
 *  - NO detectSoftPinsForSide / computeSafeKingMobility / computeOwnCourtDominance scans
 *  - NO full troop island O(N^2) grouping or full-board threat penalty scans
 *
 * Retains meaningful O(pieces) signals in a single pass over state.board:
 *  - Material + 3-color Bishop mask (+-100 cp)
 *  - Phase weights (opening / endgame / centerScalePct) + phase-scaled F14 center control
 *  - Fast Opening Discipline (R,V,D,G outside rear zone)
 *  - O(1) local Pawn chains (30° diagonal) & Elephant-wall adjacency via Map.get
 *  - Flank isolani awareness, pawn rank advancement & fast own-court / endgame King proximity
 */
export function evaluatePositionFastForOrdering(state: GameState): number {
  let score = 0;
  let rawCenterScore = 0;
  let wBishopMask = 0;
  let bBishopMask = 0;

  let wMajors = 0;
  let wSupport = 0;
  let wNonKingMat = 0;
  let bMajors = 0;
  let bSupport = 0;
  let bNonKingMat = 0;

  let wKing: HexCoord | null = null;
  let bKing: HexCoord | null = null;

  let fastOpenDisc = 0;
  let fastTroop = 0;
  let fastCourt = 0;
  let fastEndgamePawn = 0;

  const entries: [string, HexCoord, HexPiece][] = [];

  for (const [key, piece] of state.board.entries()) {
    const coord = parseCtl(key);
    if (!coord) continue;
    entries.push([key, coord, piece]);

    const sign = piece.color === 'w' ? 1 : -1;
    const cp = PIECE_BASE_CP[piece.type];
    score += sign * cp;

    const dist = hexDistance(CENTER_F14_HEX, coord);
    rawCenterScore += sign * Math.max(0, 7 - dist) * 10;

    if (piece.type === 'K') {
      if (piece.color === 'w') wKing = coord;
      else bKing = coord;
      continue;
    }

    const isMajor = piece.type === 'R' || piece.type === 'V' || piece.type === 'D';
    const isSupport = piece.type === 'J' || piece.type === 'N' || piece.type === 'G';
    if (piece.color === 'w') {
      wNonKingMat += cp;
      if (isMajor) wMajors++;
      if (isSupport) wSupport++;
    } else {
      bNonKingMat += cp;
      if (isMajor) bMajors++;
      if (isSupport) bSupport++;
    }

    if (piece.type === 'J') {
      const cBit = 1 << (((coord.line % 3) + 3) % 3);
      if (piece.color === 'w') wBishopMask |= cBit;
      else bBishopMask |= cBit;
    }

    // Fast court presence (+12 own court, -20 intruder in enemy court)
    if (coord.line <= 8) {
      fastCourt += piece.color === 'w' ? 12 : -20;
    } else if (coord.line >= 20) {
      fastCourt += piece.color === 'b' ? -12 : 20;
    }
  }

  if (wBishopMask === 0x07) score += 100;
  if (bBishopMask === 0x07) score -= 100;

  const sideEndgameFast = (majors: number, support: number, nonKingMat: number): number => {
    if (majors === 0) return 1;
    if (majors === 1) return support <= 3 ? 1 : Math.max(0.65, 1 - (support - 3) * 0.08);
    if (majors === 2) return support === 0 ? 0.95 : Math.max(0.25, 0.95 - support * 0.14);
    return clamp01((0.6 - nonKingMat / 10400) * 1.4);
  };

  const eW = sideEndgameFast(wMajors, wSupport, wNonKingMat);
  const eB = sideEndgameFast(bMajors, bSupport, bNonKingMat);
  const endgame = clamp01(0.7 * Math.max(eW, eB) + 0.3 * Math.min(eW, eB));

  const moveT = clamp01((state.moveNumber - 1) / 15);
  const smoothMoveOpen = 0.5 * (1 + Math.cos(Math.PI * moveT));
  const minMatRatio = Math.min(wNonKingMat, bNonKingMat) / 10400;
  const earlyTradeFactor = clamp01((minMatRatio - 0.55) / 0.35);
  const opening = clamp01(smoothMoveOpen * earlyTradeFactor * (1 - endgame * 1.2));
  const sumOE = opening + endgame;
  const normOpen = sumOE > 1 ? opening / sumOE : opening;
  const normEnd = sumOE > 1 ? endgame / sumOE : endgame;
  const middlegame = Math.max(0, 1 - normOpen - normEnd);
  const centerScalePct = Math.round((1.15 * normOpen + 1.0 * middlegame + 0.4 * normEnd) * 100);

  score += Math.trunc((rawCenterScore * centerScalePct) / 100);
  score += fastCourt;

  for (const [key, coord, piece] of entries) {
    const sign = piece.color === 'w' ? 1 : -1;
    const dir = piece.color === 'w' ? 1 : -1;

    // Fast Opening Discipline (Major/Medium outside rear zone; Rooks allowed across own court <=8/>=20)
    if (normOpen > 0.05) {
      if (piece.type === 'R' || piece.type === 'V' || piece.type === 'D') {
        const inRear =
          piece.color === 'w'
            ? piece.type === 'R'
              ? coord.line <= 8
              : coord.line <= 7
            : piece.type === 'R'
              ? coord.line >= 20
              : coord.line >= 21;
        if (!inRear) {
          const deep = piece.color === 'w' ? (coord.line > 11 ? 2 : 1) : coord.line < 17 ? 2 : 1;
          fastOpenDisc -= sign * 40 * deep;
        } else {
          fastOpenDisc += sign * 12;
        }
      } else if (piece.type === 'G') {
        const inRear = piece.color === 'w' ? coord.line <= 8 : coord.line >= 20;
        if (!inRear) fastOpenDisc -= sign * 35;
        else fastOpenDisc += sign * 10;
      }
    }

    // O(1) Local Pawn Chains, Elephant Support & Pawn Advancement
    if (piece.type === 'P') {
      let localSupport = 0;
      for (const dq of [-1, 1] as const) {
        const supP = state.board.get(hexKey({ q: coord.q + dq, line: coord.line - 3 * dir }));
        if (supP && supP.color === piece.color && (supP.type === 'P' || supP.type === 'E')) {
          localSupport += supP.type === 'E' ? 40 : 28;
        }
        const adjE = state.board.get(hexKey({ q: coord.q + dq, line: coord.line - dir }));
        if (adjE && adjE.color === piece.color && adjE.type === 'E') {
          localSupport += 32;
        }
      }
      const backE = state.board.get(hexKey({ q: coord.q, line: coord.line - 2 * dir }));
      if (backE && backE.color === piece.color && backE.type === 'E') {
        localSupport += 35;
      }

      // Penalty for unmoved isolated flank pawns (A5/L5/A23/L23)
      if (
        (piece.color === 'w' && (key === 'A5' || key === 'L5')) ||
        (piece.color === 'b' && (key === 'A23' || key === 'L23'))
      ) {
        if (localSupport === 0) fastTroop -= sign * 45;
      } else {
        fastTroop += sign * localSupport;
      }

      const advSteps =
        piece.color === 'w'
          ? Math.max(0, (coord.line - 7) / 2)
          : Math.max(0, (21 - coord.line) / 2);
      if (advSteps > 0) {
        fastEndgamePawn += sign * Math.round(advSteps * (4 + 14 * normEnd));
      }
    } else if (piece.type === 'E') {
      const f1 = state.board.get(hexKey({ q: coord.q, line: coord.line + 2 * dir }));
      const supportsPawn =
        (f1?.color === piece.color && f1.type === 'P') ||
        state.board.get(hexKey({ q: coord.q + 1, line: coord.line + 3 * dir }))?.type === 'P' ||
        state.board.get(hexKey({ q: coord.q - 1, line: coord.line + 3 * dir }))?.type === 'P';
      if (supportsPawn) {
        fastTroop += sign * 30;
      } else if (normEnd > 0.35) {
        fastEndgamePawn -= sign * Math.round(60 * normEnd);
      }
    }
  }

  score += Math.round(fastOpenDisc * normOpen) + fastTroop + fastEndgamePawn;

  // Fast King safety & special-move rights (Opening/Middlegame) vs Endgame centralization
  if (wKing && bKing) {
    const midOpen = 1 - normEnd;
    if (wKing.line <= 8) score += Math.round(30 * midOpen);
    if (bKing.line >= 20) score -= Math.round(30 * midOpen);

    const cFlags = parseCastlingFlags(state.castlingStatus);
    const rightsScale = 1 - 0.8 * normEnd;
    if (cFlags.w.k && hexKey(wKing) === 'G1') {
      const wRightsCp =
        20 + (cFlags.w.qr ? 10 : 0) + (cFlags.w.kr ? 10 : 0) + (cFlags.w.qr && cFlags.w.kr ? 5 : 0);
      score += Math.round(wRightsCp * rightsScale);
    }
    if (cFlags.b.k && hexKey(bKing) === 'G27') {
      const bRightsCp =
        20 + (cFlags.b.qr ? 10 : 0) + (cFlags.b.kr ? 10 : 0) + (cFlags.b.qr && cFlags.b.kr ? 5 : 0);
      score -= Math.round(bRightsCp * rightsScale);
    }

    if (normEnd > 0.25) {
      const wDistCenter = hexDistance(CENTER_F14_HEX, wKing);
      const bDistCenter = hexDistance(CENTER_F14_HEX, bKing);
      score += Math.round((bDistCenter - wDistCenter) * 18 * normEnd);
    }
  }

  return score;
}

export interface FastNodePhaseContext {
  readonly opening: number;
  readonly endgame: number;
  readonly centerScalePct: number;
  readonly friendlyBishopColorMask: number;
  readonly enemyBishopColorMask: number;
}

/**
 * Computes compact per-node phase and bishop-color context once per Alpha-Beta interior node.
 */
export function extractFastNodePhaseContext(state: GameState): FastNodePhaseContext {
  let wMajors = 0;
  let wSupport = 0;
  let wNonKingMat = 0;
  let bMajors = 0;
  let bSupport = 0;
  let bNonKingMat = 0;
  let wBishopMask = 0;
  let bBishopMask = 0;

  for (const [key, piece] of state.board.entries()) {
    if (piece.type === 'K') continue;
    const cp = PIECE_BASE_CP[piece.type];
    const isMajor = piece.type === 'R' || piece.type === 'V' || piece.type === 'D';
    const isSupport = piece.type === 'J' || piece.type === 'N' || piece.type === 'G';
    if (piece.color === 'w') {
      wNonKingMat += cp;
      if (isMajor) wMajors++;
      if (isSupport) wSupport++;
      if (piece.type === 'J') {
        const c = parseCtl(key);
        if (c) wBishopMask |= 1 << (((c.line % 3) + 3) % 3);
      }
    } else {
      bNonKingMat += cp;
      if (isMajor) bMajors++;
      if (isSupport) bSupport++;
      if (piece.type === 'J') {
        const c = parseCtl(key);
        if (c) bBishopMask |= 1 << (((c.line % 3) + 3) % 3);
      }
    }
  }

  const sideEndgame = (majors: number, support: number, nonKingMat: number): number => {
    if (majors === 0) return 1;
    if (majors === 1) return support <= 3 ? 1 : Math.max(0.65, 1 - (support - 3) * 0.08);
    if (majors === 2) return support === 0 ? 0.95 : Math.max(0.25, 0.95 - support * 0.14);
    return clamp01((0.6 - nonKingMat / 10400) * 1.4);
  };

  const eW = sideEndgame(wMajors, wSupport, wNonKingMat);
  const eB = sideEndgame(bMajors, bSupport, bNonKingMat);
  const endgame = clamp01(0.7 * Math.max(eW, eB) + 0.3 * Math.min(eW, eB));

  const moveT = clamp01((state.moveNumber - 1) / 15);
  const smoothMoveOpen = 0.5 * (1 + Math.cos(Math.PI * moveT));
  const minMatRatio = Math.min(wNonKingMat, bNonKingMat) / 10400;
  const earlyTradeFactor = clamp01((minMatRatio - 0.55) / 0.35);
  const opening = clamp01(smoothMoveOpen * earlyTradeFactor * (1 - endgame * 1.2));
  const sumOE = opening + endgame;
  const normOpen = sumOE > 1 ? opening / sumOE : opening;
  const normEnd = sumOE > 1 ? endgame / sumOE : endgame;
  const middlegame = Math.max(0, 1 - normOpen - normEnd);
  const centerScalePct = Math.round((1.15 * normOpen + 1.0 * middlegame + 0.4 * normEnd) * 100);

  return {
    opening: normOpen,
    endgame: normEnd,
    centerScalePct,
    friendlyBishopColorMask: state.turn === 'w' ? wBishopMask : bBishopMask,
    enemyBishopColorMask: state.turn === 'w' ? bBishopMask : wBishopMask,
  };
}

/**
 * O(1) incremental positional delta for fast Alpha-Beta move ordering (zero board Map cloning).
 * Estimates the simplified static evaluation change caused by `move` from `state.turn`'s POV:
 *  - Material & promotion delta
 *  - Phase-scaled F14 center control delta
 *  - Opening discipline delta for R, V, D, G
 *  - O(1) local Pawn chain / Elephant-wall link & flank isolani rescue delta
 *  - Own-court & endgame Pawn advancement / King safety delta
 */
export function scoreMoveFastIncremental(
  state: GameState,
  move: Move,
  phaseCtx: FastNodePhaseContext
): number {
  let delta = 0;
  const color = move.piece.color ?? state.turn;
  const dir = color === 'w' ? 1 : -1;

  // 1. Capture & promotion material
  if (move.captured) {
    delta += PIECE_BASE_CP[move.captured.type];
  }
  if (move.promotion) {
    delta += PIECE_BASE_CP[move.promotion] - PIECE_BASE_CP.P;
    if (move.promotion === 'J') {
      const bit = 1 << (((move.to.line % 3) + 3) % 3);
      if ((phaseCtx.friendlyBishopColorMask | bit) === 0x07 && phaseCtx.friendlyBishopColorMask !== 0x07) {
        delta += 100;
      }
    }
  }

  // 2. Phase-scaled F14 center control delta
  const fromDist = hexDistance(CENTER_F14_HEX, move.from);
  const toDist = hexDistance(CENTER_F14_HEX, move.to);
  const rawCenterDelta =
    (Math.max(0, 7 - toDist) - Math.max(0, 7 - fromDist)) * 10;
  delta += Math.trunc((rawCenterDelta * phaseCtx.centerScalePct) / 100);

  // 3. Fast Opening Discipline (R, V, D, G)
  const effectiveType = move.promotion ?? move.piece.type;
  if (phaseCtx.opening > 0.05) {
    const isMajor = effectiveType === 'R' || effectiveType === 'V' || effectiveType === 'D';
    if (isMajor) {
      const fromRear =
        color === 'w'
          ? effectiveType === 'R'
            ? move.from.line <= 8
            : move.from.line <= 7
          : effectiveType === 'R'
            ? move.from.line >= 20
            : move.from.line >= 21;
      const toRear =
        color === 'w'
          ? effectiveType === 'R'
            ? move.to.line <= 8
            : move.to.line <= 7
          : effectiveType === 'R'
            ? move.to.line >= 20
            : move.to.line >= 21;
      if (fromRear && !toRear) {
        const deep = color === 'w' ? (move.to.line > 11 ? 2 : 1) : move.to.line < 17 ? 2 : 1;
        delta -= Math.round(52 * deep * phaseCtx.opening);
      } else if (!fromRear && toRear) {
        delta += Math.round(52 * phaseCtx.opening);
      }
    } else if (effectiveType === 'G') {
      const fromRear = color === 'w' ? move.from.line <= 8 : move.from.line >= 20;
      const toRear = color === 'w' ? move.to.line <= 8 : move.to.line >= 20;
      if (fromRear && !toRear) delta -= Math.round(45 * phaseCtx.opening);
      else if (!fromRear && toRear) delta += Math.round(45 * phaseCtx.opening);
    }
  }

  // 4. O(1) Local Pawn / Elephant chain & flank connection delta
  if (effectiveType === 'P') {
    const fromKey = hexKey(move.from);
    if (
      (color === 'w' && (fromKey === 'A5' || fromKey === 'L5')) ||
      (color === 'b' && (fromKey === 'A23' || fromKey === 'L23'))
    ) {
      delta += 40; // Rescue isolated flank pawn
    }
    let toSupport = 0;
    for (const dq of [-1, 1] as const) {
      const backP = state.board.get(hexKey({ q: move.to.q + dq, line: move.to.line - 3 * dir }));
      if (backP && backP.color === color && (backP.type === 'P' || backP.type === 'E')) {
        toSupport += backP.type === 'E' ? 40 : 28;
      }
      const frontP = state.board.get(hexKey({ q: move.to.q + dq, line: move.to.line + 3 * dir }));
      if (frontP && frontP.color === color && frontP.type === 'P') {
        toSupport += 24;
      }
      const adjE = state.board.get(hexKey({ q: move.to.q + dq, line: move.to.line - dir }));
      if (adjE && adjE.color === color && adjE.type === 'E') {
        toSupport += 32;
      }
    }
    const backE = state.board.get(hexKey({ q: move.to.q, line: move.to.line - 2 * dir }));
    if (backE && backE.color === color && backE.type === 'E') {
      toSupport += 35;
    }
    delta += toSupport;

    const advDelta = color === 'w' ? (move.to.line - move.from.line) / 2 : (move.from.line - move.to.line) / 2;
    if (advDelta > 0) {
      delta += Math.round(advDelta * (5 + 14 * phaseCtx.endgame));
    }
  } else if (effectiveType === 'E') {
    const f1 = state.board.get(hexKey({ q: move.to.q, line: move.to.line + 2 * dir }));
    const dL = state.board.get(hexKey({ q: move.to.q - 1, line: move.to.line + 3 * dir }));
    const dR = state.board.get(hexKey({ q: move.to.q + 1, line: move.to.line + 3 * dir }));
    if (
      (f1?.color === color && f1.type === 'P') ||
      (dL?.color === color && dL.type === 'P') ||
      (dR?.color === color && dR.type === 'P')
    ) {
      delta += 32;
    }
  } else if (effectiveType === 'K') {
    const cFlags = parseCastlingFlags(state.castlingStatus)[color];
    const rightsScale = 1 - 0.8 * phaseCtx.endgame;
    const midOpen = 1 - phaseCtx.endgame;

    // Penalize forfeiting special-move rights when moving an unmoved King
    if (cFlags.k) {
      const lostRightsCp =
        20 + (cFlags.qr ? 10 : 0) + (cFlags.kr ? 10 : 0) + (cFlags.qr && cFlags.kr ? 5 : 0);
      delta -= Math.round(lostRightsCp * rightsScale);
    }

    // Castling offsets rights loss with Rook fortress coordination (stronger for double castling KRR)
    if (move.castling) {
      const rookCount = move.castling.rooks.length;
      delta += Math.round((rookCount >= 2 ? 75 : 55) * midOpen);
    }

    const fromOwnCourt = color === 'w' ? move.from.line <= 8 : move.from.line >= 20;
    const toOwnCourt = color === 'w' ? move.to.line <= 8 : move.to.line >= 20;
    if (fromOwnCourt && !toOwnCourt) {
      delta -= Math.round(35 * midOpen);
    } else if (!fromOwnCourt && toOwnCourt) {
      delta += Math.round(25 * midOpen);
    }
  }

  return delta;
}


