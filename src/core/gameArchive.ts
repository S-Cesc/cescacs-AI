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

export interface ParsedGameArchive {
  readonly ok: true;
  readonly initialPdtl: string;
  readonly moves: string[];
  readonly status: GameArchiveStatus;
  readonly result: OfficialCescacsResult;
  readonly outcome: GameOutcome | null;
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

export function formatGameTranscript(state: GameState, initialPdtl?: string): string {
  const normInitial = normalizeInitialPdtl(initialPdtl);
  const moves = state.history.map(formatCtlAnMove);

  const lines: string[] = [`[InitialPDTL "${normInitial}"]`];
  if (moves.length === 0) {
    return lines[0];
  }

  // Pair moves cleanly using starting turn from initial position
  const startTurn = normInitial
    ? (() => {
        const parsed = parsePdtl(normInitial);
        return parsed.ok ? parsed.state.turn : 'w';
      })()
    : 'w';
  const startMoveNum = normInitial
    ? (() => {
        const parsed = parsePdtl(normInitial);
        return parsed.ok ? parsed.state.moveNumber : 1;
      })()
    : 1;

  let moveNum = startMoveNum;
  let idx = 0;
  if (startTurn === 'b' && moves.length > 0) {
    lines.push(`${moveNum}... ${moves[0]}`);
    idx = 1;
    moveNum++;
  }

  while (idx < moves.length) {
    const whiteMove = moves[idx];
    const blackMove = moves[idx + 1];
    lines.push(blackMove ? `${moveNum}. ${whiteMove} ${blackMove}` : `${moveNum}. ${whiteMove}`);
    idx += 2;
    moveNum++;
  }

  return lines.join('\n');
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

export function parseGameArchive(
  rawText: string
): ParsedGameArchive | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Game data is empty.' };
  }

  // 1. Try JSON game archive format
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!Array.isArray(parsed.moves)) {
        return { ok: false, error: 'JSON game archive must include a "moves" array.' };
      }
      const moves = parsed.moves
        .map((m) => String(m).trim())
        .filter((m) => m.length > 0);
      const initialRaw = typeof parsed.initialPdtl === 'string' ? parsed.initialPdtl.trim() : '';

      let status: GameArchiveStatus | null = null;
      if (parsed.status !== undefined) {
        if (parsed.status !== 'in-progress' && parsed.status !== 'finished') {
          return {
            ok: false,
            error: 'JSON game archive "status" must be "in-progress" or "finished".',
          };
        }
        status = parsed.status;
      }

      let result: OfficialCescacsResult | null = null;
      if (parsed.result !== undefined) {
        if (typeof parsed.result !== 'string' || !VALID_RESULTS.has(parsed.result as OfficialCescacsResult)) {
          return {
            ok: false,
            error: 'JSON game archive "result" must be "3-0", "0-3", "2-1", "1-2", "1-1", or "*".',
          };
        }
        result = parsed.result as OfficialCescacsResult;
      }

      const parsedOutcome = parseArchivedOutcome(parsed.outcome);
      if (parsedOutcome === 'invalid') {
        return { ok: false, error: 'JSON game archive contains an invalid "outcome" object.' };
      }

      const resolvedStatus: GameArchiveStatus =
        status ?? (parsedOutcome !== null || (result !== null && result !== '*') ? 'finished' : 'in-progress');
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
    } catch {
      return { ok: false, error: 'Invalid JSON syntax in saved game.' };
    }
  }

  // 2. Plain-text transcript format: optional [InitialPDTL "..."] header + CTL-AN moves
  let initialPdtl = '';
  let body = trimmed;
  const headerMatch = trimmed.match(/^\[\s*InitialPDTL\s+"([^"]*)"\s*\]\s*/i);
  if (headerMatch) {
    initialPdtl = headerMatch[1].trim();
    body = trimmed.slice(headerMatch[0].length);
  }

  // Strip comments in { ... } and move numbers like "1." or "12..."
  const withoutComments = body.replace(/\{[^}]*\}/g, ' ');
  const tokens = withoutComments
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && !/^\d+\.{1,3}$/.test(t));

  return {
    ok: true,
    initialPdtl,
    moves: tokens,
    status: 'in-progress',
    result: '*',
    outcome: null,
  };
}

export function formatMoveForEmail(
  state: GameState,
  initialPdtl?: string
): { subject: string; body: string; mailtoHref: string } {
  const lastMove = state.lastMove ? formatCtlAnMove(state.lastMove) : null;
  const currentPdtl = serializePdtl(state);
  const transcript = formatGameTranscript(state, initialPdtl);
  const playedSide = state.turn === 'w' ? 'Black' : 'White';
  const displayedMoveNumber = state.turn === 'w' ? Math.max(1, state.moveNumber - 1) : state.moveNumber;

  const subject = lastMove
    ? `C'escacs - Move ${displayedMoveNumber} (${playedSide}: ${lastMove})`
    : `C'escacs - Position Setup (Move ${state.moveNumber})`;

  const bodyLines = [
    lastMove ? `Move: ${displayedMoveNumber}${playedSide === 'Black' ? '...' : '.'} ${lastMove}` : 'Initial Position:',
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
