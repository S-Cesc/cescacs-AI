# C'escacs — Clean Architecture & Engineering Context

This document captures the full architectural design, hardware utilization strategy, and self-learning evaluation pipeline for **C'escacs** (hexagonal chess).

---

## 1. System Requirements

1. **Mode-Aware Match Workspace & Exploration Sandbox (GUI — `docs/ui-redesign.md`)**: Visual 169-hex board supporting four modes (`human-human`, `human-machine`, `machine-human`, `machine-machine`), explicit match lifecycle (`paused`/`active`/`finished` with auto-resume on human move, inline-confirmed `Resign`, `Start`/`Stop` for `machine-machine`, and an unobtrusive upper-left computing indicator while locked), plus an isolated **Explore Board** sandbox (`docs/exploration-sandbox.md`) available in human modes.
2. **Text Input, Correspondence (Email) & Persistence**:
   - Manual move input in `CTL-AN` (including numbered email lines) and ready-to-send email drafts (`subject`, `body`, `mailto:`), with **Communicate Move by Email** available as an alternate second-player input in `human-human`.
   - Custom initial board setup (via visual 169-hex editor or `PDTL` string) and save/load of standalone positions (`.pdtl`), gated to `paused`/`finished` (and Host/standalone).
   - Save/load of complete games (`cescacs-game-v1` JSON or `[InitialPDTL "..."]` transcript) storing optional `initialPdtl` (`""` when default) and all subsequent `CTL-AN` moves (gated to `paused`/`finished`); Opening Book line recording gated strictly to `paused`.
3. **Two-Player Host / Guest Network Communication**: Symmetric pairing between two instances of this program synchronizing moves (`MOVE`), position setups (`PDTL_RESET`), full loaded games (`GAME_SYNC`), Host/Guest color assignment (`ROLE_ASSIGN`), and lifecycle transitions (`MATCH_STATE`).
4. **Next-Best-Move Evaluation Engine**: Tree search paired with position evaluation partially accelerated on **NVIDIA CUDA** for maximum throughput.
5. **Self-Improving Heuristics**: Externalized evaluation heuristics that can be tuned or learned via self-play.
6. **Target Workstation Hardware**: Dual-socket **Xeon CPUs**, **256 GB RAM** (note: if constrained to 256 MB, tables must be capped accordingly), and an **NVIDIA CUDA GPU**.

---

## 2. Clean Architecture (Ports & Adapters)

All source code dependencies follow the **Dependency Rule**: outer layers depend on inner layers; the core game domain has **zero external dependencies** (no UI, no network, no CUDA).

```text
+-------------------------------------------------------------------------+
| LAYER 4: FRAMEWORKS & DRIVERS                                           |
|  [Hex Canvas/UI]  [Text Box / CLI]  [WebSocket/WebRTC]  [NVIDIA CUDA]   |
+--------+-----------------+------------------+-----------------+---------+
         |                 |                  |                 |
         v                 v                  v                 v
+--------+-----------------+------------------+-----------------+---------+
| LAYER 3: INTERFACE ADAPTERS                                             |
|  [BoardController] [TextParserCtrl] [NetworkGateway]  [CudaBridge(FFI)] |
|  [BoardPresenter]  [NotationDTOs]   [WireSerializer]  [PinnedBuffers]   |
+--------+-----------------+------------------+-----------------+---------+
         |                 |                  |                 ^
         |                 |                  |                 | (implements)
         v                 v                  v                 |
+--------+-----------------+------------------+-----------------+---------+
| LAYER 2: APPLICATION BUSINESS RULES (Use Cases & Ports)                 |
|  Use Cases: SubmitMove, LoadSetupPosition, QueryLegalMoves,             |
|             ReceiveOpponentMove, FindBestMoves                          |
|  Ports:     <<IGamePresenter>>, <<INetworkTransport>>, <<IBatchEvaluator>> |
+------------------------------------+------------------------------------+
                                     |
                                     v
+------------------------------------+------------------------------------+
| LAYER 1: DOMAIN (Enterprise Business Rules - Zero External Deps)        |
|  [HexCoords (q,r,s)]  [GameState]  [RuleEngine / MoveGen]               |
|  [C'escacs Notation Codec]  [Compact / Bitboard Representation]         |
+-------------------------------------------------------------------------+
```

