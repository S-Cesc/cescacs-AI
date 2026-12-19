import {
  IOpeningBookPort,
  OpeningBookArchiveV1,
  OpeningBookEntry,
  OpeningBookMoveCandidate,
} from '../application/ports';
import { GameState, INITIAL_CESCACS_PDTL, Move } from '../core/gameState';
import {
  formatCtlAnMove,
  parseCtlAnMove,
  parsePdtl,
} from '../core/notation';
import {
  applyMoveUnchecked,
  generateAllLegalMoves,
  validateAndApplyCastling,
  validateAndApplyMove,
} from '../core/ruleEngine';
import {
  canonicalPdtl4,
  computeZobristKey,
  formatZobristHex,
} from '../core/zobrist';

const STORAGE_KEY = 'cescacs_opening_book_v1';

export interface StarterOpeningSpec {
  readonly id: string;
  readonly name: string;
  readonly moves: readonly string[];
  readonly weight: number;
  readonly description: string;
}

export const STARTER_CESCACS_OPENINGS: readonly StarterOpeningSpec[] = [
  {
    id: 'ales-oblics',
    name: 'Obertura de les Ales Obliqües',
    moves: ['I5-K6', 'GH26-I21', 'C5-B6', 'GD26-C21'],
    weight: 120,
    description: 'Desplegament ràpid dels peons oblics per activar columnes laterals i ales.',
  },
  {
    id: 'transposicio-ales',
    name: 'Variant Inversa de les Ales (Transposició)',
    moves: ['C5-B6', 'GD26-C21', 'I5-K6', 'GC21-E15'],
    weight: 110,
    description: 'Ordre invers cap a les mateixes posicions via transposició Zobrist de 64 bits.',
  },
  {
    id: 'triple-dama',
    name: 'Salt Triple Central de Dama',
    moves: ['E7-E13', 'JF22-H16', 'JF4-E7', 'I23-K22'],
    weight: 95,
    description: 'Ocupació immediata del centre amb el salt triple del peó E7 i desenvolupament d’alfil.',
  },
  {
    id: 'triple-rei',
    name: 'Salt Triple Central de Rei',
    moves: ['G7-G13', 'I23-K22', 'GH2-G7', 'RI25-I13'],
    weight: 95,
    description: 'Avanç central simètric amb activació del Pegàs i ruptura lateral de Torre.',
  },
  {
    id: 'pegas-occidental',
    name: 'Sistema del Pegàs Occidental',
    moves: ['GD2-C7', 'I23-K22', 'GH2-I7', 'RI25-I13'],
    weight: 90,
    description: 'Desenvolupament coordinat dels dos Pegàs controlant diagonals i salts abans dels peons.',
  },
  {
    id: 'pegas-oriental',
    name: 'Sistema del Pegàs Oriental',
    moves: ['GH2-I7', 'C23-B22', 'GD2-C7', 'RC25-C13'],
    weight: 85,
    description: 'Resposta asimètrica amb pressió directa de la Torre negra sobre la columna C.',
  },
  {
    id: 'cavall-oriental',
    name: 'Cavalcada de Cavall Oriental',
    moves: ['NG3-L11', 'C23-B22', 'E7-E13'],
    weight: 70,
    description: 'Activació immediata del Cavall cap a L11 combinada amb avanç central.',
  },
  {
    id: 'triple-lateral',
    name: "Salt Triple Lateral d'Àliga",
    moves: ['I5-I11', 'I23-I17', 'GH2-I7'],
    weight: 65,
    description: 'Lluita oberta pel control avançat de la columna I.',
  },
];

interface MutableBookEntry {
  readonly zobristHex: string;
  readonly canonicalPdtl4: string;
  moves: OpeningBookMoveCandidate[];
}

export class CescacsOpeningBook implements IOpeningBookPort {
  private readonly entries = new Map<string, MutableBookEntry>();
  private readonly listeners = new Set<() => void>();

  constructor(loadSaved = true) {
    if (loadSaved && this.tryLoadFromStorage()) {
      return;
    }
    this.seedStarterBook(false);
  }

  public subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    this.saveToStorage();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private saveToStorage(): void {
    try {
      if (typeof window !== 'undefined' && window.localStorage) {
        window.localStorage.setItem(STORAGE_KEY, this.exportBookJson());
      }
    } catch {
      // Ignore storage quota or SSR errors
    }
  }

