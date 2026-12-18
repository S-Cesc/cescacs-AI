# C'escacs: Gestió d'Heurístics, Valors Inicials, Clavades i Quiescence Search

Aquest document especifica com es gestionen les funcions heurístiques d'avaluació, quins són els seus **valors inicials exactes** en centipeons (`weights-v3-king-court-pin-qsearch`), com s'avaluen la mobilitat del rei, el domini de la pròpia cort, les peces clavades relatives i la resolució tàctica mitjançant **Quiescence Search**, i com s'executa el flux d'aprenentatge (*self-play*) sense recompilar el kernel CUDA.

---

## 1. Arquitectura de gestió (`EvaluatorWeights`)

Els heurístics es tracten com a **dades externes versionades** (contracte `EvaluatorWeights` a `src/application/ports.ts`), completament separades de `RuleEngine`:

```typescript
export interface EvaluatorWeights {
  readonly version: string;
  readonly material: Record<PieceType, number>;
  readonly threeBishopBonus: number;
  readonly centerControlBonusPerRing: number;
  readonly mobilityWeight: number;
  readonly kingMobilityWeight: number;
  readonly ownCourtControlWeight: number;
  readonly softPinPenaltyWeight: number;
}
```

### Injecció en CPU i CUDA sense recompilar
- **Extracció de característiques (`src/core/heuristicFeatures.ts`)**: funció pura compartida `extractPositionHeuristicFeatures(state)` utilitzada tant pel motor CPU (`CpuReferenceEvaluator`) com per l'empaquetador CUDA (`cudaSoaCodec.ts`), garantint paritat bit a bit.
- **CUDA (`CudaEvaluatorAdapter` + `cuda/cescacs_eval.cu`)**: cada paquet binari `CESC` v2 enviat a `/evaluate-batch` inclou una capçalera `EvaluatorWeightsWire` (64 bytes, 16 × `int32`) amb tots els pesos actuals. El servidor CUDA els copia dinàmicament a memòria `__constant__` (`d_material`, `d_three_bishop_bonus`, `d_center_bonus_per_ring`, `d_mobility_weight`, `d_king_mobility_weight`, `d_own_court_weight`, `d_soft_pin_penalty_weight`), de manera que **es poden entrenar o ajustar noves versions de pesos sense recompilar el binari `.cu`**.

---

## 2. Valors inicials per defecte (`DEFAULT_HEURISTIC_WEIGHTS`)

Definits a `src/adapters/cpuEvaluatorAdapter.ts` (`version: "weights-v3-king-court-pin-qsearch"`), calibrats en **centipeons** (`1 punt oficial = 100 cp`):

### Valor material inicial per peça
| Peça | Codi | Valor oficial (pts) | Valor inicial (`material` en cp) |
| :--- | :---: | :---: | :---: |
| **Peó** | `P` | 1 | `100` |
| **Elefant (Alabarder)** | `E` | 2 | `200` |
| **Alfil** | `J` | 3 | `300` |
| **Cavall** | `N` | 4 | `400` |
| **Pegàs** | `G` | 8 | `800` |
| **Torre** | `R` | 10 | `1000` |
| **Guivern (Drac)** | `V` | 15 | `1500` |
| **Dama** | `D` | 16 | `1600` |
| **Rei** | `K` | — | `20000` |

### Termes posicionals, tàctics i de mobilitat inicials
| Paràmetre | Valor inicial | Fórmula aplicada |
| :--- | :---: | :--- |
| **`threeBishopBonus`** | `100` cp | `+100` (o `-100`) si un bàndol conserva alfils als **3 colors d'hexcac** (`line % 3 ∈ {0, 1, 2}`). |
| **`centerControlBonusPerRing`** | `10` cp | `max(0, 7 - dist(F14)) × 10` per peça (`0` cp a la vora fins a `+70` cp al centre `F14`). |
| **`mobilityWeight`** | `2` cp | Multiplicat per la mobilitat efectiva del bàndol actiu (`legalMoves - uncoveredPinMoves`). |
| **`kingMobilityWeight`** | `5` cp | Multiplicat pel diferencial de mobilitat segura del Rei (`whiteSafeKingMoves - blackSafeKingMoves`). |
| **`ownCourtControlWeight`** | `4` cp | Multiplicat pel diferencial de **domini de la pròpia cort** (`whiteOwnCourt - blackOwnCourt`). |
| **`softPinPenaltyWeight`** | `25` cp | Penalització per unitats de risc de **peces clavades relatives** (`blackSoftPinUnits - whiteSoftPinUnits`). |

---

## 3. Detall dels quatre components heurístics actualitzats

### 3.1 Mobilitat del Rei (`kingMobilityDiff`)
- Per a cada bàndol (`w` i `b`), `computeSafeKingMobility` comprova les **12 direccions adjacents** del Rei (6 ortogonals + 6 diagonals).
- Es retira temporalment el propi Rei per detectar rajos lliscants que travessarien la seva casella i es compten únicament els destins dins el tauler no ocupats per peça pròpia i **no atacats per l'oponent**.
- S'avalua de manera simètrica (`whiteKingMobility - blackKingMobility`) perquè el benefici o perill de mobilitat del Rei quedi reflectit fins i tot després de cedir el torn.