### Layer 1: Domain (`core/`)
- **Hexagonal Coordinate System (CTL & Axial)**:
  - Official **169-hex regular hexagon** (8 hexes per side, 3 hex colors with colored center `F14`).
  - **CTL Coordinates**: 15 columns (`P, T, A, B, C, D, E, F, G, H, I, K, L, X, Z`) × 29 transversal lines (`0..28`), preserving linear continuity across central column `F`. Even columns hold even lines; odd columns hold odd lines.
  - **Piece Set**: 9 piece types — `P` (Pawn), `E` (Elephant/Halberdier), `J` (Bishop), `N` (Knight), `G` (Pegasus), `R` (Rook), `V` (Wyvern/Dragon), `D` (Queen), `K` (King), plus `[Redefine]` alias support.
- **Entities**:
  - `GameState`: Immutable snapshot of piece placements, active side (`w`/`b`), castling status (`RKRrkr`), en-passant/scornful target, halfmove clock, move number, and move history.
  - `Move`: Origin CTL, destination CTL, piece type, captured piece, promotion (`=Piece` / `=&`), castling (`KRK`/`KRD`/`KRR`), and check indicators (`+`, `+∞`, `+^`, `++`, `#`).
- **Rule Engine, Draw Rules & Threat Analysis**: Computes legal moves, enforces pins and checks, detects checkmate/stalemate (`ruleEngine.ts`), enforces official C'escacs draw rules —insufficient material, 3-fold/5-fold Zobrist repetition, and 50/75-move `halfmoveClock` limits with mate/stalemate priority (`drawRules.ts`)—, and analyzes threatened hanging/defended pieces (`positionAnalysis.ts`). Uses a compact, cache-friendly board layout aligned with the GPU evaluator layout.
- **Official Notation & Game Archive Codecs (`docs/notation.md`, `docs/email-and-games.md`)**:
  - **CTL-AN / CTL-FAN**: Reversible Long Algebraic Notation (`<Piece?><Origin><-|×|*|@|@@><CapPiece?><Dest>[=Promo][Check]`).
  - **PDTL (Position Description by Transversal Lines)**: 6-field position setup string (`/28:v/.../0:V/ w RKRrkr - 0 1`).
  - **CTL-PGN**: Exchange format starting with `[Variant "C'escacs"]`, Seven Tag Roster, `[Redefine]`, `[PDTL]`, comments `{...}`, and variations `(...)`.
  - **Game Archive & Email (`gameArchive.ts`)**: `cescacs-game-v1` JSON (`initialPdtl: ""` when starting from the default position + `moves[]`), `[InitialPDTL "..."]` text transcripts, and email correspondence drafts (`formatMoveForEmail`).

### Layer 2: Application (`application/`)
- **Use Cases**:
  - `QueryAvailableMoves(ctlHex)`: Computes legal targets via `RuleEngine` and notifies `IGamePresenter`.
  - `SubmitLocalMove(moveInput)`: Accepts moves from **either** GUI clicks or CTL-AN text/email input, validates legality, updates `GameState`, refreshes the presenter, and optionally dispatches via `INetworkTransport`.
  - `SetupPositionFromText(pdtlString)`: Parses and validates a **PDTL** initial setup string, resets `GameState`, tracks `initialPdtl` (`""` if default), updates the presenter, and broadcasts `PDTL_RESET`.
  - `LoadGame(initialPdtl, moves)` & `SyncGameToNetwork()`: Replays and validates a full saved game from its optional initial position (`""` if default), updates `BoardViewModel`, and broadcasts `GAME_SYNC` so both GUI and remote peers can continue playing immediately.
  - `ApplyRemoteMove(ctlAnMove)`: Validates incoming network moves through `RuleEngine` before mutating state (never trusting remote peers blindly).
  - `EvaluateBestMoves(budget)` & `analyzePositionForBothSides(state)`: Orchestrates CPU or CUDA batch search (`IBatchEvaluator`) to rank candidate moves for the active side or, in exploration mode (`explorationService.ts`), for both players simultaneously.
- **Ports (Interfaces)**:
  - `IGamePresenter`: Receives immutable `BoardViewModel` updates (including `initialPdtl`, `lastMoveNotation`, `emailDraft`, `transcriptText`, and `gameArchiveJson`).
  - `INetworkTransport`: `sendMove()`, `sendPositionSetup()`, `sendGameSync()`, `subscribe()`.
  - `IBatchEvaluator`: Evaluates a batch of `GameState` positions (implemented by CPU reference or CUDA GPU adapter).
  - `ITranspositionTable` / `ITablebasePort`: Abstracts search cache and endgame lookups.

