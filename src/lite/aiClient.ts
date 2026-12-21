import { searchAlphaBetaWithQuiescence } from '../application/alphaBetaSearch';
import { HistoryTable } from '../application/historyTable';
import { TranspositionTable } from '../application/transpositionTable';
import { formatCtlAnMove, parsePdtl } from '../core/notation';
import { CudaWasmBackendStatus, CudaWasmEvaluator } from './cudaWasmEvaluator';
import {
  SerializedCandidateMove,
  WorkerRequestMessage,
  WorkerResponseMessage,
} from './aiWorker';

export interface LiteSearchResult {
  readonly candidates: readonly SerializedCandidateMove[];
  readonly completedDepth: number;
  readonly nodesVisited: number;
  readonly elapsedMs: number;
  readonly status: CudaWasmBackendStatus;
  readonly backendName: string;
}

/**
 * Manages the off-thread AI + cuda-wasm worker with an automatic in-thread fallback
 * when opened from restricted `file://` origins where browsers block module/classic workers.
 */
export class LiteAiClient {
  private worker: Worker | null = null;
  private reqCounter = 0;
  private pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  // In-thread fallback objects (only allocated if Worker cannot start)
  private fallbackEval: CudaWasmEvaluator | null = null;
  private fallbackTt: TranspositionTable | null = null;
  private fallbackHistory: HistoryTable | null = null;

  private lastStatus: CudaWasmBackendStatus | null = null;
  private lastBackendName = 'cuda-wasm';

  public getStatus(): CudaWasmBackendStatus | null {
    return this.lastStatus;
  }

  public getBackendName(): string {
    return this.lastBackendName;
  }

  public async initialize(): Promise<{ status: CudaWasmBackendStatus; backendName: string }> {
    const canTryWorker =
      typeof Worker !== 'undefined' &&
      typeof location !== 'undefined' &&
      location.protocol !== 'file:';

    if (canTryWorker) {
      try {
        const w = new Worker('./cescacs-worker.js');
        w.onmessage = (ev: MessageEvent<WorkerResponseMessage>) => {
          const msg = ev.data;
          const entry = this.pending.get(msg.reqId);
          if (!entry) return;
          this.pending.delete(msg.reqId);
          if (msg.type === 'ERROR') {
            entry.reject(new Error(msg.error));
          } else {
            this.lastStatus = msg.status;
            this.lastBackendName = msg.backendName;
            entry.resolve(msg);
          }
        };
        w.onerror = () => {
          this.teardownWorker();
        };
        this.worker = w;
        const res = (await this.sendWorker({ type: 'INIT', reqId: 0 })) as {
          status: CudaWasmBackendStatus;
          backendName: string;
        };
        return { status: res.status, backendName: res.backendName };
      } catch {
        this.teardownWorker();
      }
    }

    // Fallback: run CudaWasmEvaluator directly in main thread (still supports WebGPU + WASM!)
    this.ensureFallback();
    const status = await this.fallbackEval!.initialize();
    this.lastStatus = status;
    this.lastBackendName = this.fallbackEval!.backendName;
    return { status, backendName: this.lastBackendName };
  }

  public async configureCudaBridge(
    enabled: boolean,
    endpointUrl: string
  ): Promise<{ status: CudaWasmBackendStatus; backendName: string }> {
    if (this.worker) {
      const res = (await this.sendWorker({
        type: 'CONFIGURE_CUDA',
        reqId: 0,
        enabled,
        endpointUrl,
      })) as { status: CudaWasmBackendStatus; backendName: string };
      return { status: res.status, backendName: res.backendName };
    }
    this.ensureFallback();
    const status = await this.fallbackEval!.configureLocalCudaBridge(enabled, endpointUrl);
    this.lastStatus = status;
    this.lastBackendName = this.fallbackEval!.backendName;
    return { status, backendName: this.lastBackendName };
  }

  public async search(
    pdtl: string,
    options: { maxDepth: number; timeBudgetMs: number; maxNodes?: number; topN?: number }
  ): Promise<LiteSearchResult> {
    const topN = options.topN ?? 5;
    if (this.worker) {
      const res = (await this.sendWorker({
        type: 'SEARCH',
        reqId: 0,
        pdtl,
        maxDepth: options.maxDepth,
        timeBudgetMs: options.timeBudgetMs,
        maxNodes: options.maxNodes,
        topN,
      })) as LiteSearchResult;
      return res;
    }

    this.ensureFallback();
    // Yield a macrotask so UI updates before in-thread search runs
    await new Promise((r) => window.setTimeout(r, 10));
    const parsed = parsePdtl(pdtl);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    const result = await searchAlphaBetaWithQuiescence(parsed.state, this.fallbackEval!, {
      maxDepth: options.maxDepth,
      timeBudgetMs: options.timeBudgetMs,
      maxNodes: options.maxNodes,
      tt: this.fallbackTt!,
      history: this.fallbackHistory!,
    });
    const candidates: SerializedCandidateMove[] = result.rankedMoves
      .slice(0, topN)
      .map((c) => ({
        notation: formatCtlAnMove(c.move),
        scoreCentipawns: c.scoreCentipawns,
        from: c.move.from,
        to: c.move.to,
        pieceType: c.move.piece.type,
        castlingCode: c.move.castling?.code,
        promotion: c.move.promotion,
      }));
    const status = this.fallbackEval!.getStatus();
    this.lastStatus = status;
    this.lastBackendName = this.fallbackEval!.backendName;
    return {
      candidates,
      completedDepth: result.completedDepth,
      nodesVisited: result.nodesVisited,
      elapsedMs: result.elapsedMs,
      status,
      backendName: this.lastBackendName,
    };
  }

  private ensureFallback(): void {
    if (!this.fallbackEval) {
      this.fallbackEval = new CudaWasmEvaluator(undefined, './cescacs-eval.wasm');
      this.fallbackTt = new TranspositionTable();
      this.fallbackHistory = new HistoryTable();
    }
  }

  private sendWorker(payload: WorkerRequestMessage): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.worker) {
        reject(new Error('Worker not initialized'));
        return;
      }
      const reqId = ++this.reqCounter;
      this.pending.set(reqId, { resolve, reject });
      this.worker.postMessage({ ...payload, reqId });
    });
  }

  private teardownWorker(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, p] of this.pending) {
      p.reject(new Error('Worker restarted or fell back'));
    }
    this.pending.clear();
  }
}
