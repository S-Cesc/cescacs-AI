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

### Polítiques de selecció
- **Mode torneig / millor línia**: Escull la jugada amb millor puntuació històrica i freqüència mínima verificada.
- **Mode *self-play* / entrenament**: Aplica mostreig ponderat per temperatura (*softmax*) durant les primeres jugades per generar diversitat d'obertures sense desviar-se cap a errors greus.
- **Posicions inicials personalitzades**: Quan una partida comença des d'un `initialPdtl` no estàndard (`initialPdtl !== ""`), el llibre estàndard es salta directament i el motor entra en cerca CPU + CUDA des de la jugada 1.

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
3. **Regla dels 50 / 75 moviments i repeticions**:
   - El comptador `halfmoveClock` (camp 5 del `PDTL`) es reinicia amb qualsevol moviment de peó (incloent-hi salts de 2, 3 o oblics de 60°) o captura. A `50` jugades (100 mitges jugades) sense captura ni moviment de peó es pot reclamar taules (`1-1`), i a `75` són automàtiques; igualment per repetició triple/quíntuple de posició.

### Taules retrògrades en memòria (Dual Xeon + 256 GB RAM)
- **Generació retrògrada per nombre de peces**:
  - Finals bàsics de 3 peces (`K+D vs K`, `K+V vs K`, `K+R vs K`, `K+G vs K`, `K+P vs K`) i de 4–5 peces (`K+J+J vs K`, `K+J+N vs K`, `K+R+P vs K+R`).
  - Es generen cap enrere des dels estats terminals (`3-0` i `2-1`) propagant el *Distance-To-Mate / Stalemate* sobre el tauler de 169 hexcacs.
- **Assignació de memòria**:
  - En una estació amb **256 GB de RAM**, les taules comprimides i la *Transposition Table* (32–128 GB) es mantenen residents en memòria mitjançant **Linux HugePages (2 MB / 1 GB)** per a consultes en nanosegons.
  - En màquines amb memòria limitada (ex. 256 MB RAM), el port `ITablebasePort` s'ha de configurar en mode *no-op* o lectura sota demanda des de disc sense carregar taules completes a RAM.

### Coordinació entre Taules de Finals, Cerca CPU i CUDA
- **A l'arrel i nodes interiors**: Si la posició entra dins el límit de peces de `ITablebasePort`, la cerca talla la branca immediatament retornant la puntuació exacta (`3-0`, `2-1`, `1-1`, `1-2`, `0-3`) amb bonificació per rapidesa (*DTM/DTC*).
- **Fora de taules de finals**: Les fulles continuen enviant-se en lots SoA al servidor CUDA (`CudaEvaluatorAdapter`) o a `CpuReferenceEvaluator`.
