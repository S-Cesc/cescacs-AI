import {
  GameArchiveStatus,
  GameOutcome,
  GameOutcomeReason,
  GameState,
  INITIAL_CESCACS_PDTL,
  OfficialCescacsResult,
  formatOfficialCescacsResult,
} from './gameState';
import { formatCtlAnMove, parsePdtl, serializePdtl } from './notation';

export const CESCACS_AI_ANNOTATOR = 'Cescacs-AI';
export const CESCACS_AI_ID_PREFIX = 'Cescacs-AI';

let gameIdCounter = 0;

/**
 * Generates a unique game identifier always prefixed with "Cescacs-AI-".
 */
export function generateCescacsAiGameId(): string {
  gameIdCounter += 1;
  const now = new Date();
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mi = String(now.getUTCMinutes()).padStart(2, '0');
  const ss = String(now.getUTCSeconds()).padStart(2, '0');
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().slice(0, 6).toUpperCase()
      : Math.random().toString(36).slice(2, 8).toUpperCase();
  const seq = String(gameIdCounter).padStart(2, '0');
  return `${CESCACS_AI_ID_PREFIX}-${yyyy}${mm}${dd}-${hh}${mi}${ss}-${seq}${rand}`;
}

export interface SerializedCescacsGame {
  readonly format: 'cescacs-game-v1';
  /** Explicitly distinguishes finished games from games still in progress. */
  readonly status: GameArchiveStatus;
  /** Official C'escacs score ('3-0', '0-3', '2-1', '1-2', '1-1', or '*' while in progress). */
  readonly result: OfficialCescacsResult;
  /** Structured termination details when finished, or null while in progress. */
  readonly outcome: GameOutcome | null;
  /** Empty string ("") when the game starts from the default initial position. */
  readonly initialPdtl: string;
  /** All subsequent moves played from the initial position in CTL-AN notation. */
  readonly moves: readonly string[];
  readonly currentPdtl: string;
  readonly savedAtIso: string;
}

export interface SerializeGameArchiveOptions {
  readonly status?: GameArchiveStatus;
  readonly outcome?: GameOutcome | null;
}

export interface FormatAsciiGameOptions {
  readonly id?: string;
  readonly status?: GameArchiveStatus;
  readonly outcome?: GameOutcome | null;
  readonly whitePlayer?: string;
  readonly blackPlayer?: string;
  readonly date?: string;
  readonly event?: string;
  readonly site?: string;
  readonly title?: string;
  /** Include [PDTL-end "..."] at the end of the file (defaults to true). */
  readonly includePdtlEnd?: boolean;
}

export type MoveAssessmentMark = '??' | '?' | '?!' | '!?' | '!' | '!!';

export interface ParsedGameArchive {
  readonly ok: true;
  readonly initialPdtl: string;
  readonly moves: string[];
  readonly status: GameArchiveStatus;
  readonly result: OfficialCescacsResult;
  readonly outcome: GameOutcome | null;
  readonly endPdtl?: string;
  readonly tags?: Readonly<Record<string, readonly string[]>>;
  readonly moveAnnotations?: Readonly<Record<number, MoveAssessmentMark>>;
}

/**
 * Normalizes an initial PDTL string: returns "" when blank or equivalent to INITIAL_CESCACS_PDTL,
 * otherwise returns the canonical serialized PDTL string.
 */
export function normalizeInitialPdtl(pdtl?: string | null): string {
  const trimmed = (pdtl ?? '').trim();
  if (!trimmed) return '';
  const parsed = parsePdtl(trimmed);
  if (!parsed.ok) return trimmed;
  const canonical = serializePdtl(parsed.state);
  const defaultParsed = parsePdtl(INITIAL_CESCACS_PDTL);
  if (defaultParsed.ok && canonical === serializePdtl(defaultParsed.state)) {
    return '';
  }
  return canonical;
}

