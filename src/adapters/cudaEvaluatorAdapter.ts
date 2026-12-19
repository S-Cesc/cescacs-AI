import { EvaluatorWeights, IBatchEvaluator } from '../application/ports';
import { GameState } from '../core/gameState';
import { CpuReferenceEvaluator, DEFAULT_HEURISTIC_WEIGHTS } from './cpuEvaluatorAdapter';
import { decodeSoAScores, encodeSoABatch } from './cudaSoaCodec';

export interface CudaHealthInfo {
  readonly reachable: boolean;
  readonly deviceName: string;
  readonly multiProcessorCount: number;
  readonly computeCapability: string;
  readonly totalGlobalMemBytes: number;
  readonly checkedAtIso: string;
  readonly error?: string;
}

export interface CudaBatchRunTelemetry {
  readonly batchSize: number;
  readonly pitch: number;
  readonly packetBytes: number;
  readonly roundtripMs: number;
  readonly kernelMicros: number | null;
  readonly executedOn: 'cuda' | 'cpu-fallback';
  readonly deviceName: string | null;
  readonly fallbackReason?: string;
}

export class CudaEvaluatorAdapter implements IBatchEvaluator {
  public readonly backendName = 'NVIDIA CUDA Worker (SoA Binary)';
  private endpointUrl = 'http://127.0.0.1:8787';
  private fallbackToCpu = true;
  private includeExactMobility = true;
  private lastHealth: CudaHealthInfo | null = null;
  private lastTelemetry: CudaBatchRunTelemetry | null = null;
  private readonly cpuFallback: CpuReferenceEvaluator;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly weights: EvaluatorWeights = DEFAULT_HEURISTIC_WEIGHTS,
    initialEndpoint = 'http://127.0.0.1:8787'
  ) {
    this.endpointUrl = initialEndpoint.replace(/\/+$/, '');
    this.cpuFallback = new CpuReferenceEvaluator(weights);
  }

  public get weightsVersion(): string {
    return this.weights.version;
  }

  public evaluateSingleSync(state: GameState): number {
    return this.cpuFallback.evaluateSingle(state);
  }

  public getEndpointUrl(): string {
    return this.endpointUrl;
  }

  public setEndpointUrl(url: string): void {
    this.endpointUrl = url.trim().replace(/\/+$/, '') || 'http://127.0.0.1:8787';
    this.notify();
  }

  public getFallbackToCpu(): boolean {
    return this.fallbackToCpu;
  }

  public setFallbackToCpu(enabled: boolean): void {
    this.fallbackToCpu = enabled;
    this.notify();
  }

  public getIncludeExactMobility(): boolean {
    return this.includeExactMobility;
  }

  public setIncludeExactMobility(enabled: boolean): void {
    this.includeExactMobility = enabled;
    this.notify();
  }

  public getLastHealth(): CudaHealthInfo | null {
    return this.lastHealth;
  }

  public getLastTelemetry(): CudaBatchRunTelemetry | null {
    return this.lastTelemetry;
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  public async probeHealth(timeoutMs = 2000): Promise<CudaHealthInfo> {
    const controller = new AbortController();
    const timer =
      typeof window !== 'undefined'
        ? window.setTimeout(() => controller.abort(), timeoutMs)
        : null;

    try {
      const response = await fetch(`${this.endpointUrl}/health`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} from ${this.endpointUrl}/health`);
      }
      const data = (await response.json()) as {
        ok?: boolean;
        deviceName?: string;
        multiProcessorCount?: number;
        computeCapability?: string;
        totalGlobalMemBytes?: number;
      };
      this.lastHealth = {
        reachable: Boolean(data.ok),
        deviceName: data.deviceName ?? 'Unknown GPU',
        multiProcessorCount: data.multiProcessorCount ?? 0,
        computeCapability: data.computeCapability ?? '0.0',
        totalGlobalMemBytes: data.totalGlobalMemBytes ?? 0,
        checkedAtIso: new Date().toISOString(),
        error: data.ok ? undefined : 'CUDA server responded, but no CUDA GPU is initialized.',
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Unable to reach CUDA worker.';
      this.lastHealth = {
        reachable: false,
        deviceName: 'Unavailable',
        multiProcessorCount: 0,
        computeCapability: '-',
        totalGlobalMemBytes: 0,
        checkedAtIso: new Date().toISOString(),
        error: reason,
      };
    } finally {
      if (timer !== null) {
        window.clearTimeout(timer);
      }
      this.notify();
    }

    return this.lastHealth;
  }

  public async evaluateBatch(states: readonly GameState[]): Promise<readonly number[]> {
    if (states.length === 0) return [];

    const { packet, meta } = encodeSoABatch(states, this.weights, {
      includeExactMobility: this.includeExactMobility,
    });

    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();

    try {
      const controller = new AbortController();
      const timer =
        typeof window !== 'undefined'
          ? window.setTimeout(() => controller.abort(), 4000)
          : null;

      try {
        const response = await fetch(`${this.endpointUrl}/evaluate-batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
          },
          body: packet,
          signal: controller.signal,
        });

        if (!response.ok) {
          const text = await response.text();
          throw new Error(`CUDA server HTTP ${response.status}: ${text}`);
        }

        const buffer = await response.arrayBuffer();
        const scores = decodeSoAScores(buffer, states.length);
        const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();
        const kernelUsHeader = response.headers.get('X-Cuda-Kernel-Us');
        const deviceHeader = response.headers.get('X-Cuda-Device');

        this.lastTelemetry = {
          batchSize: meta.batchSize,
          pitch: meta.pitch,
          packetBytes: meta.totalBytes,
          roundtripMs: Math.round((t1 - t0) * 100) / 100,
          kernelMicros: kernelUsHeader ? Number(kernelUsHeader) : null,
          executedOn: 'cuda',
          deviceName: deviceHeader ?? this.lastHealth?.deviceName ?? 'NVIDIA CUDA GPU',
        };
        this.notify();
        return scores;
      } finally {
        if (timer !== null) {
          window.clearTimeout(timer);
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'CUDA worker request failed.';
      if (!this.fallbackToCpu) {
        throw new Error(`CUDA evaluation failed: ${reason}`);
      }

      const fallbackScores = await this.cpuFallback.evaluateBatch(states);
      const t1 = typeof performance !== 'undefined' ? performance.now() : Date.now();

      this.lastTelemetry = {
        batchSize: meta.batchSize,
        pitch: meta.pitch,
        packetBytes: meta.totalBytes,
        roundtripMs: Math.round((t1 - t0) * 100) / 100,
        kernelMicros: null,
        executedOn: 'cpu-fallback',
        deviceName: null,
        fallbackReason: reason,
      };
      this.notify();
      return fallbackScores;
    }
  }
}