### 3.2 Domini de la pròpia cort (`ownCourtDiff`)
- Es defineix la **pròpia cort** en coordenades CTL:
  - **Cort Blanca**: tots els hexcacs vàlids amb `line <= 8` (`F0` fins a la línia avançada inicial blanca `8`, 45 hexcacs).
  - **Cort Negra**: tots els hexcacs vàlids amb `line >= 20` (`F28` fins a la línia avançada inicial negra `20`, 45 hexcacs).
- Per a cada hexcac `H` dins la pròpia cort:
  - `+1` si està ocupat per una peça pròpia.
  - `+1` si està controlat/defensat per atacs propis.
  - `-2` si una peça rival ocupa l'hexcac dins la nostra cort.
  - `-1` si l'oponent té més atacs sobre `H` que el defensor (`enemyAttacks > friendlyAttacks`).
- En mode CUDA ràpid sense càlcul de mobilitat (`flags == 0`), el kernel GPU aplica directament una aproximació d'ocupació de cort mitjançant `d_hex_line[h]`.

### 3.3 Penalització de mobilitat per peça "clavada" relativa (`detectSoftPinsForSide`)
A banda de les clavades absolutes al Rei (ja prohibides per `RuleEngine`), `extractPositionHeuristicFeatures` detecta peces `X` clavades relativament al llarg dels **12 rajos lliscants** (6 ortogonals contra `R, V, D`; 6 diagonals contra `J, G, D`) entre un atacant rival `A` i una peça aliada `Y` situada darrere d'`X`:
- Es considera que `X` està **clavada** quan moure `X` fora de la línia `[A .. Y]` exposa `Y` a una captura perjudicial perquè es compleix almenys una de les dues condicions:
  1. `value(Y) > value(X)` i `Y` **no està defensada** per cap altra peça aliada (excloent `X`).
  2. `Y` pot ser capturada per una peça rival de **valor inferior** (`value(A) < value(Y)`).
- **Impacte doble a l'avaluació**:
  1. **Mobilitat efectiva**: tots els moviments legals d'`X` que abandonen el raig `[A .. Y]` (sense capturar `A`) **es descompten** de `activeEffectiveMobility`, evitant que una peça clavada sumi mobilitat fictícia.
  2. **Penalització tàctica**: cada clavada suma unitats de risc (`clamp(round(netRiskCp / 300), 1, 6)`) ponderades per `softPinPenaltyWeight` (`25` cp/unitat).

### 3.4 Resolució de captures de peces defensades mitjançant Quiescence Search
Les captures d'una peça defensada (`isDefendedCaptureMove`, quan l'hexcac capturat o l'hexcac de destí està defensat per l'oponent) **no s'avaluen mai directament** amb la puntuació estàtica immediata (`src/application/quiescenceSearch.ts`):
- Per a jugades tranquil·les o captures d'una peça indefensa, s'avalua directament la posició resultant en un únic lot.
- Per a **captures de peces defensades**, `evaluateMoveSetsWithQuiescence` construeix un arbre tàctic de recaptures i promocions (ordenat per MVV-LVA i prioritzant les recaptures sobre l'hexcac de destí, fins a profunditat `maxQDepth = 6` semimoviments).
- Tots els nodes fulla i *stand-pat* del conjunt de jugades es recullen i s'avaluen en **una sola crida `IBatchEvaluator.evaluateBatch(...)`** (compatible tant amb `CpuReferenceEvaluator` com amb `CudaEvaluatorAdapter` sobre GPU).
- Finalment es resol l'arbre minimax amb *stand-pat* (`max(standPat, ...)` per a Blanques / `min(standPat, ...)` per a Negres), obtenint el veritable saldo material i posicional de la seqüència de captures (`resolvedViaQuiescence = true`, marcat amb `(q)` / `(q-search)` a la interfície).

---

## 4. Pipeline d'aprenentatge automàtic (Self-Play)

L'entrenament de nous pesos s'executa en un **driver headless** (Capa 4) sobre CPU Dual Xeon + GPU NVIDIA (incloent-hi GTX 1060 6GB), emmagatzemant les posicions a la memòria RAM i delegant l'avaluació massiva en lots (`256–4.096` posicions) via `CESC` SoA v2:

1. **Etapa A — Texel Tuning**: genera partides *self-play* i optimitza el vector `EvaluatorWeights` (material, tres alfils, centre, mobilitat, mobilitat del rei, cort pròpia i penalització de clavades) mitjançant **Adam / L-BFGS** minimitzant l'error sigmoïdal respecte al resultat oficial (`3-0`, `0-3`, `1-1`, `2-1`, `1-2`).
2. **Etapa B — TD-Leaf($\lambda$)**: ajusta els pesos comparant l'avaluació estàtica amb les cerques Alfa-Beta/Quiescence profundes.
3. **Etapa C — NNUE / Xarxa valor-política (Opcional)**: entrena xarxes d'entrades esparses `(piece_type, color, ctl_hex_id[0..168])` en GPU.
4. **Porta de promoció (SPRT Arena)**: els nous pesos només substitueixen la versió vigent si superen un test estadístic **SPRT** (*Sequential Probability Ratio Test*).