export function serializeGameArchive(
  state: GameState,
  initialPdtl?: string,
  options?: SerializeGameArchiveOptions
): SerializedCescacsGame {
  const outcome = options?.outcome ?? null;
  const status: GameArchiveStatus =
    options?.status ?? (outcome ? 'finished' : 'in-progress');
  const effectiveOutcome = status === 'finished' ? outcome : null;
  const result: OfficialCescacsResult =
    status === 'finished' ? formatOfficialCescacsResult(effectiveOutcome) : '*';

  return {
    format: 'cescacs-game-v1',
    status,
    result,
    outcome: effectiveOutcome,
    initialPdtl: normalizeInitialPdtl(initialPdtl),
    moves: state.history.map(formatCtlAnMove),
    currentPdtl: serializePdtl(state),
    savedAtIso: new Date().toISOString(),
  };
}

function escapeTagValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function ensureCescacsAiId(rawId?: string): string {
  const trimmed = (rawId ?? '').trim();
  if (trimmed.startsWith(`${CESCACS_AI_ID_PREFIX}-`) && trimmed.length > CESCACS_AI_ID_PREFIX.length + 1) {
    return trimmed;
  }
  return generateCescacsAiGameId();
}

function formatMoveForAsciiArchive(notation: string, isCheckmateFinal: boolean): string {
  // Replace Unicode hyphen (U+2010) with standard ASCII hyphen-minus
  const normalized = notation.replace(/‐/g, '-');
  if (isCheckmateFinal && !normalized.endsWith('#')) {
    return `${normalized}#`;
  }
  return normalized;
}

/**
 * Formats a C'escacs game in the official plain-text CTL-PGN exchange format.
 * Always identifies the writer as [Annotator "Cescacs-AI"] and emits an Id prefixed
 * with "Cescacs-AI-", initial/final [Result "..."], optional [Termination "..."],
 * [PDTL "..."] when starting from a custom/interrupted position, and [PDTL-end "..."].
 */
export function formatAsciiGame(
  state: GameState,
  initialPdtl?: string,
  options?: FormatAsciiGameOptions
): string {
  const normInitial = normalizeInitialPdtl(initialPdtl);
  const currentPdtl = serializePdtl(state);
  const outcome = options?.outcome ?? null;
  const status: GameArchiveStatus =
    options?.status ?? (outcome ? 'finished' : 'in-progress');
  const effectiveOutcome = status === 'finished' ? outcome : null;
  const result: OfficialCescacsResult =
    status === 'finished' ? formatOfficialCescacsResult(effectiveOutcome) : '*';
  const includePdtlEnd = options?.includePdtlEnd ?? true;
  const gameId = ensureCescacsAiId(options?.id);
  const dateStr = options?.date ?? new Date().toISOString().slice(0, 10);

  const lines: string[] = [
    `[Variant "C'escacs"]`,
    `[Id "${escapeTagValue(gameId)}"]`,
    `[Date "${escapeTagValue(dateStr)}"]`,
  ];

  if (options?.event) {
    lines.push(`[Event "${escapeTagValue(options.event)}"]`);
  }
  if (options?.site) {
    lines.push(`[Site "${escapeTagValue(options.site)}"]`);
  }
  if (options?.title) {
    lines.push(`[Title "${escapeTagValue(options.title)}"]`);
  }
  if (options?.whitePlayer) {
    lines.push(`[White "${escapeTagValue(options.whitePlayer)}"]`);
  }
  if (options?.blackPlayer) {
    lines.push(`[Black "${escapeTagValue(options.blackPlayer)}"]`);
  }

  lines.push(`[Annotator "${CESCACS_AI_ANNOTATOR}"]`);
  lines.push(`[Result "${result}"]`);

  // Official CTL-PGN places [PDTL "..."] as the last header tag before moves
  if (normInitial !== '') {
    lines.push(`[PDTL "${escapeTagValue(normInitial)}"]`);
  }

  const rawMoves = state.history.map(formatCtlAnMove);
  const moves = rawMoves.map((m, idx) =>
    formatMoveForAsciiArchive(
      m,
      idx === rawMoves.length - 1 && effectiveOutcome?.reason === 'checkmate'
    )
  );

  if (moves.length > 0) {
    lines.push('');

    const parsedInitial = normInitial ? parsePdtl(normInitial) : null;
    const startTurn = parsedInitial && parsedInitial.ok ? parsedInitial.state.turn : 'w';
    const startMoveNum = parsedInitial && parsedInitial.ok ? parsedInitial.state.moveNumber : 1;

    let moveNum = startMoveNum;
    let idx = 0;
    if (startTurn === 'b') {
      lines.push(`${moveNum}. ..., ${moves[0]}`);
      idx = 1;
      moveNum += 1;
    }

    while (idx < moves.length) {
      const whiteMove = moves[idx];
      const blackMove = moves[idx + 1];
      lines.push(
        blackMove ? `${moveNum}. ${whiteMove}, ${blackMove}` : `${moveNum}. ${whiteMove}`
      );
      idx += 2;
      moveNum += 1;
    }
  }

  lines.push('');
  lines.push(`[Result "${result}"]`);
  if (effectiveOutcome) {
    lines.push(`[Termination "${effectiveOutcome.reason}"]`);
  }
  if (includePdtlEnd) {
    lines.push(`[PDTL-end "${escapeTagValue(currentPdtl)}"]`);
  }

  return lines.join('\n');
}

