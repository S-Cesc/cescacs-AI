import { EvaluatorWeights, IBatchEvaluator } from '../application/ports';
import { GameState } from '../core/gameState';
import { extractPositionHeuristicFeatures } from '../core/heuristicFeatures';
import { hexDistance, hexThreeColorIndex, parseCtl } from '../core/hexCoords';

export const DEFAULT_HEURISTIC_WEIGHTS: EvaluatorWeights = {
  version: 'weights-v3-king-court-pin-qsearch',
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
};

const CENTER_HEX = { q: 0, line: 14 }; // F14

export class CpuReferenceEvaluator implements IBatchEvaluator {
  public readonly backendName = 'CPU Reference Evaluator';

  constructor(private readonly weights: EvaluatorWeights = DEFAULT_HEURISTIC_WEIGHTS) {}

  public get weightsVersion(): string {
    return this.weights.version;
  }

  public async evaluateBatch(states: readonly GameState[]): Promise<readonly number[]> {
    return states.map((state) => this.evaluateSingle(state));
  }

  private evaluateSingle(state: GameState): number {
    let score = 0;
    const whiteBishopColors = new Set<0 | 1 | 2>();
    const blackBishopColors = new Set<0 | 1 | 2>();

    for (const [key, piece] of state.board.entries()) {
      const sign = piece.color === 'w' ? 1 : -1;
      const coord = parseCtl(key);
      const distFromF14 = coord ? hexDistance(CENTER_HEX, coord) : 7;
      const centerBonus = Math.max(0, 7 - distFromF14) * this.weights.centerControlBonusPerRing;
      score += sign * (this.weights.material[piece.type] + centerBonus);

      if (piece.type === 'J' && coord) {
        const cIdx = hexThreeColorIndex(coord);
        if (piece.color === 'w') whiteBishopColors.add(cIdx);
        else blackBishopColors.add(cIdx);
      }
    }

    if (whiteBishopColors.size === 3) score += this.weights.threeBishopBonus;
    if (blackBishopColors.size === 3) score -= this.weights.threeBishopBonus;

    const features = extractPositionHeuristicFeatures(state);

    // Piece mobility after deducting soft-pinned off-ray uncovering moves
    score +=
      (state.turn === 'w' ? 1 : -1) *
      features.activeEffectiveMobility *
      this.weights.mobilityWeight;

    // 1) King mobility differential (White safe King moves - Black safe King moves)
    score += features.kingMobilityDiff * this.weights.kingMobilityWeight;

    // 2) Own court domination differential (White <= line 8 vs Black >= line 20)
    score += features.ownCourtDiff * this.weights.ownCourtControlWeight;

    // 3) Soft-pin tactical penalty differential (penalizes moving pieces shielding higher/undefended targets)
    score += features.softPinDiff * this.weights.softPinPenaltyWeight;

    return score;
  }
}
