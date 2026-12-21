import { EvaluatorWeights, IBatchEvaluator } from '../application/ports';
import { GameState } from '../core/gameState';
import { extractPositionHeuristicFeatures } from '../core/heuristicFeatures';
import { hexDistance, hexThreeColorIndex, parseCtl } from '../core/hexCoords';

export const DEFAULT_HEURISTIC_WEIGHTS: EvaluatorWeights = {
  version: 'weights-v5-king-rights-safety',
  material: {
    K: 20000,
    D: 1600,
    V: 1500,
    R: 1000,
    G: 800,
    N: 400,
    J: 300,
    E: 200,
    P: 100,
  },
  threeBishopBonus: 100,
  centerControlBonusPerRing: 10,
  mobilityWeight: 2,
  kingMobilityWeight: 5,
  ownCourtControlWeight: 4,
  softPinPenaltyWeight: 25,
  troopStructureWeight: 15,
  openingDisciplineWeight: 20,
  endgamePawnWeight: 10,
  threatPenaltyWeight: 3,
  kingSafetyRightsWeight: 5,
};

const CENTER_HEX = { q: 0, line: 14 }; // F14

export class CpuReferenceEvaluator implements IBatchEvaluator {
  public readonly backendName = 'CPU Reference Evaluator';

  constructor(private readonly weights: EvaluatorWeights = DEFAULT_HEURISTIC_WEIGHTS) {}

  public get weightsVersion(): string {
    return this.weights.version;
  }

  public evaluateSingleSync(state: GameState): number {
    return this.evaluateSingle(state);
  }

  public async evaluateBatch(states: readonly GameState[]): Promise<readonly number[]> {
    return states.map((state) => this.evaluateSingle(state));
  }

  public evaluateSingle(state: GameState): number {
    let score = 0;
    let rawCenterScore = 0;
    const whiteBishopColors = new Set<0 | 1 | 2>();
    const blackBishopColors = new Set<0 | 1 | 2>();

    for (const [key, piece] of state.board.entries()) {
      const sign = piece.color === 'w' ? 1 : -1;
      const coord = parseCtl(key);
      const distFromF14 = coord ? hexDistance(CENTER_HEX, coord) : 7;
      const centerBonus = Math.max(0, 7 - distFromF14) * this.weights.centerControlBonusPerRing;
      score += sign * this.weights.material[piece.type];
      rawCenterScore += sign * centerBonus;

      if (piece.type === 'J' && coord) {
        const cIdx = hexThreeColorIndex(coord);
        if (piece.color === 'w') whiteBishopColors.add(cIdx);
        else blackBishopColors.add(cIdx);
      }
    }

    if (whiteBishopColors.size === 3) score += this.weights.threeBishopBonus;
    if (blackBishopColors.size === 3) score -= this.weights.threeBishopBonus;

    const features = extractPositionHeuristicFeatures(state);
    if (features.endgameAssessment.isStrictInsufficientMaterial) {
      return 0;
    }

    // Phase-scaled center control (exact integer truncation matching CUDA kernel)
    score += Math.trunc((rawCenterScore * features.phases.centerScalePct) / 100);

    // Phase- and pin-adjusted piece mobility differential
    score += features.mobilityDiff * this.weights.mobilityWeight;

    // 1) King mobility differential
    score += features.kingMobilityDiff * this.weights.kingMobilityWeight;

    // 2) Own court domination differential
    score += features.ownCourtDiff * this.weights.ownCourtControlWeight;

    // 3) Soft-pin tactical penalty differential
    score += features.softPinDiff * this.weights.softPinPenaltyWeight;

    // 4) Troop structure (pawn chains, elephant walls, islands, backward & passed pawns)
    score += features.troopStructureDiff * this.weights.troopStructureWeight;

    // 5) Opening discipline (major/medium rear support vs premature mobilization)
    score += features.openingDisciplineDiff * this.weights.openingDisciplineWeight;

    // 6) Endgame advanced/defended pawns & unused elephant obsolescence
    score += features.endgamePawnDiff * this.weights.endgamePawnWeight;

    // 7) Static threatened piece penalty (undefended or lower-valued attacker)
    score += features.threatPenaltyDiff * this.weights.threatPenaltyWeight;

    // 8) King special-move rights, strategic safety & castling Rook coordination
    score += features.kingSafetyRightsDiff * this.weights.kingSafetyRightsWeight;

    return score;
  }
}