export function formatGameTranscript(
  state: GameState,
  initialPdtl?: string,
  options?: FormatAsciiGameOptions
): string {
  return formatAsciiGame(state, initialPdtl, options);
}

const VALID_OUTCOME_REASONS = new Set<GameOutcomeReason>([
  'checkmate',
  'stalemate',
  'insufficient-material',
  'threefold-repetition',
  'fivefold-repetition',
  'fifty-move',
  'seventy-five-move',
  'agreed-draw',
  'resignation',
]);

const VALID_RESULTS = new Set<OfficialCescacsResult>(['3-0', '0-3', '2-1', '1-2', '1-1', '*']);

const VALID_ASSESSMENT_MARKS = new Set<MoveAssessmentMark>(['??', '?', '?!', '!?', '!', '!!']);

function parseArchivedOutcome(raw: unknown): GameOutcome | null | 'invalid' {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object') return 'invalid';
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.reason !== 'string' ||
    !VALID_OUTCOME_REASONS.has(obj.reason as GameOutcomeReason)
  ) {
    return 'invalid';
  }
  if (obj.winner !== 'w' && obj.winner !== 'b' && obj.winner !== 'draw') {
    return 'invalid';
  }
  if (typeof obj.label !== 'string' || obj.label.trim().length === 0) {
    return 'invalid';
  }
  return {
    reason: obj.reason as GameOutcomeReason,
    winner: obj.winner,
    label: obj.label.trim(),
  };
}

function normalizeResultToken(raw: string): OfficialCescacsResult | null {
  const cleaned = raw
    .trim()
    .replace(/^\((.*)\)$/, '$1')
    .replace(/[‐–—]/g, '-')
    .trim();
  if (VALID_RESULTS.has(cleaned as OfficialCescacsResult)) {
    return cleaned as OfficialCescacsResult;
  }
  return null;
}

function parseTerminationReason(raw: string): GameOutcomeReason | null {
  const norm = raw.trim().toLowerCase().replace(/[_\s]+/g, '-');
  if (VALID_OUTCOME_REASONS.has(norm as GameOutcomeReason)) {
    return norm as GameOutcomeReason;
  }
  if (
    norm === 'draw-by-agreement' ||
    norm === 'agreement' ||
    norm === 'mutual-agreement' ||
    norm === 'taules-pactades' ||
    norm === 'final-pactat'
  ) {
    return 'agreed-draw';
  }
  if (norm === 'resign' || norm === 'resigned' || norm === 'abandonament' || norm === 'abandonment') {
    return 'resignation';
  }
  if (norm === 'mate' || norm === 'mat' || norm === 'escac-i-mat') {
    return 'checkmate';
  }
  if (norm === 'ofegat') {
    return 'stalemate';
  }
  if (norm === 'insufficient' || norm === 'material-insuficient') {
    return 'insufficient-material';
  }
  if (norm === 'threefold' || norm === 'repeticio-triple') {
    return 'threefold-repetition';
  }
  if (norm === 'fivefold' || norm === 'repeticio-quintuple') {
    return 'fivefold-repetition';
  }
  if (norm === '50-move' || norm === 'fifty-move-rule') {
    return 'fifty-move';
  }
  if (norm === '75-move' || norm === 'seventy-five-move-rule') {
    return 'seventy-five-move';
  }
  return null;
}

