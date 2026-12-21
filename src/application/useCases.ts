import { detectHistoryDrawRule, rebuildPositionHistoryKeys } from '../core/drawRules';
import {
  generateCescacsAiGameId,
  normalizeInitialPdtl,
  parseGameArchive,
} from '../core/gameArchive';
import { GameState, INITIAL_CESCACS_PDTL, Move, PieceColor, PieceType } from '../core/gameState';
import { HexCoord, hexEqual, hexKey } from '../core/hexCoords';
import {
  formatCtlAnMove,
  parseCtlAnMove,
  parsePdtl,
  serializePdtl,
} from '../core/notation';
import {
  applyMoveUnchecked,
  generateAllLegalMoves,
  generateLegalMovesFrom,
  isKingInCheck,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';
import { computeZobristKey } from '../core/zobrist';
import {
  ExplorationAnalysis,
  analyzeExplorationPosition,
} from './explorationService';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  clampAlphaBetaDepth,
  computeSearchBudgetsForDepth,
  searchAlphaBetaWithQuiescence,
} from './alphaBetaSearch';
import { HistoryTable } from './historyTable';
import { TranspositionTable } from './transpositionTable';
import {
  AvailableCastlingViewModel,
  BoardEvaluationViewModel,
  CandidateMoveScore,
  ExplorationTimelineNode,
  GameMode,
  GameOutcome,
  IBatchEvaluator,
  IGamePresenter,
  INetworkTransport,
  MatchStatus,
  MultiplayerRoleState,
  NetworkMessageDTO,
  NetworkPeerRole,
  PendingPromotionViewModel,
} from './ports';

const MACHINE_MOVE_DELAY_MS = 750;
const ENGINE_START_YIELD_MS = 60;
const ENGINE_DRAW_ACCEPT_MAX_SCORE_CP = 35;

function buildAgreedDrawOutcome(): GameOutcome {
  return {
    reason: 'agreed-draw',
    winner: 'draw',
    label: 'Draw by agreement (1-1)',
  };
}

function oppositeColor(color: PieceColor): PieceColor {
  return color === 'w' ? 'b' : 'w';
}

function colorLabel(color: PieceColor): string {
  return color === 'w' ? 'White' : 'Black';
}

function detectTerminalOutcome(
  state: GameState,
  positionKeys: readonly bigint[]
): GameOutcome | null {
  const allMoves = generateAllLegalMoves(state);
  if (allMoves.length === 0) {
    const winner = oppositeColor(state.turn);
    if (isKingInCheck(state, state.turn)) {
      return {
        reason: 'checkmate',
        winner,
        label: `Checkmate — ${colorLabel(winner)} wins`,
      };
    }
    return {
      reason: 'stalemate',
      winner,
      label: `Stalemate (2-1) — ${colorLabel(winner)} wins`,
    };
  }

  const drawMatch = detectHistoryDrawRule(state, positionKeys);
  if (drawMatch) {
    return {
      reason: drawMatch.reason,
      winner: 'draw',
      label: drawMatch.label,
    };
  }

  return null;
}

export class GameCoordinator {
  private state: GameState;
  private gameId: string = generateCescacsAiGameId();
  private initialPdtl: string;
  private positionKeys: bigint[] = [];
  private selectedHex: HexCoord | null = null;
  private legalMovesForSelection: Move[] = [];
  private pendingPromotion: PendingPromotionViewModel | null = null;
  private candidateMoves: CandidateMoveScore[] = [];
  private statusMessage: string | null = 'Paused · Select a mode or make a move to start.';
  private errorMessage: string | null = null;

  private gameMode: GameMode = 'human-human';
  private matchStatus: MatchStatus = 'paused';
  private gameOutcome: GameOutcome | null = null;
  private pendingDrawOfferBy: PieceColor | null = null;
  private isComputing = false;
  private searchDepth = DEFAULT_ALPHA_BETA_DEPTH;
  private currentWhiteEvalCp = 0;
  private previousWhiteEvalCp: number | null = null;
  private searchToken = 0;
  private engineTimerId: number | null = null;

  private isRemoteConnected = false;
  private pendingNetworkRole: NetworkPeerRole = 'none';
  private activeNetworkRole: NetworkPeerRole = 'none';
  private preferredHostColor: PieceColor = 'w';
  private assignedHostColor: PieceColor | null = null;

  private readonly seenSequences = new Map<string, number>();
  private readonly transpositionTable = new TranspositionTable();
  private readonly historyTable = new HistoryTable();

  constructor(
    initialState: GameState,
    private readonly presenter: IGamePresenter,
    private readonly network: INetworkTransport,
    private readonly evaluator: IBatchEvaluator
  ) {
    this.state = initialState;
    this.initialPdtl = normalizeInitialPdtl(serializePdtl(initialState));
    this.positionKeys = rebuildPositionHistoryKeys(
      this.initialPdtl,
      this.state.history,
      this.state
    );
    this.previousWhiteEvalCp = null;
    this.currentWhiteEvalCp = this.evaluateStateWhiteCp(this.state);
    this.gameOutcome = detectTerminalOutcome(this.state, this.positionKeys);
    if (this.gameOutcome) {
      this.matchStatus = 'finished';
      this.statusMessage = this.gameOutcome.label;
    }

    this.network.subscribe((msg) => this.handleIncomingNetworkMessage(msg));
    this.network.subscribeState((transportState) => {
      const wasConnected = this.isRemoteConnected;
      const nowConnected = transportState.status === 'connected';
      this.isRemoteConnected = nowConnected;

      if (nowConnected && !wasConnected) {
        this.handleTransportConnected();
      } else if (!nowConnected && wasConnected) {
        this.handleTransportDisconnected();
      }
    });

    this.syncDelayedPromotionIfRequired();
    this.publish();
  }

  public getState(): GameState {
    return this.state;
  }

  public getStateSnapshot(): GameState {
    return {
      ...this.state,
      board: new Map(this.state.board),
      history: [...this.state.history],
    };
  }

