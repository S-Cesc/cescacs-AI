import {
  DrawOfferAction,
  GameOutcome,
  INetworkTransport,
  MatchStatus,
  NetworkMessageDTO,
  TransportState,
} from '../../application/ports';
import { PieceColor } from '../../core/gameState';

/**
 * Clean Adapter proxy implementing INetworkTransport so GameCoordinator
 * remains bound to one stable port while concrete drivers swap at runtime.
 */
export class SwitchableNetworkTransport implements INetworkTransport {
  private active: INetworkTransport;
  private readonly msgListeners = new Set<(msg: NetworkMessageDTO) => void>();
  private readonly stateListeners = new Set<(state: TransportState) => void>();
  private readonly log: NetworkMessageDTO[] = [];
  private unsubMsg: (() => void) | null = null;
  private unsubState: (() => void) | null = null;

  constructor(initial: INetworkTransport) {
    this.active = initial;
    this.bind(initial);
  }

  public get adapterName(): string {
    return this.active.adapterName;
  }

  public getActiveTransport(): INetworkTransport {
    return this.active;
  }

  public getMessageLog(): readonly NetworkMessageDTO[] {
    return this.log;
  }

  public setTransport(next: INetworkTransport): void {
    if (this.active === next) return;
    this.unsubMsg?.();
    this.unsubState?.();
    this.active.disconnect();
    this.active = next;
    this.bind(next);
  }

  private bind(transport: INetworkTransport): void {
    this.unsubMsg = transport.subscribe((msg) => {
      this.recordLog(msg);
      for (const listener of this.msgListeners) {
        listener(msg);
      }
    });
    this.unsubState = transport.subscribeState((state) => {
      for (const listener of this.stateListeners) {
        listener(state);
      }
    });
  }

  private recordLog(dto: NetworkMessageDTO): void {
    this.log.unshift(dto);
    if (this.log.length > 25) {
      this.log.pop();
    }
  }

  public sendMove(ctlAnNotation: string): void {
    this.active.sendMove(ctlAnNotation);
  }

  public sendPositionSetup(pdtlString: string): void {
    this.active.sendPositionSetup(pdtlString);
  }

  public sendGameSync(initialPdtl: string, moves: readonly string[]): void {
    this.active.sendGameSync(initialPdtl, moves);
  }

  public sendRoleAssign(hostColor: PieceColor): void {
    this.active.sendRoleAssign(hostColor);
  }

  public sendMatchState(status: MatchStatus, outcome: GameOutcome | null): void {
    this.active.sendMatchState(status, outcome);
  }

  public sendDrawOffer(action: DrawOfferAction, fromColor: PieceColor): void {
    this.active.sendDrawOffer(action, fromColor);
  }

  public subscribe(listener: (msg: NetworkMessageDTO) => void): () => void {
    this.msgListeners.add(listener);
    return () => this.msgListeners.delete(listener);
  }

  public getState(): TransportState {
    return this.active.getState();
  }

  public subscribeState(listener: (state: TransportState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.active.getState());
    return () => this.stateListeners.delete(listener);
  }

  public disconnect(): void {
    this.active.disconnect();
  }
}
