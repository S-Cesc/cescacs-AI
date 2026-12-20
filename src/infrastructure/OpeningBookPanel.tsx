import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, Check, Copy, Download, Play, Plus, RotateCcw, Trash2, Upload } from 'lucide-react';
import {
  CescacsOpeningBook,
  STARTER_CESCACS_OPENINGS,
} from '../adapters/openingBookAdapter';
import { OpeningBookMoveCandidate } from '../application/ports';
import { GameState } from '../core/gameState';
import { canonicalPdtl4, computeZobristKey, formatZobristHex } from '../core/zobrist';

interface OpeningBookPanelProps {
  openingBook: CescacsOpeningBook;
  currentState: GameState;
  initialPdtl: string;
  canSaveCurrentGame?: boolean;
  canLoadLines?: boolean;
  isBoardLocked?: boolean;
  onPlayMoveNotation: (notation: string) => void;
  onLoadLineMoves: (moves: readonly string[]) => void;
  onRecalibrateWeights?: () => Promise<{ updatedEntries: number; weightsVersion: string }>;
}

function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export const OpeningBookPanel: React.FC<OpeningBookPanelProps> = ({
  openingBook,
  currentState,
  initialPdtl,
  canSaveCurrentGame = true,
  canLoadLines = true,
  isBoardLocked = false,
  onPlayMoveNotation,
  onLoadLineMoves,
  onRecalibrateWeights,
}) => {
  const [, setVersion] = useState(0);
  const [openingName, setOpeningName] = useState('');
  const [moveWeight, setMoveWeight] = useState(80);
  const [manualMoveInput, setManualMoveInput] = useState('');
  const [importText, setImportText] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedJson, setCopiedJson] = useState(false);
  const [isRecalibrating, setIsRecalibrating] = useState(false);
  const bookFileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return openingBook.subscribe(() => setVersion((v) => v + 1));
  }, [openingBook]);

  const zobristHex = formatZobristHex(computeZobristKey(currentState));
  const pdtl4 = canonicalPdtl4(currentState);
  const bookMoves: readonly OpeningBookMoveCandidate[] = openingBook.lookup(currentState);
  const stats = openingBook.getStats();
  const totalWeight = bookMoves.reduce((acc, m) => acc + m.weight, 0);

  const handleRecordCurrentGame = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSaveCurrentGame) {
      setFeedback({ ok: false, text: 'Pause the game to save moves as an opening for the book.' });
      return;
    }
    const res = openingBook.recordMovesFromGameHistory(initialPdtl, currentState.history, {
      openingName: openingName.trim() || undefined,
      weight: moveWeight,
    });
    if (!res.ok) {
      setFeedback({ ok: false, text: res.error });
    } else {
      setFeedback({
        ok: true,
        text: `Recorded ${res.pliesRecorded} plies (${res.newPositions} new Zobrist positions).`,
      });
    }
  };

  const handleAddSingleMove = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = manualMoveInput.trim();
    if (!trimmed) return;
    const res = openingBook.recordLineFromNotationList(pdtl4 + ' 0 1', [trimmed], {
      openingName: openingName.trim() || undefined,
      weight: moveWeight,
      accumulateWeight: true,
    });
    if (!res.ok) {
      setFeedback({ ok: false, text: res.error });
    } else {
      setManualMoveInput('');
      setFeedback({ ok: true, text: `Added ${trimmed} to Zobrist 0x${zobristHex}.` });
    }
  };

  const handleImportText = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = importText.trim();
    if (!raw) return;

    if (raw.startsWith('{')) {
      const res = openingBook.importBookJson(raw, 'merge');
      if (!res.ok) {
        setFeedback({ ok: false, text: res.error });
      } else {
        setImportText('');
        setFeedback({ ok: true, text: `Merged ${res.entriesLoaded} Zobrist book entries.` });
      }
      return;
    }

    const res = openingBook.importTranscript(raw, {
      openingName: openingName.trim() || undefined,
      weight: moveWeight,
    });
    if (!res.ok) {
      setFeedback({ ok: false, text: res.error });
    } else {
      setImportText('');
      setFeedback({
        ok: true,
        text: `Imported ${res.pliesRecorded} plies (${res.newPositions} new positions).`,
      });
    }
  };

  const handleBookFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    if (text.trim().startsWith('{')) {
      const res = openingBook.importBookJson(text, 'merge');
      setFeedback(
        res.ok
          ? { ok: true, text: `Loaded ${res.entriesLoaded} entries from ${file.name}.` }
          : { ok: false, text: res.error }
      );
    } else {
      const res = openingBook.importTranscript(text, {
        openingName: openingName.trim() || file.name.replace(/\.[^.]+$/, ''),
        weight: moveWeight,
      });
      setFeedback(
        res.ok
          ? { ok: true, text: `Imported ${res.pliesRecorded} plies from ${file.name}.` }
          : { ok: false, text: res.error }
      );
    }
    e.target.value = '';
  };

  const handleCopyJson = async () => {
    try {
      await navigator.clipboard.writeText(openingBook.exportBookJson());
      setCopiedJson(true);
      window.setTimeout(() => setCopiedJson(false), 1800);
    } catch {
      setCopiedJson(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header & Zobrist 64-bit Position Fingerprint */}
      <div className="pb-3 border-b border-slate-200 space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <BookOpen className="w-4 h-4 text-teal-700" />
            <h3 className="text-sm font-semibold text-slate-900">Opening Book (Zobrist 64-bit)</h3>
          </div>
          <span className="text-xs font-mono text-slate-500 tabular-nums">
            {stats.positionsCount} pos · {stats.totalMovesCount} moves
          </span>
        </div>
        <div className="text-xs font-mono text-slate-600 bg-slate-50 border border-slate-200 rounded-md px-2.5 py-1.5 flex items-center justify-between gap-2">
          <span className="truncate">Key: 0x{zobristHex}</span>
          <span className="text-slate-400 shrink-0">PDTL-4 · 169×18</span>
        </div>
      </div>

      {feedback && (
        <div
          className={`px-3 py-2 rounded-lg text-xs border ${
            feedback.ok
              ? 'bg-teal-50 border-teal-200 text-teal-900'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {feedback.text}
        </div>
      )}

      {/* Book Candidates for Current Position */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-900">
            Book Moves for Current Position ({bookMoves.length})
          </span>
          {bookMoves.length > 0 && (
            <button
              type="button"
              disabled={isBoardLocked}
              onClick={() => {
                const pick = openingBook.selectMove(currentState, 'selfplay', 1.0);
                if (pick) onPlayMoveNotation(pick.moveNotation);
              }}
              className="text-xs font-medium text-teal-700 hover:text-teal-900 disabled:opacity-45 underline underline-offset-2"
            >
              Play Weighted Random
            </button>
          )}
        </div>

        {bookMoves.length === 0 ? (
          <p className="text-xs text-slate-500 bg-slate-50 border border-slate-200 rounded-lg p-3">
            This position is out of book. Add a candidate move below or record the current game line.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg bg-white">
            {bookMoves.map((cand) => {
              const pct = totalWeight > 0 ? Math.round((cand.weight / totalWeight) * 100) : 0;
              return (
                <div key={cand.moveNotation} className="p-2.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-mono font-semibold text-slate-900">
                          {cand.moveNotation}
                        </span>
                        <span className="text-xs font-mono text-teal-700 tabular-nums">
                          {pct}% (w:{cand.weight})
                        </span>
                      </div>
                      {cand.openingName && (
                        <div className="text-xs text-slate-600 truncate">{cand.openingName}</div>
                      )}
                    </div>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => openingBook.adjustMoveWeight(currentState, cand.moveNotation, -10)}
                        className="px-1.5 py-1 text-xs font-mono text-slate-600 bg-slate-100 hover:bg-slate-200 rounded"
                        title="Decrease weight by 10"
                      >
                        -10
                      </button>
                      <button
                        type="button"
                        onClick={() => openingBook.adjustMoveWeight(currentState, cand.moveNotation, 10)}
                        className="px-1.5 py-1 text-xs font-mono text-slate-600 bg-slate-100 hover:bg-slate-200 rounded"
                        title="Increase weight by 10"
                      >
                        +10
                      </button>
                      <button
                        type="button"
                        disabled={isBoardLocked}
                        onClick={() => onPlayMoveNotation(cand.moveNotation)}
                        className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded"
                        title="Play this book move on the board"
                      >
                        <Play className="w-3 h-3" />
                        <span>Play</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openingBook.removeMove(currentState, cand.moveNotation)}
                        className="p-1 text-slate-400 hover:text-red-700 rounded"
                        title="Remove from book"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <div className="h-1 w-full bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-teal-600 rounded-full"
                      style={{ width: `${pct}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Add Move / Record Current Game Line */}
      <div className="border-t border-slate-200 pt-3 space-y-2.5">
        <span className="block text-xs font-semibold text-slate-900">
          Curate &amp; Add to Opening Book
        </span>
        <div className="grid grid-cols-3 gap-2">
          <input
            type="text"
            value={openingName}
            onChange={(e) => setOpeningName(e.target.value)}
            placeholder="Opening name (optional)"
            className="col-span-2 px-2.5 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-900"
          />
          <input
            type="number"
            min={1}
            max={1000}
            value={moveWeight}
            onChange={(e) => setMoveWeight(Math.max(1, Number(e.target.value) || 50))}
            title="Move weight"
            className="px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-900"
          />
        </div>

        <form onSubmit={handleAddSingleMove} className="flex gap-2">
          <input
            type="text"
            value={manualMoveInput}
            onChange={(e) => setManualMoveInput(e.target.value)}
            placeholder="Candidate CTL-AN (e.g. I5-K6)"
            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-900"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-md whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Add Move</span>
          </button>
        </form>

        <button
          type="button"
          onClick={handleRecordCurrentGame}
          disabled={!canSaveCurrentGame || currentState.history.length === 0}
          className="w-full px-3 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-45 rounded-md transition-colors"
        >
          Save Current Game Line to Book ({currentState.history.length} plies)
        </button>
        {!canSaveCurrentGame && (
          <p className="text-xs text-slate-500">
            Pause the game to save moves as an opening for the book.
          </p>
        )}
      </div>

      {/* Curated Starter Repertoire */}
      <div className="border-t border-slate-200 pt-3 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-slate-900">
            Starter C&apos;escacs Repertoire ({STARTER_CESCACS_OPENINGS.length})
          </span>
          <div className="flex items-center gap-3">
            {onRecalibrateWeights && (
              <button
                type="button"
                disabled={isRecalibrating}
                onClick={async () => {
                  setIsRecalibrating(true);
                  try {
                    const res = await onRecalibrateWeights();
                    setFeedback({
                      ok: true,
                      text: `Recalibrated ${res.updatedEntries} book entries with ${res.weightsVersion}.`,
                    });
                  } catch (err) {
                    setFeedback({
                      ok: false,
                      text: err instanceof Error ? err.message : 'Recalibration failed.',
                    });
                  } finally {
                    setIsRecalibrating(false);
                  }
                }}
                className="text-xs font-medium text-teal-700 hover:text-teal-900 underline underline-offset-2 disabled:opacity-50"
              >
                {isRecalibrating ? 'Recalibrating...' : 'Recalibrate (v4)'}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                openingBook.seedStarterBook(true);
                setFeedback({ ok: true, text: 'Restored v4 starter C\'escacs opening repertoire.' });
              }}
              className="inline-flex items-center gap-1 text-xs font-medium text-slate-600 hover:text-slate-900 underline underline-offset-2"
            >
              <RotateCcw className="w-3 h-3" />
              <span>Reset Starter</span>
            </button>
          </div>
        </div>

        <div className="max-h-36 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-lg bg-slate-50">
          {STARTER_CESCACS_OPENINGS.map((spec) => (
            <div key={spec.id} className="p-2 flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-900 truncate">{spec.name}</div>
                <div className="text-xs font-mono text-slate-500 truncate">
                  {spec.moves.join(' ')}
                </div>
              </div>
              <button
                type="button"
                disabled={!canLoadLines}
                onClick={() => onLoadLineMoves(spec.moves)}
                className="px-2 py-1 text-xs font-medium text-slate-800 bg-white border border-slate-200 hover:bg-slate-100 disabled:opacity-45 rounded whitespace-nowrap shrink-0"
              >
                Load Line
              </button>
            </div>
          ))}
        </div>
      </div>

      {/* Import / Export Book JSON & Transcripts */}
      <div className="border-t border-slate-200 pt-3 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold text-slate-900">
            Import / Export Book (JSON &amp; CTL-PGN)
          </span>
          <button
            type="button"
            onClick={() => bookFileInputRef.current?.click()}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-700 hover:text-slate-900 underline underline-offset-2"
          >
            <Upload className="w-3.5 h-3.5" />
            <span>Load File</span>
          </button>
          <input
            ref={bookFileInputRef}
            type="file"
            accept=".json,.pgn,.txt"
            onChange={handleBookFileUpload}
            className="hidden"
          />
        </div>

        <form onSubmit={handleImportText} className="space-y-1.5">
          <textarea
            rows={2}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder="Paste CTL-AN line (1. E7-E13 JF22-H16 2. JF4-E7) or cescacs-opening-book-v1 JSON..."
            className="w-full px-2.5 py-1.5 text-xs font-mono bg-slate-50 border border-slate-200 rounded-md focus:outline-none focus:border-slate-900"
          />
          <button
            type="submit"
            className="w-full px-3 py-1.5 text-xs font-medium text-slate-900 bg-slate-100 hover:bg-slate-200 rounded-md"
          >
            Merge Line or Book JSON
          </button>
        </form>

        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() =>
              downloadTextFile(
                'cescacs-opening-book-v1.json',
                openingBook.exportBookJson(),
                'application/json;charset=utf-8'
              )
            }
            className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-white bg-slate-900 hover:bg-slate-800 rounded-md"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Export JSON</span>
          </button>
          <button
            type="button"
            onClick={handleCopyJson}
            className="inline-flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-800 bg-slate-100 hover:bg-slate-200 rounded-md"
          >
            {copiedJson ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copiedJson ? 'Copied JSON' : 'Copy JSON'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
