import { EvaluatorWeights, IBatchEvaluator } from '../application/ports';
import { CpuReferenceEvaluator, DEFAULT_HEURISTIC_WEIGHTS } from '../adapters/cpuEvaluatorAdapter';
import { CudaEvaluatorAdapter } from '../adapters/cudaEvaluatorAdapter';
import {
  CESC_HEADER_BYTES,
  CESC_NUM_HEXES,
  CESC_WEIGHTS_BYTES,
  encodeSoABatch,
} from '../adapters/cudaSoaCodec';
import { GameState } from '../core/gameState';
import { generateCescacsBoard, hexDistance, hexThreeColorIndex } from '../core/hexCoords';
import { buildCescacsEvalWasmBytes } from './wasmKernelBuilder';

export type CudaWasmBackendKind = 'cuda-local' | 'webgpu-wasm' | 'wasm-cpu' | 'js-cpu';

export interface CudaWasmBackendStatus {
  readonly activeBackend: CudaWasmBackendKind;
  readonly deviceLabel: string;
  readonly isNvidiaGpu: boolean;
  readonly webGpuAvailable: boolean;
  readonly wasmLoaded: boolean;
  readonly cudaLocalReachable: boolean;
  readonly cudaEndpoint: string;
  readonly lastBatchMs: number | null;
}

interface WasmEvalExports {
  memory: WebAssembly.Memory;
  eval_batch: (
    batchSize: number,
    pitch: number,
    flags: number,
    weightsPtr: number,
    hexMetaPtr: number,
    channelsPtr: number,
    planesPtr: number,
    outPtr: number
  ) => void;
}

// Precomputed 169-hex metadata table matching cuda/cescacs_eval.cu exactly
const HEX_META_U32: Uint32Array = (() => {
  const board = generateCescacsBoard();
  const center = { q: 0, line: 14 };
  const table = new Uint32Array(CESC_NUM_HEXES);
  for (let i = 0; i < board.length && i < CESC_NUM_HEXES; i++) {
    const h = board[i];
    const color = hexThreeColorIndex(h) & 0xff;
    const dist = hexDistance(center, h) & 0xff;
    const line = h.line & 0xff;
    table[i] = ((line << 16) | (dist << 8) | color) >>> 0;
  }
  return table;
})();

/**
 * WGSL Compute Shader implementing the exact C'escacs SoA kernel from cuda/cescacs_eval.cu.
 * Runs natively on NVIDIA (Vulkan/DX12), AMD, Apple, and Intel GPUs inside any WebGPU browser.
 */
const CESCACS_EVAL_WGSL = /* wgsl */ `
struct EvalUniforms {
  batchSize: u32,
  pitch: u32,
  flags: u32,
  _pad: u32,
  w0: vec4<i32>, // P, E, J, N
  w1: vec4<i32>, // G, R, V, D
  w2: vec4<i32>, // K, threeBishopBonus, centerBonusPerRing, mobilityWeight
  w3: vec4<i32>, // kingMobility, ownCourt, softPin, troopStructure
  w4: vec4<i32>, // openingDiscipline, endgamePawn, threatPenalty, kingSafetyRights
};

@group(0) @binding(0) var<uniform> u: EvalUniforms;
@group(0) @binding(1) var<storage, read> hexMeta: array<u32>;
@group(0) @binding(2) var<storage, read> channels: array<i32>;
@group(0) @binding(3) var<storage, read> planesPacked: array<u32>;
@group(0) @binding(4) var<storage, read_write> outScores: array<i32>;

fn materialWeight(piece: u32) -> i32 {
  switch (piece) {
    case 1u: { return u.w0.x; }
    case 2u: { return u.w0.y; }
    case 3u: { return u.w0.z; }
    case 4u: { return u.w0.w; }
    case 5u: { return u.w1.x; }
    case 6u: { return u.w1.y; }
    case 7u: { return u.w1.z; }
    case 8u: { return u.w1.w; }
    case 9u: { return u.w2.x; }
    default: { return 0; }
  }
}

fn readPlaneByte(byteIndex: u32) -> u32 {
  let word = planesPacked[byteIndex >> 2u];
  let shift = (byteIndex & 3u) * 8u;
  return (word >> shift) & 0xFFu;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let tid = gid.x;
  if (tid >= u.batchSize) {
    return;
  }

  var score: i32 = 0;
  var rawCenter: i32 = 0;
  var whiteBishops: u32 = 0u;
  var blackBishops: u32 = 0u;

  for (var h: u32 = 0u; h < 169u; h = h + 1u) {
    let cell = readPlaneByte(h * u.pitch + tid);
    if (cell == 0u) {
      continue;
    }
    let piece = cell & 0x0Fu;
    if (piece < 1u || piece > 9u) {
      continue;
    }

    let isBlack = (cell & 0x10u) != 0u;
    let sign = select(1, -1, isBlack);
    let meta = hexMeta[h];
    let dist = i32((meta >> 8u) & 0xFFu);

    score = score + sign * materialWeight(piece);
    if (dist < 7) {
      rawCenter = rawCenter + sign * (7 - dist) * u.w2.z;
    }

    if (piece == 3u) {
      let colorBit = 1u << (meta & 0xFFu);
      if (isBlack) {
        blackBishops = blackBishops | colorBit;
      } else {
        whiteBishops = whiteBishops | colorBit;
      }
    }
  }

  if (whiteBishops == 7u) {
    score = score + u.w2.y;
  }
  if (blackBishops == 7u) {
    score = score - u.w2.y;
  }

  if ((u.flags & 1u) != 0u) {
    let p = u.pitch;
    score = score + (rawCenter * channels[0u * p + tid]) / 100;
    score = score + channels[1u * p + tid] * u.w2.w;
    score = score + channels[2u * p + tid] * u.w3.x;
    score = score + channels[3u * p + tid] * u.w3.y;
    score = score + channels[4u * p + tid] * u.w3.z;
    score = score + channels[5u * p + tid] * u.w3.w;
    score = score + channels[6u * p + tid] * u.w4.x;
    score = score + channels[7u * p + tid] * u.w4.y;
    score = score + channels[8u * p + tid] * u.w4.z;
    score = score + channels[9u * p + tid] * u.w4.w;
  } else {
    score = score + rawCenter;
  }

  outScores[tid] = score;
}
`;

