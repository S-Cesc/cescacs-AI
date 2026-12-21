# C'escacs: Gestió d'Obertures i Finals de Partida

Aquest document defineix l'arquitectura per gestionar **llibres d'obertures** (*Opening Books*) i **finals de partida / taules retrògrades** (*Endgame Tablebases*) dins la Clean Architecture de C'escacs, aprofitant el servidor Dual Xeon + 256 GB RAM i la GPU CUDA sense acoblar-ho a la Capa 1 (`src/core/`).

---

## 1. Separació per capes (Ports & Adapters)

- **Capa 1 (`src/core/`)**: Només coneix les regles legals (incloent-hi `halfmoveClock`, estat d'enrocs `RKRrkr`, captura al pas/peó esquiu, promocions en espera `=&` i puntuació oficial). No emmagatzema fitxers d'obertures ni taules de finals.
- **Capa 2 (`src/application/`)**: Defineix els ports opcionals de consulta per al motor de cerca:
  - `IOpeningBookPort`: consulta una posició per clau Zobrist o `PDTL` canònic i retorna jugades candidates `CTL-AN` amb pes/freqüència.
  - `ITablebasePort`: consulta posicions de pocs efectius i retorna un resultat exacte (`WIN_3_0`, `LOSS_0_3`, `STALEMATE_WIN_2_1`, `STALEMATE_LOSS_1_2`, `DRAW_1_1`) i distància al mat/ofegat (`DTM`/`DTC`).
- **Capa 3 i 4 (`adapters/` i `infrastructure/`)**: Implementen les lectures en memòria (RAM / HugePages / disc) i la integració amb la cerca CPU i l'avaluació CUDA.

---

## 2. Gestió de les Obertures (*Opening Book*)

### Identificació i transposicions (Hashing Zobrist sobre els camps 1–4 del PDTL)
Efectivament, tota la informació necessària per identificar una posició ja és continguda als **4 primers camps del `PDTL`** (excloent-ne deliberadament el `halfmoveClock` i el `moveNumber` perquè dues seqüències de jugades diferents que arriben a la mateixa posició en un nombre diferent de jugades segueixin coincidint com a transposició).

Per evitar construir i analitzar cadenes `PDTL` a cada node de la cerca, el llibre d'obertures i la *Transposition Table* calculen una **clau Zobrist de 64 bits** combinant mitjançant `XOR` quatre conjunts de claus aleatòries equivalents als camps 1–4 del `PDTL`:
- **Posició de les peces (camp 1 del PDTL)**: taula de `169 × 18` claus aleatòries (9 tipus de peça × 2 colors × 169 hexcacs CTL).
- **Torn actiu (camp 2)**: `1` clau aleatòria (aplicada quan juguen Negres).
- **Drets d'enroc i salt del rei (camp 3, `RKRrkr`)**: `6` claus aleatòries (una per cada bandera vigent: `QR, K, KR` de Blanques i `qr, k, kr` de Negres).
- **Hexcac objectiu de captura al pas (`@` / `@@`) o de peó esquiu (camp 4)**: claus per l'hexcac i línia creuada activa (quan un moviment legal d'aquest tipus és possible).

Aquesta definició permet obtenir **exactament la mateixa clau de 64 bits** tant quan es carrega una entrada des d'un `PDTL` (en construir o consultar el llibre d'obertures) com quan s'actualitza incrementalment en $O(1)$ amb pocs `XOR` (`^=`) durant la cerca a la CPU.

### Construcció i fonts del llibre
- **Importació**: A partir de partides arxivades en format `CTL-PGN` (`[Variant "C'escacs"]`, `[PDTL "..."]`) o JSON (`cescacs-game-v1` quan `initialPdtl === ""`), així com de partides generades per *self-play*.
- **Particularitats tàctiques de C'escacs en obertura**:
  - Els **8 peons amb salt triple inicial** (`B4, C5, D6, E7, G7, H6, I5, K4` i simètrics negres).
  - Els **5 salts del rei** i les **24 combinacions d'enroc** (`KRK`, `KRD`, `KRR`).
  - L'ús de la **cavalcada del cavall (`N`)** i la conservació de la **parella/trio d'alfils dels 3 colors** (`+100` cp).

### Polítiques de selecció i implementació al prototip
- **Mode torneig (`tournament`)**: Escull la jugada amb millor pes i freqüència verificada.
- **Mode *self-play* / entrenament (`selfplay`)**: Aplica mostreig ponderat per temperatura ($w_i^{1/T}$) durant les primeres jugades per generar diversitat d'obertures sense desviar-se cap a errors greus.
- **Posicions inicials personalitzades**: Quan una partida comença des d'un `initialPdtl` no estàndard (`initialPdtl !== ""`), el llibre estàndard es salta directament i el motor entra en cerca CPU + CUDA des de la jugada 1.

