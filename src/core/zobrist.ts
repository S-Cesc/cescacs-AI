import { GameState, PieceType } from './gameState';
import { generateCescacsBoard, hexToCtl } from './hexCoords';
import { serializePdtl } from './notation';
import { parseCastlingFlags } from './ruleEngine';

const BOARD_HEX_ORDER = generateCescacsBoard().map(hexToCtl);
const HEX_INDEX_MAP = new Map<string, number>(
  BOARD_HEX_ORDER.map((ctl, idx) => [ctl, idx])
);

const PIECE_INDEX_MAP: Record<PieceType, number> = {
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

const MASK_64 = (1n << 64n) - 1n;

// Deterministic SplitMix64 generator for reproducible 64-bit Zobrist tables across TS & C++
function nextSplitMix64(seed: bigint): { nextSeed: bigint; value: bigint } {
  const nextSeed = (seed + 0x9e3779b97f4a7c15n) & MASK_64;
  let z = nextSeed;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  z = (z ^ (z >> 31n)) & MASK_64;
  return { nextSeed, value: z };
}

function mixString64(baseSeed: bigint, text: string): bigint {
  let state = baseSeed;
  for (let i = 0; i < text.length; i++) {
    state ^= BigInt(text.charCodeAt(i)) << BigInt((i % 8) * 8);
    state = nextSplitMix64(state).value;
  }
  return state & MASK_64;
}

// 169 hexes x 18 (9 piece types x 2 colors)
const PIECE_ZOBRIST_KEYS: readonly bigint[] = (() => {
  const keys = new Array<bigint>(169 * 18);
  let seed = 0x4345534341435331n; // "CESCACS1"
  for (let i = 0; i < keys.length; i++) {
    const res = nextSplitMix64(seed);
    seed = res.nextSeed;
    keys[i] = res.value;
  }
  return keys;
})();

const TURN_BLACK_KEY: bigint = nextSplitMix64(0x5455524e424c4b31n).value;

// 6 keys matching PDTL field 3 (RKRrkr): [w.qr, w.k, w.kr, b.qr, b.k, b.kr]
const CASTLING_ZOBRIST_KEYS: readonly bigint[] = (() => {
  const keys: bigint[] = [];
  let seed = 0x434153544c494e47n;
  for (let i = 0; i < 6; i++) {
    const res = nextSplitMix64(seed);
    seed = res.nextSeed;
    keys.push(res.value);
  }
  return keys;
})();

/**
 * Computes the canonical 64-bit Zobrist hash over PDTL fields 1-4:
 * - 169 x 18 piece placements
 * - active turn (XORed when Black to move)
 * - 6 castling / King's Leap rights (RKRrkr)
 * - en passant / scornful pawn target field (when !== '-')
 * Deliberately excludes halfmoveClock and moveNumber so transpositions hash identically.
 */
export function computeZobristKey(state: GameState): bigint {
  let hash = 0n;

  for (const [ctl, piece] of state.board.entries()) {
    const hexIdx = HEX_INDEX_MAP.get(ctl);
    if (hexIdx === undefined) continue;
    const colorOffset = piece.color === 'w' ? 0 : 9;
    const pieceSlot = colorOffset + PIECE_INDEX_MAP[piece.type];
    hash ^= PIECE_ZOBRIST_KEYS[hexIdx * 18 + pieceSlot];
  }

  if (state.turn === 'b') {
    hash ^= TURN_BLACK_KEY;
  }

  const flags = parseCastlingFlags(state.castlingStatus);
  if (flags.w.qr) hash ^= CASTLING_ZOBRIST_KEYS[0];
  if (flags.w.k) hash ^= CASTLING_ZOBRIST_KEYS[1];
  if (flags.w.kr) hash ^= CASTLING_ZOBRIST_KEYS[2];
  if (flags.b.qr) hash ^= CASTLING_ZOBRIST_KEYS[3];
  if (flags.b.k) hash ^= CASTLING_ZOBRIST_KEYS[4];
  if (flags.b.kr) hash ^= CASTLING_ZOBRIST_KEYS[5];

  if (state.enPassantField && state.enPassantField !== '-') {
    hash ^= mixString64(0x454e50415353414en, state.enPassantField);
  }

  return hash & MASK_64;
}

export function formatZobristHex(key: bigint): string {
  return (key & MASK_64).toString(16).padStart(16, '0');
}

/**
 * Returns the first 4 PDTL fields (board, turn, castling, enPassant),
 * omitting halfmoveClock and moveNumber for canonical transposition matching.
 */
export function canonicalPdtl4(state: GameState): string {
  const full = serializePdtl(state);
  return full.split(/\s+/).slice(0, 4).join(' ');
}
