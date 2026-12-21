# C'escacs: Redisseny de la UI, Modes de Partida i Emparellament Host / Guest

Aquest document descriu el redisseny complet de la interfície del prototipus de **C'escacs** centrat en els quatre modes de joc, el cicle de vida explícit de la partida, el bloqueig automàtic durant el càlcul del motor i l'emparellament simètric **Host / Guest** entre dues instàncies d'aquest mateix programa.

> **Pla d'implementació original (Artifact):**
> Consulta el disseny aprovat i les decisions de producte completes a [implementation_plan.md](../.aistudio/artifacts/brain/183a6586-adbf-4525-9ff2-cb0a341fa00c/implementation_plan.md).

---

## 1. Els quatre modes de partida

La barra superior de partida (**Match Toolbar**, `src/infrastructure/HexBoardUI.tsx`) ofereix un selector amb quatre modes explícits (`GameMode` a `src/application/ports.ts`):

1. **`human-human` (Human–Human)**: Ambdós colors són controlats per humans (en local al mateix dispositiu, per correu electrònic o en xarxa entre una instància **Host** i una instància **Guest**).
2. **`human-machine` (Human–Machine)**: Blanques humanes, Negres controlades automàticament pel motor.
3. **`machine-human` (Machine–Human)**: Blanques controlades automàticament pel motor, Negres humanes.
4. **`machine-machine` (Machine–Machine)**: Partida automatitzada motor contra motor amb una pausa breu (`~750 ms`) entre jugades perquè es puguin seguir còmodament sobre l'hexcaquer.

