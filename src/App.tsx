import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import contextMarkdown from '../context.md?raw';
import { BoardPresenter } from './adapters/boardPresenter';
import { BoardController, TextCommandController } from './adapters/controllers';
import { CpuReferenceEvaluator } from './adapters/cpuEvaluatorAdapter';
import { CudaEvaluatorAdapter } from './adapters/cudaEvaluatorAdapter';
import { CescacsOpeningBook } from './adapters/openingBookAdapter';
import { SwitchableBatchEvaluator } from './adapters/switchableEvaluator';
import { BroadcastNetworkTransport } from './adapters/network/broadcastTransport';
import { SwitchableNetworkTransport } from './adapters/network/switchableTransport';
import { WebBluetoothNetworkTransport } from './adapters/network/webBluetoothTransport';
import { WebRtcLanTransport } from './adapters/network/webRtcLanTransport';
import { WebSocketNetworkTransport } from './adapters/network/webSocketTransport';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  clampAlphaBetaDepth,
} from './application/alphaBetaSearch';
import { BoardViewModel, NetworkMessageDTO, TransportState } from './application/ports';
import { GameCoordinator } from './application/useCases';
import { INITIAL_CESCACS_PDTL } from './core/gameState';
import { parsePdtl } from './core/notation';
import { ContextViewer } from './infrastructure/ContextViewer';
import { EvaluatorMode, EvaluatorPanel } from './infrastructure/EvaluatorPanel';
import { HexBoardUI } from './infrastructure/HexBoardUI';
import { NetworkPanel, TransportMode } from './infrastructure/NetworkPanel';
import { NotationDocsViewer } from './infrastructure/NotationDocsViewer';
import { OpeningBookPanel } from './infrastructure/OpeningBookPanel';

type ActiveTab = 'context' | 'notation' | 'prototype' | 'layers';

