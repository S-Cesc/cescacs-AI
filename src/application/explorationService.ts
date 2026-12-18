import { GameState, HexPiece, PieceColor, opponentOf } from '../core/gameState';
import { hexKey } from '../core/hexCoords';
import { BoardThreatAnalysis, analyzeThreatenedPieces } from '../core/positionAnalysis';
import { generateAllLegalMoves, isKingInCheck } from '../core/ruleEngine';
import { CandidateMoveScore, IBatchEvaluator } from './ports';
import { evaluateMoveSetsWithQuiescence } from './quiescenceSearch';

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
  readonly topMoves: readonly CandidateMoveScore[];
  readonly bestPieces: readonly PieceForecastSummary[];
}

export interface ExplorationAnalysis {
  readonly threats: BoardThreatAnalysis;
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
  topN = 5
): Promise<ExplorationAnalysis> {
  const threats = analyzeThreatenedPieces(state);

  const activeColor = state.turn;
  const otherColor = opponentOf(activeColor);

  const activeMoves = generateAllLegalMoves(state);
  const otherPerspectiveState: GameState = {
    ...state,
    turn: otherColor,
    enPassantField: '-',
  };
  const otherMoves = generateAllLegalMoves(otherPerspectiveState);

  const [activeScored, otherScored] = await evaluateMoveSetsWithQuiescence(
    [
      { rootState: state, moves: activeMoves },
      { rootState: otherPerspectiveState, moves: otherMoves },
    ],
    evaluator
  );

  const activeSummary = summarizeMovesAndPieces(activeScored, topN);
  const otherSummary = summarizeMovesAndPieces(otherScored, topN);

  return {
    threats,
    activeSideForecast: {
      color: activeColor,
      sideLabel: activeColor === 'w' ? 'White' : 'Black',
      isActiveTurn: true,
      isInCheck: isKingInCheck(state, activeColor),
      topMoves: activeSummary.topMoves,
      bestPieces: activeSummary.bestPieces,
    },
    otherSideForecast: {
      color: otherColor,
      sideLabel: otherColor === 'w' ? 'White' : 'Black',
      isActiveTurn: false,
      isInCheck: isKingInCheck(state, otherColor),
      topMoves: otherSummary.topMoves,
      bestPieces: otherSummary.bestPieces,
    },
    backendName: evaluator.backendName,
    weightsVersion: evaluator.weightsVersion,
  };
}
