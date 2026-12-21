import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  CudaBatchRunTelemetry,
  CudaEvaluatorAdapter,
  CudaHealthInfo,
} from '../adapters/cudaEvaluatorAdapter';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  MAX_ALPHA_BETA_DEPTH,
  MIN_ALPHA_BETA_DEPTH,
} from '../application/alphaBetaSearch';
import { CandidateMoveScore, OpeningBookMoveCandidate } from '../application/ports';

export type EvaluatorMode = 'cpu' | 'cuda';

interface EvaluatorPanelProps {
  mode: EvaluatorMode;
  onSelectMode: (mode: EvaluatorMode) => void;
  searchDepth: number;
  onChangeSearchDepth: (depth: number) => void;
  cudaAdapter: CudaEvaluatorAdapter;
  candidateMoves: readonly CandidateMoveScore[];
  bookMoves?: readonly OpeningBookMoveCandidate[];
  onPlayBookMove?: (notation: string) => void;
  isComputing?: boolean;
  isBoardLocked?: boolean;
  onEvaluate?: () => void;
}

export const EvaluatorPanel: React.FC<EvaluatorPanelProps> = ({
  mode,
  onSelectMode,
  searchDepth,
  onChangeSearchDepth,
  cudaAdapter,
  candidateMoves,
  bookMoves = [],
  onPlayBookMove,
  isComputing = false,
  isBoardLocked = false,
}) => {
  const [endpointUrl, setEndpointUrl] = useState(() => cudaAdapter.getEndpointUrl());
  const [fallbackToCpu, setFallbackToCpu] = useState(() => cudaAdapter.getFallbackToCpu());
  const [exactMobility, setExactMobility] = useState(() =>
    cudaAdapter.getIncludeExactMobility()
  );
  const [health, setHealth] = useState<CudaHealthInfo | null>(() =>
    cudaAdapter.getLastHealth()
  );
  const [telemetry, setTelemetry] = useState<CudaBatchRunTelemetry | null>(() =>
    cudaAdapter.getLastTelemetry()
  );
  const [isProbing, setIsProbing] = useState(false);

  useEffect(() => {
    return cudaAdapter.subscribe(() => {
      setHealth(cudaAdapter.getLastHealth());
      setTelemetry(cudaAdapter.getLastTelemetry());
    });
  }, [cudaAdapter]);

  const handleEndpointBlur = () => {
    cudaAdapter.setEndpointUrl(endpointUrl);
  };

  const handleProbeHealth = async () => {
    cudaAdapter.setEndpointUrl(endpointUrl);
    setIsProbing(true);
    try {
      await cudaAdapter.probeHealth();
    } finally {
      setIsProbing(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Engine Backend &amp; Search</h3>
          <p className="text-xs text-slate-500">
            Select CPU or CUDA backend for computer-controlled turns
          </p>
        </div>
        {isComputing && (
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-800 whitespace-nowrap shrink-0">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            <span>Computing</span>
          </span>
        )}
      </div>

      {/* Alpha-Beta Search Depth Control */}
      <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg space-y-2">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor="proto-ab-depth-select"
            className="text-xs font-semibold text-slate-800"
          >
            Alpha-Beta Search Depth
          </label>
          <div className="flex items-center gap-2">
            {searchDepth !== DEFAULT_ALPHA_BETA_DEPTH && (
              <button
                type="button"
                disabled={isComputing}
                onClick={() => onChangeSearchDepth(DEFAULT_ALPHA_BETA_DEPTH)}
                className="text-[11px] font-medium text-teal-700 hover:text-teal-900 underline underline-offset-2 disabled:opacity-45"
              >
                Reset ({DEFAULT_ALPHA_BETA_DEPTH})
              </button>
            )}
            <select
              id="proto-ab-depth-select"
              value={searchDepth}
              disabled={isComputing}
              onChange={(e) => onChangeSearchDepth(Number(e.target.value))}
              className="px-2 py-1 text-xs font-mono font-semibold text-slate-900 bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-900 disabled:opacity-50"
            >
              {Array.from(
                { length: MAX_ALPHA_BETA_DEPTH - MIN_ALPHA_BETA_DEPTH + 1 },
                (_, i) => MIN_ALPHA_BETA_DEPTH + i
              ).map((d) => (
                <option key={d} value={d}>
                  {d} ply{d === DEFAULT_ALPHA_BETA_DEPTH ? ' (Default)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        <input
          type="range"
          min={MIN_ALPHA_BETA_DEPTH}
          max={MAX_ALPHA_BETA_DEPTH}
          step={1}
          value={searchDepth}
          disabled={isComputing}
          aria-label="Alpha-Beta search depth"
          onChange={(e) => onChangeSearchDepth(Number(e.target.value))}
          className="w-full accent-teal-700 cursor-pointer disabled:opacity-50"
        />

        <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 tabular-nums">
          <span>{MIN_ALPHA_BETA_DEPTH} ply (Fast)</span>
          <span>{DEFAULT_ALPHA_BETA_DEPTH} (Default)</span>
          <span>{MAX_ALPHA_BETA_DEPTH} ply (Deep)</span>
        </div>

        {searchDepth >= 7 && (
          <p className="text-[11px] text-amber-800">
            High depth ({searchDepth} ply): iterative deepening scales time/node budget and works
            best on fast multi-core CPUs or NVIDIA CUDA.
          </p>
        )}
      </div>

      {/* Evaluator Backend Selector */}
      <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-lg">
        <button
          type="button"
          onClick={() => onSelectMode('cpu')}
          className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
            mode === 'cpu'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          CPU Reference
        </button>
        <button
          type="button"
          onClick={() => onSelectMode('cuda')}
          className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
            mode === 'cuda'
              ? 'bg-white text-slate-900 shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          NVIDIA CUDA (SoA)
        </button>
      </div>

      {mode === 'cuda' && (
        <div className="space-y-3 p-3 bg-slate-50 border border-slate-200 rounded-lg">
          <div className="space-y-1.5">
            <label htmlFor="cuda-endpoint" className="block text-xs font-medium text-slate-700">
              CUDA Daemon Endpoint (<span className="font-mono">cuda/cescacs_cuda_server</span>)
            </label>
            <div className="flex gap-2">
              <input
                id="cuda-endpoint"
                type="text"
                value={endpointUrl}
                onChange={(e) => setEndpointUrl(e.target.value)}
                onBlur={handleEndpointBlur}
                placeholder="http://127.0.0.1:8787"
                className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-200 rounded-md focus:outline-none focus:border-slate-900"
              />
              <button
                type="button"
                onClick={handleProbeHealth}
                disabled={isProbing}
                className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-white border border-slate-200 hover:bg-slate-100 rounded-md whitespace-nowrap shrink-0"
              >
                {isProbing ? 'Checking...' : 'Check /health'}
              </button>
            </div>
          </div>

          <div className="space-y-1.5 text-xs text-slate-700">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={fallbackToCpu}
                onChange={(e) => {
                  setFallbackToCpu(e.target.checked);
                  cudaAdapter.setFallbackToCpu(e.target.checked);
                }}
                className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Fallback to CPU Reference if CUDA server is unreachable</span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={exactMobility}
                onChange={(e) => {
                  setExactMobility(e.target.checked);
                  cudaAdapter.setIncludeExactMobility(e.target.checked);
                }}
                className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
              />
              <span>Send exact CPU legal move counts (flags=1) for CPU/GPU parity</span>
            </label>
          </div>

          {health && (
            <div className="pt-2 border-t border-slate-200 text-xs space-y-0.5">
              <div className="flex items-center gap-2 font-mono">
                <span className={health.reachable ? 'text-emerald-700 font-semibold' : 'text-red-700 font-semibold'}>
                  {health.reachable ? 'CUDA Ready' : 'CUDA Offline'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="text-slate-700 truncate">{health.deviceName}</span>
              </div>
              {health.reachable ? (
                <div className="text-slate-500 font-mono tabular-nums">
                  {health.multiProcessorCount} SMs · SM {health.computeCapability} ·{' '}
                  {Math.round(health.totalGlobalMemBytes / (1024 * 1024))} MB VRAM
                </div>
              ) : (
                health.error && <div className="text-red-700">{health.error}</div>
              )}
            </div>
          )}

          {telemetry && (
            <div className="pt-2 border-t border-slate-200 text-xs font-mono text-slate-600 space-y-0.5 tabular-nums">
              <div>
                Last SoA batch: {telemetry.batchSize} boards · pitch {telemetry.pitch} ·{' '}
                {telemetry.packetBytes} bytes
              </div>
              <div>
                Execution: {telemetry.executedOn === 'cuda' ? 'GPU CUDA' : 'CPU Fallback'} ·{' '}
                {telemetry.roundtripMs} ms
                {telemetry.kernelMicros !== null ? ` (kernel ${telemetry.kernelMicros} µs)` : ''}
              </div>
              {telemetry.fallbackReason && (
                <div className="text-amber-700 font-sans">
                  Fallback reason: {telemetry.fallbackReason}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {bookMoves.length > 0 && (
        <div className="p-3 bg-teal-50/70 border border-teal-200 rounded-lg space-y-1.5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-teal-950">Opening Book (Zobrist 64-bit)</span>
            <span className="font-mono text-teal-700">{bookMoves.length} hits</span>
          </div>
          <div className="divide-y divide-teal-100">
            {bookMoves.slice(0, 4).map((bm) => (
              <div
                key={bm.moveNotation}
                className="py-1 flex items-center justify-between gap-2 text-xs font-mono"
              >
                <div className="min-w-0">
                  <span className="font-semibold text-slate-900">{bm.moveNotation}</span>
                  {bm.openingName && (
                    <span className="ml-2 font-sans text-teal-800 truncate">{bm.openingName}</span>
                  )}
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-teal-700 tabular-nums">w:{bm.weight}</span>
                  {onPlayBookMove && (
                    <button
                      type="button"
                      disabled={isBoardLocked}
                      onClick={() => onPlayBookMove(bm.moveNotation)}
                      className="px-2 py-0.5 font-sans text-xs font-medium text-white bg-teal-700 hover:bg-teal-800 disabled:opacity-45 rounded"
                    >
                      Play
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {candidateMoves.length === 0 ? (
        <p className="text-xs text-slate-500">
          {isComputing
            ? 'Computer is computing the next move...'
            : 'Candidate scores from the latest computer turn appear here automatically.'}
        </p>
      ) : (
        <div className="divide-y divide-slate-100">
          {candidateMoves.map((cand, idx) => (
            <div
              key={cand.notation}
              className="py-2 flex items-center justify-between text-xs font-mono"
            >
              <span className="text-slate-700">
                {idx + 1}. {cand.notation}
                {cand.searchDepth ? ` · d${cand.searchDepth}` : ''}
                {cand.resolvedViaQuiescence ? ' (q-search)' : ''}
              </span>
              <span className="font-semibold text-teal-700 tabular-nums">
                {cand.scoreCentipawns >= 0 ? `+${cand.scoreCentipawns}` : cand.scoreCentipawns} cp
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
