# C'escacs Static Web Networking Architecture (Bluetooth & LAN)

This document specifies how **C'escacs** communicates moves (`CTL-AN`) and initial positions (`PDTL`) between a **laptop** and a **mobile device** when deployed as a **pure static TypeScript web application** (zero mandatory backend server).

All network transports implement the Layer 2 **`INetworkTransport`** port (`src/application/ports.ts`). `GameCoordinator` binds to a single **`SwitchableNetworkTransport`** proxy (`src/adapters/network/switchableTransport.ts`), allowing the user to switch between Bluetooth, WebRTC LAN, `BroadcastChannel`, and WebSocket at runtime without touching Layer 1 (`core/`) or Layer 2 (`application/`).

---

## 1. Wire Protocol (`NetworkMessageDTO`) & Sync Guarantees

Every transport serializes and exchanges the exact same JSON envelope (`BaseNetworkTransport` in `src/adapters/network/baseTransport.ts`):

```json
{
  "senderId": "a9f2c1e0-4d3b-4c2a-9a11-7e5a8c012345",
  "sequence": 4,
  "type": "MOVE",
  "payload": "E7‐E13",
  "sentAtIso": "2026-12-17T12:00:00.000Z"
}
```

- **Supported Message Types (`NetworkMessageDTO.type`)**:
  - `"MOVE"`: Single move in `CTL-AN` notation (`payload` = move string).
  - `"PDTL_RESET"`: Custom or default initial position setup (`payload` = PDTL string).
  - `"GAME_SYNC"`: Full game state synchronization (`payload` = JSON `{"initialPdtl": string, "moves": string[]}`, where `initialPdtl` is `""` when starting from the default position). Used automatically when a Host connects or loads a saved game, and manually via **Sync Role, Game & Status to Guest** so both instances share identical history and can continue playing immediately.
  - `"ROLE_ASSIGN"`: Assigns the Host's chosen color (`payload` = JSON `{"hostColor": "w" | "b"}`). The receiving peer automatically enters **Guest Mode** playing the opposite color (`localColor = opposite(hostColor)`), forces `human-human` mode, and locks local setup/mode switching until disconnect.
  - `"MATCH_STATE"`: Synchronizes match lifecycle status and terminal outcomes (`payload` = JSON `{"status": "paused" | "active" | "finished", "outcome": GameOutcome | null}`) across Pause, Resume, Resign, and finish events.
