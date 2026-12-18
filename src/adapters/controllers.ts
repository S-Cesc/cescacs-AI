import { ExplorationAnalysis } from '../application/explorationService';
import { GameCoordinator } from '../application/useCases';
import { GameState, PieceType } from '../core/gameState';
import { HexCoord } from '../core/hexCoords';

export class BoardController {
  constructor(private readonly coordinator: GameCoordinator) {}

  public handleHexClick(coord: HexCoord): void {
    this.coordinator.selectHex(coord);
  }

  public handleConfirmPromotion(pieceType: PieceType): void {
    this.coordinator.confirmPromotion(pieceType);
  }

  public handleCastling(castlingCode: string): void {
    this.coordinator.submitCastling(castlingCode);
  }

  public handleEvaluateBestMoves(): Promise<void> {
    return this.coordinator.evaluateBestMoves();
  }

  public createExplorationSnapshot(): GameState {
    return this.coordinator.getStateSnapshot();
  }

  public getEvaluatorInfo(): { backendName: string; weightsVersion: string } {
    return this.coordinator.getEvaluatorInfo();
  }

  public analyzePositionForBothSides(
    state: GameState,
    topN = 5
  ): Promise<ExplorationAnalysis> {
    return this.coordinator.analyzePositionForBothSides(state, topN);
  }
}

export class TextCommandController {
  constructor(private readonly coordinator: GameCoordinator) {}

  public submitMoveText(moveInput: string, options?: { broadcast?: boolean }): void {
    this.coordinator.submitMoveFromText(moveInput, options);
  }

  public applySetupText(setupString: string, broadcast = true): void {
    this.coordinator.setupPositionFromText(setupString, broadcast);
  }

  public loadGameText(rawArchive: string, broadcast = true): void {
    this.coordinator.loadGameFromText(rawArchive, broadcast);
  }

  public loadGame(initialPdtl: string, moves: readonly string[], broadcast = true): void {
    this.coordinator.loadGame(initialPdtl, moves, broadcast);
  }

  public syncGameToPeer(): void {
    this.coordinator.syncGameToNetwork();
  }
}