function inferOutcomeFromResult(result: OfficialCescacsResult): GameOutcome | null {
  switch (result) {
    case '3-0':
      return { reason: 'resignation', winner: 'w', label: 'White wins (3-0)' };
    case '0-3':
      return { reason: 'resignation', winner: 'b', label: 'Black wins (0-3)' };
    case '2-1':
      return { reason: 'stalemate', winner: 'w', label: 'Stalemate (2-1) — White wins' };
    case '1-2':
      return { reason: 'stalemate', winner: 'b', label: 'Stalemate (1-2) — Black wins' };
    case '1-1':
      return { reason: 'agreed-draw', winner: 'draw', label: 'Draw by agreement (1-1)' };
    default:
      return null;
  }
}

function buildOutcomeFromResultAndReason(
  result: OfficialCescacsResult | null,
  reason: GameOutcomeReason | null
): GameOutcome | null {
  if (!reason) {
    return result ? inferOutcomeFromResult(result) : null;
  }

  switch (reason) {
    case 'agreed-draw':
      return { reason: 'agreed-draw', winner: 'draw', label: 'Draw by agreement (1-1)' };
    case 'insufficient-material':
      return {
        reason: 'insufficient-material',
        winner: 'draw',
        label: 'Draw (1-1) — Insufficient material',
      };
    case 'threefold-repetition':
      return {
        reason: 'threefold-repetition',
        winner: 'draw',
        label: 'Draw (1-1) — Threefold repetition',
      };
    case 'fivefold-repetition':
      return {
        reason: 'fivefold-repetition',
        winner: 'draw',
        label: 'Draw (1-1) — Fivefold repetition',
      };
    case 'fifty-move':
      return { reason: 'fifty-move', winner: 'draw', label: 'Draw (1-1) — 50-move rule' };
    case 'seventy-five-move':
      return {
        reason: 'seventy-five-move',
        winner: 'draw',
        label: 'Draw (1-1) — 75-move rule',
      };
    case 'checkmate': {
      const winner = result === '0-3' ? 'b' : 'w';
      return {
        reason: 'checkmate',
        winner,
        label: `Checkmate — ${winner === 'w' ? 'White' : 'Black'} wins`,
      };
    }
    case 'stalemate': {
      const winner = result === '1-2' || result === '0-3' ? 'b' : 'w';
      return {
        reason: 'stalemate',
        winner,
        label: `Stalemate (${winner === 'w' ? '2-1' : '1-2'}) — ${winner === 'w' ? 'White' : 'Black'} wins`,
      };
    }
    case 'resignation': {
      const winner = result === '0-3' ? 'b' : 'w';
      const loser = winner === 'w' ? 'Black' : 'White';
      return {
        reason: 'resignation',
        winner,
        label: `${winner === 'w' ? 'White' : 'Black'} wins (${loser} resigned)`,
      };
    }
  }
}

function parseRedefineMap(rawValues: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const val of rawValues) {
    const pairs = val.split(/[,;\s]+/).filter(Boolean);
    for (const pair of pairs) {
      const m = pair.match(/^([A-Z])@([EJNGRVDK])$/i);
      if (m) {
        map.set(m[1].toUpperCase(), m[2].toUpperCase());
      }
    }
  }
  return map;
}

function applyRedefineToPdtl(pdtl: string, redefineMap: Map<string, string>): string {
  if (redefineMap.size === 0 || !pdtl) return pdtl;
  const parts = pdtl.trim().split(/\s+/);
  if (parts.length === 0) return pdtl;
  parts[0] = parts[0].replace(/[A-Za-z]/g, (ch) => {
    const upper = ch.toUpperCase();
    const mapped = redefineMap.get(upper);
    if (!mapped) return ch;
    return ch === upper ? mapped : mapped.toLowerCase();
  });
  if (parts.length >= 3) {
    parts[2] = parts[2].replace(/[A-Za-z]/g, (ch) => {
      const upper = ch.toUpperCase();
      const mapped = redefineMap.get(upper);
      if (!mapped) return ch;
      return ch === upper ? mapped : mapped.toLowerCase();
    });
  }
  return parts.join(' ');
}

