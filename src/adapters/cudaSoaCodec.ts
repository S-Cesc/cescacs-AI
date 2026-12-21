import { EvaluatorWeights } from '../application/ports';
import { GameState, PieceType } from '../core/gameState';
import { extractPositionHeuristicFeatures } from '../core/heuristicFeatures';
import { generateCescacsBoard, hexToCtl } from '../core/hexCoords';

export const CESC_PACKET_MAGIC = 0x43534543; // "CESC"
export const CESC_PACKET_VERSION = 4;
export const CESC_HEADER_BYTES = 32;
export const CESC_WEIGHTS_BYTES = 80;
export const CESC_NUM_HEXES = 169;
export const CESC_WARP_SIZE = 32;

const PIECE_CODE_MAP: Record<PieceType, number> = {
  P: 1,
  E: 2,
  J: 3,
  N: 4,
  G: 5,
  R: 6,
  V: 7,
  D: 8,
  K: 9,
};

const WEIGHT_PIECE_ORDER: readonly PieceType[] = ['P', 'E', 'J', 'N', 'G', 'R', 'V', 'D', 'K'];

// Precomputed CTL -> [0..168] index matching generateCescacsBoard() and cuda/cescacs_eval.cu
const BOARD_HEX_ORDER = generateCescacsBoard().map(hexToCtl);

export interface SoABatchMetadata {
  readonly batchSize: number;
  readonly pitch: number;
  readonly totalBytes: number;
  readonly includeExactMobility: boolean;
}

export function computeWarpAlignedPitch(batchSize: number): number {
  if (batchSize <= 0) return 0;
  return Math.ceil(batchSize / CESC_WARP_SIZE) * CESC_WARP_SIZE;
}