  public createGameExplorationTimeline(): ExplorationTimelineNode[] | null {
    if (!this.getCapabilities().canExploreGame) return null;
    const basePdtl = this.initialPdtl === '' ? INITIAL_CESCACS_PDTL : this.initialPdtl;
    const parsed = parsePdtl(basePdtl);
    if (!parsed.ok) return null;

    let runningState: GameState = {
      ...parsed.state,
      board: new Map(parsed.state.board),
      history: [],
    };
    const timeline: ExplorationTimelineNode[] = [
      {
        state: runningState,
        moveNotation: null,
        from: null,
        to: null,
        isRecordedGameMove: true,
      },
    ];

    for (const move of this.state.history) {
      const next = applyMoveUnchecked(runningState, move);
      const snapshot: GameState = {
        ...next,
        board: new Map(next.board),
        history: [...next.history],
      };
      timeline.push({
        state: snapshot,
        moveNotation: formatCtlAnMove(move),
        from: move.from,
        to: move.to,
        isRecordedGameMove: true,
      });
      runningState = snapshot;
    }

    return timeline;
  }

  public getInitialPdtl(): string {
    return this.initialPdtl;
  }

  public getEvaluatorInfo(): { backendName: string; weightsVersion: string } {
    return {
      backendName: this.evaluator.backendName,
      weightsVersion: this.evaluator.weightsVersion,
    };
  }

  public getBatchEvaluator(): IBatchEvaluator {
    return this.evaluator;
  }

  public getSearchDepth(): number {
    return this.searchDepth;
  }

  public setSearchDepth(depth: number): void {
    const clamped = clampAlphaBetaDepth(depth);
    if (clamped === this.searchDepth) return;
    this.searchDepth = clamped;
    this.publish();
  }

  public evaluateStateWhiteCp(state: GameState): number {
    return this.evaluator.evaluateSingleSync ? this.evaluator.evaluateSingleSync(state) : 0;
  }

  private buildBoardEvaluation(): BoardEvaluationViewModel {
    const whiteCp = this.currentWhiteEvalCp;
    const blackCp = -whiteCp;
    const lastMoveColor = this.state.lastMove?.piece.color ?? null;
    const hasPrev = this.previousWhiteEvalCp !== null && lastMoveColor !== null;
    const whiteDeltaCp =
      hasPrev && lastMoveColor === 'w' ? whiteCp - this.previousWhiteEvalCp! : null;
    const blackDeltaCp =
      hasPrev && lastMoveColor === 'b' ? blackCp - -this.previousWhiteEvalCp! : null;
    return {
      whiteCp,
      blackCp,
      lastMoveColor,
      whiteDeltaCp,
      blackDeltaCp,
    };
  }

  public async analyzePositionForBothSides(
    state: GameState,
    topN = 5
  ): Promise<ExplorationAnalysis> {
    return analyzeExplorationPosition(
      state,
      this.evaluator,
      topN,
      this.transpositionTable,
      this.searchDepth
    );
  }

  private isSideHuman(color: PieceColor): boolean {
    if (this.gameMode === 'human-human') return true;
    if (this.gameMode === 'human-machine') return color === 'w';
    if (this.gameMode === 'machine-human') return color === 'b';
    return false;
  }

  private hasHuman(): boolean {
    return this.gameMode !== 'machine-machine';
  }

  private isEngineTurn(): boolean {
    return !this.isSideHuman(this.state.turn);
  }

  private getLocalMultiplayerColor(): PieceColor | null {
    if (!this.isRemoteConnected || this.gameMode !== 'human-human') return null;
    if (this.activeNetworkRole === 'host') {
      return this.assignedHostColor ?? this.preferredHostColor;
    }
    if (this.activeNetworkRole === 'guest') {
      return oppositeColor(this.assignedHostColor ?? 'w');
    }
    return null;
  }

  private getMultiplayerState(): MultiplayerRoleState {
    const isEffectiveConnected = this.isRemoteConnected && this.gameMode === 'human-human';
    const role: NetworkPeerRole = isEffectiveConnected
      ? this.activeNetworkRole
      : this.pendingNetworkRole;
    return {
      isRemoteConnected: isEffectiveConnected,
      role,
      preferredHostColor: this.preferredHostColor,
      hostColor: isEffectiveConnected ? this.assignedHostColor : null,
      localColor: this.getLocalMultiplayerColor(),
    };
  }

  private isGuestConnected(): boolean {
    return (
      this.isRemoteConnected &&
      this.gameMode === 'human-human' &&
      this.activeNetworkRole === 'guest'
    );
  }

  private isWaitingForRemotePeer(): boolean {
    const localColor = this.getLocalMultiplayerColor();
    return (
      this.isRemoteConnected &&
      this.gameMode === 'human-human' &&
      localColor !== null &&
      this.state.turn !== localColor &&
      this.matchStatus !== 'finished'
    );
  }

  private getCapabilities() {
    const guestConnected = this.isGuestConnected();
    const engineTurn = this.isEngineTurn();
    const waitingForPeer = this.isWaitingForRemotePeer();
    const hasHuman = this.hasHuman();
    const canSwitchMode = !guestConnected && this.matchStatus !== 'active' && !this.isComputing;
    const canSaveGame = this.matchStatus !== 'active' && !this.isComputing;
    const canLoadGame = !guestConnected && this.matchStatus !== 'active' && !this.isComputing;
    const canEditPosition = !guestConnected && this.matchStatus !== 'active' && !this.isComputing;
    const canSaveToOpeningBook =
      this.matchStatus === 'paused' && !this.isComputing && this.state.history.length > 0;
    const canExploreGame =
      this.matchStatus !== 'active' && !this.isComputing && this.state.history.length > 0;
    const isBoardLocked =
      this.isComputing || this.matchStatus === 'finished' || engineTurn || waitingForPeer;

    return {
      hasHuman,
      isEngineTurn: engineTurn,
      isWaitingForRemotePeer: waitingForPeer,
      isBoardLocked,
      canSwitchMode,
      canSaveGame,
      canLoadGame,
      canEditPosition,
      canSaveToOpeningBook,
      canExploreGame,
    };
  }

  private cancelScheduledEngine(): void {
    this.searchToken += 1;
    if (this.engineTimerId !== null) {
      window.clearTimeout(this.engineTimerId);
      this.engineTimerId = null;
    }
    this.isComputing = false;
  }

