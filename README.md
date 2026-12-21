# C'escacs — Clean Architecture TypeScript Project & Prototype

Interactive **C'escacs** (169-hexagonal Catalan chess variant) static web application built in **TypeScript + React + Vite** following **Clean Architecture**.

Includes the official 169-hex CTL rule engine, `CTL-AN` / `PDTL` notation codecs, email correspondence workflows, visual custom initial position editor, save/load for positions (`.pdtl`) and games (`cescacs-game-v1`), and serverless static-web multiplayer adapters (WebRTC LAN P2P, Web Bluetooth LE, `BroadcastChannel`, and WebSocket).

---

## Prerequisites

- **Node.js** 20+ (LTS recommended)
- **npm** 10+

---

## Running the Prototype Locally

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Start the development server**:
   ```bash
   npm run dev
   ```
   This starts Vite on port `3000` bound to `0.0.0.0` (`vite --port=3000 --host=0.0.0.0`), so it is reachable both locally and from other devices on the same Wi-Fi/LAN:
   - Local browser: `http://localhost:3000`
   - Mobile/second device on the same LAN: `http://<your-machine-lan-ip>:3000`

3. **Open the interactive prototype**:
   - In the top navigation bar, click **Hex Prototype**.
   - Use **Context Spec**, **Docs**, and **Clean Layers** to read, copy, or download all architectural and rules documentation directly from the web UI.

---

## Build, Type-Check & Static Deployment

- **Type-check (`tsc --noEmit`)**:
  ```bash
  npm run lint
  ```

- **Build production static bundle (`dist/`)**:
  ```bash
  npm run build
  ```

- **Preview the built static site locally**:
  ```bash
  npm run preview
  ```

> **Note on Browser APIs (Bluetooth & LAN)**:
> - **Web Bluetooth LE** requires **HTTPS** (or `http://localhost`) in Chromium-based browsers (Chrome/Edge on Desktop or Android; unavailable on iOS Safari).
> - **Serverless LAN P2P (WebRTC)** and **Same-Browser Tabs (`BroadcastChannel`)** work directly over `localhost` or HTTPS without a backend server.

---

## Prototype Capabilities

- **Interactive 169-Hex Board & Official Draw Rules**: Full official C'escacs rules (`src/core/ruleEngine.ts`, `src/core/drawRules.ts`) including triple pawn advances, 60° oblique moves, 30° captures, en passant (`@` / `@@`), scornful pawn capture, knight jump + ride, elephant trunk + legs, Pegasus/Wyvern without ride, 5 King's Leaps, 19 simple + 5 double castlings, regainable promotions, awaiting promotion (`=&`), forced delayed promotion, C'escacs `2-1` stalemate, insufficient material, 3-fold/5-fold Zobrist repetition, and 50/75-move rules (with TT-safe in-search detection).
- **Four Match Modes & Lifecycle Controls** (`docs/ui-redesign.md`): Switch between **Human–Human**, **Human–Machine**, **Machine–Human**, and **Machine–Machine** (when paused or finished), with `Pause`/`Resume` (plus automatic resume when the human to move plays a move), inline-confirmed `Resign`, `Start`/`Stop` (~750 ms cadence) in Machine–Machine, automatic engine turns with an upper-left `"Computer (...) is thinking..."` indicator keeping the board clearly visible while locked, and `New Game` when finished.
- **Manual & Email Correspondence Play** (**Play** tab, visible in human modes): Enter moves in `CTL-AN` (including numbered email lines such as `1. E7-E13`), copy ready-to-send email drafts, or open a prefilled `mailto:` draft. In `Human–Human`, **Communicate Move by Email** stays available as an alternate second-player input path.
- **Custom Initial Position, `.pdtl` & Full Game Save / Load** (**Setup Position**, **Position** & **Game** tabs): Edit positions visually or via `PDTL`, and save/load `.pdtl` files or complete games (`cescacs-game-v1` JSON / `[InitialPDTL "..."]` transcripts) whenever the game is **Paused** or **Finished** (locked on connected Guest instances). Saving current moves into the **Opening Book** is permitted strictly when **Paused**.
- **Symmetric Host / Guest Multiplayer Sync** (**Multiplayer Network** panel, visible only in `Human–Human`): Pair two instances of this program via WebRTC LAN P2P, Bluetooth LE GATT, Same-Browser Tabs (`BroadcastChannel`), or WebSocket relay; the Host picks White or Black and syncs `ROLE_ASSIGN`, `GAME_SYNC`, `MATCH_STATE`, `MOVE`, and `PDTL_RESET` to the Guest.
- **Variation & Threat Exploration Board** (**Explore Board** button, visible in human modes): Open an isolated sandbox hex board forked from the current position to test variations (8+ moves or unlimited depth), view threatened hanging/defended pieces in every position, inspect best pieces/moves for both players, and undo strictly down to the locked root position (see `docs/exploration-sandbox.md`).
- **CPU / NVIDIA CUDA Batch Evaluation** (**Analysis** tab): Switch at runtime between the local CPU Reference evaluator and the **NVIDIA CUDA (SoA)** worker (`src/adapters/cudaEvaluatorAdapter.ts` + `cuda/cescacs_cuda_server`) and inspect scores from automatic engine searches.

