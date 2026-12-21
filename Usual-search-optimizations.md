## The minimax negamax and Alpha-Beta pruning

1. **Pure Minimax:** Visits all nodes using two separate functions (`maximize` and `minimize`).
2. **Pure Negamax:** Visits the exact same nodes as Minimax, just using one unified function that negates scores (`-negamax(...)`).
3. **Negamax + Alpha-Beta:** Uses the clean Negamax structure _plus_ `alpha` and `beta` bounds to prune useless branches—visiting the exact same reduced set of nodes as **Minimax + Alpha-Beta**, just with half the code.

## Poda: Les taules de transposició (TT) i Heurística (MVV-LVA)

### 1. Taules de Transposició (TT): El moviment _Hash_ (Prioritat 1)

Una taula de transposició és una memòria cau (una taula _hash_ indexada amb **Zobrist Hashing**) que guarda posicions ja avaluades durant la cerca, juntament amb la profunditat analitzada, la puntuació i **quin va ser el millor moviment trobat** en aquella posició.

- **Com participa en l'ordenació:** Abans de generar o ordenar cap moviment, el motor consulta la taula de transposició per veure si la posició actual ja s'havia vist (per exemple, en una iteració anterior de l'_Iterative Deepening_ o arribant-hi per un ordre de jugades diferent).
- **Prioritat màxima:** Si hi ha un moviment guardat (_TT Move_ o _Hash Move_), s'assigna la puntuació d'ordenació més alta possible (per exemple, `1.000.000` punts, molt per sobre de qualsevol captura) perquè s'analitzi **el primer de tots**. *Nota:* l'estalvi d'ordenar la resta de jugades només es produeix si s'utilitza **generació per etapes (*staged move generation*)**; si ja s'han ordenat tots els moviments d'entrada, només s'estalvia *explorar-los*.
- **Tipus de fites (*bounds*) i validesa del tall TT:** No es pot retornar directament la puntuació guardada només per haver trobat la posició. Cal comprovar `entry.depth >= remainingDepth` i el tipus de fita emmagatzemada:
  - **`EXACT`** (node PV): puntuació exacta; es pot retornar directament.
  - **`LOWER`** (*fail-high* / tall beta): la puntuació real és `>= entry.score`; només provoca tall si `entry.score >= beta` (o estreny `alpha = max(alpha, entry.score)`).
  - **`UPPER`** (*fail-low* / no ha superat `alpha`): la puntuació real és `<= entry.score`; només provoca tall si `entry.score <= alpha` (o estreny `beta = min(beta, entry.score)`).
  - **Normalització de puntuacions de mat:** Les puntuacions de mat depenen de la distància a l'arrel (`±MATE_SCORE ∓ ply`). Cal convertir-les a distància *des del node actual* en guardar-les i tornar-les a ajustar al `ply` actual en llegir-les.
  - **Col·lisions, reemplaçament i estat exclòs:** Cal verificar la clau completa (o prou bits) per evitar col·lisions Zobrist, aplicar una política de reemplaçament (per exemple *depth-preferred* o *always-replace* en *buckets*) i incloure a la clau Zobrist **torn, drets d'enroc i casella *en passant* / desdenyosa**, però **excloure-hi** el comptador de 50 jugades i el número de moviment per detectar transposicions correctament. Cal anar amb compte amb talls TT en nodes PV i en posicions properes a repeticions o regla de 50 jugades.

### 2. MVV-LVA: Ordenació de captures (Prioritat 2)

Quan no hi ha moviment de la taula de transposició (o aquest no talla la branca), el motor passa a avaluar les **captures** mitjançant **MVV-LVA** (_Most Valuable Victim - Least Valuable Aggressor_, o "Víctima més valuosa - Atacant menys valuós").

- **La lògica:** És estadísticament molt més probable que una captura sigui bona si capturem una peça molt valuosa utilitzant una peça nostra de poc valor (per exemple, un peó que captura una dama) que a l'inrevés (una dama que captura un peó defensat).
- **Com es calcula:** S'assigna un valor a cada peça (ex: Peó = 100, Cavall/Àlfil = 300, Torre = 500, Dama = 900) i s'aplica una fórmula senzilla:  
    \(\text{Puntuació MVV-LVA}=(\text{Valor\ Víctima}\times 10)-\text{Valor\ Atacant}\)
- **Advertència d'escala (especialment a C'escacs):** A C'escacs una Dama val `1600` (`D`), un Guivern `1500` (`V`) i una Torre `1000` (`R`). Amb `× 10`, un `P×D` dona `(1600 × 10) - 100 = 15.900`. Si no s'utilitzen **bandes de puntuació prou separades** (o índexs petits de rang de peça en lloc de centipeons × 10), una captura pot superar erròniament la puntuació del moviment _Hash_ (vegeu la correcció al pseudocodi més avall).

Exemple pràctic d'ordenació MVV-LVA (escacs estàndard)

Suposem que tenim tres captures disponibles al tauler:

1. **Peó captura Dama:** $(900 \times 10) - 100 = \mathbf{8900}$ _(S'analitza primera)_
2. **Dama captura Dama:** $(900 \times 10) - 900 = \mathbf{8100}$ _(S'analitza segona)_
3. **Dama captura Peó:** $(100 \times 10) - 900 = \mathbf{100}$ _(S'analitza última — i si el peó està defensat, `SEE < 0`, baixa al bloc 5è)_

---

L'escala completa d'ordenació en un motor modern

Perquè tècniques com **PVS** i **LMR** funcionin al màxim rendiment, el motor combina aquests dos elements amb altres heurístiques per als moviments tranquils (no captures) en aquest ordre estricte:

| Ordre  | Tipus de moviment                    | Mecanisme / Heurística                     | Per què va aquí?                                                                                  |
| ------ | ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| **1r** | **Moviment Hash**                    | **Taula de Transposició**                  | Ja ha demostrat ser el millor en iteracions prèvies.                                              |
| **2n** | **Captures guanyadores / igualades** | **MVV-LVA** + **SEE >= 0**                 | Guanyen o igualen material immediat i solen provocar talls ràpids.                                |
| **3r** | **Promocions (i sovint escacs)**     | **Valor peça promoguda / geometria escac** | Canvien dràsticament el material o forcen la resposta del rival.                                  |
| **4t** | **Moviments _Killer_**               | **Heurística _Killer_**                    | Jugades tranquil·les que han provocat un tall beta en branques germanes a la mateixa profunditat. |
| **5è** | **Resta de moviments tranquils**     | **Taula d'Història** (_History Heuristic_) | Ordenats segons quantes vegades han funcionat bé globalment durant la cerca.                      |
| **6è** | **Captures perdedores**              | **MVV-LVA amb SEE < 0**                    | Sacrificis aparents (ex: Dama per Peó defensat); es deixen pel final.                             |

## Moviments Killer 

Els **moviments _killer_** (o _Killer Heuristic_) són una tècnica d'ordenació que prioritza **jugades tranquil·les** (que no són captures ni promocions) que han demostrat ser molt fortes en una branca germana a la **mateixa profunditat** de cerca.

### La intuïció darrere del concepte

Imagina que en una posició l'oponent et fa una jugada, i tu trobes una jugada tranquil·la (per exemple, col·locar una torre a una columna oberta o fer un salt de cavall estratègic) que és tan bona que provoca un **tall beta** (_beta cutoff_).

Quan el motor torna enrere i prova una jugada diferent de l'oponent en aquella mateixa posició (una branca germana), és molt probable que **aquella mateixa resposta tranquil·la torni a ser devastadora** i també provoqui un tall beta immediat. Com que no és una captura, **MVV-LVA** no la detectaria, i quedaria enterrada al final de la llista. L'heurística _killer_ la rescata i la posa just després de les captures guanyadores.

---
### Com funciona la implementació

1. **Estructura de dades:** Es crea una matriu bidimensional molt lleugera indexada per la profunditat (`ply`, no la profunditat restant) i per 2 ranures (_slots_). Guardar **dos** moviments _killer_ per profunditat evita que dos moviments bons s'esborrin mútuament contínuament.

```
  Move killerMoves[MAX_PLY][2]; // Normalment MAX_PLY = 64
```
  
   
2. **Quan es guarda un moviment _killer_:** Dins del bucle de cerca (Negamax), quan un moviment provoca un tall beta (`score >= beta`), el motor comprova si és un moviment tranquil (`!move.isCapture() && !move.isPromotion()`). Si ho és, el guarda:
    - Si el moviment ja estava a la primera ranura (`killerMoves[ply][0]`), no cal fer res.
    - Si és nou, desplaça el primer moviment a la segona ranura (`killerMoves[ply][1] = killerMoves[ply][0]`) i col·loca el nou a la primera (`killerMoves[ply][0] = move`).
3. **Quan s'utilitza per ordenar (bandes no solapades):** Per evitar col·lisions d'escala (on en una versió ingènua `8000 + mvvLva(P×D) = 16.900` superaria erròniament `TT = 10.000`, o una captura perdedora `D×P` superaria un *Killer*), cal utilitzar **bandes àmplies i separades**:
    - **Moviment TT (Hash):** `1.000.000` punts
    - **Captures guanyadores / igualades (`SEE >= 0`):** `100.000 + mvvLvaScore(move)`
    - **Promocions:** `90.000 + valor(pecaPromoguda)`
    - **Primer Killer (`killerMoves[ply][0]`):** `80.000` punts
    - **Segon Killer (`killerMoves[ply][1]`):** `75.000` punts
    - **Resta de moviments tranquils (History Heuristic):** `0` – `50.000` punts
    - **Captures perdedores (`SEE < 0`):** `-100.000 + mvvLvaScore(move)`

### Exemple en pseudocodi (corregit)

```
// 1. A l'hora de puntuar un moviment per ordenar-lo (bandes sense solapaments)
int scoreMove(Move move, int ply) {
    if (move == ttMove) return 1000000;

    if (move.isCapture()) {
        int mvv = mvvLvaScore(move);
        if (see(move) >= 0) {
            return 100000 + mvv;   // Captures guanyadores / igualades
        }
        return -100000 + mvv;      // Captures perdedores al final
    }

    if (move.isPromotion()) return 90000 + pieceValue(move.promotion());

    // Comprovem si coincideix amb algun dels dos killers d'aquest ply
    if (move == killerMoves[ply][0]) return 80000;
    if (move == killerMoves[ply][1]) return 75000;

    return std::clamp(historyTable[move.from()][move.to()], 0, 50000);
}

// 2. Dins de la funció Negamax, quan es produeix un tall beta
if (score >= beta) {
    if (!move.isCapture() && !move.isPromotion()) {
        // Evitem duplicar el mateix moviment a les dues ranures
        if (killerMoves[ply][0] != move) {
            killerMoves[ply][1] = killerMoves[ply][0];
            killerMoves[ply][0] = move;
        }
        // Actualització bàsica de la Taula d'Història
        historyTable[move.from()][move.to()] =
            std::min(50000, historyTable[move.from()][move.to()] + depth * depth);
    }
    return beta;
}
```

#### Heurística d'Història (*History Heuristic*)
- La **Taula d'Història** (habitualment `[color][from][to]` o `[piece][to]`) acumula un premi proporcional a `depth * depth` cada vegada que un moviment tranquil provoca un tall beta.
- En motors moderns també s'hi aplica un **càstig (*malus*)** als moviments tranquils provats *abans* del moviment que ha causat el tall beta, i un **envelliment/divisió per 2 (*aging*)** o fórmula de *gravity* per evitar que valors antics saturin la taula.

#### Detalls clau per evitar errors

- **Indexar per `ply` (distància des de l'arrel), no per `depth` (profunditat restant):** Si fas servir `Iterative Deepening`, la profunditat restant (`depth`) canvia a cada iteració, mentre que el `ply` (jugada 1, jugada 2, jugada 3 des de la posició actual del tauler) representa exactament el mateix torn i l'estat del tauler.
- **Validació de legalitat:** Si en una cerca per etapes s'intenta jugar un moviment *Killer* directament abans de generar la resta, cal validar prèviament que sigui legal/pseudo-legal a la posició actual.
- **Neteja entre cerques:** Abans de començar una cerca nova per a un nou torn de la partida, convé netejar l'array `killerMoves` (posar-lo a zero) perquè no quedin moviments antics de posicions que ja no existeixen.
- **Interacció amb LMR:** Tal com es detalla a continuació, els moviments _killer_ se solen **excloure de les reduccions LMR** (o es redueixen menys), ja que tenen una probabilitat molt alta de ser tàcticament rellevants.

## Late Move Reductions (LMR)

Late Move Reductions (LMR) is a search optimization technique that reduces the search depth for moves ordered later in the move list.
It relies on the assumption that a chess engine's move ordering is accurate: the best moves are searched first, so moves appearing later in the list are statistically unlikely to improve alpha or cause a beta-cutoff. By searching these "late" moves at a shallower depth, the engine saves massive amounts of time while still exploring the primary lines deeply.

### How It Works

1. **Order Moves**: At any given node, the engine sorts all legal moves from most promising to least promising (using transposition table moves, captures, killer moves, and history heuristics).
2. **Search Early Moves Normally**: The first few moves (typically the first 3 to 4 moves) are searched at full depth (depth - 1).
3. **Reduce Late Moves**: Once the move counter passes a certain threshold, the engine reduces the remaining search depth by R plies (e.g., depth - 1 - R) and searches using a fast zero-window (-alpha - 1, -alpha).
4. **Re-search on Surprise**: If a reduced move unexpectedly beats alpha (meaning it might actually be a strong move that was poorly ordered), the engine discards the reduced result and re-searches the move at full depth to get an accurate score.

### Basic Implementation (Negamax)

```
int movesSearched = 0;

for (Move move : legalMoves) {
    makeMove(move);
    bool givesCheck = isKingInCheck();
    int score;

    // Apply LMR if conditions are met: sufficient depth, late move, not in/giving check, quiet move
    if (depth >= 3 && movesSearched >= 4 && !inCheck && !givesCheck && !move.isCapture() && !move.isPromotion()) {
        int reduction = 1; // Often calculated dynamically using a log formula
        
        // 1. Reduced-depth zero-window search
        score = -negamax(depth - 1 - reduction, -alpha - 1, -alpha);
        
        // 2. Re-search at full depth if the move unexpectedly improved alpha
        //    (Note: the combined PVS+LMR waterfall below splits this into zero-window first, then full-window)
        if (score > alpha) {
            score = -negamax(depth - 1, -beta, -alpha);
        }
    } else {
        // Standard full-depth search for early or tactical moves
        score = -negamax(depth - 1, -beta, -alpha);
    }

    unmakeMove(move);
    movesSearched++; // Count ONLY legal moves actually searched!
    // ... standard alpha-beta update ...
}
```


### When to Avoid LMR (Safety Conditions)

Reducing depth blindly causes tactical blunders, so engines strictly avoid LMR on moves that are likely to have immediate tactical consequences:
• **Tactical Moves**: Captures and pawn promotions are almost never reduced.
• **Checks & Evasions**: Moves that give check or moves made while currently in check are searched at full depth.
• **Killer & Counter Moves**: Quiet moves that have already proven strong in sibling branches (tracked via the Killer Heuristic) are usually excluded from reductions.
• **Low Depth**: LMR is disabled near the leaves of the search tree (typically when depth < 3).

### Modern LMR Tuning

Modern engines like Stockfish do not use a flat reduction of 1 ply. Instead, they pre-calculate a 2D lookup table indexed by \[depth\]\[moveNumber\] using logarithmic formulas (e.g., $R \approx \ln(\text{depth}) \times \ln(\text{moveNumber}) / 2$). They then adjust R dynamically—increasing it if the move has a poor history score, or decreasing it if the node is on the Principal Variation (PV).

## Principal Variation Search (PVS) also known as NegaScout

Principal Variation Search (PVS)—also known as NegaScout—is an enhancement to standard Alpha-Beta pruning that speeds up the search by assuming the first move searched at any node is already the best move.

Because chess engines sort moves carefully (putting the best move from previous iterations first), the very first move usually establishes a strong alpha bound. PVS exploits this by searching all subsequent moves with a tiny, fast "zero-window" just to prove they are worse, rather than calculating their exact scores.


### How It Works

At any given node, PVS treats the first move differently from the rest of the move list:
1. **First Move (Full Window)**: The engine searches the first move using the normal full window (-beta, -alpha). This establishes the baseline score (alpha) for the Principal Variation (the expected best line of play).
2. **Subsequent Moves (Zero-Window)**: For the 2nd, 3rd, and all remaining moves, the engine assumes they will not beat alpha. It searches them using a zero-window (-alpha - 1, -alpha). Because beta - alpha == 1, the search triggers massive amounts of alpha-beta cutoffs and finishes extremely quickly.
3. **Re-search on Failure**: If a subsequent move unexpectedly beats alpha (score > alpha and score < beta), the assumption was wrong—this move is actually better than the first move. The engine discards the zero-window result and re-searches the move with the full window (-beta, -alpha) to find its true score.


### How PVS Combines with LMR

**PVS and Late Move Reductions (LMR)** fit together naturally because both rely on zero-window searches:
• Move 1: Searched at full depth with a full window.
• Moves 2–3 (or tactical moves): Searched at full depth with a zero-window (PVS).
• Moves 4+ (quiet moves): Searched at reduced depth with a zero-window (PVS + LMR). If it beats alpha, it is re-searched at full depth with a zero-window, and if it still beats alpha, it is re-searched at full depth with a full window.

#### Key Requirement: Move Ordering

PVS only saves time if your move ordering is reliable. If the engine frequently puts a weak move first and a strong move third, PVS will constantly fail its zero-window checks and waste time doing full re-searches—making it slower than standard Alpha-Beta. To make PVS effective, engines always search the Transposition Table (hash) move first, followed by winning captures (MVV-LVA / SEE) and Killer Moves.

## Combine Late Move Reductions (LMR) and Principal Variation Search (PVS)

To combine Late Move Reductions (LMR) and Principal Variation Search (PVS), structure the search loop as a three-stage waterfall: start with a fast, reduced zero-window search, escalate to a full-depth zero-window search if it surprises alpha, and finish with a full-window search only if it is confirmed to be a true new Principal Variation (PV) move.

#### 1. Building the Dynamic Reduction Table

Instead of calculating logarithms during the search, engines pre-compute a 2D lookup table (lmrTable\[depth\]\[moveNumber\]) at startup using natural logarithms. A standard, reliable formula used in many modern engines is:

$$R=\text{base}+\frac{\ln (\text{depth})\times \ln (\text{moveNumber})}{\text{divisor}}$$

- **Base**: Usually 0.5 to 0.75 (controls the minimum reduction).
- **Divisor**: Usually 2.0 to 2.5 (controls how aggressively reductions scale).

### Initialization Example

```
#include <cmath>
#include <algorithm>

int lmrTable[64][64]; // [depth][movesSearched]

void initLMR() {
 for (int depth = 1; depth < 64; depth++) {
  for (int move = 1; move < 64; move++) {
   // Formula: 0.75 + ln(depth) * ln(move) / 2.25
   double r = 0.75 + (std::log(depth) * std::log(move)) / 2.25;
   lmrTable[depth][move] = static_cast<int>(r);
  }
 }
}
```

#### 2. Combining PVS and LMR in the Search Loop

When integrating both techniques, keep track of whether the current node is a **PV Node** (`beta - alpha > 1`) and how many moves have been searched (`movesSearched`).

**The 3-Step Escalation Logic**

1. **First Move (`movesSearched == 0`):** Always searched at **full depth** with the **full window** `(-beta, -alpha)`.
2. **Late Quiet Moves (`movesSearched >= 3`):** Searched with a **reduced depth** (`depth - 1 - R`) and a **zero-window** `(-alpha - 1, -alpha)`.
3. **Re-searches:**
    - If a **reduced** search beats `alpha`, re-search at **full depth** with a **zero-window** to verify the score without the reduction distortion.
    - If a **full-depth zero-window** search beats `alpha` (and we are in a PV node where `score < beta`), re-search at **full depth** with the **full window** `(-beta, -alpha)` to get the exact score.

### Unified Negamax Implementation

```
int negamax(int depth, int alpha, int beta, int ply, bool inCheck, bool allowNullMove) {
    if (depth <= 0) {
        return quiescenceSearch(alpha, beta, ply);
    }

    bool isPV = (beta - alpha > 1);
    int origAlpha = alpha;
    int movesSearched = 0;

    // ... Transposition Table lookup & Null Move Pruning (when !isPV) go here ...

    MoveList moves = generateAndOrderMoves();

    for (Move move : moves) {
        makeMove(move);
        if (isOwnKingInCheck()) { // If using pseudo-legal generation
            unmakeMove(move);
            continue;
        }
        int score;
        bool givesCheck = isKingInCheck();

        // 1. First legal move: Full depth, full window
        if (movesSearched == 0) {
            score = -negamax(depth - 1, -beta, -alpha, ply + 1, givesCheck, true);
        } 
        // 2. Subsequent legal moves: PVS + LMR
        else {
            bool canReduce = (depth >= 3 && 
                              movesSearched >= 3 && 
                              !inCheck && 
                              !givesCheck && 
                              !move.isCapture() && 
                              !move.isPromotion());

            bool runFullZeroWindow = true;
            score = -INF;

            if (canReduce) {
                int R = lmrTable[std::min(depth, 63)][std::min(movesSearched, 63)];
                if (isPV) R--;                  // Reduce less on PV nodes
                if (move.isKiller()) R--;       // Reduce less for killer moves

                // Clamp R so we don't drop directly into Quiescence Search (keep at least depth 1)
                R = std::clamp(R, 0, depth - 2);

                // Step 2a: ONLY run reduced zero-window search if R > 0!
                // (Avoids running depth - 1 twice when R is clamped to 0.)
                if (R > 0) {
                    score = -negamax(depth - 1 - R, -alpha - 1, -alpha, ply + 1, givesCheck, true);
                    runFullZeroWindow = (score > alpha);
                }
            }

            // Step 2b: Full-depth zero-window search (if LMR was skipped, R == 0, or LMR beat alpha)
            if (runFullZeroWindow) {
                score = -negamax(depth - 1, -alpha - 1, -alpha, ply + 1, givesCheck, true);

                // Step 2c: Full-depth full-window re-search (automatically runs only in PV nodes,
                // because in non-PV nodes beta == alpha + 1 so score > alpha implies score >= beta)
                if (score > alpha && score < beta) {
                    score = -negamax(depth - 1, -beta, -alpha, ply + 1, givesCheck, true);
                }
            }
        }

        unmakeMove(move);
        movesSearched++; // Incremented strictly for legal searched moves

        if (score >= beta) {
            // Update Killer Moves / History Table here for quiet moves, and store TT LOWER bound
            return beta; // Fail-hard beta cutoff (or return bestScore for fail-soft)
        }
        if (score > alpha) {
            alpha = score;
        }
    }

    // Critical guard: handle checkmate & stalemate when zero legal moves exist!
    if (movesSearched == 0) {
        return inCheck ? (-MATE_SCORE + ply) : STALEMATE_SCORE; // C'escacs stalemate = -500 (2-1 loss), not 0!
    }

    // Store TT EXACT (if alpha > origAlpha) or UPPER bound (if alpha <= origAlpha)
    return alpha;
}
```

#### Key Implementation Details

- **Preventing Duplicate Full-Depth Searches when `R == 0`:** In the original naive draft, if `R` was clamped to `0` (e.g., `depth == 3`, `isPV`, killer move), Step 2a and Step 2b both searched `depth - 1` with the exact same zero-window. Guarding Step 2a with `if (R > 0)` (and using `bool runFullZeroWindow` instead of the sentinel `alpha + 1` to avoid integer overflow near `INT_MAX`) fixes this cleanly.
- **Preventing Quiescence Drop (`R = std::clamp(R, 0, depth - 2)`):** Make sure `depth - 1 - R` is at least `1`. If LMR reduces the depth all the way to `0`, the search drops straight into Quiescence Search, which can miss quiet tactical threats.
- **Terminal Check (Checkmate / Stalemate):** Never return `alpha` when `movesSearched == 0`. In C'escacs, stalemate (`2-1` / `1-2`) is **not** a draw (`0`)—the stalemated side loses the tiebreak.
- **Fail-Hard vs Fail-Soft & Root Ranking:** Returning `beta` on cutoff is *fail-hard*; returning `bestScore` is *fail-soft* (giving tighter bounds for the TT). Also, at the **root**, a PVS zero-window fail-low does **not** produce an exact score for non-best moves—either search root depth `1` with a full window and preserve prior-depth estimates for fail-low root moves, or use Multi-PV.
- **History Heuristic Adjustments:** Once you add a History Table (which tracks how often a quiet move causes beta-cutoffs across the tree), you can adjust `R` dynamically using `R -= historyScore / divisor`—reducing moves that frequently succeed and reducing poorly performing moves even more.
- **Further Reference:** You can explore additional tuning parameters and edge cases on the Chess Programming Wiki.


## Quiescence Search o cerca en quietud

En un motor d'escacs, el procés d'esperar que una posició s'estabilitzi abans d'avaluar-la es coneix com a cerca en quietud (Quiescence Search).
Aquesta tècnica és fonamental per evitar l'efecte horitzó (horizon effect), un problema greu on el motor atura la cerca en profunditat justa enmig d'un intercanvi de peces i avalua malament la posició (per exemple, creient que va guanyant una dama perquè acaba de capturar-la, sense veure que en el següent moviment l'oponent la recapturarà).

### Com funciona la cerca en profunditat i l'estabilització

El flux de cerca d'un motor tradicional (basat en Minimax amb Poda Alfa-Beta) es divideix en dues fases:

#### 1. Cerca principal (Profunditat fixa o iterativa)

El motor explora l'arbre de variants fins a una profunditat determinada \(D\) (per exemple, 10 mitges jugades o plies), analitzant tots els moviments legals i aplicant tècniques de poda per descartar branques dolentes. Quan arriba a profunditat \(D = 0\), en lloc d'avaluar la posició estàticament de manera immediata, passa a la segona fase.

#### 2. Cerca en quietud (Quiescence Search)

L'objectiu és trobar una posició "tranquil·la" (quiet) on no hi hagi amenaces tàctiques immediates.

- **Moviments considerats**: Només s'analitzen moviments "sorollosos" (noisy moves), principalment captures, promocions de peons i, de vegades, escacs. Els moviments tranquils s'ignoren.
- **Avaluació Stand-Pat**: Abans de fer cap captura, el motor avalua la posició actual. Això serveix com a límit inferior (en un sistema Alfa-Beta), assumint que el jugador que mou no està obligat a capturar si fer-ho empitjora la seva posició.
- **Condició de parada**: Quan ja no queden captures favorables o possibles en la línia, la posició es considera estabilitzada i s'aplica la funció d'avaluació estàtica definitiva (material, estructura de peons, seguretat del rei, etc.).

### Resum en pseudocodi (corregit: prohibició de *stand-pat* en escac)

```
funció AlfaBeta(posició, profunditat, alfa, beta, ply):
    si profunditat == 0:
        # En un motor que reserva Q-search als casos conflictius (com C'escacs):
        si ésConflictiu(posició, últimMoviment):
            retorna CercaEnQuietud(posició, alfa, beta, ply, qDepth=0)
        retorna AvaluarEstàticament(posició)
    
    per cada moviment en posició.moviments_legals():
        # ... lògica estàndard de Negamax / Alfa-Beta ...

funció CercaEnQuietud(posició, alfa, beta, ply, qDepth):
    enEscac = ReiEnEscac(posició)
    legals = posició.moviments_legals()
    si legals és buit:
        retorna enEscac ? (-MATE_SCORE + ply) : STALEMATE_SCORE

    # Límits de seguretat per evitar explosions en escacs/captures repetides
    si qDepth >= MAX_Q_DEPTH:
        retorna AvaluarEstàticament(posició)

    # REGLA CRÍTICA: en escac NO és legal fer "stand-pat"!
    si enEscac:
        per cada evasor en ordenarEvasions(legals):
            puntuació = -CercaEnQuietud(aplicar(posició, evasor), -beta, -alfa, ply + 1, qDepth + 1)
            si puntuació >= beta: retorna beta
            si puntuació > alfa: alfa = puntuació
        retorna alfa

    avaluació_actual = AvaluarEstàticament(posició)
    si avaluació_actual >= beta:
        retorna beta
    si avaluació_actual > alfa:
        alfa = avaluació_actual

    # Inclou captures, promocions i (opcionalment en els primers nivells) escacs
    per cada moviment en generarMovimentsTàctics(posició, legals):
        # Opcional: poda SEE (< 0) i Delta Pruning (no aplicar en finals de promoció)
        puntuació = -CercaEnQuietud(aplicar(posició, moviment), -beta, -alfa, ply + 1, qDepth + 1)
        si puntuació >= beta:
            retorna beta
        si puntuació > alfa:
            alfa = puntuació
    retorna alfa
```

### Optimitzacions habituals dins la cerca en quietud (corregit)

Per evitar que la cerca en quietud s'allargui massa amb intercanvis inútils, convé **no confondre** aquestes dues tècniques diferents:

- **SEE Pruning (*Static Exchange Evaluation*)**: Calcula estàticament si una seqüència d'intercanvis sobre una mateixa casella guanya o perd material abans d'explorar-la (`SEE(move) < 0`, p. ex. Dama captura peó defensat per un peó). Si perd material clarament, es descarta (o s'ordena al final a l'arbre principal).
- **Delta Pruning (*Futility Pruning* en quietud)**: És una tècnica **diferent** del SEE. Comprova si, fins i tot assumint que la captura és gratuïta (sense recaptura), el valor obtingut no arriba a millorar `alfa`: `standPat + valor(peçaCapturada) + margeSeguretat < alfa`. Cal desactivar-la si estem en escac, en promocions o en finals amb peons a punt de coronar.
- **Límit de profunditat / pressupost de nodes (`maxQDepth`, `maxQNodes`)**: Evita que seqüències llargues de captures o escacs es mengin tot el temps de cerca.
- **Prohibició de *stand-pat* en escac + extensió d'evasió**: Quan el rei està en escac, "no fer res" és il·legal; cal ampliar totes les evasions legals per detectar mats i evitar falsos valors estàtics.

*(Nota: L'**Aprofundiment Iteratiu / Iterative Deepening** no és una optimització exclusiva de la cerca en quietud, sinó de la **cerca principal Alfa-Beta**; s'ha mogut a la seva pròpia secció més avall.)*

## Negamax: Null Move Pruning (NMP)

Null Move Pruning (NMP) is a search optimization technique used in chess engines and other two-player turn-based game algorithms to drastically reduce the number of positions evaluated.
It works on a simple assumption: in most positions, making a move is better than doing nothing.

### How It Works

1. **Pass the Turn**: Before generating or searching any legal moves, the engine deliberately forfeits its turn (making a "null move") and gives the opponent a free move (effectively two consecutive moves relative to our last move).
2. **Reduced-Depth Search**: The engine runs a shallower alpha-beta search (typically reducing the search depth by R = 2 or R = 3 plies) using a narrow "null window" (-beta, -beta + 1).
3. **Beta Cutoff**: If the position is still so strong that the score exceeds beta (a "fail-high") even after giving the opponent a free turn, the engine assumes any actual legal move would also beat beta. It immediately prunes the branch and skips searching the remaining moves.

### Basic Implementation (Negamax, corrected)

```
// Standard conditions: not in check, non-PV, sufficient depth, allowNullMove, and static eval >= beta
if (!isPV && !inCheck && allowNullMove && depth >= 3 && hasNonPawnMaterial() && staticEval >= beta) {
    SavedState saved = makeNullMove(); // IMPORTANT: flip turn, CLEAR enPassantField, update Zobrist hash!
    int R = (depth >= 6) ? 3 : 2;
    // IMPORTANT: pass allowNullMove = false to actually forbid consecutive null moves!
    int score = -negamax(depth - 1 - R, -beta, -beta + 1, ply + 1, false, false);
    unmakeNullMove(saved);

    if (score >= beta) {
        // Guard against returning an unverified mate score from a null-move subtree
        return (score >= MATE_BOUND) ? beta : score;
    }
}
```

### When to Avoid It (Exceptions & Guards)

Because passing a turn is illegal in games like chess, NMP can introduce tactical blind spots. Engines enforce strict conditions before allowing a null move:
• **In Check**: Passing while in check would leave the king captured on the next ply, which is illegal.
• **Zugzwang Positions**: In zugzwang (common in pawn endgames), any legal move worsens the player's position, meaning passing is actually better than moving. Engines typically disable NMP when only kings and pawns (and in C'escacs, consider carefully pawns + elephants) remain or when material is very low.
• **Consecutive Null Moves**: Two null moves in a row simply reset the board state without advancing the game, wasting search time — you **must** pass `allowNullMove = false` in the recursive call.
• **En Passant / Scornful Captures & Hash**: `makeNullMove()` **must clear `enPassantField`** (`'-'`) and update the Zobrist key (turn + cleared en passant). In C'escacs this is critical because of `@` and `@@` en passant / scornful pawn captures.
• **Principal Variation (PV) Nodes**: Restrict NMP to non-PV nodes (`!isPV`) to preserve maximum accuracy along the expected best line of play.
• **Static Eval Guard & Mate Scores**: Most modern engines require `staticEval >= beta` before trying NMP and avoid propagating unverified mate scores (`score >= MATE_BOUND`).

### Advanced Variations

• **Adaptive Reduction (R)**: Instead of a fixed reduction of 2 or 3, engines dynamically increase R when the remaining search depth is very high or when `staticEval - beta` is large (e.g., `R = 2 + depth / 6 + min(3, (staticEval - beta) / 200)`).
• **Verified Null-Move Pruning**: If a null move fails high in a low-material endgame, the engine conducts a reduced-depth re-search without allowing further null moves to confirm the position isn't a zugzwang.

---

## Altres optimitzacions habituals no incloses inicialment

Per completar el panorama de tècniques estàndard d'un motor modern de cerca:

1. **Aprofundiment Iteratiu (*Iterative Deepening*, ID):** Cerca seqüencialment a profunditat `1, 2, 3, ..., D`. És una optimització de la **cerca principal** (no de la *Quiescence Search*): omple la TT i millora dràsticament l'ordenació de jugades per a PVS/LMR, a més de permetre aturar-se en qualsevol moment (*anytime search*) quan s'esgota el pressupost de temps.
2. **Finestres d'Aspiració (*Aspiration Windows*):** A partir de profunditat `>= 3` dins de l'ID, cerca amb una finestra estreta `[prevScore - δ, prevScore + δ]` al voltant de la puntuació de la iteració anterior. Només re-cerca amb una finestra més ampla si falla per dalt o per baix.
3. **Poda de Futilitat (*Futility Pruning*) i *Reverse Futility Pruning* (RFP / Static Null Move Pruning):**
   - *RFP (a nodes no-PV prop de les fulles, `depth <= 2..3`)*: si `staticEval - marge(depth) >= beta`, retorna `staticEval` directament.
   - *Futility Pruning (dins el bucle de moviments tranquils a `depth == 1..2`)*: si `staticEval + marge(depth) <= alpha` i la jugada no dona escac ni és tàctica, se salta.
4. **Extensions (*Check Extensions* i *Singular Extensions*):** Allargar la cerca `+1` ply dins l'arbre principal quan es fa/rep escac o quan un únic moviment TT és clarament superior a totes les alternatives (*singular*).
5. **Internal Iterative Deepening / Reductions (IID / IIR):** Si un node PV o *cut-node* a profunditat mitjana/alta no té moviment a la TT, fer una petita reducció (`depth - 1`, *IIR*) o una mini-cerca prèvia (*IID*) per obtenir un bon moviment d'ordenació.
6. **Heurística *Countermove*:** Emmagatzema la resposta tranquil·la que ha causat un tall beta indexada per l'última jugada del rival `[prevFrom][prevTo]`, complementant els *Killers* (indexats per `ply`).
7. **Generació per etapes (*Staged Move Generation*) i comprovació de legalitat perezosa (*Lazy Legality*):** Generar i ordenar primer només el moviment TT, després captures, després *Killers*, i només al final els tranquils; validar `isKingInCheck` després d'aplicar el moviment únicament si no hi ha hagut un tall beta previ.
8. **Detecció de repeticions, regla dels 50 moviments i material insuficient:** Comprovar dins de `negamax` les repeticions per clau Zobrist, `halfmoveClock >= 100` i les regles de material insuficient (a C'escacs, finals de Dave McCooey i ofegat `2-1`/`1-2`).

---

## Check-list d'implementació al prototip actual

Estat actual de l'algorisme (`src/application/alphaBetaSearch.ts`, `quiescenceSearch.ts`, `transpositionTable.ts`, `historyTable.ts`, `src/core/drawRules.ts` i `src/core/staticExchangeEval.ts`):

| # | Tècnica | Estat | Notes d'implementació al prototip |
| - | ------- | ----- | --------------------------------- |
| 1 | **Negamax + Poda Alfa-Beta** | ✅ Incorporat | `negamaxAlphaBeta` amb gestió de mat i ofegat `2-1` de C'escacs (`-500`). |
| 2 | **Taula de Transposició (TT) + Zobrist 64 bits** | ✅ Incorporat | `TranspositionTable` de 2 ranures per *bucket* (`65.536 × 2 = 131.072` entrades), clau `bigint` completa (sense col·lisions d'índex), flags `EXACT`/`LOWER`/`UPPER`, normalització de puntuació de mat per `ply`, *depth-preferred* + *always-replace*, envelliment per generació i neteja si canvia `weightsVersion`. Talls només en nodes no-PV; moviment *hash* reutilitzat a tots els nodes. |
| 3 | **Bandes d'ordenació no solapades** | ✅ Incorporat | `1.000.000` (TT) → `100.000+` (captures `SEE >= 0`) → `90.000+` (promocions) → `80.000 / 75.000` (*killers*) → `0..50.000` (tranquils: història + *check bonus* + delta ràpida) → `-100.000+` (captures `SEE < 0`). |
| 4 | **MVV-LVA** | ✅ Incorporat | Taula `MVV_LVA_TABLE` `9×9` (`0..136`) a `staticExchangeEval.ts`, immune a col·lisions amb la banda TT. |
| 5 | **SEE recursiu complet + filtre selectiu** | ✅ Incorporat | `computeFullRecursiveSee` + `evaluateSelectiveCaptureSee`: només executa SEE recursiu complet si `atacant > víctima` i la víctima està defensada; contempla *X-rays*, *en passant*/desdenyosa i recaptura legal de Rei. |
| 6 | **Moviments *Killer*** | ✅ Incorporat | 2 ranures indexades per `ply`; exclou captures i els tres tipus de promoció de C'escacs (`isPromotionMove`) i s'exclou de LMR. |
| 7 | **Heurística d'Història (*History Heuristic*)** | ✅ Incorporat | `HistoryTable` amb `Int32Array` dens `[color][peça][destí]` (`3.042` entrades, ~12 KB, sense cadenes), actualitzacions simètriques amb gravetat dins `[-4096, +4096]`, *bonus* `+d²×32` i *malus* `-d²×32` a les jugades tranquil·les fallides del node, envelliment `>> 1` entre torns i persistència a `useCases.ts`. |
| 8 | **Tractament unificat de promocions** | ✅ Incorporat | `isPromotionMove` cobreix `promotion`, `awaitingPromotion` i `isDelayedPromotion`: excloses de *killers*, *history*, LMR i *delta pruning*; disparen i s'inclouen a la *quiescence search*. |
| 9 | **Late Move Reductions (LMR)** | ✅ Incorporat | Taula `64×64` precalculada (`computeLmrReduction`); exclou nodes PV, profunditat `< 3`, 3 primers moviments legals, escac propi o donat, captures bones/iguals (`SEE >= 0`), promocions i *killers*. Ajusta `-1` amb bon historial (`>= 800`), `+1` amb mal historial (`<= -1200`), compensa `-1` si s'ha aplicat IIR (`iirApplied`), evita doble cerca quan `R === 0` i acota a `[0, effectiveDepth - 2]`. |
| 10 | **Principal Variation Search (PVS / NegaScout)** | ✅ Incorporat | Cascada de 3 etapes combinada amb LMR; profunditat 1 a l'arrel en finestra completa i preservació d'estimacions prèvies per als *fail-low* de l'arrel. |
| 11 | **Quiescence Search (només fulles conflictives)** | ✅ Incorporat | S'activa per escac rebut/donat, promoció, captura defensada o qualsevol peça pròpia amenaçada/indefensa (`findCriticalThreatHex`, `isOnlyKingDefendingHex`, atacs a la descoberta, defensors retirats i *en passant*/peó esquiu), passant `focusHex` per resoldre primer l'amenaça més valuosa. Prohibeix *stand-pat* en escac (amb extensió d'evasió `+1`) i aplica límits de profunditat/branca/pressupost. |
| 12 | **Delta Pruning dins de Quiescence** | ✅ Incorporat | Ordre estricte: MVV-LVA → *Delta Pruning* (`standPat + guany + 200 < alpha`) → SEE selectiu → exploració recursiva. Es desactiva en escac, en finals amb poques peces/material i en promocions/escacs. |
| 13 | **Null Move Pruning (NMP)** | ✅ Incorporat | `applyNullMove` inverteix el torn, neteja `enPassantField = '-'` (actualitzant el hash Zobrist) i esborra `lastMove`; `R = 2` (`3` des de profunditat 6) i `nullDepth >= 1`. Desactivat en escac, nodes PV, finals amb risc de *Zugzwang* (`isNmpEndgameZugzwang`), moviments nuls consecutius (`allowNullMove = false`), promocions diferides forçades, prop del mat i quan `staticEval < beta + 60`. Retorn *fail-hard* (`beta`) i rebutja el tall si el subarbre nul depèn d'una repetició o regla dels 50 moviments (`!nullRes.hasPathDependency`). |
| 14 | **Aprofundiment Iteratiu (*Iterative Deepening*)** | ✅ Incorporat | Cerca seqüencial `1..maxDepth` amb pressupost de temps/nodes i reordenació de l'arrel a cada iteració. |
| 15 | **Internal Iterative Reductions (IIR)** | ✅ Incorporat | `shouldApplyIir`: redueix `-1` ply si falta moviment TT a profunditat `>= 4` (no-PV) o `>= 6` (PV), mai en escac ni promoció diferida forçada. Usa `effectiveDepth` a les filles, historial i TT, i ho comunica a LMR (`iirApplied`) per evitar doble reducció excessiva. |
| 16 | **Legalitat perezosa (*Lazy Legality*)** | ✅ Incorporat | Generació pseudo-legal i validació `isKingInCheck(nextState, state.turn)` només abans d'explorar cada moviment dins del bucle. |
| 17 | **Material insuficient (McCooey) i ofegat `2-1`** | ✅ Incorporat | Comprovacions de `assessMcCooeyEndgame` i puntuació d'ofegat `-500` dins de la cerca principal i *quiescence*. |
| 18 | **Heurística *Countermove*** | ❌ No incorporat | *Valoració actual:* **benefici modest a curt termini** en el prototip TypeScript (on el factor de ramificació ~60 sobre 169 hexàgons sol limitar la cerca a profunditat 2–4 i hi ha poca reutilització entre branques germanes), però **molt més rendible en el futur motor profund C++/CUDA** (profunditats 8–14+). Si es vol incorporar més endavant, el cost és mínim (`[color+peça][destí]` = `3.042` entrades a la banda `70.000`, excloent captures i promocions) i l'arquitectura ja passa `lastMove: Move | null` a `negamaxAlphaBeta` (quedant a `null` després d'un moviment nul). |
| 19 | **Finestres d'Aspiració (*Aspiration Windows*)** | ❌ No incorporat | Pendent per a iteracions `>= 3` quan es busquin profunditats més altes. |
| 20 | **Futility Pruning / Reverse Futility Pruning (RFP)** | ❌ No incorporat | Poda addicional prop de les fulles no implementada encara. |
| 21 | **Check / Singular Extensions (arbre principal)** | ❌ No incorporat | Només hi ha extensió `+1` d'evasió d'escac dins de *quiescence*. |
| 22 | **Internal Iterative Deepening (IID)** | ❌ No incorporat | Substituït per **IIR** (punt #15), que aconsegueix un efecte similar amb menor sobrecàrrega. |
| 23 | **Generació de moviments per etapes (*Staged Move Generation*)** | ❌ No incorporat | Actualment s'ordena tota la llista de moviments pseudo-legals d'entrada al node. |
| 24 | **Detecció de repeticions i regla dels 50 moviments dins `negamax` (amb seguretat de TT)** | ✅ Incorporat | `src/core/drawRules.ts` + `repetitionStack` a `alphaBetaSearch.ts`: comprova abans de la TT la doble repetició dins el camí de cerca, la triple acumulada amb l'historial de partida (`positionHistoryKeys`) i `halfmoveClock >= 100` (verificant `hasAnyLegalMove` perquè el mat i l'ofegat `2-1` mantinguin prioritat). Propaga `hasPathDependency` per ometre l'escriptura a la TT en entrades dependents del camí (`LOWER` si `bestHasPathDep`; `EXACT`/`UPPER` si `anyChildHasPathDep`; arrel si `iterationHasPathDep`, comptabilitzat a `ttStoresSkippedForPathDep`) i evitar talls NMP falsos. |
| 25 | **Verified NMP / Reducció adaptativa de NMP** | ❌ No incorporat | Actualment s'empra reducció fixa (`R = 2` o `3`) i es desactiva en finals amb risc de *Zugzwang*. |