// Minimal structural WebGPU types so compilation does not require @webgpu/types
interface MinimalGpuDevice {
  createShaderModule(desc: { code: string }): unknown;
  createComputePipeline(desc: {
    layout: 'auto';
    compute: { module: unknown; entryPoint: string };
  }): { getBindGroupLayout(index: number): unknown };
  createBuffer(desc: { size: number; usage: number }): MinimalGpuBuffer;
  createBindGroup(desc: {
    layout: unknown;
    entries: Array<{ binding: number; resource: { buffer: MinimalGpuBuffer } }>;
  }): unknown;
  createCommandEncoder(): {
    beginComputePass(): {
      setPipeline(pipeline: unknown): void;
      setBindGroup(index: number, group: unknown): void;
      dispatchWorkgroups(x: number): void;
      end(): void;
    };
    copyBufferToBuffer(
      src: MinimalGpuBuffer,
      srcOffset: number,
      dst: MinimalGpuBuffer,
      dstOffset: number,
      size: number
    ): void;
    finish(): unknown;
  };
  queue: {
    writeBuffer(buffer: MinimalGpuBuffer, offset: number, data: ArrayBufferView): void;
    submit(commands: unknown[]): void;
  };
}

interface MinimalGpuBuffer {
  mapAsync(mode: number): Promise<void>;
  getMappedRange(): ArrayBuffer;
  unmap(): void;
  destroy(): void;
}

const GPU_USAGE_MAP_READ = 0x0001;
const GPU_USAGE_COPY_SRC = 0x0004;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_USAGE_STORAGE = 0x0080;
const GPU_MAP_READ = 0x0001;

/**
 * Hybrid `cuda-wasm` batch evaluator for C'escacs Lite:
 *   1. Optional local NVIDIA CUDA sidecar (`cuda-local`, CESC v4 binary SoA)
 *   2. Browser WebGPU WGSL Compute + WebAssembly (`webgpu-wasm`, runs on client NVIDIA/AMD/Apple GPU)
 *   3. Compiled WebAssembly SoA kernel (`wasm-cpu`, `cescacs-eval.wasm`)
 *   4. Pure JS fallback (`js-cpu`, `CpuReferenceEvaluator`)
 */
export class CudaWasmEvaluator implements IBatchEvaluator {
  private readonly weights: EvaluatorWeights;
  private readonly cpuFallback: CpuReferenceEvaluator;
  private readonly cudaBridge: CudaEvaluatorAdapter;
  private cudaBridgeEnabled = false;
  private cudaLocalReachable = false;

  private wasmExports: WasmEvalExports | null = null;
  private gpuDevice: MinimalGpuDevice | null = null;
  private gpuPipeline: { getBindGroupLayout(index: number): unknown } | null = null;
  private gpuHexMetaBuffer: MinimalGpuBuffer | null = null;
  private gpuDeviceLabel = 'CPU';
  private gpuIsNvidia = false;
  private lastBatchMs: number | null = null;
  private initPromise: Promise<CudaWasmBackendStatus> | null = null;

