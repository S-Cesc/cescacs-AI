import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, Mail, Upload } from 'lucide-react';
import { BoardController, TextCommandController } from '../adapters/controllers';
import { BoardViewModel } from '../application/ports';
import {
  HexPiece,
  INITIAL_CESCACS_PDTL,
  PieceColor,
  PieceType,
} from '../core/gameState';
import { ctlToPixel, hexToCtl } from '../core/hexCoords';
import { parsePdtl, serializePdtl } from '../core/notation';
import {
  EditorBrush,
  PositionEditorBar,
  updateDraftBoardWithBrush,
} from './PositionEditorBar';

interface HexBoardUIProps {
  viewModel: BoardViewModel;
  boardController: BoardController;
  textController: TextCommandController;
  networkPanelSlot: React.ReactNode;
}

type WorkspaceTab = 'play' | 'position' | 'archive' | 'analysis';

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

export const HexBoardUI: React.FC<HexBoardUIProps> = ({
  viewModel,
  boardController,
  textController,
  networkPanelSlot,
}) => {
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>('play');
  const [moveText, setMoveText] = useState('');
  const [broadcastManualMove, setBroadcastManualMove] = useState(true);
  const [pdtlText, setPdtlText] = useState(viewModel.pdtlString);
  const [gameImportText, setGameImportText] = useState('');
  const [showCoords, setShowCoords] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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

  const pdtlFileInputRef = useRef<HTMLInputElement | null>(null);
  const gameFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPdtlText(viewModel.pdtlString);
  }, [viewModel.pdtlString]);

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
    if (!moveText.trim()) return;
    textController.submitMoveText(moveText, { broadcast: broadcastManualMove });
    setMoveText('');
  };

  const handlePdtlSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!pdtlText.trim()) return;
    textController.applySetupText(pdtlText);
  };

  const handleResetDefault = () => {
    setPdtlText(INITIAL_CESCACS_PDTL);
    textController.applySetupText(INITIAL_CESCACS_PDTL);
  };

  const openVisualEditorFromPdtl = (pdtlSource: string) => {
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
    if (!file) return;
    const text = await file.text();
    setPdtlText(text.trim());
    textController.applySetupText(text);
    e.target.value = '';
  };

  const handleGameFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setGameImportText(text);
    textController.loadGameText(text);
    e.target.value = '';
  };

  const handleLoadGameFromText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!gameImportText.trim()) return;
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

  return (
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
              <span aria-hidden="true">·</span>
              <span>Move {viewModel.moveNumber}</span>
              {viewModel.isCustomInitialPosition && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-slate-700">Custom Initial</span>
                </>
              )}
              {viewModel.isInCheck && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-red-700 font-semibold">Check</span>
                </>
              )}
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
              onClick={() =>
                isEditingPosition
                  ? setIsEditingPosition(false)
                  : openVisualEditorFromPdtl(viewModel.pdtlString)
              }
              className={`px-3 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                isEditingPosition
                  ? 'text-white bg-amber-700 hover:bg-amber-800'
                  : 'text-slate-700 bg-slate-100 hover:bg-slate-200'
              }`}
            >
              {isEditingPosition ? 'Editing Initial' : 'Setup Position'}
            </button>
            <button
              type="button"
              onClick={() => {
                setWorkspaceTab('analysis');
                boardController.handleEvaluateBestMoves();
              }}
              className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Evaluate Moves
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
                  onClick={() => boardController.handleConfirmPromotion(opt)}
                  className="px-3 py-1 text-xs font-mono font-semibold text-slate-900 bg-white border border-amber-300 hover:bg-amber-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                >
                  {opt} · {PIECE_NAMES[opt]}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="mt-4 flex justify-center">
          <svg
            viewBox="-235 -245 470 490"
            className="w-full max-w-[540px] h-auto select-none"
            role="img"
            aria-label="C'escacs 169-hexagonal chess board"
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
                    } else {
                      boardController.handleHexClick({ q: cell.q, line: cell.line });
                    }
                  }}
                  className="cursor-pointer"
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

      {/* Right: Segmented Workspace (Play & Email / Position / Save-Load Game / Analysis) + Network */}
      <div className="lg:col-span-5 space-y-5">
        <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
          {/* Segmented Control */}
          <div className="grid grid-cols-4 gap-1 p-1 bg-slate-100 rounded-lg">
            {(
              [
                ['play', 'Play & Email'],
                ['position', 'Position'],
                ['archive', 'Game File'],
                ['analysis', 'Analysis'],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setWorkspaceTab(id)}
                className={`px-2 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
                  workspaceTab === id
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Tab 1: Manual / Email Move Entry + Email Dispatch + Move Log */}
          {workspaceTab === 'play' && (
            <div className="space-y-5">
              <form onSubmit={handleMoveSubmit} className="space-y-2.5">
                <label htmlFor="move-input" className="block text-sm font-semibold text-slate-900">
                  Manual / Email Move Entry (CTL-AN)
                </label>
                <p className="text-xs text-slate-500">
                  Enter your move or paste an email move line (e.g.{' '}
                  <span className="font-mono">E7-E13</span>,{' '}
                  <span className="font-mono">1. E7‐E13</span>,{' '}
                  <span className="font-mono">JF6×G9</span>,{' '}
                  <span className="font-mono">KRD-DE</span>,{' '}
                  <span className="font-mono">F26-F28=D</span>).
                </p>
                <div className="flex gap-2">
                  <input
                    id="move-input"
                    type="text"
                    value={moveText}
                    onChange={(e) => setMoveText(e.target.value)}
                    placeholder="e.g. E7-E13 or 12... K25-K23"
                    className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900"
                  />
                  <button
                    type="submit"
                    className="px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Play Move
                  </button>
                </div>
                <label className="flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={broadcastManualMove}
                    onChange={(e) => setBroadcastManualMove(e.target.checked)}
                    className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                  />
                  <span>Sync manual move to connected remote peer</span>
                </label>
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
                        onClick={() => boardController.handleCastling(c.code)}
                        className="px-2.5 py-1 text-xs font-mono text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
                      >
                        {c.code}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Communicate Move by Email */}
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
                  onClick={() => openVisualEditorFromPdtl(viewModel.pdtlString)}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Edit Visually on Board
                </button>
              </div>

              <form onSubmit={handlePdtlSubmit} className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="setup-input" className="text-xs font-medium text-slate-700">
                    PDTL String (Current or Custom Setup)
                  </label>
                  <div className="flex items-center gap-3">
                    <button
                      type="button"
                      onClick={() => {
                        setPdtlText(KINGS_ONLY_PDTL);
                        textController.applySetupText(KINGS_ONLY_PDTL);
                      }}
                      className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 whitespace-nowrap"
                    >
                      Kings Only
                    </button>
                    <button
                      type="button"
                      onClick={handleResetDefault}
                      className="text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2 whitespace-nowrap"
                    >
                      Reset Default
                    </button>
                  </div>
                </div>
                <textarea
                  id="setup-input"
                  rows={3}
                  value={pdtlText}
                  onChange={(e) => setPdtlText(e.target.value)}
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900"
                />
                <button
                  type="submit"
                  className="w-full px-4 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors"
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
                    onClick={() =>
                      downloadTextFile(
                        `cescacs-position-m${viewModel.moveNumber}.pdtl`,
                        viewModel.pdtlString,
                        'text/plain;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save .pdtl</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopy(viewModel.pdtlString, 'pdtl')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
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
                    onClick={() => pdtlFileInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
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
                    Initial PDTL:{' '}
                    <span className="text-slate-900">
                      {viewModel.initialPdtl === ''
                        ? '"" (default initial position)'
                        : viewModel.initialPdtl}
                    </span>
                  </div>
                  <div>Subsequent moves: {viewModel.moveLog.length}</div>
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadTextFile(
                        `cescacs-game-${viewModel.moveLog.length}ply.json`,
                        viewModel.gameArchiveJson,
                        'application/json;charset=utf-8'
                      )
                    }
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>Save Game</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopy(viewModel.gameArchiveJson, 'game-json')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
                  >
                    {copiedKey === 'game-json' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedKey === 'game-json' ? 'Copied' : 'Copy JSON'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleCopy(viewModel.transcriptText, 'transcript')}
                    className="inline-flex items-center justify-center gap-1 px-2.5 py-2 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap"
                  >
                    {copiedKey === 'transcript' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedKey === 'transcript' ? 'Copied' : 'Transcript'}</span>
                  </button>
                </div>
              </div>

              <div className="border-t border-slate-200 pt-4">
                <form onSubmit={handleLoadGameFromText} className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="game-import-input"
                      className="text-xs font-semibold text-slate-900"
                    >
                      Load Saved Game (JSON or Transcript)
                    </label>
                    <button
                      type="button"
                      onClick={() => gameFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-slate-900 underline underline-offset-2 whitespace-nowrap shrink-0"
                    >
                      <Upload className="w-3.5 h-3.5" />
                      <span>Choose File</span>
                    </button>
                    <input
                      ref={gameFileInputRef}
                      type="file"
                      accept=".json,.cescacs,.txt"
                      onChange={handleGameFileUpload}
                      className="hidden"
                    />
                  </div>
                  <p className="text-xs text-slate-500">
                    Accepts saved JSON (<span className="font-mono">initialPdtl: &quot;&quot;</span>{' '}
                    when default) or <span className="font-mono">[InitialPDTL &quot;...&quot;]</span>{' '}
                    + CTL-AN moves. Automatically syncs to connected remote peer.
                  </p>
                  <textarea
                    id="game-import-input"
                    rows={4}
                    value={gameImportText}
                    onChange={(e) => setGameImportText(e.target.value)}
                    placeholder={'{"initialPdtl":"","moves":["E7‐E13","K22‐K20"]}\nOR\n[InitialPDTL ""]\n1. E7-E13 K22-K20'}
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:border-slate-900"
                  />
                  <button
                    type="submit"
                    className="w-full px-4 py-2 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
                  >
                    Load Game &amp; Continue Playing
                  </button>
                </form>
              </div>
            </div>
          )}

          {/* Tab 4: Move Evaluation Output */}
          {workspaceTab === 'analysis' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-200">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">Next Best Moves</h3>
                  <p className="text-xs text-slate-500 font-mono">IBatchEvaluator</p>
                </div>
                <button
                  type="button"
                  onClick={() => boardController.handleEvaluateBestMoves()}
                  className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Evaluate
                </button>
              </div>

              {viewModel.candidateMoves.length === 0 ? (
                <p className="text-xs text-slate-500">
                  Click Evaluate Moves to score legal moves using the injected evaluator strategy.
                </p>
              ) : (
                <div className="divide-y divide-slate-100">
                  {viewModel.candidateMoves.map((cand, idx) => (
                    <div
                      key={cand.notation}
                      className="py-2 flex items-center justify-between text-xs font-mono"
                    >
                      <span className="text-slate-700">
                        {idx + 1}. {cand.notation}
                      </span>
                      <span className="font-semibold text-teal-700 tabular-nums">
                        {cand.scoreCentipawns >= 0
                          ? `+${cand.scoreCentipawns}`
                          : cand.scoreCentipawns}{' '}
                        cp
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {networkPanelSlot}
      </div>
    </div>
  );
};