  private handleTransportConnected(): void {
    if (this.gameMode !== 'human-human') return;

    if (this.pendingNetworkRole === 'host') {
      this.activeNetworkRole = 'host';
      this.assignedHostColor = this.preferredHostColor;
      this.network.sendRoleAssign(this.preferredHostColor);
      const moves = this.state.history.map(formatCtlAnMove);
      this.network.sendGameSync(this.initialPdtl, moves);
      this.network.sendMatchState(this.matchStatus, this.gameOutcome);
      this.statusMessage = `Connected as Host (${colorLabel(this.preferredHostColor)}). Guest assigned ${colorLabel(oppositeColor(this.preferredHostColor))}.`;
    } else if (this.pendingNetworkRole === 'guest') {
      this.activeNetworkRole = 'guest';
      const localColor = oppositeColor(this.assignedHostColor ?? 'w');
      this.statusMessage = `Connected as Guest (${colorLabel(localColor)}). Waiting for Host game sync...`;
    } else {
      this.activeNetworkRole = 'none';
      this.statusMessage = 'Remote peer connected. Select Host or Guest to assign colors.';
    }
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.errorMessage = null;
    this.publish();
  }

  private handleTransportDisconnected(): void {
    const hadActiveRole = this.activeNetworkRole !== 'none';
    const hadPendingDraw = this.pendingDrawOfferBy !== null;
    this.activeNetworkRole = 'none';
    this.pendingNetworkRole = 'none';
    this.assignedHostColor = null;
    this.pendingDrawOfferBy = null;
    if (hadActiveRole || hadPendingDraw) {
      this.statusMessage = 'Remote peer disconnected. Continuing in standalone local mode.';
      this.errorMessage = null;
      this.publish();
    }
  }

  public setPreferredHostColor(color: PieceColor): void {
    this.preferredHostColor = color;
    if (this.isRemoteConnected && this.activeNetworkRole === 'host') {
      this.assignedHostColor = color;
      this.network.sendRoleAssign(color);
      this.statusMessage = `Updated colors: Host plays ${colorLabel(color)}, Guest plays ${colorLabel(oppositeColor(color))}.`;
    }
    this.publish();
  }

  public prepareNetworkRole(role: NetworkPeerRole, offerHostColor?: PieceColor): void {
    this.pendingNetworkRole = role;
    if (offerHostColor) {
      this.assignedHostColor = offerHostColor;
    }
    if (this.isRemoteConnected && this.gameMode === 'human-human') {
      this.activeNetworkRole = role;
      if (role === 'host') {
        this.assignedHostColor = this.preferredHostColor;
        this.network.sendRoleAssign(this.preferredHostColor);
        const moves = this.state.history.map(formatCtlAnMove);
        this.network.sendGameSync(this.initialPdtl, moves);
        this.network.sendMatchState(this.matchStatus, this.gameOutcome);
      }
    }
    this.publish();
  }

  public setGameMode(nextMode: GameMode): void {
    if (nextMode === this.gameMode) return;
    const caps = this.getCapabilities();
    if (!caps.canSwitchMode) {
      this.errorMessage = this.isGuestConnected()
        ? 'Guest mode follows the Host. Disconnect to change game mode.'
        : 'Pause or finish the game before switching game mode.';
      this.publish();
      return;
    }

    if (nextMode !== 'human-human' && this.isRemoteConnected) {
      this.network.disconnect();
      this.activeNetworkRole = 'none';
      this.pendingNetworkRole = 'none';
      this.assignedHostColor = null;
    }

    this.cancelScheduledEngine();
    this.gameMode = nextMode;
    this.pendingDrawOfferBy = null;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.errorMessage = null;

    if (this.matchStatus !== 'finished') {
      this.matchStatus = 'paused';
      const label =
        nextMode === 'human-human'
          ? 'Human vs Human'
          : nextMode === 'human-machine'
            ? 'Human (White) vs Machine (Black)'
            : nextMode === 'machine-human'
              ? 'Machine (White) vs Human (Black)'
              : 'Machine vs Machine';
      this.statusMessage =
        nextMode === 'machine-machine'
          ? `Mode set to ${label}. Press Start to begin.`
          : `Mode set to ${label}. Paused — make a move or press Resume.`;
    }
    this.publish();
  }

  public pauseGame(broadcast = true): void {
    if (this.matchStatus !== 'active' && !this.isComputing) return;
    this.cancelScheduledEngine();
    this.matchStatus = 'paused';
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.errorMessage = null;
    this.statusMessage =
      this.gameMode === 'machine-machine'
        ? 'Stopped. You can save, load, record to the book, or switch mode.'
        : 'Game paused. Save, load, record to opening book, or move to auto-resume.';
    if (broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMatchState('paused', null);
    }
    this.publish();
  }

  public resumeGame(broadcast = true): void {
    if (this.matchStatus === 'finished') return;
    this.matchStatus = 'active';
    this.errorMessage = null;
    this.statusMessage = this.isEngineTurn()
      ? 'Resumed. Computer is preparing its move...'
      : `Game active · ${colorLabel(this.state.turn)} to move.`;

    if (broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMatchState('active', null);
    }
    this.publish();

    if (this.isEngineTurn()) {
      this.scheduleEngineTurn(ENGINE_START_YIELD_MS);
    }
  }

  public resignGame(explicitColor?: PieceColor): void {
    if (!this.hasHuman() || this.matchStatus === 'finished') return;
    const localColor = this.getLocalMultiplayerColor();
    const resigningColor: PieceColor = localColor ?? explicitColor ?? this.state.turn;
    const winner = oppositeColor(resigningColor);
    const outcome: GameOutcome = {
      reason: 'resignation',
      winner,
      label: `${colorLabel(winner)} wins (${colorLabel(resigningColor)} resigned)`,
    };

    this.cancelScheduledEngine();
    this.pendingDrawOfferBy = null;
    this.matchStatus = 'finished';
    this.gameOutcome = outcome;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.errorMessage = null;
    this.statusMessage = outcome.label;

    if (this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMatchState('finished', outcome);
    }
    this.publish();
  }

  private finishWithAgreedDraw(broadcast: boolean): void {
    const outcome = buildAgreedDrawOutcome();
    this.cancelScheduledEngine();
    this.pendingDrawOfferBy = null;
    this.matchStatus = 'finished';
    this.gameOutcome = outcome;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.errorMessage = null;
    this.statusMessage = outcome.label;

    if (broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMatchState('finished', outcome);
    }
    this.publish();
  }