  constructor(
    weights: EvaluatorWeights = DEFAULT_HEURISTIC_WEIGHTS,
    private readonly wasmUrl = './cescacs-eval.wasm'
  ) {
    this.weights = weights;
    this.cpuFallback = new CpuReferenceEvaluator(weights);
    this.cudaBridge = new CudaEvaluatorAdapter(weights);
  }

  public get weightsVersion(): string {
    return this.weights.version;
  }

  public get backendName(): string {
    const status = this.getStatus();
    if (status.activeBackend === 'cuda-local') {
      return `CUDA Local (${status.deviceLabel})`;
    }
    if (status.activeBackend === 'webgpu-wasm') {
      return `cuda-wasm WebGPU (${status.deviceLabel})`;
    }
    if (status.activeBackend === 'wasm-cpu') {
      return 'cuda-wasm (WASM CPU)';
    }
    return 'CPU Reference (JS)';
  }

  public getStatus(): CudaWasmBackendStatus {
    const activeBackend: CudaWasmBackendKind =
      this.cudaBridgeEnabled && this.cudaLocalReachable
        ? 'cuda-local'
        : this.gpuDevice && this.gpuPipeline
          ? 'webgpu-wasm'
          : this.wasmExports
            ? 'wasm-cpu'
            : 'js-cpu';

    const deviceLabel =
      activeBackend === 'cuda-local'
        ? this.cudaBridge.getLastHealth()?.deviceName ?? 'NVIDIA CUDA'
        : activeBackend === 'webgpu-wasm'
          ? this.gpuDeviceLabel
          : activeBackend === 'wasm-cpu'
            ? 'WebAssembly 1.0'
            : 'JavaScript CPU';

    return {
      activeBackend,
      deviceLabel,
      isNvidiaGpu:
        activeBackend === 'cuda-local' ? true : this.gpuIsNvidia,
      webGpuAvailable: Boolean(this.gpuDevice && this.gpuPipeline),
      wasmLoaded: Boolean(this.wasmExports),
      cudaLocalReachable: this.cudaLocalReachable,
      cudaEndpoint: this.cudaBridge.getEndpointUrl(),
      lastBatchMs: this.lastBatchMs,
    };
  }

  public async initialize(): Promise<CudaWasmBackendStatus> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<CudaWasmBackendStatus> {
    // 1. Load compiled WebAssembly module (external .wasm file with offline embedded fallback)
    await this.loadWasmKernel();

    // 2. Probe browser WebGPU for native GPU compute (including NVIDIA cards via Vulkan/DX12)
    await this.initWebGpu();

    return this.getStatus();
  }