- **Symmetric Host / Guest Pairing (Two Instances of This Program)**:
  - The Multiplayer Network panel is visible exclusively in **`human-human`** mode (`docs/ui-redesign.md`).
  - **Host** chooses their own color (**White** or **Black**), retains authority over `Setup Position`, `Load Game`, `New Game`, and mode switching, and pushes `ROLE_ASSIGN` + `GAME_SYNC` + `MATCH_STATE` on connect.
  - **Guest** automatically receives the remaining color, restricts local move inputs to that color (locking during the Host's turn), and lifts all role/setup locks cleanly upon **Disconnect**.
  - **Communicate Move by Email** remains accessible on both instances as an alternate second-player input path.
- **Echo Suppression (`senderId`)**: Each browser tab generates a unique `senderId`; packets originating from the local `senderId` are discarded before reaching the application layer.
- **Idempotency (`seenSequences`)**: `GameCoordinator` tracks the highest `sequence` seen per `senderId`, ignoring duplicates or out-of-order replays on reconnect.
- **Loop Prevention**: Incoming `"MOVE"`, `"PDTL_RESET"`, `"GAME_SYNC"`, `"ROLE_ASSIGN"`, and `"MATCH_STATE"` messages are validated locally through `RuleEngine` / `GameCoordinator` and explicitly suppress re-broadcasting.

---

## 2. Bluetooth LE (`WebBluetoothNetworkTransport`)

Implemented in `src/adapters/network/webBluetoothTransport.ts` using the browser **Web Bluetooth API** (`navigator.bluetooth`).

### GATT Service & Framing
- **Service UUID**: `7c657363-6163-7300-0000-000000000001`
- **TX Notify Characteristic (Remote → Local)**: `7c657363-6163-7300-0000-000000000002` (`notify`)
- **RX Write Characteristic (Local → Remote)**: `7c657363-6163-7300-0000-000000000003` (`write` / `writeWithoutResponse`)
- **Chunking**: Outgoing JSON envelopes are UTF-8 encoded with a trailing `\n` delimiter and sequentially written in **20-byte MTU chunks** (`writeChain`); incoming chunks are buffered until `\n`.

### Browser Platform Matrix & Constraints
- **Supported**: Chromium-based browsers (**Chrome / Edge on Windows, macOS, Linux, and Android**) served over **HTTPS** or `localhost`.
- **Unsupported**: Standard **iOS Safari** and Firefox do not expose `navigator.bluetooth`.
- **GATT Central-Only Limitation**: Standard Web Bluetooth only lets a web page act as a **GATT Central (client)**—browsers cannot advertise themselves as a **GATT Peripheral (server)**.
  - Direct BLE play therefore requires **one side** to act as a BLE GATT Peripheral/bridge (e.g., an Android/desktop companion service or BLE bridge exposing the C'escacs GATT UUIDs).
  - When both laptop and mobile are running standard web browsers with no companion app, use **WebRTC LAN P2P** below.

---

## 3. Same Local Network (Wi-Fi / LAN)

A static browser page cannot open raw TCP/UDP sockets or host a WebSocket server inside a tab. C'escacs provides three LAN adapters under `src/adapters/network/`:

### A. Serverless P2P on Same Wi-Fi (`WebRtcLanTransport`)
File: `src/adapters/network/webRtcLanTransport.ts`

Uses **`RTCPeerConnection` + `RTCDataChannel`** (`ordered: true`) configured with **`iceServers: []`** so ICE gathers local LAN host / mDNS candidates directly over Wi-Fi without contacting external STUN/TURN or signaling servers:

1. **Host (Laptop or Mobile)**: Selects **Host** role and their own color (**White** or **Black**), then clicks **Create LAN Offer**. `createOfferToken(hostColor)` gathers local ICE candidates and exports a compact Base64 SDP token that embeds the chosen `hostColor`.
2. **Transfer Offer**: Share the Offer token with the second device on the same Wi-Fi (clipboard sync, AirDrop, local chat, etc.).
3. **Guest (Second Device)**: Selects **Guest** role, pastes the Offer token, and clicks **Create Answer**. `acceptOfferAndCreateAnswer()` reads the Host's color (`getReceivedOfferHostColor()`) and exports the compact Base64 Answer token.
4. **Host**: Pastes the Answer token and clicks **Complete** (`acceptAnswerToken()`).
5. **Direct LAN Sync**: Once `RTCDataChannel` opens, the Host automatically sends `ROLE_ASSIGN`, `GAME_SYNC`, and `MATCH_STATE`, and subsequent moves (`CTL-AN`), pauses/resumes, resignations, and `PDTL` setups travel directly device-to-device over the local Wi-Fi.

### B. Same-Device Multi-Tab (`BroadcastNetworkTransport`)
File: `src/adapters/network/broadcastTransport.ts`

Uses the native **`BroadcastChannel`** API (`cescacs-lan-sync`) for zero-setup live synchronization across multiple tabs or windows on the same browser.

### C. Optional Local LAN WebSocket Relay (`WebSocketNetworkTransport`)
File: `src/adapters/network/webSocketTransport.ts`

Connects to an optional lightweight WebSocket relay on the LAN (e.g., `ws://192.168.1.50:3000` running on a laptop or Xeon workstation) when automatic room discovery is preferred over manual Offer/Answer token exchange.

---

## 4. Module Summary

```text
src/adapters/network/
├── baseTransport.ts           # senderId, sequence, JSON validation, state events
├── switchableTransport.ts     # Runtime proxy bound to GameCoordinator
├── webRtcLanTransport.ts      # Serverless RTCPeerConnection + RTCDataChannel (Wi-Fi LAN)
├── webBluetoothTransport.ts   # Web Bluetooth GATT Central client + 20B chunk framing
├── broadcastTransport.ts      # Same-browser BroadcastChannel sync
└── webSocketTransport.ts      # Optional LAN / Internet WebSocket relay client
```
