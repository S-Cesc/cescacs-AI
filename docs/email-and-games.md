# C'escacs: Entrada manual per Email, Posicions inicials i Partides desades

Aquesta guia documenta els fluxos d'usuari i els formats d'intercanvi implementats a C'escacs per jugar per correu electrònic, configurar posicions inicials personalitzades i desar/carregar posicions i partides completes tant en mode local (GUI) com en mode remot (Bluetooth / Wi-Fi LAN / WebSocket).

---

## 1. Entrada manual de moviments i comunicació per Email

A la pestanya **Play & Email** de la interfície s'ofereix un flux complet per jugar per correspondència (email) o mitjançant entrada textual en **CTL-AN**:

### Formats de jugada acceptats
El parser (`parseCtlAnMove` a `src/core/notation.ts`) accepta:
- **Jugades estàndard i captures**: `E7-E13`, `E7‐E13`, `GD2-E5`, `JF6×G9`, `JF6xG9`
- **Prefixos de número de jugada copiats d'un email**: `1. E7-E13`, `12... K25-K23`
- **Guions automàtics de clients de correu**: `-` (ASCII), `‐` (`U+2010`), `–` (`U+2013`), `—` (`U+2014`)
- **Peó al pas i peó esquiu**: `E15@F14`, `D10@@E12`
- **Promocions**: `F26-F28=D`, `F26-F28=&` (en espera), `F28=R` (promoció diferida forçada)
- **Enrocs simples i dobles**: `KRK-II`, `KRD-DE`, `KRR-FGG`

*(Nota: si una jugada de promoció té més d'una peça recuperable disponible i no s'especifica el sufix `=D`, `=V`, `=R`, `=G`, `=N` o `=J`, el motor rebutja l'ambigüitat per evitar promocions involuntàries.)*

### Enviar la jugada per Email
Després de qualsevol jugada (feta clicant el tauler o manualment), `formatMoveForEmail` (`src/core/gameArchive.ts`) prepara automàticament:
- **Assumpte (`subject`)**: `C'escacs - Move <N> (<White|Black>: <CTL-AN>)`
- **Cos (`body`)**:
  - Última jugada en CTL-AN
  - Torn següent i número de jugada
  - Posició resultant en **PDTL**
  - Transcripció completa de la partida fins al moment
- Accions disponibles a la UI: **Copy for Email** (copia assumpte + cos al porta-retalls) i **Open Email App** (enllaç `mailto:` preomplert).
- L'opció **Sync manual move to connected remote peer** permet decidir si una jugada introduïda manualment s'ha d'enviar també al rival connectat per xarxa.

---

## 2. Posició inicial personalitzada (diferent de la posició per defecte)

Es pot establir una posició inicial diferent de l'estàndard (`INITIAL_CESCACS_PDTL`) per tres vies equivalents, totes validades per `parsePdtl`:

1. **Editor visual sobre el tauler (`Setup Position` / `PositionEditorBar.tsx`)**:
   - Activa la paleta **White / Black / Erase** i les 9 peces (`P, E, J, N, G, R, V, D, K`).
   - Clicar un hexcac hi col·loca o esborra la peça (mantenint com a màxim 1 Rei blanc i 1 Rei negre).
   - Permet definir torn inicial (`w`/`b`), drets d'enroc (`--`, `RKRrkr`, etc.) i número de jugada inicial.
   - Inclou plantilles ràpides (**Default**, **Kings Only**, **From Current**).
   - En prémer **Apply Initial Position**, la posició es serialitza a PDTL canònic, es marca com a posició inicial de la partida i se sincronitza automàticament amb el rival remot (`PDTL_RESET`).
2. **Entrada textual PDTL**: enganxar o editar directament la cadena PDTL a la pestanya **Position** i prémer **Load Position from PDTL & Play**.
3. **Càrrega des de fitxer `.pdtl`**.

---

## 3. Salvar i carregar posicions (`.pdtl`)

A la pestanya **Position**:
- **Save .pdtl**: Descarrega un fitxer de text pla `cescacs-position-m<N>.pdtl` amb la cadena PDTL completa de la posició actual.
- **Copy PDTL**: Copia la cadena PDTL al porta-retalls.
- **Load .pdtl**: Carrega un fitxer `.pdtl` o `.txt`, reinicia l'historial des d'aquella posició (marcant `initialPdtl = ""` si coincideix amb la posició per defecte, o amb el PDTL carregat si és personalitzada), actualitza la GUI i sincronitza el rival remot (`PDTL_RESET`).

---

## 4. Desar i carregar partides completes (Posició inicial opcional + Moviments)

Gestionat pel mòdul pur `src/core/gameArchive.ts` i `GameCoordinator.loadGame(...)`:

### Format JSON (`cescacs-game-v1`)
```json
{
  "format": "cescacs-game-v1",
  "initialPdtl": "",
  "moves": [
    "E7‐E13",
    "K24‐K21"
  ],
  "currentPdtl": "/28:v/.../0:V/ w RKRrkr - 0 2",
  "savedAtIso": "2026-12-17T12:45:00.000Z"
}
```
- **`initialPdtl`**: És una **cadena buida (`""`)** sempre que la partida hagi començat des de la posició inicial oficial per defecte (`INITIAL_CESCACS_PDTL`). Si la partida va començar des d'una posició personalitzada, conté exactament aquell PDTL inicial.
- **`moves`**: Tots els moviments posteriors en notació `CTL-AN`.

### Format text pla / Transcripció (apta per Email)
També es pot copiar i carregar en format text:
```text
[InitialPDTL ""]
1. E7‐E13 K24‐K21
2. G7‐G10
```
*(Si `InitialPDTL` és buit `""` o s'omet la capçalera, s'assumeix la posició inicial per defecte.)*

### Reproducció, validació i joc immediat (GUI i Remot)
En carregar una partida (`Choose File` o enganxant JSON/transcripció i prement **Load Game & Continue Playing**):
1. `GameCoordinator.loadGame` valida la posició inicial (o usa `INITIAL_CESCACS_PDTL` si `initialPdtl` és buit).
2. Reprodueix i valida **tots** els moviments seqüencialment mitjançant `RuleEngine`. Si algun moviment és il·legal o té error de sintaxi, informa de l'error sense corrompre la partida en curs.
3. Si tot és vàlid, actualitza `GameState`, `initialPdtl` i `BoardViewModel`.
4. Si hi ha un rival connectat per xarxa, envia automàticament un missatge **`GAME_SYNC`** amb `{ initialPdtl, moves }`; el rival reprodueix la mateixa seqüència i queda preparat per continuar jugant des d'aquell punt.
5. Si la connexió de xarxa s'estableix després de carregar la partida, el botó **Sync Current Game (Initial Position + Moves) to Peer** del panell de xarxa envia el paquet `GAME_SYNC` a l'instant.