  private async loadWasmKernel(): Promise<void> {
    if (typeof WebAssembly === 'undefined') return;
    let bytes: Uint8Array | null = null;

    if (typeof fetch === 'function' && typeof location !== 'undefined' && location.protocol !== 'file:') {
      try {
        const res = await fetch(this.wasmUrl);
        if (res.ok) {
          bytes = new Uint8Array(await res.arrayBuffer());
        }
      } catch {
        // Fallback to embedded wasm builder below
      }
    }

    if (!bytes) {
      bytes = buildCescacsEvalWasmBytes();
    }

    try {
      const wasmBuffer = bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength
      ) as ArrayBuffer;
      const instantiated = await WebAssembly.instantiate(wasmBuffer, {});
      this.wasmExports = instantiated.instance.exports as unknown as WasmEvalExports;
    } catch {
      this.wasmExports = null;
    }
  }

  private async initWebGpu(): Promise<void> {
    const nav = typeof navigator !== 'undefined' ? (navigator as unknown as {
      gpu?: {
        requestAdapter(opts?: { powerPreference?: string }): Promise<{
          info?: { vendor?: string; architecture?: string; device?: string; description?: string };
          requestDevice(): Promise<MinimalGpuDevice>;
        } | null>;
      };
    }) : null;

    if (!nav?.gpu) return;

    try {
      const adapter = await nav.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) return;

      const device = await adapter.requestDevice();
      const shaderModule = device.createShaderModule({ code: CESCACS_EVAL_WGSL });
      const pipeline = device.createComputePipeline({
        layout: 'auto',
        compute: { module: shaderModule, entryPoint: 'main' },
      });

      const hexMetaBuf = device.createBuffer({
        size: HEX_META_U32.byteLength,
        usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
      });
      device.queue.writeBuffer(hexMetaBuf, 0, HEX_META_U32);

      this.gpuDevice = device;
      this.gpuPipeline = pipeline;
      this.gpuHexMetaBuffer = hexMetaBuf;

      const info = adapter.info;
      const rawDesc = [info?.vendor, info?.description, info?.device, info?.architecture]
        .filter((s): s is string => Boolean(s && s.trim()))
        .join(' ')
        .trim();
      this.gpuIsNvidia = /nvidia|geforce|rtx|gtx|quadro|tesla/i.test(rawDesc);
      this.gpuDeviceLabel = rawDesc || 'WebGPU GPU';
    } catch {
      this.gpuDevice = null;
      this.gpuPipeline = null;
    }
  }

  public async configureLocalCudaBridge(
    enabled: boolean,
    endpointUrl?: string
  ): Promise<CudaWasmBackendStatus> {
    this.cudaBridgeEnabled = enabled;
    if (endpointUrl !== undefined) {
      this.cudaBridge.setEndpointUrl(endpointUrl);
    }
    if (!enabled) {
      this.cudaLocalReachable = false;
      return this.getStatus();
    }
    const health = await this.cudaBridge.probeHealth(1800);
    this.cudaLocalReachable = health.reachable;
    return this.getStatus();
  }

  public evaluateSingleSync(state: GameState): number {
    return this.cpuFallback.evaluateSingle(state);
  }

  public async evaluateBatch(states: readonly GameState[]): Promise<readonly number[]> {
    if (states.length === 0) return [];
    if (!this.initPromise) {
      await this.initialize();
    }

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

    // Tier 1: Optional native NVIDIA CUDA sidecar
    if (this.cudaBridgeEnabled && this.cudaLocalReachable) {
      try {
        const scores = await this.cudaBridge.evaluateBatch(states);
        const tel = this.cudaBridge.getLastTelemetry();
        if (tel?.executedOn === 'cuda') {
          this.lastBatchMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
          return scores;
        }
        this.cudaLocalReachable = false;
      } catch {
        this.cudaLocalReachable = false;
      }
    }

    // Encode batch once into warp-aligned CESC v4 SoA binary layout
    const { packet, meta } = encodeSoABatch(states, this.weights, {
      includeExactMobility: true,
    });

    // Tier 2: Browser WebGPU WGSL Compute (executes on NVIDIA/AMD/Apple GPU)
    if (this.gpuDevice && this.gpuPipeline && this.gpuHexMetaBuffer) {
      try {
        const scores = await this.evaluateBatchOnWebGpu(packet, meta.batchSize, meta.pitch);
        this.lastBatchMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
        return scores;
      } catch {
        // Fall through cleanly to WASM CPU kernel
      }
    }

    // Tier 3: Compiled WebAssembly 1.0 SoA kernel
    if (this.wasmExports) {
      const scores = this.evaluateBatchOnWasm(packet, meta.batchSize, meta.pitch);
      this.lastBatchMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
      return scores;
    }

    // Tier 4: Pure JS CPU reference fallback
    const fallback = await this.cpuFallback.evaluateBatch(states);
    this.lastBatchMs = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 100) / 100;
    return fallback;
  }

  private evaluateBatchOnWasm(
    packet: Uint8Array,
    batchSize: number,
    pitch: number
  ): number[] {
    const wasm = this.wasmExports!;
    const weightsBytes = CESC_WEIGHTS_BYTES;
    const hexMetaBytes = HEX_META_U32.byteLength;
    const channelsBytes = 10 * pitch * 2;
    const planesBytes = CESC_NUM_HEXES * pitch;
    const outBytes = batchSize * 4;

    const weightsPtr = 64;
    const hexMetaPtr = weightsPtr + weightsBytes;
    const channelsPtr = (hexMetaPtr + hexMetaBytes + 15) & ~15;
    const planesPtr = (channelsPtr + channelsBytes + 15) & ~15;
    const outPtr = (planesPtr + planesBytes + 15) & ~15;
    const requiredBytes = outPtr + outBytes + 64;

    if (wasm.memory.buffer.byteLength < requiredBytes) {
      const neededPages = Math.ceil((requiredBytes - wasm.memory.buffer.byteLength) / 65536);
      wasm.memory.grow(neededPages);
    }

    const memBytes = new Uint8Array(wasm.memory.buffer);
    const memU32 = new Uint32Array(wasm.memory.buffer);

    // Copy weights (20 x i32 from packet[32..112])
    memBytes.set(packet.subarray(CESC_HEADER_BYTES, CESC_HEADER_BYTES + weightsBytes), weightsPtr);

    // Copy 169-hex metadata table
    memU32.set(HEX_META_U32, hexMetaPtr >> 2);

    // Copy 10 int16 channels (starts after header + weights + pitch turn bytes)
    const srcChannelsOffset = CESC_HEADER_BYTES + weightsBytes + pitch;
    memBytes.set(packet.subarray(srcChannelsOffset, srcChannelsOffset + channelsBytes), channelsPtr);

    // Copy 169 hex planes
    const srcPlanesOffset = srcChannelsOffset + channelsBytes;
    memBytes.set(packet.subarray(srcPlanesOffset, srcPlanesOffset + planesBytes), planesPtr);

    wasm.eval_batch(batchSize, pitch, 1, weightsPtr, hexMetaPtr, channelsPtr, planesPtr, outPtr);

    const outView = new Int32Array(wasm.memory.buffer, outPtr, batchSize);
    return Array.from(outView);
  }

  private async evaluateBatchOnWebGpu(
    packet: Uint8Array,
    batchSize: number,
    pitch: number
  ): Promise<number[]> {
    const device = this.gpuDevice!;
    const pipeline = this.gpuPipeline!;
    const hexMetaBuf = this.gpuHexMetaBuffer!;

    // 1. Pack Uniforms: 4 u32 header + 20 i32 weights = 96 bytes
    const uniformData = new ArrayBuffer(96);
    const u32View = new Uint32Array(uniformData, 0, 4);
    u32View[0] = batchSize;
    u32View[1] = pitch;
    u32View[2] = 1; // exact mobility & tactical channels enabled
    u32View[3] = 0;

    const packetView = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const weightsI32 = new Int32Array(uniformData, 16, 20);
    for (let i = 0; i < 20; i++) {
      weightsI32[i] = packetView.getInt32(CESC_HEADER_BYTES + i * 4, true);
    }

    // 2. Unpack 10 int16 channels into aligned i32 array for WGSL storage buffer
    const srcChannelsOffset = CESC_HEADER_BYTES + CESC_WEIGHTS_BYTES + pitch;
    const channelCount = 10 * pitch;
    const channelsI32 = new Int32Array(channelCount);
    for (let i = 0; i < channelCount; i++) {
      channelsI32[i] = packetView.getInt16(srcChannelsOffset + i * 2, true);
    }

    // 3. Copy SoA byte planes into 4-byte-aligned Uint32Array
    const srcPlanesOffset = srcChannelsOffset + channelCount * 2;
    const planesByteLen = CESC_NUM_HEXES * pitch;
    const paddedPlanesBytes = (planesByteLen + 3) & ~3;
    const planesAligned = new Uint8Array(paddedPlanesBytes);
    planesAligned.set(packet.subarray(srcPlanesOffset, srcPlanesOffset + planesByteLen));

    const uniformBuf = device.createBuffer({
      size: uniformData.byteLength,
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    const channelsBuf = device.createBuffer({
      size: Math.max(4, channelsI32.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    const planesBuf = device.createBuffer({
      size: Math.max(4, planesAligned.byteLength),
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_DST,
    });
    const outBufSize = Math.max(4, pitch * 4);
    const outBuf = device.createBuffer({
      size: outBufSize,
      usage: GPU_USAGE_STORAGE | GPU_USAGE_COPY_SRC,
    });
    const readbackBuf = device.createBuffer({
      size: outBufSize,
      usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
    });

    try {
      device.queue.writeBuffer(uniformBuf, 0, new Uint8Array(uniformData));
      device.queue.writeBuffer(channelsBuf, 0, channelsI32);
      device.queue.writeBuffer(planesBuf, 0, planesAligned);

      const bindGroup = device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: uniformBuf } },
          { binding: 1, resource: { buffer: hexMetaBuf } },
          { binding: 2, resource: { buffer: channelsBuf } },
          { binding: 3, resource: { buffer: planesBuf } },
          { binding: 4, resource: { buffer: outBuf } },
        ],
      });

      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bindGroup);
      pass.dispatchWorkgroups(Math.ceil(batchSize / 64));
      pass.end();
      encoder.copyBufferToBuffer(outBuf, 0, readbackBuf, 0, outBufSize);
      device.queue.submit([encoder.finish()]);

      await readbackBuf.mapAsync(GPU_MAP_READ);
      const mapped = new Int32Array(readbackBuf.getMappedRange(), 0, batchSize);
      const scores = Array.from(mapped);
      readbackBuf.unmap();
      return scores;
    } finally {
      uniformBuf.destroy();
      channelsBuf.destroy();
      planesBuf.destroy();
      outBuf.destroy();
      readbackBuf.destroy();
    }
  }
}
