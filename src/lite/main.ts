import { CpuReferenceEvaluator } from '../adapters/cpuEvaluatorAdapter';
import { WebRtcLanTransport } from '../adapters/network/webRtcLanTransport';
import {
  DEFAULT_ALPHA_BETA_DEPTH,
  MAX_ALPHA_BETA_DEPTH,
  MIN_ALPHA_BETA_DEPTH,
  clampAlphaBetaDepth,
  computeSearchBudgetsForDepth,
} from '../application/alphaBetaSearch';
import { NetworkMessageDTO, TransportState } from '../application/ports';
import { detectHistoryDrawRule } from '../core/drawRules';
import {
  formatAsciiGame,
  generateCescacsAiGameId,
  normalizeInitialPdtl,
  parseGameArchive,
} from '../core/gameArchive';
import {
  GameOutcome,
  GameState,
  INITIAL_CESCACS_PDTL,
  Move,
  PieceColor,
  PieceType,
  opponentOf,
} from '../core/gameState';
import { HexCoord, hexEqual, hexKey } from '../core/hexCoords';
import { formatCtlAnMove, parseCtlAnMove, parsePdtl, serializePdtl } from '../core/notation';
import {
  findForcedDelayedPromotions,
  findKingHex,
  generateLegalMovesFrom,
  getKingCheckStatus,
  hasAnyLegalMove,
  parseCastlingFlags,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';
import { computeZobristKey } from '../core/zobrist';
import { LiteAiClient, LiteSearchResult } from './aiClient';
import { LiteAudioFx } from './audioFx';
import { LiteLang, PIECE_NAMES_I18N, tr } from './i18n';
import { LiteSvgBoard, PieceDisplayPreference } from './svgBoard';

type LiteGameMode = 'human-human' | 'human-ai-w' | 'human-ai-b';
type LiteTab = 'game' | 'archive' | 'p2p';
type LiteMatchStatus = 'paused' | 'active' | 'finished';

interface TimelineEntry {
  readonly state: GameState;
  readonly moveNotation: string | null;
  readonly from: HexCoord | null;
  readonly to: HexCoord | null;
  readonly zobristKey: bigint;
}

interface PendingPromotion {
  readonly from: HexCoord;
  readonly to: HexCoord;
  readonly options: readonly PieceType[];
  readonly isDelayed: boolean;
}

const STORAGE_LANG_KEY = 'cescacs-lite-lang';
const STORAGE_PIECES_KEY = 'cescacs-lite-pieces';
const STORAGE_COORDS_KEY = 'cescacs-lite-coords';
const STORAGE_SOUND_KEY = 'cescacs-lite-sound';
const STORAGE_CUDA_URL_KEY = 'cescacs-lite-cuda-url';
const STORAGE_DEPTH_KEY = 'cescacs-lite-search-depth';

const SYMBOL_WIDTH_THRESHOLD_PX = 520;

function readStorage(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore restricted storage contexts
  }
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

class CescacsLiteApp {
  private lang: LiteLang = readStorage(STORAGE_LANG_KEY, 'ca') === 'en' ? 'en' : 'ca';
  private piecePref: PieceDisplayPreference = (() => {
    const v = readStorage(STORAGE_PIECES_KEY, 'auto');
    return v === 'symbols' || v === 'letters' ? v : 'auto';
  })();
  private boardContainerWidth = typeof window !== 'undefined' ? window.innerWidth : 900;
  private showCoords = readStorage(STORAGE_COORDS_KEY, '0') === '1';
  private flipped = false;
  private activeTab: LiteTab = 'game';

  private gameId = generateCescacsAiGameId();
  private initialPdtl = '';
  private timeline: TimelineEntry[] = [];
  private cursorPly = 0;

  private mode: LiteGameMode = 'human-human';
  private searchDepth = clampAlphaBetaDepth(
    Number(readStorage(STORAGE_DEPTH_KEY, String(DEFAULT_ALPHA_BETA_DEPTH)))
  );
  private matchStatus: LiteMatchStatus = 'paused';
  private gameOutcome: GameOutcome | null = null;
  private pendingDrawOfferBy: PieceColor | null = null;

  private selectedHex: HexCoord | null = null;
  private legalMovesForSelection: Move[] = [];
  private pendingPromotion: PendingPromotion | null = null;

  private noticeText = '';
  private noticeIsError = false;

  // On-demand suggestions & AI worker
  private readonly aiClient = new LiteAiClient();
  private readonly suggestionCache = new Map<string, LiteSearchResult>();
  private currentSuggestion: LiteSearchResult | null = null;
  private isSuggesting = false;
  private isAiThinking = false;
  private aiToken = 0;
  private suggestToken = 0;

  // Serverless WebRTC P2P
  private readonly rtc = new WebRtcLanTransport();
  private rtcState: TransportState = this.rtc.getState();
  private p2pRole: 'none' | 'host' | 'guest' = 'none';
  private hostColor: PieceColor = 'w';
  private readonly seenSeq = new Map<string, number>();

  private readonly audio = new LiteAudioFx();
  private readonly staticEvaluator = new CpuReferenceEvaluator();
  private readonly staticEvalCache = new Map<string, number>();
  private readonly board: LiteSvgBoard;

  // DOM references
  private readonly statusMetaEl = getEl<HTMLDivElement>('status-meta');
  private readonly evalLineEl = getEl<HTMLDivElement>('eval-line');
  private readonly btnNewGame = getEl<HTMLButtonElement>('btn-new-game');
  private readonly btnPauseResume = getEl<HTMLButtonElement>('btn-pause-resume');
  private readonly btnOfferDraw = getEl<HTMLButtonElement>('btn-offer-draw');
  private readonly btnResign = getEl<HTMLButtonElement>('btn-resign');
  private readonly btnCoords = getEl<HTMLButtonElement>('btn-coords');
  private readonly btnFlip = getEl<HTMLButtonElement>('btn-flip');
  private readonly btnSound = getEl<HTMLButtonElement>('btn-sound');
  private readonly drawBannerEl = getEl<HTMLDivElement>('draw-banner');
  private readonly castlingBarEl = getEl<HTMLDivElement>('castling-bar');
  private readonly noticeBarEl = getEl<HTMLDivElement>('notice-bar');

  private readonly selMode = getEl<HTMLSelectElement>('sel-mode');
  private readonly selSearchDepth = getEl<HTMLSelectElement>('sel-search-depth');
  private readonly rngSearchDepth = getEl<HTMLInputElement>('rng-search-depth');
  private readonly depthHighHintEl = getEl<HTMLParagraphElement>('depth-high-hint');
  private readonly btnViewStart = getEl<HTMLButtonElement>('btn-view-start');
  private readonly btnViewPrev = getEl<HTMLButtonElement>('btn-view-prev');
  private readonly btnViewNext = getEl<HTMLButtonElement>('btn-view-next');
  private readonly btnViewEnd = getEl<HTMLButtonElement>('btn-view-end');
  private readonly viewerPlyCounter = getEl<HTMLSpanElement>('viewer-ply-counter');
  private readonly movesListEl = getEl<HTMLDivElement>('moves-list');

  private readonly btnSuggest = getEl<HTMLButtonElement>('btn-suggest');
  private readonly computeStatusLine = getEl<HTMLSpanElement>('compute-status-line');
  private readonly suggestOutputEl = getEl<HTMLDivElement>('suggest-output');
  private readonly chkCudaBridge = getEl<HTMLInputElement>('chk-cuda-bridge');
  private readonly cudaEndpointRow = getEl<HTMLDivElement>('cuda-endpoint-row');
  private readonly inpCudaEndpoint = getEl<HTMLInputElement>('inp-cuda-endpoint');
  private readonly btnCudaProbe = getEl<HTMLButtonElement>('btn-cuda-probe');

  private readonly inpArchiveFile = getEl<HTMLInputElement>('inp-archive-file');
  private readonly txtArchiveInput = getEl<HTMLTextAreaElement>('txt-archive-input');
  private readonly btnLoadArchiveText = getEl<HTMLButtonElement>('btn-load-archive-text');
  private readonly btnDownloadPgn = getEl<HTMLButtonElement>('btn-download-pgn');
  private readonly btnCopyPgn = getEl<HTMLButtonElement>('btn-copy-pgn');
  private readonly btnCopyPdtl = getEl<HTMLButtonElement>('btn-copy-pdtl');
  private readonly txtCurrentPdtl = getEl<HTMLInputElement>('txt-current-pdtl');

  private readonly p2pStatusLine = getEl<HTMLDivElement>('p2p-status-line');
  private readonly selHostColor = getEl<HTMLSelectElement>('sel-host-color');
  private readonly btnP2pOffer = getEl<HTMLButtonElement>('btn-p2p-offer');
  private readonly btnP2pDisconnect = getEl<HTMLButtonElement>('btn-p2p-disconnect');
  private readonly txtP2pOffer = getEl<HTMLTextAreaElement>('txt-p2p-offer');
  private readonly btnCopyOffer = getEl<HTMLButtonElement>('btn-copy-offer');
  private readonly btnP2pAnswer = getEl<HTMLButtonElement>('btn-p2p-answer');
  private readonly txtP2pAnswer = getEl<HTMLTextAreaElement>('txt-p2p-answer');
  private readonly btnCopyAnswer = getEl<HTMLButtonElement>('btn-copy-answer');
  private readonly btnP2pFinish = getEl<HTMLButtonElement>('btn-p2p-finish');

  private readonly promoModal = getEl<HTMLDivElement>('promo-modal');
  private readonly promoTitle = getEl<HTMLHeadingElement>('promo-title');
  private readonly promoOptionsEl = getEl<HTMLDivElement>('promo-options');
  private readonly btnPromoCancel = getEl<HTMLButtonElement>('btn-promo-cancel');

  constructor() {
    this.audio.enabled = readStorage(STORAGE_SOUND_KEY, '1') !== '0';
    this.inpCudaEndpoint.value = readStorage(STORAGE_CUDA_URL_KEY, 'http://127.0.0.1:8787');

    const boardContainer = getEl<HTMLDivElement>('board-container');
    this.board = new LiteSvgBoard(boardContainer, (coord) => this.handleHexClick(coord));

    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect.width;
        if (w && Math.abs(w - this.boardContainerWidth) > 8) {
          this.boardContainerWidth = w;
          this.renderBoardOnly();
        }
      });
      ro.observe(boardContainer);
    }

    this.bindEvents();
    this.setupNetworkSubscriptions();
    this.resetToInitialPosition(false);

    // Initialize cuda-wasm WebGPU / WebAssembly engine in background
    void this.aiClient.initialize().then(() => {
      this.renderComputeStatus();
    });
  }

  private getCurrentEntry(): TimelineEntry {
    return this.timeline[this.cursorPly] ?? this.timeline[0];
  }

  private getCurrentState(): GameState {
    return this.getCurrentEntry().state;
  }

  private getLatestState(): GameState {
    return this.timeline[this.timeline.length - 1].state;
  }

  private isReviewingHistory(): boolean {
    return this.cursorPly < this.timeline.length - 1;
  }

  private getEffectiveUseSymbols(): boolean {
    if (this.piecePref === 'symbols') return true;
    if (this.piecePref === 'letters') return false;
    return this.boardContainerWidth >= SYMBOL_WIDTH_THRESHOLD_PX;
  }

  private isRemoteConnected(): boolean {
    return this.rtcState.status === 'connected';
  }

  private getLocalP2pColor(): PieceColor | null {
    if (!this.isRemoteConnected() || this.p2pRole === 'none') return null;
    return this.p2pRole === 'host' ? this.hostColor : opponentOf(this.hostColor);
  }

  private getAiColor(): PieceColor | null {
    if (this.isRemoteConnected()) return null;
    if (this.mode === 'human-ai-w') return 'b';
    if (this.mode === 'human-ai-b') return 'w';
    return null;
  }

  private detectTerminalOutcome(state: GameState, positionKeys: readonly bigint[]): GameOutcome | null {
    const anyLegal = hasAnyLegalMove(state);
    if (!anyLegal) {
      const cs = getKingCheckStatus(state, state.turn);
      const winner = opponentOf(state.turn);
      if (cs?.isCheckmate) {
        return {
          reason: 'checkmate',
          winner,
          label: `${tr(this.lang, 'outcomeCheckmate')} — ${winner === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black')} ${tr(this.lang, 'wins')}`,
        };
      }
      return {
        reason: 'stalemate',
        winner,
        label: `${tr(this.lang, 'outcomeStalemate')} — ${winner === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black')} ${tr(this.lang, 'wins')}`,
      };
    }

    const draw = detectHistoryDrawRule(state, positionKeys);
    if (draw && draw.isAutomatic) {
      return {
        reason: draw.reason,
        winner: 'draw',
        label: `${tr(this.lang, 'outcomeDraw')} (1-1)`,
      };
    }
    return null;
  }

  private resetToInitialPosition(broadcast: boolean): void {
    const parsed = parsePdtl(INITIAL_CESCACS_PDTL);
    if (!parsed.ok) return;
    this.aiToken += 1;
    this.suggestToken += 1;
    this.isAiThinking = false;
    this.isSuggesting = false;
    this.gameId = generateCescacsAiGameId();
    this.initialPdtl = '';
    this.timeline = [
      {
        state: parsed.state,
        moveNotation: null,
        from: null,
        to: null,
        zobristKey: computeZobristKey(parsed.state),
      },
    ];
    this.cursorPly = 0;
    this.matchStatus = 'paused';
    this.gameOutcome = null;
    this.pendingDrawOfferBy = null;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingPromotion = null;
    this.currentSuggestion = null;
    this.setNotice('');

    if (broadcast && this.isRemoteConnected() && this.p2pRole === 'host') {
      this.rtc.sendPositionSetup(INITIAL_CESCACS_PDTL);
      this.rtc.sendMatchState(this.matchStatus, null);
    }
    this.renderAll();
  }

  private bindEvents(): void {
    // Top navigation tabs
    document.querySelectorAll<HTMLButtonElement>('.lite-nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab as LiteTab;
        if (tab) {
          this.activeTab = tab;
          this.renderTabs();
        }
      });
    });

    this.btnNewGame.addEventListener('click', () => {
      if (this.isRemoteConnected() && this.p2pRole === 'guest') return;
      this.resetToInitialPosition(true);
    });

    this.btnPauseResume.addEventListener('click', () => {
      if (this.matchStatus === 'finished') return;
      if (this.matchStatus === 'active') {
        this.matchStatus = 'paused';
        this.aiToken += 1;
        this.isAiThinking = false;
      } else {
        this.matchStatus = 'active';
        if (this.isReviewingHistory()) {
          this.cursorPly = this.timeline.length - 1;
        }
        this.maybeTriggerAiTurn();
      }
      if (this.isRemoteConnected()) {
        this.rtc.sendMatchState(this.matchStatus, this.gameOutcome);
      }
      this.renderAll();
    });

    this.btnOfferDraw.addEventListener('click', () => this.handleOfferDraw());
    this.btnResign.addEventListener('click', () => this.handleResign());

    // Language switch
    document.querySelectorAll<HTMLButtonElement>('#seg-lang button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextLang = btn.dataset.lang as LiteLang;
        if (nextLang && nextLang !== this.lang) {
          this.lang = nextLang;
          writeStorage(STORAGE_LANG_KEY, nextLang);
          document.documentElement.lang = nextLang;
          this.renderAll();
        }
      });
    });

    // Piece display preference switch
    document.querySelectorAll<HTMLButtonElement>('#seg-pieces button').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pref = btn.dataset.pieceMode as PieceDisplayPreference;
        if (pref) {
          this.piecePref = pref;
          writeStorage(STORAGE_PIECES_KEY, pref);
          this.renderToolbar();
          this.renderBoardOnly();
        }
      });
    });

    this.btnCoords.addEventListener('click', () => {
      this.showCoords = !this.showCoords;
      writeStorage(STORAGE_COORDS_KEY, this.showCoords ? '1' : '0');
      this.renderToolbar();
      this.renderBoardOnly();
    });

    this.btnFlip.addEventListener('click', () => {
      this.flipped = !this.flipped;
      this.renderBoardOnly();
    });

    this.btnSound.addEventListener('click', () => {
      this.audio.enabled = !this.audio.enabled;
      writeStorage(STORAGE_SOUND_KEY, this.audio.enabled ? '1' : '0');
      this.renderToolbar();
    });

    // Mode & AI Level
    this.selMode.addEventListener('change', () => {
      if (this.isRemoteConnected()) return;
      this.mode = this.selMode.value as LiteGameMode;
      this.aiToken += 1;
      this.isAiThinking = false;
      if (this.matchStatus === 'active') {
        this.maybeTriggerAiTurn();
      }
      this.renderAll();
    });

    const applySearchDepthChange = (rawValue: number) => {
      const next = clampAlphaBetaDepth(rawValue);
      this.searchDepth = next;
      writeStorage(STORAGE_DEPTH_KEY, String(next));
      this.renderStaticLabels();
    };

    this.selSearchDepth.addEventListener('change', () => {
      applySearchDepthChange(Number(this.selSearchDepth.value));
    });

    this.rngSearchDepth.addEventListener('input', () => {
      applySearchDepthChange(Number(this.rngSearchDepth.value));
    });

    // Step-by-step viewer controls (instant, zero search!)
    this.btnViewStart.addEventListener('click', () => this.jumpToPly(0));
    this.btnViewPrev.addEventListener('click', () => this.jumpToPly(this.cursorPly - 1));
    this.btnViewNext.addEventListener('click', () => this.jumpToPly(this.cursorPly + 1));
    this.btnViewEnd.addEventListener('click', () => this.jumpToPly(this.timeline.length - 1));

    window.addEventListener('keydown', (ev) => {
      const tag = (ev.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (ev.key === 'ArrowLeft') {
        ev.preventDefault();
        this.jumpToPly(this.cursorPly - 1);
      } else if (ev.key === 'ArrowRight') {
        ev.preventDefault();
        this.jumpToPly(this.cursorPly + 1);
      }
    });

    // On-demand cuda-wasm Suggest Move
    this.btnSuggest.addEventListener('click', () => void this.handleSuggestMove());

    this.chkCudaBridge.addEventListener('change', () => {
      const enabled = this.chkCudaBridge.checked;
      this.cudaEndpointRow.classList.toggle('lite-hidden', !enabled);
      void this.probeLocalCuda(enabled);
    });

    this.btnCudaProbe.addEventListener('click', () => {
      void this.probeLocalCuda(this.chkCudaBridge.checked);
    });

    // Archive Tab
    this.inpArchiveFile.addEventListener('change', () => {
      const file = this.inpArchiveFile.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = String(reader.result ?? '');
        this.txtArchiveInput.value = text;
        this.loadArchiveOrPdtl(text);
      };
      reader.readAsText(file);
      this.inpArchiveFile.value = '';
    });

    this.btnLoadArchiveText.addEventListener('click', () => {
      this.loadArchiveOrPdtl(this.txtArchiveInput.value);
    });

    this.btnDownloadPgn.addEventListener('click', () => this.downloadAsciiPgn());
    this.btnCopyPgn.addEventListener('click', () => this.copyText(this.buildAsciiPgn(), this.btnCopyPgn));
    this.btnCopyPdtl.addEventListener('click', () =>
      this.copyText(serializePdtl(this.getCurrentState()), this.btnCopyPdtl)
    );

    // P2P WebRTC Tab
    this.selHostColor.addEventListener('change', () => {
      this.hostColor = this.selHostColor.value === 'b' ? 'b' : 'w';
    });

    this.btnP2pOffer.addEventListener('click', async () => {
      try {
        this.p2pRole = 'host';
        this.hostColor = this.selHostColor.value === 'b' ? 'b' : 'w';
        const token = await this.rtc.createOfferToken(this.hostColor);
        this.txtP2pOffer.value = token;
        this.renderP2p();
      } catch (err) {
        this.setNotice(err instanceof Error ? err.message : 'Offer error', true);
        this.renderNotice();
      }
    });

    this.btnP2pAnswer.addEventListener('click', async () => {
      const rawOffer = this.txtP2pOffer.value.trim();
      if (!rawOffer) return;
      try {
        this.p2pRole = 'guest';
        const answer = await this.rtc.acceptOfferAndCreateAnswer(rawOffer);
        this.hostColor = this.rtc.getReceivedOfferHostColor() ?? 'w';
        this.txtP2pAnswer.value = answer;
        this.renderP2p();
      } catch (err) {
        this.setNotice(err instanceof Error ? err.message : 'Invalid offer token', true);
        this.renderNotice();
      }
    });

    this.btnP2pFinish.addEventListener('click', async () => {
      const rawAnswer = this.txtP2pAnswer.value.trim();
      if (!rawAnswer) return;
      try {
        await this.rtc.acceptAnswerToken(rawAnswer);
        this.renderP2p();
      } catch (err) {
        this.setNotice(err instanceof Error ? err.message : 'Invalid answer token', true);
        this.renderNotice();
      }
    });

    this.btnP2pDisconnect.addEventListener('click', () => {
      this.rtc.disconnect();
      this.p2pRole = 'none';
      this.renderAll();
    });

    this.btnCopyOffer.addEventListener('click', () =>
      this.copyText(this.txtP2pOffer.value, this.btnCopyOffer)
    );
    this.btnCopyAnswer.addEventListener('click', () =>
      this.copyText(this.txtP2pAnswer.value, this.btnCopyAnswer)
    );

    // Promotion modal
    this.btnPromoCancel.addEventListener('click', () => {
      if (this.pendingPromotion && !this.pendingPromotion.isDelayed) {
        this.pendingPromotion = null;
        this.renderPromotionModal();
      }
    });
  }

  private setupNetworkSubscriptions(): void {
    this.rtc.subscribeState((nextState) => {
      const wasConnected = this.rtcState.status === 'connected';
      this.rtcState = nextState;
      if (!wasConnected && nextState.status === 'connected') {
        this.mode = 'human-human';
        this.aiToken += 1;
        this.isAiThinking = false;
        if (this.p2pRole === 'host') {
          this.rtc.sendRoleAssign(this.hostColor);
          const moves = this.getLatestState().history.map(formatCtlAnMove);
          this.rtc.sendGameSync(this.initialPdtl, moves);
          this.rtc.sendMatchState(this.matchStatus, this.gameOutcome);
        }
      } else if (wasConnected && nextState.status !== 'connected') {
        this.p2pRole = 'none';
      }
      this.renderAll();
    });

    this.rtc.subscribe((msg: NetworkMessageDTO) => {
      const prevSeq = this.seenSeq.get(msg.senderId) ?? 0;
      if (msg.sequence <= prevSeq) return;
      this.seenSeq.set(msg.senderId, msg.sequence);

      if (msg.type === 'ROLE_ASSIGN') {
        const data = msg.payload as { hostColor?: PieceColor };
        if (data.hostColor === 'w' || data.hostColor === 'b') {
          this.hostColor = data.hostColor;
          this.p2pRole = 'guest';
          this.flipped = this.getLocalP2pColor() === 'b';
        }
        this.renderAll();
        return;
      }

      if (msg.type === 'PDTL_RESET') {
        const data = msg.payload as { pdtl?: string };
        if (data.pdtl) {
          this.applyPdtlPosition(data.pdtl, false);
        }
        return;
      }

      if (msg.type === 'GAME_SYNC') {
        const data = msg.payload as { initialPdtl?: string; moves?: string[] };
        this.replayMoveList(data.initialPdtl ?? '', data.moves ?? [], false);
        return;
      }

      if (msg.type === 'MATCH_STATE') {
        const data = msg.payload as { status?: LiteMatchStatus; outcome?: GameOutcome | null };
        if (data.status) {
          this.matchStatus = data.status;
          this.gameOutcome = data.status === 'finished' ? (data.outcome ?? this.gameOutcome) : null;
        }
        this.renderAll();
        return;
      }

      if (msg.type === 'DRAW_OFFER') {
        const data = msg.payload as { action?: string; fromColor?: PieceColor };
        if (data.action === 'offer' && data.fromColor) {
          this.pendingDrawOfferBy = data.fromColor;
        } else if (data.action === 'accept') {
          this.pendingDrawOfferBy = null;
          this.matchStatus = 'finished';
          this.gameOutcome = {
            reason: 'agreed-draw',
            winner: 'draw',
            label: `${tr(this.lang, 'outcomeAgreedDraw')} (1-1)`,
          };
        } else if (data.action === 'decline') {
          this.pendingDrawOfferBy = null;
        }
        this.renderAll();
        return;
      }

      if (msg.type === 'MOVE') {
        const data = msg.payload as { notation?: string };
        if (data.notation) {
          this.cursorPly = this.timeline.length - 1;
          this.applyCtlAnNotation(data.notation, false);
        }
      }
    });
  }

  private async probeLocalCuda(enabled: boolean): Promise<void> {
    const endpoint = this.inpCudaEndpoint.value.trim() || 'http://127.0.0.1:8787';
    writeStorage(STORAGE_CUDA_URL_KEY, endpoint);
    await this.aiClient.configureCudaBridge(enabled, endpoint);
    this.renderComputeStatus();
  }

  private jumpToPly(target: number): void {
    const clamped = Math.max(0, Math.min(target, this.timeline.length - 1));
    if (clamped === this.cursorPly) return;
    this.cursorPly = clamped;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.syncDelayedPromotionForCurrentState();
    this.suggestToken += 1;
    this.isSuggesting = false;
    const key = serializePdtl(this.getCurrentState());
    this.currentSuggestion = this.suggestionCache.get(key) ?? null;
    this.renderAll();
  }

  private syncDelayedPromotionForCurrentState(): void {
    const forced = findForcedDelayedPromotions(this.getCurrentState());
    if (forced.length > 0) {
      this.pendingPromotion = {
        from: forced[0].from,
        to: forced[0].to,
        options: forced.map((m) => m.promotion!),
        isDelayed: true,
      };
    } else {
      this.pendingPromotion = null;
    }
  }

  private handleHexClick(coord: HexCoord): void {
    if (this.isAiThinking) return;
    if (this.matchStatus === 'finished' && !this.isReviewingHistory()) return;
    if (this.pendingPromotion?.isDelayed) return;

    const state = this.getCurrentState();

    // Enforce turn ownership in P2P or Human vs AI
    const localP2p = this.getLocalP2pColor();
    if (localP2p && (this.isReviewingHistory() || state.turn !== localP2p)) {
      this.setNotice(tr(this.lang, 'notYourTurnRemote'), false);
      this.renderNotice();
      return;
    }
    const aiColor = this.getAiColor();
    if (aiColor && state.turn === aiColor && !this.isReviewingHistory()) {
      return;
    }

    if (this.selectedHex) {
      const matches = this.legalMovesForSelection.filter(
        (m) => !m.castling && hexEqual(m.to, coord)
      );
      if (matches.length > 0) {
        const promos = matches.filter((m) => m.promotion !== undefined);
        if (promos.length > 1) {
          this.pendingPromotion = {
            from: matches[0].from,
            to: matches[0].to,
            options: promos.map((m) => m.promotion!),
            isDelayed: false,
          };
          this.renderPromotionModal();
          return;
        }
        this.commitValidatedMove(matches[0].from, matches[0].to, {
          promotion: matches[0].promotion,
        }, true);
        return;
      }

      if (hexEqual(this.selectedHex, coord)) {
        this.selectedHex = null;
        this.legalMovesForSelection = [];
        this.renderBoardOnly();
        return;
      }
    }

    const legal = generateLegalMovesFrom(state, coord);
    if (legal.length > 0) {
      this.selectedHex = coord;
      this.legalMovesForSelection = legal;
    } else {
      this.selectedHex = null;
      this.legalMovesForSelection = [];
    }
    this.renderBoardOnly();
  }

  private commitValidatedMove(
    from: HexCoord,
    to: HexCoord,
    opts: { promotion?: PieceType; castlingCode?: string },
    broadcast: boolean
  ): boolean {
    const state = this.getCurrentState();
    const res = opts.castlingCode
      ? validateAndApplyCastling(state, opts.castlingCode)
      : validateAndApplyMove(state, from, to, { promotion: opts.promotion });

    if (!res.ok) {
      this.setNotice(res.error, true);
      this.renderNotice();
      return false;
    }

    this.applyCommittedState(res.state, res.move, broadcast);
    return true;
  }

  private applyCtlAnNotation(raw: string, broadcast: boolean): boolean {
    const parsed = parseCtlAnMove(raw);
    if (!parsed.ok) {
      this.setNotice(parsed.error, true);
      this.renderNotice();
      return false;
    }
    if (parsed.kind === 'CASTLING') {
      return this.commitValidatedMove({ q: 0, line: 0 }, { q: 0, line: 0 }, { castlingCode: parsed.code }, broadcast);
    }
    if (parsed.kind === 'DELAYED_PROMOTION') {
      return this.commitValidatedMove(parsed.hex, parsed.hex, { promotion: parsed.promotion }, broadcast);
    }
    return this.commitValidatedMove(parsed.from, parsed.to, { promotion: parsed.promotion }, broadcast);
  }

  private applyCommittedState(nextState: GameState, move: Move, broadcast: boolean): void {
    const wasReviewing = this.isReviewingHistory();
    const branchedFrom = this.cursorPly;
    const prefix = this.timeline.slice(0, this.cursorPly + 1);
    const notation = formatCtlAnMove(move);
    const nextEntry: TimelineEntry = {
      state: nextState,
      moveNotation: notation,
      from: move.from,
      to: move.to,
      zobristKey: computeZobristKey(nextState),
    };

    this.timeline = [...prefix, nextEntry];
    this.cursorPly = this.timeline.length - 1;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.pendingDrawOfferBy = null;
    this.suggestToken += 1;
    this.isSuggesting = false;
    this.currentSuggestion = this.suggestionCache.get(serializePdtl(nextState)) ?? null;

    const keys = this.timeline.map((e) => e.zobristKey);
    const outcome = this.detectTerminalOutcome(nextState, keys);
    if (outcome) {
      this.matchStatus = 'finished';
      this.gameOutcome = outcome;
    } else {
      this.gameOutcome = null;
      this.matchStatus = 'active';
    }

    this.syncDelayedPromotionForCurrentState();

    // Subtle audio feedback
    const checkStatus = getKingCheckStatus(nextState, nextState.turn);
    if (checkStatus?.isCheckmate) {
      this.audio.playCheckmate();
    } else if (checkStatus) {
      this.audio.playCheck();
    } else if (move.captured) {
      this.audio.playCapture();
    } else {
      this.audio.playMove();
    }

    if (wasReviewing) {
      this.setNotice(`${tr(this.lang, 'branchedFromPly')} ${branchedFrom}: ${notation}`, false);
    } else {
      this.setNotice('', false);
    }

    if (broadcast && this.isRemoteConnected()) {
      this.rtc.sendMove(notation);
      if (outcome) {
        this.rtc.sendMatchState('finished', outcome);
      }
    }

    this.renderAll();

    if (this.matchStatus === 'active') {
      this.maybeTriggerAiTurn();
    }
  }

  private maybeTriggerAiTurn(): void {
    const aiColor = this.getAiColor();
    if (!aiColor || this.matchStatus !== 'active' || this.isReviewingHistory()) return;
    const state = this.getCurrentState();
    if (state.turn !== aiColor) return;

    const token = ++this.aiToken;
    this.isAiThinking = true;
    this.renderStatusBar();

    const budget = computeSearchBudgetsForDepth(this.searchDepth, 'standard');
    const pdtl = serializePdtl(state);

    void this.aiClient
      .search(pdtl, {
        maxDepth: budget.maxDepth,
        timeBudgetMs: budget.timeBudgetMs,
        maxNodes: budget.maxNodes,
        topN: 3,
      })
      .then((res) => {
        if (token !== this.aiToken || this.matchStatus !== 'active') return;
        this.isAiThinking = false;
        const best = res.candidates[0];
        if (!best) {
          this.renderAll();
          return;
        }
        this.applyCtlAnNotation(best.notation, false);
      })
      .catch((err) => {
        if (token !== this.aiToken) return;
        this.isAiThinking = false;
        this.setNotice(err instanceof Error ? err.message : 'AI error', true);
        this.renderAll();
      });
  }

  private async handleSuggestMove(): Promise<void> {
    const state = this.getCurrentState();
    const checkStatus = getKingCheckStatus(state, state.turn);
    if (checkStatus?.isCheckmate || this.isSuggesting) return;

    const pdtl = serializePdtl(state);
    const cacheKey = `${pdtl}|d${this.searchDepth}`;
    const cached = this.suggestionCache.get(cacheKey);
    if (cached) {
      this.currentSuggestion = cached;
      this.renderBoardOnly();
      this.renderSuggestPanel();
      return;
    }

    const token = ++this.suggestToken;
    this.isSuggesting = true;
    this.renderSuggestPanel();

    try {
      const budget = computeSearchBudgetsForDepth(this.searchDepth, 'standard');
      const result = await this.aiClient.search(pdtl, {
        maxDepth: budget.maxDepth,
        timeBudgetMs: budget.timeBudgetMs,
        maxNodes: budget.maxNodes,
        topN: 4,
      });
      this.suggestionCache.set(cacheKey, result);
      if (token !== this.suggestToken) return;
      this.isSuggesting = false;
      this.currentSuggestion = result;
      this.renderBoardOnly();
      this.renderSuggestPanel();
      this.renderComputeStatus();
    } catch (err) {
      if (token !== this.suggestToken) return;
      this.isSuggesting = false;
      this.setNotice(err instanceof Error ? err.message : 'Suggestion failed', true);
      this.renderAll();
    }
  }

  private handleOfferDraw(): void {
    if (this.matchStatus === 'finished') return;
    const state = this.getLatestState();
    if (this.isRemoteConnected()) {
      const local = this.getLocalP2pColor();
      if (!local) return;
      if (this.pendingDrawOfferBy && this.pendingDrawOfferBy !== local) {
        this.pendingDrawOfferBy = null;
        this.matchStatus = 'finished';
        this.gameOutcome = {
          reason: 'agreed-draw',
          winner: 'draw',
          label: `${tr(this.lang, 'outcomeAgreedDraw')} (1-1)`,
        };
        this.rtc.sendDrawOffer('accept', local);
        this.rtc.sendMatchState('finished', this.gameOutcome);
      } else {
        this.pendingDrawOfferBy = local;
        this.rtc.sendDrawOffer('offer', local);
      }
      this.renderAll();
      return;
    }

    // Local human-human or human-AI agreed draw
    this.matchStatus = 'finished';
    this.aiToken += 1;
    this.isAiThinking = false;
    this.gameOutcome = {
      reason: 'agreed-draw',
      winner: 'draw',
      label: `${tr(this.lang, 'outcomeAgreedDraw')} (1-1)`,
    };
    void state;
    this.renderAll();
  }

  private handleResign(): void {
    if (this.matchStatus === 'finished') return;
    const state = this.getLatestState();
    const resigningColor = this.getLocalP2pColor() ?? state.turn;
    const winner = opponentOf(resigningColor);
    this.aiToken += 1;
    this.isAiThinking = false;
    this.matchStatus = 'finished';
    this.pendingDrawOfferBy = null;
    this.gameOutcome = {
      reason: 'resignation',
      winner,
      label: `${tr(this.lang, 'outcomeResignation')} — ${winner === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black')} ${tr(this.lang, 'wins')}`,
    };
    if (this.isRemoteConnected()) {
      this.rtc.sendMatchState('finished', this.gameOutcome);
    }
    this.renderAll();
  }

  private applyPdtlPosition(rawPdtl: string, broadcast: boolean): boolean {
    const parsed = parsePdtl(rawPdtl);
    if (!parsed.ok) {
      this.setNotice(parsed.error, true);
      this.renderNotice();
      return false;
    }
    this.aiToken += 1;
    this.suggestToken += 1;
    this.isAiThinking = false;
    this.isSuggesting = false;
    this.gameId = generateCescacsAiGameId();
    this.initialPdtl = normalizeInitialPdtl(serializePdtl(parsed.state));
    this.timeline = [
      {
        state: parsed.state,
        moveNotation: null,
        from: null,
        to: null,
        zobristKey: computeZobristKey(parsed.state),
      },
    ];
    this.cursorPly = 0;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.currentSuggestion = null;
    this.pendingDrawOfferBy = null;
    const outcome = this.detectTerminalOutcome(parsed.state, [this.timeline[0].zobristKey]);
    this.gameOutcome = outcome;
    this.matchStatus = outcome ? 'finished' : 'paused';
    this.syncDelayedPromotionForCurrentState();
    this.setNotice(tr(this.lang, 'loadedPdtlMsg'), false);

    if (broadcast && this.isRemoteConnected() && this.p2pRole === 'host') {
      this.rtc.sendPositionSetup(serializePdtl(parsed.state));
      this.rtc.sendMatchState(this.matchStatus, this.gameOutcome);
    }
    this.renderAll();
    return true;
  }

  private replayMoveList(
    rawInitialPdtl: string,
    moves: readonly string[],
    broadcast: boolean,
    explicitOutcome?: GameOutcome | null,
    explicitId?: string
  ): boolean {
    const normInit = normalizeInitialPdtl(rawInitialPdtl);
    const startPdtl = normInit || INITIAL_CESCACS_PDTL;
    const parsedInit = parsePdtl(startPdtl);
    if (!parsedInit.ok) {
      this.setNotice(parsedInit.error, true);
      this.renderNotice();
      return false;
    }

    const built: TimelineEntry[] = [
      {
        state: parsedInit.state,
        moveNotation: null,
        from: null,
        to: null,
        zobristKey: computeZobristKey(parsedInit.state),
      },
    ];

    let cur = parsedInit.state;
    for (const rawMove of moves) {
      const m = parseCtlAnMove(rawMove);
      if (!m.ok) {
        this.setNotice(`${rawMove}: ${m.error}`, true);
        this.renderNotice();
        return false;
      }
      const res =
        m.kind === 'CASTLING'
          ? validateAndApplyCastling(cur, m.code)
          : m.kind === 'DELAYED_PROMOTION'
            ? validateAndApplyMove(cur, m.hex, m.hex, { promotion: m.promotion })
            : validateAndApplyMove(cur, m.from, m.to, { promotion: m.promotion });
      if (!res.ok) {
        this.setNotice(`${rawMove}: ${res.error}`, true);
        this.renderNotice();
        return false;
      }
      cur = res.state;
      built.push({
        state: cur,
        moveNotation: formatCtlAnMove(res.move),
        from: res.move.from,
        to: res.move.to,
        zobristKey: computeZobristKey(cur),
      });
    }

    this.aiToken += 1;
    this.suggestToken += 1;
    this.isAiThinking = false;
    this.isSuggesting = false;
    this.gameId = explicitId || generateCescacsAiGameId();
    this.initialPdtl = normInit;
    this.timeline = built;
    this.cursorPly = built.length - 1;
    this.selectedHex = null;
    this.legalMovesForSelection = [];
    this.currentSuggestion = null;
    this.pendingDrawOfferBy = null;

    const detected = this.detectTerminalOutcome(cur, built.map((e) => e.zobristKey));
    this.gameOutcome = detected ?? explicitOutcome ?? null;
    this.matchStatus = this.gameOutcome ? 'finished' : 'paused';
    this.syncDelayedPromotionForCurrentState();
    this.setNotice(`${tr(this.lang, 'loadedGameMsg')} (${moves.length})`, false);

    if (broadcast && this.isRemoteConnected() && this.p2pRole === 'host') {
      this.rtc.sendGameSync(this.initialPdtl, moves);
      this.rtc.sendMatchState(this.matchStatus, this.gameOutcome);
    }

    this.activeTab = 'game';
    this.renderAll();
    return true;
  }

  private loadArchiveOrPdtl(rawText: string): void {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    // 1. Try direct PDTL first if it starts with /
    if (trimmed.startsWith('/')) {
      this.applyPdtlPosition(trimmed, true);
      return;
    }

    // 2. Try CTL-PGN / JSON archive parser
    const parsed = parseGameArchive(trimmed);
    if (!parsed.ok) {
      this.setNotice(`${tr(this.lang, 'invalidArchiveMsg')} ${parsed.error}`, true);
      this.renderNotice();
      return;
    }
    this.replayMoveList(
      parsed.initialPdtl,
      parsed.moves,
      true,
      parsed.outcome,
      parsed.tags?.Id?.[0]
    );
  }

  private buildAsciiPgn(): string {
    const latest = this.getLatestState();
    return formatAsciiGame(latest, this.initialPdtl, {
      id: this.gameId,
      status: this.matchStatus === 'finished' ? 'finished' : 'in-progress',
      outcome: this.matchStatus === 'finished' ? this.gameOutcome : null,
      whitePlayer: this.mode === 'human-ai-b' ? 'Cescacs-AI' : 'Human',
      blackPlayer: this.mode === 'human-ai-w' ? 'Cescacs-AI' : 'Human',
      includePdtlEnd: true,
    });
  }

  private downloadAsciiPgn(): void {
    const content = this.buildAsciiPgn();
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${this.gameId}.ctl-pgn`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  private copyText(text: string, btn: HTMLButtonElement): void {
    if (!text) return;
    const prev = btn.textContent;
    void navigator.clipboard?.writeText(text).then(() => {
      btn.textContent = tr(this.lang, 'copied');
      window.setTimeout(() => {
        btn.textContent = prev;
      }, 1400);
    });
  }

  private setNotice(text: string, isError = false): void {
    this.noticeText = text;
    this.noticeIsError = isError;
  }

  // ==================== RENDERING ====================

  private renderAll(): void {
    this.renderStaticLabels();
    this.renderTabs();
    this.renderStatusBar();
    this.renderToolbar();
    this.renderDrawBanner();
    this.renderBoardOnly();
    this.renderCastlingBar();
    this.renderNotice();
    this.renderViewer();
    this.renderSuggestPanel();
    this.renderComputeStatus();
    this.renderArchive();
    this.renderP2p();
    this.renderPromotionModal();
  }

  private renderStaticLabels(): void {
    getEl<HTMLSpanElement>('lite-brand').textContent = tr(this.lang, 'appTitle');
    document.querySelectorAll<HTMLButtonElement>('.lite-nav-btn').forEach((btn) => {
      const tab = btn.dataset.tab as LiteTab;
      if (tab === 'game') btn.textContent = tr(this.lang, 'navGame');
      if (tab === 'archive') btn.textContent = tr(this.lang, 'navArchive');
      if (tab === 'p2p') btn.textContent = tr(this.lang, 'navP2p');
    });
    this.btnNewGame.textContent = tr(this.lang, 'newGame');
    this.btnNewGame.disabled = this.isRemoteConnected() && this.p2pRole === 'guest';

    getEl<HTMLLabelElement>('lbl-mode').textContent = tr(this.lang, 'modeLabel');
    this.selMode.options[0].textContent = tr(this.lang, 'modeHH');
    this.selMode.options[1].textContent = tr(this.lang, 'modeHAiW');
    this.selMode.options[2].textContent = tr(this.lang, 'modeHAiB');
    this.selMode.value = this.mode;
    this.selMode.disabled = this.isRemoteConnected();

    getEl<HTMLLabelElement>('lbl-search-depth').textContent = tr(this.lang, 'searchDepthLabel');
    const defTag = tr(this.lang, 'searchDepthDefaultTag');
    for (let d = MIN_ALPHA_BETA_DEPTH; d <= MAX_ALPHA_BETA_DEPTH; d++) {
      const opt = this.selSearchDepth.options[d - MIN_ALPHA_BETA_DEPTH];
      if (opt) {
        opt.textContent = d === DEFAULT_ALPHA_BETA_DEPTH ? `d${d} (${defTag})` : `d${d}`;
      }
    }
    this.selSearchDepth.value = String(this.searchDepth);
    this.rngSearchDepth.value = String(this.searchDepth);
    this.depthHighHintEl.textContent = tr(this.lang, 'searchDepthHighHint');
    this.depthHighHintEl.classList.toggle('lite-hidden', this.searchDepth < 7);

    getEl<HTMLHeadingElement>('lbl-viewer-title').textContent = tr(this.lang, 'viewerTitle');
    this.btnViewStart.title = tr(this.lang, 'viewerStart');
    this.btnViewPrev.title = `${tr(this.lang, 'viewerPrev')} (←)`;
    this.btnViewNext.title = `${tr(this.lang, 'viewerNext')} (→)`;
    this.btnViewEnd.title = tr(this.lang, 'viewerEnd');

    getEl<HTMLSpanElement>('lbl-cuda-bridge').textContent = tr(this.lang, 'cudaBridgeToggle');
    this.btnCudaProbe.textContent = tr(this.lang, 'cudaBridgeConnect');
    this.inpCudaEndpoint.placeholder = tr(this.lang, 'cudaBridgePlaceholder');

    getEl<HTMLHeadingElement>('lbl-archive-title').textContent = tr(this.lang, 'archiveTitle');
    getEl<HTMLSpanElement>('lbl-open-file').textContent = tr(this.lang, 'archiveLoadFile');
    getEl<HTMLLabelElement>('lbl-paste-archive').textContent = tr(this.lang, 'archivePasteLabel');
    this.btnLoadArchiveText.textContent = tr(this.lang, 'archiveLoadText');
    this.btnDownloadPgn.textContent = tr(this.lang, 'archiveDownloadPgn');
    this.btnCopyPgn.textContent = tr(this.lang, 'archiveCopyPgn');
    this.btnCopyPdtl.textContent = tr(this.lang, 'archiveCopyPdtl');
    getEl<HTMLLabelElement>('lbl-current-pdtl').textContent = tr(this.lang, 'currentPdtlLabel');

    getEl<HTMLHeadingElement>('lbl-p2p-title').textContent = tr(this.lang, 'p2pTitle');
    getEl<HTMLParagraphElement>('lbl-p2p-intro').textContent = tr(this.lang, 'p2pIntro');
    getEl<HTMLLabelElement>('lbl-host-color').textContent = tr(this.lang, 'p2pHostColor');
    this.selHostColor.options[0].textContent = tr(this.lang, 'white');
    this.selHostColor.options[1].textContent = tr(this.lang, 'black');
    this.btnP2pOffer.textContent = tr(this.lang, 'p2pCreateOffer');
    this.btnP2pDisconnect.textContent = tr(this.lang, 'p2pDisconnect');
    getEl<HTMLLabelElement>('lbl-p2p-offer').textContent = tr(this.lang, 'p2pOfferLabel');
    this.btnCopyOffer.textContent = tr(this.lang, 'p2pCopyToken');
    this.btnP2pAnswer.textContent = tr(this.lang, 'p2pCreateAnswer');
    getEl<HTMLLabelElement>('lbl-p2p-answer').textContent = tr(this.lang, 'p2pAnswerLabel');
    this.btnCopyAnswer.textContent = tr(this.lang, 'p2pCopyToken');
    this.btnP2pFinish.textContent = tr(this.lang, 'p2pConnectFinish');
    this.btnPromoCancel.textContent = tr(this.lang, 'promoCancel');
  }

  private renderTabs(): void {
    document.querySelectorAll<HTMLButtonElement>('.lite-nav-btn').forEach((btn) => {
      if (btn.dataset.tab === this.activeTab) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });
    getEl('panel-game').classList.toggle('lite-hidden', this.activeTab !== 'game');
    getEl('panel-archive').classList.toggle('lite-hidden', this.activeTab !== 'archive');
    getEl('panel-p2p').classList.toggle('lite-hidden', this.activeTab !== 'p2p');
  }

  private renderStatusBar(): void {
    const state = this.getCurrentState();
    const checkStatus = getKingCheckStatus(state, state.turn);
    const turnStr = state.turn === 'w' ? tr(this.lang, 'whiteToMove') : tr(this.lang, 'blackToMove');
    const primaryLabel =
      !this.isReviewingHistory() && this.gameOutcome ? this.gameOutcome.label : turnStr;

    const statusClass =
      this.matchStatus === 'active'
        ? this.isAiThinking
          ? 'lite-status-paused'
          : 'lite-status-active'
        : this.matchStatus === 'paused'
          ? 'lite-status-paused'
          : '';
    const statusText = this.isAiThinking
      ? tr(this.lang, 'statusThinking')
      : this.matchStatus === 'active'
        ? tr(this.lang, 'statusActive')
        : this.matchStatus === 'finished'
          ? tr(this.lang, 'statusFinished')
          : tr(this.lang, 'statusPaused');

    const checkTooltip = checkStatus
      ? checkStatus.symbol === '#'
        ? tr(this.lang, 'checkmateLabel')
        : checkStatus.symbol === '++'
          ? tr(this.lang, 'doubleCheckLabel')
          : checkStatus.symbol === '+^'
            ? tr(this.lang, 'adjoiningCheckLabel')
            : tr(this.lang, 'distantCheckLabel')
      : '';

    this.statusMetaEl.innerHTML = '';
    const addSpan = (text: string, cls?: string, title?: string) => {
      const s = document.createElement('span');
      s.textContent = text;
      if (cls) s.className = cls;
      if (title) s.title = title;
      this.statusMetaEl.appendChild(s);
    };
    const addSep = () => {
      const s = document.createElement('span');
      s.textContent = '·';
      s.setAttribute('aria-hidden', 'true');
      this.statusMetaEl.appendChild(s);
    };

    addSpan(primaryLabel, 'lite-status-turn');
    addSep();
    addSpan(`${tr(this.lang, 'moveLabel')} ${state.moveNumber}`);
    addSep();
    addSpan(statusText, statusClass);

    if (checkStatus) {
      addSep();
      addSpan(checkStatus.symbol, 'lite-status-check', checkTooltip);
    }

    this.renderBoardEvaluationLine();

    this.btnPauseResume.textContent =
      this.matchStatus === 'active' ? tr(this.lang, 'pause') : tr(this.lang, 'resume');
    this.btnPauseResume.disabled = this.matchStatus === 'finished';

    this.btnOfferDraw.textContent = tr(this.lang, 'offerDraw');
    this.btnOfferDraw.disabled = this.matchStatus === 'finished';

    this.btnResign.textContent = tr(this.lang, 'resign');
    this.btnResign.disabled = this.matchStatus === 'finished';
  }

  private getCachedStaticWhiteCp(state: GameState): number {
    const key = serializePdtl(state);
    const cached = this.staticEvalCache.get(key);
    if (cached !== undefined) return cached;
    const score = this.staticEvaluator.evaluateSingle(state);
    this.staticEvalCache.set(key, score);
    return score;
  }

  private renderBoardEvaluationLine(): void {
    const currEntry = this.getCurrentEntry();
    const prevEntry = this.cursorPly > 0 ? this.timeline[this.cursorPly - 1] ?? null : null;
    const whiteCp = this.getCachedStaticWhiteCp(currEntry.state);
    const blackCp = -whiteCp;
    const lastMoveColor = currEntry.state.lastMove?.piece.color ?? null;
    const prevWhiteCp = prevEntry ? this.getCachedStaticWhiteCp(prevEntry.state) : null;
    const hasPrev = prevWhiteCp !== null && lastMoveColor !== null;

    const whiteDelta = hasPrev && lastMoveColor === 'w' ? whiteCp - prevWhiteCp : null;
    const blackDelta = hasPrev && lastMoveColor === 'b' ? blackCp - -prevWhiteCp : null;

    const formatCp = (v: number) => `${v > 0 ? `+${v}` : v} cp`;
    const appendSide = (sideLabel: string, cp: number, delta: number | null) => {
      const wrap = document.createElement('span');
      wrap.append(document.createTextNode(`${sideLabel} `));
      const valEl = document.createElement('span');
      valEl.className = 'lite-eval-val';
      valEl.textContent = formatCp(cp);
      wrap.appendChild(valEl);

      if (delta !== null) {
        const dEl = document.createElement('span');
        dEl.className =
          delta > 0
            ? 'lite-eval-delta-pos'
            : delta < 0
              ? 'lite-eval-delta-neg'
              : 'lite-eval-delta-zero';
        dEl.textContent = `(Δ${delta > 0 ? `+${delta}` : delta})`;
        wrap.appendChild(dEl);
      }
      this.evalLineEl.appendChild(wrap);
    };

    const appendSep = () => {
      const sep = document.createElement('span');
      sep.textContent = '·';
      sep.setAttribute('aria-hidden', 'true');
      this.evalLineEl.appendChild(sep);
    };

    this.evalLineEl.innerHTML = '';
    const titleEl = document.createElement('span');
    titleEl.textContent = tr(this.lang, 'evalShortLabel');
    this.evalLineEl.appendChild(titleEl);
    appendSep();
    appendSide(tr(this.lang, 'white'), whiteCp, whiteDelta);
    appendSep();
    appendSide(tr(this.lang, 'black'), blackCp, blackDelta);
  }

  private renderToolbar(): void {
    document.querySelectorAll<HTMLButtonElement>('#seg-lang button').forEach((btn) => {
      btn.setAttribute('aria-pressed', String(btn.dataset.lang === this.lang));
    });

    document.querySelectorAll<HTMLButtonElement>('#seg-pieces button').forEach((btn) => {
      const mode = btn.dataset.pieceMode as PieceDisplayPreference;
      if (mode === 'auto') btn.textContent = tr(this.lang, 'piecesAuto');
      if (mode === 'symbols') btn.textContent = tr(this.lang, 'piecesSymbols');
      if (mode === 'letters') btn.textContent = tr(this.lang, 'piecesLetters');
      btn.setAttribute('aria-pressed', String(mode === this.piecePref));
    });

    this.btnCoords.textContent = tr(this.lang, 'coordsToggle');
    this.btnCoords.classList.toggle('lite-btn-active', this.showCoords);
    this.btnFlip.textContent = tr(this.lang, 'flipBoard');
    this.btnFlip.classList.toggle('lite-btn-active', this.flipped);
    this.btnSound.textContent = this.audio.enabled
      ? tr(this.lang, 'soundOn')
      : tr(this.lang, 'soundOff');
  }

  private renderDrawBanner(): void {
    const localColor = this.getLocalP2pColor();
    if (!this.pendingDrawOfferBy || this.matchStatus === 'finished') {
      this.drawBannerEl.classList.add('lite-hidden');
      return;
    }

    const fromLabel =
      this.pendingDrawOfferBy === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black');
    this.drawBannerEl.classList.remove('lite-hidden');
    this.drawBannerEl.innerHTML = '';

    const msg = document.createElement('span');
    msg.textContent = `${fromLabel} ${tr(this.lang, 'drawOfferedBy')}`;
    this.drawBannerEl.appendChild(msg);

    if (!localColor || this.pendingDrawOfferBy !== localColor) {
      const actions = document.createElement('div');
      actions.className = 'lite-inline-row';

      const acc = document.createElement('button');
      acc.type = 'button';
      acc.className = 'lite-primary-btn';
      acc.textContent = tr(this.lang, 'acceptDraw');
      acc.addEventListener('click', () => this.handleOfferDraw());

      const dec = document.createElement('button');
      dec.type = 'button';
      dec.className = 'lite-btn';
      dec.textContent = tr(this.lang, 'declineDraw');
      dec.addEventListener('click', () => {
        this.pendingDrawOfferBy = null;
        if (this.isRemoteConnected() && localColor) {
          this.rtc.sendDrawOffer('decline', localColor);
        }
        this.renderAll();
      });

      actions.appendChild(acc);
      actions.appendChild(dec);
      this.drawBannerEl.appendChild(actions);
    }
  }

  private renderBoardOnly(): void {
    const entry = this.getCurrentEntry();
    const state = entry.state;
    const checkStatus = getKingCheckStatus(state, state.turn);
    const topSuggested =
      !checkStatus?.isCheckmate ? this.currentSuggestion?.candidates[0] : undefined;

    this.board.render({
      state,
      selectedHex: this.selectedHex,
      legalTargets: this.legalMovesForSelection.filter((m) => !m.castling).map((m) => m.to),
      lastMoveFrom: entry.from,
      lastMoveTo: entry.to,
      suggestedFrom: topSuggested ? topSuggested.from : null,
      suggestedTo: topSuggested ? topSuggested.to : null,
      isInCheck: checkStatus !== null,
      showCoords: this.showCoords,
      flipped: this.flipped,
      useSymbols: this.getEffectiveUseSymbols(),
    });
  }

  private renderCastlingBar(): void {
    const state = this.getCurrentState();
    const flags = parseCastlingFlags(state.castlingStatus)[state.turn];
    let castlings: Move[] = [];
    if (flags.k && (flags.qr || flags.kr) && this.matchStatus !== 'finished') {
      const kingHex = findKingHex(state, state.turn);
      if (kingHex) {
        castlings = generateLegalMovesFrom(state, kingHex).filter((m) => Boolean(m.castling));
      }
    }

    if (castlings.length === 0) {
      this.castlingBarEl.classList.add('lite-hidden');
      this.castlingBarEl.innerHTML = '';
      return;
    }

    this.castlingBarEl.classList.remove('lite-hidden');
    this.castlingBarEl.innerHTML = '';

    const lbl = document.createElement('span');
    lbl.className = 'lite-castling-label';
    lbl.textContent = `${tr(this.lang, 'castlingTitle')}:`;
    this.castlingBarEl.appendChild(lbl);

    for (const move of castlings) {
      const code = move.castling!.code;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lite-btn';
      btn.style.fontFamily = 'var(--font-mono)';
      btn.style.fontSize = '12px';
      btn.style.minHeight = '30px';
      btn.style.padding = '4px 9px';
      btn.textContent = code;
      btn.addEventListener('click', () => {
        this.commitValidatedMove(move.from, move.to, { castlingCode: code }, true);
      });
      this.castlingBarEl.appendChild(btn);
    }
  }

  private renderNotice(): void {
    if (this.noticeText) {
      this.noticeBarEl.textContent = this.noticeText;
      this.noticeBarEl.className = this.noticeIsError
        ? 'lite-notice lite-notice-error'
        : 'lite-notice';
    } else if (this.isReviewingHistory()) {
      this.noticeBarEl.textContent = tr(this.lang, 'viewerReviewing');
      this.noticeBarEl.className = 'lite-notice';
    } else {
      this.noticeBarEl.textContent = '';
      this.noticeBarEl.className = 'lite-notice';
    }
  }

  private renderViewer(): void {
    const totalPlies = this.timeline.length - 1;
    this.btnViewStart.disabled = this.cursorPly === 0;
    this.btnViewPrev.disabled = this.cursorPly === 0;
    this.btnViewNext.disabled = this.cursorPly >= totalPlies;
    this.btnViewEnd.disabled = this.cursorPly >= totalPlies;
    this.viewerPlyCounter.textContent = `${tr(this.lang, 'plyLabel')} ${this.cursorPly}/${totalPlies}`;

    this.movesListEl.innerHTML = '';
    if (totalPlies === 0) {
      const empty = document.createElement('div');
      empty.className = 'lite-meta-line';
      empty.style.padding = '8px';
      empty.textContent = tr(this.lang, 'viewerEmpty');
      this.movesListEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 1; i < this.timeline.length; i += 2) {
      const pair = document.createElement('div');
      pair.className = 'lite-move-pair';

      const num = document.createElement('span');
      num.className = 'lite-move-num';
      num.textContent = `${Math.floor((i - 1) / 2) + 1}.`;
      pair.appendChild(num);

      const addMoveBtn = (plyIdx: number) => {
        const entry = this.timeline[plyIdx];
        if (!entry?.moveNotation) {
          pair.appendChild(document.createElement('span'));
          return;
        }
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'lite-move-btn';
        btn.textContent = entry.moveNotation;
        if (plyIdx === this.cursorPly) {
          btn.setAttribute('aria-current', 'step');
        }
        btn.addEventListener('click', () => this.jumpToPly(plyIdx));
        pair.appendChild(btn);
      };

      addMoveBtn(i);
      addMoveBtn(i + 1);
      frag.appendChild(pair);
    }
    this.movesListEl.appendChild(frag);
  }

  private renderComputeStatus(): void {
    const backend = this.aiClient.getBackendName();
    this.computeStatusLine.textContent = `${tr(this.lang, 'computeEngineLabel')}: ${backend}`;
  }

  private renderSuggestPanel(): void {
    const state = this.getCurrentState();
    const checkStatus = getKingCheckStatus(state, state.turn);
    const isMate = checkStatus?.isCheckmate === true;

    this.btnSuggest.disabled = isMate || this.isSuggesting || this.currentSuggestion !== null;
    this.btnSuggest.textContent = this.isSuggesting
      ? tr(this.lang, 'suggesting')
      : this.currentSuggestion
        ? tr(this.lang, 'suggestedDone')
        : tr(this.lang, 'suggestMove');

    this.suggestOutputEl.innerHTML = '';

    if (isMate) {
      const p = document.createElement('div');
      p.className = 'lite-meta-line';
      p.style.color = 'var(--danger)';
      p.textContent = tr(this.lang, 'suggestMateBlocked');
      this.suggestOutputEl.appendChild(p);
      return;
    }

    if (this.isSuggesting) {
      const p = document.createElement('div');
      p.className = 'lite-meta-line';
      p.textContent = tr(this.lang, 'suggesting');
      this.suggestOutputEl.appendChild(p);
      return;
    }

    if (!this.currentSuggestion) {
      const p = document.createElement('div');
      p.className = 'lite-meta-line';
      p.textContent = tr(this.lang, 'suggestHint');
      this.suggestOutputEl.appendChild(p);
      return;
    }

    const res = this.currentSuggestion;
    const summary = document.createElement('div');
    summary.className = 'lite-meta-line';
    summary.style.marginBottom = '6px';
    summary.textContent = `${tr(this.lang, 'suggestTopTitle')} · d${res.completedDepth} · ${res.nodesVisited} nodes · ${Math.round(res.elapsedMs)} ms`;
    this.suggestOutputEl.appendChild(summary);

    const list = document.createElement('div');
    list.className = 'lite-candidate-list';
    res.candidates.forEach((cand, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lite-candidate-item';
      btn.title = tr(this.lang, 'applySuggested');

      const left = document.createElement('span');
      left.textContent = `${idx + 1}. ${cand.notation}`;
      const right = document.createElement('span');
      right.className = 'lite-score';
      right.textContent = `${cand.scoreCentipawns >= 0 ? '+' : ''}${cand.scoreCentipawns} cp`;

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener('click', () => {
        this.applyCtlAnNotation(cand.notation, true);
      });
      list.appendChild(btn);
    });
    this.suggestOutputEl.appendChild(list);
  }

  private renderArchive(): void {
    this.txtCurrentPdtl.value = serializePdtl(this.getCurrentState());
  }

  private renderP2p(): void {
    const statusText =
      this.rtcState.status === 'connected'
        ? tr(this.lang, 'p2pStatusConnected')
        : this.rtcState.status === 'connecting'
          ? tr(this.lang, 'p2pStatusConnecting')
          : this.rtcState.status === 'error'
            ? tr(this.lang, 'p2pStatusError')
            : tr(this.lang, 'p2pStatusIdle');

    const roleStr =
      this.p2pRole === 'host'
        ? `${tr(this.lang, 'p2pRoleHost')} (${this.hostColor === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black')})`
        : this.p2pRole === 'guest'
          ? `${tr(this.lang, 'p2pRoleGuest')} (${opponentOf(this.hostColor) === 'w' ? tr(this.lang, 'white') : tr(this.lang, 'black')})`
          : '';

    this.p2pStatusLine.textContent = roleStr
      ? `${statusText} · ${roleStr}`
      : `${statusText} · ${this.rtcState.detail}`;

    this.btnP2pDisconnect.classList.toggle('lite-hidden', this.rtcState.status === 'idle');
  }

  private renderPromotionModal(): void {
    if (!this.pendingPromotion) {
      this.promoModal.classList.add('lite-hidden');
      return;
    }
    const promo = this.pendingPromotion;
    this.promoModal.classList.remove('lite-hidden');
    this.promoTitle.textContent = promo.isDelayed
      ? tr(this.lang, 'promoForced')
      : tr(this.lang, 'promoTitle');
    this.btnPromoCancel.classList.toggle('lite-hidden', promo.isDelayed);

    this.promoOptionsEl.innerHTML = '';
    for (const pieceType of promo.options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lite-btn';
      btn.textContent = `${pieceType} · ${PIECE_NAMES_I18N[this.lang][pieceType] ?? pieceType}`;
      btn.addEventListener('click', () => {
        const target = this.pendingPromotion;
        if (!target) return;
        this.pendingPromotion = null;
        this.commitValidatedMove(target.from, target.to, { promotion: pieceType }, true);
      });
      this.promoOptionsEl.appendChild(btn);
    }
  }
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      new CescacsLiteApp();
    });
  } else {
    new CescacsLiteApp();
  }
}
