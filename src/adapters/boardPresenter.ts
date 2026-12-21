import {
  AvailableCastlingViewModel,
  BoardCellViewModel,
  BoardEvaluationViewModel,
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
  formatAsciiGame,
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
import { getKingCheckStatus } from '../core/ruleEngine';

export class BoardPresenter implements IGamePresenter {
  private lastViewModel: BoardViewModel | null = null;

  constructor(private readonly onViewModelUpdate: (vm: BoardViewModel) => void) {}

  public getLatestViewModel(): BoardViewModel | null {
    return this.lastViewModel;
  }

  public present(snapshot: {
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
  }): void {
    const {
      state,
      gameId,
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
      canExploreGame,
      searchDepth,
      boardEvaluation,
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
    const archiveStatus = matchStatus === 'finished' ? 'finished' : 'in-progress';
    const archiveOutcome = matchStatus === 'finished' ? gameOutcome : null;
    const asciiOptions = {
      id: gameId,
      status: archiveStatus,
      outcome: archiveOutcome,
      whitePlayer:
        gameMode === 'machine-human' || gameMode === 'machine-machine' ? 'Cescacs-AI' : 'Human',
      blackPlayer:
        gameMode === 'human-machine' || gameMode === 'machine-machine' ? 'Cescacs-AI' : 'Human',
      includePdtlEnd: true,
    } as const;
    const gameAsciiText = formatAsciiGame(state, initialPdtl, asciiOptions);

    const checkStatus = getKingCheckStatus(state, state.turn);

    const vm: BoardViewModel = {
      turn: state.turn,
      turnLabel: state.turn === 'w' ? 'White to move' : 'Black to move',
      moveNumber: state.moveNumber,
      isInCheck: checkStatus !== null,
      checkSymbol: checkStatus?.symbol ?? null,
      checkLabel: checkStatus?.label ?? null,
      statusMessage,
      errorMessage,
      cells,
      moveLog,
      lastMoveNotation,
      gameId,
      initialPdtl,
      isCustomInitialPosition: initialPdtl !== '',
      pdtlString: serializePdtl(state),
      gameAsciiText,
      transcriptText: gameAsciiText,
      gameArchiveJson: JSON.stringify(
        serializeGameArchive(state, initialPdtl, {
          status: archiveStatus,
          outcome: archiveOutcome,
        }),
        null,
        2
      ),
      emailDraft: formatMoveForEmail(state, initialPdtl, asciiOptions),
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
      canExploreGame,
      searchDepth,
      boardEvaluation,
      multiplayer,
    };

    this.lastViewModel = vm;
    this.onViewModelUpdate(vm);
  }
}
