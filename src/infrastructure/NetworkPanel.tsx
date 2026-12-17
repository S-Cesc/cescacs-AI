import React, { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { BroadcastNetworkTransport } from '../adapters/network/broadcastTransport';
import { SwitchableNetworkTransport } from '../adapters/network/switchableTransport';
import {
  CESCACS_BLE_SERVICE_UUID,
  WebBluetoothNetworkTransport,
} from '../adapters/network/webBluetoothTransport';
import { WebRtcLanTransport } from '../adapters/network/webRtcLanTransport';
import { WebSocketNetworkTransport } from '../adapters/network/webSocketTransport';
import { NetworkMessageDTO, TransportState } from '../application/ports';

export type TransportMode = 'webrtc' | 'bluetooth' | 'broadcast' | 'websocket';

interface NetworkPanelProps {
  mode: TransportMode;
  onSelectMode: (mode: TransportMode) => void;
  transportState: TransportState;
  switchableTransport: SwitchableNetworkTransport;
  webRtcTransport: WebRtcLanTransport;
  bluetoothTransport: WebBluetoothNetworkTransport;
  broadcastTransport: BroadcastNetworkTransport;
  webSocketTransport: WebSocketNetworkTransport;
  networkLog: readonly NetworkMessageDTO[];
  onSyncGameToPeer: () => void;
}

export const NetworkPanel: React.FC<NetworkPanelProps> = ({
  mode,
  onSelectMode,
  transportState,
  webRtcTransport,
  bluetoothTransport,
  broadcastTransport,
  webSocketTransport,
  networkLog,
  onSyncGameToPeer,
}) => {
  const [offerOut, setOfferOut] = useState('');
  const [answerIn, setAnswerIn] = useState('');
  const [offerIn, setOfferIn] = useState('');
  const [answerOut, setAnswerOut] = useState('');
  const [wsUrl, setWsUrl] = useState('ws://192.168.1.50:3000');
  const [copiedField, setCopiedField] = useState<'offer' | 'answer' | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleCopy = async (text: string, field: 'offer' | 'answer') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      window.setTimeout(() => setCopiedField(null), 1600);
    } catch {
      setCopiedField(null);
    }
  };

  const handleCreateOffer = async () => {
    setLocalError(null);
    setAnswerOut('');
    try {
      const token = await webRtcTransport.createOfferToken();
      setOfferOut(token);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Failed to create Offer.');
    }
  };

  const handleAcceptOffer = async () => {
    setLocalError(null);
    if (!offerIn.trim()) return;
    try {
      const token = await webRtcTransport.acceptOfferAndCreateAnswer(offerIn);
      setAnswerOut(token);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Invalid Offer token.');
    }
  };

  const handleCompleteAnswer = async () => {
    setLocalError(null);
    if (!answerIn.trim()) return;
    try {
      await webRtcTransport.acceptAnswerToken(answerIn);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Invalid Answer token.');
    }
  };

  const statusText =
    transportState.status === 'connected'
      ? 'Connected'
      : transportState.status === 'connecting'
        ? 'Connecting'
        : transportState.status === 'error'
          ? 'Error'
          : 'Idle';

  const statusColorClass =
    transportState.status === 'connected'
      ? 'text-emerald-700'
      : transportState.status === 'connecting'
        ? 'text-amber-700'
        : transportState.status === 'error'
          ? 'text-red-700'
          : 'text-slate-600';

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200">
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Multiplayer Network</h3>
          <p className="text-xs text-slate-500 font-mono mt-0.5">INetworkTransport</p>
        </div>
        <span className={`text-xs font-medium ${statusColorClass}`}>Status: {statusText}</span>
      </div>

      {/* Transport Mode Selector */}
      <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg">
        {(
          [
            ['webrtc', 'LAN P2P (WebRTC)'],
            ['bluetooth', 'Bluetooth LE'],
            ['broadcast', 'Same-Browser Tabs'],
            ['websocket', 'WebSocket Relay'],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            onClick={() => {
              setLocalError(null);
              onSelectMode(id);
            }}
            className={`px-2.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap truncate ${
              mode === id
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      <p className="text-xs text-slate-600 leading-relaxed">{transportState.detail}</p>
      {localError && <p className="text-xs text-red-700 font-medium">{localError}</p>}

      {/* Mode 1: Serverless WebRTC LAN P2P */}
      {mode === 'webrtc' && (
        <div className="space-y-4 pt-1">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-900">Host on Same Wi-Fi</span>
              <button
                type="button"
                onClick={handleCreateOffer}
                className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                Create LAN Offer
              </button>
            </div>
            {offerOut && (
              <div className="space-y-1.5">
                <div className="flex gap-2">
                  <input
                    type="text"
                    readOnly
                    value={offerOut}
                    aria-label="Generated WebRTC Offer token"
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={() => handleCopy(offerOut, 'offer')}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
                  >
                    {copiedField === 'offer' ? (
                      <Check className="w-3.5 h-3.5" />
                    ) : (
                      <Copy className="w-3.5 h-3.5" />
                    )}
                    <span>{copiedField === 'offer' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={answerIn}
                    onChange={(e) => setAnswerIn(e.target.value)}
                    placeholder="Paste opponent Answer token"
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleCompleteAnswer}
                    className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
                  >
                    Complete
                  </button>
                </div>
              </div>
            )}
          </div>

          <div className="border-t border-slate-200 pt-3 space-y-2">
            <span className="block text-xs font-semibold text-slate-900">Join Host Offer</span>
            <div className="flex gap-2">
              <input
                type="text"
                value={offerIn}
                onChange={(e) => setOfferIn(e.target.value)}
                placeholder="Paste Host Offer token"
                className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
              />
              <button
                type="button"
                onClick={handleAcceptOffer}
                className="px-3 py-1.5 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
              >
                Create Answer
              </button>
            </div>
            {answerOut && (
              <div className="flex gap-2">
                <input
                  type="text"
                  readOnly
                  value={answerOut}
                  aria-label="Generated WebRTC Answer token"
                  className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
                />
                <button
                  type="button"
                  onClick={() => handleCopy(answerOut, 'answer')}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
                >
                  {copiedField === 'answer' ? (
                    <Check className="w-3.5 h-3.5" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" />
                  )}
                  <span>{copiedField === 'answer' ? 'Copied' : 'Copy'}</span>
                </button>
              </div>
            )}
          </div>

          {transportState.status === 'connected' && (
            <button
              type="button"
              onClick={() => webRtcTransport.disconnect()}
              className="w-full px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Disconnect LAN P2P
            </button>
          )}
        </div>
      )}

      {/* Mode 2: Web Bluetooth GATT */}
      {mode === 'bluetooth' && (
        <div className="space-y-3 pt-1">
          <p className="text-xs text-slate-500">
            Browsers only act as GATT Central (client). Pair with a BLE peripheral/bridge exposing
            service <span className="font-mono break-all">{CESCACS_BLE_SERVICE_UUID}</span>.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => bluetoothTransport.connect()}
              disabled={!WebBluetoothNetworkTransport.isSupported()}
              className="flex-1 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:bg-slate-300 rounded-lg transition-colors whitespace-nowrap"
            >
              Scan &amp; Pair BLE Device
            </button>
            {transportState.status === 'connected' && (
              <button
                type="button"
                onClick={() => bluetoothTransport.disconnect()}
                className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
              >
                Disconnect
              </button>
            )}
          </div>
        </div>
      )}

      {/* Mode 3: Same-Browser BroadcastChannel */}
      {mode === 'broadcast' && (
        <div className="flex gap-2 pt-1">
          <button
            type="button"
            onClick={() => broadcastTransport.connect()}
            className="flex-1 px-3 py-2 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
          >
            {transportState.status === 'connected'
              ? 'Reconnect Broadcast Channel'
              : 'Connect Same-Browser Channel'}
          </button>
          {transportState.status === 'connected' && (
            <button
              type="button"
              onClick={() => broadcastTransport.disconnect()}
              className="px-3 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
            >
              Disconnect
            </button>
          )}
        </div>
      )}

      {/* Mode 4: Optional LAN WebSocket Relay */}
      {mode === 'websocket' && (
        <div className="flex gap-2 pt-1">
          <input
            type="text"
            value={wsUrl}
            onChange={(e) => setWsUrl(e.target.value)}
            placeholder="ws://192.168.1.50:3000"
            className="flex-1 min-w-0 px-3 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg"
          />
          {transportState.status === 'connected' ? (
            <button
              type="button"
              onClick={() => webSocketTransport.disconnect()}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg whitespace-nowrap shrink-0"
            >
              Disconnect
            </button>
          ) : (
            <button
              type="button"
              onClick={() => webSocketTransport.connect(wsUrl)}
              className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap shrink-0"
            >
              Connect
            </button>
          )}
        </div>
      )}

      {transportState.status === 'connected' && (
        <div className="border-t border-slate-200 pt-3">
          <button
            type="button"
            onClick={onSyncGameToPeer}
            className="w-full px-3 py-2 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors"
          >
            Sync Current Game (Initial Position + Moves) to Peer
          </button>
        </div>
      )}

      {/* Received Network Messages */}
      <div className="border-t border-slate-200 pt-3">
        <div className="text-xs font-semibold text-slate-700 mb-1.5">Received Packets</div>
        {networkLog.length === 0 ? (
          <p className="text-xs text-slate-500">No remote packets received yet.</p>
        ) : (
          <div className="max-h-28 overflow-y-auto divide-y divide-slate-100">
            {networkLog.map((msg) => (
              <div
                key={`${msg.senderId}-${msg.sequence}`}
                className="py-1 text-xs font-mono text-slate-600 truncate"
              >
                #{msg.sequence} · {msg.type} · {msg.payload}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