  public async offerOrAgreeDraw(): Promise<void> {
    if (!this.hasHuman() || this.matchStatus === 'finished' || this.isComputing) return;

    if (this.gameMode === 'human-human') {
      const localColor = this.getLocalMultiplayerColor();
      if (this.isRemoteConnected && localColor !== null) {
        if (this.pendingDrawOfferBy !== null && this.pendingDrawOfferBy !== localColor) {
          this.acceptDrawOffer();
          return;
        }
        if (this.pendingDrawOfferBy === localColor) {
          this.statusMessage = 'Draw offer already sent. Waiting for opponent response...';
          this.publish();
          return;
        }
        this.pendingDrawOfferBy = localColor;
        this.errorMessage = null;
        this.statusMessage = `${colorLabel(localColor)} offered a draw. Waiting for opponent response...`;
        this.network.sendDrawOffer('offer', localColor);
        this.publish();
        return;
      }

      this.finishWithAgreedDraw(false);
      return;
    }

    // Human vs Machine / Machine vs Human: engine evaluates from its own POV
    const engineColor: PieceColor = this.gameMode === 'human-machine' ? 'b' : 'w';
    const tokenBeforeEval = this.searchToken;
    const whiteRelativeScore = this.evaluator.evaluateSingleSync
      ? this.evaluator.evaluateSingleSync(this.state)
      : ((await this.evaluator.evaluateBatch([this.state]))[0] ?? 0);

    if (tokenBeforeEval !== this.searchToken || !this.hasHuman()) return;

    const engineScoreCp = engineColor === 'w' ? whiteRelativeScore : -whiteRelativeScore;
    if (engineScoreCp <= ENGINE_DRAW_ACCEPT_MAX_SCORE_CP) {
      this.finishWithAgreedDraw(false);
    } else {
      this.errorMessage = null;
      this.statusMessage = `Computer (${colorLabel(engineColor)}) declined the draw offer.`;
      this.publish();
    }
  }

  public acceptDrawOffer(): void {
    if (!this.hasHuman() || this.matchStatus === 'finished') return;
    const localColor = this.getLocalMultiplayerColor();
    if (this.isRemoteConnected && this.gameMode === 'human-human' && localColor !== null) {
      if (this.pendingDrawOfferBy === null || this.pendingDrawOfferBy === localColor) return;
      this.network.sendDrawOffer('accept', localColor);
      this.finishWithAgreedDraw(true);
      return;
    }
    if (this.gameMode === 'human-human') {
      this.finishWithAgreedDraw(false);
    }
  }

  public declineDrawOffer(): void {
    if (!this.hasHuman() || this.matchStatus === 'finished' || this.pendingDrawOfferBy === null) {
      return;
    }
    const localColor = this.getLocalMultiplayerColor();
    if (this.isRemoteConnected && this.gameMode === 'human-human' && localColor !== null) {
      if (this.pendingDrawOfferBy === localColor) return;
      this.pendingDrawOfferBy = null;
      this.network.sendDrawOffer('decline', localColor);
      this.errorMessage = null;
      this.statusMessage = `${colorLabel(localColor)} declined the draw offer.`;
      this.publish();
    }
  }

  public newGame(): void {
    if (this.isGuestConnected()) {
      this.errorMessage = 'Guest mode follows the Host. Disconnect to start a new local game.';
      this.publish();
      return;
    }
    const parsed = parsePdtl(INITIAL_CESCACS_PDTL);
    if (!parsed.ok) return;

    this.cancelScheduledEngine();
    this.gameId = generateCescacsAiGameId();
    this.state = parsed.state;
    this.initialPdtl = '';
    this.positionKeys = [computeZobristKey(this.state)];
    this.previousWhiteEvalCp = null;
    this.currentWhiteEvalCp = this.evaluateStateWhiteCp(this.state);
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.pendingDrawOfferBy = null;
    this.candidateMoves = [];
    this.transpositionTable.clear();
    this.historyTable.clear();
    this.gameOutcome = null;
    this.matchStatus = 'paused';
    this.errorMessage = null;
    this.statusMessage =
      this.gameMode === 'machine-machine'
        ? 'New game ready. Press Start to begin.'
        : 'New game ready (Paused). Select a mode or play to begin.';

    if (this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendGameSync('', []);
      this.network.sendMatchState('paused', null);
    }
    this.syncDelayedPromotionIfRequired();
    this.publish();
  }

