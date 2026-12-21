import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, RotateCcw, Sparkles, Undo2, X } from 'lucide-react';
import { BoardController } from '../adapters/controllers';
import { ExplorationAnalysis, SideBestMoveForecast } from '../application/explorationService';
import { ExplorationTimelineNode, PendingPromotionViewModel } from '../application/ports';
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
import { formatCtlAnMove, serializePdtl } from '../core/notation';
import { analyzeThreatenedPieces, ThreatenedPieceInfo } from '../core/positionAnalysis';
import {
  applyMoveUnchecked,
  findForcedDelayedPromotions,
  findKingHex,
  generateLegalMovesFrom,
  getKingCheckStatus,
  parseCastlingFlags,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';

interface ExplorationBoardModalProps {
  mode?: 'board' | 'game';
  rootState: GameState;
  recordedTimeline?: readonly ExplorationTimelineNode[];
  boardController: BoardController;
  onClose: () => void;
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
  const forced = findForcedDelayedPromotions(state);
  if (forced.length > 0) {
    return {
      from: forced[0].from,
      to: forced[0].to,
      options: forced.map((m) => m.promotion!),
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
  mode = 'board',
  rootState,
  recordedTimeline,
  boardController,
  onClose,
}) => {
  const isGameMode = mode === 'game' && (recordedTimeline?.length ?? 0) > 0;
  const initialLine = useMemo<readonly ExplorationTimelineNode[]>(
    () =>
      isGameMode && recordedTimeline
        ? recordedTimeline
        : [
            {
              state: rootState,
              moveNotation: null,
              from: null,
              to: null,
              isRecordedGameMove: false,
            },
          ],
    [isGameMode, recordedTimeline, rootState]
  );

  const [activeLine, setActiveLine] = useState<readonly ExplorationTimelineNode[]>(initialLine);
  const [cursorPly, setCursorPly] = useState(0);
  const [isBranched, setIsBranched] = useState(false);
  const [branchPly, setBranchPly] = useState(0);
  const [depthLimitOption, setDepthLimitOption] = useState<DepthLimitOption>('unlimited');
  const [selectedHex, setSelectedHex] = useState<HexCoord | null>(null);
  const [legalMovesForSelection, setLegalMovesForSelection] = useState<readonly Move[]>([]);
  const [pendingPromotion, setPendingPromotion] = useState<PendingPromotionViewModel | null>(() =>
    getForcedDelayedPromotion(initialLine[0].state)
  );
  const [showCoords, setShowCoords] = useState(false);
  const [showOpponentArrow, setShowOpponentArrow] = useState(true);
  const [sandboxNotice, setSandboxNotice] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<ExplorationAnalysis | null>(null);
  const [isAnalyzing, setIsAnalyzing] = useState(false);

  const analysisSeqRef = useRef(0);
  const pendingEvalTimerRef = useRef<number | null>(null);
  const analysisCacheRef = useRef<Map<string, ExplorationAnalysis>>(new Map());
  const staticEvalCacheRef = useRef<Map<string, number>>(new Map());
  const allHexes = useMemo(() => generateCescacsBoard(), []);

  const currentNode = activeLine[cursorPly] ?? activeLine[0];
  const prevNode = cursorPly > 0 ? activeLine[cursorPly - 1] ?? null : null;
  const currentState = currentNode.state;
  const currentPositionKey = useMemo(() => serializePdtl(currentState), [currentState]);
  const currentPly = cursorPly;

  const boardEvaluation = useMemo(() => {
    const evalCached = (st: GameState, knownKey?: string): number => {
      const k = knownKey ?? serializePdtl(st);
      const hit = staticEvalCacheRef.current.get(k);
      if (hit !== undefined) return hit;
      const val = boardController.evaluateBoardStateSync(st);
      staticEvalCacheRef.current.set(k, val);
      return val;
    };
    const whiteCp = evalCached(currentState, currentPositionKey);
    const blackCp = -whiteCp;
    const lastMoveColor = currentState.lastMove?.piece.color ?? null;
    const prevWhiteCp = prevNode ? evalCached(prevNode.state) : null;
    const hasPrev = prevWhiteCp !== null && lastMoveColor !== null;
    return {
      whiteCp,
      blackCp,
      whiteDeltaCp: hasPrev && lastMoveColor === 'w' ? whiteCp - prevWhiteCp : null,
      blackDeltaCp: hasPrev && lastMoveColor === 'b' ? blackCp - -prevWhiteCp : null,
    };
  }, [boardController, currentPositionKey, currentState, prevNode]);
  const maxDepthPly = parseDepthLimit(depthLimitOption);
  const exploredDepth = isGameMode ? (isBranched ? Math.max(0, currentPly - branchPly) : 0) : currentPly;
  const isAtDepthCap = maxDepthPly !== null && exploredDepth >= maxDepthPly;
  const recordedTotalPlies = isGameMode && recordedTimeline ? recordedTimeline.length - 1 : 0;

  // Immediate synchronous threat computation so threats never lag behind user clicks
  const immediateThreats = useMemo(
    () => analyzeThreatenedPieces(currentState),
    [currentState]
  );

  const activeThreats = analysis?.threats ?? immediateThreats;
  const checkStatus = useMemo(
    () => getKingCheckStatus(currentState, currentState.turn),
    [currentState]
  );
  const isCheckmate = checkStatus?.isCheckmate === true;

  const availableCastlings = useMemo(() => {
    const flags = parseCastlingFlags(currentState.castlingStatus)[currentState.turn];
    if (!flags.k || (!flags.qr && !flags.kr)) return [];
    const kingHex = findKingHex(currentState, currentState.turn);
    if (!kingHex) return [];
    return generateLegalMovesFrom(currentState, kingHex)
      .filter((m) => m.castling)
      .map((m) => m.castling!);
  }, [currentState]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (!isGameMode) return;
      const targetTag = (e.target as HTMLElement | null)?.tagName;
      if (targetTag === 'INPUT' || targetTag === 'TEXTAREA' || targetTag === 'SELECT') return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCursorPly((prev) => {
          if (prev <= 0) return prev;
          const nextIdx = prev - 1;
          if (isBranched && recordedTimeline && nextIdx <= branchPly) {
            setActiveLine(recordedTimeline);
            setIsBranched(false);
            setPendingPromotion(getForcedDelayedPromotion(recordedTimeline[nextIdx].state));
          } else if (isBranched) {
            const sliced = activeLine.slice(0, prev);
            setActiveLine(sliced);
            setPendingPromotion(getForcedDelayedPromotion(sliced[nextIdx].state));
          } else {
            setPendingPromotion(getForcedDelayedPromotion(activeLine[nextIdx].state));
          }
          setSelectedHex(null);
          setLegalMovesForSelection([]);
          return nextIdx;
        });
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCursorPly((prev) => {
          if (prev >= activeLine.length - 1) return prev;
          const nextIdx = prev + 1;
          setSelectedHex(null);
          setLegalMovesForSelection([]);
          setPendingPromotion(getForcedDelayedPromotion(activeLine[nextIdx].state));
          return nextIdx;
        });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, isGameMode, isBranched, branchPly, activeLine, recordedTimeline]);

  // Sync on-demand forecast state when navigating to a new position:
  // never auto-run Alpha-Beta search on step; restore instantaneously from cache if previously requested.
  useEffect(() => {
    analysisSeqRef.current += 1;
    if (pendingEvalTimerRef.current !== null) {
      window.clearTimeout(pendingEvalTimerRef.current);
      pendingEvalTimerRef.current = null;
    }
    setIsAnalyzing(false);
    setAnalysis(analysisCacheRef.current.get(currentPositionKey) ?? null);
  }, [currentPositionKey]);

  useEffect(() => {
    return () => {
      analysisSeqRef.current += 1;
      if (pendingEvalTimerRef.current !== null) {
        window.clearTimeout(pendingEvalTimerRef.current);
        pendingEvalTimerRef.current = null;
      }
    };
  }, []);

  const handleRequestSuggestions = () => {
    if (isCheckmate || isAnalyzing) return;
    const cached = analysisCacheRef.current.get(currentPositionKey);
    if (cached) {
      setAnalysis(cached);
      return;
    }

    const reqId = ++analysisSeqRef.current;
    const targetKey = currentPositionKey;
    const targetState = currentState;
    setIsAnalyzing(true);

    // Yield one tick so React paints the evaluating state before CPU search runs
    pendingEvalTimerRef.current = window.setTimeout(() => {
      pendingEvalTimerRef.current = null;
      boardController
        .analyzePositionForBothSides(targetState, 5)
        .then((res) => {
          analysisCacheRef.current.set(targetKey, res);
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
    }, 0);
  };

  const pushNextState = (nextState: GameState, move: Move) => {
    const notation = formatCtlAnMove(move);

    // In Explore Game on the recorded line, playing the exact recorded move simply advances along the game
    if (isGameMode && !isBranched && cursorPly + 1 < activeLine.length) {
      const nextRecorded = activeLine[cursorPly + 1];
      if (nextRecorded.moveNotation === notation) {
        setCursorPly(cursorPly + 1);
        setSelectedHex(null);
        setLegalMovesForSelection([]);
        setPendingPromotion(getForcedDelayedPromotion(nextRecorded.state));
        setSandboxNotice(`Game move ${cursorPly + 1}. ${notation}`);
        return;
      }
    }

    if (isAtDepthCap) {
      setSandboxNotice(
        `Depth limit (${maxDepthPly} ply) reached. Undo a move or switch depth to Unlimited.`
      );
      return;
    }

    const prefix = activeLine.slice(0, cursorPly + 1);
    const nextLine: ExplorationTimelineNode[] = [
      ...prefix,
      {
        state: nextState,
        moveNotation: notation,
        from: move.from,
        to: move.to,
        isRecordedGameMove: false,
      },
    ];
    setActiveLine(nextLine);
    setCursorPly(nextLine.length - 1);
    if (isGameMode && !isBranched) {
      setIsBranched(true);
      setBranchPly(cursorPly);
      setSandboxNotice(`Branched variation from ply ${cursorPly}: ${notation}`);
    } else {
      setSandboxNotice(`Explored ${notation}`);
    }
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(nextState));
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
    if (cursorPly <= 0) return;
    const targetIdx = cursorPly - 1;

    if (isGameMode && !isBranched) {
      const targetState = activeLine[targetIdx].state;
      setCursorPly(targetIdx);
      setSelectedHex(null);
      setLegalMovesForSelection([]);
      setPendingPromotion(getForcedDelayedPromotion(targetState));
      setSandboxNotice(
        targetIdx === 0 ? 'At start of game.' : `Stepped back to ply ${targetIdx}.`
      );
      return;
    }

    if (isGameMode && isBranched && recordedTimeline && targetIdx <= branchPly) {
      const targetState = recordedTimeline[targetIdx].state;
      setActiveLine(recordedTimeline);
      setIsBranched(false);
      setCursorPly(targetIdx);
      setSelectedHex(null);
      setLegalMovesForSelection([]);
      setPendingPromotion(getForcedDelayedPromotion(targetState));
      setSandboxNotice('Returned to recorded game line.');
      return;
    }

    const sliced = activeLine.slice(0, cursorPly);
    const targetState = sliced[sliced.length - 1].state;
    setActiveLine(sliced);
    setCursorPly(sliced.length - 1);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(targetState));
    setSandboxNotice(
      sliced.length === 1 ? 'Returned to locked game position (Root).' : 'Reverted last sandbox move.'
    );
  };

  const handleNext = () => {
    if (cursorPly >= activeLine.length - 1) return;
    const nextIdx = cursorPly + 1;
    const targetNode = activeLine[nextIdx];
    setCursorPly(nextIdx);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(targetNode.state));
    setSandboxNotice(
      targetNode.moveNotation ? `Game move ${nextIdx}. ${targetNode.moveNotation}` : null
    );
  };

  const handleJumpToPly = (plyIndex: number) => {
    const safeIndex = Math.max(0, Math.min(plyIndex, activeLine.length - 1));
    if (safeIndex === currentPly) return;

    if (isGameMode && !isBranched) {
      const targetState = activeLine[safeIndex].state;
      setCursorPly(safeIndex);
      setSelectedHex(null);
      setLegalMovesForSelection([]);
      setPendingPromotion(getForcedDelayedPromotion(targetState));
      setSandboxNotice(safeIndex === 0 ? 'At start of game.' : `Jumped to ply ${safeIndex}.`);
      return;
    }

    if (isGameMode && isBranched && recordedTimeline && safeIndex <= branchPly) {
      const targetState = recordedTimeline[safeIndex].state;
      setActiveLine(recordedTimeline);
      setIsBranched(false);
      setCursorPly(safeIndex);
      setSelectedHex(null);
      setLegalMovesForSelection([]);
      setPendingPromotion(getForcedDelayedPromotion(targetState));
      setSandboxNotice(
        safeIndex === 0 ? 'Returned to start of game.' : `Returned to game line at ply ${safeIndex}.`
      );
      return;
    }

    const sliced = activeLine.slice(0, safeIndex + 1);
    const targetState = sliced[sliced.length - 1].state;
    setActiveLine(sliced);
    setCursorPly(safeIndex);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(targetState));
    setSandboxNotice(
      safeIndex === 0 ? 'Returned to locked game position (Root).' : `Jumped to ply ${safeIndex}.`
    );
  };

  const handleResetToRoot = () => {
    if (isGameMode && recordedTimeline) {
      if (currentPly === 0 && !isBranched) return;
      setActiveLine(recordedTimeline);
      setIsBranched(false);
      setCursorPly(0);
      setSelectedHex(null);
      setLegalMovesForSelection([]);
      setPendingPromotion(getForcedDelayedPromotion(recordedTimeline[0].state));
      setSandboxNotice('Returned to start of game.');
      return;
    }
    if (activeLine.length <= 1) return;
    handleJumpToPly(0);
  };

  const handleReturnToGameLine = () => {
    if (!isGameMode || !recordedTimeline || !isBranched) return;
    const safeBranch = Math.max(0, Math.min(branchPly, recordedTimeline.length - 1));
    setActiveLine(recordedTimeline);
    setIsBranched(false);
    setCursorPly(safeBranch);
    setSelectedHex(null);
    setLegalMovesForSelection([]);
    setPendingPromotion(getForcedDelayedPromotion(recordedTimeline[safeBranch].state));
    setSandboxNotice(`Returned to recorded game line at ply ${safeBranch}.`);
  };

  const hexSize = 18;
  const activeTopMove = isCheckmate ? undefined : analysis?.activeSideForecast.topMoves[0]?.move;
  const otherTopMove =
    !isCheckmate && showOpponentArrow
      ? analysis?.otherSideForecast.topMoves[0]?.move
      : undefined;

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
              {isGameMode
                ? 'Explore Game — Full-Game Variation & Threat Board'
                : 'Variation & Threat Exploration Board'}
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 mt-0.5 font-mono tabular-nums">
              <span>{currentState.turn === 'w' ? 'White to move' : 'Black to move'}</span>
              <span aria-hidden="true">·</span>
              {isGameMode ? (
                <span>
                  Ply {currentPly}/{isBranched ? activeLine.length - 1 : recordedTotalPlies}
                  {isBranched ? ` (variation from ply ${branchPly})` : ' (recorded game)'}
                </span>
              ) : (
                <span>
                  Sandbox depth: {currentPly} ply ({Math.floor(currentPly / 2)} full moves)
                </span>
              )}
              <span aria-hidden="true">·</span>
              <span>
                {isGameMode
                  ? currentPly === 0
                    ? 'At start of game'
                    : 'Isolated from paused game'
                  : currentPly === 0
                    ? 'At locked root position'
                    : 'Isolated from live game'}
              </span>
              {checkStatus && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className="text-red-700 font-semibold"
                    title={checkStatus.label}
                  >
                    {checkStatus.symbol}
                  </span>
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
                  {boardEvaluation.whiteCp > 0 ? `+${boardEvaluation.whiteCp}` : boardEvaluation.whiteCp}{' '}
                  cp
                </span>
                {boardEvaluation.whiteDeltaCp !== null && (
                  <span
                    className={
                      boardEvaluation.whiteDeltaCp > 0
                        ? 'ml-1 text-emerald-700/80'
                        : boardEvaluation.whiteDeltaCp < 0
                          ? 'ml-1 text-rose-700/80'
                          : 'ml-1 text-slate-400'
                    }
                  >
                    (Δ
                    {boardEvaluation.whiteDeltaCp > 0
                      ? `+${boardEvaluation.whiteDeltaCp}`
                      : boardEvaluation.whiteDeltaCp}
                    )
                  </span>
                )}
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Black{' '}
                <span className="text-slate-600">
                  {boardEvaluation.blackCp > 0 ? `+${boardEvaluation.blackCp}` : boardEvaluation.blackCp}{' '}
                  cp
                </span>
                {boardEvaluation.blackDeltaCp !== null && (
                  <span
                    className={
                      boardEvaluation.blackDeltaCp > 0
                        ? 'ml-1 text-emerald-700/80'
                        : boardEvaluation.blackDeltaCp < 0
                          ? 'ml-1 text-rose-700/80'
                          : 'ml-1 text-slate-400'
                    }
                  >
                    (Δ
                    {boardEvaluation.blackDeltaCp > 0
                      ? `+${boardEvaluation.blackDeltaCp}`
                      : boardEvaluation.blackDeltaCp}
                    )
                  </span>
                )}
              </span>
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

            {isGameMode ? (
              <>
                <button
                  type="button"
                  onClick={handleUndo}
                  disabled={currentPly === 0}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
                  title="Previous move (Left Arrow)"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>{isBranched ? 'Undo' : 'Prev'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleNext}
                  disabled={currentPly >= activeLine.length - 1}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
                  title="Next recorded move (Right Arrow)"
                >
                  <span>Next</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>

                {isBranched && (
                  <button
                    type="button"
                    onClick={handleReturnToGameLine}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-indigo-800 bg-indigo-50 border border-indigo-200 hover:bg-indigo-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <span>Game Line</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleResetToRoot}
                  disabled={currentPly === 0 && !isBranched}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Start</span>
                </button>
              </>
            ) : (
              <>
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
              </>
            )}

            <button
              type="button"
              onClick={handleRequestSuggestions}
              disabled={isCheckmate || isAnalyzing || analysis !== null}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-900 bg-teal-50 border border-teal-200 hover:bg-teal-100 disabled:opacity-45 disabled:cursor-not-allowed rounded-lg transition-colors whitespace-nowrap shrink-0"
              title={
                isCheckmate
                  ? 'Checkmate (#) — no further moves possible'
                  : analysis !== null
                    ? 'Suggested moves already calculated for this position'
                    : 'Calculate suggested next moves for both players in the current position'
              }
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                {isAnalyzing ? 'Evaluating...' : analysis ? 'Suggested' : 'Suggest Moves'}
              </span>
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
            {/* 1. Tested Variation / Game Timeline Breadcrumb */}
            <div className="border border-slate-200 rounded-xl p-4 space-y-2.5 bg-white">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900">
                  {isGameMode
                    ? isBranched
                      ? `Game Timeline + Variation (from ply ${branchPly})`
                      : 'Recorded Game Timeline (from Start)'
                    : 'Tested Line (Locked at Root)'}
                </h3>
                <span className="text-xs font-mono text-slate-500 tabular-nums">
                  {isGameMode
                    ? `${currentPly}/${activeLine.length - 1} ply`
                    : currentPly === 0
                      ? '0 moves explored'
                      : `${currentPly} ply`}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 max-h-32 overflow-y-auto">
                {activeLine.map((node, idx) => {
                  const isCurrent = idx === currentPly;
                  const isVariationNode = isGameMode && !node.isRecordedGameMove;
                  return (
                    <button
                      key={`ply-${idx}-${node.moveNotation ?? 'root'}-${node.isRecordedGameMove ? 'g' : 'v'}`}
                      type="button"
                      onClick={() => handleJumpToPly(idx)}
                      className={`px-2 py-1 text-xs font-mono rounded-md transition-colors whitespace-nowrap shrink-0 ${
                        isCurrent
                          ? isVariationNode
                            ? 'bg-teal-700 text-white'
                            : 'bg-slate-900 text-white'
                          : isVariationNode
                            ? 'bg-teal-50 text-teal-800 border border-teal-200 hover:bg-teal-100'
                            : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      {idx === 0
                        ? isGameMode
                          ? '0. Start'
                          : '0. Root'
                        : `${idx}. ${node.moveNotation}`}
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

              {isCheckmate ? (
                <p className="text-xs text-slate-600">
                  <span className="font-mono font-semibold text-red-700">#</span>{' '}
                  Checkmate — {currentState.turn === 'w' ? 'Black' : 'White'} wins. No further moves possible.
                </p>
              ) : isAnalyzing ? (
                <p className="text-xs text-slate-500">
                  Evaluating candidate moves for both players...
                </p>
              ) : !analysis ? (
                <div className="space-y-2.5">
                  <p className="text-xs text-slate-500">
                    Suggested moves are calculated on demand so stepping forward and back stays instant.
                  </p>
                  <button
                    type="button"
                    onClick={handleRequestSuggestions}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-teal-900 bg-teal-50 border border-teal-200 hover:bg-teal-100 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Suggest Moves</span>
                  </button>
                </div>
              ) : (
                <>
                  {renderForecastBlock(
                    analysis.activeSideForecast,
                    'Best Pieces to Move Now',
                    true
                  )}

                  <div className="border-t border-slate-100 pt-3">
                    {renderForecastBlock(
                      analysis.otherSideForecast,
                      'Opponent Best Pieces / Threats',
                      false
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
