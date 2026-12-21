import { GameState } from '../core/gameState';
import {
  HexCoord,
  ctlToPixel,
  generateCescacsBoard,
  hexEqual,
  hexKey,
  hexThreeColorIndex,
} from '../core/hexCoords';
import { findKingHex } from '../core/ruleEngine';
import { OFFICIAL_PIECE_SYMBOLS_SVG, getOfficialPieceSymbolId } from './pieceSymbols';

export type PieceDisplayPreference = 'auto' | 'symbols' | 'letters';

export interface SvgBoardRenderState {
  readonly state: GameState;
  readonly selectedHex: HexCoord | null;
  readonly legalTargets: readonly HexCoord[];
  readonly lastMoveFrom: HexCoord | null;
  readonly lastMoveTo: HexCoord | null;
  readonly suggestedFrom: HexCoord | null;
  readonly suggestedTo: HexCoord | null;
  readonly isInCheck: boolean;
  readonly showCoords: boolean;
  readonly flipped: boolean;
  readonly useSymbols: boolean;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const HEX_SIZE = 20;
const HEX_FILLS: readonly [string, string, string] = ['#CBD5E1', '#FFFFFF', '#E2E8F0'];
const ALL_HEXES = generateCescacsBoard();

function hexPoints(cx: number, cy: number, size: number): string {
  const pts: string[] = [];
  for (let i = 0; i < 6; i++) {
    const angle = (Math.PI / 180) * (60 * i);
    const x = cx + size * Math.cos(angle);
    const y = cy + size * Math.sin(angle);
    pts.push(`${x.toFixed(2)},${y.toFixed(2)}`);
  }
  return pts.join(' ');
}

function getCoordPixel(coord: HexCoord, flipped: boolean): { x: number; y: number } {
  const p = ctlToPixel(coord, HEX_SIZE);
  return flipped ? { x: -p.x, y: -p.y } : p;
}

/**
 * Zero-React high-speed SVG renderer for the 169-hex C'escacs board.
 * Supports responsive switching between official `cescacs-pointy.svg` piece symbols
 * (on wide screens) and high-contrast CTL letters (on small screens).
 */
export class LiteSvgBoard {
  private readonly svg: SVGSVGElement;
  private readonly cellsLayer: SVGGElement;
  private readonly overlayLayer: SVGGElement;
  private readonly piecesLayer: SVGGElement;
  private readonly arrowsLayer: SVGGElement;
  private readonly onHexClick: (coord: HexCoord) => void;
  private lastRender: SvgBoardRenderState | null = null;

  constructor(container: HTMLElement, onHexClick: (coord: HexCoord) => void) {
    this.onHexClick = onHexClick;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '-455 -485 910 970');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', "C'escacs 169-hex board");
    svg.classList.add('lite-board-svg');

    // Embed official piece <symbol> definitions and arrow markers locally (100% offline)
    const defs = document.createElementNS(SVG_NS, 'defs');
    defs.innerHTML = `
      <marker id="lite-suggest-arrow" markerWidth="8" markerHeight="8" refX="6" refY="3.5" orient="auto">
        <path d="M0,0.5 L7,3.5 L0,6.5 Z" fill="#0F766E" />
      </marker>
      ${OFFICIAL_PIECE_SYMBOLS_SVG}
    `;
    svg.appendChild(defs);

    this.cellsLayer = document.createElementNS(SVG_NS, 'g');
    this.overlayLayer = document.createElementNS(SVG_NS, 'g');
    this.piecesLayer = document.createElementNS(SVG_NS, 'g');
    this.arrowsLayer = document.createElementNS(SVG_NS, 'g');
    this.overlayLayer.style.pointerEvents = 'none';
    this.piecesLayer.style.pointerEvents = 'none';
    this.arrowsLayer.style.pointerEvents = 'none';

    svg.appendChild(this.cellsLayer);
    svg.appendChild(this.overlayLayer);
    svg.appendChild(this.piecesLayer);
    svg.appendChild(this.arrowsLayer);

    this.svg = svg;
    container.innerHTML = '';
    container.appendChild(svg);
  }

