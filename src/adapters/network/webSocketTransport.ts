import { NetworkMessageDTO } from '../../application/ports';
import { BaseNetworkTransport } from './baseTransport';

export class WebSocketNetworkTransport extends BaseNetworkTransport {
  public readonly adapterName = 'LAN / Server Relay (WebSocket)';
  private socket: WebSocket | null = null;

  constructor() {
    super({
      adapterName: 'LAN / Server Relay (WebSocket)',
      status: 'idle',
      detail: 'Connect to an optional local LAN WebSocket relay (e.g. ws://192.168.1.50:3000).',
    });
  }

  public connect(url: string): void {
    this.disconnect();
    const trimmed = url.trim();
    if (!trimmed.startsWith('ws://') && !trimmed.startsWith('wss://')) {
      this.setState({
        adapterName: this.adapterName,
        status: 'error',
        detail: 'WebSocket URL must start with ws:// or wss://',
      });
      return;
    }

    try {
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: `Connecting to ${trimmed}...`,
      });
      const ws = new WebSocket(trimmed);
      this.socket = ws;

      ws.onopen = () => {
        this.setState({
          adapterName: this.adapterName,
          status: 'connected',
          detail: `Connected to ${trimmed}`,
        });
      };

      ws.onmessage = (event) => {
        try {
          this.emitIncoming(JSON.parse(String(event.data)));
        } catch {
          // Ignore non-JSON frames
        }
      };

      ws.onerror = () => {
        this.setState({
          adapterName: this.adapterName,
          status: 'error',
          detail: `Could not reach WebSocket relay at ${trimmed}`,
        });
      };

      ws.onclose = () => {
        if (this.currentState.status !== 'error') {
          this.setState({
            adapterName: this.adapterName,
            status: 'idle',
            detail: 'WebSocket connection closed.',
          });
        }
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'WebSocket connection failed.';
      this.setState({ adapterName: this.adapterName, status: 'error', detail: msg });
    }
  }

  protected dispatchOutgoing(dto: NetworkMessageDTO): void {
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(dto));
    }
  }

  public disconnect(): void {
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
    this.setState({
      adapterName: this.adapterName,
      status: 'idle',
      detail: 'Disconnected from WebSocket relay.',
    });
  }
}
