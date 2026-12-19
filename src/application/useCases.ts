import { normalizeInitialPdtl, parseGameArchive } from '../core/gameArchive';
import { GameState, INITIAL_CESCACS_PDTL, Move, PieceType } from '../core/gameState';
import { HexCoord, hexEqual, hexKey } from '../core/hexCoords';
import {
  formatCtlAnMove,
  parseCtlAnMove,
  parsePdtl,
  serializePdtl,
} from '../core/notation';
import {
  generateAllLegalMoves,
  generateLegalMovesFrom,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';
import {
  ExplorationAnalysis,
  analyzeExplorationPosition,
} from './explorationService';
import { searchAlphaBetaWithQuiescence } from './alphaBetaSearch';
import { HistoryTable } from './historyTable';
import { TranspositionTable } from './transpositionTable';
import {
  AvailableCastlingViewModel,
  CandidateMoveScore,
  IBatchEvaluator,
  IGamePresenter,
  INetworkTransport,
  NetworkMessageDTO,
  PendingPromotionViewModel,
} from './ports';

export class GameCoordinator {
  private state: GameState;
  private initialPdtl: string;
  private selectedHex: HexCoord | null = null;
  private legalMovesForSelection: Move[] = [];
  private pendingPromotion: PendingPromotionViewModel | null = null;
  private candidateMoves: CandidateMoveScore[] = [];
  private statusMessage: string | null = null;
  private errorMessage: string | null = null;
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
    this.network.subscribe((msg) => this.handleIncomingNetworkMessage(msg));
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

  public async analyzePositionForBothSides(
    state: GameState,
    topN = 5
  ): Promise<ExplorationAnalysis> {
    return analyzeExplorationPosition(state, this.evaluator, topN, this.transpositionTable);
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
    }
  }

  public selectHex(coord: HexCoord): void {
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
    if (!this.pendingPromotion) return;
    const { from, to } = this.pendingPromotion;
    this.pendingPromotion = null;
    this.commitLocalMove(from, to, pieceType);
  }

  public submitCastling(castlingCode: string): void {
    const result = validateAndApplyCastling(this.state, castlingCode);
    if (!result.ok) {
      this.errorMessage = result.error;
      this.publish();
      return;
    }
    this.finalizeMove(result.state, result.move, true);
  }

  public submitMoveFromText(rawMove: string, options?: { broadcast?: boolean }): void {
    const parsed = parseCtlAnMove(rawMove);
    if (!parsed.ok) {
      this.errorMessage = parsed.error;
      this.publish();
      return;
    }
    const broadcast = options?.broadcast ?? true;
    if (parsed.kind === 'CASTLING') {
      const result = validateAndApplyCastling(this.state, parsed.code);
      if (!result.ok) {
        this.errorMessage = result.error;
        this.publish();
        return;
      }
      this.finalizeMove(result.state, result.move, broadcast);
      return;
    }
    if (parsed.kind === 'DELAYED_PROMOTION') {
      this.commitLocalMove(parsed.hex, parsed.hex, parsed.promotion, broadcast);
      return;
    }
    this.commitLocalMove(parsed.from, parsed.to, parsed.promotion, broadcast);
  }

  private commitLocalMove(
    from: HexCoord,
    to: HexCoord,
    promotion?: PieceType,
    broadcast = true
  ): void {
    const result = validateAndApplyMove(this.state, from, to, { promotion });
    if (!result.ok) {
      this.errorMessage = result.error;
      this.publish();
      return;
    }
    this.finalizeMove(result.state, result.move, broadcast);
  }

  private finalizeMove(nextState: GameState, move: Move, broadcast: boolean): void {
    this.state = nextState;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.candidateMoves = [];
    this.errorMessage = null;

    const notation = formatCtlAnMove(move);
    this.statusMessage = broadcast ? `Played ${notation}` : `Remote move applied: ${notation}`;
    if (broadcast) {
      this.network.sendMove(notation);
    }
    this.syncDelayedPromotionIfRequired();
    this.publish();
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
    const parsed = parsePdtl(pdtlRaw);
    if (!parsed.ok) {
      this.errorMessage = parsed.error;
      this.publish();
      return;
    }

    const canonical = serializePdtl(parsed.state);
    this.state = parsed.state;
    this.initialPdtl = normalizeInitialPdtl(canonical);
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.candidateMoves = [];
    this.transpositionTable.clear();
    this.historyTable.clear();
    this.errorMessage = null;
    this.statusMessage = broadcast
      ? this.initialPdtl === ''
        ? 'Reset to default initial position. Ready to play.'
        : 'Loaded custom initial position (PDTL). Ready to play.'
      : 'Remote PDTL position synchronized. Ready to play.';

    if (broadcast) {
      this.network.sendPositionSetup(canonical);
    }
    this.syncDelayedPromotionIfRequired();
    this.publish();
  }

  public loadGame(
    initialPdtlRaw: string,
    moves: readonly string[],
    broadcast = true
  ): void {
    const trimmedInitial = initialPdtlRaw.trim();
    const basePdtl = trimmedInitial === '' ? INITIAL_CESCACS_PDTL : trimmedInitial;
    const baseParsed = parsePdtl(basePdtl);
    if (!baseParsed.ok) {
      this.errorMessage = `Invalid initial PDTL in saved game: ${baseParsed.error}`;
      this.publish();
      return;
    }

    let runningState = baseParsed.state;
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

      runningState = applied.state;
      appliedNotations.push(formatCtlAnMove(applied.move));
    }

    const normalizedInitial = normalizeInitialPdtl(serializePdtl(baseParsed.state));
    this.initialPdtl = normalizedInitial;
    this.state = runningState;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.candidateMoves = [];
    this.transpositionTable.clear();
    this.historyTable.clear();
    this.errorMessage = null;
    this.statusMessage = broadcast
      ? `Loaded game (${appliedNotations.length} moves${normalizedInitial ? ', custom initial position' : ', default start'}). Ready to play.`
      : `Remote game synchronized (${appliedNotations.length} moves). Ready to play.`;

    if (broadcast) {
      this.network.sendGameSync(normalizedInitial, appliedNotations);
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
    this.loadGame(parsed.initialPdtl, parsed.moves, broadcast);
  }

  public syncGameToNetwork(): void {
    const moves = this.state.history.map(formatCtlAnMove);
    this.network.sendGameSync(this.initialPdtl, moves);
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
      this.finalizeMove(res.state, res.move, false);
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

    this.finalizeMove(result.state, result.move, false);
  }

  public async evaluateBestMoves(topN = 5): Promise<void> {
    const legalMoves = generateAllLegalMoves(this.state);
    if (legalMoves.length === 0) {
      this.candidateMoves = [];
      this.statusMessage = 'No legal moves available to evaluate.';
      this.publish();
      return;
    }

    try {
      const result = await searchAlphaBetaWithQuiescence(this.state, this.evaluator, {
        maxDepth: 3,
        timeBudgetMs: 1400,
        tt: this.transpositionTable,
        history: this.historyTable,
      });

      this.candidateMoves = result.rankedMoves.slice(0, topN);
      this.errorMessage = null;
      this.statusMessage = `Alpha-Beta d${result.completedDepth} (${result.nodesVisited} nodes, ${result.cutoffs} cutoffs, TT ${result.ttHits} hits, ${result.quiescenceLeavesTriggered} q-leaves) on ${this.evaluator.backendName} (${this.evaluator.weightsVersion}).`;
      this.publish();
    } catch (err) {
      this.candidateMoves = [];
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
    this.presenter.present({
      state: this.state,
      initialPdtl: this.initialPdtl,
      selectedHex: this.selectedHex,
      legalTargets: this.legalMovesForSelection.filter((m) => !m.castling).map((m) => m.to),
      availableCastlings: this.getAvailableCastlings(),
      pendingPromotion: this.pendingPromotion,
      candidateMoves: this.candidateMoves,
      statusMessage: this.statusMessage,
      errorMessage: this.errorMessage,
    });
  }
}
