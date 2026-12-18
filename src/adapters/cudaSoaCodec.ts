import { EvaluatorWeights } from '../application/ports';
import { GameState, PieceType } from '../core/gameState';
import { generateCescacsBoard, hexToCtl } from '../core/hexCoords';
import { generateAllLegalMoves } from '../core/ruleEngine';

export const CESC_PACKET_MAGIC = 0x43534543; // "CESC"
export const CESC_PACKET_VERSION = 1;
export const CESC_HEADER_BYTES = 32;
export const CESC_WEIGHTS_BYTES = 52;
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
  const mobilityBytes = pitch * 2;
  const planesBytes = pitch * CESC_NUM_HEXES;
  const totalBytes = CESC_HEADER_BYTES + CESC_WEIGHTS_BYTES + turnsBytes + mobilityBytes + planesBytes;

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

  // 2. Weights (52 bytes, int32 little-endian)
  let wOffset = CESC_HEADER_BYTES;
  for (const pieceType of WEIGHT_PIECE_ORDER) {
    view.setInt32(wOffset, weights.material[pieceType], true);
    wOffset += 4;
  }
  view.setInt32(wOffset, weights.threeBishopBonus, true);
  view.setInt32(wOffset + 4, weights.centerControlBonusPerRing, true);
  view.setInt32(wOffset + 8, weights.mobilityWeight, true);
  view.setInt32(wOffset + 12, 0, true);

  // 3. Structure-of-Arrays (SoA) per-board turns, mobility counts, and 169 hex planes
  const turnsOffset = CESC_HEADER_BYTES + CESC_WEIGHTS_BYTES;
  const mobilityOffset = turnsOffset + turnsBytes;
  const planesOffset = mobilityOffset + mobilityBytes;

  for (let b = 0; b < batchSize; b++) {
    const state = states[b];
    bytes[turnsOffset + b] = state.turn === 'b' ? 1 : 0;

    if (includeExactMobility) {
      const legalCount = generateAllLegalMoves(state).length;
      view.setUint16(mobilityOffset + b * 2, Math.min(65535, legalCount), true);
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
