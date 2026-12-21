# C'escacs Official Rules Reference

Sources: [cescacs.orgfree.com/index.en.html](https://cescacs.orgfree.com/index.en.html) · [cescacs.orgfree.com/en/castling.html](https://cescacs.orgfree.com/en/castling.html)

---

## 1. Initial Setup & Piece Values

Each player starts with **27 pieces** (total 104 points, plus +1 point when possessing all three Bishops):

| Piece | Code | Count | Relative Value | Movement Summary |
| :--- | :---: | :---: | :---: | :--- |
| **Pawn** | `P` | 11 | 1 | Forward 1 or 2 (anywhere), oblique forward 60° (1 hex), initial 3-step (from 8 hexes excluding `A, F, L`), diagonal 30° capture |
| **Elephant (Halberdier)** | `E` | 4 | 2 | Forward orthogonal 1 or 2 hexes + 4 diagonal legs (`±1 col, ±3 line`); no sideways diagonals |
| **Bishop** | `J` | 3 | 3 | Diagonal slider (6 directions, color-bound; +1 bonus for all 3) |
| **Knight** | `N` | 2 | 4 | 12 Knight jumps (can capture) + 12 Knight rides (double aligned jump, intermediate & target must be empty, no capture) |
| **Pegasus** | `G` | 2 | 8 | Diagonal slider + 12 Knight jumps (cannot ride) |
| **Rook** | `R` | 2 | 10 | Orthogonal slider (6 directions) |
| **Wyvern (Dragon)** | `V` | 1 | 15 | Orthogonal slider + 12 Knight jumps (cannot ride) |
| **Queen** | `D` | 1 | 16 | Orthogonal + diagonal slider (12 directions) |
| **King** | `K` | 1 | — | 1 hex orthogonal or diagonal (12 hexes), plus King's Leap & Castling |

---

## 2. Pawn Special Rules

- **Non-capture moves**:
  - 1 or 2 hexes straight forward along the column (double step is allowed from any hex if the intermediate hex is free).
  - 1 hex orthogonally oblique forward (60°, i.e. `(±1 col, ±1 line)`).
  - **Initial triple move**: 3 hexes straight forward, allowed from the **8 initial pawn hexes excluding columns `A`, `F`, and `L`** (`B4, C5, D6, E7, G7, H6, I5, K4` for White; `B24, C23, D22, E21, G21, H22, I23, K24` for Black). Purely positional: any friendly pawn standing on one of those 8 hexes may make a triple move.
- **Captures**:
  - **Diagonal 30° forward** (`(±1 col, ±3 line)`), preserving hex color.
  - **En passant (`@` / `@@`)**: After an opponent pawn's double or triple move, a pawn whose diagonal 30° capture targets one of the crossed hexes can capture en passant on the immediate reply (`@@` if capturing on the first crossed hex of a triple move).
  - **Scornful pawn capture (`@`)**: When two opposing pawns face each other on consecutive hexes of the same column and one dodges sideways with a 60° oblique move, the opposing pawn may capture it **orthogonally** on the immediate reply by moving onto the dodging pawn's destination hex.
- **Promotion & Pawn Awaiting Promotion**:
  - Reaching any of the **15 hexes on the opponent's back edge** triggers promotion to a **previously captured regainable piece** (`D, V, R, G, N, J` — never `E`). A Bishop (`J`) is only regainable if a Bishop of that same hex color is missing from play.
  - If **no** valid regainable piece is available, the pawn stays as a **pawn awaiting promotion** (`=&`).
  - As soon as a valid regainable piece is captured by the opponent, the player **must** promote the awaiting pawn on their first turn in which they are not in check (without moving any other piece).

---

## 3. King's Leap, Simple Castling & Double Castling

Available only when the **King has not moved** and is **not currently in check**, and the King's destination hex is **not attacked** (neither before nor after the move):

- **King's Leap**: First-move Knight Jump to one of 5 forward hexes (`I5, H6, F6, E5, D2` for White; `I23, H22, F22, E23, D26` for Black). May capture an enemy piece.
- **Simple Castling (19 combinations)**: King leaps to one of the 5 King's Leap hexes (empty) and an unmoved Rook slides along an unobstructed orthogonal path to an empty hex orthogonally adjacent to the King's landing hex.
  - Kingside (`KRK`, 11 moves): `KRK-II, KRK-IK, KRK-IH` (`I5`), `KRK-HIO, KRK-HIOO, KRK-HH, KRK-HG` (`H6`), `KRK-FG, KRK-FE` (`F6`), `KRK-EF, KRK-EE` (`E5`).
  - Queenside (`KRD`, 8 moves): `KRD-DD, KRD-DE` (`D2`), `KRD-HH, KRD-HG` (`H6`), `KRD-FG, KRD-FE` (`F6`), `KRD-EF, KRD-ED` (`E5`).
- **Double Castling (5 combinations)**: Both unmoved Rooks slide orthogonally to empty hexes such that King, King's Rook, and Queen's Rook all end mutually orthogonally adjacent:
  - `KRR-HIH`, `KRR-HGG` (`H6`); `KRR-FGG`, `KRR-FEE` (`F6`); `KRR-EEF` (`E5`).

---

## 4. Scoring & Draws

- **Checkmate**: `3-0` (White) or `0-3` (Black).
- **Stalemate**: Awards **2 points** to the player delivering stalemate and **1 point** to the stalemated player (`2-1` or `1-2`).
- **Draw (`1-1`)**: Mutual agreement, insufficient material, 3-fold/5-fold repetition, or 50/75-move rule without pawn moves or captures.

### Implementation of Official Draw Rules & Search Handling (`src/core/drawRules.ts`, `src/application/alphaBetaSearch.ts`, `src/application/useCases.ts`)

- **Priority Order**: Checkmate (`3-0` / `0-3`) and C'escacs stalemate (`2-1` / `1-2`) **always take priority** over repetition and 50/75-move draw rules.
- **Insufficient Material**: Strict insufficient material per Dave McCooey's 169-hex endgame classification (`assessMcCooeyEndgame`) ends the game immediately as `1-1`.
- **Position Repetition (Zobrist 64-bit, PDTL fields 1–4)**:
  - Uses canonical 64-bit Zobrist keys (`computeZobristKey`) tracking board placement, active turn, `RKRrkr` castling/King's Leap rights, and active en passant / scornful pawn targets, walking backwards in 2-ply steps bounded by `halfmoveClock` (irreversible pawn moves and captures reset the window).
  - **Threefold repetition** (`count >= 3`, claimable) and **Fivefold repetition** (`count >= 5`, automatic) are detected in `detectHistoryDrawRule` and terminate active matches cleanly in `GameCoordinator`.
- **50-Move & 75-Move Rules**:
  - `halfmoveClock` resets to `0` on any pawn move (1-, 2-, 3-step, or 60° oblique) or any capture.
  - **50-move rule** (`halfmoveClock >= 100`, claimable) and **75-move rule** (`halfmoveClock >= 150`, automatic) end the game as `1-1` whenever the side to move still has at least one legal move.
- **In-Search Detection & Transposition Table (TT) Safety**:
  - `searchAlphaBetaWithQuiescence` seeds a `repetitionStack` with the game's prior `positionHistoryKeys` and pushes/pops each child key along the search path.
  - Before probing the TT or evaluating horizon leaves (`ply > 0`, excluding direct null-move nodes), `negamaxAlphaBeta` treats **2-fold repetition within the current search path** OR **3-fold repetition across game history + search path** OR `halfmoveClock >= 100` as a `0 cp` draw (only after verifying `hasAnyLegalMove(state)` so mate/stalemate still wins).
  - Because Zobrist keys intentionally exclude `halfmoveClock` and path history, every score derived from a repetition or 50-move hit is tagged `hasPathDependency: true`:
    - **TT Store Guard**: `LOWER` bounds skip TT storage if `bestHasPathDep`; `EXACT`/`UPPER` bounds skip TT storage if `anyChildHasPathDep`; root `EXACT` skips TT storage if `iterationHasPathDep` (tracked via `ttStoresSkippedForPathDep`).
    - **Null Move Pruning Guard**: NMP cutoffs are rejected whenever the null-move subtree depended on a repetition or 50-move score (`!nullRes.hasPathDependency`).

