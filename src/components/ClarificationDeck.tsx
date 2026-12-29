import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Crosshair,
  HelpCircle,
  Layers,
  Plus,
  SkipForward,
  X,
} from 'lucide-react';
import {
  buildClarificationQuestion,
  classifyNodeWithOllama,
  isRtlText,
} from '../engine/classifier';
import {
  ClarificationOption,
  DAM_EXTENSIONS,
  FileNode,
  OllamaConfig,
} from '../types/graph';

interface ClarificationDeckProps {
  queue: FileNode[];
  allNodes: FileNode[];
  isOpen: boolean;
  arcadeMode: boolean;
  onToggleOpen: (open: boolean) => void;
  onLaunchArcade: () => void;
  ollamaConfig: OllamaConfig;
  onFocusNode: (id: string) => void;
  onResolveNode: (
    node: FileNode,
    option: ClarificationOption,
    selectedTags: string[],
    rememberFolderRule: boolean,
    extPattern: string
  ) => void;
  onApplyOllamaSuggestion: (
    node: FileNode,
    result: {
      domainLayer: FileNode['domainLayer'];
      paraStatus: FileNode['paraStatus'];
      gtdState: FileNode['gtdState'];
      tags: string[];
      reason?: string;
      confidence?: number;
    }
  ) => void;
}

