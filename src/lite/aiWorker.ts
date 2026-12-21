import { searchAlphaBetaWithQuiescence } from '../application/alphaBetaSearch';
import { HistoryTable } from '../application/historyTable';
import { TranspositionTable } from '../application/transpositionTable';
import { formatCtlAnMove, parsePdtl } from '../core/notation';
import { CudaWasmBackendStatus, CudaWasmEvaluator } from './cudaWasmEvaluator';

export type WorkerRequestMessage =
  | { readonly type: 'INIT'; readonly reqId: number; readonly wasmUrl?: string }
  | {
      readonly type: 'CONFIGURE_CUDA';
      readonly reqId: number;
      readonly enabled: boolean;
      readonly endpointUrl: string;
    }
  | {
      readonly type: 'SEARCH';
      readonly reqId: number;
      readonly pdtl: string;
      readonly maxDepth: number;
      readonly timeBudgetMs: number;
      readonly maxNodes?: number;
      readonly topN: number;
    };

export interface SerializedCandidateMove {
  readonly notation: string;
  readonly scoreCentipawns: number;
  readonly from: { readonly q: number; readonly line: number };
  readonly to: { readonly q: number; readonly line: number };
  readonly pieceType: string;
  readonly castlingCode?: string;
  readonly promotion?: string;
}

export type WorkerResponseMessage =
  | {
      readonly type: 'STATUS';
      readonly reqId: number;
      readonly status: CudaWasmBackendStatus;
      readonly backendName: string;
    }
  | {
      readonly type: 'SEARCH_RESULT';
      readonly reqId: number;
      readonly candidates: readonly SerializedCandidateMove[];
      readonly completedDepth: number;
      readonly nodesVisited: number;
      readonly elapsedMs: number;
      readonly status: CudaWasmBackendStatus;
      readonly backendName: string;
    }
  | {
      readonly type: 'ERROR';
      readonly reqId: number;
      readonly error: string;
    };

const evaluator = new CudaWasmEvaluator(undefined, './cescacs-eval.wasm');
const tt = new TranspositionTable();
const history = new HistoryTable();

const workerScope = self as unknown as {
  onmessage: ((ev: MessageEvent<WorkerRequestMessage>) => void) | null;
  postMessage(msg: WorkerResponseMessage): void;
};

workerScope.onmessage = async (event: MessageEvent<WorkerRequestMessage>) => {
  const msg = event.data;
  try {
    if (msg.type === 'INIT') {
      const status = await evaluator.initialize();
      workerScope.postMessage({
        type: 'STATUS',
        reqId: msg.reqId,
        status,
        backendName: evaluator.backendName,
      });
      return;
    }

    if (msg.type === 'CONFIGURE_CUDA') {
      const status = await evaluator.configureLocalCudaBridge(msg.enabled, msg.endpointUrl);
      workerScope.postMessage({
        type: 'STATUS',
        reqId: msg.reqId,
        status,
        backendName: evaluator.backendName,
      });
      return;
    }

    if (msg.type === 'SEARCH') {
      const parsed = parsePdtl(msg.pdtl);
      if (!parsed.ok) {
        workerScope.postMessage({ type: 'ERROR', reqId: msg.reqId, error: parsed.error });
        return;
      }

      const result = await searchAlphaBetaWithQuiescence(parsed.state, evaluator, {
        maxDepth: msg.maxDepth,
        timeBudgetMs: msg.timeBudgetMs,
        maxNodes: msg.maxNodes,
        tt,
        history,
      });

      const candidates: SerializedCandidateMove[] = result.rankedMoves
        .slice(0, msg.topN)
        .map((c) => ({
          notation: formatCtlAnMove(c.move),
          scoreCentipawns: c.scoreCentipawns,
          from: c.move.from,
          to: c.move.to,
          pieceType: c.move.piece.type,
          castlingCode: c.move.castling?.code,
          promotion: c.move.promotion,
        }));

      workerScope.postMessage({
        type: 'SEARCH_RESULT',
        reqId: msg.reqId,
        candidates,
        completedDepth: result.completedDepth,
        nodesVisited: result.nodesVisited,
        elapsedMs: result.elapsedMs,
        status: evaluator.getStatus(),
        backendName: evaluator.backendName,
      });
    }
  } catch (err) {
    workerScope.postMessage({
      type: 'ERROR',
      reqId: msg.reqId,
      error: err instanceof Error ? err.message : 'Worker search failed.',
    });
  }
};
