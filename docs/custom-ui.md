# Guia per substituir la interfície del prototipus per la teva pròpia UI

Aquesta guia està pensada per a desenvolupadors humans que vulguin construir la seva pròpia interfície gràfica (Canvas, WebGL, SVG propi, Three.js, React o un altre framework) aprofitant tot el motor de regles, notació, avaluació i xarxa de **C'escacs** sense reescriure lògica de negoci.

*(Per veure l'especificació del redisseny actual del prototip —els 4 modes de partida, cicle de vida `Paused`/`Active`/`Finished` i emparellament Host/Guest—, consulta `docs/ui-redesign.md` i el pla original a [implementation_plan.md](../.aistudio/artifacts/brain/183a6586-adbf-4525-9ff2-cb0a341fa00c/implementation_plan.md).)*

---

## 1. La regla d'or: què es queda i què es canvia

L'arquitectura separa el projecte en quatre capes. Per canviar completament l'aspecte visual i els controls, **només cal substituir la Capa 4 (`src/infrastructure/` i el cablejat inicial a `src/App.tsx`)**:

| Carpeta / Capa | S'ha de tocar? | Funció |
| :--- | :---: | :--- |
| `src/core/` (Domini) | **No** | Regles oficials de C'escacs (169 hexcacs, CTL, PDTL, CTL-AN, peons, cavalls, elefants, enrocs, promocions) |
| `src/application/` (Casos d'ús) | **No** | `GameCoordinator` i definició dels ports (`IGamePresenter`, `INetworkTransport`, `IBatchEvaluator`) |
| `src/adapters/` (Adaptadors) | **No** *(només si amplies dades visuals)* | `BoardPresenter`, controladors, avaluador CPU/CUDA i transports de xarxa (WebRTC, Bluetooth, WebSocket, Broadcast) |
| `src/infrastructure/` i `src/App.tsx` | **Sí** | La teva UI del tauler, els teus formularis i el teu panell de connexió |

---

## 2. Què rep la teva interfície: `BoardViewModel`

La teva UI **no llegeix mai directament l'estat intern del joc** (`GameState`). En lloc d'això, `BoardPresenter` li entrega un objecte immutable `BoardViewModel` (`src/application/ports.ts`) llest per dibuixar:

### Dades principals del tauler
- **`cells`**: Llista dels 169 hexcacs del tauler. Cada element (`BoardCellViewModel`) inclou:
  - `key`: Coordenada CTL en text (ex. `"F14"`, `"E1"`, `"G27"`).
  - `q` i `line`: Coordenades numèriques (`q` de `-7` a `+7`; `line` de `0` a `28`). Per convertir-les a píxels `(x, y)` pots fer servir la utilitat `ctlToPixel({ q, line }, hexSize)` de `src/core/hexCoords.ts` o la teva pròpia projecció.
  - `colorIndex`: `0` (hexcac negre), `1` (hexcac blanc), `2` (hexcac de color, línia central `14`).
  - `piece`: Si està ocupat, `{ color: 'w' | 'b', type: 'P' | 'E' | 'J' | 'N' | 'G' | 'R' | 'V' | 'D' | 'K' }`.
  - Banderes visuals ja calculades: `isSelected`, `isLegalTarget`, `isLastMoveFrom`, `isLastMoveTo`, `isBestMoveFrom`, `isBestMoveTo`.

### Estat de la partida i missatges
- **`turn`** (`'w' | 'b'`) i **`turnLabel`** (`"White to move"` / `"Black to move"`).
- **`moveNumber`**: Número de jugada actual.
- **`isInCheck`**: `true` si el rei actiu està en escac.
- **`checkSymbol`** / **`checkLabel`**: Notació estàndard de C'escacs per a l'estat d'escac del rei actiu (`'#'` mat, `'++'` escac doble, `'+^'` escac adjacent o de salt de cavall, `'+∞'` escac a distància) o `null` si no hi ha escac, amb la seva etiqueta descriptiva per a *tooltips*.
- **`statusMessage`** / **`errorMessage`**: Text informatiu o d'error de validació/sintaxi per mostrar a l'usuari.
- **`moveLog`**: Llista de jugades fetes en format `CTL-AN`.
- **`lastMoveNotation`**: Última jugada feta en `CTL-AN` (o `null` si encara no n'hi ha cap).
- **`gameId`**: Identificador únic de la partida amb prefix `Cescacs-AI-` (usat a l'etiqueta `[Id "..."]` en exportar ASCII CTL-PGN).
- **`initialPdtl`**: Cadena `PDTL` inicial de la partida. És **`""` (buida)** si la partida va començar des de la posició oficial per defecte, o el `PDTL` inicial si es va partir d'una posició personalitzada.
- **`isCustomInitialPosition`**: `true` si `initialPdtl !== ""`.
- **`pdtlString`**: Estat complet actual en format `PDTL` (per mostrar-lo, copiar-lo o desar-lo).
- **`gameAsciiText`** / **`transcriptText`**: Partida completa en format ASCII oficial `CTL-PGN` amb `[Variant "C'escacs"]`, `[Id "Cescacs-AI-..."]`, `[Annotator "Cescacs-AI"]`, `[PDTL "..."]` (si escau), seqüència de moviments, `[Result "..."]`, `[Termination "..."]` (si finalitzada) i `[PDTL-end "..."]`.
- **`gameArchiveJson`**: JSON específic del programa (`{ format: "cescacs-game-v1", status, result, outcome, initialPdtl, moves, currentPdtl, savedAtIso }`), distingint explícitament partides `"in-progress"` (`result: "*"`, `outcome: null`) de `"finished"` (`3-0`/`0-3`/`2-1`/`1-2`/`1-1` + `outcome`).
- **`emailDraft`**: Objecte `{ subject, body, mailtoHref }` llest per copiar o obrir al client de correu electrònic amb l'última jugada, el PDTL actual i la transcripció.

### Modes, cicle de vida, xarxa Host/Guest i banderes de capacitat
- **`gameMode`**: `'human-human' | 'human-machine' | 'machine-human' | 'machine-machine'`.
- **`matchStatus`**: `'paused' | 'active' | 'finished'`.
- **`gameOutcome`**: `{ reason: 'checkmate' | 'stalemate' | 'insufficient-material' | 'threefold-repetition' | 'fivefold-repetition' | 'fifty-move' | 'seventy-five-move' | 'agreed-draw' | 'resignation', winner: 'w' | 'b' | 'draw', label: string } | null`.
- **`pendingDrawOfferBy`**: Color (`'w' | 'b'`) que té una proposta de taules pendent de resposta en xarxa, o `null`.
- **`isComputing`**: `true` mentre el motor calcula la jugada següent (al prototip mostra l'avís a la cantonada superior esquerra del tauler sense vel fosc).
- **`multiplayer`**: `{ isRemoteConnected, role: 'none' | 'host' | 'guest', hostColor: 'w' | 'b', localColor: 'w' | 'b' | null }`.
- **Banderes autoritàries de UI**: `hasHuman`, `canSwitchMode`, `canSaveGame`, `canLoadGame`, `canEditPosition`, `canSaveToOpeningBook`, `canExploreGame`, `isBoardLocked`, `isEngineTurn`, `isWaitingForRemotePeer`.

### Controls especials de C'escacs
- **`availableCastlings`**: Llista d'enrocs simples (`KRK-*`, `KRD-*`) i dobles (`KRR-*`) legals en la posició actual.
- **`pendingPromotion`**: Quan hi ha una promoció pendent de triar peça (o una promoció forçada d'un peó que estava en espera `=&`), conté `{ from, to, options, isDelayed }`. La teva UI només ha de mostrar les opcions de `options`.
- **`candidateMoves`**: Resultat de l'última cerca (`[{ move, scoreCentipawns, notation }]`) per pintar fletxes o rànquings a la pestanya d'anàlisi.

---

## 3. Què envia la teva interfície: els Controladors

La teva UI no executa mai regles ni modifica el tauler pel seu compte. Quan l'usuari interactua, simplement crida un mètode dels controladors (`src/adapters/controllers.ts`):

### `BoardController` (interacció visual i cicle de vida de partida)
- `boardController.handleHexClick({ q, line })`: En clicar o tocar un hexcac. Selecciona la peça, mostra destins legals o completa una jugada (amb represa automàtica si la partida era en `paused` i mou l'humà al torn).
- `boardController.handleConfirmPromotion(pieceType)`: Quan l'usuari escull una peça a `pendingPromotion.options`.
- `boardController.handleCastling(code)`: Quan l'usuari prem un enroc concret (ex. `"KRD-DE"` o `"KRR-FGG"`).
- `boardController.handleSetGameMode(mode)`: Canvia entre `human-human`, `human-machine`, `machine-human` i `machine-machine` (només en `paused` o `finished`, mai en mode Guest connectat).
- `boardController.handlePauseGame()` / `handleResumeGame()` / `handleOfferOrAgreeDraw()` / `handleAcceptDrawOffer()` / `handleDeclineDrawOffer()` / `handleResignGame()` / `handleNewGame()`: Controlen el cicle de vida (`Pause`/`Resume`, `Start`/`Stop` en `machine-machine`, `Agree Draw` / `Offer Draw` + `Accept`/`Decline`, `Resign` i `New Game`).
- `boardController.handleSetPreferredHostColor(color)` / `handlePrepareNetworkRole(role, offerHostColor?)`: Configura el color del Host o prepara la instància en rol `host` / `guest`.
- `boardController.createExplorationSnapshot()`: Retorna una còpia aïllada del `GameState` actual per obrir **Explore Board** (sense alterar la partida activa ni emetre res per xarxa).
- `boardController.createGameExplorationTimeline()`: Retorna la línia temporal completa des de la posició inicial fins a la jugada actual per obrir **Explore Game** (disponible quan `canExploreGame` és `true`, és a dir, partida iniciada/carregada en `paused` o `finished`).
- `boardController.analyzePositionForBothSides(state, topN)`: Calcula simultàniament les peces amenaçades (`analyzeThreatenedPieces`) i la previsió de millors peces/jugades tant per al jugador actiu com per a l'oponent (`docs/exploration-sandbox.md`).

### `TextCommandController` (entrada de text, email, posicions i partides)
- `textController.submitMoveText(rawMove, { broadcast, source })`: Processa una jugada escrita en `CTL-AN` o copiada d'un email (`source: 'manual' | 'email'`, on `'email'` actua com a entrada alternativa en `human-human`). Accepta prefixos `1.` / `12...` (ex. `"1. E7-E13"`, `"JF6×G9"`, `"KRD-DE"`, `"F28=D"`).
- `textController.applySetupText(pdtlRaw, broadcast)`: Valida i carrega una posició inicial en format `PDTL` (només quan `canEditPosition` és `true`).
- `textController.loadGameText(rawArchive, broadcast)`: Analitza i reprodueix una partida completa des d'un JSON (`cescacs-game-v1`) o una transcripció `[InitialPDTL "..."]` + jugades (només quan `canLoadGame` és `true`).
- `textController.loadGame(initialPdtl, moves, broadcast)`: Carrega i valida programàticament una posició inicial opcional (`""` per defecte) i una llista de jugades `CTL-AN`.
- `textController.syncGameToPeer()`: Envia `ROLE_ASSIGN`, `GAME_SYNC` i `MATCH_STATE` al Guest connectat per xarxa.

---

## 4. Connectar el teu propi panell de xarxa (Bluetooth / Wi-Fi LAN / WebSocket)

Si substitueixes `src/infrastructure/NetworkPanel.tsx` per la teva pròpia UI de connexió, els adaptadors de `src/adapters/network/` exposen tot el que necessites:

- **Canviar de canal en temps real**:
  `switchableTransport.setTransport(transport)` on `transport` pot ser `webRtcTransport`, `bluetoothTransport`, `broadcastTransport` o `webSocketTransport`.
- **Escoltar l'estat de la connexió**:
  `switchableTransport.subscribeState((state) => ...)` retorna `{ adapterName, status: 'idle' | 'connecting' | 'connected' | 'error', detail }`.
- **Operacions de cada transport**:
  - **Wi-Fi LAN P2P (`webRtcTransport`)**: `createOfferToken(hostColor?)`, `acceptOfferAndCreateAnswer(offer)`, `getReceivedOfferHostColor()`, `acceptAnswerToken(answer)`, `disconnect()`.
  - **Bluetooth LE (`bluetoothTransport`)**: `connect()`, `disconnect()` i `WebBluetoothNetworkTransport.isSupported()`.
  - **Mateix navegador (`broadcastTransport`)**: `connect()`, `disconnect()`.
  - **Relay WebSocket (`webSocketTransport`)**: `connect('ws://...')`, `disconnect()`.

No cal fer res manualment per enviar o rebre jugades: `GameCoordinator` ja sincronitza automàticament les jugades locals (`MOVE`), l'assignació de rol Host/Guest (`ROLE_ASSIGN`), l'estat de partida (`MATCH_STATE`), les ofertes/acceptacions/rebuigs de taules (`DRAW_OFFER`), els canvis de posició (`PDTL_RESET`) i les partides carregades (`GAME_SYNC`), i valida totes les dades rebudes abans d'actualitzar el `BoardViewModel`. Si vols forçar una resincronització manual des del Host, només cal cridar `textController.syncGameToPeer()`.

---

## 5. Passos pràctics per fer el canvi

1. **Crea el teu component** (per exemple `src/infrastructure/MyBoardUI.tsx`) que rebi:
   ```ts
   interface MyBoardUIProps {
     viewModel: BoardViewModel;
     boardController: BoardController;
     textController: TextCommandController;
   }
   ```
2. **Substitueix `src/App.tsx`**:
   - Mantén el bloc `useMemo` que crea `BoardPresenter`, `GameCoordinator`, `BoardController`, `TextCommandController`, els transports de xarxa (`SwitchableNetworkTransport`) i el selector d'avaluador (`SwitchableBatchEvaluator` amb `CpuReferenceEvaluator` i `CudaEvaluatorAdapter`; consulta `docs/cuda-infrastructure.md`).
   - Elimina les pestanyes de documentació (`ContextViewer`, `NotationDocsViewer`, la vista de capes) si vols una aplicació centrada únicament en el joc.
   - Renderitza `<MyBoardUI ... />` (reutilitzant o substituint `EvaluatorPanel.tsx` i `NetworkPanel.tsx`) quan `viewModel` estigui llest.
3. **Comprova la compilació**:
   Executa `npm run lint` (`tsc --noEmit`) i `npm run build` per assegurar que tots els tipus encaixen.

---

## 6. I si la meva UI necessita dades noves que no són al `BoardViewModel`?

Si vols mostrar informació nova (per exemple: llista de peces capturades, rellotge per jugador, indicadors personalitzats o lletres de peces amb `[Redefine]`):

1. Afegeix el camp necessari a `BoardViewModel` dins **`src/application/ports.ts`**.
2. Calcula aquest camp a **`BoardPresenter.present(...)`** (`src/adapters/boardPresenter.ts`) a partir de `GameState`.
3. Pinta'l al teu component de **`src/infrastructure/`**.

D'aquesta manera la teva interfície continua sent purament visual, fàcil de mantenir i completament independent de les regles del joc i del motor d'avaluació.
