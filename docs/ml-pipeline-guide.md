# C'escacs: Guia Pas a Pas del Pipeline d'Aprenentatge Automàtic

Aquesta guia explica detalladament tot el procés pràctic per preparar, arrencar, executar i validar el **pipeline d'aprenentatge automàtic** de C'escacs (generació de partides *self-play*, ajust de pesos heurístics amb **Texel Tuning** i **TD-Leaf($\lambda$)**, validació estadística mitjançant **SPRT Arena**, entrenament opcional **NNUE** en GPU i desplegament final a producció).

---

## 1. Estat actual del repositori: què ja tens llest i què cal desplegar

Abans d'engegar l'entrenament, convé tenir clar quines peces ja són operatives dins el projecte i quins scripts de **Capa 4 (drivers CLI *headless*)** has d'executar o incorporar al teu servidor d'entrenament:

### Ja implementat i verificat al repositori
- **Domini i motor de regles (`src/core/ruleEngine.ts`, `src/core/zobrist.ts`, `src/core/endgameKnowledge.ts`)**: regles completes de 169 hexcacs, notació `PDTL` / `CTL-AN` (`src/core/notation.ts`), claus Zobrist de 64 bits i finals teòrics de Dave McCooey.
- **Extractor de característiques (`src/core/heuristicFeatures.ts`)**:
  - `extractPositionHeuristicFeatures(state)` calcula tot el vector heurístic (`mobilityDiff`, `kingMobilityDiff`, `ownCourtDiff`, `softPinDiff`, `troopStructureDiff`, `openingDisciplineDiff`, `endgamePawnDiff`, `threatPenaltyDiff` i fases contínues).
  - `evaluatePositionFastForOrdering(state)` i `scoreMoveFastIncremental(...)` proporcionen ordenació ràpida $O(\text{peces})$ / $O(1)$ per a l'arbre Alfa-Beta.
- **Motor de cerca (`src/application/alphaBetaSearch.ts`, `src/application/quiescenceSearch.ts`)**: `searchAlphaBetaWithQuiescence` (Negamax Alfa-Beta + PVS + TT Zobrist + *Quiescence Search* reservada a les fulles conflictives).
- **Contracte extern de pesos (`src/application/ports.ts`, `src/adapters/cpuEvaluatorAdapter.ts`)**: interfície `EvaluatorWeights` i línia base inicial `DEFAULT_HEURISTIC_WEIGHTS` (`weights-v4-troop-phase-threat-qsearch`).
- **Servidor natiu NVIDIA CUDA (`cuda/`)**: `cescacs_cuda_server.cpp` + `cescacs_eval.cu` + protocol binari `CESC` v3 (`src/adapters/cudaSoaCodec.ts`, `src/adapters/cudaEvaluatorAdapter.ts`). **Accepta qualsevol vector `EvaluatorWeights` dinàmicament per HTTP binari sense haver de recompilar el codi `.cu`.**
- **Llibre d'obertures recalibrable (`src/adapters/openingBookAdapter.ts`)**: mètode `recalibrateWithEvaluator(evaluator)` per actualitzar les puntuacions del llibre quan s'aproven pesos nous.

