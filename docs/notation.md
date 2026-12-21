# C'escacs Official Notation Reference

Source: [cescacs.orgfree.com/en/notation.html](https://cescacs.orgfree.com/en/notation.html) · [cescacs.orgfree.com/ca/notation.html](https://cescacs.orgfree.com/ca/notation.html)

---

## 1. Board Geometry & Orientation

- **169 Hexes**: Regular hexagon with **8 hexes per side** and three longest files of 15 hexes intersecting at the central hex.
- **Three Hex Colors**: **White**, **Black**, and **Colored**, arranged so the central hex (`F14`) is **Colored**.
- **Orientation**: Two vertices point toward the two players:
  - **White** sits at a **Black** vertex so White's King and Queen start on **White** hexes (`G1`, `E1`).
  - **Black** sits at a **White** vertex so Black's King and Queen start on **Black** hexes (`E27`, `G27`).

---

## 2. CTL Coordinate System (Columns and Transversal Lines)

Each hex is uniquely identified without spaces by `<Column><TransversalLine>` (e.g., `F14`, `E1`, `DE27`).

### Columns (15 total, left to right from White)
```text
P  T  A  B  C  D  E  F  G  H  I  K  L  X  Z
```
- The central 11 columns (`A..I, K`) match Gliński's hexagonal chess (omitting `J`), extended on the flanks with `P, T` and `L, X, Z`.
- **`F`** is the central column dividing the **queenside** (`P..E`) and **kingside** (`G..Z`).

### Transversal Lines (29 total, `0` to `28`)
- Numbered from **`0`** (White's court: `F0`) to **`28`** (Black's court: `F28`).
- **`14`** is the **midline** (colored hexes) dividing White's half and Black's half, intersecting `F14` at the center.
- **Parity**:
  - **Even columns** (`T, B, D, F, H, K, X`) contain only **even** lines (`0, 2, 4, ...`).
  - **Odd columns** (`P, A, C, E, G, I, L, Z`) contain only **odd** lines (`1, 3, 5, ...`).
- Unlike Gliński biaxial notation, **CTL preserves linear continuity across the central `F` column** for both orthogonal and diagonal rays.

### Coordinate Deltas (from any hex)
- **Orthogonal (6 directions)**: `(±0 col, ±2 line)` and `(±1 col, ±1 line)`.
  - Example from `F14`: `F12, F16, E13, E15, G13, G15`.
- **Diagonal (6 directions — preserves hex color)**: `(±2 col, 0 line)` and `(±1 col, ±3 line)`.
  - Example from `F14`: `D14, H14, E11, E17, G11, G17`.
- **Knight Jump (12 directions)**: Sum of a diagonal step and an aligned orthogonal step: `(±1 col, ±5 line)`, `(±2 col, ±4 line)`, `(±3 col, ±1 line)`.
- **Knight Ride (Pegasus)**: Repeats the exact same Knight Jump displacement a second time (provided the intermediate landing hex is unoccupied).

---

## 3. Piece Identification Letters

Letters are language-invariant in standard CTL-AN. Uppercase denotes **White** and lowercase denotes **Black** whenever color distinction is required (e.g., in PDTL).

| Piece | Standard Letter | Unicode (CTL-FAN) | Allowed `[Redefine]` Alternatives |
| :--- | :---: | :---: | :--- |
| **Pawn** | `P` (omitted in moves) | `♙` `♟` | — |
| **Elephant (Halberdier)** | `E` | `☖` `☗` | — |
| **Bishop** | `J` | `♗` `♝` | `A`, `B`, `F`, `L` |
| **Knight** | `N` | `♘` `♞` | `C`, `S` |
| **Pegasus** | `G` | `🩐` `🩓` | — |
| **Rook** | `R` | `♖` `♜` | `T` |
| **Wyvern (Dragon)** | `V` | `🩏` `🩒` | — |
| **Queen** | `D` | `♕` `♛` | `Q` |
| **King** | `K` | `♔` `♚` | — |

---

## 4. CTL-AN: Algebraic Move Notation

CTL-AN uses **Reversible Long Algebraic Notation** to eliminate ambiguity on the 169-hex board:

```text
[PieceLetter?][OriginCTL][Separator][CapturedPieceLetter?][DestCTL][=PromoOr&][CheckIndicator]
```

### Move Components
1. **Moving Piece**: Standard piece letter (`E, J, N, G, R, V, D, K`). Omitted for **Pawns**.
2. **Origin CTL**: Starting hex (e.g., `E7`, `G2`, `F0`).
3. **Separator**:
   - `-` (or Unicode hyphen `‐` U+2010): Non-capture move.
   - `×` (U+00D7) or `*` (ASCII input): Capture. (**Never** use the letter `x`).
   - `@`: En passant capture or scornful pawn capture.
   - `@@`: En passant capture on the **first** of two crossed hexes during a triple pawn advance.
4. **Captured Piece**: For captures, prefix the destination hex with the captured piece's letter (omitted when capturing a Pawn, except in the rare flank case of capturing a pawn in promotion).
5. **Destination CTL**: Target hex (e.g., `E13`, `G9`).
6. **Pawn Promotion (`=`)**:
   - `=Piece`: Pawn promotes immediately to an available recoverable piece (e.g., `=D`).
   - `=&`: Pawn reaches the final hex awaiting promotion (no recoverable piece available yet).
   - *Forced delayed promotion*: Written starting with the destination hex + `=Piece` (since there is no origin-to-destination displacement).

### Special Move Exceptions
- **Castling**:
  - `KRK-<ranks>`: Kingside castling (`K` + Kingside `R` + King).
  - `KRD-<ranks>`: Queenside castling.
  - `KRR-<ranks>`: Double castling.
  - Under `[Redefine "T@R"]`, prefixes become `KTK`, `KTD`, `KTT`.
  - Example: `KRD-DE`, `KRK-II`.

### Check, Assessment & Game End Indicators
- **Check Indicators**:
  - `+`: Check.
  - `+∞`: Distant check (from a non-adjacent hex).
  - `+^`: Adjoining check (orthogonally/diagonally adjacent) or Knight check.
  - `++`: Double check.
  - `#`: Checkmate (also terminates the game).
- **Assessment (NAG equivalents)**: `!` (`$1`), `?` (`$2`), `!!` (`$3`), `??` (`$4`), `!?` (`$5`), `?!` (`$6`), `◇` (`$7`, forced/only move).
- **Game Flow Indicators**:
  - `(=)`: Draw offer.
  - `:`: Final recorded move / interruption point (mandatory on last move unless ending in `#`).
- **Results**:
  - `3-0`: White wins.
  - `0-3`: Black wins.
  - `1-1`: Draw.
  - `2-1`: White stalemates Black's King.
  - `1-2`: Black stalemates White's King.
  - `*`: Unfinished game.
- **Continuations**: If starting with Black's move, write `1. …, <BlackMove>` or `1? …, <BlackMove>` if the move number is unknown.

---

## 5. PDTL: Position Description by Transversal Lines

PDTL encodes a complete board position in **6 space-separated fields**:

```text
<BoardLines> <Turn> <CastlingStatus> <EnPassantOrScornful> <HalfmoveClock> <MoveNumber>
```

### Official Initial C'escacs Position (PDTL)
```text
/28:v/27:dk/26:gjg/25:rnnr/24:pejep/23:ppeepp/22:2pjp2/21:3pp3/20:3p3/8:3P3/7:3PP3/6:2PJP2/5:PPEEPP/4:PEJEP/3:RNNR/2:GJG/1:DK/0:V/ w RKRrkr - 0 1
```

### Field Definitions
1. **Positioning of Pieces (`/line:content/.../`)**:
   - Written from line **`28` down to `0`**, bounded by `/`.
   - Empty transversal lines are omitted.
   - Within each line, columns are scanned left-to-right (even lines: `T,B,D,F,H,K,X`; odd lines: `P,A,C,E,G,I,L,Z`).
   - Consecutive empty hexes are encoded as a digit (`1`, `2`, `3`, ...); pieces use uppercase for White and lowercase for Black.
2. **Turn**: `w` (White) or `b` (Black).
3. **Castling & King's Leap Status** (up to 6 chars: White uppercase + Black lowercase):
   - `RKR` / `rkr`: Neither King nor either Rook has moved.
   - `KR` / `kr`: Queen's Rook moved.
   - `RK` / `rk`: King's Rook moved.
   - `K` / `k`: Both Rooks moved, King unmoved.
   - `-`: King moved (`--` if both Kings moved).
4. **En Passant / Scornful Capture Hex**:
   - Double pawn push: `<hex>@<crossedLine>` (e.g., `G15@13`).
   - Triple pawn push: `<hex>@<line1>-<line2>` (e.g., `G13@9-11`).
   - Scornful pawn move: `<hex>` (e.g., `F14`).
   - Otherwise: `-`.
5. **Halfmove Clock**: Integer counter reset on pawn move or capture (used for 50/75-move draw rules).
6. **Move Number**: Starts at `1`, increments after Black's move (`?` if unknown).

---

## 6. CTL-PGN Exchange Format (`.ctl-pgn`)

- **Required First Tag**: `[Variant "C'escacs"]`
- **Game Tags (Seven Tag Roster)**: `Event`, `Site`, `Date` (`YYYY-MM-DD`, using `-`), `Round`, `White`, `Black`, `Result` (plus optional `WhiteAlias`, `BlackAlias`, `WhiteNA`, `BlackNA`, `TimeControl`, `Mode`, `Annotator`, `AnnotatorId`).
- **Minimalist / Study Tags**: `[Id "Cescacs-X01"]`, `[Annotator "Cescacs"]`, `[Model "..."]`, `[Example "..."]`.
- **Piece Letter Redefinition (`[Redefine "..."]`)**:
  - Must appear right before `[PDTL "..."]` (if present) or as the final tag, since it affects both PDTL and CTL-AN.
  - Examples: `[Redefine "A@J, C@N, T@R"]` (Catalan/Spanish/Italian), `[Redefine "B@J, Q@D, W@V"]` (English).
- **Initial & Final Position Tags**: `[PDTL "..."]` (or Catalan `[DPTL "..."]`, placed as the last header tag before moves when starting from a custom/interrupted position) and optional `[PDTL-end "..."]` after the final `[Result "..."]` tag (especially useful for interrupted games `[Result "*"]`).
- **Finalization Tags**: Final `[Result "..."]` line (`3-0`, `0-3`, `2-1`, `1-2`, `1-1`, or `*`), optionally followed by `[Termination "<reason>"]` (e.g., `agreed-draw`, `resignation`, `checkmate`, `stalemate`, `threefold-repetition`, `fifty-move`).
- **Program Identification (`Cescacs-AI`)**: Games written by this program always include `[Annotator "Cescacs-AI"]` and a unique `[Id "Cescacs-AI-..."]`.
- **Comments & Variations**: `{ free comment }` (including nested `{ ... { ... } ... }` comments when comments contain annotated moves) and recursive variations `( ... )`.
- **Minimal Reader Requirement**: Must verify `[Variant "C'escacs"]`, process or reject `[PDTL]`/`[DPTL]`/`[Redefine]`, ignore nested comments/variations and assessment marks (`??`, `?`, `?!`, `!?`, `!`, `!!`), and validate **algebraic coherence** of CTL-AN moves (valid CTL coordinates, piece present at origin, valid target/capture occupancy).