function applyRedefineToMoveToken(token: string, redefineMap: Map<string, string>): string {
  if (redefineMap.size === 0) return token;

  // Castling with redefined rook (e.g. T@R => KTK-II -> KRK-II, KTD-DE -> KRD-DE, KTT-FGG -> KRR-FGG)
  const castlingMatch = token.match(/^K([A-Z])([A-Z])([-‐–—][A-Z]{2,4})$/i);
  if (castlingMatch) {
    const c1 = redefineMap.get(castlingMatch[1].toUpperCase()) ?? castlingMatch[1].toUpperCase();
    const c2 = redefineMap.get(castlingMatch[2].toUpperCase()) ?? castlingMatch[2].toUpperCase();
    if (c1 === 'R' && (c2 === 'K' || c2 === 'D' || c2 === 'R')) {
      return `K${c1}${c2}${castlingMatch[3]}`;
    }
  }

  // Delayed promotion: F28=Q -> F28=D
  const delayedPromo = token.match(/^([PTABCDEFGHIKLXZ]\d{1,2})=([A-Z])$/i);
  if (delayedPromo) {
    const p = redefineMap.get(delayedPromo[2].toUpperCase()) ?? delayedPromo[2].toUpperCase();
    return `${delayedPromo[1]}=${p}`;
  }

  // Standard move: optional moving piece + origin + sep + optional captured piece + dest + optional promo
  const stdMove = token.match(
    /^([A-Z])?([PTABCDEFGHIKLXZ]\d{1,2})([-‐–—×x*@]+)([A-Z])?([PTABCDEFGHIKLXZ]\d{1,2})(?:=([A-Z]|&))?(.*)$/i
  );
  if (stdMove) {
    const p1 = stdMove[1] ? (redefineMap.get(stdMove[1].toUpperCase()) ?? stdMove[1]) : '';
    const p2 = stdMove[4] ? (redefineMap.get(stdMove[4].toUpperCase()) ?? stdMove[4]) : '';
    const promo = stdMove[6]
      ? stdMove[6] === '&'
        ? '=&'
        : `=${redefineMap.get(stdMove[6].toUpperCase()) ?? stdMove[6]}`
      : '';
    return `${p1}${stdMove[2]}${stdMove[3]}${p2}${stdMove[5]}${promo}${stdMove[7] ?? ''}`;
  }

  return token;
}