  private handleIncomingNetworkMessage(msg: NetworkMessageDTO): void {
    // Idempotency guard against duplicate deliveries / reconnect races
    const lastSeq = this.seenSequences.get(msg.senderId) ?? 0;
    if (msg.sequence <= lastSeq) return;
    this.seenSequences.set(msg.senderId, msg.sequence);

    if (msg.type === 'MOVE') {
      this.applyRemoteMove(msg.payload);
    } else if (msg.type === 'PDTL_RESET') {
      this.setupPositionFromText(msg.payload, false);
    } else if (msg.type === 'GAME_SYNC') {
      try {
        const data = JSON.parse(msg.payload) as {
          initialPdtl?: unknown;
          moves?: unknown;
        };
        const initial = typeof data.initialPdtl === 'string' ? data.initialPdtl : '';
        const moves = Array.isArray(data.moves) ? data.moves.map(String) : [];
        this.loadGame(initial, moves, false);
      } catch {
        this.errorMessage = 'Rejected malformed remote game sync payload.';
        this.publish();
      }
    } else if (msg.type === 'ROLE_ASSIGN') {
      try {
        const data = JSON.parse(msg.payload) as { hostColor?: unknown };
        if (data.hostColor === 'w' || data.hostColor === 'b') {
          this.cancelScheduledEngine();
          this.gameMode = 'human-human';
          this.activeNetworkRole = 'guest';
          this.pendingNetworkRole = 'guest';
          this.assignedHostColor = data.hostColor;
          const guestColor = oppositeColor(data.hostColor);
          this.selectedHex = null;
          this.legalMovesForSelection = [];
          this.errorMessage = null;
          this.statusMessage = `Guest mode active · You play ${colorLabel(guestColor)} (Host plays ${colorLabel(data.hostColor)}).`;
          this.publish();
        }
      } catch {
        this.errorMessage = 'Rejected malformed remote role assignment payload.';
        this.publish();
      }
    } else if (msg.type === 'MATCH_STATE') {
      try {
        const data = JSON.parse(msg.payload) as {
          status?: unknown;
          outcome?: GameOutcome | null;
        };
        if (data.status === 'paused' || data.status === 'active' || data.status === 'finished') {
          this.cancelScheduledEngine();
          this.matchStatus = data.status;
          this.gameOutcome = data.status === 'finished' ? (data.outcome ?? this.gameOutcome) : null;
          if (data.status === 'finished') {
            this.pendingDrawOfferBy = null;
          }
          this.selectedHex = null;
          this.legalMovesForSelection = [];
          this.errorMessage = null;
          this.statusMessage =
            data.status === 'finished' && this.gameOutcome
              ? this.gameOutcome.label
              : data.status === 'paused'
                ? 'Game paused (synced from remote peer).'
                : `Game active · ${colorLabel(this.state.turn)} to move.`;
          this.publish();
        }
      } catch {
        this.errorMessage = 'Rejected malformed remote match state payload.';
        this.publish();
      }
    } else if (msg.type === 'DRAW_OFFER') {
      try {
        const data = JSON.parse(msg.payload) as {
          action?: unknown;
          fromColor?: unknown;
        };
        if (
          (data.action === 'offer' || data.action === 'accept' || data.action === 'decline') &&
          (data.fromColor === 'w' || data.fromColor === 'b')
        ) {
          if (this.matchStatus === 'finished') return;
          if (data.action === 'offer') {
            this.pendingDrawOfferBy = data.fromColor;
            this.errorMessage = null;
            this.statusMessage = `${colorLabel(data.fromColor)} offered a draw. Accept or decline?`;
            this.publish();
          } else if (data.action === 'accept') {
            this.finishWithAgreedDraw(false);
          } else if (data.action === 'decline') {
            this.pendingDrawOfferBy = null;
            this.errorMessage = null;
            this.statusMessage = `${colorLabel(data.fromColor)} declined the draw offer.`;
            this.publish();
          }
        }
      } catch {
        this.errorMessage = 'Rejected malformed remote draw offer payload.';
        this.publish();
      }
    }
  }

  private guardLocalHumanMove(): string | null {
    if (this.isComputing) return 'Computer is currently computing the next move.';
    if (this.matchStatus === 'finished') {
      return this.gameOutcome?.label ?? 'Game is finished. Start a new game to play.';
    }
    if (this.isEngineTurn()) {
      return `Wait for the computer (${colorLabel(this.state.turn)}) to move.`;
    }
    if (this.isWaitingForRemotePeer()) {
      const roleLabel = this.activeNetworkRole === 'guest' ? 'Host' : 'remote peer';
      return `Waiting for ${roleLabel} (${colorLabel(this.state.turn)}) to move.`;
    }
    return null;
  }

  public selectHex(coord: HexCoord): void {
    const blocked = this.guardLocalHumanMove();
    if (blocked) {
      this.errorMessage = blocked;
      this.publish();
      return;
    }

    this.errorMessage = null;
    this.pendingPromotion = null;

    if (this.selectedHex) {
      const targetMoves = this.legalMovesForSelection.filter(
        (m) => !m.castling && hexEqual(m.to, coord)
      );
      if (targetMoves.length > 0) {
        const promoMoves = targetMoves.filter((m) => m.promotion !== undefined);
        if (promoMoves.length > 1) {
          this.pendingPromotion = {
            from: targetMoves[0].from,
            to: targetMoves[0].to,
            options: promoMoves.map((m) => m.promotion!),
            isDelayed: Boolean(promoMoves[0].isDelayedPromotion),
          };
          this.statusMessage = 'Select a regainable piece for pawn promotion.';
          this.publish();
          return;
        }
        this.commitLocalMove(targetMoves[0].from, targetMoves[0].to, targetMoves[0].promotion);
        return;
      }

      if (hexEqual(this.selectedHex, coord)) {
        this.selectedHex = null;
        this.legalMovesForSelection = [];
        this.publish();
        return;
      }
    }

    const moves = generateLegalMovesFrom(this.state, coord);
    if (moves.length > 0) {
      this.selectedHex = coord;
      this.legalMovesForSelection = moves;
      const distinctTargets = new Set(moves.map((m) => hexKey(m.to))).size;
      const castlingCount = moves.filter((m) => m.castling).length;
      this.statusMessage =
        castlingCount > 0
          ? `${distinctTargets} targets and ${castlingCount} castling options available from ${hexKey(coord)}.`
          : `${distinctTargets} legal targets available from ${hexKey(coord)}.`;
    } else {
      this.selectedHex = null;
      this.legalMovesForSelection = [];
      this.statusMessage = null;
    }
    this.publish();
  }

  public confirmPromotion(pieceType: PieceType): void {
    const blocked = this.guardLocalHumanMove();
    if (blocked) {
      this.errorMessage = blocked;
      this.publish();
      return;
    }
    if (!this.pendingPromotion) return;
    const { from, to } = this.pendingPromotion;
    this.pendingPromotion = null;
    this.commitLocalMove(from, to, pieceType);
  }

  public submitCastling(castlingCode: string): void {
    const blocked = this.guardLocalHumanMove();
    if (blocked) {
      this.errorMessage = blocked;
      this.publish();
      return;
    }
    const result = validateAndApplyCastling(this.state, castlingCode);
    if (!result.ok) {
      this.errorMessage = result.error;
      this.publish();
      return;
    }
    this.finalizeMove(result.state, result.move, {
      broadcast: this.gameMode === 'human-human',
      isHumanInitiated: true,
    });
  }