### Drivers CLI *headless* a preparar (Capa 4)
- El repositori conté tota la infraestructura del motor i de la GPU, però **no inclou encara executables CLI predefinits** per a *self-play* massiu ni optimitzadors en disc. Per completar el pipeline cal disposar de 4 scripts *headless* (Node/`tsx` connectats al codi `src/` i Python/PyTorch per a l'optimització numèrica):
  1. **Generador de *self-play*** (`selfplay-worker`): juga partides automàtiques i desa posicions tranquil·les + característiques + resultat oficial en `.jsonl`.
  2. **Ajustador Texel / TD-Leaf** (`train-weights`): optimitza `EvaluatorWeights` minimitzant l'error sigmoïdal.
  3. **Àrbitre SPRT** (`sprt-arena`): enfronta `weights_candidate` contra `weights_current` amb colors intercanviats.
  4. **Entrenador NNUE (Opcional)** (`train-nnue`): entrena una xarxa neuronal dispersa en PyTorch amb GPU.

---

## 2. Pas 1 — Preparació de l'entorn i del maquinari

El pipeline està pensat per a una estació de treball Linux amb **Dual Xeon**, **RAM àmplia** (idealment 64–256 GB) i **GPU NVIDIA CUDA** (compatible des de **GTX 1060 6GB `sm_61`** fins a RTX modernes).

### 2.1 Programari necessari
1. **Node.js 20+ i npm 10+** (al projecte ja hi ha `tsx` instal·lat per executar TypeScript directament des de terminal).
2. **Compilador C++17 (`g++`) i CUDA Toolkit 11.x o 12.x (`nvcc`)**:
   - Si utilitzes una **GTX 1060**, mantén CUDA 11.x o 12.x (suport natiu de Pascal `sm_61`).
3. **Python 3.10+ amb entorn virtual** per a optimització i NNUE:
   ```bash
   python3 -m venv .venv-ml
   source .venv-ml/bin/activate
   pip install --upgrade pip
   pip install numpy scipy torch
   ```
4. **Utilitats NUMA (per a servidors Dual Xeon)**:
   ```bash
   sudo apt-get update && sudo apt-get install -y numactl hwloc
   ```

### 2.2 Verificar dependències del projecte i topologia del sistema
Des de l'arrel del repositori:
```bash
npm install
npm run lint          # Verifica TypeScript
nvidia-smi            # Comprova GPU detectada i versió de driver/CUDA
nvidia-smi topo -m    # Mostra a quin node NUMA està connectada la GPU PCIe
numactl --hardware    # Mostra els nodes NUMA i memòria de cada sòcol Xeon
```

---

## 3. Pas 2 — Compilar i arrancar el dimoni NVIDIA CUDA (`cescacs_cuda_server`)

Tot i que pots generar *self-play* inicial només amb `CpuReferenceEvaluator`, el servidor CUDA et permet avaluar lots de 256 a 4.096 taulers en microsegons amb paritat bit a bit respecte a la CPU.

### 3.1 Compilar el servidor
```bash
cd cuda
# Compilació per defecte: GTX 1060 (sm_61) + PTX compatible amb RTX modernes
make

# Opcional: si tens una RTX 30xx/40xx/50xx i vols codi natiu específic:
# make clean && make GPU_ARCH=native
cd ..
```

### 3.2 Arrancar amb afinitat NUMA correcta
Suposant que `nvidia-smi topo -m` indica que la GPU penja del node NUMA `0`:
```bash
numactl --cpunodebind=0 --membind=0 ./cuda/cescacs_cuda_server 8787
```
*(En una estació d'un sol sòcol, executa simplement `./cuda/cescacs_cuda_server 8787`.)*

### 3.3 Verificar el servei
En una segona terminal:
```bash
curl -s http://127.0.0.1:8787/health
```
Ha de retornar JSON amb `"ok": true`, `deviceName`, `multiProcessorCount`, `computeCapability` i `totalGlobalMemBytes`. També ho pots validar visualment des de la web a **Hex Prototype → Analysis → NVIDIA CUDA (SoA) → Check /health**.

---

## 4. Pas 3 — Construir el corpus d'obertures inicials (`training/openings.pdtl`)

Si totes les partides d'entrenament comencen sempre des de la mateixa posició inicial, el motor generarà milers de còpies repetides i farà *overfitting*.

Crea un directori `training/` i genera un conjunt d'entre **200 i 2.000 posicions d'obertura diverses** en format `PDTL` (`1 línia = 1 cadena PDTL`):
1. **Línies canòniques del llibre d'obertures**: exporta les posicions finals de `CescacsOpeningBook` (`src/adapters/openingBookAdapter.ts`).
2. **Obertures aleatòries controlades (4 a 6 *plies*)**:
   - Parteix d'`INITIAL_CESCACS_PDTL` (`src/core/gameState.ts`).
   - En cada ply, tria un moviment legal (`generateAllLegalMoves`) que **no** perdi material immediatament (filtra amb `searchAlphaBetaWithQuiescence` a profunditat 1–2 i rebutja moviments amb caiguda > `150 cp`).
   - Deduplica mitjançant `formatZobristHex(computeZobristKey(state))` (`src/core/zobrist.ts`).
   - Desa les posicions resultants amb `serializePdtl(state)` (`src/core/notation.ts`) a `training/openings.pdtl`.

---

## 5. Pas 4 — Generar dades mitjançant *Self-Play* *headless*

Cada treballador *headless* executat amb `npx tsx` importa directament `searchAlphaBetaWithQuiescence`, `extractPositionHeuristicFeatures`, `needsQuiescenceResolution`, `validateAndApplyMove` i `CpuReferenceEvaluator` / `CudaEvaluatorAdapter`.

### 5.1 Configuració recomanada per partida
- **Profunditat de cerca per jugada**:
  - Fase d'exploració ràpida (Texel inicial): `maxDepth: 2`, `timeBudgetMs: 350..600`, `maxQDepth: 4`.
  - Fase d'alta qualitat (TD-Leaf / dades finals): `maxDepth: 3`, `timeBudgetMs: 900..1500`.
- **Diversitat estocàstica controlada**:
  - En els primers 6–8 moviments després de la PDTL inicial, tria aleatòriament entre els 2–3 millors candidats que estiguin dins d'un marge de `<= 25 cp` respecte a la millor jugada (*temperature sampling*). A partir de la jugada 8, juga sempre la jugada `#1`.
- **Límits de partida i adjudicació oficial C'escacs**:
  - Escac i mat: `3-0` (o `0-3`).
  - Ofegat: `2-1` (o `1-2`) — el bàndol que ofega guanya `2-1`.
  - Taules per material insuficient (`assessMcCooeyEndgame(state).isStrictInsufficientMaterial`), regla dels 50 moviments (`halfmoveClock >= 100`) o repetició de clau Zobrist (`>= 3` cops): `1-1`.
  - Límit màxim de jugades (p. ex. `220` *plies*) per evitar bucles infinits: adjudicar segons avantatge sostingut (`>= +600 cp` durant 6 *plies* → `3-0`, en cas contrari `1-1`).

### 5.2 Filtre de posicions i format del *dataset* (`training/selfplay.jsonl`)
No desis cada jugada consecutiva sense filtrar (les posicions adjacents estan molt correlacionades) ni posicions enmig d'un intercanvi tàctic:
1. **Només posicions tranquil·les**: descarta la posició si `isKingInCheck(state, state.turn)` o si `needsQuiescenceResolution(...)` era actiu al moviment previ.
2. **Submostreig**: mostra aproximadament el 25%–35% de les posicions tranquil·les de cada partida (o una de cada 3 jugades), saltant els primers 4 *plies*.
3. **Registre per línia JSONL**:
   - `zobrist`: clau hex de 64 bits (per deduplicar entre treballadors).
   - `result`: valor numèric del resultat oficial des de la perspectiva de les **Blanques**:
     - `3-0` → `1.0`
     - `2-1` → `0.75`
     - `1-1` → `0.50`
     - `1-2` → `0.25`
     - `0-3` → `0.00`
   - `searchCp`: puntuació retornada per Alfa-Beta (perspectiva Blanques, en centipeons).
   - `features`: vector exacte extret amb `extractPositionHeuristicFeatures(state)` juntament amb els recomptes materials `[P, E, J, N, G, R, V, D]` (`w - b`), `threeBishopDiff` (`+1 / 0 / -1`), `rawCenterWeighted`, i `mccooeyFixedCp` (`endgameAssessment.adjustmentCp`).

### 5.3 Execució paral·lela en Dual Xeon
Si tens 32 fils CPU (16 per sòcol) i una GPU al node NUMA 0:
- Llança **N-2 processos en paral·lel** (p. ex. 14 processos al node NUMA 1 i 12 processos al node NUMA 0) escrivint cadascun en un fitxer separat `training/shards/worker_01.jsonl ... worker_26.jsonl`:
  ```bash
  mkdir -p training/shards
  for i in $(seq 1 12); do
    numactl --cpunodebind=0 npx tsx scripts/selfplay_worker.ts --seed=$i --games=1000 --out=training/shards/w_$i.jsonl &
  done
  for i in $(seq 13 26); do
    numactl --cpunodebind=1 npx tsx scripts/selfplay_worker.ts --seed=$i --games=1000 --out=training/shards/w_$i.jsonl &
  done
  wait
  cat training/shards/*.jsonl > training/selfplay_raw.jsonl
  ```
- **Volum recomanat**:
  - Primera iteració de validació: **5.000 partides** (~200.000 posicions netes).
  - Entrenament estable de pesos lineals (*Texel*): **20.000 – 50.000 partides** (~1M–2,5M posicions).

---

## 6. Pas 5 — Etapa A: Optimització de pesos amb Texel Tuning

L'objectiu del **Texel Tuning** és trobar el vector de pesos $w$ (`EvaluatorWeights`) que fa que l'avaluació estàtica s'ajusti al màxim al resultat real de les partides.

### 6.1 Model matemàtic exacte compatible amb `CpuReferenceEvaluator` i `cescacs_eval.cu`
Gràcies a `extractPositionHeuristicFeatures(state)`, cada posició $i$ té una descomposició lineal exacta en 18 paràmetres entrenables (mantenint `material.K = 20000` fix):

$$\text{eval}_w(s_i) = \sum_{p \in \{P,E,J,N,G,R,V,D\}} w_{\text{mat},p} \cdot \Delta\text{count}_{p,i} + w_{3J} \cdot \Delta 3J_i + w_{\text{center}} \cdot \text{centerUnits}_i + \sum_{k=1}^{8} w_k \cdot f_{k,i} + \text{mccooeyFixedCp}_i$$

On $f_{1..8}$ corresponen exactament als pesos de `EvaluatorWeights`:
`mobilityWeight`, `kingMobilityWeight`, `ownCourtControlWeight`, `softPinPenaltyWeight`, `troopStructureWeight`, `openingDisciplineWeight`, `endgamePawnWeight` i `threatPenaltyWeight`.

La funció de pèrdua sigmoïdal a minimitzar sobre totes les posicions $i = 1 \dots N$ és:

$$\mathcal{L}(w, K) = \frac{1}{N} \sum_{i=1}^{N} \left( y_i - \sigma\!\left(\frac{K \cdot \text{eval}_w(s_i)}{400}\right) \right)^2 + \lambda_{reg} \sum_j (w_j - w_{j,\text{base}})^2$$

1. **Subpas 5.1 — Calibrar l'escala $K$**: mantén $w = \text{DEFAULT\_HEURISTIC\_WEIGHTS}$ congelat i troba el valor $K \in [0.5, 2.5]$ que minimitza $\mathcal{L}(w_{\text{base}}, K)$.
2. **Subpas 5.2 — Optimitzar $w$**: congela $K$ i executa **L-BFGS-B** (`scipy.optimize.minimize`) o **Adam** (PyTorch) fins a convergència (~100–300 èpoques; en GPU o NumPy sobre 1M de posicions triga segons).
3. **Subpas 5.3 — Restriccions i arrodoniment**:
   - Arrodoneix els pesos obtinguts a **enters (`Math.round`)**, ja que el protocol `CESC` v3 (`EvaluatorWeightsWire`) i `cescacs_eval.cu` operen en `int32` exactes.
   - Mantén límits mínims raonables (`P >= 80`, `K = 20000`, pesos de penalització `>= 1`) i guarda el resultat a `training/weights_texel_candidate.json` amb una nova etiqueta `version` (p. ex. `weights-v5-texel`).

---

## 7. Pas 6 — Etapa B: Refinament dinàmic amb TD-Leaf($\lambda$)

El *Texel Tuning* aprèn molt bé el valor del material i l'estructura estàtica, però **TD-Leaf($\lambda$)** millora específicament com es comporta l'arbre **Alfa-Beta + Quiescence**:

1. Juga partides noves amb els pesos de l'Etapa A (`maxDepth: 2` o `3`).
2. A cada jugada $t$, desa la **posició fulla de la Variant Principal (PV)** $s^{PV}_t$ retornada al final de la cerca (després de la resolució de *Quiescence*).
3. Calcula la diferència temporal:
   $$\delta_t = \sigma\!\left(\frac{K \cdot \text{eval}_w(s^{PV}_{t+1})}{400}\right) - \sigma\!\left(\frac{K \cdot \text{eval}_w(s^{PV}_t)}{400}\right)$$
   i, al final de la partida, inclou també el terme terminal $\delta_T = y_{\text{final}} - \sigma(\dots s^{PV}_T)$.
4. Actualitza els pesos amb taxa d'aprenentatge petita ($\alpha \approx 10^{-3}$, factor de decaïment $\lambda \in [0.6, 0.85]$), arrodoneix a enters i desa `training/weights_tdleaf_candidate.json`.

---

## 8. Pas 7 — Porta de promoció obligatòria (SPRT Arena)

No substitueixis mai els pesos vigents basant-te només en la pèrdua d'entrenament. Verifica sempre la força real de joc mitjançant un matx controlat:

1. **Format del matx**:
   - Carrega posicions d'obertura d'un conjunt de validació independent (`training/validation_openings.pdtl`, mai usat durant l'entrenament).
   - Juga **parells de partides amb colors intercanviats**:
     - Partida A: `Candidate` (Blanques) vs `Current` (Negres)
     - Partida B: `Current` (Blanques) vs `Candidate` (Negres)
   - Dóna exactament el mateix límit de nodes (`maxNodes`) o de temps (`timeBudgetMs`) a tots dos bàndols.
2. **Test SPRT (*Sequential Probability Ratio Test*)**:
   - Configura $H_0: \Delta\text{Elo} = 0$ vs $H_1: \Delta\text{Elo} = +15$, amb errors $\alpha = 0.05$ i $\beta = 0.05$:
     - **Llindar d'acceptació**: $\text{LLR} \ge +2.944$ → **PROMOU** els nous pesos.
     - **Llindar de rebuig**: $\text{LLR} \le -2.944$ → **DESCARTA** el candidat i revisa hiperparàmetres o regularització.
   - Per puntuar partides de C'escacs al càlcul de LLR, pots convertir les victòries `3-0` = `1.0`, `2-1` (ofegat) = `0.75`, `1-1` = `0.5`, `1-2` = `0.25`, `0-3` = `0.0` (model pentanomial/trinomial).

---

## 9. Pas 8 — Etapa C (Opcional): Xarxa Neuronal NNUE / Valor en GPU

Quan tinguis un històric superior a **5 milions de posicions** de *self-play* (que caben íntegrament dins els **256 GB de RAM** sense coll d'ampolla de disc):

1. **Codificació dispersa hexagonal (`169` hexcacs)**:
   - Cada peça sobre el tauler activa un índex d'entrada: `idx = (color * 9 + pieceTypeIdx) * 169 + hexId` ($2 \times 9 \times 169 = 3.042$ característiques binàries esparses per tauler, o bé perspectiva relativa al Rei *HalfKP-hex*).
2. **Entrenament a PyTorch GPU (`torch.cuda`)**:
   - Arquitectura recomanada per a baixa latència: `(3042 -> 256) ClippedReLU -> 32 -> 32 -> 1`, entrenada amb `AdamW` i funció de pèrdua combinada texel-resultat + destil·lació de cerca profunda (`0.5 * outcome + 0.5 * sigma(searchCp)`).
3. **Quantització i integració CUDA**:
   - Quantitza les capes a `int16`/`int8` i incorpora els tensors de pesos al kernel `cuda/cescacs_eval.cu` (o afegeix un tipus de paquet `version = 4` a `cuda/cescacs_soa.h`).

---

## 10. Pas 9 — Desplegament dels nous pesos i recalibratge del Llibre d'Obertures

Quan el candidat superi l'SPRT Arena:

1. **Actualitza `DEFAULT_HEURISTIC_WEIGHTS`** a `src/adapters/cpuEvaluatorAdapter.ts` amb els nous enters i incrementa l'etiqueta `version` (per exemple: `'weights-v5-texel-tdleaf'`).
   - Com que `CudaEvaluatorAdapter` envia els 20 `int32` de `EvaluatorWeightsWire` en cada petició `/evaluate-batch`, **no cal recompilar `cescacs_cuda_server`** perquè la GPU ja aplicarà els nous pesos immediatament.
2. **Recalibra el llibre d'obertures**:
   - A la interfície web, obre **Hex Prototype → Opening Book** i prem **Recalibrate Scores** (executa `CescacsOpeningBook.recalibrateWithEvaluator`), o bé crida aquest mètode des d'un script Node i desa el nou `openingBookJson`.
3. **Verifica compilació, tipus i paritat CPU/GPU**:
   ```bash
   npm run lint
   npm run build
   ```
   I comprova des d'**Analysis → NVIDIA CUDA (SoA)** que els candidats puntuen idènticament amb CPU i GPU.

---

## 11. Checklist resumit d'execució

| Ordre | Acció | Verificació d'èxit |
| :---: | :--- | :--- |
| **1** | Comprovar `npm run lint`, `nvidia-smi topo -m` i entorn Python `.venv-ml` | Tipus nets i GPU visible al seu node NUMA |
| **2** | Compilar i arrencar `./cuda/cescacs_cuda_server 8787` amb `numactl` | `GET /health` retorna `"ok": true` |
| **3** | Generar `training/openings.pdtl` (200–2.000 obertures legals filtrades) | Cap posició duplicada (clau Zobrist única) |
| **4** | Llançar treballadors de *self-play* en paral·lel (`training/selfplay_raw.jsonl`) | $\ge 200\text{k}$ posicions tranquil·les filtrades |
| **5** | Calibrar escala $K$ i optimitzar `EvaluatorWeights` amb Texel Tuning | Pèrdua de validació menor que `weights-v4` |
| **6** | Refinar pesos amb TD-Leaf($\lambda$) sobre fulles PV | Pesos arrodonits a enters `int32` coherents |
| **7** | Executar **SPRT Arena** (colors intercanviats, obertures noves) | $\text{LLR} \ge +2.944$ ($\ge 95\%$ confiança Elo) |
| **8** | Actualitzar `DEFAULT_HEURISTIC_WEIGHTS`, recalibrar Opening Book i provar | `npm run lint` + `npm run build` sense errors |