### Layer 3: Interface Adapters (`adapters/`)
- **BoardController**: Converts board clicks, promotion choices, and castling triggers into Application calls.
- **TextCommandController**: Parses typed/email CTL-AN moves, PDTL setup strings, and saved game archives (`loadGameText`, `loadGame`, `syncGameToPeer`), surfacing algebraic/rule validation errors.
- **BoardPresenter**: Implements `IGamePresenter`. **Separate artifact from BoardUI**—contains zero rendering code and outputs a pure `BoardViewModel` (occupied hexes, 3-color parity, highlighted legal targets, last-move trail, CTL-AN move log, `initialPdtl`, current PDTL, email draft, game archive JSON/transcript, evaluation score, error message).
- **NetworkAdapters (`src/adapters/network/`)**: Implement `INetworkTransport` behind `SwitchableNetworkTransport`, handling `senderId`/sequence idempotency and compact JSON `NetworkMessageDTO` framing (`MOVE`, `PDTL_RESET`, `GAME_SYNC`, `ROLE_ASSIGN`, `MATCH_STATE`) across `WebRtcLanTransport` (with Offer host-color encoding), `WebBluetoothNetworkTransport`, `BroadcastNetworkTransport`, and `WebSocketNetworkTransport`.
- **CudaEvaluatorAdapter**: Packs batches of `GameState` into flat Structure-of-Arrays (SoA) pinned host buffers across an FFI/IPC boundary and maps GPU scores back to domain types.

### Layer 4: Frameworks & Drivers (`infrastructure/`)
- **BoardUI (`HexBoardUI.tsx`, `PositionEditorBar.tsx`, `ExplorationBoardModal.tsx`)**: Mode-aware match toolbar (`human-human`, `human-machine`, `machine-human`, `machine-machine`), upper-left engine thinking indicator without dimming the board, visual 169-hex custom initial position editor, isolated variation/threat exploration sandbox (`Explore Board`), email move controls, `.pdtl` position save/load, and full game archive save/load. Holds zero chess rules.
- **Network Drivers & UI (`NetworkPanel.tsx` — see `docs/networking.md`)**:
  - **Bluetooth**: `WebBluetoothNetworkTransport` (`navigator.bluetooth` GATT Central client with 20-byte chunked JSON framing; note browser GATT Central-only constraint and Chromium/Android requirement).
  - **Same Local Network (Serverless Static Web)**: `WebRtcLanTransport` (`RTCPeerConnection` + `RTCDataChannel` with `iceServers: []` and manual Base64 SDP Offer-Answer exchange, zero server needed), plus `BroadcastNetworkTransport` (`BroadcastChannel`) for same-device tabs.
  - **Optional LAN / Internet Relay**: `WebSocketNetworkTransport` (`ws://` / `wss://`).
- **Hybrid CPU + NVIDIA CUDA Engine**:
  - **CPU**: Tree search (Alpha-Beta / MCTS), move ordering, transposition table lookups.
  - **CUDA**: Batched leaf-node evaluation (256–4,096 boards per launch) using pinned host memory (`cudaMallocHost`), double-buffered CUDA streams (`cudaStream_t`), and coalesced SoA memory access.

---

## 3. Presenter vs. Board UI Separation

`BoardPresenter` (Layer 3) and `BoardUI` (Layer 4) are **two distinct artifacts**:
- **`BoardPresenter`** is pure, framework-agnostic logic implementing `IGamePresenter`. It turns domain results into a `BoardViewModel` and can be unit-tested without any graphics context.
- **`BoardUI`** is pure rendering/input code. It draws `BoardViewModel` onto pixels and passes raw `(x, y)` clicks or keyboard strings to Controllers.

This makes it trivial to run a Web UI, a native desktop UI, a terminal text UI, or a headless test harness against the exact same presenter and domain rules. See `docs/custom-ui.md` for the step-by-step developer guide on replacing the prototype UI with a custom interface.

---

## 4. Heuristics Placement & Self-Learning Architecture

Heuristics are treated as **externalized, versioned data** (`EvaluatorWeights`) injected into an evaluation strategy—never hardcoded inside `RuleEngine` or `.cu` kernels (see `docs/heuristics-and-learning.md`):