  public submitMoveFromText(
    rawMove: string,
    options?: { broadcast?: boolean; source?: 'manual' | 'email' }
  ): void {
    const isEmailInput = options?.source === 'email' && this.gameMode === 'human-human';
    if (isEmailInput) {
      if (this.isComputing || this.matchStatus === 'finished') {
        this.errorMessage =
          this.gameOutcome?.label ?? 'Cannot apply email move right now.';
        this.publish();
        return;
      }
    } else {
      const blocked = this.guardLocalHumanMove();
      if (blocked) {
        this.errorMessage = blocked;
        this.publish();
        return;
      }
    }

    const parsed = parseCtlAnMove(rawMove);
    if (!parsed.ok) {
      this.errorMessage = parsed.error;
      this.publish();
      return;
    }

    const broadcast =
      (options?.broadcast ?? true) && this.gameMode === 'human-human' && !isEmailInput;
    if (parsed.kind === 'CASTLING') {
      const result = validateAndApplyCastling(this.state, parsed.code);
      if (!result.ok) {
        this.errorMessage = result.error;
        this.publish();
        return;
      }
      this.finalizeMove(result.state, result.move, {
        broadcast,
        isHumanInitiated: true,
        sourceLabel: isEmailInput ? 'Email move applied' : undefined,
      });
      return;
    }
    if (parsed.kind === 'DELAYED_PROMOTION') {
      this.commitLocalMove(parsed.hex, parsed.hex, parsed.promotion, broadcast, isEmailInput);
      return;
    }
    this.commitLocalMove(parsed.from, parsed.to, parsed.promotion, broadcast, isEmailInput);
  }

  private commitLocalMove(
    from: HexCoord,
    to: HexCoord,
    promotion?: PieceType,
    broadcast = this.gameMode === 'human-human',
    isEmailInput = false
  ): void {
    const result = validateAndApplyMove(this.state, from, to, { promotion });
    if (!result.ok) {
      this.errorMessage = result.error;
      this.publish();
      return;
    }
    this.finalizeMove(result.state, result.move, {
      broadcast,
      isHumanInitiated: true,
      sourceLabel: isEmailInput ? 'Email move applied' : undefined,
    });
  }

  private finalizeMove(
    nextState: GameState,
    move: Move,
    options: {
      broadcast: boolean;
      isHumanInitiated: boolean;
      isRemote?: boolean;
      sourceLabel?: string;
    }
  ): void {
    this.previousWhiteEvalCp = this.currentWhiteEvalCp;
    this.state = nextState;
    this.currentWhiteEvalCp = this.evaluateStateWhiteCp(this.state);
    this.positionKeys.push(computeZobristKey(this.state));
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.pendingDrawOfferBy = null;
    if (options.isHumanInitiated || options.isRemote) {
      this.candidateMoves = [];
    }
    this.errorMessage = null;

    // Automatic resume when paused on a legal human move (either color to move)
    let autoResumed = false;
    if (this.matchStatus === 'paused' && options.isHumanInitiated) {
      this.matchStatus = 'active';
      autoResumed = true;
    }

    const notation = formatCtlAnMove(move);
    const outcome = detectTerminalOutcome(this.state, this.positionKeys);

    if (options.broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMove(notation);
    }

    if (outcome) {
      this.cancelScheduledEngine();
      this.matchStatus = 'finished';
      this.gameOutcome = outcome;
      this.statusMessage = `${notation} · ${outcome.label}`;
      if (options.broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
        this.network.sendMatchState('finished', outcome);
      }
      this.publish();
      return;
    }

    if (autoResumed && options.broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendMatchState('active', null);
    }

    const prefix = options.sourceLabel
      ? options.sourceLabel
      : options.isRemote
        ? 'Remote move applied'
        : options.isHumanInitiated
          ? 'Played'
          : 'Computer played';
    this.statusMessage = autoResumed ? `${prefix} ${notation} (auto-resumed)` : `${prefix} ${notation}`;

    this.syncDelayedPromotionIfRequired();
    this.publish();

    if (this.matchStatus === 'active' && this.isEngineTurn()) {
      const delay =
        this.gameMode === 'machine-machine' ? MACHINE_MOVE_DELAY_MS : ENGINE_START_YIELD_MS;
      this.scheduleEngineTurn(delay);
    }
  }

  private scheduleEngineTurn(delayMs: number): void {
    this.cancelScheduledEngine();
    if (this.matchStatus !== 'active' || !this.isEngineTurn()) return;
    const token = this.searchToken;
    this.engineTimerId = window.setTimeout(() => {
      this.engineTimerId = null;
      if (token !== this.searchToken || this.matchStatus !== 'active' || !this.isEngineTurn()) {
        return;
      }
      void this.runEngineTurn(token);
    }, delayMs);
  }

  private async runEngineTurn(token: number): Promise<void> {
    if (token !== this.searchToken || this.matchStatus !== 'active' || !this.isEngineTurn()) {
      return;
    }
    const legalMoves = generateAllLegalMoves(this.state);
    if (legalMoves.length === 0) {
      const outcome = detectTerminalOutcome(this.state, this.positionKeys);
      if (outcome) {
        this.matchStatus = 'finished';
        this.gameOutcome = outcome;
        this.statusMessage = outcome.label;
      }
      this.isComputing = false;
      this.publish();
      return;
    }

    this.isComputing = true;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.errorMessage = null;
    this.statusMessage = `Computer (${colorLabel(this.state.turn)}) is thinking (d${this.searchDepth})...`;
    this.publish();

    // Yield briefly so the computing indicator and board lock render immediately
    await new Promise<void>((resolve) => window.setTimeout(resolve, 20));
    if (token !== this.searchToken || this.matchStatus !== 'active') {
      if (token === this.searchToken) {
        this.isComputing = false;
        this.publish();
      }
      return;
    }

    try {
      const budget = computeSearchBudgetsForDepth(this.searchDepth, 'standard');
      const result = await searchAlphaBetaWithQuiescence(this.state, this.evaluator, {
        maxDepth: budget.maxDepth,
        timeBudgetMs: budget.timeBudgetMs,
        maxNodes: budget.maxNodes,
        tt: this.transpositionTable,
        history: this.historyTable,
        positionHistoryKeys: this.positionKeys,
      });

      if (token !== this.searchToken || this.matchStatus !== 'active') {
        if (token === this.searchToken) {
          this.isComputing = false;
          this.publish();
        }
        return;
      }

      this.candidateMoves = result.rankedMoves.slice(0, 5);
      const bestMove = result.rankedMoves[0]?.move ?? legalMoves[0];
      const applied = bestMove.castling
        ? validateAndApplyCastling(this.state, bestMove.castling.code)
        : validateAndApplyMove(this.state, bestMove.from, bestMove.to, {
            promotion: bestMove.promotion,
          });

      this.isComputing = false;
      if (!applied.ok) {
        this.errorMessage = `Engine move rejected: ${applied.error}`;
        this.matchStatus = 'paused';
        this.publish();
        return;
      }

      this.finalizeMove(applied.state, applied.move, {
        broadcast: false,
        isHumanInitiated: false,
      });
    } catch (err) {
      if (token !== this.searchToken) return;
      this.isComputing = false;
      this.matchStatus = 'paused';
      this.errorMessage = err instanceof Error ? err.message : 'Engine search failed.';
      this.publish();
    }
  }

