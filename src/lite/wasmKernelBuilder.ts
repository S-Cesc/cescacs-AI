/**
 * Pure TypeScript WebAssembly 1.0 binary emitter for C'escacs SoA batch evaluation.
 *
 * Emits a valid, standalone `.wasm` module exporting:
 *   - `memory`: linear memory (initial 16 pages = 1 MiB, expandable)
 *   - `eval_batch(batchSize, pitch, flags, weightsPtr, hexMetaPtr, channelsPtr, planesPtr, outPtr)`
 *
 * The kernel mirrors `cuda/cescacs_eval.cu` 1:1 in 32-bit integer arithmetic:
 *   - `weightsPtr`: 20 x int32:
 *       [0..8]  material P..K (index piece-1)
 *       [9]     threeBishopBonus
 *       [10]    centerControlBonusPerRing
 *       [11..19] mobility, kingMobility, ownCourt, softPin, troopStructure,
 *                openingDiscipline, endgamePawn, threatPenalty, kingSafetyRights
 *   - `hexMetaPtr`: 169 x uint32 packed `(line << 16) | (distF14 << 8) | hexColor`
 *   - `channelsPtr`: 10 x pitch x int16 (little-endian), matching CESC v4 SoA layout
 *   - `planesPtr`: 169 x pitch x uint8, matching CESC v4 SoA layout
 *   - `outPtr`: batchSize x int32 output centipawn scores
 */

function encodeU32(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeS32(value: number): number[] {
  const out: number[] = [];
  let v = value | 0;
  let more = true;
  while (more) {
    let byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      more = false;
    } else {
      byte |= 0x80;
    }
    out.push(byte);
  }
  return out;
}

function encodeString(str: string): number[] {
  const bytes = Array.from(new TextEncoder().encode(str));
  return [...encodeU32(bytes.length), ...bytes];
}

function makeSection(id: number, payload: number[]): number[] {
  return [id, ...encodeU32(payload.length), ...payload];
}

// WASM opcodes
const OP_UNREACHABLE = 0x00;
const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;
const OP_I32_LOAD = 0x28;
const OP_I32_LOAD16_S = 0x2e;
const OP_I32_LOAD8_U = 0x2d;
const OP_I32_STORE = 0x36;
const OP_I32_CONST = 0x41;
const OP_I32_EQZ = 0x45;
const OP_I32_EQ = 0x46;
const OP_I32_LT_S = 0x48;
const OP_I32_LT_U = 0x49;
const OP_I32_GT_U = 0x4b;
const OP_I32_GE_U = 0x4f;
const OP_I32_ADD = 0x6a;
const OP_I32_SUB = 0x6b;
const OP_I32_MUL = 0x6c;
const OP_I32_DIV_S = 0x6d;
const OP_I32_AND = 0x71;
const OP_I32_OR = 0x72;
const OP_I32_SHL = 0x74;
const OP_I32_SHR_U = 0x76;
const TYPE_I32 = 0x7f;
const VOID = 0x40;

const i32Const = (v: number) => [OP_I32_CONST, ...encodeS32(v)];
const localGet = (idx: number) => [OP_LOCAL_GET, ...encodeU32(idx)];
const localSet = (idx: number) => [OP_LOCAL_SET, ...encodeU32(idx)];
const localTee = (idx: number) => [OP_LOCAL_TEE, ...encodeU32(idx)];
const loadI32 = (offset = 0) => [OP_I32_LOAD, 2, ...encodeU32(offset)];
const loadI16S = (offset = 0) => [OP_I32_LOAD16_S, 1, ...encodeU32(offset)];
const loadU8 = (offset = 0) => [OP_I32_LOAD8_U, 0, ...encodeU32(offset)];
const storeI32 = (offset = 0) => [OP_I32_STORE, 2, ...encodeU32(offset)];

