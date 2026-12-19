## The minimax negamax and Alpha-Beta pruning

1. **Pure Minimax:** Visits all nodes using two separate functions (`maximize` and `minimize`).
2. **Pure Negamax:** Visits the exact same nodes as Minimax, just using one unified function that negates scores (`-negamax(...)`).
3. **Negamax + Alpha-Beta:** Uses the clean Negamax structure _plus_ `alpha` and `beta` bounds to prune useless branches—visiting the exact same reduced set of nodes as **Minimax + Alpha-Beta**, just with half the code.

## Poda: Les taules de transposició (TT) i Heurística (MVV-LVA)

### 1. Taules de Transposició (TT): El moviment _Hash_ (Prioritat 1)

Una taula de transposició és una memòria cau (una taula _hash_ indexada amb **Zobrist Hashing**) que guarda posicions ja avaluades durant la cerca, juntament amb la profunditat analitzada, la puntuació i **quin va ser el millor moviment trobat** en aquella posició.

- **Com participa en l'ordenació:** Abans de generar o ordenar cap moviment, el motor consulta la taula de transposició per veure si la posició actual ja s'havia vist (per exemple, en una iteració anterior de l'_Iterative Deepening_ o arribant-hi per un ordre de jugades diferent).
- **Prioritat màxima:** Si hi ha un moviment guardat (_TT Move_ o _Hash Move_), s'assigna la puntuació d'ordenació més alta possible (per exemple, `10.000` punts) perquè s'analitzi **el primer de tots**. Si aquest moviment torna a provocar un tall beta (_beta cutoff_), el motor s'estalvia haver d'ordenar i explorar la resta de jugades.

### 2. MVV-LVA: Ordenació de captures (Prioritat 2)

Quan no hi ha moviment de la taula de transposició (o aquest no talla la branca), el motor passa a avaluar les **captures** mitjançant **MVV-LVA** (_Most Valuable Victim - Least Valuable Aggressor_, o "Víctima més valuosa - Atacant menys valuós").

- **La lògica:** És estadísticament molt més probable que una captura sigui bona si capturem una peça molt valuosa utilitzant una peça nostra de poc valor (per exemple, un peó que captura una dama) que a l'inrevés (una dama que captura un peó defensat).
- **Com es calcula:** S'assigna un valor a cada peça (ex: Peó = 100, Cavall/Àlfil = 300, Torre = 500, Dama = 900) i s'aplica una fórmula senzilla:  
    \(\text{Puntuació MVV-LVA}=(\text{Valor\ Víctima}\times 10)-\text{Valor\ Atacant}\)

Exemple pràctic d'ordenació MVV-LVA

Suposem que tenim tres captures disponibles al tauler:

1. **Peó captura Dama:** $(900 \times 10) - 100 = \mathbf{8900}$ _(S'analitza primera)_
2. **Dama captura Dama:** $(900 \times 10) - 900 = \mathbf{8100}$ _(S'analitza segona)_
3. **Dama captura Peó:** $(100 \times 10) - 900 = \mathbf{100}$ _(S'analitza última)_

---

L'escala completa d'ordenació en un motor modern

Perquè tècniques com **PVS** i **LMR** funcionin al màxim rendiment, el motor combina aquests dos elements amb altres heurístiques per als moviments tranquils (no captures) en aquest ordre estricte:

| Ordre  | Tipus de moviment                    | Mecanisme / Heurística                     | Per què va aquí?                                                                                  |
| ------ | ------------------------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| **1r** | **Moviment Hash**                    | **Taula de Transposició**                  | Ja ha demostrat ser el millor en iteracions prèvies.                                              |
| **2n** | **Captures guanyadores / igualades** | **MVV-LVA** (i _SEE_)                      | Guanyen material immediat i solen provocar talls ràpids.                                          |
| **3r** | **Moviments _Killer_**               | **Heurística _Killer_**                    | Jugades tranquil·les que han provocat un tall beta en branques germanes a la mateixa profunditat. |
| **4t** | **Resta de moviments tranquils**     | **Taula d'Història** (_History Heuristic_) | Ordenats segons quantes vegades han funcionat bé globalment durant tota la partida.               |
| **5è** | **Captures perdedores**              | **MVV-LVA / SEE < 0**                      | Sacrificis aparents (ex: Dama per Peó defensat); es deixen pel final.                             |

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
  
   
1. **Quan es guarda un moviment _killer_:** Dins del bucle de cerca (Negamax), quan un moviment provoca un tall beta (`score >= beta`), el motor comprova si és un moviment tranquil (`!move.isCapture() && !move.isPromotion()`). Si ho és, el guarda:
    - Si el moviment ja estava a la primera ranura (`killerMoves[ply][0]`), no cal fer res.
    - Si és nou, desplaça el primer moviment a la segona ranura (`killerMoves[ply][1] = killerMoves[ply][0]`) i col·loca el nou a la primera (`killerMoves[ply][0] = move`).
2. **Quan s'utilitza per ordenar:** A l'hora d'assignar puntuacions per ordenar la llista de moviments a la profunditat `ply`:
    - **Moviment TT (Hash):** `10.000` punts
    - **Captures guanyadores (MVV-LVA):** `8.000` – `9.000` punts
    - **Primer Killer (`killerMoves[ply][0]`):** `7.000` punts
    - **Segon Killer (`killerMoves[ply][1]`):** `6.500` punts
    - **Resta de moviments tranquils (History Heuristic):** `0` – `5.000` punts

### Exemple en pseudocodi

```
// 1. A l'hora de puntuar un moviment per ordenar-lo
int scoreMove(Move move, int ply) {
    if (move == ttMove) return 10000;
    if (move.isCapture()) return 8000 + mvvLvaScore(move);
    
    // Comprovem si coincideix amb algun dels dos killers d'aquest ply
    if (move == killerMoves[ply][0]) return 7000;
    if (move == killerMoves[ply][1]) return 6500;
    
    return historyTable[move.from()][move.to()];
}

// 2. Dins de la funció Negamax, quan es produeix un tall beta
if (score >= beta) {
    if (!move.isCapture() && !move.isPromotion()) {
        // Evitem duplicar el mateix moviment a les dues ranures
        if (killerMoves[ply][0] != move) {
            killerMoves[ply][1] = killerMoves[ply][0];
            killerMoves[ply][0] = move;
        }
    }
    return beta;
}

```

#### Detalls clau per evitar errors

- **Indexar per `ply` (distància des de l'arrel), no per `depth` (profunditat restant):** Si fas servir `Iterative Deepening`, la profunditat restant (`depth`) canvia a cada iteració, mentre que el `ply` (jugada 1, jugada 2, jugada 3 des de la posició actual del tauler) representa exactament el mateix torn i l'estat del tauler.
- **Neteja entre cerques:** Abans de començar una cerca nova per a un nou torn de la partida, convé netejar l'array `killerMoves` (posar-lo a zero) perquè no quedin moviments antics de posicions que ja no existeixen.
- **Interacció amb LMR:** Tal com vam veure abans, els moviments _killer_ se solen **excloure de les reduccions LMR** (o es redueixen menys), ja que tenen una probabilitat molt alta de ser tàcticament rellevants.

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
    int score;

    // Apply LMR if conditions are met: sufficient depth, late move, and quiet move
    if (depth >= 3 && movesSearched >= 4 && !inCheck && !move.isCapture() && !move.isPromotion()) {
        int reduction = 1; // Often calculated dynamically using a log formula
        
        // 1. Reduced-depth zero-window search
        score = -negamax(depth - 1 - reduction, -alpha - 1, -alpha);
        
        // 2. Re-search at full depth if the move unexpectedly improved alpha
        if (score > alpha) {
            score = -negamax(depth - 1, -beta, -alpha);
        }
    } else {
        // Standard full-depth search for early or tactical moves
        score = -negamax(depth - 1, -beta, -alpha);
    }

    unmakeMove(move);
    movesSearched++;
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
int negamax(int depth, int alpha, int beta, bool inCheck) {
    if (depth <= 0) {
        return quiescenceSearch(alpha, beta);
    }

    bool isPV = (beta - alpha > 1);
    int movesSearched = 0;

    // ... Transposition Table lookup & Null Move Pruning go here ...

    MoveList moves = generateAndOrderMoves();

    for (Move move : moves) {
        makeMove(move);
        int score;
        bool givesCheck = isKingInCheck();

        // 1. First move: Full depth, full window
        if (movesSearched == 0) {
            score = -negamax(depth - 1, -beta, -alpha, givesCheck);
        } 
        // 2. Subsequent moves: PVS + LMR
        else {
            bool canReduce = (depth >= 3 && 
                              movesSearched >= 3 && 
                              !inCheck && 
                              !givesCheck && 
                              !move.isCapture() && 
                              !move.isPromotion());

            if (canReduce) {
                // Fetch base reduction from table (clamped to array bounds)
                int R = lmrTable[std::min(depth, 63)][std::min(movesSearched, 63)];

                // Dynamic adjustments
                if (isPV) R--;                  // Reduce less on PV nodes
                if (move.isKiller()) R--;       // Reduce less for killer moves
                
                // Clamp R so we don't drop directly into Quiescence Search (keep at least depth 1)
                R = std::clamp(R, 0, depth - 2);

                // Step 2a: Reduced-depth zero-window search
                score = -negamax(depth - 1 - R, -alpha - 1, -alpha, givesCheck);
            } else {
                // Force Step 2b if move cannot be reduced
                score = alpha + 1; 
            }

            // Step 2b: Full-depth zero-window search (runs if LMR was skipped OR if LMR beat alpha)
            if (score > alpha) {
                score = -negamax(depth - 1, -alpha - 1, -alpha, givesCheck);

                // Step 2c: Full-depth full-window re-search (only needed in PV nodes)
                if (score > alpha && score < beta) {
                    score = -negamax(depth - 1, -beta, -alpha, givesCheck);
                }
            }
        }

        unmakeMove(move);
        movesSearched++;

        if (score >= beta) {
            // Update Killer Moves / History Table here for quiet moves
            return beta; // Beta cutoff
        }
        if (score > alpha) {
            alpha = score;
        }
    }

    return alpha;
}

```

#### Key Implementation Details

- **Preventing Quiescence Drop (`R = std::clamp(R, 0, depth - 2)`):** Make sure `depth - 1 - R` is at least `1`. If LMR reduces the depth all the way to `0`, the search drops straight into Quiescence Search, which can miss quiet tactical threats.
    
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

### Resum en pseudocodi

```
funció AlfaBeta(posició, profunditat, alfa, beta):
    si profunditat == 0:
        retorna CercaEnQuietud(posició, alfa, beta)
    
    per cada moviment en posició.moviments_legals():
        # ... lògica estàndard de Minimax / Alfa-Beta ...

funció CercaEnQuietud(posició, alfa, beta):
    avaluació_actual = AvaluarEstàticament(posició)
    
    si avaluació_actual >= beta:
        retorna beta
    si avaluació_actual > alfa:
        alfa = avaluació_actual

    per cada captura en posició.generar_captures():
        # ... aplicar moviment i cridar recursivament a CercaEnQuietud ...
```

### Optimitzacions habituals per estabilitzar ràpidament

Per evitar que la cerca en quietud s'allargui infinitament amb intercanvis inútils, els motors utilitzen:
• **SEE (Static Exchange Evaluation)**: Calcula ràpidament si una seqüència de captures en una mateixa casella guanya o perd material abans d'explorar-la. Si una captura perd material clarament (per exemple, dama per peó defensat), es poda (Delta Pruning).
• **Aprofundiment iteratiu (Iterative Deepening)**: El motor no cerca directament a profunditat 12, sinó que cerca a profunditat 1, després 2, 3, etc. Això permet ordenar millor els moviments a cada iteració perquè la poda Alfa-Beta sigui molt més ràpida i estigui llesta per aturar-se en qualsevol moment si s'esgota el temps del rellotge.

## Negamax: Null Move Pruning (NMP)

Null Move Pruning (NMP) is a search optimization technique used in chess engines and other two-player turn-based game algorithms to drastically reduce the number of positions evaluated.
It works on a simple assumption: in most positions, making a move is better than doing nothing.

### How It Works

1. **Pass the Turn**: Before generating or searching any legal moves, the engine deliberately forfeits its turn (making a "null move") and gives the opponent a free move.
2. **Reduced-Depth Search**: The engine runs a shallower alpha-beta search (typically reducing the search depth by R = 2 or R = 3 plies) using a narrow "null window" (-beta, -beta + 1).
3. **Beta Cutoff**: If the position is still so strong that the score exceeds beta (a "fail-high") even after giving the opponent two moves in a row, the engine assumes any actual legal move would also beat beta. It immediately prunes the branch and skips searching the remaining moves.

### Basic Implementation (Negamax)

```
// Standard conditions: not in check, sufficient depth, and didn't just make a null move
if (!inCheck && depth >= 3 && allowNullMove) {
    makeNullMove();
    // Search at reduced depth (R = 2) with a zero-window
    int score = -negamax(depth - 1 - 2, -beta, -beta + 1, false);
    unmakeNullMove();

    if (score >= beta) {
        return beta; // Cutoff! Position is too good even if we pass.
    }
}
```

### When to Avoid It (Exceptions & Guards)

Because passing a turn is illegal in games like chess, NMP can introduce tactical blind spots. Engines enforce strict conditions before allowing a null move:
• **In Check**: Passing while in check would leave the king captured on the next ply, which is illegal.
• **Zugzwang Positions**: In zugzwang (common in pawn endgames), any legal move worsens the player's position, meaning passing is actually better than moving. Engines typically disable NMP when only kings and pawns remain or when material is very low.
• **Consecutive Null Moves**: Two null moves in a row simply reset the board state without advancing the game, wasting search time.
• **Principal Variation (PV) Nodes**: Many engines restrict NMP to non-PV nodes to preserve maximum accuracy along the expected best line of play.

### Advanced Variations

• **Adaptive Reduction (R)**: Instead of a fixed reduction of 2 or 3, engines dynamically increase R when the remaining search depth is very high or when the static evaluation is far above beta.
• **Verified Null-Move Pruning**: If a null move fails high in a low-material endgame, the engine conducts a reduced-depth re-search without allowing further null moves to confirm the position isn't a zugzwang.