const ARCHITECTURE_LAYERS = [
  {
    layer: '01. Domain (src/core/)',
    files:
      'hexCoords.ts · gameState.ts · ruleEngine.ts · positionAnalysis.ts · notation.ts · zobrist.ts · gameArchive.ts',
    summary:
      'Official 169-hex CTL board (P..Z × 0..28), 9 C\'escacs pieces (P, E, J, N, G, R, V, D, K), full move rules, threat analysis, 64-bit Zobrist hashing, PDTL, CTL-AN, saved game archives, and email formatting. Zero outer imports.',
  },
  {
    layer: '02. Application (src/application/)',
    files: 'ports.ts · useCases.ts · explorationService.ts · quiescenceSearch.ts',
    summary:
      'GameCoordinator orchestrating SubmitMove, SetupPositionFromText (PDTL), LoadGame, SyncGameToNetwork, EvaluateBestMoves (with check-aware Quiescence Search), and exploration analysis via IGamePresenter, INetworkTransport, IBatchEvaluator, and IOpeningBookPort.',
  },
  {
    layer: '03. Interface Adapters (src/adapters/)',
    files:
      'boardPresenter.ts · controllers.ts · cpuEvaluatorAdapter.ts · cudaEvaluatorAdapter.ts · cudaSoaCodec.ts · openingBookAdapter.ts · network/*',
    summary:
      'BoardPresenter converts domain state into BoardViewModel. CpuReferenceEvaluator and CudaEvaluatorAdapter (SoA binary HTTP bridge) swap behind SwitchableBatchEvaluator; CescacsOpeningBook implements IOpeningBookPort.',
  },
  {
    layer: '04. Frameworks & Drivers (src/infrastructure/ + cuda/)',
    files:
      'HexBoardUI.tsx · ExplorationBoardModal.tsx · OpeningBookPanel.tsx · PositionEditorBar.tsx · EvaluatorPanel.tsx · NetworkPanel.tsx · cuda/cescacs_eval.cu',
    summary:
      'Concrete 169-hex SVG board renderer, isolated variation/threat exploration sandbox, Zobrist Opening Book builder/explorer, visual custom initial position editor, email/archive workflows, and CUDA SoA GPU kernel + pinned-memory C++ HTTP server.',
  },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('context');
  const [transportMode, setTransportMode] = useState<TransportMode>('webrtc');
  const [evaluatorMode, setEvaluatorMode] = useState<EvaluatorMode>('cpu');
  const [viewModel, setViewModel] = useState<BoardViewModel | null>(null);
  const [networkLog, setNetworkLog] = useState<readonly NetworkMessageDTO[]>([]);

  const wiring = useMemo(() => {
    const parsed = parsePdtl(INITIAL_CESCACS_PDTL);
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }

    const webRtcTransport = new WebRtcLanTransport();
    const bluetoothTransport = new WebBluetoothNetworkTransport();
    const broadcastTransport = new BroadcastNetworkTransport();
    const webSocketTransport = new WebSocketNetworkTransport();
    const switchableTransport = new SwitchableNetworkTransport(webRtcTransport);

    const presenter = new BoardPresenter((vm) => setViewModel(vm));
    const cpuEvaluator = new CpuReferenceEvaluator();
    const cudaEvaluator = new CudaEvaluatorAdapter();
    const switchableEvaluator = new SwitchableBatchEvaluator(cpuEvaluator);
    const coordinator = new GameCoordinator(
      parsed.state,
      presenter,
      switchableTransport,
      switchableEvaluator
    );
    try {
      const savedDepth = window.localStorage.getItem('cescacs-proto-search-depth');
      if (savedDepth !== null) {
        coordinator.setSearchDepth(clampAlphaBetaDepth(Number(savedDepth)));
      }
    } catch {
      // Ignore storage access errors
    }
    const openingBook = new CescacsOpeningBook(true);
    const boardController = new BoardController(coordinator);
    const textController = new TextCommandController(coordinator);

    return {
      presenter,
      switchableTransport,
      webRtcTransport,
      bluetoothTransport,
      broadcastTransport,
      webSocketTransport,
      cpuEvaluator,
      cudaEvaluator,
      switchableEvaluator,
      openingBook,
      coordinator,
      boardController,
      textController,
    };
  }, []);

  const [transportState, setTransportState] = useState<TransportState>(() =>
    wiring.switchableTransport.getState()
  );

  useEffect(() => {
    const latest = wiring.presenter.getLatestViewModel();
    if (latest) {
      setViewModel(latest);
    }
    const unsubMsg = wiring.switchableTransport.subscribe(() => {
      setNetworkLog([...wiring.switchableTransport.getMessageLog()]);
    });
    const unsubState = wiring.switchableTransport.subscribeState((state) => {
      setTransportState(state);
    });
    return () => {
      unsubMsg();
      unsubState();
    };
  }, [wiring]);

  const handleSelectTransportMode = (mode: TransportMode) => {
    setTransportMode(mode);
    switch (mode) {
      case 'webrtc':
        wiring.switchableTransport.setTransport(wiring.webRtcTransport);
        break;
      case 'bluetooth':
        wiring.switchableTransport.setTransport(wiring.bluetoothTransport);
        break;
      case 'broadcast':
        wiring.switchableTransport.setTransport(wiring.broadcastTransport);
        break;
      case 'websocket':
        wiring.switchableTransport.setTransport(wiring.webSocketTransport);
        break;
    }
  };

  const handleSelectEvaluatorMode = (mode: EvaluatorMode) => {
    setEvaluatorMode(mode);
    wiring.switchableEvaluator.setEvaluator(
      mode === 'cuda' ? wiring.cudaEvaluator : wiring.cpuEvaluator
    );
  };

  const handleChangeSearchDepth = (depth: number) => {
    const clamped = clampAlphaBetaDepth(depth);
    wiring.boardController.handleSetSearchDepth(clamped);
    try {
      window.localStorage.setItem('cescacs-proto-search-depth', String(clamped));
    } catch {
      // Ignore storage access errors
    }
  };

  const handleDownloadContext = () => {
    const blob = new Blob([contextMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'context.md';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <header className="bg-white border-b border-slate-200">
        <div className="max-w-6xl mx-auto px-6 py-3.5 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('context');
            }}
            className="text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0 font-display"
          >
            C&apos;escacs
          </a>

          <nav className="flex items-center gap-6 text-sm font-medium text-slate-600">
            <button
              type="button"
              onClick={() => setActiveTab('context')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'context'
                  ? 'text-slate-900 underline underline-offset-4'
                  : 'hover:text-slate-900'
              }`}
            >
              Context Spec
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('notation')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'notation'
                  ? 'text-slate-900 underline underline-offset-4'
                  : 'hover:text-slate-900'
              }`}
            >
              Docs
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('prototype')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'prototype'
                  ? 'text-slate-900 underline underline-offset-4'
                  : 'hover:text-slate-900'
              }`}
            >
              Hex Prototype
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('layers')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'layers'
                  ? 'text-slate-900 underline underline-offset-4'
                  : 'hover:text-slate-900'
              }`}
            >
              Clean Layers
            </button>
          </nav>

          <button
            type="button"
            onClick={handleDownloadContext}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download context.md</span>
          </button>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8">
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-slate-900 text-balance font-display">
            C&apos;escacs Clean Architecture Project
          </h1>
          <p className="text-sm text-slate-600 mt-1">
            Static TypeScript web app with <span className="font-mono">context.md</span>, official
            notation &amp; rules, and Bluetooth / LAN P2P multiplayer adapters.
          </p>
        </div>

        {activeTab === 'context' && <ContextViewer />}

        {activeTab === 'notation' && <NotationDocsViewer />}

        {activeTab === 'prototype' && viewModel && (
          <HexBoardUI
            viewModel={viewModel}
            boardController={wiring.boardController}
            textController={wiring.textController}
            openingBookSlot={
              <OpeningBookPanel
                openingBook={wiring.openingBook}
                currentState={wiring.coordinator.getState()}
                initialPdtl={viewModel.initialPdtl}
                canSaveCurrentGame={viewModel.canSaveToOpeningBook}
                canLoadLines={viewModel.canLoadGame}
                isBoardLocked={viewModel.isBoardLocked}
                onPlayMoveNotation={(notation) =>
                  wiring.textController.submitMoveText(notation, { broadcast: true })
                }
                onLoadLineMoves={(moves) => wiring.textController.loadGame('', moves, true)}
                onRecalibrateWeights={() =>
                  wiring.openingBook.recalibrateWithEvaluator(
                    wiring.coordinator.getBatchEvaluator()
                  )
                }
              />
            }
            evaluatorPanelSlot={
              <EvaluatorPanel
                mode={evaluatorMode}
                onSelectMode={handleSelectEvaluatorMode}
                searchDepth={viewModel.searchDepth ?? DEFAULT_ALPHA_BETA_DEPTH}
                onChangeSearchDepth={handleChangeSearchDepth}
                cudaAdapter={wiring.cudaEvaluator}
                candidateMoves={viewModel.candidateMoves}
                bookMoves={wiring.openingBook.lookup(wiring.coordinator.getState())}
                isComputing={viewModel.isComputing}
                isBoardLocked={viewModel.isBoardLocked}
                onPlayBookMove={(notation) =>
                  wiring.textController.submitMoveText(notation, { broadcast: true })
                }
              />
            }
            networkPanelSlot={
              <NetworkPanel
                mode={transportMode}
                onSelectMode={handleSelectTransportMode}
                transportState={transportState}
                switchableTransport={wiring.switchableTransport}
                webRtcTransport={wiring.webRtcTransport}
                bluetoothTransport={wiring.bluetoothTransport}
                broadcastTransport={wiring.broadcastTransport}
                webSocketTransport={wiring.webSocketTransport}
                networkLog={networkLog}
                multiplayer={viewModel.multiplayer}
                onSelectRole={(role, offerHostColor) =>
                  wiring.boardController.handlePrepareNetworkRole(role, offerHostColor)
                }
                onSelectHostColor={(color) =>
                  wiring.boardController.handleSetPreferredHostColor(color)
                }
                onSyncGameToPeer={() => wiring.textController.syncGameToPeer()}
              />
            }
          />
        )}

        {activeTab === 'layers' && (
          <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
            {ARCHITECTURE_LAYERS.map((item) => (
              <div key={item.layer} className="p-6 space-y-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 className="text-base font-semibold text-slate-900">{item.layer}</h2>
                  <span className="text-xs font-mono text-slate-500">{item.files}</span>
                </div>
                <p className="text-sm text-slate-600 leading-relaxed max-w-3xl">{item.summary}</p>
              </div>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