export function buildCescacsEvalWasmBytes(): Uint8Array {
  // Parameter indices (0..7):
  const P_BATCH = 0;
  const P_PITCH = 1;
  const P_FLAGS = 2;
  const P_WEIGHTS = 3;
  const P_HEXMETA = 4;
  const P_CHANNELS = 5;
  const P_PLANES = 6;
  const P_OUT = 7;

  // Local indices (8..20):
  const L_TID = 8;
  const L_H = 9;
  const L_SCORE = 10;
  const L_RAW_CENTER = 11;
  const L_W_BISHOPS = 12;
  const L_B_BISHOPS = 13;
  const L_CELL = 14;
  const L_PIECE = 15;
  const L_SIGN = 16;
  const L_META = 17;
  const L_DIST = 18;
  const L_COLOR_BIT = 19;
  const L_PITCH2 = 20; // pitch * 2 (bytes per int16 channel)

  // Helper: push `weights[index]` (i32)
  const getWeight = (wIdx: number) => [
    ...localGet(P_WEIGHTS),
    ...loadI32(wIdx * 4),
  ];

  // Helper: push `channels[chIdx * pitch + tid]` (i16 sign-extended to i32)
  const getChannel = (chIdx: number) => [
    ...localGet(P_CHANNELS),
    ...localGet(L_PITCH2),
    ...i32Const(chIdx),
    OP_I32_MUL,
    OP_I32_ADD,
    ...localGet(L_TID),
    ...i32Const(1),
    OP_I32_SHL,
    OP_I32_ADD,
    ...loadI16S(0),
  ];

  const body: number[] = [
    // 1 local declaration group: 13 locals of type i32
    ...encodeU32(1),
    ...encodeU32(13),
    TYPE_I32,

    // L_PITCH2 = pitch * 2
    ...localGet(P_PITCH),
    ...i32Const(1),
    OP_I32_SHL,
    ...localSet(L_PITCH2),

    // tid = 0
    ...i32Const(0),
    ...localSet(L_TID),

    // block $outer_break
    OP_BLOCK, VOID,
      // loop $outer_loop
      OP_LOOP, VOID,
        // if (tid >= batchSize) break
        ...localGet(L_TID),
        ...localGet(P_BATCH),
        OP_I32_GE_U,
        OP_BR_IF, 1,

        // reset accumulators
        ...i32Const(0), ...localSet(L_SCORE),
        ...i32Const(0), ...localSet(L_RAW_CENTER),
        ...i32Const(0), ...localSet(L_W_BISHOPS),
        ...i32Const(0), ...localSet(L_B_BISHOPS),
        ...i32Const(0), ...localSet(L_H),

        // block $hex_break
        OP_BLOCK, VOID,
          // loop $hex_loop
          OP_LOOP, VOID,
            // if (h >= 169) break
            ...localGet(L_H),
            ...i32Const(169),
            OP_I32_GE_U,
            OP_BR_IF, 1,

            // cell = planes[h * pitch + tid]
            ...localGet(P_PLANES),
            ...localGet(L_H),
            ...localGet(P_PITCH),
            OP_I32_MUL,
            ...localGet(L_TID),
            OP_I32_ADD,
            OP_I32_ADD,
            ...loadU8(0),
            ...localTee(L_CELL),

            // if (cell != 0)
            OP_IF, VOID,
              // piece = cell & 0x0F
              ...localGet(L_CELL),
              ...i32Const(0x0f),
              OP_I32_AND,
              ...localTee(L_PIECE),

              // if (piece >= 1 && piece <= 9)
              ...i32Const(1),
              OP_I32_GE_U,
              ...localGet(L_PIECE),
              ...i32Const(9),
              OP_I32_GT_U,
              OP_I32_EQZ,
              OP_I32_AND,
              OP_IF, VOID,
                // sign = (cell & 0x10) ? -1 : 1
                ...localGet(L_CELL),
                ...i32Const(0x10),
                OP_I32_AND,
                OP_IF, TYPE_I32,
                  ...i32Const(-1),
                OP_ELSE,
                  ...i32Const(1),
                OP_END,
                ...localSet(L_SIGN),

                // score += sign * weights[piece - 1]
                ...localGet(L_SCORE),
                ...localGet(L_SIGN),
                ...localGet(P_WEIGHTS),
                ...localGet(L_PIECE),
                ...i32Const(1),
                OP_I32_SUB,
                ...i32Const(2),
                OP_I32_SHL,
                OP_I32_ADD,
                ...loadI32(0),
                OP_I32_MUL,
                OP_I32_ADD,
                ...localSet(L_SCORE),

                // meta = hexMeta[h]
                ...localGet(P_HEXMETA),
                ...localGet(L_H),
                ...i32Const(2),
                OP_I32_SHL,
                OP_I32_ADD,
                ...loadI32(0),
                ...localTee(L_META),

                // dist = (meta >> 8) & 0xFF
                ...i32Const(8),
                OP_I32_SHR_U,
                ...i32Const(0xff),
                OP_I32_AND,
                ...localTee(L_DIST),

                // if (dist < 7) rawCenter += sign * (7 - dist) * weights[10]
                ...i32Const(7),
                OP_I32_LT_S,
                OP_IF, VOID,
                  ...localGet(L_RAW_CENTER),
                  ...localGet(L_SIGN),
                  ...i32Const(7),
                  ...localGet(L_DIST),
                  OP_I32_SUB,
                  ...getWeight(10),
                  OP_I32_MUL,
                  OP_I32_MUL,
                  OP_I32_ADD,
                  ...localSet(L_RAW_CENTER),
                OP_END,

                // if (piece == 3) // Bishop (J)
                ...localGet(L_PIECE),
                ...i32Const(3),
                OP_I32_EQ,
                OP_IF, VOID,
                  // colorBit = 1 << (meta & 0xFF)
                  ...i32Const(1),
                  ...localGet(L_META),
                  ...i32Const(0xff),
                  OP_I32_AND,
                  OP_I32_SHL,
                  ...localSet(L_COLOR_BIT),

                  ...localGet(L_CELL),
                  ...i32Const(0x10),
                  OP_I32_AND,
                  OP_IF, VOID,
                    ...localGet(L_B_BISHOPS),
                    ...localGet(L_COLOR_BIT),
                    OP_I32_OR,
                    ...localSet(L_B_BISHOPS),
                  OP_ELSE,
                    ...localGet(L_W_BISHOPS),
                    ...localGet(L_COLOR_BIT),
                    OP_I32_OR,
                    ...localSet(L_W_BISHOPS),
                  OP_END,
                OP_END,
              OP_END,
            OP_END,

            // h++
            ...localGet(L_H),
            ...i32Const(1),
            OP_I32_ADD,
            ...localSet(L_H),
            OP_BR, 0,
          OP_END,
        OP_END,

        // Three-bishop triad bonus (weights[9])
        ...localGet(L_W_BISHOPS),
        ...i32Const(7),
        OP_I32_EQ,
        OP_IF, VOID,
          ...localGet(L_SCORE),
          ...getWeight(9),
          OP_I32_ADD,
          ...localSet(L_SCORE),
        OP_END,

        ...localGet(L_B_BISHOPS),
        ...i32Const(7),
        OP_I32_EQ,
        OP_IF, VOID,
          ...localGet(L_SCORE),
          ...getWeight(9),
          OP_I32_SUB,
          ...localSet(L_SCORE),
        OP_END,

        // if (flags & 1) add phased center + 9 exact heuristic channels
        ...localGet(P_FLAGS),
        ...i32Const(1),
        OP_I32_AND,
        OP_IF, VOID,
          // score += (rawCenter * channel[0]) / 100
          ...localGet(L_SCORE),
          ...localGet(L_RAW_CENTER),
          ...getChannel(0),
          OP_I32_MUL,
          ...i32Const(100),
          OP_I32_DIV_S,
          OP_I32_ADD,
          // channels 1..9 multiplied by weights 11..19
          ...getChannel(1), ...getWeight(11), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(2), ...getWeight(12), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(3), ...getWeight(13), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(4), ...getWeight(14), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(5), ...getWeight(15), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(6), ...getWeight(16), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(7), ...getWeight(17), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(8), ...getWeight(18), OP_I32_MUL, OP_I32_ADD,
          ...getChannel(9), ...getWeight(19), OP_I32_MUL, OP_I32_ADD,
          ...localSet(L_SCORE),
        OP_ELSE,
          ...localGet(L_SCORE),
          ...localGet(L_RAW_CENTER),
          OP_I32_ADD,
          ...localSet(L_SCORE),
        OP_END,

        // outScores[tid] = score
        ...localGet(P_OUT),
        ...localGet(L_TID),
        ...i32Const(2),
        OP_I32_SHL,
        OP_I32_ADD,
        ...localGet(L_SCORE),
        ...storeI32(0),

        // tid++
        ...localGet(L_TID),
        ...i32Const(1),
        OP_I32_ADD,
        ...localSet(L_TID),
        OP_BR, 0,
      OP_END,
    OP_END,
    OP_END,
  ];

  // Type section: 1 func type (8 x i32) -> ()
  const typeSection = makeSection(1, [
    ...encodeU32(1),
    0x60,
    ...encodeU32(8),
    TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32, TYPE_I32,
    ...encodeU32(0),
  ]);

  // Function section: 1 function of type 0
  const funcSection = makeSection(3, [...encodeU32(1), ...encodeU32(0)]);

  // Memory section: 1 memory, min 16 pages (1 MiB)
  const memSection = makeSection(5, [...encodeU32(1), 0x00, ...encodeU32(16)]);

  // Export section: export "memory" (mem 0) and "eval_batch" (func 0)
  const exportSection = makeSection(7, [
    ...encodeU32(2),
    ...encodeString('memory'), 0x02, ...encodeU32(0),
    ...encodeString('eval_batch'), 0x00, ...encodeU32(0),
  ]);

  // Code section: 1 body
  const codeSection = makeSection(10, [
    ...encodeU32(1),
    ...encodeU32(body.length),
    ...body,
  ]);

  void OP_UNREACHABLE;
  void OP_I32_LT_U;

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, // \0asm
    0x01, 0x00, 0x00, 0x00, // version 1
    ...typeSection,
    ...funcSection,
    ...memSection,
    ...exportSection,
    ...codeSection,
  ]);
}
