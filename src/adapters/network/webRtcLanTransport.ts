import { NetworkMessageDTO } from '../../application/ports';
import { PieceColor } from '../../core/gameState';
import { BaseNetworkTransport } from './baseTransport';

interface CompactSignalPayload {
  type: RTCSdpType;
  sdp: string;
  hostColor?: PieceColor;
}

function encodeSignal(desc: RTCSessionDescriptionInit, hostColor?: PieceColor): string {
  const payload: CompactSignalPayload = {
    type: desc.type ?? 'offer',
    sdp: desc.sdp ?? '',
    ...(hostColor ? { hostColor } : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function decodeSignal(token: string): CompactSignalPayload {
  const bin = atob(token.trim());
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Partial<CompactSignalPayload>;
  if ((parsed.type !== 'offer' && parsed.type !== 'answer') || typeof parsed.sdp !== 'string') {
    throw new Error('Invalid WebRTC SDP token.');
  }
  const hostColor =
    parsed.hostColor === 'w' || parsed.hostColor === 'b' ? parsed.hostColor : undefined;
  return { type: parsed.type, sdp: parsed.sdp, hostColor };
}

function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 2500): Promise<void> {
  if (pc.iceGatheringState === 'complete') {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, timeoutMs);
    const onState = () => {
      if (pc.iceGatheringState === 'complete') {
        window.clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      }
    };
    pc.addEventListener('icegatheringstatechange', onState);
  });
}

/**
 * Serverless Peer-to-Peer LAN transport using RTCPeerConnection + RTCDataChannel.
 * Uses empty iceServers for direct same-Wi-Fi/LAN connectivity with zero backend signaling server.
 */
export class WebRtcLanTransport extends BaseNetworkTransport {
  public readonly adapterName = 'LAN Peer-to-Peer (WebRTC)';
  private pc: RTCPeerConnection | null = null;
  private dc: RTCDataChannel | null = null;
  private receivedOfferHostColor: PieceColor | null = null;

  public getReceivedOfferHostColor(): PieceColor | null {
    return this.receivedOfferHostColor;
  }

  constructor() {
    super({
      adapterName: 'LAN Peer-to-Peer (WebRTC)',
      status: 'idle',
      detail: 'Serverless P2P over local Wi-Fi. Create an Offer (Host) or paste an Offer (Guest).',
    });
  }

  private setupPeerConnection(): RTCPeerConnection {
    this.disconnect();
    if (typeof RTCPeerConnection === 'undefined') {
      throw new Error('WebRTC RTCPeerConnection is not supported in this browser.');
    }

    // Empty iceServers prioritizes local LAN host/mDNS candidates without external STUN
    const pc = new RTCPeerConnection({ iceServers: [] });
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        this.setState({
          adapterName: this.adapterName,
          status: 'connected',
          detail: 'P2P LAN DataChannel connected directly to opponent.',
        });
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') {
        this.setState({
          adapterName: this.adapterName,
          status: 'error',
          detail: `WebRTC peer connection ${pc.connectionState}.`,
        });
      }
    };
    this.pc = pc;
    return pc;
  }

  private attachDataChannel(dc: RTCDataChannel): void {
    this.dc = dc;
    dc.onopen = () => {
      this.setState({
        adapterName: this.adapterName,
        status: 'connected',
        detail: 'LAN DataChannel open. Moves sync directly over local Wi-Fi.',
      });
    };
    dc.onclose = () => {
      this.setState({
        adapterName: this.adapterName,
        status: 'idle',
        detail: 'LAN DataChannel closed.',
      });
    };
    dc.onerror = () => {
      this.setState({
        adapterName: this.adapterName,
        status: 'error',
        detail: 'DataChannel transmission error.',
      });
    };
    dc.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data));
        this.emitIncoming(parsed);
      } catch {
        // Ignore malformed packets
      }
    };
  }

  public async createOfferToken(hostColor: PieceColor = 'w'): Promise<string> {
    try {
      const pc = this.setupPeerConnection();
      this.receivedOfferHostColor = null;
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Gathering local LAN ICE candidates for Offer...',
      });

      const dc = pc.createDataChannel('cescacs-moves', { ordered: true });
      this.attachDataChannel(dc);

      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await waitForIceGathering(pc);

      if (!pc.localDescription) {
        throw new Error('Failed to generate local SDP offer.');
      }
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Offer ready. Share with opponent and paste their Answer token.',
      });
      return encodeSignal(pc.localDescription, hostColor);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create WebRTC Offer.';
      this.setState({ adapterName: this.adapterName, status: 'error', detail: msg });
      throw err;
    }
  }

  public async acceptOfferAndCreateAnswer(offerToken: string): Promise<string> {
    try {
      const pc = this.setupPeerConnection();
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Applying Offer and gathering local LAN ICE candidates...',
      });

      pc.ondatachannel = (event) => {
        this.attachDataChannel(event.channel);
      };

      const offer = decodeSignal(offerToken);
      this.receivedOfferHostColor = offer.hostColor ?? 'w';
      await pc.setRemoteDescription({ type: offer.type, sdp: offer.sdp });
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await waitForIceGathering(pc);

      if (!pc.localDescription) {
        throw new Error('Failed to generate local SDP answer.');
      }
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Answer ready. Send it back to Host to complete LAN pairing.',
      });
      return encodeSignal(pc.localDescription);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Offer token.';
      this.setState({ adapterName: this.adapterName, status: 'error', detail: msg });
      throw err;
    }
  }

  public async acceptAnswerToken(answerToken: string): Promise<void> {
    try {
      if (!this.pc) {
        throw new Error('Create an Offer first before applying an Answer.');
      }
      const answer = decodeSignal(answerToken);
      await this.pc.setRemoteDescription(answer);
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Answer applied. Establishing direct LAN DataChannel...',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid Answer token.';
      this.setState({ adapterName: this.adapterName, status: 'error', detail: msg });
      throw err;
    }
  }

  protected dispatchOutgoing(dto: NetworkMessageDTO): void {
    if (this.dc && this.dc.readyState === 'open') {
      this.dc.send(JSON.stringify(dto));
    }
  }

  public disconnect(): void {
    if (this.dc) {
      this.dc.close();
      this.dc = null;
    }
    if (this.pc) {
      this.pc.close();
      this.pc = null;
    }
    this.setState({
      adapterName: this.adapterName,
      status: 'idle',
      detail: 'Serverless P2P over local Wi-Fi. Create an Offer (Host) or paste an Offer (Guest).',
    });
  }
}