**Regla de canvi de mode (`canSwitchMode`)**: Només es permet canviar entre els quatre modes quan la partida està en estat **`paused`** o **`finished`** (i no s'està calculant, ni connectat en mode **Guest**).

---

## 2. Cicle de vida de la partida (`MatchStatus`)

`GameCoordinator` (`src/application/useCases.ts`) gestiona una màquina d'estats explícita (`'paused' | 'active' | 'finished'`):

- **Estat inicial per defecte (`paused` a la jugada 0)**: Una partida nova arrenca en pausa per permetre escollir immediatament el mode, editar la posició inicial o carregar una partida sense passos previs.
- **Represa automàtica (*Automatic Resume*)**: Quan una partida amb participació humana està en estat `paused`, introduir una jugada legal pel jugador humà a qui li toca moure (clicant el tauler, escrivint en `CTL-AN` o prement un botó d'enroc) reprèn automàticament la partida (`active`) i executa la jugada. Si en `paused` li toca moure a la màquina, el motor espera fins que l'usuari premi **Resume**.
- **Controls en modes amb participació humana**:
  - **Pause / Resume**: Pausa la partida activa (cancel·lant qualsevol cerca en curs o temporitzador pendent mitjançant un `searchToken` monòton) o la reprèn. Quan està pausada, el botó canvia a **Resume**.
  - **Agree Draw / Offer Draw (`agreed-draw`, `1-1`)**:
    - En `human-human` local: confirmació en línia (`Confirm Draw (1-1)` / `Cancel`) que finalitza la partida amb `reason: 'agreed-draw'`.
    - En `human-human` connectat (Host / Guest): envia una oferta de taules (`DRAW_OFFER`) al rival, que veu els botons en línia **Accept Draw (1-1)** i **Decline**; qualsevol jugada o desconnexió cancel·la automàticament una oferta pendent.
    - En `human-machine` / `machine-human`: el motor avalua la posició des del seu propi punt de vista i accepta les taules (`1-1`) si no té un avantatge significatiu (`<= +35 cp`), o bé les rebutja.
  - **Resign**: Obre una confirmació en línia (`Confirm Resign` / `Cancel`, sense diàlegs bloquejants del navegador) que finalitza la partida (`finished`) atorgant la victòria al rival. En xarxa (Host/Guest), cada instància només pot abandonar pel seu propi color assignat.
- **Controls en mode `machine-machine`**:
  - S'amaguen **Pause**, **Agree/Offer Draw** i **Resign** i apareix un botó dedicat **Start / Stop** que inicia o atura el bucle de jugades automàtiques (`~750 ms` de separació entre jugades). Aturar-lo deixa la partida en estat `paused`.
- **Estat `finished` i `New Game`**:
  - Quan es detecta un desenllaç terminal (escac i mat `3-0`/`0-3`, ofegat `2-1`/`1-2`, material insuficient, repetició triple/quíntuple, regla de 50/75 jugades, taules pactades `agreed-draw` o abandonament), la partida passa a `finished`, bloqueja noves jugades i mostra el botó **New Game** per reiniciar netament en estat `paused` (bloquejat per a un Guest connectat).

---

## 3. Eliminació de *Evaluate Moves* i indicador de càlcul al tauler

- **Sense botó manual `Evaluate Moves` a la capçalera del tauler**: El motor juga automàticament quan li toca el torn en una partida activa. La pestanya **Analysis** (`EvaluatorPanel.tsx`) es conserva en mode de consulta per seleccionar/verificar el backend (**CPU** o **NVIDIA CUDA SoA**) i inspeccionar les puntuacions i jugades candidates de l'última cerca.
- **Bloqueig i avís de pensament sense tapar les peces**:
  - Mentre el motor calcula (`isComputing === true`), el tauler, els enrocs, les promocions i l'entrada de jugades queden bloquejats (`isBoardLocked`).
  - L'indicador `"Computer (White/Black) is thinking..."` es mostra fixat a la **cantonada superior esquerra** del contenidor de l'hexcaquer (`absolute top-0 left-0 z-10`) **sense vel fosc ni opacitat reduïda sobre el tauler**, de manera que l'usuari pot observar en tot moment amb total nitidesa la posició exacta de les peces sobre els 169 hexcacs.

---

## 4. Matriu de visibilitat i permisos per estat

Totes les restriccions s'apliquen tant visualment (`HexBoardUI.tsx`, `OpeningBookPanel.tsx`, `NetworkPanel.tsx`) com de manera autoritària dins de `GameCoordinator`:

| Control / Panell | Human–Human | Human–Machine | Machine–Human | Machine–Machine | Condició d'estat |
| :--- | :---: | :---: | :---: | :---: | :--- |
| Selector de 4 modes | Visible | Visible | Visible | Visible | Actiu només en `paused` o `finished` (bloquejat si és **Guest** connectat) |
| Botó **Explore Board** | Visible | Visible | Visible | Amagat | Desactivat durant càlcul o edició de posició |
| Botó **Explore Game** | Visible | Visible | Visible | Visible | Actiu en `paused` o `finished` un cop la partida té almenys 1 jugada (iniciada o carregada) |
| Botó **Evaluate Moves** (capçalera) | Eliminat | Eliminat | Eliminat | Eliminat | Substituït per torns automàtics del motor |
| Pestanya **Play** (entrada de jugades) | Visible | Visible | Visible | Amagada | Bloquejada al color assignat en xarxa i durant el càlcul o en `finished` |
| **Communicate Move by Email** | Visible | Visible | Visible | Amagat | Sempre accessible a `Human–Human` com a entrada alternativa del segon jugador |
| Panell **Multiplayer Network** | Visible | Amagat | Amagat | Amagat | Només disponible a `Human–Human` |
| **Pause / Resume**, **Agree/Offer Draw** i **Resign** | Visible | Visible | Visible | Amagat | Amagats en `finished`; sincronitzats amb el rival en xarxa (`DRAW_OFFER` / `MATCH_STATE`) |
| **Start / Stop** | Amagat | Amagat | Amagat | Visible | Substituït per **New Game** en `finished` |
| **Save Game** | Visible | Visible | Visible | Visible | Actiu només en `paused` o `finished` |
| **Load Game** i **Setup Position** | Visible | Visible | Visible | Visible | Actiu només en `paused` o `finished` (bloquejat si és **Guest** connectat) |
| **Save Current Game Line to Book** | Visible | Visible | Visible | Visible | Actiu **estrictament en `paused`** (i amb almenys 1 jugada feta) |

---

## 5. Emparellament en xarxa **Host / Guest** (dues instàncies del mateix programa)

En el mode `human-human`, dues instàncies completes d'aquesta mateixa aplicació es poden connectar sobre qualsevol dels 4 transports (`WebRTC LAN P2P`, `BroadcastChannel`, `Web Bluetooth LE` o `WebSocket Relay`):

- **Instància Host**:
  - Selecciona el rol **Host** i tria el seu propi color (**White** o **Black**).
  - En WebRTC LAN, el token d'Oferta (`createOfferToken(hostColor)`) codifica el color escollit. En connectar per qualsevol transport, el Host envia automàticament `ROLE_ASSIGN`, `GAME_SYNC` (posició inicial + historial) i `MATCH_STATE` (estat i desenllaç).
  - Manté l'autoritat exclusiva sobre `Setup Position`, `Load Game`, `New Game` i canvi de mode.
- **Instància Guest (parell remot)**:
  - Selecciona el rol **Guest** i s'uneix a la sessió del Host.
  - En rebre `ROLE_ASSIGN`, queda identificada automàticament amb el **color contrari** al del Host, sincronitza el tauler, l'historial i l'estat del partit, i restringeix les entrades locals de moviment al seu color assignat (mentre espera el Host, el tauler es bloqueja amb l'avís corresponent).
  - Bloqueja el canvi de mode, l'edició de posició i la càrrega de noves partides per evitar divergències amb el Host; continua podent usar **Explore Board**, **Communicate Move by Email**, **Pause/Resume**, **Offer/Accept/Decline Draw**, **Resign** (del seu color), **Save Game** (en `paused`/`finished`) i desar al **Llibre d'Obertures** (en `paused`).
  - En desconnectar-se (**Disconnect**), `pendingNetworkRole` i `activeNetworkRole` es reinicien a `'none'`, alliberant tots els bloquejos de rol per continuar en local o per correu electrònic.
- **Entrada alternativa per Email**: Dins de `human-human`, la secció **Communicate Move by Email** accepta jugades del segon jugador (`source: 'email'`) fins i tot si la connexió de xarxa restringeix l'entrada local a un sol color.

> *Nota*: Aquesta arquitectura cobreix l'emparellament entre **dues instàncies completes del programa actual**. Les especificacions per construir instàncies *Guest* lleugeres/reduïdes queden reservades per a una fase posterior.
