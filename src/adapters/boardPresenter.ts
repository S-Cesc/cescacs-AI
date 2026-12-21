import {
  AvailableCastlingViewModel,
  BoardCellViewModel,
  BoardViewModel,
  CandidateMoveScore,
  GameMode,
  GameOutcome,
  IGamePresenter,
  MatchStatus,
  MultiplayerRoleState,
  PendingPromotionViewModel,
} from '../application/ports';
import {
  formatGameTranscript,
  formatMoveForEmail,
  serializeGameArchive,
} from '../core/gameArchive';
import { GameState, PieceColor } from '../core/gameState';
import {
  HexCoord,
  generateCescacsBoard,
  hexEqual,
  hexKey,
  hexThreeColorIndex,
} from '../core/hexCoords';
import { formatCtlAnMove, serializePdtl } from '../core/notation';
import { isKingInCheck } from '../core/ruleEngine';

export class BoardPresenter implements IGamePresenter {
  private lastViewModel: BoardViewModel | null = null;

  constructor(private readonly onViewModelUpdate: (vm: BoardViewModel) => void) {}

  public getLatestViewModel(): BoardViewModel | null {
    return this.lastViewModel;
  }

  public present(snapshot: {
    state: GameState;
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
    multiplayer: MultiplayerRoleState;
  }): void {
    const {
      state,
      initialPdtl,
      selectedHex,
      legalTargets,
      availableCastlings,
      pendingPromotion,
      candidateMoves,
      statusMessage,
      errorMessage,
      gameMode,
      matchStatus,
      gameOutcome,
      pendingDrawOfferBy,
      isComputing,
      hasHuman,
      isEngineTurn,
      isWaitingForRemotePeer,
      isBoardLocked,
      canSwitchMode,
      canSaveGame,
      canLoadGame,
      canEditPosition,
      canSaveToOpeningBook,
      multiplayer,
    } = snapshot;

    const topCandidate = candidateMoves[0]?.move;
    const allHexes = generateCescacsBoard();

    const cells: BoardCellViewModel[] = allHexes.map((coord) => {
      const key = hexKey(coord);
      return {
        key,
        q: coord.q,
        line: coord.line,
        colorIndex: hexThreeColorIndex(coord),
        piece: state.board.get(key),
        isSelected: selectedHex ? hexEqual(selectedHex, coord) : false,
        isLegalTarget: legalTargets.some((t) => hexEqual(t, coord)),
        isLastMoveFrom: state.lastMove ? hexEqual(state.lastMove.from, coord) : false,
        isLastMoveTo: state.lastMove ? hexEqual(state.lastMove.to, coord) : false,
        isBestMoveFrom: topCandidate ? hexEqual(topCandidate.from, coord) : false,
        isBestMoveTo: topCandidate ? hexEqual(topCandidate.to, coord) : false,
      };
    });

    const moveLog = state.history.map(formatCtlAnMove);
    const lastMoveNotation = state.lastMove ? formatCtlAnMove(state.lastMove) : null;

    const vm: BoardViewModel = {
      turn: state.turn,
      turnLabel: state.turn === 'w' ? 'White to move' : 'Black to move',
      moveNumber: state.moveNumber,
      isInCheck: isKingInCheck(state, state.turn),
      statusMessage,
      errorMessage,
      cells,
      moveLog,
      lastMoveNotation,
      initialPdtl,
      isCustomInitialPosition: initialPdtl !== '',
      pdtlString: serializePdtl(state),
      transcriptText: formatGameTranscript(state, initialPdtl),
      gameArchiveJson: JSON.stringify(
        serializeGameArchive(state, initialPdtl, {
          status: matchStatus === 'finished' ? 'finished' : 'in-progress',
          outcome: matchStatus === 'finished' ? gameOutcome : null,
        }),
        null,
        2
      ),
      emailDraft: formatMoveForEmail(state, initialPdtl),
      candidateMoves,
      availableCastlings,
      pendingPromotion,
      gameMode,
      matchStatus,
      gameOutcome,
      pendingDrawOfferBy,
      isComputing,
      hasHuman,
      isEngineTurn,
      isWaitingForRemotePeer,
      isBoardLocked,
      canSwitchMode,
      canSaveGame,
      canLoadGame,
      canEditPosition,
      canSaveToOpeningBook,
      multiplayer,
    };

    this.lastViewModel = vm;
    this.onViewModelUpdate(vm);
  }
}
