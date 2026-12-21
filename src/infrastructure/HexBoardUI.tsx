import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Flag,
  Handshake,
  Loader2,
  Lock,
  Mail,
  Pause,
  Play,
  RotateCcw,
  Square,
  Upload,
} from 'lucide-react';
import { BoardController, TextCommandController } from '../adapters/controllers';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  MAX_ALPHA_BETA_DEPTH,
  MIN_ALPHA_BETA_DEPTH,
} from '../application/alphaBetaSearch';
import { BoardViewModel, ExplorationTimelineNode, GameMode } from '../application/ports';
import {
  GameState,
  HexPiece,
  INITIAL_CESCACS_PDTL,
  PieceColor,
  PieceType,
} from '../core/gameState';
import { ctlToPixel, hexToCtl } from '../core/hexCoords';
import { parsePdtl, serializePdtl } from '../core/notation';
import { ExplorationBoardModal } from './ExplorationBoardModal';
import {
  EditorBrush,
  PositionEditorBar,
  updateDraftBoardWithBrush,
} from './PositionEditorBar';

interface HexBoardUIProps {
  viewModel: BoardViewModel;
  boardController: BoardController;
  textController: TextCommandController;
  openingBookSlot: React.ReactNode;
  evaluatorPanelSlot: React.ReactNode;
  networkPanelSlot: React.ReactNode;
}

type WorkspaceTab = 'play' | 'position' | 'archive' | 'book' | 'analysis';

const GAME_MODE_OPTIONS: readonly { id: GameMode; label: string }[] = [
  { id: 'human-human', label: 'Human–Human' },
  { id: 'human-machine', label: 'Human–Machine' },
  { id: 'machine-human', label: 'Machine–Human' },
  { id: 'machine-machine', label: 'Machine–Machine' },
];

const PIECE_NAMES: Record<PieceType, string> = {
  P: 'Pawn',
  E: 'Elephant',
  J: 'Bishop',
  N: 'Knight',
  G: 'Pegasus',
  R: 'Rook',
  V: 'Wyvern',
  D: 'Queen',
  K: 'King',
};

const KINGS_ONLY_PDTL = '/27:1k/1:1K/ w ---- - 0 1';

// 0 = Black hex, 1 = White hex, 2 = Colored hex (midline F14)
const HEX_FILLS: readonly [string, string, string] = ['#CBD5E1', '#FFFFFF', '#E2E8F0'];

function hexPolygonPoints(cx: number, cy: number, size: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i);
    const x = cx + size * Math.cos(angle);
    const y = cy + size * Math.sin(angle);
    pts.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return pts.join(' ');
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

function colorName(color: PieceColor): string {
  return color === 'w' ? 'White' : 'Black';
}