1. **Feature Semantics (`core/heuristicFeatures.ts`)**: Piece IDs (`P,E,J,N,G,R,V,D,K`), phase-scaled F14 center distance, 3-color bishop masks (`line % 3`), smooth 3-phase weights (`opening`, `middlegame`, `endgame`), troop structure (pawn chains, elephant walls, islands `>1` open column, initial defended pawn exemption, backward `>3` steps, passed pawns), opening major/medium discipline vs rear support (with Rooks allowed across own court `line <= 8` / `>= 20` for castling), endgame advanced/defended pawns & unused elephant obsolescence, static threatened piece penalties, King special-move rights / strategic safety / castling Rook coordination (`kingSafetyRightsDiff`), King mobility, own court domination, and relative soft pins.
2. **Weights Contract & Initial Baseline (`application/ports.ts`, `adapters/cpuEvaluatorAdapter.ts`)**: `EvaluatorWeights` (`DEFAULT_HEURISTIC_WEIGHTS`, version `weights-v5-king-rights-safety`) starts from official C'escacs piece values in centipawns (`K:20000, D:1600, V:1500, R:1000, G:800, N:400, J:300, E:200, P:100`), `threeBishopBonus: 100`, `centerControlBonusPerRing: 10`, `mobilityWeight: 2`, `kingMobilityWeight: 5`, `ownCourtControlWeight: 4`, `softPinPenaltyWeight: 25`, `troopStructureWeight: 15`, `openingDisciplineWeight: 20`, `endgamePawnWeight: 10`, `threatPenaltyWeight: 3`, and `kingSafetyRightsWeight: 5`.
3. **Alpha-Beta Search, Fast Move Ordering & Leaf Quiescence (`adapters/` + `application/alphaBetaSearch.ts` + `application/quiescenceSearch.ts` + `cuda/`)**:
   - **CPU & CUDA Leaf Evaluators (`CpuReferenceEvaluator`, `CudaEvaluatorAdapter`)**: Provide both full static evaluation (`evaluateSingleSync` / `evaluateBatch` SoA v4) and GPU kernel parity (`__constant__` dynamic weights).
   - **Alpha-Beta Negamax Engine (`searchAlphaBetaWithQuiescence`)**: Iterative Deepening, Principal Variation Search (PVS), 2-way bucketed 64-bit Zobrist Transposition Table (`TranspositionTable`), selective recursive SEE + MVV-LVA, Killers & dense `HistoryTable`, LMR + IIR, Null Move Pruning (NMP), and TT-safe in-search repetition (2-fold within search / 3-fold overall) and 50-move (`halfmoveClock >= 100`) detection via `hasPathDependency` (never polluting TT entries or validating NMP cutoffs with path-dependent draw scores).
   - **Simplified Fast Move Ordering (`evaluatePositionFastForOrdering`)**: Efficient `O(pieces)` static heuristic for interior node move ordering (material, 3-color bishop mask, phase-scaled center, fast opening discipline, `O(1)` local pawn/elephant links, court occupancy) discarding costly mobility/pin/attack-map/island scans reserved for leaves.
   - **Horizon-Reserved Quiescence (`quiescenceAlphaBeta`)**: Invoked exclusively at conflicting Alpha-Beta horizon leaves (in/delivered check with forbidden stand-pat and `+1` extension, promotions, defended captures, or any threatened/hanging friendly piece via `findCriticalThreatHex`/`isOnlyKingDefendingHex` with Delta Pruning and selective SEE); quiet leaves use full static evaluation.

### Learning Pipeline (Headless Layer 4 Driver)

- **Stage A — Texel Tuning**: Run headless self-play from diverse PDTL initial setup strings, collect quiet positions + game results (`3-0`, `0-3`, `1-1`, `2-1`, `1-2`), and optimize linear/feature weights via Adam/L-BFGS minimizing win-probability error.
- **Stage B — TD-Leaf($\lambda$)**: Update shallow heuristic weights from the discrepancy between root evaluation and deeper principal-variation search scores.
- **Stage C — NNUE / Neural Value+Policy**: Train a compact sparse-input network `(piece_type, color, ctl_hex_id)` on GPU over self-play replay buffers, then export quantized (`int8`/`fp16`) weights to the CUDA kernel.
- **Promotion Gate (SPRT Arena)**: A headless match runner pits `weights_candidate` against `weights_current` across swapped colors and varied setups; new weights are promoted only upon passing a statistically significant Elo threshold (Sequential Probability Ratio Test).