  public render(opts: SvgBoardRenderState): void {
    this.lastRender = opts;
    const {
      state,
      selectedHex,
      legalTargets,
      lastMoveFrom,
      lastMoveTo,
      suggestedFrom,
      suggestedTo,
      isInCheck,
      showCoords,
      flipped,
      useSymbols,
    } = opts;

    const checkedKingHex = isInCheck ? findKingHex(state, state.turn) : null;
    const legalKeys = new Set(legalTargets.map(hexKey));
    const selectedKey = selectedHex ? hexKey(selectedHex) : null;
    const lastFromKey = lastMoveFrom ? hexKey(lastMoveFrom) : null;
    const lastToKey = lastMoveTo ? hexKey(lastMoveTo) : null;
    const checkedKingKey = checkedKingHex ? hexKey(checkedKingHex) : null;

    // 1. Hex cells + click targets
    const cellsFrag = document.createDocumentFragment();
    const overlayFrag = document.createDocumentFragment();
    const piecesFrag = document.createDocumentFragment();

    for (const coord of ALL_HEXES) {
      const key = hexKey(coord);
      const { x, y } = getCoordPixel(coord, flipped);
      const piece = state.board.get(key);
      const colorIdx = hexThreeColorIndex(coord);
      const isSelected = key === selectedKey;
      const isLegal = legalKeys.has(key);
      const isLast = key === lastFromKey || key === lastToKey;
      const isCheckedKing = key === checkedKingKey;

      let fill = HEX_FILLS[colorIdx];
      if (isLast) fill = '#FEF3C7';
      if (isSelected) fill = '#CCFBF1';
      if (isCheckedKing) fill = '#FEE2E2';

      const poly = document.createElementNS(SVG_NS, 'polygon');
      poly.setAttribute('points', hexPoints(x, y, HEX_SIZE - 0.55));
      poly.setAttribute('fill', fill);
      poly.setAttribute(
        'stroke',
        isCheckedKing ? '#B91C1C' : isSelected ? '#0F766E' : '#94A3B8'
      );
      poly.setAttribute('stroke-width', isSelected || isCheckedKing ? '1.8' : '0.85');
      poly.classList.add('lite-hex-cell');
      poly.dataset.hex = key;
      poly.addEventListener('click', () => this.onHexClick(coord));
      cellsFrag.appendChild(poly);

      if (showCoords) {
        const lbl = document.createElementNS(SVG_NS, 'text');
        lbl.setAttribute('x', x.toFixed(1));
        lbl.setAttribute('y', (y + (piece ? 13.5 : 3.5)).toFixed(1));
        lbl.setAttribute('text-anchor', 'middle');
        lbl.setAttribute('font-size', piece ? '6.5' : '7.5');
        lbl.setAttribute('font-family', 'JetBrains Mono, ui-monospace, monospace');
        lbl.setAttribute('fill', '#64748B');
        lbl.textContent = key;
        overlayFrag.appendChild(lbl);
      }

      if (isLegal) {
        const indicator = document.createElementNS(SVG_NS, 'circle');
        indicator.setAttribute('cx', x.toFixed(1));
        indicator.setAttribute('cy', y.toFixed(1));
        if (piece) {
          indicator.setAttribute('r', '14.5');
          indicator.setAttribute('fill', 'none');
          indicator.setAttribute('stroke', '#0F766E');
          indicator.setAttribute('stroke-width', '2.4');
          indicator.setAttribute('stroke-dasharray', '4 2.5');
        } else {
          indicator.setAttribute('r', '5.2');
          indicator.setAttribute('fill', '#0F766E');
          indicator.setAttribute('fill-opacity', '0.78');
        }
        overlayFrag.appendChild(indicator);
      }

      if (piece) {
        if (useSymbols) {
          const symId = getOfficialPieceSymbolId(piece.color, piece.type);
          const symSize = 27;
          const useEl = document.createElementNS(SVG_NS, 'use');
          useEl.setAttribute('href', `#${symId}`);
          useEl.setAttribute('x', (x - symSize / 2).toFixed(1));
          useEl.setAttribute('y', (y - symSize / 2 - (showCoords ? 2 : 0)).toFixed(1));
          useEl.setAttribute('width', String(symSize));
          useEl.setAttribute('height', String(symSize));
          piecesFrag.appendChild(useEl);
        } else {
          const g = document.createElementNS(SVG_NS, 'g');
          const disc = document.createElementNS(SVG_NS, 'circle');
          disc.setAttribute('cx', x.toFixed(1));
          disc.setAttribute('cy', (y - (showCoords ? 1.5 : 0)).toFixed(1));
          disc.setAttribute('r', '12.2');
          disc.setAttribute('fill', piece.color === 'w' ? '#FFFFFF' : '#0F172A');
          disc.setAttribute('stroke', piece.color === 'w' ? '#0F172A' : '#E2E8F0');
          disc.setAttribute('stroke-width', '1.4');
          g.appendChild(disc);

          const txt = document.createElementNS(SVG_NS, 'text');
          txt.setAttribute('x', x.toFixed(1));
          txt.setAttribute('y', (y + 4.3 - (showCoords ? 1.5 : 0)).toFixed(1));
          txt.setAttribute('text-anchor', 'middle');
          txt.setAttribute('font-size', '12.5');
          txt.setAttribute('font-weight', '700');
          txt.setAttribute('font-family', 'JetBrains Mono, ui-monospace, monospace');
          txt.setAttribute('fill', piece.color === 'w' ? '#0F172A' : '#F8FAFC');
          txt.textContent = piece.type;
          g.appendChild(txt);
          piecesFrag.appendChild(g);
        }
      }
    }

    this.cellsLayer.replaceChildren(cellsFrag);
    this.overlayLayer.replaceChildren(overlayFrag);
    this.piecesLayer.replaceChildren(piecesFrag);

    // 2. On-demand suggested move arrow
    const arrowFrag = document.createDocumentFragment();
    if (suggestedFrom && suggestedTo && !hexEqual(suggestedFrom, suggestedTo)) {
      const p1 = getCoordPixel(suggestedFrom, flipped);
      const p2 = getCoordPixel(suggestedTo, flipped);
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', p1.x.toFixed(1));
      line.setAttribute('y1', p1.y.toFixed(1));
      line.setAttribute('x2', p2.x.toFixed(1));
      line.setAttribute('y2', p2.y.toFixed(1));
      line.setAttribute('stroke', '#0F766E');
      line.setAttribute('stroke-width', '4.2');
      line.setAttribute('stroke-linecap', 'round');
      line.setAttribute('stroke-opacity', '0.88');
      line.setAttribute('marker-end', 'url(#lite-suggest-arrow)');
      arrowFrag.appendChild(line);
    }
    this.arrowsLayer.replaceChildren(arrowFrag);
  }

  public getSvgElement(): SVGSVGElement {
    return this.svg;
  }

  public getLastRender(): SvgBoardRenderState | null {
    return this.lastRender;
  }
}