function parseAsciiGameArchive(
  rawText: string
): ParsedGameArchive | { ok: false; error: string } {
  const tags: Record<string, string[]> = {};
  let topLevelBody = '';
  let braceDepth = 0;
  let parenDepth = 0;

  let i = 0;
  const len = rawText.length;

  while (i < len) {
    const ch = rawText[i];

    // Inside nested { ... } comment: track nested braces only
    if (braceDepth > 0) {
      if (ch === '{') {
        braceDepth += 1;
      } else if (ch === '}') {
        braceDepth -= 1;
        if (braceDepth === 0 && parenDepth === 0) {
          topLevelBody += ' ';
        }
      }
      i += 1;
      continue;
    }

    // Start of comment (at top level or inside variation)
    if (ch === '{') {
      braceDepth = 1;
      i += 1;
      continue;
    }

    if (ch === '}') {
      return { ok: false, error: 'Unexpected closing comment brace "}".' };
    }

    // Inside variation ( ... ): track nested parens (comments inside parens are handled above)
    if (parenDepth > 0) {
      if (ch === '(') {
        parenDepth += 1;
      } else if (ch === ')') {
        parenDepth -= 1;
        if (parenDepth === 0) {
          topLevelBody += ' ';
        }
      }
      i += 1;
      continue;
    }

    // Start of variation — except draw-offer indicator "(=)" or result "(*)"
    if (ch === '(') {
      const ahead3 = rawText.slice(i, i + 3);
      if (ahead3 === '(=)') {
        topLevelBody += ' (=) ';
        i += 3;
        continue;
      }
      if (ahead3 === '(*)') {
        topLevelBody += ' (*) ';
        i += 3;
        continue;
      }
      parenDepth = 1;
      i += 1;
      continue;
    }

    if (ch === ')') {
      return { ok: false, error: 'Unexpected closing variation parenthesis ")".' };
    }

    // Top-level tag [TagName "Value"] or [TagName Value]
    if (ch === '[') {
      let j = i + 1;
      let inQuotes = false;
      let escaped = false;
      while (j < len) {
        const c = rawText[j];
        if (inQuotes) {
          if (escaped) {
            escaped = false;
          } else if (c === '\\') {
            escaped = true;
          } else if (c === '"') {
            inQuotes = false;
          }
        } else {
          if (c === '"') {
            inQuotes = true;
          } else if (c === ']') {
            break;
          }
        }
        j += 1;
      }

      if (j >= len || rawText[j] !== ']') {
        return { ok: false, error: 'Unclosed metadata tag "[".' };
      }

      const tagContent = rawText.slice(i + 1, j).trim();
      const quotedMatch = tagContent.match(/^([A-Za-z][A-Za-z0-9_-]*)\s+"((?:\\.|[^"\\])*)"$/);
      const unquotedMatch = !quotedMatch
        ? tagContent.match(/^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/)
        : null;

      if (quotedMatch || unquotedMatch) {
        const key = (quotedMatch ?? unquotedMatch)![1];
        const rawVal = (quotedMatch ?? unquotedMatch)![2];
        const value = quotedMatch
          ? rawVal.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
          : rawVal.trim();
        if (!tags[key]) {
          tags[key] = [];
        }
        tags[key].push(value);
      }
      topLevelBody += ' ';
      i = j + 1;
      continue;
    }

    topLevelBody += ch;
    i += 1;
  }

  if (braceDepth > 0) {
    return { ok: false, error: 'Unclosed comment brace "{" in game text.' };
  }
  if (parenDepth > 0) {
    return { ok: false, error: 'Unclosed variation parenthesis "(" in game text.' };
  }

  // Lookup helper (case-insensitive)
  const getTagValues = (...names: string[]): string[] => {
    const lowerSet = new Set(names.map((n) => n.toLowerCase()));
    const out: string[] = [];
    for (const [k, vals] of Object.entries(tags)) {
      if (lowerSet.has(k.toLowerCase())) {
        out.push(...vals);
      }
    }
    return out;
  };

  // Validate Variant tag if present
  const variantValues = getTagValues('Variant');
  for (const v of variantValues) {
    const normVariant = v.trim().toLowerCase().replace(/['’`\s-]/g, '');
    if (normVariant !== 'cescacs') {
      return {
        ok: false,
        error: `Unsupported game variant "${v}". Expected "C'escacs".`,
      };
    }
  }

  const redefineMap = parseRedefineMap(getTagValues('Redefine'));

  const initialPdtlValues = getTagValues('PDTL', 'DPTL', 'InitialPDTL').filter(
    (v) => v.trim().length > 0
  );
  const rawInitialPdtl = initialPdtlValues[initialPdtlValues.length - 1] ?? '';
  const initialPdtl = applyRedefineToPdtl(rawInitialPdtl.trim(), redefineMap);

  const endPdtlValues = getTagValues('PDTL-end', 'DPTL-end').filter((v) => v.trim().length > 0);
  const endPdtl = endPdtlValues.length > 0
    ? applyRedefineToPdtl(endPdtlValues[endPdtlValues.length - 1].trim(), redefineMap)
    : undefined;

  // Result tag resolution: prefer last explicit [Result ...], allowing footer to override header
  let tagResult: OfficialCescacsResult | null = null;
  for (const rawRes of getTagValues('Result')) {
    const normalized = normalizeResultToken(rawRes);
    if (!normalized) {
      return {
        ok: false,
        error: `Invalid [Result "${rawRes}"] tag. Expected "3-0", "0-3", "2-1", "1-2", "1-1", or "*".`,
      };
    }
    tagResult = normalized;
  }

  // Termination / reason tag resolution
  let terminationReason: GameOutcomeReason | null = null;
  for (const rawTerm of getTagValues('Termination', 'Reason', 'Outcome', 'ResultReason')) {
    const parsedReason = parseTerminationReason(rawTerm);
    if (parsedReason) {
      terminationReason = parsedReason;
    }
  }

  // Tokenize top-level move stream
  const moves: string[] = [];
  const moveAnnotations: Record<number, MoveAssessmentMark> = {};
  let bodyResult: OfficialCescacsResult | null = null;

  const rawTokens = topLevelBody
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  for (const rawToken of rawTokens) {
    // Strip trailing comma or colon delimiter from token
    const tok = rawToken.replace(/[,;:]+$/, '').trim();
    if (!tok) continue;

    // Skip move numbers: "1.", "12...", "1?", "3…", ".6."
    if (/^\.?\d+\s*(?:\.{1,3}|\?|…)$/.test(tok)) {
      continue;
    }

    // Skip Black-first continuation placeholder: "...", "…"
    if (/^(?:\.{3}|…)$/.test(tok)) {
      continue;
    }

    // Skip draw-offer indicator "(=)" or numeric NAGs "$1", "$[1]", forced move "◇"
    if (tok === '(=)' || tok === '◇' || /^\$\[?\d+\]?$/.test(tok)) {
      continue;
    }

    // Standalone assessment mark: "??", "?", "?!", "!?", "!", "!!"
    if (VALID_ASSESSMENT_MARKS.has(tok as MoveAssessmentMark)) {
      if (moves.length > 0) {
        moveAnnotations[moves.length - 1] = tok as MoveAssessmentMark;
      }
      continue;
    }

    // Bare result token at end of moves: "3-0", "0-3", "2-1", "1-2", "1-1", "*", "(*)"
    const bareRes = normalizeResultToken(tok);
    if (bareRes) {
      bodyResult = bareRes;
      continue;
    }

    // Check for inline glued assessment mark at end of move token (e.g. "H6-H12?!")
    let moveStr = tok;
    const gluedMarkMatch = moveStr.match(/(\?\?|\?!|!\?|!!|\?|!)$/);
    let gluedMark: MoveAssessmentMark | null = null;
    if (gluedMarkMatch) {
      gluedMark = gluedMarkMatch[1] as MoveAssessmentMark;
      moveStr = moveStr.slice(0, -gluedMark.length);
    }

    // Strip any glued move number prefix (e.g. "1.E7-E13") or leading dot
    moveStr = moveStr.replace(/^\.?\d+\s*(?:\.{1,3}|\?|…)\s*/, '').trim();
    if (!moveStr) continue;

    const normalizedMove = applyRedefineToMoveToken(moveStr, redefineMap);
    moves.push(normalizedMove);
    if (gluedMark) {
      moveAnnotations[moves.length - 1] = gluedMark;
    }
  }

  // Final result precedence: footer/body non-* result or final tag result
  const finalResult: OfficialCescacsResult =
    tagResult && tagResult !== '*'
      ? tagResult
      : bodyResult && bodyResult !== '*'
        ? bodyResult
        : (tagResult ?? bodyResult ?? '*');

  const isFinished =
    finalResult !== '*' || terminationReason !== null;
  const resolvedOutcome = isFinished
    ? buildOutcomeFromResultAndReason(finalResult, terminationReason)
    : null;
  const resolvedResult: OfficialCescacsResult = isFinished
    ? (finalResult !== '*' ? finalResult : formatOfficialCescacsResult(resolvedOutcome))
    : '*';

  return {
    ok: true,
    initialPdtl,
    moves,
    status: isFinished ? 'finished' : 'in-progress',
    result: resolvedResult,
    outcome: resolvedOutcome,
    ...(endPdtl ? { endPdtl } : {}),
    ...(Object.keys(tags).length > 0 ? { tags } : {}),
    ...(Object.keys(moveAnnotations).length > 0 ? { moveAnnotations } : {}),
  };
}

export function parseGameArchive(
  rawText: string
): ParsedGameArchive | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Game data is empty.' };
  }

  // 1. Try JSON game archive format when input is valid JSON object
  if (trimmed.startsWith('{')) {
    let jsonObj: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonObj = parsed as Record<string, unknown>;
      }
    } catch {
      // Could be a CTL-PGN ASCII file starting with a "{ comment }" block;
      // only fail as invalid JSON if it clearly looks like a JSON archive payload.
      if (/"(?:format|moves|initialPdtl)"\s*:/.test(trimmed)) {
        return { ok: false, error: 'Invalid JSON syntax in saved game.' };
      }
    }

    if (jsonObj) {
      if (!Array.isArray(jsonObj.moves)) {
        return { ok: false, error: 'JSON game archive must include a "moves" array.' };
      }
      const moves = jsonObj.moves
        .map((m) => String(m).trim())
        .filter((m) => m.length > 0);
      const initialRaw =
        typeof jsonObj.initialPdtl === 'string' ? jsonObj.initialPdtl.trim() : '';

      let status: GameArchiveStatus | null = null;
      if (jsonObj.status !== undefined) {
        if (jsonObj.status !== 'in-progress' && jsonObj.status !== 'finished') {
          return {
            ok: false,
            error: 'JSON game archive "status" must be "in-progress" or "finished".',
          };
        }
        status = jsonObj.status;
      }

      let result: OfficialCescacsResult | null = null;
      if (jsonObj.result !== undefined) {
        if (
          typeof jsonObj.result !== 'string' ||
          !VALID_RESULTS.has(jsonObj.result as OfficialCescacsResult)
        ) {
          return {
            ok: false,
            error: 'JSON game archive "result" must be "3-0", "0-3", "2-1", "1-2", "1-1", or "*".',
          };
        }
        result = jsonObj.result as OfficialCescacsResult;
      }

      const parsedOutcome = parseArchivedOutcome(jsonObj.outcome);
      if (parsedOutcome === 'invalid') {
        return { ok: false, error: 'JSON game archive contains an invalid "outcome" object.' };
      }

      const resolvedStatus: GameArchiveStatus =
        status ??
        (parsedOutcome !== null || (result !== null && result !== '*')
          ? 'finished'
          : 'in-progress');
      const resolvedOutcome: GameOutcome | null =
        resolvedStatus === 'finished'
          ? (parsedOutcome ?? (result ? inferOutcomeFromResult(result) : null))
          : null;
      const resolvedResult: OfficialCescacsResult =
        resolvedStatus === 'finished'
          ? (result && result !== '*' ? result : formatOfficialCescacsResult(resolvedOutcome))
          : '*';

      return {
        ok: true,
        initialPdtl: initialRaw,
        moves,
        status: resolvedStatus,
        result: resolvedResult,
        outcome: resolvedOutcome,
      };
    }
  }

  // 2. Plain-text ASCII CTL-PGN format (tags, nested { ... } comments, ( ... ) variations, annotations)
  return parseAsciiGameArchive(trimmed);
}

