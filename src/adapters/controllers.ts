import { ExplorationAnalysis } from '../application/explorationService';
import { ExplorationTimelineNode, GameMode, NetworkPeerRole } from '../application/ports';
import { GameCoordinator } from '../application/useCases';
import { GameState, PieceColor, PieceType } from '../core/gameState';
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

  public handleSetGameMode(mode: GameMode): void {
    this.coordinator.setGameMode(mode);
  }

  public handleSetSearchDepth(depth: number): void {
    this.coordinator.setSearchDepth(depth);
  }

  public handlePauseGame(): void {
    this.coordinator.pauseGame();
  }

  public handleResumeGame(): void {
    this.coordinator.resumeGame();
  }

  public handleResignGame(color?: PieceColor): void {
    this.coordinator.resignGame(color);
  }

  public handleOfferOrAgreeDraw(): Promise<void> {
    return this.coordinator.offerOrAgreeDraw();
  }

  public handleAcceptDrawOffer(): void {
    this.coordinator.acceptDrawOffer();
  }

  public handleDeclineDrawOffer(): void {
    this.coordinator.declineDrawOffer();
  }

  public handleNewGame(): void {
    this.coordinator.newGame();
  }

  public handleSetPreferredHostColor(color: PieceColor): void {
    this.coordinator.setPreferredHostColor(color);
  }

  public handlePrepareNetworkRole(role: NetworkPeerRole, offerHostColor?: PieceColor): void {
    this.coordinator.prepareNetworkRole(role, offerHostColor);
  }

  public handleEvaluateBestMoves(): Promise<void> {
    return this.coordinator.evaluateBestMoves();
  }

  public createExplorationSnapshot(): GameState {
    return this.coordinator.getStateSnapshot();
  }

  public createGameExplorationTimeline(): ExplorationTimelineNode[] | null {
    return this.coordinator.createGameExplorationTimeline();
  }

  public getEvaluatorInfo(): { backendName: string; weightsVersion: string } {
    return this.coordinator.getEvaluatorInfo();
  }

  public evaluateBoardStateSync(state: GameState): number {
    return this.coordinator.evaluateStateWhiteCp(state);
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

  public submitMoveText(
    moveInput: string,
    options?: { broadcast?: boolean; source?: 'manual' | 'email' }
  ): void {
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