### Implementació i format `cescacs-opening-book-v1`
- **Hashing Zobrist (`src/core/zobrist.ts`)**: `computeZobristKey(state)` genera claus deterministes de 64 bits (SplitMix64 sobre `169 × 18` claus peça-hexcac + torn + 6 banderes `RKRrkr` + objectiu al pas/esquiu), i `canonicalPdtl4(state)` extreu els 4 primers camps del `PDTL`.
- **Adaptador, persistència i repertori base calibrat (`src/adapters/openingBookAdapter.ts`)**: `CescacsOpeningBook` implementa `IOpeningBookPort` i desa les entrades a `localStorage` sota la clau `cescacs_opening_book_v1`. Inclou **10 línies inicials verificades** amb pesos calibrats segons els heurístics `weights-v4-troop-phase-threat-qsearch` (prioritzant les estructures de peons oblics/flanc i muralles amb elefant `140–105`, seguides dels salts triples/cavall `85–70`, i reduint els gàmbits primerencs de Pegàs a `45–40` per disciplina d'obertura), la transposició Zobrist exacta `0x1535c6a9ffbc4371`, `recalibrateWithEvaluator(...)` per recalcular pesos amb *Quiescence Search*, importació `CTL-AN` / `CTL-PGN` i persistència JSON `cescacs-opening-book-v1`:
  ```json
  {
    "format": "cescacs-opening-book-v1",
    "hashSpec": "zobrist-64bit-pdtl4-169x18",
    "weightsVersion": "weights-v4-troop-phase-threat-qsearch",
    "entries": [
      {
        "zobristHex": "1535c6a9ffbc4371",
        "canonicalPdtl4": "/28:v/.../ w RKRrkr -",
        "moves": [{ "moveNotation": "I5‐K6", "weight": 140, "openingName": "Obertura de les Ales Obliqües" }]
      }
    ]
  }
  ```
- **Gestor interactiu (`Hex Prototype → Openings`)**: Permet consultar les jugades del llibre per a la posició actual, jugar-les directament (en modes humans quan el tauler no està bloquejat), ajustar pesos (`+10` / `-10`), recalibrar pesos amb `Recalibrate (v4)`, desar la partida en curs com a nova línia (**estrictament permès quan la partida està en estat `Paused`**), importar transcripcions i exportar `cescacs-opening-book-v1.json`.

---

## 3. Gestió dels Finals de Partida (*Endgames & Tablebases*)

### Regles pròpies dels finals a C'escacs
Un motor de C'escacs **no pot reutilitzar heurístics ni taules de finals d'escacs ortodoxos**, per tres regles crítiques:
1. **L'ofegat (*stalemate*) NO és taules (`1-1`)**:
   - Qui ofega el rei rival rep **`2` punts** i l'ofegat **`1` punt** (`2-1` o `1-2`).
   - Tant la cerca CPU com les taules retrògrades han d'ordenar els desenllaços com:
     `Victòria per mat (3-0) > Victòria per ofegat (2-1) > Taules (1-1) > Derrota per ofegat (1-2) > Derrota per mat (0-3)`.
2. **Peó en espera de promoció (`=&`) i promoció diferida forçada**:
   - En finals amb poques peces, un peó que arriba a la vora oposada sense peces recuperables queda bloquejat esperant captura (`=&`).
   - L'índex del final ha de reflectir si el bàndol té peces recuperables fora del tauler; tan bon punt el rival captura una peça, la jugada següent (si no hi ha escac) força automàticament la promoció.
3. **Regla dels 50 / 75 moviments i repeticions (`src/core/drawRules.ts`)**:
   - El comptador `halfmoveClock` (camp 5 del `PDTL`) es reinicia amb qualsevol moviment de peó (incloent-hi salts de 2, 3 o oblics de 60°) o captura. A `50` jugades (`halfmoveClock >= 100`) sense captura ni moviment de peó es detecta taules (`1-1`, reclamable), i a `75` (`halfmoveClock >= 150`) són automàtiques; igualment per repetició triple (`count >= 3`) i quíntuple (`count >= 5`) de la clau Zobrist dins la finestra reversible (`halfmoveClock`), sempre per darrere del mat i l'ofegat `2-1`.
   - Dins la cerca (`alphaBetaSearch.ts`), tant les repeticions (doble dins el camí de cerca o triple acumulada amb l'historial) com `halfmoveClock >= 100` es comproven **abans de la TT** i es marquen com a `hasPathDependency: true` per evitar contaminar la *Transposition Table* o validar talls NMP amb valors dependents del camí.

### Còmput de finals, per Dave McCooey (`cescacs.orgfree.com/ca/the-corner.html`)
A més de les regles oficials de desempat (`3-0` / `2-1` / `1-1`), l'avaluador del motor i `src/core/endgameKnowledge.ts` integren explícitament els resultats computacionals de **Dave McCooey** sobre hexcaquers de 91 i 169 caselles, juntament amb la definició oficial de **Material insuficient**:

1. **Material mínim per fer mat a un Rei solitari (169 hexcacs)**:
   - Cal disposar, com a mínim, d'**una peça major** (`R`, `V` o `D`), o bé d'**una peça mitjana (`G`, Pegàs) + una peça menor (`N` o `J`)**, o d'un peó que pugui coronar.
   - **Material insuficient estricte (`1-1` automàtic)**: sense peons, si un bàndol només té el Rei i l'altre té únicament `K`, `K+N`, `K+J` o `K+E`, el mat és impossible (`0 cp` tant en l'avaluació estàtica com en *Quiescence Search*).
2. **Notable excepció de 169 hexcacs (`K + 2N vs K`) i finals sense mat forçat**:
   - **`K + 2N vs K`**: Tot i que als taulers de 91 caselles (Gliński / McCooey) dos Cavalls poden forçar el mat, **als hexcaquers de 169 caselles de C'escacs NO poden forçar escac i mat** a un Rei solitari.
   - **`K + N + J vs K`** (`0.5%` de posicions amb mat) i **`K + 2J vs K`** (`0.17%`), així com **`K + G vs K`** o finals amb només Elefants (`E`): es consideren material insuficient pràctic (taules pactades o regla de 50/75 jugades) i l'heurístic amorteeix la puntuació cap a `0` per evitar que el motor simplifiqui cap a un empat fals.
3. **Resultats exactes de 3–4 peces extrapolats i propis de C'escacs (`V`, `G`, `D`, `R`, `P`)**:
   - **`K + R vs K`**: Mat forçat (`3-0`).
   - **`K + G + N vs K` i `K + G + J vs K`**: Ambdós poden forçar escac i mat contra un Rei solitari.
   - **`K + R vs K + J`** (`100%` victòria) i **`K + R vs K + N`** (`99.9981%`, només `0.0019%` taules per escac perpetu).
   - **`K + D vs K + R` vs `K + V vs K + R` vs `K + D vs K + G`**:
     - `D` i `V` tenen una potència global similar, però **`K + D vs K + R` no venç de forma sistemàtica** (`4.3%` taules per escac perpetu + `37.2%` taules sense mat).
     - El **Guivern/Drac (`V`) és molt superior a la Dama (`D`) contra la Torre (`R`)**, mentre que **la Dama (`D`) venç clarament el Pegàs (`G`)** i és preferible contra `G`.
   - **`K + P vs K` sense oposició**: El Rei + Peó contra Rei solitari corona sempre que el Rei atacant sigui prou a prop per defensar el peó — **no cal l'oposició** clàssica dels escacs ortodoxos.

### Taules retrògrades en memòria (Dual Xeon + 256 GB RAM)
- **Generació retrògrada per nombre de peces**:
  - Finals bàsics forçats de 3 peces (`K+D vs K`, `K+V vs K`, `K+R vs K`, `K+P vs K`) i de 4 peces (`K+G+N vs K`, `K+G+J vs K`, `K+R vs K+J/N`, `K+V vs K+R`, `K+D vs K+G`, `K+D vs K+R`), excloent-ne els casos reconeguts com a no forçats (`K+2N vs K` en 169 hexcacs, `K+G vs K`) de les cerques de mat forçat.
  - Es generen cap enrere des dels estats terminals (`3-0` i `2-1`) propagant el *Distance-To-Mate / Stalemate* sobre el tauler de 169 hexcacs.
- **Assignació de memòria**:
  - En una estació amb **256 GB de RAM**, les taules comprimides i la *Transposition Table* (32–128 GB) es mantenen residents en memòria mitjançant **Linux HugePages (2 MB / 1 GB)** per a consultes en nanosegons.
  - En màquines amb memòria limitada (ex. 256 MB RAM), el port `ITablebasePort` s'ha de configurar en mode *no-op* o lectura sota demanda des de disc sense carregar taules completes a RAM.

### Coordinació entre Taules de Finals, Cerca CPU i CUDA
- **A l'arrel i nodes interiors**: Si la posició entra dins el límit de peces de `ITablebasePort` (o és material insuficient estricte via `assessMcCooeyEndgame`), la cerca talla la branca immediatament retornant la puntuació exacta (`3-0`, `2-1`, `1-1`, `1-2`, `0-3`) amb bonificació per rapidesa (*DTM/DTC*).
- **Fora de taules de finals**: Les fulles inclouen els ajustos de McCooey dins el canal `endgamePawnDiff` (`endgameKnowledge.ts` → `heuristicFeatures.ts`) i s'envien en lots SoA v3 al servidor CUDA (`CudaEvaluatorAdapter`) o a `CpuReferenceEvaluator`.

