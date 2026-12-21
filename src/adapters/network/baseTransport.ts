import {
  DrawOfferAction,
  GameOutcome,
  INetworkTransport,
  MatchStatus,
  NetworkMessageDTO,
  NetworkMessageType,
  TransportState,
} from '../../application/ports';
import { PieceColor } from '../../core/gameState';

export function createClientSenderId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `client-${Math.random().toString(36).slice(2, 10)}`;
}

export abstract class BaseNetworkTransport implements INetworkTransport {
  public abstract readonly adapterName: string;
  protected readonly senderId = createClientSenderId();
  protected sequence = 0;
  private readonly messageListeners = new Set<(msg: NetworkMessageDTO) => void>();
  private readonly stateListeners = new Set<(state: TransportState) => void>();
  protected currentState: TransportState;

  constructor(initialState: TransportState) {
    this.currentState = initialState;
  }

  public getState(): TransportState {
    return this.currentState;
  }

  public subscribe(listener: (msg: NetworkMessageDTO) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  public subscribeState(listener: (state: TransportState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.currentState);
    return () => this.stateListeners.delete(listener);
  }

  public sendMove(ctlAnNotation: string): void {
    this.dispatchOutgoing(this.buildDto('MOVE', ctlAnNotation));
  }

  public sendPositionSetup(pdtlString: string): void {
    this.dispatchOutgoing(this.buildDto('PDTL_RESET', pdtlString));
  }

  public sendGameSync(initialPdtl: string, moves: readonly string[]): void {
    this.dispatchOutgoing(this.buildDto('GAME_SYNC', JSON.stringify({ initialPdtl, moves })));
  }

  public sendRoleAssign(hostColor: PieceColor): void {
    this.dispatchOutgoing(this.buildDto('ROLE_ASSIGN', JSON.stringify({ hostColor })));
  }

  public sendMatchState(status: MatchStatus, outcome: GameOutcome | null): void {
    this.dispatchOutgoing(this.buildDto('MATCH_STATE', JSON.stringify({ status, outcome })));
  }

  public sendDrawOffer(action: DrawOfferAction, fromColor: PieceColor): void {
    this.dispatchOutgoing(this.buildDto('DRAW_OFFER', JSON.stringify({ action, fromColor })));
  }

  protected buildDto(type: NetworkMessageType, payload: string): NetworkMessageDTO {
    return {
      senderId: this.senderId,
      sequence: ++this.sequence,
      type,
      payload,
      sentAtIso: new Date().toISOString(),
    };
  }

  protected emitIncoming(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Partial<NetworkMessageDTO>;
    const isValidType =
      msg.type === 'MOVE' ||
      msg.type === 'PDTL_RESET' ||
      msg.type === 'GAME_SYNC' ||
      msg.type === 'ROLE_ASSIGN' ||
      msg.type === 'MATCH_STATE' ||
      msg.type === 'DRAW_OFFER';
    if (
      typeof msg.senderId !== 'string' ||
      typeof msg.sequence !== 'number' ||
      !isValidType ||
      typeof msg.payload !== 'string'
    ) {
      return;
    }
    if (msg.senderId === this.senderId) return;

    const valid: NetworkMessageDTO = {
      senderId: msg.senderId,
      sequence: msg.sequence,
      type: msg.type,
      payload: msg.payload,
      sentAtIso: typeof msg.sentAtIso === 'string' ? msg.sentAtIso : new Date().toISOString(),
    };

    for (const listener of this.messageListeners) {
      listener(valid);
    }
  }

  protected setState(next: TransportState): void {
    this.currentState = next;
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }

  protected abstract dispatchOutgoing(dto: NetworkMessageDTO): void;
  public abstract disconnect(): void;
}
