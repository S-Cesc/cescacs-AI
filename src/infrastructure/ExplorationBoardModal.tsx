import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw, Undo2, X } from 'lucide-react';
import { BoardController } from '../adapters/controllers';
import { ExplorationAnalysis, SideBestMoveForecast } from '../application/explorationService';
import { PendingPromotionViewModel } from '../application/ports';
import { GameState, Move, PieceType } from '../core/gameState';
import {
  HexCoord,
  ctlToPixel,
  generateCescacsBoard,
  hexEqual,
  hexKey,
  hexThreeColorIndex,
  hexToCtl,
} from '../core/hexCoords';
import { formatCtlAnMove } from '../core/notation';
import { analyzeThreatenedPieces, ThreatenedPieceInfo } from '../core/positionAnalysis';
import {
  applyMoveUnchecked,
  generateAllLegalMoves,
  generateLegalMovesFrom,
  isKingInCheck,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';

interface ExplorationBoardModalProps {
  rootState: GameState;
  boardController: BoardController;
  onClose: () => void;
}

interface ExplorationNode {
  readonly state: GameState;
  readonly moveNotation: string | null;
  readonly from: HexCoord | null;
  readonly to: HexCoord | null;
}

type DepthLimitOption = 'unlimited' | '16' | '24' | '8';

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

function getForcedDelayedPromotion(state: GameState): PendingPromotionViewModel | null {
  const all = generateAllLegalMoves(state);
  if (all.length > 0 && all.every((m) => m.isDelayedPromotion)) {
    return {
      from: all[0].from,
      to: all[0].to,
      options: all.map((m) => m.promotion!),
      isDelayed: true,
    };
  }
  return null;
}

function parseDepthLimit(opt: DepthLimitOption): number | null {
  if (opt === 'unlimited') return null;
  return Number(opt);
}

export const ExplorationBoardModal: React.FC<ExplorationBoardModalProps> = ({
  rootState,
  boardController,
  onClose,
}) => {
  const [historyStack, setHistoryStack] = useState<readonly ExplorationNode[]>(() => [
    { state: rootState, moveNotation: null, from: null, to: null },
  ]);
  const [depthLimitOption, setDepthLimitOption] = useState<DepthLimitOption>('unlimited');
  const [selectedHex, setSelectedHex] = useState<HexCoord | null>(null);
  const [legalMovesForSelection, setLegalMovesForSelection] = useState<readonly Move[]>([]);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotionViewModel | null>(() =>
    getForcedDelayedPromotion(rootState)
  );
  const [showCoords, setShowCoords] = useState(false);
  const [showOpponentArrow, setShowOpponentArrow] = useState(true);
  const [sandboxNotice, setSandboxNotice] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<ExplorationAnalysis | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);

  const analysisSeqRef = useRef(0);
  const allHexes = useMemo(() => generateCescacsBoard(), []);

  const currentNode = historyStack[historyStack.length - 1];
  const currentState = currentNode.state;
  const currentPly = historyStack.length - 1;
  const maxDepthPly = parseDepthLimit(depthLimitOption);
  const isAtDepthCap = maxDepthPly !== null && currentPly >= maxDepthPly;

  // Immediate synchronous threat computation so threats never lag behind user clicks
  const immediateThreats = useMemo(
    () => analyzeThreatenedPieces(currentState),
    [currentState]
  );

  const activeThreats = analysis?.threats ?? immediateThreats;
  const isInCheck = useMemo(
    () => isKingInCheck(currentState, currentState.turn),
    [currentState]
  );

  const availableCastlings = useMemo(() => {
    const all = generateAllLegalMoves(currentState);
    return all.filter((m) => m.castling).map((m) => m.castling!);
  }, [currentState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  useEffect(() => {
    const reqId = ++analysisSeqRef.current;
    setIsAnalyzing(true);
    boardController
      .analyzePositionForBothSides(currentState, 5)
      .then((res) => {
        if (analysisSeqRef.current === reqId) {
          setAnalysis(res);
          setIsAnalyzing(false);
        }
      })
      .catch((err) => {
        if (analysisSeqRef.current === reqId) {
          setIsAnalyzing(false);
          setSandboxNotice(
            err instanceof Error ? err.message : 'Unable to evaluate exploration position.'
          );
        }
      });
  }, [currentState, boardController]);

  const pushNextState = (nextState: GameState, move: Move) => {
    if (maxDepthPly !== null && currentPly >= maxDepthPly) {
      setSandboxNotice(
        `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
      );
      return;
    }

    const notation = formatCtlAnMove(move);
    setHistoryStack((prev) => [
      ...prev,
      {
        state: nextState,
        moveNotation: notation,
        from: move.from,
        to: move.to,
      },
    ]);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(nextState));
    setSandboxNotice(`Explored ${notation}`);
  };

  const handleHexClick = (coord: HexCoord) => {
    setSandboxNotice(null);

    if (pendingPromotion?.isDelayed) {
      setSandboxNotice(`Choose a forced promotion piece at ${hexToCtl(pendingPromotion.to)} first.`);
      return;
    }

    if (selectedHex) {
      const targetMoves = legalMovesForSelection.filter(
        (m) => !m.castling && hexEqual(m.to, coord)
      );
      if (targetMoves.length > 0) {
        if (isAtDepthCap) {
          setSandboxNotice(
            `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
          );
          return;
        }
        const promoMoves = targetMoves.filter((m) => m.promotion !== undefined);
        if (promoMoves.length > 1) {
          setPendingPromotion({
            from: targetMoves[0].from,
            to: targetMoves[0].to,
            options: promoMoves.map((m) => m.promotion!),
            isDelayed: false,
          });
          return;
        }
        const res = validateAndApplyMove(currentState, targetMoves[0].from, targetMoves[0].to, {
          promotion: targetMoves[0].promotion,
        });
        if (res.ok) {
          pushNextState(res.state, res.move);
        } else {
          setSandboxNotice(res.error);
        }
        return;
      }

      if (hexEqual(selectedHex, coord)) {
        setSelectedHex(null);
        setLegalMovesForSelection([]);
        return;
      }
    }

    setPendingPromotion(getForcedDelayedPromotion(currentState));
    const legal = generateLegalMovesFrom(currentState, coord);
    if (legal.length > 0) {
      setSelectedHex(coord);
      setLegalMovesForSelection(legal);
    } else {
      setSelectedHex(null);
      setLegalMovesForSelection([]);
    }
  };

  const handleConfirmPromotion = (pieceType: PieceType) => {
    if (!pendingPromotion) return;
    if (isAtDepthCap) {
      setSandboxNotice(
        `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
      );
      return;
    }
    const res = validateAndApplyMove(currentState, pendingPromotion.from, pendingPromotion.to, {
      promotion: pieceType,
    });
    if (res.ok) {
      pushNextState(res.state, res.move);
    } else {
      setSandboxNotice(res.error);
    }
  };

  const handleCastling = (code: string) => {
    if (isAtDepthCap) {
      setSandboxNotice(
        `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
      );
      return;
    }
    const res = validateAndApplyCastling(currentState, code);
    if (res.ok) {
      pushNextState(res.state, res.move);
    } else {
      setSandboxNotice(res.error);
    }
  };

  const handlePlayForecastMove = (move: Move) => {
    if (isAtDepthCap) {
      setSandboxNotice(
        `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
      );
      return;
    }
    const nextState = applyMoveUnchecked(currentState, move);
    pushNextState(nextState, move);
  };

  const handleUndo = () => {
    // Strictly lock undo so player can NEVER go earlier than the root game position (index 0)
    if (historyStack.length <= 1) return;
    const sliced = historyStack.slice(0, -1);
    const targetState = sliced[sliced.length - 1].state;
    setHistoryStack(sliced);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(targetState));
    setSandboxNotice(
      sliced.length === 1 ? 'Returned to locked game position (Root).' : 'Reverted last sandbox move.'
    );
  };

  const handleJumpToPly = (plyIndex: number) => {
    const safeIndex = Math.max(0, Math.min(plyIndex, historyStack.length - 1));
    if (safeIndex === currentPly) return;
    const sliced = historyStack.slice(0, safeIndex + 1);
    const targetState = sliced[sliced.length - 1].state;
    setHistoryStack(sliced);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(targetState));
    setSandboxNotice(
      safeIndex === 0 ? 'Returned to locked game position (Root).' : `Jumped to ply ${safeIndex}.`
    );
  };

  const handleResetToRoot = () => {
    if (historyStack.length <= 1) return;
    handleJumpToPly(0);
  };

  const hexSize = 18;
  const activeTopMove = analysis?.activeSideForecast.topMoves[0]?.move;
  const otherTopMove = showOpponentArrow ? analysis?.otherSideForecast.topMoves[0]?.move : undefined;

  const activeFromPx = activeTopMove ? ctlToPixel(activeTopMove.from, hexSize) : null;
  const activeToPx = activeTopMove ? ctlToPixel(activeTopMove.to, hexSize) : null;
  const otherFromPx = otherTopMove ? ctlToPixel(otherTopMove.from, hexSize) : null;
  const otherToPx = otherTopMove ? ctlToPixel(otherTopMove.to, hexSize) : null;

  const renderThreatList = (label: string, items: readonly ThreatenedPieceInfo[]) => (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs">
        <span className="font-semibold text-slate-900">{label}</span>
        <span className="font-mono text-slate-500 tabular-nums">{items.length}</span>
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-slate-500">No pieces threatened.</p>
      ) : (
        <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg bg-slate-50">
          {items.map((item) => (
            <div
              key={`${label}-${item.hexKey}`}
              className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs"
            >
              <div className="min-w-0 truncate">
                <span className="font-mono font-semibold text-slate-900">
                  {item.piece.type} · {item.hexKey}
                </span>
                <span className="text-slate-500 ml-1.5">
                  ←{' '}
                  {item.attackers
                    .slice(0, 3)
                    .map((a) => `${a.piece.type} ${a.hexKey}`)
                    .join(', ')}
                  {item.attackers.length > 3 ? ` +${item.attackers.length - 3}` : ''}
                </span>
              </div>
              <span
                className={`font-mono font-semibold whitespace-nowrap shrink-0 ${
                  item.isUndefended ? 'text-red-700' : 'text-amber-700'
                }`}
              >
                {item.isUndefended ? 'Hanging' : `Defended (${item.defendersCount})`}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );

  const renderForecastBlock = (
    forecast: SideBestMoveForecast | undefined,
    title: string,
    clickable: boolean
  ) => {
    if (!forecast) {
      return (
        <div className="space-y-1.5">
          <h4 className="text-xs font-semibold text-slate-900">{title}</h4>
          <p className="text-xs text-slate-500">Evaluating candidate moves...</p>
        </div>
      );
    }

    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-xs font-semibold text-slate-900">
            {title} ({forecast.sideLabel})
          </h4>
          <span className="text-xs font-mono text-slate-500">
            {forecast.isActiveTurn ? 'To move' : 'Opponent forecast'}
          </span>
        </div>

        {forecast.bestPieces.length === 0 ? (
          <p className="text-xs text-slate-500">No legal moves available for {forecast.sideLabel}.</p>
        ) : (
          <>
            <div className="text-xs text-slate-600">
              <span className="font-medium text-slate-700">Best pieces to move: </span>
              <span className="font-mono">
                {forecast.bestPieces
                  .slice(0, 3)
                  .map(
                    (bp) =>
                      `${bp.piece.type} (${bp.fromHex} → ${hexToCtl(bp.bestMove.move.to)})`
                  )
                  .join(' · ')}
              </span>
            </div>

            <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg bg-white">
              {forecast.topMoves.map((cand, idx) => {
                const scoreLabel =
                  cand.scoreCentipawns >= 0
                    ? `+${cand.scoreCentipawns}`
                    : `${cand.scoreCentipawns}`;
                return (
                  <div
                    key={`${forecast.color}-${cand.notation}`}
                    className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs font-mono"
                  >
                    {clickable ? (
                      <button
                        type="button"
                        onClick={() => handlePlayForecastMove(cand.move)}
                        disabled={isAtDepthCap}
                        className="text-left text-slate-900 hover:text-teal-700 font-medium truncate disabled:opacity-50"
                        title="Click to test this move on the exploration board"
                      >
                        {idx + 1}. {cand.move.piece.type} {cand.notation}
                        {cand.resolvedViaQuiescence ? ' (q)' : ''}
                      </button>
                    ) : (
                      <span className="text-slate-700 truncate">
                        {idx + 1}. {cand.move.piece.type} {cand.notation}
                        {cand.resolvedViaQuiescence ? ' (q)' : ''}
                        {cand.move.captured?.type === 'K' ? ' (Threatens King!)' : ''}
                      </span>
                    )}
                    <span
                      className={`font-semibold tabular-nums whitespace-nowrap shrink-0 ${
                        forecast.isActiveTurn ? 'text-teal-700' : 'text-indigo-700'
                      }`}
                    >
                      {scoreLabel} cp
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/55 flex items-center justify-center p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-label="Variation and Threat Exploration Board"
    >
      <div className="w-full max-w-7xl bg-white border border-slate-200 rounded-xl shadow-xl overflow-hidden flex flex-col max-h-[94vh]">
        {/* Header Toolbar */}
        <div className="px-6 py-4 bg-white border-b border-slate-200 flex flex-wrap items-center justify-between gap-4 shrink-0">
          <div>
            <h2 className="text-base font-bold text-slate-900 font-display">
              Variation &amp; Threat Exploration Board
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
              <span>{currentState.turn === 'w' ? 'White to move' : 'Black to move'}</span>
              <span aria-hidden="true">·</span>
              <span>
                Sandbox depth: {currentPly} ply ({Math.floor(currentPly / 2)} full moves)
              </span>
              <span aria-hidden="true">·</span>
              <span>{currentPly === 0 ? 'At locked root position' : 'Isolated from live game'}</span>
              {isInCheck && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-red-700 font-semibold">Check</span>
                </>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600">
              <span className="whitespace-nowrap">Depth limit</span>
              <select
                value={depthLimitOption}
                onChange={(e) => setDepthLimitOption(e.target.value as DepthLimitOption)}
                className="px-2 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg text-slate-900 focus:outline-none focus:border-slate-900"
              >
                <option value="unlimited">Unlimited</option>
                <option value="16">8 moves (16 ply)</option>
                <option value="24">12 moves (24 ply)</option>
                <option value="8">8 ply (4 moves)</option>
              </select>
            </label>

            <button
              type="button"
              onClick={handleUndo}
              disabled={currentPly === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
              title="Step back one sandbox move (locked at root game position)"
            >
              <Undo2 className="w-3.5 h-3.5" />
              <span>Undo Move</span>
            </button>

            <button
              type="button"
              onClick={handleResetToRoot}
              disabled={currentPly === 0}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset to Root</span>
            </button>

            <button
              type="button"
              onClick={() => setShowCoords((v) => !v)}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {showCoords ? 'Hide CTL' : 'Show CTL'}
            </button>

            <button
              type="button"
              onClick={onClose}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <X className="w-3.5 h-3.5" />
              <span>Close</span>
            </button>
          </div>
        </div>

        {/* Body: 169-hex SVG Board (left) + Variation / Threat / Dual-Side Forecast (right) */}
        <div className="p-6 grid grid-cols-1 lg:grid-cols-12 gap-6 overflow-y-auto min-h-0">
          {/* Left: Interactive Sandbox Board */}
          <div className="lg:col-span-7 space-y-4">
            {pendingPromotion && (
              <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg flex flex-wrap items-center justify-between gap-3">
                <span className="text-xs font-medium text-amber-900">
                  {pendingPromotion.isDelayed
                    ? `Forced promotion at ${hexToCtl(pendingPromotion.to)}:`
                    : `Promote pawn at ${hexToCtl(pendingPromotion.to)}:`}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {pendingPromotion.options.map((opt) => (
                    <button
                      key={opt}
                      type="button"
                      onClick={() => handleConfirmPromotion(opt)}
                      className="px-3 py-1 text-xs font-mono font-semibold text-slate-900 bg-white border border-amber-300 hover:bg-amber-100 rounded-md transition-colors whitespace-nowrap shrink-0"
                    >
                      {opt} · {PIECE_NAMES[opt]}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="flex justify-center bg-slate-50 border border-slate-200 rounded-xl p-4">
              <svg
                viewBox="-235 -245 470 490"
                className="w-full max-w-[530px] h-auto select-none"
                role="img"
                aria-label="C'escacs exploration 169-hex board"
              >
                <defs>
                  <marker
                    id="sandbox-arrow-active"
                    markerWidth="8"
                    markerHeight="8"
                    refX="6"
                    refY="3"
                    orient="auto"
                  >
                    <path d="M0,0 L0,6 L7,3 z" fill="#0F766E" />
                  </marker>
                  <marker
                    id="sandbox-arrow-other"
                    markerWidth="8"
                    markerHeight="8"
                    refX="6"
                    refY="3"
                    orient="auto"
                  >
                    <path d="M0,0 L0,6 L7,3 z" fill="#4338CA" />
                  </marker>
                </defs>

                {allHexes.map((coord) => {
                  const key = hexKey(coord);
                  const piece = currentState.board.get(key);
                  const threat = activeThreats.byHex.get(key);
                  const { x, y } = ctlToPixel(coord, hexSize);

                  const isSelected = selectedHex ? hexEqual(selectedHex, coord) : false;
                  const isLegalTarget = legalMovesForSelection.some(
                    (m) => !m.castling && hexEqual(m.to, coord)
                  );
                  const isLastFrom = currentNode.from ? hexEqual(currentNode.from, coord) : false;
                  const isLastTo = currentNode.to ? hexEqual(currentNode.to, coord) : false;

                  let fill = HEX_FILLS[hexThreeColorIndex(coord)];
                  if (isLastFrom || isLastTo) {
                    fill = '#FEF3C7';
                  }
                  if (isSelected) {
                    fill = '#BFDBFE';
                  }

                  const tooltipParts = [key];
                  if (piece) {
                    tooltipParts.push(
                      `${piece.color === 'w' ? 'White' : 'Black'} ${PIECE_NAMES[piece.type]} (${piece.type})`
                    );
                  }
                  if (threat) {
                    const attackerList = threat.attackers
                      .map((a) => `${a.piece.type} ${a.hexKey}`)
                      .join(', ');
                    tooltipParts.push(
                      `Threatened by ${attackerList} · ${
                        threat.isUndefended ? 'Hanging' : `Defended (${threat.defendersCount})`
                      }`
                    );
                  }

                  return (
                    <g
                      key={key}
                      onClick={() => handleHexClick(coord)}
                      className="cursor-pointer"
                    >
                      <title>{tooltipParts.join(' · ')}</title>
                      <polygon
                        points={hexPolygonPoints(x, y, hexSize - 0.55)}
                        fill={fill}
                        stroke={isSelected ? '#1D4ED8' : '#94A3B8'}
                        strokeWidth={isSelected ? 1.6 : 0.75}
                      />

                      {isLegalTarget && !piece && (
                        <circle cx={x} cy={y} r={4.2} fill="#0F766E" fillOpacity={0.85} />
                      )}

                      {isLegalTarget && piece && (
                        <circle
                          cx={x}
                          cy={y}
                          r={hexSize * 0.76}
                          fill="none"
                          stroke="#0F766E"
                          strokeWidth={1.8}
                        />
                      )}

                      {/* Threat Highlight Ring (every attacked piece) */}
                      {piece && threat && (
                        <circle
                          cx={x}
                          cy={y}
                          r={13.5}
                          fill="none"
                          stroke={threat.isUndefended ? '#DC2626' : '#D97706'}
                          strokeWidth={1.9}
                          strokeDasharray={threat.isUndefended ? undefined : '3.2 2'}
                          style={{ pointerEvents: 'none' }}
                        />
                      )}

                      {piece && (
                        <g style={{ pointerEvents: 'none' }}>
                          <circle
                            cx={x}
                            cy={y}
                            r={10.2}
                            fill={piece.color === 'w' ? '#FFFFFF' : '#0F172A'}
                            stroke={piece.color === 'w' ? '#0F172A' : '#334155'}
                            strokeWidth={1.3}
                          />
                          <text
                            x={x}
                            y={y + 0.5}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fontSize={10.2}
                            fontWeight={700}
                            fontFamily="JetBrains Mono, monospace"
                            fill={piece.color === 'w' ? '#0F172A' : '#F8FAFC'}
                          >
                            {piece.type}
                          </text>
                        </g>
                      )}

                      {/* Non-hue-only threat badge (!) */}
                      {piece && threat && (
                        <g style={{ pointerEvents: 'none' }}>
                          <circle
                            cx={x + 8.5}
                            cy={y - 8.5}
                            r={4.3}
                            fill={threat.isUndefended ? '#DC2626' : '#D97706'}
                            stroke="#FFFFFF"
                            strokeWidth={0.9}
                          />
                          <text
                            x={x + 8.5}
                            y={y - 8.3}
                            textAnchor="middle"
                            dominantBaseline="central"
                            fontSize={6.2}
                            fontWeight={800}
                            fill="#FFFFFF"
                          >
                            !
                          </text>
                        </g>
                      )}

                      {showCoords && !piece && (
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
                          {key}
                        </text>
                      )}
                    </g>
                  );
                })}

                {/* Active Side Best Move Arrow (Solid Teal) */}
                {activeFromPx && activeToPx && !hexEqual(activeTopMove!.from, activeTopMove!.to) && (
                  <line
                    x1={activeFromPx.x}
                    y1={activeFromPx.y}
                    x2={activeToPx.x}
                    y2={activeToPx.y}
                    stroke="#0F766E"
                    strokeWidth={2.5}
                    strokeOpacity={0.9}
                    markerEnd="url(#sandbox-arrow-active)"
                    style={{ pointerEvents: 'none' }}
                  />
                )}

                {/* Other Side Best Move Arrow (Dashed Indigo) */}
                {otherFromPx && otherToPx && !hexEqual(otherTopMove!.from, otherTopMove!.to) && (
                  <line
                    x1={otherFromPx.x}
                    y1={otherFromPx.y}
                    x2={otherToPx.x}
                    y2={otherToPx.y}
                    stroke="#4338CA"
                    strokeWidth={2.1}
                    strokeDasharray="4.5 3"
                    strokeOpacity={0.85}
                    markerEnd="url(#sandbox-arrow-other)"
                    style={{ pointerEvents: 'none' }}
                  />
                )}
              </svg>
            </div>

            {/* Compact Visual Legend + Opponent Arrow Toggle */}
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600 px-1">
              <div className="flex flex-wrap items-center gap-4">
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-full border-2 border-red-600 inline-block" />
                  <span>Hanging threat (!)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-full border-2 border-dashed border-amber-600 inline-block" />
                  <span>Defended threat (!)</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-4 h-0.5 bg-teal-700 inline-block" />
                  <span>Active best</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="w-4 border-t-2 border-dashed border-indigo-700 inline-block" />
                  <span>Opponent best</span>
                </span>
              </div>

              <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-700">
                <input
                  type="checkbox"
                  checked={showOpponentArrow}
                  onChange={(e) => setShowOpponentArrow(e.target.checked)}
                  className="rounded border-slate-300 text-slate-900 focus:ring-slate-900"
                />
                <span>Show opponent arrow</span>
              </label>
            </div>

            {availableCastlings.length > 0 && (
              <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center gap-1.5">
                <span className="text-xs font-semibold text-slate-900 mr-1">
                  Castlings ({availableCastlings.length}):
                </span>
                {availableCastlings.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    onClick={() => handleCastling(c.code)}
                    disabled={isAtDepthCap}
                    className="px-2.5 py-1 text-xs font-mono text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 rounded-md whitespace-nowrap shrink-0"
                  >
                    {c.code}
                  </button>
                ))}
              </div>
            )}

            {sandboxNotice && (
              <p className="text-xs text-slate-600 pt-1">{sandboxNotice}</p>
            )}
          </div>

          {/* Right: Variation Line + Threatened Pieces + Both Players Forecast */}
          <div className="lg:col-span-5 space-y-5">
            {/* 1. Tested Variation Breadcrumb (Never below Root 0) */}
            <div className="border border-slate-200 rounded-xl p-4 space-y-2.5 bg-white">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Tested Line (Locked at Root)
                </h3>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {currentPly === 0 ? '0 moves explored' : `${currentPly} ply`}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 max-h-28 overflow-y-auto">
                {historyStack.map((node, idx) => {
                  const isCurrent = idx === currentPly;
                  return (
                    <button
                      key={`ply-${idx}-${node.moveNotation ?? 'root'}`}
                      type="button"
                      onClick={() => handleJumpToPly(idx)}
                      className={`px-2 py-1 text-xs font-mono rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        isCurrent
                          ? 'bg-slate-900 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {idx === 0 ? '0. Root' : `${idx}. ${node.moveNotation}`}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* 2. Threatened Pieces */}
            <div className="border border-slate-200 rounded-xl p-4 space-y-3 bg-white">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Threatened Pieces in Current Position
                </h3>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {activeThreats.white.length + activeThreats.black.length} total
                </span>
              </div>
              {renderThreatList('White Pieces Threatened', activeThreats.white)}
              {renderThreatList('Black Pieces Threatened', activeThreats.black)}
            </div>

            {/* 3. Best Moves & Best Pieces Forecast (Both Players) */}
            <div className="border border-slate-200 rounded-xl p-4 space-y-4 bg-white">
              <div className="flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  Next-Move Forecast (Both Players)
                </h3>
                <span className="text-xs font-mono text-slate-500">
                  {isAnalyzing
                    ? 'Evaluating...'
                    : analysis?.backendName ?? boardController.getEvaluatorInfo().backendName}
                </span>
              </div>

              {renderForecastBlock(
                analysis?.activeSideForecast,
                'Best Pieces to Move Now',
                true
              )}

              <div className="border-t border-slate-100 pt-3">
                {renderForecastBlock(
                  analysis?.otherSideForecast,
                  'Opponent Best Pieces / Threats',
                  false
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