---

## Optional: Building & Running the Native CUDA Evaluator

On a workstation with an NVIDIA GPU (including **GTX 1060 6GB** `sm_61` with CUDA 11.x/12.x, plus embedded PTX for automatic forward-compatibility on newer RTX GPUs):

```bash
cd cuda
make
./cescacs_cuda_server 8787
```

After upgrading to a newer GPU, run `make clean && make GPU_ARCH=native` to emit native SASS for the new card. Then open **Hex Prototype → Analysis**, choose **NVIDIA CUDA (SoA)**, and verify `/health` (`http://127.0.0.1:8787`) so machine turns run on the GPU backend. See `docs/cuda-infrastructure.md` for Dual-Xeon NUMA pinning and the binary `CESC` SoA wire specification.

---

## Architecture & Documentation

```text
.
├── README.md                  # Quickstart & commands to run the prototype
├── context.md                 # Full Clean Architecture, CUDA/Xeon & self-learning spec
├── Usual-search-optimizations.md # Search optimization reference (TT, MVV-LVA/SEE, Killers, History, LMR, PVS, Q-search, Delta, NMP, IIR) & prototype checklist
├── cuda/                      # Native C++17 / CUDA SoA kernel & HTTP bridge daemon
│   ├── cescacs_soa.h          # Binary CESC packet & weights wire layout
│   ├── cescacs_eval.cu        # Coalesced SoA GPU kernel & double-buffered pinned memory
│   ├── cescacs_cuda_server.cpp# Standalone POSIX HTTP server (/health, /evaluate-batch)
│   ├── Makefile
│   └── CMakeLists.txt
├── docs/
│   ├── rules.md               # Official C'escacs piece, pawn, castling & scoring rules
│   ├── notation.md            # Official CTL coordinates, CTL-AN, PDTL & CTL-PGN spec
│   ├── exploration-sandbox.md # Variation exploration board, threat detection & dual forecast
│   ├── networking.md          # Static-web WebRTC LAN, Bluetooth LE & WebSocket transport spec
│   ├── email-and-games.md     # Email correspondence, custom setup, .pdtl & game archive formats
│   ├── cuda-infrastructure.md # CUDA SoA kernel, binary protocol & NUMA workstation guide
│   ├── heuristics-and-learning.md # Heuristic weights, initial values, pins, Quiescence Search & self-learning
│   ├── ml-pipeline-guide.md   # Step-by-step guide (Catalan) to launch the ML training pipeline
│   ├── openings-and-endgames.md # Opening book, Zobrist keys & endgame tablebases spec
│   ├── ui-redesign.md         # Four match modes, lifecycle controls, Host/Guest pairing & UI artifact link
│   ├── custom-ui.md           # Developer guide (Catalan) for replacing the prototype UI
│   └── prompt-sequence.md     # Full history of prompts used to guide the construction of this software
└── src/
    ├── core/                  # Layer 1: Pure domain & rules (zero external dependencies)
    ├── application/           # Layer 2: GameCoordinator & ports
    ├── adapters/              # Layer 3: BoardPresenter, controllers, CPU/CUDA SoA & network adapters
    └── infrastructure/        # Layer 4: Prototype React SVG UI, editors & viewers
```
