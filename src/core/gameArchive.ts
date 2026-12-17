import { GameState, INITIAL_CESCACS_PDTL } from './gameState';
import { formatCtlAnMove, parsePdtl, serializePdtl } from './notation';

export interface SerializedCescacsGame {
  readonly format: 'cescacs-game-v1';
  /** Empty string ("") when the game starts from the default initial position. */
  readonly initialPdtl: string;
  /** All subsequent moves played from the initial position in CTL-AN notation. */
  readonly moves: readonly string[];
  readonly currentPdtl: string;
  readonly savedAtIso: string;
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
  initialPdtl?: string
): SerializedCescacsGame {
  return {
    format: 'cescacs-game-v1',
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

export function parseGameArchive(
  rawText: string
): { ok: true; initialPdtl: string; moves: string[] } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Game data is empty.' };
  }

  // 1. Try JSON game archive format
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as Partial<SerializedCescacsGame>;
      if (!Array.isArray(parsed.moves)) {
        return { ok: false, error: 'JSON game archive must include a "moves" array.' };
      }
      const moves = parsed.moves
        .map((m) => String(m).trim())
        .filter((m) => m.length > 0);
      const initialRaw = typeof parsed.initialPdtl === 'string' ? parsed.initialPdtl.trim() : '';
      return {
        ok: true,
        initialPdtl: initialRaw,
        moves,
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
