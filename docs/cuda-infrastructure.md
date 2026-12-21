# C'escacs: Programació CUDA i Comunicació SoA Binària

Aquest document descriu la implementació nativa en **CUDA C++** (`cuda/`) i la capa de comunicació **Structure-of-Arrays (SoA)** (`src/adapters/cudaSoaCodec.ts` + `src/adapters/cudaEvaluatorAdapter.ts`) dissenyada per a estacions de treball amb doble CPU **Xeon**, memòria ampliada i GPU **NVIDIA CUDA**.

---

## 1. Arquitectura d'acoblament (Clean Architecture)

```text
GameCoordinator (Layer 2)
   └── IBatchEvaluator (Port)
         └── SwitchableBatchEvaluator (Layer 3)
               ├── CpuReferenceEvaluator         (avaluació local en TypeScript)
               └── CudaEvaluatorAdapter          (empaquetat SoA + HTTP POST binari)
                     └── POST /evaluate-batch    (application/octet-stream)
                           └── cuda/cescacs_cuda_server.cpp  (Layer 4 servidor POSIX HTTP)
                                 └── cuda/cescacs_eval.cu    (Layer 4 kernel CUDA + cudaMallocHost)
```

`GameCoordinator` no sap si un lot de taulers s'avalua localment a la CPU o en una GPU NVIDIA remota/local; l'intercanvi és instantani mitjançant `SwitchableBatchEvaluator` i seleccionable des de la pestanya **Analysis** de la interfície.

---

## 2. Format binari Structure-of-Arrays (`CESC` v4)

Per aconseguir lectures coalescents (*warp-coalesced loads*) a la GPU, `encodeSoABatch` organitza els `batchSize` taulers en **Structure-of-Arrays** amb alineació de *pitch* a múltiples de `32` (`WARP_SIZE`), exactament alineat amb `cuda/cescacs_soa.h`:

1. **Capçalera (`PacketHeader`, 32 bytes little-endian)**:
   - `magic` (`uint32`): `0x43534543` (`"CESC"`)
   - `version` (`uint32`): `4`
   - `batchSize` (`uint32`): nombre de posicions al lot (`N`)
   - `pitch` (`uint32`): `ceil(N / 32) * 32`
   - `numHexes` (`uint32`): `169`
   - `flags` (`uint32`): bit `0` = `1` si el host envia els 10 canals topològics i de fase exactes
   - `reserved` (`uint64`): `0`
2. **Pesos heurístics (`EvaluatorWeightsWire`, 80 bytes, 20 × `int32`)**:
   - `material[0..8]` en l'ordre `[P, E, J, N, G, R, V, D, K]`
   - `threeBishopBonus` (`100`), `centerControlBonusPerRing` (`10`), `mobilityWeight` (`2`)
   - `kingMobilityWeight` (`5`), `ownCourtControlWeight` (`4`), `softPinPenaltyWeight` (`25`)
   - `troopStructureWeight` (`15`), `openingDisciplineWeight` (`20`), `endgamePawnWeight` (`10`), `threatPenaltyWeight` (`3`)
   - `kingSafetyRightsWeight` (`5`)
3. **Arrays SoA alineats a `pitch`**:
   - `turns[pitch]` (`uint8`): `0` (Blanques) / `1` (Negres)
   - `centerPhasePct[pitch]` (`int16`): factor de fase del centre (`40..115`%)
   - `mobilityDiff[pitch]` (`int16`): diferencial simètric de mobilitat efectiva (ajustada per fase i clavades)
   - `kingMobilityDiff[pitch]` (`int16`): diferencial de mobilitat segura del Rei (`w - b`)
   - `ownCourtDiff[pitch]` (`int16`): diferencial de domini de la pròpia cort (`line <= 8` vs `line >= 20`)
   - `softPinDiff[pitch]` (`int16`): diferencial de penalització per clavades relatives (`b_risk - w_risk`)
   - `troopStructureDiff[pitch]` (`int16`): diferencial d'estructura de tropes (peons + elefants, illes, endarrerits, passats)
   - `openingDisciplineDiff[pitch]` (`int16`): disciplina d'obertura de peces majors i pegassos
   - `endgamePawnDiff[pitch]` (`int16`): peons avançats/defensats i obsolescència d'elefants al final
   - `threatPenaltyDiff[pitch]` (`int16`): diferencial de penalització per peces amenaçades
   - `kingSafetyRightsDiff[pitch]` (`int16`): drets especials del Rei, seguretat/refugi del Rei i coordinació de Torres en l'enroc
   - `hexPlanes[169 * pitch]` (`uint8`): per a cada hexcac `h` (`0..168`), `0` si buit o `(pieceCode 1..9) | (0x10 si negre)`.
4. **Resposta del servidor**:
   - `int32[N]` en centipeons des de la perspectiva de les Blanques (`Content-Type: application/octet-stream`), amb capçaleres `X-Cuda-Kernel-Us` i `X-Cuda-Device`.

---

