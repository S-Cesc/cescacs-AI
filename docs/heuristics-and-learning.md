# C'escacs: Gestió d'Heurístics, Valors Inicials i Aprenentatge

Aquest document especifica com es gestionen les funcions heurístiques d'avaluació, quins són els seus **valors inicials exactes** en centipeons i com s'executa el flux d'aprenentatge automàtic (*self-play*) sense modificar les regles ni recompilar el kernel CUDA.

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
}
```

### Injecció en CPU i CUDA sense recompilar
- **CPU (`CpuReferenceEvaluator`)**: rep `EvaluatorWeights` al constructor (`src/adapters/cpuEvaluatorAdapter.ts`).
- **CUDA (`CudaEvaluatorAdapter` + `cuda/cescacs_eval.cu`)**: cada paquet binari `CESC` enviat a `/evaluate-batch` inclou una capçalera `EvaluatorWeightsWire` (52 bytes) amb tots els pesos actuals. El servidor CUDA els copia dinàmicament a memòria `__constant__` (`d_material`, `d_three_bishop_bonus`, `d_center_bonus_per_ring`, `d_mobility_weight`), de manera que **es poden provar o entrenar milers de versions de pesos sense recompilar el binari `.cu`**.

---

## 2. Valors inicials per defecte (`DEFAULT_HEURISTIC_WEIGHTS`)

Definits a `src/adapters/cpuEvaluatorAdapter.ts` (`version: "weights-v2-official-cescacs"`), calibrats en **centipeons** (`1 punt oficial = 100 cp`):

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

### Termes posicionals i de mobilitat inicials
| Paràmetre | Valor inicial | Fórmula aplicada |
| :--- | :---: | :--- |
| **`threeBishopBonus`** | `100` cp | `+100` (o `-100`) si un bàndol conserva alfils als **3 colors d'hexcac** (`line % 3 ∈ {0, 1, 2}`). |
| **`centerControlBonusPerRing`** | `10` cp | `max(0, 7 - dist(F14)) × 10` per peça (dona `0` cp a la vora fins a `+70` cp al centre `F14`). |
| **`mobilityWeight`** | `2` cp | Multiplicat pel nombre de jugades legals del bàndol actiu (`flags = 1`). |

*(Nota: quan `flags = 0` al kernel CUDA —mode sense mobilitat legal precalculada—, la GPU aplica la taula proxy `kMobilityProxy = { P:2, E:4, J:8, N:9, G:14, R:12, V:18, D:24, K:6 }` dividida per `4` i multiplicada per `mobilityWeight`.)*

---

## 3. Pipeline d'aprenentatge automàtic (Self-Play)

L'entrenament de nous pesos s'executa en un **driver headless** (Capa 4) sobre CPU Dual Xeon + GPU NVIDIA (incloent-hi GTX 1060 6GB), emmagatzemant les posicions a la memòria RAM i delegant l'avaluació massiva en lots (`256–4.096` posicions) via `CESC` SoA:

1. **Etapa A — Texel Tuning (Ajust supervisat sobre partides)**:
   - Genera milers de partides *self-play* partint de la posició estàndard i de posicions `PDTL` variades.
   - Recull posicions tranquil·les amb el resultat oficial de C'escacs (`3-0`, `0-3`, `1-1`, `2-1`, `1-2`).
   - Optimitza el vector `EvaluatorWeights` (material, bo de tres alfils, control del centre i mobilitat) mitjançant **Adam / L-BFGS** minimitzant l'error sigmoïdal respecte al resultat real.
2. **Etapa B — TD-Leaf($\lambda$) (Aprenentatge per diferència temporal)**:
   - Durant cerques Alfa-Beta/MCTS, ajusta els pesos avaluant la discrepància entre la puntuació estàtica de l'arrel i la puntuació profunda de la variant principal (*Principal Variation*).
3. **Etapa C — NNUE / Xarxa valor-política (Opcional per a GPUs modernes)**:
   - Entrena una xarxa lleugera d'entrades esparses `(piece_type, color, ctl_hex_id[0..168])` sobre el buffer de *self-play* en RAM i exporta els pesos quantitzats (`int8` / `fp16`) al kernel CUDA.
4. **Porta de promoció (SPRT Arena)**:
   - Una arena automàtica enfronta `weights_candidate` contra `weights_current` intercanviant colors i obertures.
   - El nou fitxer de pesos (`version`) només substitueix l'anterior si supera el llindar estadístic **SPRT** (*Sequential Probability Ratio Test*).