export const ClarificationDeck: React.FC<ClarificationDeckProps> = ({
  queue,
  allNodes,
  isOpen,
  arcadeMode,
  onToggleOpen,
  onLaunchArcade,
  ollamaConfig,
  onFocusNode,
  onResolveNode,
  onApplyOllamaSuggestion,
}) => {
  const [cursorIndex, setCursorIndex] = useState(0);
  const [selectedOptionKey, setSelectedOptionKey] = useState<'1' | '2' | '3' | '4'>('1');
  const [manualAddedTags, setManualAddedTags] = useState<string[]>([]);
  const [manualRemovedTags, setManualRemovedTags] = useState<string[]>([]);
  const [customTagInput, setCustomTagInput] = useState('');
  const [rememberRule, setRememberRule] = useState(false);
  const [ollamaBusy, setOllamaBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);
  const [ollamaError, setOllamaError] = useState<string | null>(null);

  const safeIndex = queue.length > 0 ? cursorIndex % queue.length : 0;
  const activeNode = queue[safeIndex] || null;

  const question = useMemo(
    () => (activeNode ? buildClarificationQuestion(activeNode) : null),
    [activeNode]
  );

  // Count how many sibling files in the same folder match the pattern
  const matchingSiblingCount = useMemo(() => {
    if (!activeNode || !question) return 0;
    return allNodes.filter((n) => {
      if (n.id === activeNode.id || n.locked) return false;
      if (n.folderPath !== activeNode.folderPath) return false;
      if (question.extGroup === 'markdown') return n.ext === '.md' || n.ext === '.txt';
      if (question.extGroup === 'config') return n.ext === '.json' || n.ext === '.yaml' || n.ext === '.yml';
      if (question.extGroup === 'media') return DAM_EXTENSIONS.has(n.ext);
      return n.ext === activeNode.ext;
    }).length;
  }, [activeNode, question, allNodes]);

  // Reset card state when active node changes
  useEffect(() => {
    if (!activeNode || !question) return;
    setSelectedOptionKey('1');
    setManualAddedTags([]);
    setManualRemovedTags([]);
    setCustomTagInput('');
    setRememberRule(false);
    setOllamaError(null);
    if (isOpen) {
      onFocusNode(activeNode.id);
    }
  }, [activeNode?.id, isOpen, onFocusNode]);

  const activeOption = useMemo(
    () => question?.options.find((o) => o.key === selectedOptionKey) || question?.options[0] || null,
    [question, selectedOptionKey]
  );

  // Derive active tags cleanly: current option defaults + user-added tags - user-removed tags
  const pickedTags = useMemo(() => {
    const base = activeOption?.defaultTags || [];
    const removedSet = new Set(manualRemovedTags);
    const merged = new Set<string>();
    for (const t of base) {
      if (!removedSet.has(t)) merged.add(t);
    }
    for (const t of manualAddedTags) {
      if (!removedSet.has(t)) merged.add(t);
    }
    return Array.from(merged);
  }, [activeOption, manualAddedTags, manualRemovedTags]);

  const handleSelectOption = useCallback((opt: ClarificationOption) => {
    setSelectedOptionKey(opt.key);
  }, []);

  const handleConfirm = useCallback(() => {
    if (!activeNode || !activeOption || !question) return;
    onResolveNode(
      activeNode,
      activeOption,
      pickedTags,
      rememberRule,
      question.extGroup
    );
  }, [activeNode, activeOption, question, onResolveNode, pickedTags, rememberRule]);

  const handleSkip = useCallback(() => {
    if (queue.length <= 1) {
      onToggleOpen(false);
      return;
    }
    setCursorIndex((i) => (i + 1) % queue.length);
  }, [queue.length, onToggleOpen]);

  const handlePrev = useCallback(() => {
    if (queue.length <= 1) return;
    setCursorIndex((i) => (i - 1 + queue.length) % queue.length);
  }, [queue.length]);

  // Keyboard shortcuts while Q&A card is open (1-4, Enter, Skip, ArrowLeft/Right)
  // Note: Escape is handled centrally in App.tsx with priority settingsOpen -> qaOpen -> selectedNodeId
  useEffect(() => {
    if (!isOpen || !activeNode || !question) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) {
        return;
      }

      if (e.key === '1' || e.key === '2' || e.key === '3' || e.key === '4') {
        const opt = question.options.find((o) => o.key === e.key);
        if (opt) {
          e.preventDefault();
          handleSelectOption(opt);
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        handleConfirm();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        handleSkip();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        handlePrev();
      } else if (e.key === 's' || e.key === 'S') {
        e.preventDefault();
        handleSkip();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isOpen, activeNode, question, handleSelectOption, handleConfirm, handleSkip, handlePrev]);

  const toggleTag = (tag: string) => {
    const isCurrentlyPicked = pickedTags.includes(tag);
    if (isCurrentlyPicked) {
      setManualAddedTags((prev) => prev.filter((t) => t !== tag));
      setManualRemovedTags((prev) => (prev.includes(tag) ? prev : [...prev, tag]));
    } else {
      setManualRemovedTags((prev) => prev.filter((t) => t !== tag));
      setManualAddedTags((prev) => (prev.includes(tag) ? prev : [...prev, tag]));
    }
  };

  const addCustomTag = () => {
    const clean = customTagInput.trim().replace(/^#/, '').toLowerCase();
    if (!clean) return;
    setManualRemovedTags((prev) => prev.filter((t) => t !== clean));
    setManualAddedTags((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setCustomTagInput('');
  };

  const handleOllamaAsk = async () => {
    if (!activeNode) return;
    setOllamaBusy(true);
    setOllamaError(null);
    try {
      const result = await classifyNodeWithOllama(activeNode, ollamaConfig);
      onApplyOllamaSuggestion(activeNode, result);
    } catch (err) {
      setOllamaError(err instanceof Error ? err.message : 'Local Ollama request failed');
    } finally {
      setOllamaBusy(false);
    }
  };

  const handleBatchOllama = async () => {
    if (queue.length === 0 || ollamaBusy) return;
    const batch = queue.slice(0, 10);
    setOllamaBusy(true);
    setOllamaError(null);
    let succeeded = 0;
    try {
      for (let i = 0; i < batch.length; i++) {
        const target = batch[i];
        setBatchProgress(`Batch ${i + 1}/${batch.length}: ${target.name}`);
        const result = await classifyNodeWithOllama(target, ollamaConfig);
        onApplyOllamaSuggestion(target, result);
        succeeded++;
      }
      setBatchProgress(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Local Ollama request failed';
      setOllamaError(
        succeeded > 0 ? `Classified ${succeeded}/${batch.length}, then failed: ${msg}` : msg
      );
      setBatchProgress(null);
    } finally {
      setOllamaBusy(false);
    }
  };

  // Compact Hardware Trigger Module (Bottom-Left) + Attached LAUNCH ARCADE Button
  if (!isOpen || arcadeMode || !activeNode || !question) {
    return (
      <div className="fixed bottom-4 left-4 z-30 flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => {
            if (queue.length > 0) {
              onToggleOpen(true);
            }
          }}
          disabled={queue.length === 0}
          className={`braun-panel h-10 px-3.5 rounded-[4px] flex items-center gap-2.5 text-[12px] font-semibold transition-colors ${
            queue.length > 0
              ? 'cursor-pointer hover:border-[var(--signal-uncertain)]'
              : 'opacity-75 cursor-default'
          }`}
        >
          <HelpCircle
            className="w-4 h-4 shrink-0"
            style={{
              color: queue.length > 0 ? 'var(--signal-uncertain)' : 'var(--text-muted)',
            }}
          />
          <span className="font-mono-tabular tracking-[0.02em]">
            {queue.length > 0 ? `NEEDS INPUT [${queue.length}]` : 'ALL FILES CLARIFIED [0]'}
          </span>
        </button>

        <button
          type="button"
          onClick={onLaunchArcade}
          className={`braun-panel h-10 px-3 rounded-[4px] flex items-center gap-1.5 text-[11px] font-mono-tabular font-semibold cursor-pointer transition-colors ${
            arcadeMode
              ? 'bg-[var(--accent-primary)] border-[var(--accent-primary)] text-[var(--accent-primary-fg)]'
              : 'text-[var(--text-primary)] hover:border-[var(--accent-primary)]'
          }`}
          title="Launch Pinball Hand Organize Arcade (G)"
        >
          <Crosshair className="w-3.5 h-3.5 shrink-0" />
          <span>{arcadeMode ? 'EXIT ARCADE' : 'LAUNCH ARCADE'}</span>
        </button>
      </div>
    );
  }

  return (
    <section
      className="fixed bottom-4 left-4 z-40 w-[430px] max-w-[calc(100vw-2rem)] braun-panel rounded-[4px] overflow-hidden"
      aria-label="Diagnostic file clarification card"
    >
      {/* Header Strip */}
      <div className="px-3.5 py-2.5 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 bg-[var(--signal-uncertain-bg)]">
        <div className="flex items-center gap-2 min-w-0">
          <HelpCircle
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--signal-uncertain)' }}
          />
          <span className="font-mono-tabular text-[11px] font-semibold text-[var(--text-primary)]">
            NEEDS INPUT [{safeIndex + 1}/{queue.length}]
          </span>
          <span className="text-[11px] font-mono-tabular text-[var(--text-muted)]">
            · {Math.round(activeNode.confidence * 100)}% conf
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={handlePrev}
            disabled={queue.length <= 1}
            className="braun-btn w-6 h-6 p-0"
            title="Previous (Left Arrow)"
            aria-label="Previous uncertain file"
          >
            <ChevronLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={handleSkip}
            disabled={queue.length <= 1}
            className="braun-btn w-6 h-6 p-0"
            title="Next (Right Arrow)"
            aria-label="Next uncertain file"
          >
            <ChevronRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => onToggleOpen(false)}
            className="braun-btn w-6 h-6 p-0 ml-1"
            aria-label="Close clarification card"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Diagnostic Body */}
      <div className="p-3.5 space-y-3">
        <div>
          <h3
            dir={isRtlText(activeNode.name) ? 'rtl' : 'ltr'}
            className="text-[14px] font-semibold text-[var(--text-primary)] leading-snug"
          >
            {question.prompt}
          </h3>
          <p className="mt-0.5 text-[11px] font-mono-tabular text-[var(--text-muted)] truncate">
            {activeNode.relativePath}
          </p>
        </div>

        {/* Numbered 1-4 Keyboard Options */}
        <div className="space-y-1.5">
          {question.options.map((opt) => {
            const active = selectedOptionKey === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                onClick={() => handleSelectOption(opt)}
                className={`w-full text-left px-2.5 py-2 rounded-[3px] border flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                  active
                    ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                    : 'bg-[var(--bg-panel-elevated)] border-[var(--border-hairline)] text-[var(--text-primary)] hover:bg-[var(--bg-well)]'
                }`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className={`font-mono-tabular text-[11px] font-semibold px-1.5 py-0.5 rounded-[2px] ${
                      active
                        ? 'bg-[var(--accent-primary)] text-[var(--accent-primary-fg)]'
                        : 'braun-well text-[var(--text-secondary)]'
                    }`}
                  >
                    {opt.key}
                  </span>
                  <span className="text-[12px] font-medium truncate">{opt.label}</span>
                </span>
                <span
                  className={`text-[10px] font-mono-tabular shrink-0 ${
                    active ? 'opacity-80' : 'text-[var(--text-muted)]'
                  }`}
                >
                  {opt.paraStatus}
                </span>
              </button>
            );
          })}
        </div>

        {/* Quick Tag Buttons + Custom Tag */}
        <div className="space-y-1.5">
          <div className="flex flex-wrap gap-1.5">
            {Array.from(new Set([...question.suggestedTags, ...pickedTags])).map((tag) => {
              const selected = pickedTags.includes(tag);
              return (
                <button
                  key={tag}
                  type="button"
                  onClick={() => toggleTag(tag)}
                  dir={isRtlText(tag) ? 'rtl' : 'ltr'}
                  className={`h-6 px-2 rounded-[3px] border text-[11px] font-mono-tabular transition-colors cursor-pointer ${
                    selected
                      ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  #{tag}
                </button>
              );
            })}
          </div>

          <div className="flex gap-1.5">
            <input
              type="text"
              value={customTagInput}
              onChange={(e) => setCustomTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addCustomTag();
                }
              }}
              placeholder="+ Custom tag..."
              dir="auto"
              className="braun-input flex-1 h-7 px-2 text-[11px]"
            />
            <button
              type="button"
              onClick={addCustomTag}
              disabled={!customTagInput.trim()}
              className="braun-btn h-7 px-2 text-[11px]"
            >
              <Plus className="w-3 h-3" />
              <span>Tag</span>
            </button>
          </div>
        </div>

        {/* Folder Rule Checkbox */}
        <label className="flex items-start gap-2 text-[11px] text-[var(--text-secondary)] cursor-pointer select-none pt-0.5">
          <input
            type="checkbox"
            checked={rememberRule}
            onChange={(e) => setRememberRule(e.target.checked)}
            className="mt-0.5 accent-[var(--accent-primary)] cursor-pointer"
          />
          <span>
            Remember rule for matching files in{' '}
            <span className="font-mono-tabular text-[var(--text-primary)]">
              /{activeNode.folderPath || 'root'}
            </span>
            {matchingSiblingCount > 0 && (
              <span className="font-mono-tabular text-[var(--accent-primary)]">
                {' '}
                (auto-classifies {matchingSiblingCount} sibling{matchingSiblingCount > 1 ? 's' : ''})
              </span>
            )}
          </span>
        </label>

        {batchProgress && (
          <div className="text-[11px] font-mono-tabular text-[var(--text-secondary)] truncate px-2 py-1 braun-well rounded-[3px]">
            {batchProgress}
          </div>
        )}

        {ollamaError && (
          <div className="text-[11px] font-mono-tabular text-[var(--accent-primary)]">
            {ollamaError}
          </div>
        )}

        {/* Action Row */}
        <div className="flex items-center justify-between gap-2 pt-1 border-t border-[var(--border-hairline)]">
          <div className="flex items-center gap-1.5 flex-wrap">
            <button
              type="button"
              onClick={handleSkip}
              disabled={ollamaBusy}
              className="braun-btn h-8 px-2.5 text-[11px]"
            >
              <SkipForward className="w-3.5 h-3.5" />
              <span>Skip</span>
            </button>

            {ollamaConfig.enabled && (
              <>
                <button
                  type="button"
                  onClick={handleOllamaAsk}
                  disabled={ollamaBusy}
                  className="braun-btn h-8 px-2.5 text-[11px]"
                  title={`Classify via local Ollama (${ollamaConfig.model})`}
                >
                  <Cpu className="w-3.5 h-3.5" />
                  <span>{ollamaBusy && !batchProgress ? 'Querying...' : 'Ollama'}</span>
                </button>
                {queue.length > 1 && (
                  <button
                    type="button"
                    onClick={handleBatchOllama}
                    disabled={ollamaBusy}
                    className="braun-btn h-8 px-2.5 text-[11px]"
                    title={`Classify up to ${Math.min(10, queue.length)} queued files via local Ollama`}
                  >
                    <Layers className="w-3.5 h-3.5" />
                    <span>
                      {batchProgress ? 'Running...' : `Batch Ollama (${Math.min(10, queue.length)})`}
                    </span>
                  </button>
                )}
              </>
            )}
          </div>

          <button
            type="button"
            onClick={handleConfirm}
            disabled={ollamaBusy}
            className="braun-btn braun-btn-primary h-8 px-3.5 text-[11px]"
          >
            <Check className="w-3.5 h-3.5" />
            <span>Confirm (Enter)</span>
          </button>
        </div>
      </div>
    </section>
  );
};