## 3. Disseny del kernel i memòria CUDA (`cuda/cescacs_eval.cu`)

- **Taules constants (`__constant__`)**:
  - `d_hex_color[169]` (`line % 3`), `d_hex_dist_f14[169]` (distància hexagonal respecte a `F14`) i `d_hex_line[169]` (línia transversal `0..28`) s'inicialitzen una vegada en arrancar.
  - Els 20 `int32` de pesos d'avaluació es carreguen a `__constant__` per a accés broadcast amb latència mínima.
- **Double-buffering i memòria fixada (*pinned memory*)**:
  - `CudaEvaluatorContext` manté dos parells de buffers fixats (`cudaMallocHost`) i dos fluxos (`cudaStream_t streams[2]`) per solapar transferències `HostToDevice` / `DeviceToHost` i execució del kernel sense bloquejar el servidor.
- **Funció d'avaluació paral·lela (`cescacsEvalKernel`)**:
  - Cada fil `tid` processa un tauler recorrent els `169` plans `hexPlanes[h * pitch + tid]`:
    - Suma material, calcula el control del centre escalat per `centerPhasePct[tid]` i la màscara de colors dels alfils (`J`) per aplicar el bo oficial de tres alfils (`+100` / `-100`).
    - Quan `flags & 1`, aplica els 10 canals exactes coalescents (garantint paritat total bit a bit amb `CpuReferenceEvaluator`). Si `flags == 0`, aplica aproximacions paral·leles GPU de mobilitat i ocupació de cort mitjançant `d_hex_line[h]`.

---

## 4. Compatibilitat de GPU (GTX 1060 → Targetes modernes), Compilació i Execució

### Compatibilitat amb GTX 1060 6GB i actualització futura
- **Zero dependències d'arquitectura moderna**: El kernel `cescacsEvalKernel` usa aritmètica entera estàndard, memòria `__constant__` i `cudaStream_t`, sense *Tensor Cores* ni instruccions exclusives d'Ampere/Hopper. Consumeix menys de **2 MB de VRAM** per defecte (molt per sota dels 6 GB d'una GTX 1060).
- **Binari portable per defecte (`sm_61` + PTX `compute_61`)**: Tant el `Makefile` com `CMakeLists.txt` compilen per defecte codi natiu per a **GTX 1060 (Pascal `sm_61`, Compute Capability 6.1)** juntament amb **PTX virtual (`compute_61`)**:
  - A la **GTX 1060** s'executa de manera nativa al 100% de rendiment.
  - En actualitzar a una GPU més moderna (**RTX 30xx/40xx/50xx**), **el mateix binari continua funcionant sense recompilar** perquè el driver NVIDIA compila (JIT) el PTX inclòs a la nova targeta.
- **Nota sobre la versió del CUDA Toolkit**: Utilitza **CUDA Toolkit 11.x o 12.x** mentre mantinguis la GTX 1060 (NVIDIA manté el suport complet de Pascal `sm_61` fins a CUDA 12.x).

### Compilar el dimoni CUDA
Dins la carpeta `cuda/` (amb `nvcc` instal·lat):

```bash
cd cuda
make          # Compila per a GTX 1060 (sm_61) + PTX compatible amb GPUs futures
```

Quan actualitzis a una GPU nova i vulguis optimitzar amb codi natiu específic (sense tocar el codi font):
```bash
cd cuda
make clean && make GPU_ARCH=native   # O GPU_ARCH=86 (RTX 30xx) / GPU_ARCH=89 (RTX 40xx)
```

O amb CMake:
```bash
cmake -S cuda -B cuda/build -DCMAKE_BUILD_TYPE=Release
cmake --build cuda/build -j
# En actualitzar de GPU:
cmake -S cuda -B cuda/build -DCMAKE_BUILD_TYPE=Release -DCMAKE_CUDA_ARCHITECTURES=native
cmake --build cuda/build -j
```

### Executar amb afinitat NUMA (Doble Xeon)
En sistemes amb dos sòcols Xeon, fixa el procés CUDA al node NUMA connectat físicament al bus PCIe de la GPU (comprova-ho amb `nvidia-smi topo -m` o `lstopo`):

```bash
numactl --cpunodebind=0 --membind=0 ./cuda/cescacs_cuda_server 8787
```

### Connectar des de la web estàtica
1. A la pestanya **Hex Prototype → Analysis**, selecciona **NVIDIA CUDA (SoA)**.
2. Deixa o ajusta el endpoint (per defecte `http://127.0.0.1:8787`, o un túnel SSH / IP de la xarxa local).
3. Prem **Check /health** per verificar la GPU detectada (`deviceName`, SMs, Compute Capability i VRAM) i prem **Evaluate**.
4. Si l'opció **Fallback to CPU Reference** està activada i el dimoni CUDA no és accessible (com passa en un navegador aïllat sense GPU local), `CudaEvaluatorAdapter` empaqueta igualment el lot SoA i delega automàticament a `CpuReferenceEvaluator` sense aturar el joc.
