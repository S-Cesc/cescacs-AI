import {
  GameArchiveStatus,
  GameOutcome,
  GameOutcomeReason,
  GameState,
  Move,
  OfficialCescacsResult,
  PieceColor,
  PieceType,
} from '../core/gameState';
import { HexCoord } from '../core/hexCoords';
import { CheckStatusSymbol } from '../core/ruleEngine';

export type {
  CheckStatusSymbol,
  GameArchiveStatus,
  GameOutcome,
  GameOutcomeReason,
  OfficialCescacsResult,
};

export interface CandidateMoveScore {
  readonly move: Move;
  readonly scoreCentipawns: number;
  readonly notation: string;
  readonly resolvedViaQuiescence?: boolean;
  readonly searchDepth?: number;
}

export interface AvailableCastlingViewModel {
  readonly code: string;
  readonly kind: 'KRK' | 'KRD' | 'KRR';
}

export interface PendingPromotionViewModel {
  readonly from: HexCoord;
  readonly to: HexCoord;
  readonly options: readonly PieceType[];
  readonly isDelayed: boolean;
}

export interface ExplorationTimelineNode {
  readonly state: GameState;
  readonly moveNotation: string | null;
  readonly from: HexCoord | null;
  readonly to: HexCoord | null;
  readonly isRecordedGameMove: boolean;
}

export interface BoardCellViewModel {
  readonly key: string;
  readonly q: number;
  readonly line: number;
  readonly colorIndex: 0 | 1 | 2;
  readonly piece?: {
    readonly color: PieceColor;
    readonly type: PieceType;
  };
  readonly isSelected: boolean;
  readonly isLegalTarget: boolean;
  readonly isLastMoveFrom: boolean;
  readonly isLastMoveTo: boolean;
  readonly isBestMoveFrom: boolean;
  readonly isBestMoveTo: boolean;
}

export interface EmailMoveDraftViewModel {
  readonly subject: string;
  readonly body: string;
  readonly mailtoHref: string;
}

export type GameMode =
  | 'human-human'
  | 'human-machine'
  | 'machine-human'
  | 'machine-machine';

export type MatchStatus = 'paused' | 'active' | 'finished';

export type NetworkPeerRole = 'none' | 'host' | 'guest';

export interface MultiplayerRoleState {
  readonly isRemoteConnected: boolean;
  readonly role: NetworkPeerRole;
  readonly preferredHostColor: PieceColor;
  readonly hostColor: PieceColor | null;
  readonly localColor: PieceColor | null;
}

export interface BoardEvaluationViewModel {
  readonly whiteCp: number;
  readonly blackCp: number;
  readonly lastMoveColor: PieceColor | null;
  readonly whiteDeltaCp: number | null;
  readonly blackDeltaCp: number | null;
}

export interface BoardViewModel {
  readonly turnLabel: string;
  readonly turn: PieceColor;
  readonly moveNumber: number;
  readonly isInCheck: boolean;
  readonly checkSymbol: CheckStatusSymbol | null;
  readonly checkLabel: string | null;
  readonly statusMessage: string | null;
  readonly errorMessage: string | null;
  readonly cells: readonly BoardCellViewModel[];
  readonly moveLog: readonly string[];
  readonly lastMoveNotation: string | null;
  readonly gameId: string;
  readonly initialPdtl: string;
  readonly isCustomInitialPosition: boolean;
  readonly pdtlString: string;
  readonly gameAsciiText: string;
  readonly transcriptText: string;
  readonly gameArchiveJson: string;
  readonly emailDraft: EmailMoveDraftViewModel;
  readonly candidateMoves: readonly CandidateMoveScore[];
  readonly availableCastlings: readonly AvailableCastlingViewModel[];
  readonly pendingPromotion: PendingPromotionViewModel | null;
  readonly gameMode: GameMode;
  readonly matchStatus: MatchStatus;
  readonly gameOutcome: GameOutcome | null;
  readonly pendingDrawOfferBy: PieceColor | null;
  readonly isComputing: boolean;
  readonly hasHuman: boolean;
  readonly isEngineTurn: boolean;
  readonly isWaitingForRemotePeer: boolean;
  readonly isBoardLocked: boolean;
  readonly canSwitchMode: boolean;
  readonly canSaveGame: boolean;
  readonly canLoadGame: boolean;
  readonly canEditPosition: boolean;
  readonly canSaveToOpeningBook: boolean;
  readonly canExploreGame: boolean;
  readonly searchDepth: number;
  readonly boardEvaluation: BoardEvaluationViewModel;
  readonly multiplayer: MultiplayerRoleState;
}