---

## 5. Hardware Optimization (Dual Xeon + 256 GB RAM + NVIDIA CUDA)

### Dual-Socket Xeon CPUs
- **Lazy SMP / Tree-Parallel MCTS**: Saturate Xeon cores with parallel search threads while feeding leaf positions into a lock-free batch queue drained by dedicated GPU feeder threads.
- **NUMA & PCIe Affinity**: Pin the GPU batcher thread and `cudaMallocHost` buffers to the **specific CPU socket physically wired to the GPU's PCIe slot** (`lstopo` / `numactl`) to avoid cross-socket UPI/QPI transfers. Use the second socket for concurrent headless self-play/arena workers or pondering.

### 256 GB RAM
- **Massive Lockless Transposition Table (32–128 GB)**: Zobrist-hashed `GameState` cache backed by **Linux HugePages (2 MB / 1 GB)** to eliminate TLB misses and avoid redundant GPU calls.
- **In-Memory Endgame Tablebases & Opening Book**: Keep retrograde endgame tables (`ITablebasePort`, scoring `3-0 > 2-1 > 1-1 > 1-2 > 0-3`) and Zobrist-indexed opening caches (`IOpeningBookPort`) resident in RAM for instant exact lookups (see `docs/openings-and-endgames.md`).
- **Zero-Disk Learning Replay Buffer**: Store tens of millions of self-play positions directly in RAM for high-throughput GPU training mini-batches.
- *(Note: If running on a literal 256 MB RAM machine instead of 256 GB, cap the Transposition Table to 64–128 MB and stream self-play data to disk.)*

---

## 6. Recommended Repository Layout

```text
cescacs/
├── README.md                  # Quickstart & prototype run instructions
├── context.md                 # Architectural context & hardware specification
├── docs/
│   ├── notation.md            # Official C'escacs CTL, CTL-AN, PDTL & CTL-PGN specification
│   ├── rules.md               # Official C'escacs piece, pawn, castling & scoring rules
│   ├── exploration-sandbox.md # Isolated variation board, threat analysis & dual forecast
│   ├── networking.md          # Static web Bluetooth GATT, WebRTC LAN & WebSocket transports
│   ├── email-and-games.md     # Email moves, custom initial setup, .pdtl & game archive formats
│   ├── cuda-infrastructure.md # CUDA SoA binary protocol, GPU kernel & NUMA deployment guide
│   ├── heuristics-and-learning.md # Heuristic weights management, initial values & self-learning
│   ├── ml-pipeline-guide.md   # Step-by-step guide (Catalan) to run the ML training pipeline
│   ├── openings-and-endgames.md # Opening book, Zobrist transpositions & endgame tablebases
│   ├── ui-redesign.md         # Four match modes, lifecycle controls, Host/Guest pairing & UI artifact link
│   ├── custom-ui.md           # Human developer guide for replacing the prototype UI
│   └── prompt-sequence.md     # Full history of prompts guiding this software
├── cuda/                      # Native C++17 / CUDA evaluation server & kernel
│   ├── cescacs_soa.h          # Binary CESC SoA packet & weight wire structs
│   ├── cescacs_eval.cu        # Coalesced SoA GPU kernel, __constant__ tables & pinned buffers
│   ├── cescacs_cuda_server.cpp# Standalone POSIX HTTP/1.1 + CORS server (/health, /evaluate-batch)
│   ├── Makefile               # nvcc build script
│   └── CMakeLists.txt         # CMake CUDA build configuration
└── src/
    ├── core/                  # Layer 1: Pure domain (HexCoords/CTL, GameState, RuleEngine, drawRules, positionAnalysis, endgameKnowledge, staticExchangeEval, PDTL/CTL-AN, gameArchive)
    ├── application/           # Layer 2: Use cases & ports (GameCoordinator, alphaBetaSearch, quiescenceSearch, transpositionTable, historyTable, explorationService, IGamePresenter, INetworkTransport, IBatchEvaluator)
    ├── adapters/              # Layer 3: Controllers, BoardPresenter, NetworkAdapters, CudaSoaCodec, CudaEvaluatorAdapter
    └── infrastructure/        # Layer 4: HexBoardUI, ExplorationBoardModal, PositionEditorBar, EvaluatorPanel, NetworkPanel
```
