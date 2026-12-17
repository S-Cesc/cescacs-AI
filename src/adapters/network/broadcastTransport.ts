import { NetworkMessageDTO } from '../../application/ports';
import { BaseNetworkTransport } from './baseTransport';

const CHANNEL_NAME = 'cescacs-lan-sync';

export class BroadcastNetworkTransport extends BaseNetworkTransport {
  public readonly adapterName = 'Same-Browser Tabs (BroadcastChannel)';
  private channel: BroadcastChannel | null = null;

  constructor() {
    super({
      adapterName: 'Same-Browser Tabs (BroadcastChannel)',
      status: 'idle',
      detail: 'Open this page in a second tab on the same browser to sync live.',
    });
  }

  public connect(): void {
    this.disconnect();
    if (typeof BroadcastChannel === 'undefined') {
      this.setState({
        adapterName: this.adapterName,
        status: 'error',
        detail: 'BroadcastChannel is not supported in this browser.',
      });
      return;
    }

    this.channel = new BroadcastChannel(CHANNEL_NAME);
    this.channel.onmessage = (event) => {
      this.emitIncoming(event.data);
    };
    this.setState({
      adapterName: this.adapterName,
      status: 'connected',
      detail: `Listening on channel "${CHANNEL_NAME}". Ready for multi-tab play.`,
    });
  }

  protected dispatchOutgoing(dto: NetworkMessageDTO): void {
    this.channel?.postMessage(dto);
  }

  public disconnect(): void {
    if (this.channel) {
      this.channel.close();
      this.channel = null;
    }
    this.setState({
      adapterName: this.adapterName,
      status: 'idle',
      detail: 'Disconnected from BroadcastChannel.',
    });
  }
}
