import { GameState, HexPiece, PieceColor, opponentOf } from '../core/gameState';
import { hexKey } from '../core/hexCoords';
import { BoardThreatAnalysis, analyzeThreatenedPieces } from '../core/positionAnalysis';
import { CheckStatusSymbol, getKingCheckStatus } from '../core/ruleEngine';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  computeSearchBudgetsForDepth,
  searchAlphaBetaWithQuiescence,
} from './alphaBetaSearch';
import { CandidateMoveScore, IBatchEvaluator } from './ports';
import { TranspositionTable } from './transpositionTable';

export interface PieceForecastSummary {
  readonly fromHex: string;
  readonly piece: HexPiece;
  readonly bestMove: CandidateMoveScore;
  readonly legalMoveCount: number;
}

export interface SideBestMoveForecast {
  readonly color: PieceColor;
  readonly sideLabel: 'White' | 'Black';
  readonly isActiveTurn: boolean;
  readonly isInCheck: boolean;
  readonly checkSymbol: CheckStatusSymbol | null;
  readonly topMoves: readonly CandidateMoveScore[];
  readonly bestPieces: readonly PieceForecastSummary[];
}

export interface ExplorationAnalysis {
  readonly threats: BoardThreatAnalysis;
  readonly isCheckmate: boolean;
  readonly activeSideForecast: SideBestMoveForecast;
  readonly otherSideForecast: SideBestMoveForecast;
  readonly backendName: string;
  readonly weightsVersion: string;
}

function summarizeMovesAndPieces(
  scoredDescending: readonly CandidateMoveScore[],
  topN: number
): { topMoves: CandidateMoveScore[]; bestPieces: PieceForecastSummary[] } {
  const byOriginHex = new Map<
    string,
    { piece: HexPiece; bestMove: CandidateMoveScore; legalMoveCount: number }
  >();

  for (const cand of scoredDescending) {
    const fromHex = hexKey(cand.move.from);
    const existing = byOriginHex.get(fromHex);
    if (!existing) {
      byOriginHex.set(fromHex, {
        piece: cand.move.piece,
        bestMove: cand,
        legalMoveCount: 1,
      });
    } else {
      existing.legalMoveCount += 1;
    }
  }

  const bestPieces: PieceForecastSummary[] = Array.from(byOriginHex.entries())
    .map(([fromHex, entry]) => ({
      fromHex,
      piece: entry.piece,
      bestMove: entry.bestMove,
      legalMoveCount: entry.legalMoveCount,
    }))
    .slice(0, topN);

  return {
    topMoves: scoredDescending.slice(0, topN),
    bestPieces,
  };
}

export async function analyzeExplorationPosition(
  state: GameState,
  evaluator: IBatchEvaluator,
  topN = 5,
  tt?: TranspositionTable,
  maxDepth = DEFAULT_ALPHA_BETA_DEPTH
): Promise<ExplorationAnalysis> {
  const threats = analyzeThreatenedPieces(state);

  const activeColor = state.turn;
  const otherColor = opponentOf(activeColor);
  const activeCheckStatus = getKingCheckStatus(state, activeColor);
  const otherCheckStatus = getKingCheckStatus(state, otherColor);
  const isCheckmate = activeCheckStatus?.isCheckmate === true;

  if (isCheckmate) {
    return {
      threats,
      isCheckmate: true,
      activeSideForecast: {
        color: activeColor,
        sideLabel: activeColor === 'w' ? 'White' : 'Black',
        isActiveTurn: true,
        isInCheck: true,
        checkSymbol: '#',
        topMoves: [],
        bestPieces: [],
      },
      otherSideForecast: {
        color: otherColor,
        sideLabel: otherColor === 'w' ? 'White' : 'Black',
        isActiveTurn: false,
        isInCheck: otherCheckStatus !== null,
        checkSymbol: otherCheckStatus?.symbol ?? null,
        topMoves: [],
        bestPieces: [],
      },
      backendName: evaluator.backendName,
      weightsVersion: evaluator.weightsVersion,
    };
  }

  const otherPerspectiveState: GameState = {
    ...state,
    turn: otherColor,
    enPassantField: '-',
  };

  const activeBudget = computeSearchBudgetsForDepth(maxDepth, 'exploration');
  const otherBudget = computeSearchBudgetsForDepth(Math.max(1, activeBudget.maxDepth - 1), 'exploration');

  const activeSearch = await searchAlphaBetaWithQuiescence(state, evaluator, {
    maxDepth: activeBudget.maxDepth,
    timeBudgetMs: activeBudget.timeBudgetMs,
    maxNodes: activeBudget.maxNodes,
    tt,
  });
  const otherSearch = await searchAlphaBetaWithQuiescence(otherPerspectiveState, evaluator, {
    maxDepth: otherBudget.maxDepth,
    timeBudgetMs: otherBudget.timeBudgetMs,
    maxNodes: otherBudget.maxNodes,
    tt,
  });

  const activeSummary = summarizeMovesAndPieces(activeSearch.rankedMoves, topN);
  const otherSummary = summarizeMovesAndPieces(otherSearch.rankedMoves, topN);

  return {
    threats,
    isCheckmate: false,
    activeSideForecast: {
      color: activeColor,
      sideLabel: activeColor === 'w' ? 'White' : 'Black',
      isActiveTurn: true,
      isInCheck: activeCheckStatus !== null,
      checkSymbol: activeCheckStatus?.symbol ?? null,
      topMoves: activeSummary.topMoves,
      bestPieces: activeSummary.bestPieces,
    },
    otherSideForecast: {
      color: otherColor,
      sideLabel: otherColor === 'w' ? 'White' : 'Black',
      isActiveTurn: false,
      isInCheck: otherCheckStatus !== null,
      checkSymbol: otherCheckStatus?.symbol ?? null,
      topMoves: otherSummary.topMoves,
      bestPieces: otherSummary.bestPieces,
    },
    backendName: evaluator.backendName,
    weightsVersion: evaluator.weightsVersion,
  };
}
