import { IBatchEvaluator } from '../application/ports';
import { GameState } from '../core/gameState';

/**
 * Clean Adapter proxy implementing IBatchEvaluator so GameCoordinator
 * remains bound to one stable port while CPU and CUDA evaluators swap at runtime.
 */
export class SwitchableBatchEvaluator implements IBatchEvaluator {
  private active: IBatchEvaluator;

  constructor(initial: IBatchEvaluator) {
    this.active = initial;
  }

  public get backendName(): string {
    return this.active.backendName;
  }

  public get weightsVersion(): string {
    return this.active.weightsVersion;
  }

  public getActiveEvaluator(): IBatchEvaluator {
    return this.active;
  }

  public setEvaluator(next: IBatchEvaluator): void {
    this.active = next;
  }

  public evaluateSingleSync(state: GameState): number {
    if (this.active.evaluateSingleSync) {
      return this.active.evaluateSingleSync(state);
    }
    return 0;
  }

  public evaluateBatch(states: readonly GameState[]): Promise<readonly number[]> {
    return this.active.evaluateBatch(states);
  }
}