  private tryLoadFromStorage(): boolean {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return false;
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return false;
      const res = this.importBookJson(raw, 'replace', false);
      return res.ok && this.entries.size > 0;
    } catch {
      return false;
    }
  }

  public seedStarterBook(notify = true): void {
    this.entries.clear();
    for (const spec of STARTER_CESCACS_OPENINGS) {
      this.recordLineFromNotationList('', spec.moves, {
        openingName: spec.name,
        weight: spec.weight,
        comment: spec.description,
        accumulateWeight: false,
        notify: false,
      });
    }
    if (notify) this.emit();
    else this.saveToStorage();
  }

  public clearBook(): void {
    this.entries.clear();
    this.emit();
  }

  public lookup(state: GameState): readonly OpeningBookMoveCandidate[] {
    const zobristHex = formatZobristHex(computeZobristKey(state));
    const entry = this.entries.get(zobristHex);
    if (!entry) return [];
    return [...entry.moves].sort((a, b) => b.weight - a.weight);
  }

  public selectMove(
    state: GameState,
    policy: 'tournament' | 'selfplay' = 'tournament',
    temperature = 1.0
  ): OpeningBookMoveCandidate | null {
    const candidates = this.lookup(state);
    if (candidates.length === 0) return null;

    if (policy === 'tournament' || candidates.length === 1) {
      return candidates[0];
    }

    const temp = Math.max(0.1, temperature);
    const weights = candidates.map((c) => Math.pow(Math.max(1, c.weight), 1 / temp));
    const sum = weights.reduce((acc, w) => acc + w, 0);
    let r = Math.random() * sum;
    for (let i = 0; i < candidates.length; i++) {
      r -= weights[i];
      if (r <= 0) return candidates[i];
    }
    return candidates[0];
  }

  public upsertPositionMove(
    state: GameState,
    moveNotation: string,
    options?: {
      weight?: number;
      openingName?: string;
      comment?: string;
      accumulateWeight?: boolean;
      notify?: boolean;
    }
  ): boolean {
    const zobristHex = formatZobristHex(computeZobristKey(state));
    const pdtl4 = canonicalPdtl4(state);
    const weight = Math.max(1, Math.round(options?.weight ?? 50));
    const accumulate = options?.accumulateWeight ?? true;

    let entry = this.entries.get(zobristHex);
    if (!entry) {
      entry = { zobristHex, canonicalPdtl4: pdtl4, moves: [] };
      this.entries.set(zobristHex, entry);
    }

    const existingIdx = entry.moves.findIndex((m) => m.moveNotation === moveNotation);
    if (existingIdx >= 0) {
      const prev = entry.moves[existingIdx];
      const nextWeight = accumulate ? prev.weight + weight : Math.max(prev.weight, weight);
      entry.moves[existingIdx] = {
        moveNotation,
        weight: nextWeight,
        openingName: options?.openingName?.trim() || prev.openingName,
        comment: options?.comment?.trim() || prev.comment,
      };
      if (options?.notify !== false) this.emit();
      return false;
    }

    entry.moves.push({
      moveNotation,
      weight,
      openingName: options?.openingName?.trim() || undefined,
      comment: options?.comment?.trim() || undefined,
    });
    entry.moves.sort((a, b) => b.weight - a.weight);

    if (options?.notify !== false) this.emit();
    return true;
  }

  public adjustMoveWeight(state: GameState, moveNotation: string, delta: number): void {
    const zobristHex = formatZobristHex(computeZobristKey(state));
    const entry = this.entries.get(zobristHex);
    if (!entry) return;

    const idx = entry.moves.findIndex((m) => m.moveNotation === moveNotation);
    if (idx < 0) return;

    const nextWeight = entry.moves[idx].weight + delta;
    if (nextWeight <= 0) {
      entry.moves.splice(idx, 1);
      if (entry.moves.length === 0) {
        this.entries.delete(zobristHex);
      }
    } else {
      entry.moves[idx] = { ...entry.moves[idx], weight: nextWeight };
      entry.moves.sort((a, b) => b.weight - a.weight);
    }
    this.emit();
  }

  public removeMove(state: GameState, moveNotation: string): void {
    const zobristHex = formatZobristHex(computeZobristKey(state));
    const entry = this.entries.get(zobristHex);
    if (!entry) return;

    entry.moves = entry.moves.filter((m) => m.moveNotation !== moveNotation);
    if (entry.moves.length === 0) {
      this.entries.delete(zobristHex);
    }
    this.emit();
  }

  public recordMovesFromGameHistory(
    initialPdtl: string,
    history: readonly Move[],
    options?: { openingName?: string; weight?: number; comment?: string }
  ): { ok: true; pliesRecorded: number; newPositions: number } | { ok: false; error: string } {
    if (history.length === 0) {
      return { ok: false, error: 'Current game has no moves played yet.' };
    }
    const basePdtl = initialPdtl.trim() === '' ? INITIAL_CESCACS_PDTL : initialPdtl;
    const parsed = parsePdtl(basePdtl);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }

    let state = parsed.state;
    let newPositions = 0;

    for (let i = 0; i < history.length; i++) {
      const move = history[i];
      const notation = formatCtlAnMove(move);
      const hadKey = this.entries.has(formatZobristHex(computeZobristKey(state)));
      this.upsertPositionMove(state, notation, {
        weight: options?.weight ?? 80,
        openingName: options?.openingName,
        comment: i === 0 ? options?.comment : undefined,
        accumulateWeight: true,
        notify: false,
      });
      if (!hadKey) newPositions++;
      state = applyMoveUnchecked(state, move);
    }

    this.emit();
    return { ok: true, pliesRecorded: history.length, newPositions };
  }

  public recordLineFromNotationList(
    initialPdtl: string,
    rawMoves: readonly string[],
    options?: {
      openingName?: string;
      weight?: number;
      comment?: string;
      accumulateWeight?: boolean;
      notify?: boolean;
    }
  ): { ok: true; pliesRecorded: number; newPositions: number } | { ok: false; error: string } {
    const basePdtl = initialPdtl.trim() === '' ? INITIAL_CESCACS_PDTL : initialPdtl;
    const parsed = parsePdtl(basePdtl);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }

    let state = parsed.state;
    let pliesRecorded = 0;
    let newPositions = 0;

    for (const token of rawMoves) {
      const cmd = parseCtlAnMove(token);
      if (!cmd.ok) {
        return { ok: false, error: `Invalid move "${token}": ${cmd.error}` };
      }

      let res: { ok: true; state: GameState; move: Move } | { ok: false; error: string };
      if (cmd.kind === 'CASTLING') {
        res = validateAndApplyCastling(state, cmd.code);
      } else if (cmd.kind === 'DELAYED_PROMOTION') {
        const legal = generateAllLegalMoves(state);
        const match = legal.find(
          (m) => m.isDelayedPromotion && m.promotion === cmd.promotion
        );
        res = match
          ? { ok: true, state: applyMoveUnchecked(state, match), move: match }
          : { ok: false, error: `Illegal delayed promotion "${token}".` };
      } else {
        res = validateAndApplyMove(state, cmd.from, cmd.to, {
          promotion: cmd.promotion,
        });
      }

      if (!res.ok) {
        return { ok: false, error: `Illegal move "${token}" at ply ${pliesRecorded + 1}: ${res.error}` };
      }

      const notation = formatCtlAnMove(res.move);
      const hadKey = this.entries.has(formatZobristHex(computeZobristKey(state)));
      this.upsertPositionMove(state, notation, {
        weight: options?.weight ?? 80,
        openingName: options?.openingName,
        comment: pliesRecorded === 0 ? options?.comment : undefined,
        accumulateWeight: options?.accumulateWeight ?? true,
        notify: false,
      });
      if (!hadKey) newPositions++;
      state = res.state;
      pliesRecorded++;
    }

    if (options?.notify !== false) this.emit();
    return { ok: true, pliesRecorded, newPositions };
  }

  public importTranscript(
    rawText: string,
    options?: { openingName?: string; weight?: number }
  ): { ok: true; pliesRecorded: number; newPositions: number } | { ok: false; error: string } {
    const initialMatch = rawText.match(/\[(?:InitialPDTL|PDTL)\s+"([^"]*)"\]/i);
    const initialPdtl = initialMatch ? initialMatch[1] : '';
    const cleaned = rawText
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\{[^}]*\}/g, ' ')
      .replace(/\b\d+\s*\.{1,3}/g, ' ')
      .replace(/\b(3-0|0-3|2-1|1-2|1-1|\*)\b/g, ' ');

    const tokens = cleaned
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);

    if (tokens.length === 0) {
      return { ok: false, error: 'No CTL-AN moves found in input text.' };
    }

    return this.recordLineFromNotationList(initialPdtl, tokens, {
      openingName: options?.openingName,
      weight: options?.weight ?? 60,
      accumulateWeight: true,
      notify: true,
    });
  }

  public exportBookJson(): string {
    const entries: OpeningBookEntry[] = [...this.entries.values()]
      .sort((a, b) => a.zobristHex.localeCompare(b.zobristHex))
      .map((e) => ({
        zobristHex: e.zobristHex,
        canonicalPdtl4: e.canonicalPdtl4,
        moves: [...e.moves].sort((a, b) => b.weight - a.weight),
      }));

    const archive: OpeningBookArchiveV1 = {
      format: 'cescacs-opening-book-v1',
      hashSpec: 'zobrist-64bit-pdtl4-169x18',
      updatedAtIso: new Date().toISOString(),
      entries,
    };

    return JSON.stringify(archive, null, 2);
  }

  public importBookJson(
    rawJson: string,
    mode: 'merge' | 'replace' = 'merge',
    notify = true
  ): { ok: true; entriesLoaded: number } | { ok: false; error: string } {
    try {
      const parsed = JSON.parse(rawJson) as Partial<OpeningBookArchiveV1>;
      if (parsed.format !== 'cescacs-opening-book-v1' || !Array.isArray(parsed.entries)) {
        return {
          ok: false,
          error: 'Expected format "cescacs-opening-book-v1" with an entries array.',
        };
      }

      if (mode === 'replace') {
        this.entries.clear();
      }

      let count = 0;
      for (const rawEntry of parsed.entries) {
        if (
          typeof rawEntry?.zobristHex !== 'string' ||
          typeof rawEntry?.canonicalPdtl4 !== 'string' ||
          !Array.isArray(rawEntry.moves)
        ) {
          continue;
        }
        let target = this.entries.get(rawEntry.zobristHex);
        if (!target) {
          target = {
            zobristHex: rawEntry.zobristHex,
            canonicalPdtl4: rawEntry.canonicalPdtl4,
            moves: [],
          };
          this.entries.set(rawEntry.zobristHex, target);
        }

        for (const m of rawEntry.moves) {
          if (typeof m?.moveNotation !== 'string' || typeof m?.weight !== 'number') continue;
          const existing = target.moves.findIndex((x) => x.moveNotation === m.moveNotation);
          if (existing >= 0) {
            target.moves[existing] = {
              moveNotation: m.moveNotation,
              weight:
                mode === 'merge'
                  ? target.moves[existing].weight + Math.max(1, Math.round(m.weight))
                  : Math.max(1, Math.round(m.weight)),
              openingName: m.openingName || target.moves[existing].openingName,
              comment: m.comment || target.moves[existing].comment,
            };
          } else {
            target.moves.push({
              moveNotation: m.moveNotation,
              weight: Math.max(1, Math.round(m.weight)),
              openingName: m.openingName,
              comment: m.comment,
            });
          }
        }
        target.moves.sort((a, b) => b.weight - a.weight);
        count++;
      }

      if (notify) this.emit();
      return { ok: true, entriesLoaded: count };
    } catch {
      return { ok: false, error: 'Malformed Opening Book JSON.' };
    }
  }

  public getStats(): {
    positionsCount: number;
    totalMovesCount: number;
    namedOpeningsCount: number;
  } {
    let totalMovesCount = 0;
    const names = new Set<string>();
    for (const entry of this.entries.values()) {
      totalMovesCount += entry.moves.length;
      for (const m of entry.moves) {
        if (m.openingName) names.add(m.openingName);
      }
    }
    return {
      positionsCount: this.entries.size,
      totalMovesCount,
      namedOpeningsCount: names.size,
    };
  }
}