export const HexBoardUI: React.FC<HexBoardUIProps> = ({
  viewModel,
  boardController,
  textController,
  openingBookSlot,
  evaluatorPanelSlot,
  networkPanelSlot,
}) => {
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('play');
  const [moveText, setMoveText] = useState('');
  const [emailMoveText, setEmailMoveText] = useState('');
  const [broadcastManualMove, setBroadcastManualMove] = useState(true);
  const [pdtlText, setPdtlText] = useState(viewModel.pdtlString);
  const [gameImportText, setGameImportText] = useState('');
  const [showCoords, setShowCoords] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [confirmingResign, setConfirmingResign] = useState(false);
  const [confirmingDraw, setConfirmingDraw] = useState(false);

  // Visual Initial Position Editor state
  const [isEditingPosition, setIsEditingPosition] = useState(false);
  const [editorBrush, setEditorBrush] = useState<EditorBrush>({
    kind: 'piece',
    color: 'w',
    type: 'P',
  });
  const [draftBoard, setDraftBoard] = useState<Map<string, HexPiece>>(() => new Map());
  const [draftTurn, setDraftTurn] = useState<PieceColor>('w');
  const [draftCastling, setDraftCastling] = useState('--');
  const [draftMoveNumber, setDraftMoveNumber] = useState(1);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [explorationSession, setExplorationSession] = useState<
    | { mode: 'board'; rootState: GameState }
    | { mode: 'game'; rootState: GameState; recordedTimeline: readonly ExplorationTimelineNode[] }
    | null
  >(null);

  const pdtlFileInputRef = useRef<HTMLInputElement | null>(null);
  const gameFileInputRef = useRef<HTMLInputElement | null>(null);

  const isGuestConnected =
    viewModel.multiplayer.isRemoteConnected && viewModel.multiplayer.role === 'guest';
  const isRemoteHumanMatch =
    viewModel.gameMode === 'human-human' &&
    viewModel.multiplayer.isRemoteConnected &&
    viewModel.multiplayer.localColor !== null;
  const hasIncomingDrawOffer =
    isRemoteHumanMatch &&
    viewModel.pendingDrawOfferBy !== null &&
    viewModel.pendingDrawOfferBy !== viewModel.multiplayer.localColor;
  const hasOutgoingDrawOffer =
    isRemoteHumanMatch &&
    viewModel.pendingDrawOfferBy !== null &&
    viewModel.pendingDrawOfferBy === viewModel.multiplayer.localColor;
  const isVsMachine =
    viewModel.gameMode === 'human-machine' || viewModel.gameMode === 'machine-human';

  useEffect(() => {
    setPdtlText(viewModel.pdtlString);
  }, [viewModel.pdtlString]);

  useEffect(() => {
    if (!viewModel.hasHuman && workspaceTab === 'play') {
      setWorkspaceTab('analysis');
    }
  }, [viewModel.hasHuman, workspaceTab]);

  useEffect(() => {
    if (!viewModel.canEditPosition && isEditingPosition) {
      setIsEditingPosition(false);
    }
  }, [viewModel.canEditPosition, isEditingPosition]);

  useEffect(() => {
    if (viewModel.matchStatus === 'finished' || !viewModel.hasHuman) {
      setConfirmingResign(false);
      setConfirmingDraw(false);
    }
  }, [viewModel.matchStatus, viewModel.hasHuman]);

  useEffect(() => {
    if (viewModel.pendingDrawOfferBy !== null) {
      setConfirmingDraw(false);
    }
  }, [viewModel.pendingDrawOfferBy]);

  const hexSize = 18;

  const handleCopy = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    } catch {
      setCopiedKey(null);
    }
  };

  const handleMoveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!moveText.trim() || viewModel.isBoardLocked) return;
    textController.submitMoveText(moveText, {
      broadcast: broadcastManualMove && viewModel.gameMode === 'human-human',
      source: 'manual',
    });
    setMoveText('');
  };

  const handleEmailMoveSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!emailMoveText.trim() || viewModel.isComputing || viewModel.matchStatus === 'finished') {
      return;
    }
    textController.submitMoveText(emailMoveText, {
      broadcast: false,
      source: 'email',
    });
    setEmailMoveText('');
  };

  const handlePdtlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdtlText.trim() || !viewModel.canEditPosition) return;
    textController.applySetupText(pdtlText);
  };

  const handleResetDefault = () => {
    if (!viewModel.canEditPosition) return;
    setPdtlText(INITIAL_CESCACS_PDTL);
    textController.applySetupText(INITIAL_CESCACS_PDTL);
  };

  const openVisualEditorFromPdtl = (pdtlSource: string) => {
    if (!viewModel.canEditPosition) return;
    const parsed = parsePdtl(pdtlSource);
    const board = new Map<string, HexPiece>();
    if (parsed.ok) {
      for (const [k, piece] of parsed.state.board.entries()) {
        board.set(k, piece);
      }
      setDraftTurn(parsed.state.turn);
      setDraftCastling(parsed.state.castlingStatus);
      setDraftMoveNumber(parsed.state.moveNumber);
    } else {
      for (const cell of viewModel.cells) {
        if (cell.piece) board.set(cell.key, cell.piece);
      }
      setDraftTurn(viewModel.turn);
      setDraftCastling('--');
      setDraftMoveNumber(viewModel.moveNumber);
    }
    setDraftBoard(board);
    setEditorError(null);
    setIsEditingPosition(true);
  };

  const handleLoadEditorPreset = (preset: 'default' | 'kings-only' | 'current') => {
    const source =
      preset === 'default'
        ? INITIAL_CESCACS_PDTL
        : preset === 'kings-only'
          ? KINGS_ONLY_PDTL
          : viewModel.pdtlString;
    openVisualEditorFromPdtl(source);
  };

  const handleApplyVisualEditor = () => {
    if (!viewModel.canEditPosition) return;
    let whiteKings = 0;
    let blackKings = 0;
    for (const p of draftBoard.values()) {
      if (p.type === 'K') {
        if (p.color === 'w') whiteKings++;
        else blackKings++;
      }
    }
    if (whiteKings !== 1 || blackKings !== 1) {
      setEditorError(
        `Board must contain exactly 1 White King and 1 Black King (found W:${whiteKings}, B:${blackKings}).`
      );
      return;
    }

    const pdtl = serializePdtl({
      turn: draftTurn,
      castlingStatus: draftCastling.trim() || '--',
      enPassantField: '-',
      halfmoveClock: 0,
      moveNumber: draftMoveNumber,
      board: draftBoard,
      history: [],
    });

    textController.applySetupText(pdtl);
    setIsEditingPosition(false);
    setEditorError(null);
  };

  const handlePdtlFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !viewModel.canEditPosition) return;
    const text = await file.text();
    setPdtlText(text.trim());
    textController.applySetupText(text);
    e.target.value = '';
  };

  const handleGameFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !viewModel.canLoadGame) return;
    const text = await file.text();
    setGameImportText(text);
    textController.loadGameText(text);
    e.target.value = '';
  };

  const handleLoadGameFromText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!gameImportText.trim() || !viewModel.canLoadGame) return;
    textController.loadGameText(gameImportText);
  };

  const topCandidate = viewModel.candidateMoves[0]?.move;
  const bestFromPixel = !isEditingPosition && topCandidate ? ctlToPixel(topCandidate.from, hexSize) : null;
  const bestToPixel = !isEditingPosition && topCandidate ? ctlToPixel(topCandidate.to, hexSize) : null;

  const movePairs: { number: number; white?: string; black?: string }[] = [];
  for (let i = 0; i < viewModel.moveLog.length; i += 2) {
    movePairs.push({
      number: Math.floor(i / 2) + 1,
      white: viewModel.moveLog[i],
      black: viewModel.moveLog[i + 1],
    });
  }

  const visibleTabs: readonly (readonly [WorkspaceTab, string])[] = viewModel.hasHuman
    ? ([
        ['play', 'Play'],
        ['position', 'Position'],
        ['archive', 'Game'],
        ['book', 'Openings'],
        ['analysis', 'Analysis'],
      ] as const)
    : ([
        ['position', 'Position'],
        ['archive', 'Game'],
        ['book', 'Openings'],
        ['analysis', 'Analysis'],
      ] as const);

  const matchStatusLabel =
    viewModel.matchStatus === 'finished'
      ? 'Finished'
      : viewModel.matchStatus === 'paused'
        ? 'Paused'
        : viewModel.isComputing
          ? 'Computing'
          : 'Active';

  const networkIdentityLabel =
    viewModel.multiplayer.isRemoteConnected && viewModel.multiplayer.localColor
      ? viewModel.multiplayer.role === 'host'
        ? `Host · Playing ${colorName(viewModel.multiplayer.localColor)}`
        : `Guest · Playing ${colorName(viewModel.multiplayer.localColor)}`
      : null;

  const waitingRoleLabel =
    viewModel.multiplayer.role === 'guest' ? 'Host' : 'Guest';

  const canUseEmailAlternateInput =
    viewModel.gameMode === 'human-human' &&
    !viewModel.isComputing &&
    viewModel.matchStatus !== 'finished';

  return (
    <div className="space-y-6">
      {/* Match Toolbar: Four Modes + Lifecycle Controls */}
      <div className="bg-white border border-slate-200 rounded-xl px-5 py-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {GAME_MODE_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                disabled={!viewModel.canSwitchMode && viewModel.gameMode !== opt.id}
                onClick={() => boardController.handleSetGameMode(opt.id)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  viewModel.gameMode === opt.id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900 disabled:opacity-45 disabled:hover:text-slate-600'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 whitespace-nowrap shrink-0">
              <span className="font-medium">Depth</span>
              <select
                aria-label="Alpha-Beta search depth"
                value={viewModel.searchDepth}
                disabled={viewModel.isComputing}
                onChange={(e) => {
                  const next = Number(e.target.value);
                  boardController.handleSetSearchDepth(next);
                  try {
                    window.localStorage.setItem('cescacs-proto-search-depth', String(next));
                  } catch {
                    // Ignore storage errors
                  }
                }}
                className="px-2 py-1 text-xs font-mono font-semibold text-slate-900 bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-900 disabled:opacity-45"
              >
                {Array.from(
                  { length: MAX_ALPHA_BETA_DEPTH - MIN_ALPHA_BETA_DEPTH + 1 },
                  (_, i) => MIN_ALPHA_BETA_DEPTH + i
                ).map((d) => (
                  <option key={d} value={d}>
                    d{d}{d === DEFAULT_ALPHA_BETA_DEPTH ? ' (def)' : ''}
                  </option>
                ))}
              </select>
            </label>
            {viewModel.hasHuman && viewModel.matchStatus !== 'finished' && (
              <>
                {viewModel.matchStatus === 'paused' ? (
                  <button
                    type="button"
                    onClick={() => boardController.handleResumeGame()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Resume</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => boardController.handlePauseGame()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Pause className="w-3.5 h-3.5" />
                    <span>Pause</span>
                  </button>
                )}

                {hasIncomingDrawOffer ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => boardController.handleAcceptDrawOffer()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <Handshake className="w-3.5 h-3.5" />
                      <span>Accept Draw (1-1)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => boardController.handleDeclineDrawOffer()}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Decline
                    </button>
                  </div>
                ) : hasOutgoingDrawOffer ? (
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded-lg opacity-80 whitespace-nowrap shrink-0"
                  >
                    <Handshake className="w-3.5 h-3.5" />
                    <span>Draw Offered...</span>
                  </button>
                ) : isRemoteHumanMatch || isVsMachine ? (
                  <button
                    type="button"
                    disabled={viewModel.isComputing}
                    onClick={() => {
                      setConfirmingResign(false);
                      void boardController.handleOfferOrAgreeDraw();
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Handshake className="w-3.5 h-3.5" />
                    <span>Offer Draw</span>
                  </button>
                ) : confirmingDraw ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingDraw(false);
                        void boardController.handleOfferOrAgreeDraw();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-amber-700 hover:bg-amber-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <Handshake className="w-3.5 h-3.5" />
                      <span>Confirm Draw (1-1)</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingDraw(false)}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingResign(false);
                      setConfirmingDraw(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 hover:bg-amber-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Handshake className="w-3.5 h-3.5" />
                    <span>Agree Draw</span>
                  </button>
                )}

                {confirmingResign ? (
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmingResign(false);
                        boardController.handleResignGame();
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-red-700 hover:bg-red-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      <Flag className="w-3.5 h-3.5" />
                      <span>Confirm Resign</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmingResign(false)}
                      className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmingDraw(false);
                      setConfirmingResign(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-red-700 bg-red-50 border border-red-200 hover:bg-red-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Flag className="w-3.5 h-3.5" />
                    <span>Resign</span>
                  </button>
                )}
              </>
            )}

            {!viewModel.hasHuman && viewModel.matchStatus !== 'finished' && (
              <>
                {viewModel.matchStatus === 'active' ? (
                  <button
                    type="button"
                    onClick={() => boardController.handlePauseGame()}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Square className="w-3 h-3" />
                    <span>Stop</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => boardController.handleResumeGame()}
                    className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Start</span>
                  </button>
                )}
              </>
            )}

            {viewModel.matchStatus === 'finished' && !isGuestConnected && (
              <button
                type="button"
                onClick={() => boardController.handleNewGame()}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>New Game</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 text-xs text-slate-600">
          <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
            <span className="font-semibold text-slate-900">
              {viewModel.gameOutcome ? viewModel.gameOutcome.label : viewModel.turnLabel}
            </span>
            <span aria-hidden="true">·</span>
            <span>Move {viewModel.moveNumber}</span>
            <span aria-hidden="true">·</span>
            <span
              className={
                viewModel.matchStatus === 'paused'
                  ? 'text-amber-800 font-semibold'
                  : viewModel.matchStatus === 'finished'
                    ? 'text-slate-900 font-semibold'
                    : viewModel.isComputing
                      ? 'text-amber-800 font-semibold'
                      : 'text-emerald-700 font-semibold'
              }
            >
              {matchStatusLabel}
            </span>
            {networkIdentityLabel && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-slate-900 font-sans font-medium">{networkIdentityLabel}</span>
              </>
            )}
            {viewModel.checkSymbol && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  className="text-red-700 font-semibold"
                  title={viewModel.checkLabel ?? undefined}
                >
                  {viewModel.checkSymbol}
                </span>
              </>
            )}
          </div>

          <span className="text-xs text-slate-500">
            {isGuestConnected
              ? 'Guest mode synced from Host · Disconnect to change mode or load'
              : !viewModel.canSwitchMode
                ? 'Pause or finish the game to switch modes, save, or load'
                : !viewModel.hasHuman
                  ? 'Automated match with ~750 ms pause between moves'
                  : viewModel.matchStatus === 'paused'
                    ? 'Paused · Move as player to turn to auto-resume'
                    : ''}
          </span>
        </div>
      </div>

      {/* Main 2-Column Board + Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left: 169-Hex CTL Board Canvas + Optional Visual Position Editor */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-6">
          <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
            <div>
              <h2 className="text-lg font-semibold text-slate-900">
                169-Hex Board (CTL Coordinates)
              </h2>
              <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-0.5 font-mono">
                <span>{viewModel.turnLabel}</span>
                {viewModel.isCustomInitialPosition && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="text-slate-700">Custom Initial</span>
                  </>
                )}
              </div>
              <div
                className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-400 mt-1 font-mono tabular-nums"
                aria-label="Current board evaluation"
              >
                <span>Eval</span>
                <span aria-hidden="true">·</span>
                <span>
                  White{' '}
                  <span className="text-slate-600">
                    {viewModel.boardEvaluation.whiteCp > 0
                      ? `+${viewModel.boardEvaluation.whiteCp}`
                      : viewModel.boardEvaluation.whiteCp}{' '}
                    cp
                  </span>
                  {viewModel.boardEvaluation.whiteDeltaCp !== null && (
                    <span
                      className={
                        viewModel.boardEvaluation.whiteDeltaCp > 0
                          ? 'ml-1 text-emerald-700/80'
                          : viewModel.boardEvaluation.whiteDeltaCp < 0
                            ? 'ml-1 text-rose-700/80'
                            : 'ml-1 text-slate-400'
                      }
                    >
                      (Δ
                      {viewModel.boardEvaluation.whiteDeltaCp > 0
                        ? `+${viewModel.boardEvaluation.whiteDeltaCp}`
                        : viewModel.boardEvaluation.whiteDeltaCp}
                      )
                    </span>
                  )}
                </span>
                <span aria-hidden="true">·</span>
                <span>
                  Black{' '}
                  <span className="text-slate-600">
                    {viewModel.boardEvaluation.blackCp > 0
                      ? `+${viewModel.boardEvaluation.blackCp}`
                      : viewModel.boardEvaluation.blackCp}{' '}
                    cp
                  </span>
                  {viewModel.boardEvaluation.blackDeltaCp !== null && (
                    <span
                      className={
                        viewModel.boardEvaluation.blackDeltaCp > 0
                          ? 'ml-1 text-emerald-700/80'
                          : viewModel.boardEvaluation.blackDeltaCp < 0
                            ? 'ml-1 text-rose-700/80'
                            : 'ml-1 text-slate-400'
                      }
                    >
                      (Δ
                      {viewModel.boardEvaluation.blackDeltaCp > 0
                        ? `+${viewModel.boardEvaluation.blackDeltaCp}`
                        : viewModel.boardEvaluation.blackDeltaCp}
                      )
                    </span>
                  )}
                </span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setShowCoords((v) => !v)}
                className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {showCoords ? 'Hide CTL' : 'Show CTL'}
              </button>
              <button
                type="button"
                disabled={!viewModel.canEditPosition}
                onClick={() =>
                  isEditingPosition
                    ? setIsEditingPosition(false)
                    : openVisualEditorFromPdtl(viewModel.pdtlString)
                }
                className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-45 ${
                  isEditingPosition
                    ? 'text-white bg-amber-700 hover:bg-amber-800'
                    : 'text-slate-700 bg-slate-100 hover:bg-slate-200'
                }`}
              >
                {isEditingPosition ? 'Editing Initial' : 'Setup Position'}
              </button>
              {viewModel.hasHuman && (
                <button
                  type="button"
                  disabled={isEditingPosition || viewModel.isComputing}
                  onClick={() =>
                    setExplorationSession({
                      mode: 'board',
                      rootState: boardController.createExplorationSnapshot(),
                    })
                  }
                  className="px-3 py-1.5 text-xs font-medium text-teal-800 bg-teal-50 border border-teal-200 hover:bg-teal-100 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  title="Open an isolated exploration hex board from the current position"
                >
                  Explore Board
                </button>
              )}
              <button
                type="button"
                disabled={!viewModel.canExploreGame || isEditingPosition}
                onClick={() => {
                  const timeline = boardController.createGameExplorationTimeline();
                  if (timeline && timeline.length > 0) {
                    setExplorationSession({
                      mode: 'game',
                      rootState: timeline[0].state,
                      recordedTimeline: timeline,
                    });
                  }
                }}
                className="px-3 py-1.5 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                title={
                  viewModel.canExploreGame
                    ? 'Explore the full game from the initial position and branch variations'
                    : 'Available once a game has started or been loaded and is paused or finished'
                }
              >
                Explore Game
              </button>
            </div>
          </div>

          {isEditingPosition && (
            <PositionEditorBar
              brush={editorBrush}
              onChangeBrush={setEditorBrush}
              turn={draftTurn}
              onChangeTurn={setDraftTurn}
              castlingStatus={draftCastling}
              onChangeCastlingStatus={setDraftCastling}
              moveNumber={draftMoveNumber}
              onChangeMoveNumber={setDraftMoveNumber}
              editorError={editorError}
              pieceCount={draftBoard.size}
              onLoadPreset={handleLoadEditorPreset}
              onCancel={() => setIsEditingPosition(false)}
              onApply={handleApplyVisualEditor}
            />
          )}

          {!isEditingPosition && viewModel.isWaitingForRemotePeer && !viewModel.isComputing && (
            <div className="mt-4 px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg flex items-center gap-2 text-xs text-slate-700">
              <Lock className="w-3.5 h-3.5 shrink-0 text-slate-500" />
              <span>
                Waiting for {waitingRoleLabel} ({colorName(viewModel.turn)}) to move. Board input
                is locked for your turn.
              </span>
            </div>
          )}

          {!isEditingPosition && viewModel.pendingPromotion && (
            <div className="mt-4 p-3 bg-amber-50 border border-amber-200 rounded-lg flex flex-wrap items-center justify-between gap-3">
              <span className="text-xs font-medium text-amber-900">
                {viewModel.pendingPromotion.isDelayed
                  ? `Forced promotion at ${hexToCtl(viewModel.pendingPromotion.to)}:`
                  : `Promote pawn at ${hexToCtl(viewModel.pendingPromotion.to)}:`}
              </span>
              <div className="flex flex-wrap gap-1.5">
                {viewModel.pendingPromotion.options.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    disabled={viewModel.isBoardLocked}
                    onClick={() => boardController.handleConfirmPromotion(opt)}
                    className="px-3 py-1 text-xs font-mono font-semibold text-slate-900 bg-white border border-amber-300 hover:bg-amber-100 disabled:opacity-45 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {opt} · {PIECE_NAMES[opt]}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="mt-4 flex justify-center relative">
            <svg
              viewBox="-235 -245 470 490"
              className={`w-full max-w-[540px] h-auto select-none ${
                !isEditingPosition && viewModel.isBoardLocked ? 'pointer-events-none' : ''
              }`}
              role="img"
              aria-label="C'escacs 169-hexagonal chess board"
              aria-busy={viewModel.isComputing}
            >
              <defs>
                <marker
                  id="best-move-arrow"
                  markerWidth="8"
                  markerHeight="8"
                  refX="6"
                  refY="3"
                  orient="auto"
                >
                  <path d="M0,0 L0,6 L7,3 z" fill="#0F766E" />
                </marker>
              </defs>

              {viewModel.cells.map((cell) => {
                const { x, y } = ctlToPixel({ q: cell.q, line: cell.line }, hexSize);
                const renderedPiece = isEditingPosition
                  ? draftBoard.get(cell.key)
                  : cell.piece;

                let fill = HEX_FILLS[cell.colorIndex];
                if (!isEditingPosition && (cell.isLastMoveFrom || cell.isLastMoveTo)) {
                  fill = '#FEF3C7';
                }
                if (!isEditingPosition && cell.isSelected) {
                  fill = '#BFDBFE';
                }

                return (
                  <g
                    key={cell.key}
                    onClick={() => {
                      if (isEditingPosition) {
                        setDraftBoard((prev) =>
                          updateDraftBoardWithBrush(prev, cell.key, editorBrush)
                        );
                        setEditorError(null);
                      } else if (!viewModel.isBoardLocked) {
                        boardController.handleHexClick({ q: cell.q, line: cell.line });
                      }
                    }}
                    className={
                      !isEditingPosition && viewModel.isBoardLocked
                        ? 'cursor-not-allowed'
                        : 'cursor-pointer'
                    }
                  >
                    <title>
                      {cell.key}
                      {renderedPiece
                        ? ` · ${renderedPiece.color === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[renderedPiece.type]} (${renderedPiece.type})`
                        : ''}
                    </title>
                    <polygon
                      points={hexPolygonPoints(x, y, hexSize - 0.55)}
                      fill={fill}
                      stroke={
                        !isEditingPosition && cell.isSelected
                          ? '#1D4ED8'
                          : isEditingPosition
                            ? '#64748B'
                            : '#94A3B8'
                      }
                      strokeWidth={!isEditingPosition && cell.isSelected ? 1.6 : 0.75}
                    />

                    {!isEditingPosition && cell.isLegalTarget && !renderedPiece && (
                      <circle cx={x} cy={y} r={4.2} fill="#0F766E" fillOpacity={0.8} />
                    )}

                    {!isEditingPosition && cell.isLegalTarget && renderedPiece && (
                      <circle
                        cx={x}
                        cy={y}
                        r={hexSize * 0.72}
                        fill="none"
                        stroke="#0F766E"
                        strokeWidth={1.8}
                      />
                    )}

                    {renderedPiece && (
                      <g style={{ pointerEvents: 'none' }}>
                        <circle
                          cx={x}
                          cy={y}
                          r={10.5}
                          fill={renderedPiece.color === 'w' ? '#FFFFFF' : '#0F172A'}
                          stroke={renderedPiece.color === 'w' ? '#0F172A' : '#334155'}
                          strokeWidth={1.3}
                        />
                        <text
                          x={x}
                          y={y + 0.5}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fontSize={10.5}
                          fontWeight={700}
                          fontFamily="JetBrains Mono, monospace"
                          fill={renderedPiece.color === 'w' ? '#0F172A' : '#F8FAFC'}
                        >
                          {renderedPiece.type}
                        </text>
                      </g>
                    )}

                    {showCoords && !renderedPiece && (
                      <text
                        x={x}
                        y={y + 0.5}
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize={6.2}
                        fontFamily="JetBrains Mono, monospace"
                        fill="#475569"
                        style={{ pointerEvents: 'none' }}
                      >
                        {cell.key}
                      </text>
                    )}
                  </g>
                );
              })}

              {bestFromPixel && bestToPixel && (
                <line
                  x1={bestFromPixel.x}
                  y1={bestFromPixel.y}
                  x2={bestToPixel.x}
                  y2={bestToPixel.y}
                  stroke="#0F766E"
                  strokeWidth={2.4}
                  strokeOpacity={0.88}
                  markerEnd="url(#best-move-arrow)"
                  style={{ pointerEvents: 'none' }}
                />
              )}
            </svg>

            {viewModel.isComputing && (
              <div
                className="absolute top-0 left-0 z-10 inline-flex items-center gap-2 px-3 py-1.5 bg-white/95 border border-slate-300 shadow-sm rounded-lg text-xs font-medium text-slate-900 whitespace-nowrap"
                role="status"
                aria-live="polite"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin text-amber-700 shrink-0" />
                <span>Computer ({colorName(viewModel.turn)}) is thinking...</span>
              </div>
            )}
          </div>

          {(viewModel.statusMessage || viewModel.errorMessage) && (
            <div className="mt-4 pt-3 border-t border-slate-200 text-xs">
              {viewModel.errorMessage ? (
                <p className="text-red-700 font-medium">{viewModel.errorMessage}</p>
              ) : (
                <p className="text-slate-600">{viewModel.statusMessage}</p>
              )}
            </div>
          )}
        </div>

        {/* Right: Segmented Workspace + Network (Human-Human only) */}
        <div className="lg:col-span-5 space-y-5">
          <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
            {/* Segmented Control */}
            <div
              className={`grid gap-1 p-1 bg-slate-100 rounded-lg ${
                viewModel.hasHuman ? 'grid-cols-5' : 'grid-cols-4'
              }`}
            >
              {visibleTabs.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setWorkspaceTab(id)}
                  className={`px-1.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                    workspaceTab === id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {/* Tab 1: Manual / Email Move Entry + Email Dispatch + Move Log (Human modes only) */}
            {workspaceTab === 'play' && viewModel.hasHuman && (
              <div className="space-y-5">
                <form onSubmit={handleMoveSubmit} className="space-y-2.5">
                  <label htmlFor="move-input" className="block text-sm font-semibold text-slate-900">
                    Manual Move Entry (CTL-AN)
                  </label>
                  <p className="text-xs text-slate-500">
                    Enter your move (e.g. <span className="font-mono">E7-E13</span>,{' '}
                    <span className="font-mono">1. E7‐E13</span>,{' '}
                    <span className="font-mono">JF6×G9</span>,{' '}
                    <span className="font-mono">KRD-DE</span>,{' '}
                    <span className="font-mono">F26-F28=D</span>).
                  </p>
                  <div className="flex gap-2">
                    <input
                      id="move-input"
                      type="text"
                      disabled={viewModel.isBoardLocked}
                      value={moveText}
                      onChange={(e) => setMoveText(e.target.value)}
                      placeholder="e.g. E7-E13 or 12... K25-K23"
                      className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900 disabled:opacity-50"
                    />
                    <button
                      type="submit"
                      disabled={viewModel.isBoardLocked}
                      className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      Play Move
                    </button>
                  </div>
                  {viewModel.isBoardLocked && (
                    <p className="text-xs text-slate-500">
                      {viewModel.isComputing
                        ? 'Input locked while the computer computes its move.'
                        : viewModel.matchStatus === 'finished'
                          ? 'Game is finished.'
                          : viewModel.isEngineTurn
                            ? `Waiting for computer (${colorName(viewModel.turn)}) turn.`
                            : `Waiting for ${waitingRoleLabel} (${colorName(viewModel.turn)}) to move.`}
                    </p>
                  )}
                  {viewModel.gameMode === 'human-human' && viewModel.multiplayer.isRemoteConnected && (
                    <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={broadcastManualMove}
                        onChange={(e) => setBroadcastManualMove(e.target.checked)}
                        className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                      />
                      <span>Sync manual move to connected remote peer</span>
                    </label>
                  )}
                </form>

                {viewModel.availableCastlings.length > 0 && (
                  <div className="border-t border-slate-200 pt-4 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-slate-900">
                        Available Castlings ({viewModel.availableCastlings.length})
                      </span>
                      <span className="text-xs text-slate-500 font-mono">KRK · KRD · KRR</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                      {viewModel.availableCastlings.map((c) => (
                        <button
                          key={c.code}
                          type="button"
                          disabled={viewModel.isBoardLocked}
                          onClick={() => boardController.handleCastling(c.code)}
                          className="px-2.5 py-1 text-xs font-mono text-slate-700 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-md transition-colors whitespace-nowrap shrink-0"
                        >
                          {c.code}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* Communicate Move by Email (always available as alternate Human-Human input) */}
                <div className="border-t border-slate-200 pt-4 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900">
                      Communicate Move by Email
                    </span>
                    <span className="text-xs text-slate-500 font-mono">
                      {viewModel.lastMoveNotation ?? 'No moves played'}
                    </span>
                  </div>
                  <pre className="p-2.5 text-xs font-mono text-slate-700 bg-slate-50 border border-slate-200 rounded-lg max-h-28 overflow-y-auto whitespace-pre-wrap break-all">
                    {`${viewModel.emailDraft.subject}\n\n${viewModel.emailDraft.body}`}
                  </pre>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() =>
                        handleCopy(
                          `${viewModel.emailDraft.subject}\n\n${viewModel.emailDraft.body}`,
                          'email'
                        )
                      }
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap"
                    >
                      {copiedKey === 'email' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'email' ? 'Copied Email Text' : 'Copy for Email'}</span>
                    </button>
                    <a
                      href={viewModel.emailDraft.mailtoHref}
                      className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Mail className="w-3.5 h-3.5" />
                      <span>Open Email App</span>
                    </a>
                  </div>

                  {viewModel.gameMode === 'human-human' && (
                    <form onSubmit={handleEmailMoveSubmit} className="pt-1 space-y-1.5">
                      <label htmlFor="email-move-input" className="block text-xs text-slate-600">
                        Alternate second-player input from received email
                      </label>
                      <div className="flex gap-2">
                        <input
                          id="email-move-input"
                          type="text"
                          disabled={!canUseEmailAlternateInput}
                          value={emailMoveText}
                          onChange={(e) => setEmailMoveText(e.target.value)}
                          placeholder="Paste received CTL-AN move"
                          className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900 disabled:opacity-50"
                        />
                        <button
                          type="submit"
                          disabled={!canUseEmailAlternateInput}
                          className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap shrink-0"
                        >
                          Apply Email
                        </button>
                      </div>
                    </form>
                  )}
                </div>

                {/* Move History */}
                <div className="border-t border-slate-200 pt-4 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-900">
                      Move History ({viewModel.moveLog.length})
                    </span>
                    <span className="text-xs text-slate-500 font-mono">CTL-AN</span>
                  </div>
                  {movePairs.length === 0 ? (
                    <p className="text-xs text-slate-500">No moves recorded yet.</p>
                  ) : (
                    <div className="max-h-32 overflow-y-auto divide-y divide-slate-100 text-xs font-mono">
                      {movePairs.map((pair) => (
                        <div key={pair.number} className="py-1 grid grid-cols-12 gap-2">
                          <span className="col-span-2 text-slate-400 tabular-nums">
                            {pair.number}.
                          </span>
                          <span className="col-span-5 text-slate-800">{pair.white}</span>
                          <span className="col-span-5 text-slate-600">{pair.black ?? ''}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Tab 2: Custom Initial Position Setup, Save Position, Load Position */}
            {workspaceTab === 'position' && (
              <div className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900">
                      Position Setup (PDTL)
                    </h3>
                    <p className="text-xs text-slate-500">
                      {viewModel.isCustomInitialPosition
                        ? 'Active game started from a custom initial position.'
                        : 'Active game started from the default C\'escacs position.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={!viewModel.canEditPosition}
                    onClick={() => openVisualEditorFromPdtl(viewModel.pdtlString)}
                    className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Edit Visually on Board
                  </button>
                </div>

                {!viewModel.canEditPosition && (
                  <p className="text-xs text-slate-500">
                    {isGuestConnected
                      ? 'Position setup is managed by the Host while connected as Guest.'
                      : 'Pause or finish the game to edit or load a new position.'}
                  </p>
                )}

                <form onSubmit={handlePdtlSubmit} className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="setup-input" className="text-xs font-medium text-slate-700">
                      PDTL String (Current or Custom Setup)
                    </label>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        disabled={!viewModel.canEditPosition}
                        onClick={() => {
                          setPdtlText(KINGS_ONLY_PDTL);
                          textController.applySetupText(KINGS_ONLY_PDTL);
                        }}
                        className="text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-45 underline underline-offset-2 whitespace-nowrap"
                      >
                        Kings Only
                      </button>
                      <button
                        type="button"
                        disabled={!viewModel.canEditPosition}
                        onClick={handleResetDefault}
                        className="text-xs font-medium text-slate-600 hover:text-slate-900 disabled:opacity-45 underline underline-offset-2 whitespace-nowrap"
                      >
                        Reset Default
                      </button>
                    </div>
                  </div>
                  <textarea
                    id="setup-input"
                    rows={3}
                    disabled={!viewModel.canEditPosition}
                    value={pdtlText}
                    onChange={(e) => setPdtlText(e.target.value)}
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900 disabled:opacity-50"
                  />
                  <button
                    type="submit"
                    disabled={!viewModel.canEditPosition}
                    className="w-full px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-lg transition-colors"
                  >
                    Load Position from PDTL &amp; Play
                  </button>
                </form>

                <div className="border-t border-slate-200 pt-4 space-y-2">
                  <span className="block text-xs font-semibold text-slate-900">
                    Save or Load Position File
                  </span>
                  <div className="grid grid-cols-3 gap-2">
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() =>
                        downloadTextFile(
                          `cescacs-position-m${viewModel.moveNumber}.pdtl`,
                          viewModel.pdtlString,
                          'text/plain;charset=utf-8'
                        )
                      }
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Save .pdtl</span>
                    </button>
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() => handleCopy(viewModel.pdtlString, 'pdtl')}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      {copiedKey === 'pdtl' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'pdtl' ? 'Copied' : 'Copy PDTL'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!viewModel.canEditPosition}
                      onClick={() => pdtlFileInputRef.current?.click()}
                      className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Load .pdtl</span>
                    </button>
                    <input
                      ref={pdtlFileInputRef}
                      type="file"
                      accept=".pdtl,.txt"
                      onChange={handlePdtlFileUpload}
                      className="hidden"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Tab 3: Save Game (initialPdtl + moves) & Load Game */}
            {workspaceTab === 'archive' && (
              <div className="space-y-4">
                <div className="space-y-2">
                  <h3 className="text-sm font-semibold text-slate-900">
                    Save Full Game (Initial Position + Moves)
                  </h3>
                  <div className="text-xs text-slate-600 space-y-1 font-mono bg-slate-50 border border-slate-200 rounded-lg p-3">
                    <div>
                      Game ID: <span className="text-slate-900">{viewModel.gameId}</span>
                    </div>
                    <div>
                      Initial PDTL:{' '}
                      <span className="text-slate-900">
                        {viewModel.initialPdtl === ''
                          ? '"" (default initial position)'
                          : viewModel.initialPdtl}
                      </span>
                    </div>
                    <div>Subsequent moves: {viewModel.moveLog.length}</div>
                    <div>
                      Status:{' '}
                      <span className="text-slate-900">
                        {viewModel.matchStatus === 'finished'
                          ? `Finished (${viewModel.gameOutcome?.label ?? 'Game over'})`
                          : 'In progress (*)'}
                      </span>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() =>
                        downloadTextFile(
                          `${viewModel.gameId}.txt`,
                          viewModel.gameAsciiText,
                          'text/plain;charset=utf-8'
                        )
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Save ASCII (.txt)</span>
                    </button>
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() => handleCopy(viewModel.gameAsciiText, 'game-ascii')}
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      {copiedKey === 'game-ascii' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'game-ascii' ? 'Copied' : 'Copy ASCII'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() =>
                        downloadTextFile(
                          `${viewModel.gameId}.json`,
                          viewModel.gameArchiveJson,
                          'application/json;charset=utf-8'
                        )
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Save JSON (.json)</span>
                    </button>
                    <button
                      type="button"
                      disabled={!viewModel.canSaveGame}
                      onClick={() => handleCopy(viewModel.gameArchiveJson, 'game-json')}
                      className="inline-flex items-center justify-center gap-1.5 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg whitespace-nowrap"
                    >
                      {copiedKey === 'game-json' ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>{copiedKey === 'game-json' ? 'Copied' : 'Copy JSON'}</span>
                    </button>
                  </div>
                  {!viewModel.canSaveGame && (
                    <p className="text-xs text-slate-500">
                      Pause or finish the game before saving.
                    </p>
                  )}
                </div>

                <div className="border-t border-slate-200 pt-4">
                  <form onSubmit={handleLoadGameFromText} className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor="game-import-input"
                        className="text-xs font-semibold text-slate-900"
                      >
                        Load Saved Game (ASCII CTL-PGN or JSON)
                      </label>
                      <button
                        type="button"
                        disabled={!viewModel.canLoadGame}
                        onClick={() => gameFileInputRef.current?.click()}
                        className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-slate-900 disabled:opacity-45 underline underline-offset-2 whitespace-nowrap shrink-0"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        <span>Choose File</span>
                      </button>
                      <input
                        ref={gameFileInputRef}
                        type="file"
                        accept=".txt,.ctl-pgn,.pgn,.json,.cescacs"
                        onChange={handleGameFileUpload}
                        className="hidden"
                      />
                    </div>
                    <p className="text-xs text-slate-500">
                      Accepts official ASCII CTL-PGN (<span className="font-mono">[Variant]</span>,{' '}
                      <span className="font-mono">[PDTL]</span>,{' '}
                      <span className="font-mono">[Result]</span>,{' '}
                      <span className="font-mono">[Termination]</span>,{' '}
                      <span className="font-mono">[PDTL-end]</span>, nested{' '}
                      <span className="font-mono">{'{...}'}</span> comments,{' '}
                      <span className="font-mono">(...)</span> variations, and{' '}
                      <span className="font-mono">??/?/?!/!?/!/!!</span>) or saved JSON.
                    </p>
                    <textarea
                      id="game-import-input"
                      rows={4}
                      disabled={!viewModel.canLoadGame}
                      value={gameImportText}
                      onChange={(e) => setGameImportText(e.target.value)}
                      placeholder={'[Variant "C\'escacs"]\n[Result "*"]\n1. E7-E13, E21-E15\n[Result "*"]'}
                      className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900 disabled:opacity-50"
                    />
                    <button
                      type="submit"
                      disabled={!viewModel.canLoadGame}
                      className="w-full px-4 py-2 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-lg transition-colors"
                    >
                      Load Game
                    </button>
                    {!viewModel.canLoadGame && (
                      <p className="text-xs text-slate-500">
                        {isGuestConnected
                          ? 'Loading games is controlled by the Host while connected as Guest.'
                          : 'Pause or finish the game before loading a new one.'}
                      </p>
                    )}
                  </form>
                </div>
              </div>
            )}

            {/* Tab 4: Zobrist Opening Book Builder & Explorer */}
            {workspaceTab === 'book' && openingBookSlot}

            {/* Tab 5: Move Evaluation Output (CPU / NVIDIA CUDA SoA) */}
            {workspaceTab === 'analysis' && evaluatorPanelSlot}
          </div>

          {viewModel.gameMode === 'human-human' && networkPanelSlot}
        </div>

        {explorationSession && (
          <ExplorationBoardModal
            mode={explorationSession.mode}
            rootState={explorationSession.rootState}
            recordedTimeline={
              explorationSession.mode === 'game' ? explorationSession.recordedTimeline : undefined
            }
            boardController={boardController}
            onClose={() => setExplorationSession(null)}
          />
        )}
      </div>
    </div>
  );
};