  private syncDelayedPromotionIfRequired(): void {
    const all = generateAllLegalMoves(this.state);
    if (all.length > 0 && all.every((m) => m.isDelayedPromotion)) {
      this.pendingPromotion = {
        from: all[0].from,
        to: all[0].to,
        options: all.map((m) => m.promotion!),
        isDelayed: true,
      };
      this.statusMessage = `Forced promotion required for awaiting pawn at ${hexKey(all[0].to)}.`;
    }
  }

  public setupPositionFromText(pdtlRaw: string, broadcast = true): void {
    if (broadcast && !this.getCapabilities().canEditPosition) {
      this.errorMessage = this.isGuestConnected()
        ? 'Guest mode follows the Host. Disconnect to edit positions.'
        : 'Pause or finish the game before editing the position.';
      this.publish();
      return;
    }

    const parsed = parsePdtl(pdtlRaw);
    if (!parsed.ok) {
      this.errorMessage = parsed.error;
      this.publish();
      return;
    }

    this.cancelScheduledEngine();
    const canonical = serializePdtl(parsed.state);
    this.gameId = generateCescacsAiGameId();
    this.state = parsed.state;
    this.initialPdtl = normalizeInitialPdtl(canonical);
    this.positionKeys = rebuildPositionHistoryKeys(
      this.initialPdtl,
      this.state.history,
      this.state
    );
    this.previousWhiteEvalCp = null;
    this.currentWhiteEvalCp = this.evaluateStateWhiteCp(this.state);
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.pendingDrawOfferBy = null;
    this.candidateMoves = [];
    this.transpositionTable.clear();
    this.historyTable.clear();
    this.errorMessage = null;

    const outcome = detectTerminalOutcome(this.state, this.positionKeys);
    this.gameOutcome = outcome;
    this.matchStatus = outcome ? 'finished' : 'paused';
    this.statusMessage = outcome
      ? outcome.label
      : broadcast
        ? this.initialPdtl === ''
          ? 'Reset to default initial position (Paused).'
          : 'Loaded custom initial position (Paused).'
        : 'Remote PDTL position synchronized (Paused).';

    if (broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendPositionSetup(canonical);
      this.network.sendMatchState(this.matchStatus, this.gameOutcome);
    }
    this.syncDelayedPromotionIfRequired();
    this.publish();
  }

  public loadGame(
    initialPdtlRaw: string,
    moves: readonly string[],
    broadcast = true,
    archivedOutcome: GameOutcome | null = null
  ): void {
    if (broadcast && !this.getCapabilities().canLoadGame) {
      this.errorMessage = this.isGuestConnected()
        ? 'Guest mode follows the Host. Disconnect to load another game.'
        : 'Pause or finish the game before loading a new game.';
      this.publish();
      return;
    }

    const trimmedInitial = initialPdtlRaw.trim();
    const basePdtl = trimmedInitial === '' ? INITIAL_CESCACS_PDTL : trimmedInitial;
    const baseParsed = parsePdtl(basePdtl);
    if (!baseParsed.ok) {
      this.errorMessage = `Invalid initial PDTL in saved game: ${baseParsed.error}`;
      this.publish();
      return;
    }

    let runningState = baseParsed.state;
    let prevRunningState: GameState | null = null;
    const appliedNotations: string[] = [];

    for (let i = 0; i < moves.length; i++) {
      const moveText = moves[i];
      const parsedMove = parseCtlAnMove(moveText);
      if (!parsedMove.ok) {
        this.errorMessage = `Error at move #${i + 1} ("${moveText}"): ${parsedMove.error}`;
        this.publish();
        return;
      }

      const applied =
        parsedMove.kind === 'CASTLING'
          ? validateAndApplyCastling(runningState, parsedMove.code)
          : parsedMove.kind === 'DELAYED_PROMOTION'
            ? validateAndApplyMove(runningState, parsedMove.hex, parsedMove.hex, {
                promotion: parsedMove.promotion,
              })
            : validateAndApplyMove(runningState, parsedMove.from, parsedMove.to, {
                promotion: parsedMove.promotion,
              });

      if (!applied.ok) {
        this.errorMessage = `Illegal move #${i + 1} ("${moveText}"): ${applied.error}`;
        this.publish();
        return;
      }

      prevRunningState = runningState;
      runningState = applied.state;
      appliedNotations.push(formatCtlAnMove(applied.move));
    }

    this.cancelScheduledEngine();
    const normalizedInitial = normalizeInitialPdtl(serializePdtl(baseParsed.state));
    this.gameId = generateCescacsAiGameId();
    this.initialPdtl = normalizedInitial;
    this.state = runningState;
    this.previousWhiteEvalCp = prevRunningState
      ? this.evaluateStateWhiteCp(prevRunningState)
      : null;
    this.currentWhiteEvalCp = this.evaluateStateWhiteCp(this.state);
    this.positionKeys = rebuildPositionHistoryKeys(
      this.initialPdtl,
      this.state.history,
      this.state
    );
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.pendingDrawOfferBy = null;
    this.candidateMoves = [];
    this.transpositionTable.clear();
    this.historyTable.clear();
    this.errorMessage = null;

    const outcome = detectTerminalOutcome(this.state, this.positionKeys) ?? archivedOutcome;
    this.gameOutcome = outcome;
    this.matchStatus = outcome ? 'finished' : 'paused';
    this.statusMessage = outcome
      ? `Loaded finished game (${appliedNotations.length} moves) · ${outcome.label}`
      : broadcast
        ? `Loaded game (${appliedNotations.length} moves${normalizedInitial ? ', custom initial position' : ', default start'}) · Paused.`
        : `Remote game synchronized (${appliedNotations.length} moves) · Paused.`;

    if (broadcast && this.isRemoteConnected && this.gameMode === 'human-human') {
      this.network.sendGameSync(normalizedInitial, appliedNotations);
      this.network.sendMatchState(this.matchStatus, this.gameOutcome);
    }
    this.syncDelayedPromotionIfRequired();
    this.publish();
  }

