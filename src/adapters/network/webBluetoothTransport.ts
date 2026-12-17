import { NetworkMessageDTO } from '../../application/ports';
import { BaseNetworkTransport } from './baseTransport';

export const CESCACS_BLE_SERVICE_UUID = '7c657363-6163-7300-0000-000000000001';
export const CESCACS_BLE_TX_NOTIFY_UUID = '7c657363-6163-7300-0000-000000000002';
export const CESCACS_BLE_RX_WRITE_UUID = '7c657363-6163-7300-0000-000000000003';

interface BleCharacteristicLike {
  value?: DataView;
  startNotifications(): Promise<BleCharacteristicLike>;
  addEventListener(type: string, listener: (event: Event) => void): void;
  writeValueWithResponse?(value: BufferSource): Promise<void>;
  writeValue?(value: BufferSource): Promise<void>;
}

interface BleServiceLike {
  getCharacteristic(uuid: string): Promise<BleCharacteristicLike>;
}

interface BleServerLike {
  connected: boolean;
  connect(): Promise<BleServerLike>;
  disconnect(): void;
  getPrimaryService(uuid: string): Promise<BleServiceLike>;
}

interface BleDeviceLike {
  name?: string;
  gatt?: BleServerLike;
  addEventListener(type: string, listener: () => void): void;
}

interface NavigatorWithBluetooth {
  bluetooth?: {
    requestDevice(options: {
      filters?: Array<{ services?: string[] }>;
      acceptAllDevices?: boolean;
      optionalServices?: string[];
    }): Promise<BleDeviceLike>;
  };
}

/**
 * Web Bluetooth GATT Central client adapter.
 * Connects to a BLE peripheral/bridge exposing CESCACS_BLE_SERVICE_UUID
 * and frames newline-delimited JSON NetworkMessageDTO packets in 20-byte chunks.
 */
export class WebBluetoothNetworkTransport extends BaseNetworkTransport {
  public readonly adapterName = 'Bluetooth LE (Web Bluetooth GATT)';
  private device: BleDeviceLike | null = null;
  private rxChar: BleCharacteristicLike | null = null;
  private rxBuffer = '';
  private writeChain: Promise<void> = Promise.resolve();

  constructor() {
    super({
      adapterName: 'Bluetooth LE (Web Bluetooth GATT)',
      status: 'idle',
      detail: WebBluetoothNetworkTransport.isSupported()
        ? 'Ready to pair with a C\'escacs BLE GATT peripheral or bridge.'
        : 'Web Bluetooth unavailable (requires Chromium on Desktop/Android over HTTPS).',
    });
  }

  public static isSupported(): boolean {
    if (typeof navigator === 'undefined') return false;
    return Boolean((navigator as unknown as NavigatorWithBluetooth).bluetooth);
  }

  public async connect(): Promise<void> {
    const nav = navigator as unknown as NavigatorWithBluetooth;
    if (!nav.bluetooth) {
      this.setState({
        adapterName: this.adapterName,
        status: 'error',
        detail: 'Web Bluetooth is not available in this browser (use Chrome/Edge on Desktop or Android).',
      });
      return;
    }

    try {
      this.setState({
        adapterName: this.adapterName,
        status: 'connecting',
        detail: 'Scanning for C\'escacs BLE GATT service...',
      });

      const device = await nav.bluetooth.requestDevice({
        filters: [{ services: [CESCACS_BLE_SERVICE_UUID] }],
        optionalServices: [CESCACS_BLE_SERVICE_UUID],
      });

      this.device = device;
      device.addEventListener('gattserverdisconnected', () => {
        this.rxChar = null;
        this.setState({
          adapterName: this.adapterName,
          status: 'idle',
          detail: `Bluetooth device "${device.name || 'BLE Peer'}" disconnected.`,
        });
      });

      const server = await device.gatt?.connect();
      if (!server) {
        throw new Error('GATT server unavailable on selected device.');
      }

      const service = await server.getPrimaryService(CESCACS_BLE_SERVICE_UUID);
      const txNotify = await service.getCharacteristic(CESCACS_BLE_TX_NOTIFY_UUID);
      const rxWrite = await service.getCharacteristic(CESCACS_BLE_RX_WRITE_UUID);

      this.rxChar = rxWrite;
      this.rxBuffer = '';

      await txNotify.startNotifications();
      txNotify.addEventListener('characteristicvaluechanged', (event: Event) => {
        const target = event.target as unknown as BleCharacteristicLike;
        if (!target.value) return;
        const chunk = new TextDecoder().decode(target.value);
        this.handleBleChunk(chunk);
      });

      this.setState({
        adapterName: this.adapterName,
        status: 'connected',
        detail: `Connected via BLE to ${device.name || 'C\'escacs Peripheral'}.`,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Bluetooth pairing cancelled or failed.';
      this.setState({
        adapterName: this.adapterName,
        status: 'error',
        detail: msg,
      });
    }
  }

  private handleBleChunk(chunk: string): void {
    this.rxBuffer += chunk;
    let nlIdx = this.rxBuffer.indexOf('\n');
    while (nlIdx !== -1) {
      const line = this.rxBuffer.slice(0, nlIdx).trim();
      this.rxBuffer = this.rxBuffer.slice(nlIdx + 1);
      if (line) {
        try {
          this.emitIncoming(JSON.parse(line));
        } catch {
          // Ignore malformed frame
        }
      }
      nlIdx = this.rxBuffer.indexOf('\n');
    }
  }

  protected dispatchOutgoing(dto: NetworkMessageDTO): void {
    const char = this.rxChar;
    if (!char) return;

    const bytes = new TextEncoder().encode(`${JSON.stringify(dto)}\n`);
    const mtuChunk = 20;

    this.writeChain = this.writeChain
      .then(async () => {
        for (let offset = 0; offset < bytes.length; offset += mtuChunk) {
          const slice = bytes.slice(offset, offset + mtuChunk);
          if (char.writeValueWithResponse) {
            await char.writeValueWithResponse(slice);
          } else if (char.writeValue) {
            await char.writeValue(slice);
          }
        }
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : 'BLE write error.';
        this.setState({ adapterName: this.adapterName, status: 'error', detail: msg });
      });
  }

  public disconnect(): void {
    if (this.device?.gatt?.connected) {
      this.device.gatt.disconnect();
    }
    this.device = null;
    this.rxChar = null;
    this.rxBuffer = '';
    this.setState({
      adapterName: this.adapterName,
      status: 'idle',
      detail: 'Disconnected from Bluetooth LE.',
    });
  }
}
