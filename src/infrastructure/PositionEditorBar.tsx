import React from 'react';
import { HexPiece, PieceColor, PieceType } from '../core/gameState';

export type EditorBrush =
  | { readonly kind: 'piece'; readonly color: PieceColor; readonly type: PieceType }
  | { readonly kind: 'erase' };

const EDITOR_PIECE_TYPES: readonly { type: PieceType; label: string }[] = [
  { type: 'P', label: 'Pawn' },
  { type: 'E', label: 'Elephant' },
  { type: 'J', label: 'Bishop' },
  { type: 'N', label: 'Knight' },
  { type: 'G', label: 'Pegasus' },
  { type: 'R', label: 'Rook' },
  { type: 'V', label: 'Wyvern' },
  { type: 'D', label: 'Queen' },
  { type: 'K', label: 'King' },
];

interface PositionEditorBarProps {
  brush: EditorBrush;
  onChangeBrush: (next: EditorBrush) => void;
  turn: PieceColor;
  onChangeTurn: (turn: PieceColor) => void;
  castlingStatus: string;
  onChangeCastlingStatus: (status: string) => void;
  moveNumber: number;
  onChangeMoveNumber: (moveNumber: number) => void;
  editorError: string | null;
  pieceCount: number;
  onLoadPreset: (preset: 'default' | 'kings-only' | 'current') => void;
  onCancel: () => void;
  onApply: () => void;
}

export const PositionEditorBar: React.FC<PositionEditorBarProps> = ({
  brush,
  onChangeBrush,
  turn,
  onChangeTurn,
  castlingStatus,
  onChangeCastlingStatus,
  moveNumber,
  onChangeMoveNumber,
  editorError,
  pieceCount,
  onLoadPreset,
  onCancel,
  onApply,
}) => {
  const activeColor: PieceColor = brush.kind === 'piece' ? brush.color : 'w';
  const activeType: PieceType | null = brush.kind === 'piece' ? brush.type : null;

  return (
    <div className="mt-4 p-4 bg-slate-50 border border-slate-200 rounded-lg space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-xs font-semibold text-slate-900">
            Visual Initial Position Editor
          </h3>
          <p className="text-xs text-slate-500">
            Select a piece below and click hexes to place or erase ({pieceCount} pieces on board).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => onLoadPreset('default')}
            className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md whitespace-nowrap shrink-0"
          >
            Default
          </button>
          <button
            type="button"
            onClick={() => onLoadPreset('kings-only')}
            className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md whitespace-nowrap shrink-0"
          >
            Kings Only
          </button>
          <button
            type="button"
            onClick={() => onLoadPreset('current')}
            className="px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-md whitespace-nowrap shrink-0"
          >
            From Current
          </button>
        </div>
      </div>

      {/* Color / Erase & Piece Selector */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
          <button
            type="button"
            onClick={() =>
              onChangeBrush({ kind: 'piece', color: 'w', type: activeType ?? 'P' })
            }
            className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              brush.kind === 'piece' && brush.color === 'w'
                ? 'bg-white text-slate-900 shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            White
          </button>
          <button
            type="button"
            onClick={() =>
              onChangeBrush({ kind: 'piece', color: 'b', type: activeType ?? 'P' })
            }
            className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              brush.kind === 'piece' && brush.color === 'b'
                ? 'bg-slate-900 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Black
          </button>
          <button
            type="button"
            onClick={() => onChangeBrush({ kind: 'erase' })}
            className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
              brush.kind === 'erase'
                ? 'bg-red-700 text-white shadow-sm'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Erase
          </button>
        </div>

        <div className="flex flex-wrap gap-1">
          {EDITOR_PIECE_TYPES.map((item) => {
            const isSelected = brush.kind === 'piece' && brush.type === item.type;
            return (
              <button
                key={item.type}
                type="button"
                title={item.label}
                onClick={() =>
                  onChangeBrush({ kind: 'piece', color: activeColor, type: item.type })
                }
                className={`px-2.5 py-1 text-xs font-mono font-semibold rounded-md border transition-colors whitespace-nowrap shrink-0 ${
                  isSelected
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {item.type}
              </button>
            );
          })}
        </div>
      </div>

      {/* Turn, Castling, Move #, Apply */}
      <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-200">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label className="flex items-center gap-1.5 text-slate-700">
            <span>Turn:</span>
            <select
              value={turn}
              onChange={(e) => onChangeTurn(e.target.value as PieceColor)}
              className="px-2 py-1 text-xs bg-white border border-slate-200 rounded-md"
            >
              <option value="w">White (w)</option>
              <option value="b">Black (b)</option>
            </select>
          </label>

          <label className="flex items-center gap-1.5 text-slate-700">
            <span>Castling:</span>
            <input
              type="text"
              value={castlingStatus}
              onChange={(e) => onChangeCastlingStatus(e.target.value)}
              placeholder="-- or RKRrkr"
              className="w-24 px-2 py-1 text-xs font-mono bg-white border border-slate-200 rounded-md"
            />
          </label>

          <label className="flex items-center gap-1.5 text-slate-700">
            <span>Move #:</span>
            <input
              type="number"
              min={1}
              value={moveNumber}
              onChange={(e) => onChangeMoveNumber(Math.max(1, Number(e.target.value) || 1))}
              className="w-16 px-2 py-1 text-xs font-mono tabular-nums bg-white border border-slate-200 rounded-md"
            />
          </label>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-100 rounded-lg whitespace-nowrap shrink-0"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onApply}
            className="px-3.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-lg whitespace-nowrap shrink-0"
          >
            Apply Initial Position
          </button>
        </div>
      </div>

      {editorError && <p className="text-xs text-red-700 font-medium">{editorError}</p>}
    </div>
  );
};

export function updateDraftBoardWithBrush(
  board: Map<string, HexPiece>,
  key: string,
  brush: EditorBrush
): Map<string, HexPiece> {
  const next = new Map(board);
  if (brush.kind === 'erase') {
    next.delete(key);
    return next;
  }

  // Keep at most 1 King per color by moving existing King if needed
  if (brush.type === 'K') {
    for (const [k, piece] of next.entries()) {
      if (piece.color === brush.color && piece.type === 'K') {
        next.delete(k);
      }
    }
  }
  next.set(key, { color: brush.color, type: brush.type });
  return next;
}