  public loadGameFromText(rawArchive: string, broadcast = true): void {
    const parsed = parseGameArchive(rawArchive);
    if (!parsed.ok) {
      this.errorMessage = parsed.error;
      this.publish();
      return;
    }
    this.loadGame(
      parsed.initialPdtl,
      parsed.moves,
      broadcast,
      parsed.status === 'finished' ? parsed.outcome : null
    );
  }

  public syncGameToNetwork(): void {
    const moves = this.state.history.map(formatCtlAnMove);
    if (this.activeNetworkRole === 'host') {
      this.network.sendRoleAssign(this.assignedHostColor ?? this.preferredHostColor);
    }
    this.network.sendGameSync(this.initialPdtl, moves);
    this.network.sendMatchState(this.matchStatus, this.gameOutcome);
    this.errorMessage = null;
    this.statusMessage = `Sent full game sync (${moves.length} moves${this.initialPdtl ? ', custom initial position' : ''}) to peer.`;
    this.publish();
  }

  public applyRemoteMove(rawMove: string): void {
    const parsed = parseCtlAnMove(rawMove);
    if (!parsed.ok) {
      this.errorMessage = `Rejected remote move: ${parsed.error}`;
      this.publish();
      return;
    }

    if (parsed.kind === 'CASTLING') {
      const res = validateAndApplyCastling(this.state, parsed.code);
      if (!res.ok) {
        this.errorMessage = `Rejected illegal remote castling: ${res.error}`;
        this.publish();
        return;
      }
      this.finalizeMove(res.state, res.move, {
        broadcast: false,
        isHumanInitiated: false,
        isRemote: true,
      });
      return;
    }

    const result =
      parsed.kind === 'DELAYED_PROMOTION'
        ? validateAndApplyMove(this.state, parsed.hex, parsed.hex, { promotion: parsed.promotion })
        : validateAndApplyMove(this.state, parsed.from, parsed.to, { promotion: parsed.promotion });

    if (!result.ok) {
      this.errorMessage = `Rejected illegal remote move: ${result.error}`;
      this.publish();
      return;
    }

    this.finalizeMove(result.state, result.move, {
      broadcast: false,
      isHumanInitiated: false,
      isRemote: true,
    });
  }

  public async evaluateBestMoves(topN = 5): Promise<void> {
    if (this.isComputing) return;
    const legalMoves = generateAllLegalMoves(this.state);
    if (legalMoves.length === 0) {
      this.candidateMoves = [];
      this.statusMessage = 'No legal moves available to evaluate.';
      this.publish();
      return;
    }

    const token = ++this.searchToken;
    this.isComputing = true;
    this.publish();

    try {
      const budget = computeSearchBudgetsForDepth(this.searchDepth, 'standard');
      const result = await searchAlphaBetaWithQuiescence(this.state, this.evaluator, {
        maxDepth: budget.maxDepth,
        timeBudgetMs: budget.timeBudgetMs,
        maxNodes: budget.maxNodes,
        tt: this.transpositionTable,
        history: this.historyTable,
        positionHistoryKeys: this.positionKeys,
      });

      if (token !== this.searchToken) return;
      this.candidateMoves = result.rankedMoves.slice(0, topN);
      this.errorMessage = null;
      this.statusMessage = `Alpha-Beta d${result.completedDepth} (${result.nodesVisited} nodes, ${result.cutoffs} cutoffs, TT ${result.ttHits} hits, ${result.repetitionDrawsDetected} rep, ${result.quiescenceLeavesTriggered} q-leaves) on ${this.evaluator.backendName} (${this.evaluator.weightsVersion}).`;
      this.isComputing = false;
      this.publish();
    } catch (err) {
      if (token !== this.searchToken) return;
      this.candidateMoves = [];
      this.isComputing = false;
      this.errorMessage = err instanceof Error ? err.message : 'Batch evaluation failed.';
      this.publish();
    }
  }

  private getAvailableCastlings(): AvailableCastlingViewModel[] {
    const all = generateAllLegalMoves(this.state);
    return all
      .filter((m) => m.castling)
      .map((m) => ({ code: m.castling!.code, kind: m.castling!.kind }));
  }

  private publish(): void {
    const caps = this.getCapabilities();
    this.presenter.present({
      state: this.state,
      gameId: this.gameId,
      initialPdtl: this.initialPdtl,
      selectedHex: this.selectedHex,
      legalTargets: this.legalMovesForSelection.filter((m) => !m.castling).map((m) => m.to),
      availableCastlings: this.getAvailableCastlings(),
      pendingPromotion: this.pendingPromotion,
      candidateMoves: this.candidateMoves,
      statusMessage: this.statusMessage,
      errorMessage: this.errorMessage,
      gameMode: this.gameMode,
      matchStatus: this.matchStatus,
      gameOutcome: this.gameOutcome,
      pendingDrawOfferBy: this.pendingDrawOfferBy,
      isComputing: this.isComputing,
      hasHuman: caps.hasHuman,
      isEngineTurn: caps.isEngineTurn,
      isWaitingForRemotePeer: caps.isWaitingForRemotePeer,
      isBoardLocked: caps.isBoardLocked,
      canSwitchMode: caps.canSwitchMode,
      canSaveGame: caps.canSaveGame,
      canLoadGame: caps.canLoadGame,
      canEditPosition: caps.canEditPosition,
      canSaveToOpeningBook: caps.canSaveToOpeningBook,
      canExploreGame: caps.canExploreGame,
      searchDepth: this.searchDepth,
      boardEvaluation: this.buildBoardEvaluation(),
      multiplayer: this.getMultiplayerState(),
    });
  }
}