export function encodeSoABatch(
  states: readonly GameState[],
  weights: EvaluatorWeights,
  options?: { includeExactMobility?: boolean }
): { packet: Uint8Array<ArrayBuffer>; meta: SoABatchMetadata } {
  const batchSize = states.length;
  const pitch = computeWarpAlignedPitch(batchSize);
  const includeExactMobility = options?.includeExactMobility ?? true;

  const turnsBytes = pitch;
  const i16Bytes = pitch * 2;
  const planesBytes = pitch * CESC_NUM_HEXES;
  const totalBytes =
    CESC_HEADER_BYTES +
    CESC_WEIGHTS_BYTES +
    turnsBytes +
    10 * i16Bytes +
    planesBytes;

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // 1. Header (32 bytes, little-endian)
  view.setUint32(0, CESC_PACKET_MAGIC, true);
  view.setUint32(4, CESC_PACKET_VERSION, true);
  view.setUint32(8, batchSize, true);
  view.setUint32(12, pitch, true);
  view.setUint32(16, CESC_NUM_HEXES, true);
  view.setUint32(20, includeExactMobility ? 1 : 0, true);
  view.setUint32(24, 0, true);
  view.setUint32(28, 0, true);

  // 2. Weights (80 bytes = 20 x int32 little-endian)
  let wOffset = CESC_HEADER_BYTES;
  for (const pieceType of WEIGHT_PIECE_ORDER) {
    view.setInt32(wOffset, weights.material[pieceType], true);
    wOffset += 4;
  }
  view.setInt32(wOffset, weights.threeBishopBonus, true);
  view.setInt32(wOffset + 4, weights.centerControlBonusPerRing, true);
  view.setInt32(wOffset + 8, weights.mobilityWeight, true);
  view.setInt32(wOffset + 12, weights.kingMobilityWeight, true);
  view.setInt32(wOffset + 16, weights.ownCourtControlWeight, true);
  view.setInt32(wOffset + 20, weights.softPinPenaltyWeight, true);
  view.setInt32(wOffset + 24, weights.troopStructureWeight, true);
  view.setInt32(wOffset + 28, weights.openingDisciplineWeight, true);
  view.setInt32(wOffset + 32, weights.endgamePawnWeight, true);
  view.setInt32(wOffset + 36, weights.threatPenaltyWeight, true);
  view.setInt32(wOffset + 40, weights.kingSafetyRightsWeight, true);

  // 3. Structure-of-Arrays (SoA) per-board turns, 10 int16 phase/tactical channels, and 169 hex planes
  const turnsOffset = CESC_HEADER_BYTES + CESC_WEIGHTS_BYTES;
  const centerPhaseOffset = turnsOffset + turnsBytes;
  const mobilityOffset = centerPhaseOffset + i16Bytes;
  const kingMobilityOffset = mobilityOffset + i16Bytes;
  const ownCourtOffset = kingMobilityOffset + i16Bytes;
  const softPinOffset = ownCourtOffset + i16Bytes;
  const troopStructureOffset = softPinOffset + i16Bytes;
  const openingDisciplineOffset = troopStructureOffset + i16Bytes;
  const endgamePawnOffset = openingDisciplineOffset + i16Bytes;
  const threatPenaltyOffset = endgamePawnOffset + i16Bytes;
  const kingSafetyRightsOffset = threatPenaltyOffset + i16Bytes;
  const planesOffset = kingSafetyRightsOffset + i16Bytes;

  const clampInt16 = (v: number) => Math.max(-32768, Math.min(32767, Math.trunc(v)));

  for (let b = 0; b < batchSize; b++) {
    const state = states[b];
    bytes[turnsOffset + b] = state.turn === 'b' ? 1 : 0;

    if (includeExactMobility) {
      const features = extractPositionHeuristicFeatures(state);
      view.setInt16(centerPhaseOffset + b * 2, clampInt16(features.phases.centerScalePct), true);
      view.setInt16(mobilityOffset + b * 2, clampInt16(features.mobilityDiff), true);
      view.setInt16(kingMobilityOffset + b * 2, clampInt16(features.kingMobilityDiff), true);
      view.setInt16(ownCourtOffset + b * 2, clampInt16(features.ownCourtDiff), true);
      view.setInt16(softPinOffset + b * 2, clampInt16(features.softPinDiff), true);
      view.setInt16(troopStructureOffset + b * 2, clampInt16(features.troopStructureDiff), true);
      view.setInt16(openingDisciplineOffset + b * 2, clampInt16(features.openingDisciplineDiff), true);
      view.setInt16(endgamePawnOffset + b * 2, clampInt16(features.endgamePawnDiff), true);
      view.setInt16(threatPenaltyOffset + b * 2, clampInt16(features.threatPenaltyDiff), true);
      view.setInt16(
        kingSafetyRightsOffset + b * 2,
        clampInt16(features.kingSafetyRightsDiff),
        true
      );
    } else {
      view.setInt16(centerPhaseOffset + b * 2, 100, true);
    }

    for (let h = 0; h < CESC_NUM_HEXES; h++) {
      const piece = state.board.get(BOARD_HEX_ORDER[h]);
      if (!piece) continue;
      const encoded = PIECE_CODE_MAP[piece.type] | (piece.color === 'b' ? 0x10 : 0x00);
      bytes[planesOffset + h * pitch + b] = encoded;
    }
  }

  return {
    packet: bytes,
    meta: {
      batchSize,
      pitch,
      totalBytes,
      includeExactMobility,
    },
  };
}

export function decodeSoAScores(buffer: ArrayBuffer, expectedBatchSize: number): number[] {
  const neededBytes = expectedBatchSize * 4;
  if (buffer.byteLength < neededBytes) {
    throw new Error(
      `CUDA response truncated: expected ${neededBytes} bytes, received ${buffer.byteLength}.`
    );
  }
  const view = new DataView(buffer);
  const scores: number[] = new Array(expectedBatchSize);
  for (let i = 0; i < expectedBatchSize; i++) {
    scores[i] = view.getInt32(i * 4, true);
  }
  return scores;
}
