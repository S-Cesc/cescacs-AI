# Agent Instructions (`AGENTS.md`)

Aquest fitxer defineix les instruccions obligatòries per a qualsevol agent que treballi en aquest repositori (**C'escacs**).

## Registre obligatori de prompts (`docs/prompt-sequence.md`)

1. **Sempre** que responguis a un prompt de l'usuari, has d'afegir al final de `docs/prompt-sequence.md` una nova entrada separada per `---` que contingui:
   - El **prompt exacte de l'usuari** emmarcat amb `<mark>...</mark>`.
   - El **model / agent** i el **temps d'execució** (`Ran for ...`, mesurat des de l'inici del torn fins a la finalització, o amb marca horària d'inici i fi).
   - La **resposta enviada a l'usuari**.
2. Respecta el format cronològic existent a `docs/prompt-sequence.md` sense eliminar ni reescriure entrades anteriors.

## Referències d'arquitectura

- Consulta `context.md` i els documents dins `docs/` (`rules.md`, `notation.md`, `heuristics-and-learning.md`, `cuda-infrastructure.md`, `ui-redesign.md`, etc.) abans de modificar el motor o la interfície.
- Mantén sempre la regla de dependències de Clean Architecture (`src/core` sense dependències externes) i la paritat CPU / CUDA (`src/adapters/cpuEvaluatorAdapter.ts`, `src/adapters/cudaSoaCodec.ts`, `cuda/cescacs_soa.h`, `cuda/cescacs_eval.cu`).
