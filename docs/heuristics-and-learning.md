# C'escacs: Gestió d'Heurístics, Valors Inicials, Estructures, Fases i Quiescence Search

Aquest document especifica com es gestionen les funcions heurístiques d'avaluació, quins són els seus **valors inicials exactes** en centipeons (`weights-v5-king-rights-safety`), l'estructura de tropes (peons + elefants), les fases progressives de la partida, els drets especials i seguretat del Rei, les penalitzacions de peces amenaçades, la resolució tàctica mitjançant **Quiescence Search** i el flux d'aprenentatge (*self-play*) sense recompilar el kernel CUDA.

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
  readonly troopStructureWeight: number;
  readonly openingDisciplineWeight: number;
  readonly endgamePawnWeight: number;
  readonly threatPenaltyWeight: number;
  readonly kingSafetyRightsWeight: number;
}
```

### Injecció en CPU i CUDA sense recompilar
- **Extracció de característiques (`src/core/heuristicFeatures.ts`)**: funció pura compartida `extractPositionHeuristicFeatures(state)` utilitzada tant pel motor CPU (`CpuReferenceEvaluator`) com per l'empaquetador CUDA (`cudaSoaCodec.ts`), garantint paritat bit a bit.
- **CUDA (`CudaEvaluatorAdapter` + `cuda/cescacs_eval.cu`)**: cada paquet binari `CESC` v4 enviat a `/evaluate-batch` inclou una capçalera `EvaluatorWeightsWire` (80 bytes, 20 × `int32`) amb tots els pesos actuals. El servidor CUDA els copia dinàmicament a memòria `__constant__`, de manera que **es poden entrenar o ajustar noves versions de pesos sense recompilar el binari `.cu`**.

---

## 2. Valors inicials per defecte (`DEFAULT_HEURISTIC_WEIGHTS`)

Definits a `src/adapters/cpuEvaluatorAdapter.ts` (`version: "weights-v5-king-rights-safety"`), calibrats en **centipeons** (`1 punt oficial = 100 cp`):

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

### Termes posicionals, estructurals, de fase i tàctics inicials
| Paràmetre | Valor inicial | Fórmula aplicada |
| :--- | :---: | :--- |
| **`threeBishopBonus`** | `100` cp | `+100` (o `-100`) si un bàndol conserva alfils als **3 colors d'hexcac** (`line % 3 ∈ {0, 1, 2}`). |
| **`centerControlBonusPerRing`** | `10` cp | `max(0, 7 - dist(F14)) × 10` per peça, escalat progressivament per la fase (`115%` Obertura → `100%` Mig Joc → `40%` Final). |
| **`mobilityWeight`** | `2` cp | Diferencial simètric de mobilitat efectiva (`w - b`), descomptant moviments de peces clavades i ponderant peces majors/pegassos segons la fase d'obertura. |
| **`kingMobilityWeight`** | `5` cp | Diferencial de mobilitat segura del Rei (`whiteSafeKingMoves - blackSafeKingMoves`). |
| **`ownCourtControlWeight`** | `4` cp | Diferencial de domini de la pròpia cort (`line <= 8` vs `line >= 20`). |
| **`softPinPenaltyWeight`** | `25` cp | Penalització per unitats de risc de peces clavades relatives (`blackSoftPinUnits - whiteSoftPinUnits`). |
| **`troopStructureWeight`** | `15` cp | Estructura de tropes (`P + E`): cadenes de peons, muralles amb elefants, illes, peons aïllats/endarrerits i peons passats. |
| **`openingDisciplineWeight`** | `20` cp | Penalització per mobilització prematura de peces majors (`R,V,D`) i pegassos (`G`) en obertura fora de suport segur des de la rereguarda. |
| **`endgamePawnWeight`** | `10` cp | Bonificació de peons avançats i defensats al final, juntament amb penalització d'elefants que ja no protegeixen cap peó. |
| **`threatPenaltyWeight`** | `3` (30%) | Penalització estàtica sobre peces amenaçades (`30%` del valor si indefensa, o `30%` de `val(peça) - val(atacant_mínim)` si defensada contra peça inferior). |
| **`kingSafetyRightsWeight`** | `5` cp | Drets especials del Rei (`G1`/`G27`), seguretat i refugi del Rei (escut, pressió a l'anell, debilitat si queda encaixat sense moviments especials) i coordinació estratègica de les Torres afectades en l'enroc (`KRK`, `KRD`, `KRR`). |

---

## 3. Detall dels components heurístics

### 3.1 Mobilitat del Rei (`kingMobilityDiff`)
- Comprova les **12 direccions adjacents** del Rei (6 ortogonals + 6 diagonals), retirant temporalment el propi Rei per detectar rajos lliscants i comptant únicament destins segurs no atacats.

### 3.2 Domini de la pròpia cort (`ownCourtDiff`)
- **Cort Blanca**: `line <= 8` (`45` hexcacs); **Cort Negra**: `line >= 20` (`45` hexcacs).
- Suma `+1` per peça pròpia, `+1` per control propi, `-2` per peça rival infiltrada i `-1` quan l'atac rival supera el defensor.

### 3.3 Peces clavades relatives (`detectSoftPinsForSide`)
- Detecta peces `X` interposades en els 12 rajos lliscants entre un atacant rival `A` i una peça aliada `Y` quan moure `X` exposa `Y` indefensa (`val(Y) > val(X)`) o atacable per una peça inferior (`val(A) < val(Y)`), descomptant els moviments descoberts de la mobilitat efectiva i sumant unitats de risc.

### 3.4 Cerca Alfa-Beta, Ordenació Ràpida i Quiescence Search a les fulles
El motor principal (`src/application/alphaBetaSearch.ts`) executa una **cerca Negamax Alfa-Beta amb *Iterative Deepening* (`depth 1 → 3`), *Principal Variation Search (PVS)* i *Transposition Table* Zobrist de 64 bits**:
1. **Avaluació estàtica simplificada per a l'ordenació de moviments (`evaluatePositionFastForOrdering`)**:
   - Als nodes interiors de l'arbre Alfa-Beta, l'ordenació combina la jugada *hash* de la TT, *MVV-LVA* (amb control puntual de defensa de l'hexcac destí), escacs/promocions, *Killer moves*, *History* i una **avaluació estàtica simplificada $O(\text{peces})$**:
   - **Descarta els càlculs costosos** (reservats exclusivament per a les fulles de l'arbre): no genera pseudo-moviments per mesurar `mobilityDiff`, no construeix mapes d'atac de 169 hexcacs (`buildSideAttackCounts`), no escaneja rajos de clavades relatives (`detectSoftPinsForSide`) ni calcula mobilitat segura de rei, domini de cort complet o illes de peons $O(N^2)$.
   - **Conserva els senyals significatius i molt eficients**: valor material, trio d'alfils de 3 colors, fases contínues i control del centre `F14`, disciplina d'obertura $O(1)$ de majors/pegassos, cadenes locals de peons/muralles amb elefants per consulta directa $O(1)$ al tauler, peons de flanc aïllats, avançament al final i seguretat/centralització bàsica del Rei.
2. **Avaluació de les fulles de l'arbre Alfa-Beta (`remainingDepth === 0`)**:
   - **Fulles tranquil·les**: reben l'**avaluació estàtica completa** (`CpuReferenceEvaluator` / `CudaEvaluatorAdapter`) incloent-hi mobilitat, mobilitat del rei, domini de la pròpia cort, clavades relatives, estructura completa de tropes, finals de McCooey i penalitzacions d'amenaça.
   - **Fulles conflictives (crida reservada a la *Quiescence Search*, `quiescenceAlphaBeta`)**: la *Quiescence Search* **només** s'activa a les fulles de l'horitzó Alfa-Beta quan apareix un cas conflictiu:
     1. **Escac** (en escac a l'arrel o escac donat al Rei rival — prohibint el *stand-pat* i ampliant el límit en `+1` ply per evadir l'escac o detectar escac i mat `±20000`),
     2. **Captura d'una peça defensada** (`isDefendedCaptureMove`), o
     3. **Peça moguda amenaçada** (aterra en hexcac atacat indefensa o defensada contra una peça rival de menor valor).
   - La *Quiescence Search* utilitza finestres `[alpha, beta]` reals i pressupost acotat (`maxQDepth = 4`, `maxQNodesPerLeaf = 20`).

### 3.5 Estructura de tropes: Peons i Elefants (`troopStructureDiff`)
A C'escacs, l'estructura de peons inclou també els **Elefants (`E`)**:
- **Cadenes i muralles amb elefants**: es bonifiquen les cadenes diagonals de peons (`30°`) i encara més les muralles de peons protegides o flanquejades per elefants que bloquegen columnes, línies obliqües i diagonals.
- **Illes de peons i elefants (sense penalitzar peons doblats)**: dues tropes pertanyen a la mateixa illa mentre no estiguin separades per **més d'una columna oberta** (`|q₂ - q₁| <= 2`), ja que els peons poden canviar de columna oblicament.
- **Exempció inicial i peons de flanc**: els peons situats a la configuració inicial **no computen** per al recompte d'illes sempre que estiguin defensats; així, a la posició inicial només compten els dos peons de flanc aïllats i indefensos (`A5`/`L5` i `A23`/`L23`), que reben la penalització corresponent.
- **Peons endarrerits (*backward pawns*)**: un peó sense defensa de tropa amb totes les tropes veïnes estrictament avançades a **més de 3 passos** (`hexDistance > 3`) es compta com una illa separada i es penalitza.
- **Més de 3 illes vs consolidació**: si hi ha `> 3` illes, es penalitza cada peó de les illes menors; si n'hi ha `<= 3` amb cadenes o muralles actives, es bonifica cada illa per sota de 3 tot penalitzant els peons indefensos dins l'estructura.
- **Peons passats**: es bonifiquen els peons sense peons rivals al davant ni a la seva columna ni a les dues adjacents (`|dq| <= 1`).

### 3.6 Fases progressives de la partida (`computeGamePhases`)
La transició entre fases és **contínua i suau** (`opening + middlegame + endgame = 1`):
1. **Obertura (~primeres 15 jugades)**: corba cosinus suau que decau progressivament amb `moveNumber` i amb els intercanvis primerencs.
   - Protagonistes: **peons, elefants** i suport de **peces menors (`N, J`)** cap al centre.
   - **Disciplina de majors i pegassos (`openingDisciplineDiff`)**: les peces majors (`V, D`) fora de `line <= 7` (`>= 21` per a Negres) i els pegassos/torres (`G, R`) fora de la pròpia cort (`line <= 8` / `>= 20`, incloent-hi tots els destins legals d'enroc com `H8`/`H20`) reben penalització si es mobilitzen prematurament; la seva mobilitat només es compta en obertura quan participen des d'una posició segura de rereguarda donant suport a les peces menors.
2. **Mig joc (`middlegame`)**: maximitza la mobilitat activa de les peces majors i mitjanes, l'avantatge material i la solidesa estructural.
3. **Final (`endgame`)**: creix progressivament quan algun dels jugadors queda amb **≤ 1 peça major** (amb suport menor/mitjà) o amb **2 peces majors sense suport d'altres peces**:
   - Els **peons avançats i ben defensats** (i especialment els peons passats) reben un fort multiplicador (`endgamePawnDiff`).
   - Els **elefants perden utilitat** (`-90 cp × endgame`) llevat que encara protegeixin almenys un peó aliat.
   - **Coneixement de finals de Dave McCooey (`src/core/endgameKnowledge.ts`)**: `endgamePawnDiff` i *Quiescence Search* incorporen les proves de finals de 169 hexcacs (`cescacs.orgfree.com/ca/the-corner.html`): taules teòriques per material insuficient (`K`, `K+N`, `K+J`, `K+E`), amortiment de finals no forçables (`K+2N vs K` en 169 hexcacs, `K+G vs K`, `K+N+J` `0.5%`, `K+2J` `0.17%`), risc de taules en `K+D vs K+R` (`41.5%`), superioritat de `V` vs `R` i de `D` vs `G`, mat forçat amb `K+G+N`/`K+G+J`/`K+Major` (empenyent el Rei rival al marge) i coronació de `K+P vs K` sense necessitat d'oposició quan el Rei defensa el peó.

### 3.7 Peces amenaçades (`threatPenaltyDiff`)
Avaluació estàtica complementària a la *Quiescence Search* per a tota peça `X` (excepte el Rei) atacada per l'oponent:
- **Indefensa**: penalització proporcional al valor de `X` (`30%` de `val(X)`).
- **Defensada contra peça de menor valor**: si l'atacant de menor valor que amenaça `X` té valor inferior a `X`, penalització proporcional a `val(X) - val(atacant_mínim)` (`30%` de la diferència).

### 3.8 Drets especials del Rei, seguretat estratègica i enroc (`kingSafetyRightsDiff`)
Funció purament basada en l'estat (100% compatible amb la *Transposition Table*, sense dependència d'historial) escalada per `kingSafetyRightsWeight` (`5 cp`/unitat):
- **Retenció dels drets especials del Rei (`G1`/`G27`)**: atorga `+4` unitats (`+20 cp`) per conservar el **salt del Rei** (`flags.k`), `+2` unitats (`+10 cp`) per cada enroc disponible amb torre no moguda a `C3`/`I3` (`C25`/`I25`), i `+1` unitat (`+5 cp`) addicional per la sinergia d'enroc doble (`KRR`), fins a un màxim de `+45 cp` (`RKR`). Moure el Rei fa perdre aquests drets (penalitzant moviments innecessaris del Rei en obertura i mig joc), però la magnitud calibrada **mai impedeix una captura sòlida del Rei** (fins i tot un peó de `+100 cp` supera àmpliament la pèrdua de drets). El terme s'atenua progressivament al final (`1 - 0.8 × endgame`) perquè el Rei pugui activar-se lliurement.
- **Seguretat resultant del Rei i debilitat per pèrdua de mobilitat**: valora el refugi a la pròpia cort (`line <= 8` / `>= 20`) enfront d'exposició al mig del tauler, premia l'escut de peces pròpies a l'anell de 12 hexcacs al voltant del Rei i penalitza fortament els atacs rivals sobre el Rei i el seu anell (especialment hexcacs indefensos). A més, un cop el Rei ha perdut els moviments especials (`!flags.k`), quedar encaixat amb `0` o `1` escapatòries segures s'agreuja amb una penalització addicional (`-20 cp` / `-10 cp`), mentre que disposar de `>= 4` caselles segures es bonifica (`+10 cp`). Així, un **salt del Rei** només resulta favorable quan millora la conveniència i seguretat final del Rei (o suma el benefici d'una captura segura sense exposar-lo).
- **Posició estratègica de les Torres afectades en l'enroc (`KRK`, `KRD`, `KRR`)**: avalua conjuntament el Rei i les Torres que intervenen en un enroc (fins a tres peces): premia l'adjacència ortogonal segura Rei-Torre dins la pròpia cort (`+15 cp` per torre, `+30 cp` per a `KRR`), les **Torres connectades** en un raig ortogonal lliure (`+15 cp`) i l'activació segura de Torres fora dels racons inicials (`C3`/`I3` o `C25`/`I25`) amb bon abast ortogonal (`+10` a `+15 cp` per torre). D'aquesta manera, un enroc estratègicament sòlid compensa amb escreix la pèrdua de drets, mentre que un enroc cap a un anell atacat o amb torres mal situades queda penalitzat.

---

## 4. Pipeline d'aprenentatge automàtic (Self-Play)

L'entrenament de nous pesos s'executa en un **driver headless** (Capa 4) sobre CPU Dual Xeon + GPU NVIDIA (incloent-hi GTX 1060 6GB), delegant l'avaluació massiva en lots via `CESC` SoA v4:

1. **Etapa A — Texel Tuning**: genera partides *self-play* i optimitza tot el vector `EvaluatorWeights` (`weights-v5`) mitjançant **Adam / L-BFGS** minimitzant l'error sigmoïdal respecte al resultat oficial (`3-0`, `0-3`, `1-1`, `2-1`, `1-2`).
2. **Etapa B — TD-Leaf($\lambda$)**: ajusta els pesos comparant l'avaluació estàtica amb cerques Alfa-Beta/Quiescence profundes.
3. **Etapa C — NNUE / Xarxa valor-política (Opcional)**: entrena xarxes d'entrades esparses `(piece_type, color, ctl_hex_id[0..168])` en GPU.
4. **Porta de promoció (SPRT Arena)**: els nous pesos només substitueixen la versió vigent si superen un test estadístic **SPRT** (*Sequential Probability Ratio Test*).

Per a la guia pràctica pas a pas d'instal·lació, compilació CUDA/NUMA, generació de *self-play*, fórmula Texel, TD-Leaf($\lambda$), SPRT i desplegament de pesos, consulta **`docs/ml-pipeline-guide.md`**.