export interface IGamePresenter {
  present(snapshot: {
    state: GameState;
    gameId: string;
    initialPdtl: string;
    selectedHex: HexCoord | null;
    legalTargets: readonly HexCoord[];
    availableCastlings: readonly AvailableCastlingViewModel[];
    pendingPromotion: PendingPromotionViewModel | null;
    candidateMoves: readonly CandidateMoveScore[];
    statusMessage: string | null;
    errorMessage: string | null;
    gameMode: GameMode;
    matchStatus: MatchStatus;
    gameOutcome: GameOutcome | null;
    pendingDrawOfferBy: PieceColor | null;
    isComputing: boolean;
    hasHuman: boolean;
    isEngineTurn: boolean;
    isWaitingForRemotePeer: boolean;
    isBoardLocked: boolean;
    canSwitchMode: boolean;
    canSaveGame: boolean;
    canLoadGame: boolean;
    canEditPosition: boolean;
    canSaveToOpeningBook: boolean;
    canExploreGame: boolean;
    searchDepth: number;
    boardEvaluation: BoardEvaluationViewModel;
    multiplayer: MultiplayerRoleState;
  }): void;
}

export type TransportConnectionStatus = 'idle' | 'connecting' | 'connected' | 'error';

export interface TransportState {
  readonly adapterName: string;
  readonly status: TransportConnectionStatus;
  readonly detail: string;
}

export type DrawOfferAction = 'offer' | 'accept' | 'decline';

export type NetworkMessageType =
  | 'MOVE'
  | 'PDTL_RESET'
  | 'GAME_SYNC'
  | 'ROLE_ASSIGN'
  | 'MATCH_STATE'
  | 'DRAW_OFFER';

export interface NetworkMessageDTO {
  readonly senderId: string;
  readonly sequence: number;
  readonly type: NetworkMessageType;
  readonly payload: string;
  readonly sentAtIso: string;
}

export interface INetworkTransport {
  readonly adapterName: string;
  sendMove(ctlAnNotation: string): void;
  sendPositionSetup(pdtlString: string): void;
  sendGameSync(initialPdtl: string, moves: readonly string[]): void;
  sendRoleAssign(hostColor: PieceColor): void;
  sendMatchState(status: MatchStatus, outcome: GameOutcome | null): void;
  sendDrawOffer(action: DrawOfferAction, fromColor: PieceColor): void;
  subscribe(listener: (msg: NetworkMessageDTO) => void): () => void;
  getState(): TransportState;
  subscribeState(listener: (state: TransportState) => void): () => void;
  disconnect(): void;
}

export interface EvaluatorWeights {
  readonly version: string;
  readonly material: Record<PieceType, number>;
  readonly threeBishopBonus: number;
  readonly centerControlBonusPerRing: number;
  readonly mobilityWeight: number;
  readonly kingMobilityWeight: number;
  readonly ownCourtControlWeight: number;
  readonly softPinPenaltyWeight: number;
  readonly troopStructureWeight: number;
  readonly openingDisciplineWeight: number;
  readonly endgamePawnWeight: number;
  readonly threatPenaltyWeight: number;
  readonly kingSafetyRightsWeight: number;
}

export interface IBatchEvaluator {
  readonly backendName: string;
  readonly weightsVersion: string;
  evaluateBatch(states: readonly GameState[]): Promise<readonly number[]>;
  evaluateSingleSync?(state: GameState): number;
}

export interface OpeningBookMoveCandidate {
  readonly moveNotation: string;
  readonly weight: number;
  readonly openingName?: string;
  readonly comment?: string;
}

export interface OpeningBookEntry {
  readonly zobristHex: string;
  readonly canonicalPdtl4: string;
  readonly moves: readonly OpeningBookMoveCandidate[];
}

export interface OpeningBookArchiveV1 {
  readonly format: 'cescacs-opening-book-v1';
  readonly hashSpec: 'zobrist-64bit-pdtl4-169x18';
  readonly weightsVersion?: string;
  readonly updatedAtIso: string;
  readonly entries: readonly OpeningBookEntry[];
}

export interface IOpeningBookPort {
  lookup(state: GameState): readonly OpeningBookMoveCandidate[];
  selectMove(
    state: GameState,
    policy?: 'tournament' | 'selfplay',
    temperature?: number
  ): OpeningBookMoveCandidate | null;
}
