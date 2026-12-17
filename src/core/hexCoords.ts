export const CTL_COLUMNS = [
  'P',
  'T',
  'A',
  'B',
  'C',
  'D',
  'E',
  'F',
  'G',
  'H',
  'I',
  'K',
  'L',
  'X',
  'Z',
] as const;

export type CtlColumn = (typeof CTL_COLUMNS)[number];

/**
 * CTL Hex coordinate:
 * - q: signed column offset from central column F (-7 for P .. +7 for Z)
 * - line: transversal line 0..28 (0 at White's F0 vertex, 14 at center F14, 28 at Black's F28)
 */
export interface HexCoord {
  readonly q: number;
  readonly line: number;
}

export const ORTHOGONAL_DELTAS: readonly HexCoord[] = [
  { q: 0, line: 2 },
  { q: 0, line: -2 },
  { q: 1, line: 1 },
  { q: 1, line: -1 },
  { q: -1, line: 1 },
  { q: -1, line: -1 },
];

export const DIAGONAL_DELTAS: readonly HexCoord[] = [
  { q: 2, line: 0 },
  { q: -2, line: 0 },
  { q: 1, line: 3 },
  { q: 1, line: -3 },
  { q: -1, line: 3 },
  { q: -1, line: -3 },
];

export const KNIGHT_DELTAS: readonly HexCoord[] = [
  { q: 1, line: 5 },
  { q: 1, line: -5 },
  { q: -1, line: 5 },
  { q: -1, line: -5 },
  { q: 2, line: 4 },
  { q: 2, line: -4 },
  { q: -2, line: 4 },
  { q: -2, line: -4 },
  { q: 3, line: 1 },
  { q: 3, line: -1 },
  { q: -3, line: 1 },
  { q: -3, line: -1 },
];

export function isValidCtlHex(coord: HexCoord): boolean {
  if (coord.q < -7 || coord.q > 7) return false;
  const absQ = Math.abs(coord.q);
  if (coord.line < absQ || coord.line > 28 - absQ) return false;
  return (absQ & 1) === (coord.line & 1);
}

export function hexToCtl(coord: HexCoord): string {
  const col = CTL_COLUMNS[coord.q + 7];
  return `${col}${coord.line}`;
}

export function parseCtl(raw: string): HexCoord | null {
  const match = raw.trim().toUpperCase().match(/^([PTABCDEFGHIKLXZ])(\d{1,2})$/);
  if (!match) return null;
  const colIdx = CTL_COLUMNS.indexOf(match[1] as CtlColumn);
  if (colIdx < 0) return null;
  const coord: HexCoord = { q: colIdx - 7, line: Number(match[2]) };
  return isValidCtlHex(coord) ? coord : null;
}

export function hexKey(coord: HexCoord): string {
  return hexToCtl(coord);
}

export function hexEqual(a: HexCoord, b: HexCoord): boolean {
  return a.q === b.q && a.line === b.line;
}

export function hexAdd(a: HexCoord, b: HexCoord): HexCoord {
  return { q: a.q + b.q, line: a.line + b.line };
}

export function hexDistance(a: HexCoord, b: HexCoord): number {
  const dq = Math.abs(a.q - b.q);
  const dl = Math.abs(a.line - b.line);
  return dq + Math.max(0, (dl - dq) / 2);
}

export function generateCescacsBoard(): HexCoord[] {
  const hexes: HexCoord[] = [];
  for (let line = 28; line >= 0; line--) {
    for (let q = -7; q <= 7; q++) {
      const coord: HexCoord = { q, line };
      if (isValidCtlHex(coord)) {
        hexes.push(coord);
      }
    }
  }
  return hexes;
}

export function columnsForLine(line: number): readonly CtlColumn[] {
  const cols: CtlColumn[] = [];
  for (let q = -7; q <= 7; q++) {
    if (isValidCtlHex({ q, line })) {
      cols.push(CTL_COLUMNS[q + 7]);
    }
  }
  return cols;
}

/**
 * Transversal line color parity:
 * 1 = White hex (e.g. E1, G1, F28)
 * 0 = Black hex (e.g. F0, E27, G27)
 * 2 = Colored hex (e.g. F14 midline)
 */
export function hexThreeColorIndex(coord: HexCoord): 0 | 1 | 2 {
  return (((coord.line % 3) + 3) % 3) as 0 | 1 | 2;
}

export function ctlToPixel(coord: HexCoord, size: number): { x: number; y: number } {
  const x = size * 1.5 * coord.q;
  const y = size * (Math.sqrt(3) / 2) * (14 - coord.line);
  return { x, y };
}