export function formatMoveForEmail(
  state: GameState,
  initialPdtl?: string,
  options?: FormatAsciiGameOptions
): { subject: string; body: string; mailtoHref: string } {
  const lastMove = state.lastMove ? formatCtlAnMove(state.lastMove) : null;
  const currentPdtl = serializePdtl(state);
  const transcript = formatAsciiGame(state, initialPdtl, options);
  const playedSide = state.turn === 'w' ? 'Black' : 'White';
  const displayedMoveNumber =
    state.turn === 'w' ? Math.max(1, state.moveNumber - 1) : state.moveNumber;

  const subject = lastMove
    ? `C'escacs - Move ${displayedMoveNumber} (${playedSide}: ${lastMove})`
    : `C'escacs - Position Setup (Move ${state.moveNumber})`;

  const bodyLines = [
    lastMove
      ? `Move: ${displayedMoveNumber}${playedSide === 'Black' ? '...' : '.'} ${lastMove}`
      : 'Initial Position:',
    `Next turn: ${state.turn === 'w' ? 'White' : 'Black'} (Move ${state.moveNumber})`,
    '',
    `PDTL: ${currentPdtl}`,
    '',
    'Game transcript:',
    transcript,
  ];
  const body = bodyLines.join('\n');
  const mailtoHref = `mailto:?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;

  return { subject, body, mailtoHref };
}
