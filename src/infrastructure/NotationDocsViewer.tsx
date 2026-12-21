import React, { useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import cudaInfraMarkdown from '../../docs/cuda-infrastructure.md?raw';
import customUiMarkdown from '../../docs/custom-ui.md?raw';
import emailAndGamesMarkdown from '../../docs/email-and-games.md?raw';
import explorationSandboxMarkdown from '../../docs/exploration-sandbox.md?raw';
import heuristicsMarkdown from '../../docs/heuristics-and-learning.md?raw';
import mlPipelineMarkdown from '../../docs/ml-pipeline-guide.md?raw';
import networkingMarkdown from '../../docs/networking.md?raw';
import notationMarkdown from '../../docs/notation.md?raw';
import openingsEndgamesMarkdown from '../../docs/openings-and-endgames.md?raw';
import rulesMarkdown from '../../docs/rules.md?raw';
import uiRedesignMarkdown from '../../docs/ui-redesign.md?raw';

type DocTab =
  | 'notation'
  | 'rules'
  | 'exploration'
  | 'networking'
  | 'email-games'
  | 'cuda'
  | 'heuristics'
  | 'ml-pipeline'
  | 'openings-endgames'
  | 'ui-redesign'
  | 'custom-ui';

const DOC_MAP: Record<DocTab, { filename: string; content: string }> = {
  notation: { filename: 'notation.md', content: notationMarkdown },
  rules: { filename: 'rules.md', content: rulesMarkdown },
  exploration: { filename: 'exploration-sandbox.md', content: explorationSandboxMarkdown },
  networking: { filename: 'networking.md', content: networkingMarkdown },
  'email-games': { filename: 'email-and-games.md', content: emailAndGamesMarkdown },
  cuda: { filename: 'cuda-infrastructure.md', content: cudaInfraMarkdown },
  heuristics: { filename: 'heuristics-and-learning.md', content: heuristicsMarkdown },
  'ml-pipeline': { filename: 'ml-pipeline-guide.md', content: mlPipelineMarkdown },
  'openings-endgames': {
    filename: 'openings-and-endgames.md',
    content: openingsEndgamesMarkdown,
  },
  'ui-redesign': { filename: 'ui-redesign.md', content: uiRedesignMarkdown },
  'custom-ui': { filename: 'custom-ui.md', content: customUiMarkdown },
};

export const NotationDocsViewer: React.FC = () => {
  const [docTab, setDocTab] = useState<DocTab>('notation');
  const [copied, setCopied] = useState(false);

  const active = DOC_MAP[docTab];

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(active.content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleDownload = () => {
    const blob = new Blob([active.content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = active.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-6">
      <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
            {(
              [
                ['notation', 'docs/notation.md'],
                ['rules', 'docs/rules.md'],
                ['exploration', 'docs/exploration-sandbox.md'],
                ['networking', 'docs/networking.md'],
                ['email-games', 'docs/email-and-games.md'],
                ['cuda', 'docs/cuda-infrastructure.md'],
                ['heuristics', 'docs/heuristics-and-learning.md'],
                ['ml-pipeline', 'docs/ml-pipeline-guide.md'],
                ['openings-endgames', 'docs/openings-and-endgames.md'],
                ['ui-redesign', 'docs/ui-redesign.md'],
                ['custom-ui', 'docs/custom-ui.md'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setDocTab(key)}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  docTab === key
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy Markdown'}</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download {active.filename}</span>
          </button>
        </div>
      </div>

      <pre className="mt-5 p-4 bg-slate-50 border border-slate-200 rounded-lg text-xs font-mono text-slate-800 whitespace-pre-wrap leading-relaxed overflow-x-auto">
        {active.content}
      </pre>
    </div>
  );
};
