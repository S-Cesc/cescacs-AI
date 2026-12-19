# C'escacs — Variation & Threat Exploration Sandbox (`Explore Board`)

This document describes the interactive **Variation & Threat Exploration Board** (**Explore Board**) built into the C'escacs GUI. It enables players to branch an isolated sandbox hex board directly from the active game position, test lines at configurable or unlimited depth, inspect all threatened pieces at every step, preview the best pieces to move next for **both** players, and step back without ever modifying or rewinding past the live game state.

---

## 1. Functional Capabilities

### 1.1 Isolated Root Snapshot
- Clicking **Explore Board** in the main prototype toolbar (`HexBoardUI`) invokes `boardController.createExplorationSnapshot()`, which deep-clones the active `GameState` (`board` map and `history`) at depth `0` (`Root`).
- The exploration modal operates strictly locally in memory:
  - It **never** mutates the live `GameCoordinator` state.
  - It **never** dispatches `MOVE`, `PDTL_RESET`, or `GAME_SYNC` messages over `INetworkTransport`.
  - Closing the modal (`Close` button or `Escape` key) returns immediately to the undisturbed live game.

### 1.2 Exploration Depth & Strictly Root-Locked Undo
- **Configurable Depth Limit**:
  - **Unlimited** (default): Explore variations indefinitely (`ply 0, 1, 2, ...`).
  - **8 moves (`16 ply`)**: Enforces an 8-full-move sandbox ceiling.
  - **12 moves (`24 ply`)**: Enforces a 12-full-move sandbox ceiling.
  - **8 ply (`4 moves`)**: Enforces an 8-half-move ceiling.
  - When a numeric cap is active and reached, forward moves are paused until the player steps back or switches to **Unlimited**.
- **Undo & Breadcrumb Locking (`>= Root`)**:
  - Moves played inside the sandbox push nodes onto `historyStack` (`[rootNode, ...exploredNodes]`).
  - **Undo Move** pops the top sandbox step **only when `historyStack.length > 1`**.
  - **Reset to Root** jumps back to index `0`.
  - Clicking any pill/button in **Tested Line (Locked at Root)** jumps directly to that ply index (`Math.max(0, plyIndex)`).
  - By invariant, the player can **never** undo further back than the original live game position (`ply === 0`) from which the sandbox was opened.

### 1.3 Interactive Move Testing
In every sandbox position, both White and Black moves can be tested via:
- Clicking pieces on the 169-hex SVG board and choosing highlighted legal targets (including promotion dialogs for regainable pieces or forced delayed promotions).
- Clicking any available castling code (`KRK`, `KRD`, `KRR`).
- Clicking directly on any move in the **Best Pieces to Move Now** forecast list to advance that line in one click.

---

## 2. Threatened Pieces Detection (Every Position)

Threat analysis runs **synchronously (`0 ms` lag)** on every move, undo, or jump via `analyzeThreatenedPieces(state)` in `src/core/positionAnalysis.ts`:

- **Direct Attacks**: Scans all occupied hexes using `doesPieceAttackHex` (`src/core/ruleEngine.ts`), covering all 9 piece types (`P, E, J, N, G, R, V, D, K`) including Elephant trunk/legs, Knight jumps (excluding non-capturing Knight rides), and Wyvern/Pegasus hybrid rays + jumps.
- **Special Pawn Threats**: Checks active `enPassantField` (`@` / `@@` en passant and orthogonal scornful-pawn captures) via legal capture moves so pawns vulnerable to en passant or scornful capture are also flagged.
- **Defender Counting**: Computes friendly defenders (`getAttackersOfHex(state, coord, piece.color)`) to classify every threatened piece as:
  - **Hanging** (`defendersCount === 0`): Solid crimson ring (`#DC2626`) + `!` badge on the SVG board, ranked first in the threat list.
  - **Defended** (`defendersCount > 0`): Dashed amber ring (`#D97706`) + `!` badge on the SVG board, showing defender count and attacker hexes (`e.g. P · E13 ← N G18`).
- **Sorting**: Threatened pieces are grouped into **White Pieces Threatened** and **Black Pieces Threatened** and sorted by piece priority (`K > D > V > R > G > N > J > E > P`), then undefended status.

---

## 3. Dual-Player Next-Move Forecast (Active & Opponent)

At every sandbox step, `ExplorationBoardModal` triggers `boardController.analyzePositionForBothSides(currentState, 5)` (`src/application/explorationService.ts`):

1. **Alpha-Beta + Horizon Quiescence Evaluation (`searchAlphaBetaWithQuiescence`)**:
   - Runs Iterative Deepening Alpha-Beta search (`maxDepth: 3`, `450ms` budget) for the **side to move** (`activeSideForecast`).
   - Constructs the **other player's immediate perspective** (`{ ...state, turn: opponentOf(state.turn), enPassantField: '-' }`) and runs Alpha-Beta search (`maxDepth: 2`, `350ms` budget) for `otherSideForecast`.
   - Uses fast O(1)/O(pieces) simplified static move ordering inside Alpha-Beta nodes, full static evaluation on quiet horizon leaves, and `quiescenceAlphaBeta` exclusively on conflicting horizon leaves (check, capture of defended piece, or moved piece left threatened), while syncing frontier samples with `IBatchEvaluator` when CUDA is active.
2. **Best Pieces & Candidate Moves (`summarizeMovesAndPieces`)**:
   - Scores each move from its own side's centipawn perspective (`* +1` for White, `* -1` for Black).
   - Aggregates **Best pieces to move** by distinct origin hex + piece type (e.g., `D (F3 → F11) · R (I3 → I9)`) alongside the top 5 candidate moves.
   - Draws **two distinct board arrows** (with an optional toggle for the opponent arrow):
     - **Solid Teal (`#0F766E`)**: Active player's #1 best next move.
     - **Dashed Indigo (`#4338CA`)**: Opponent's #1 best next move / primary threat.
3. **Race-Condition Safety**:
   - An incrementing request sequence guard (`analysisSeqRef`) discards stale async evaluator results if the player clicks or undoes rapidly.

---

## 4. Clean Architecture Placement

| Layer | File | Responsibility |
| :--- | :--- | :--- |
| **01. Domain** | `src/core/positionAnalysis.ts` | Pure `analyzeThreatenedPieces` and `getAttackersOfHex` (reusing exported `doesPieceAttackHex` in `src/core/ruleEngine.ts`). Zero outer dependencies. |
| **02. Application** | `src/application/explorationService.ts` | Pure `analyzeExplorationPosition` orchestrating `IBatchEvaluator` for both active and opponent moves + piece grouping. |
| **02. Application** | `src/application/useCases.ts` | `GameCoordinator.getStateSnapshot()`, `getEvaluatorInfo()`, and `analyzePositionForBothSides()`. |
| **03. Adapters** | `src/adapters/controllers.ts` | `BoardController.createExplorationSnapshot()`, `getEvaluatorInfo()`, and `analyzePositionForBothSides()`. |
| **04. Infrastructure** | `src/infrastructure/ExplorationBoardModal.tsx` | Isolated exploration modal UI, SVG threat/arrow overlays, depth cap selector, root-locked undo stack, and dual forecast panels. |
| **04. Infrastructure** | `src/infrastructure/HexBoardUI.tsx` | **Explore Board** toolbar button and modal lifecycle trigger. |
