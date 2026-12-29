import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCheck,
  Cpu,
  Download,
  ExternalLink,
  FileCode2,
  HardDrive,
  History,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  AuditEvent,
  FolderRule,
  OllamaConfig,
  OperationPlan,
  ReviewTask,
  ScanSession,
} from '../types/graph';
import { isSafeLoopbackOllamaUrl, UNMOUNTED_WORKSPACE, VaultRegistryEntry } from '../engine/storage';

export type SettingsTab = 'system' | 'review' | 'plans' | 'history';

interface SettingsModalProps {
  ollama: OllamaConfig;
  folderRules: FolderRule[];
  savedVaults: VaultRegistryEntry[];
  activeWorkspaceName: string;
  initialTab?: SettingsTab;
  reviewTasks?: ReviewTask[];
  operationPlans?: OperationPlan[];
  scanSessions?: ScanSession[];
  auditLog?: AuditEvent[];
  hasMountedNodes?: boolean;
  onClose: () => void;
  onSaveOllama: (next: OllamaConfig) => void;
  onDeleteFolderRule: (ruleId: string) => void;
  onDeleteVault: (vaultName: string) => void;
  onResetLocalStorage: () => void;
  onFocusNode?: (nodeId: string) => void;
  onAcceptRelationship?: (relationshipId: string) => void;
  onRejectRelationship?: (relationshipId: string) => void;
  onResolveReviewTask?: (taskId: string) => void;
  onDismissReviewTask?: (taskId: string) => void;
  onGenerateSuggestedPlan?: () => void;
  onValidatePlan?: (planId: string) => void;
  onApprovePlan?: (planId: string) => void;
  onCancelPlan?: (planId: string) => void;
  onDownloadPlanScript?: (planId: string) => void;
}

function formatClock(ts: number): string {
  try {
    return new Date(ts).toISOString().replace('T', ' ').slice(0, 19);
  } catch {
    return '—';
  }
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  ollama,
  folderRules,
  savedVaults,
  activeWorkspaceName,
  initialTab = 'system',
  reviewTasks = [],
  operationPlans = [],
  scanSessions = [],
  auditLog = [],
  hasMountedNodes = false,
  onClose,
  onSaveOllama,
  onDeleteFolderRule,
  onDeleteVault,
  onResetLocalStorage,
  onFocusNode,
  onAcceptRelationship,
  onRejectRelationship,
  onResolveReviewTask,
  onDismissReviewTask,
  onGenerateSuggestedPlan,
  onValidatePlan,
  onApprovePlan,
  onCancelPlan,
  onDownloadPlanScript,
}) => {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [draft, setDraft] = useState<OllamaConfig>(ollama);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteVault, setConfirmDeleteVault] = useState<string | null>(null);
  const [reviewFilter, setReviewFilter] = useState<'OPEN' | 'ALL'>('OPEN');

  const openReviewCount = useMemo(
    () => reviewTasks.filter((t) => t.status === 'OPEN').length,
    [reviewTasks]
  );

  const displayedReviewTasks = useMemo(() => {
    const filtered =
      reviewFilter === 'OPEN' ? reviewTasks.filter((t) => t.status === 'OPEN') : reviewTasks;
    return filtered.slice(0, 40);
  }, [reviewTasks, reviewFilter]);

  const recentSessions = useMemo(() => scanSessions.slice(-6).reverse(), [scanSessions]);
  const recentAuditEvents = useMemo(() => auditLog.slice(-30).reverse(), [auditLog]);

  const validateEndpoint = (url: string): boolean => {
    if (!isSafeLoopbackOllamaUrl(url)) {
      setEndpointError(
        'Only local loopback URLs are permitted (http://127.0.0.1:11434 or http://localhost:11434). External and LAN addresses are blocked.'
      );
      return false;
    }
    setEndpointError(null);
    return true;
  };

  const handleTestOllama = async () => {
    setTestResult(null);
    if (!validateEndpoint(draft.endpoint)) return;

    setTesting(true);
    try {
      const tagsUrl = draft.endpoint.trim().replace(/\/api\/generate\/?$/, '/api/tags');
      if (!isSafeLoopbackOllamaUrl(tagsUrl)) {
        setEndpointError('Only http://127.0.0.1 or http://localhost endpoints are allowed.');
        return;
      }
      const res = await fetch(tagsUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setTestResult('Connected to local Ollama daemon.');
    } catch {
      setTestResult(
        'Could not reach local Ollama. Set OLLAMA_ORIGINS=http://127.0.0.1:4173,http://tauri.localhost and ensure Ollama is running locally.'
      );
    } finally {
      setTesting(false);
    }
  };

  const handleSave = () => {
    if (!validateEndpoint(draft.endpoint)) return;
    onSaveOllama({
      ...draft,
      endpoint: draft.endpoint.trim(),
      model: draft.model.trim() || 'qwen3.5:9b',
    });
    onClose();
  };

  const isMounted = activeWorkspaceName !== UNMOUNTED_WORKSPACE && hasMountedNodes;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/35"
      role="dialog"
      aria-modal="true"
      aria-label="System settings and governance"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="braun-panel w-full max-w-[600px] rounded-[4px] overflow-hidden flex flex-col max-h-[86vh]">
        {/* Header */}
        <div className="px-4 py-3 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 shrink-0">
          <h2 className="text-[13px] font-bold tracking-[0.03em] text-[var(--text-primary)]">
            SYSTEM SETTINGS &amp; GOVERNANCE
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="braun-btn w-7 h-7 p-0 shrink-0"
            aria-label="Close settings"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 4-Tab Braun Segmented Switch */}
        <div className="px-4 py-2 border-b border-[var(--border-hairline)] shrink-0">
          <div
            className="braun-well rounded-[3px] p-[2px] grid grid-cols-4 gap-1"
            role="tablist"
            aria-label="System sections"
          >
            {(
              [
                { id: 'system', label: 'System' },
                { id: 'review', label: `Review (${openReviewCount})` },
                { id: 'plans', label: `Plans (${operationPlans.length})` },
                { id: 'history', label: 'History' },
              ] as Array<{ id: SettingsTab; label: string }>
            ).map((tab) => {
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(tab.id)}
                  className={`h-7 px-2 rounded-[2px] text-[11px] font-mono-tabular font-semibold whitespace-nowrap transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Tab Body */}
        <div className="p-4 space-y-5 overflow-y-auto braun-scroll flex-1">
          {activeTab === 'system' && (
            <>
              {/* Optional Offline Ollama Section */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Cpu className="w-4 h-4 text-[var(--text-secondary)]" />
                    <div>
                      <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                        Local Ollama Classifier
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        Loopback-only local LLM assist for ambiguous files (off by default)
                      </div>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setDraft((d) => ({ ...d, enabled: !d.enabled }))}
                    className={`h-7 px-3 rounded-[3px] border text-[11px] font-mono-tabular font-semibold cursor-pointer ${
                      draft.enabled
                        ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                        : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-muted)]'
                    }`}
                  >
                    {draft.enabled ? 'ENABLED' : 'OFF'}
                  </button>
                </div>

                <div className="space-y-2">
                  <div className="space-y-1">
                    <label className="block text-[11px] text-[var(--text-muted)]">
                      Ollama Endpoint URL (127.0.0.1 / localhost only)
                    </label>
                    <input
                      type="text"
                      value={draft.endpoint}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDraft((d) => ({ ...d, endpoint: val }));
                        if (endpointError && isSafeLoopbackOllamaUrl(val)) {
                          setEndpointError(null);
                        }
                      }}
                      placeholder="http://127.0.0.1:11434/api/generate"
                      className="braun-input w-full h-8 px-2.5 font-mono-tabular text-[11px]"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="block text-[11px] text-[var(--text-muted)]">
                      Local Model Name
                    </label>
                    <input
                      type="text"
                      value={draft.model}
                      onChange={(e) => setDraft((d) => ({ ...d, model: e.target.value }))}
                      placeholder="qwen3.5:9b"
                      className="braun-input w-full h-8 px-2.5 font-mono-tabular text-[11px]"
                    />
                  </div>
                </div>

                {endpointError && (
                  <div className="flex items-start gap-2 p-2 rounded-[3px] border border-[var(--accent-signal)] bg-[var(--bg-well)] text-[11px] text-[var(--accent-signal)]">
                    <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{endpointError}</span>
                  </div>
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleTestOllama}
                    disabled={testing}
                    className="braun-btn h-8 px-3 text-[11px]"
                  >
                    {testing ? 'Testing...' : 'Test Connection'}
                  </button>
                  <button
                    type="button"
                    onClick={handleSave}
                    className="braun-btn braun-btn-primary h-8 px-3 text-[11px]"
                  >
                    Save Settings
                  </button>
                </div>

                <p className="text-[10px] font-mono-tabular text-[var(--text-muted)]">
                  Local CORS env: OLLAMA_ORIGINS=http://127.0.0.1:4173,http://tauri.localhost
                </p>

                {testResult && (
                  <p className="text-[11px] font-mono-tabular text-[var(--text-secondary)]">
                    {testResult}
                  </p>
                )}
              </div>

              <hr className="border-[var(--border-hairline)]" />

              {/* Saved Vaults Manager */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  <HardDrive className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                  <span>Saved Vaults ({savedVaults.length})</span>
                </div>
                {savedVaults.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    No saved vaults in local memory yet. Mount a local directory to index your first vault.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {savedVaults.map((vault) => {
                      const isActive = vault.name === activeWorkspaceName;
                      const confirming = confirmDeleteVault === vault.name;
                      return (
                        <div
                          key={vault.name}
                          className="flex items-center justify-between gap-2 p-2 braun-well rounded-[3px] text-[11px]"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5 font-mono-tabular font-medium truncate">
                              <span className="truncate">{vault.name}</span>
                              {isActive && (
                                <span className="text-[10px] uppercase text-[var(--accent-primary)]">
                                  · ACTIVE
                                </span>
                              )}
                            </div>
                            <div className="text-[10px] text-[var(--text-muted)] font-mono-tabular">
                              {vault.fileCount} files · updated{' '}
                              {new Date(vault.updatedAt).toLocaleDateString()}
                            </div>
                          </div>

                          {!confirming ? (
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteVault(vault.name)}
                              className="braun-btn w-7 h-7 p-0 shrink-0"
                              title={`Delete saved vault ${vault.name}`}
                              aria-label={`Delete saved vault ${vault.name}`}
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          ) : (
                            <div className="flex items-center gap-1 shrink-0">
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteVault(null)}
                                className="braun-btn h-7 px-2 text-[10px]"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  onDeleteVault(vault.name);
                                  setConfirmDeleteVault(null);
                                }}
                                className="braun-btn braun-btn-primary h-7 px-2 text-[10px]"
                              >
                                Delete
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <hr className="border-[var(--border-hairline)]" />

              {/* Learned Folder Rules */}
              <div className="space-y-2">
                <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                  Learned Folder Rules ({folderRules.length})
                </div>
                {folderRules.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    No saved folder rules yet. Check &ldquo;Remember rule&rdquo; in the Clarification Deck to auto-classify sibling files.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {folderRules.map((rule) => (
                      <div
                        key={rule.id}
                        className="flex items-center justify-between gap-2 p-2 braun-well rounded-[3px] text-[11px]"
                      >
                        <div className="min-w-0">
                          <div className="font-mono-tabular font-medium truncate">
                            /{rule.folderPath || 'root'} ({rule.extPattern})
                          </div>
                          <div className="text-[10px] text-[var(--text-muted)] font-mono-tabular">
                            {rule.domainLayer} · {rule.paraStatus} ·{' '}
                            {rule.tags.map((t) => `#${t}`).join(' ')}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => onDeleteFolderRule(rule.id)}
                          className="braun-btn w-7 h-7 p-0 shrink-0"
                          aria-label="Delete folder rule"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <hr className="border-[var(--border-hairline)]" />

              {/* Reset Active Vault Persistence */}
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                    Unmount &amp; Clear Active Vault
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    Removes active vault from IndexedDB and returns to mount screen
                  </div>
                </div>

                {!confirmReset ? (
                  <button
                    type="button"
                    onClick={() => setConfirmReset(true)}
                    className="braun-btn h-8 px-3 text-[11px] shrink-0"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reset Vault</span>
                  </button>
                ) : (
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => setConfirmReset(false)}
                      className="braun-btn h-8 px-2.5 text-[11px]"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onResetLocalStorage();
                        setConfirmReset(false);
                        onClose();
                      }}
                      className="braun-btn braun-btn-primary h-8 px-2.5 text-[11px]"
                    >
                      Confirm Reset
                    </button>
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'review' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ClipboardCheck className="w-4 h-4 text-[var(--text-secondary)]" />
                  <div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                      Unified Human Review Queue
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Prioritized conflicts, pending operations, uncertain classifications, and suggested links
                    </div>
                  </div>
                </div>

                <div className="braun-well rounded-[3px] p-[2px] flex items-center shrink-0">
                  <button
                    type="button"
                    onClick={() => setReviewFilter('OPEN')}
                    className={`px-2 py-1 text-[10px] font-mono-tabular font-semibold rounded-[2px] cursor-pointer ${
                      reviewFilter === 'OPEN'
                        ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                        : 'text-[var(--text-muted)]'
                    }`}
                  >
                    OPEN ({openReviewCount})
                  </button>
                  <button
                    type="button"
                    onClick={() => setReviewFilter('ALL')}
                    className={`px-2 py-1 text-[10px] font-mono-tabular font-semibold rounded-[2px] cursor-pointer ${
                      reviewFilter === 'ALL'
                        ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                        : 'text-[var(--text-muted)]'
                    }`}
                  >
                    ALL ({reviewTasks.length})
                  </button>
                </div>
              </div>

              {displayedReviewTasks.length === 0 ? (
                <div className="p-4 braun-well rounded-[3px] text-center space-y-1">
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">
                    {reviewFilter === 'OPEN' ? 'No open review tasks' : 'No review tasks recorded'}
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Classification conflicts, weak-signal relationships, and dry-run plans awaiting approval appear here automatically.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {displayedReviewTasks.map((task) => {
                    const isOpen = task.status === 'OPEN';
                    const isNodeTask = task.kind === 'CLASSIFICATION' || task.kind === 'CONFLICT';
                    const isRelTask = task.kind === 'RELATIONSHIP';
                    const isPlanTask = task.kind === 'OPERATION';
                    return (
                      <div
                        key={task.id}
                        className="p-2.5 braun-well rounded-[3px] space-y-1.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 space-y-0.5">
                            <div className="text-[10px] font-mono-tabular text-[var(--text-muted)] flex items-center flex-wrap gap-x-1.5">
                              <span
                                style={{
                                  color:
                                    task.kind === 'CONFLICT'
                                      ? 'var(--accent-signal)'
                                      : task.kind === 'OPERATION'
                                        ? 'var(--accent-primary)'
                                        : 'var(--text-secondary)',
                                }}
                              >
                                {task.kind}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>P{task.priority}</span>
                              <span aria-hidden="true">·</span>
                              <span>{task.status}</span>
                              <span aria-hidden="true">·</span>
                              <span className="truncate">{task.targetId}</span>
                            </div>
                            <p className="text-[11px] text-[var(--text-primary)] leading-snug">
                              {task.reason}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center flex-wrap gap-1.5 pt-0.5">
                          {isNodeTask && onFocusNode && (
                            <button
                              type="button"
                              onClick={() => {
                                onFocusNode(task.targetId);
                                onClose();
                              }}
                              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <ExternalLink className="w-3 h-3" />
                              <span>Inspect File</span>
                            </button>
                          )}

                          {isPlanTask && (
                            <button
                              type="button"
                              onClick={() => setActiveTab('plans')}
                              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <FileCode2 className="w-3 h-3" />
                              <span>Review Plan</span>
                            </button>
                          )}

                          {isOpen && isRelTask && onAcceptRelationship && (
                            <button
                              type="button"
                              onClick={() => {
                                onAcceptRelationship(task.targetId);
                                onResolveReviewTask?.(task.id);
                              }}
                              className="braun-btn braun-btn-primary h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <Check className="w-3 h-3" />
                              <span>Accept Link</span>
                            </button>
                          )}

                          {isOpen && isRelTask && onRejectRelationship && (
                            <button
                              type="button"
                              onClick={() => {
                                onRejectRelationship(task.targetId);
                                onResolveReviewTask?.(task.id);
                              }}
                              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <X className="w-3 h-3" />
                              <span>Reject Link</span>
                            </button>
                          )}

                          {isOpen && onResolveReviewTask && (
                            <button
                              type="button"
                              onClick={() => onResolveReviewTask(task.id)}
                              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <Check className="w-3 h-3" />
                              <span>Mark Resolved</span>
                            </button>
                          )}

                          {isOpen && onDismissReviewTask && (
                            <button
                              type="button"
                              onClick={() => onDismissReviewTask(task.id)}
                              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                            >
                              <span>Dismiss</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeTab === 'plans' && (
            <div className="space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-start gap-2">
                  <ShieldCheck className="w-4 h-4 text-[var(--text-secondary)] shrink-0 mt-0.5" />
                  <div>
                    <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                      Dry-Run Operation Planner
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      Filesystem actions are never executed automatically. Validate, approve explicitly, and export a safe reversible script.
                    </div>
                  </div>
                </div>

                {onGenerateSuggestedPlan && (
                  <button
                    type="button"
                    onClick={onGenerateSuggestedPlan}
                    disabled={!isMounted}
                    className="braun-btn braun-btn-primary h-8 px-3 text-[11px] whitespace-nowrap shrink-0 disabled:opacity-45"
                  >
                    Generate Plan
                  </button>
                )}
              </div>

              {operationPlans.length === 0 ? (
                <div className="p-4 braun-well rounded-[3px] text-center space-y-1">
                  <div className="text-[12px] font-medium text-[var(--text-primary)]">
                    No operation plans yet
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    {isMounted
                      ? 'Click "Generate Plan" to build a non-destructive PARA/domain folder organization proposal for verified files.'
                      : 'Mount a local directory first to generate dry-run organization plans.'}
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {operationPlans.map((plan) => {
                    const conflictCount = plan.items.filter((i) => i.status === 'CONFLICT').length;
                    const canApprove = plan.state === 'READY' && conflictCount === 0;
                    const canDownload = plan.state === 'READY' || plan.state === 'APPROVED';
                    const canCancel =
                      plan.state === 'DRAFT' || plan.state === 'READY' || plan.state === 'APPROVED';

                    return (
                      <div
                        key={plan.id}
                        className="p-3 braun-well rounded-[3px] space-y-2.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                              {plan.title}
                            </div>
                            <div className="text-[10px] font-mono-tabular text-[var(--text-muted)] flex items-center flex-wrap gap-x-1.5 mt-0.5">
                              <span
                                style={{
                                  color:
                                    plan.state === 'APPROVED'
                                      ? 'var(--accent-primary)'
                                      : plan.state === 'FAILED'
                                        ? 'var(--accent-signal)'
                                        : 'var(--text-secondary)',
                                }}
                              >
                                {plan.state}
                              </span>
                              <span aria-hidden="true">·</span>
                              <span>{plan.items.length} ops</span>
                              <span aria-hidden="true">·</span>
                              <span>{conflictCount} conflicts</span>
                              <span aria-hidden="true">·</span>
                              <span>
                                {formatClock(plan.executedAt ?? plan.approvedAt ?? plan.createdAt)}
                              </span>
                            </div>
                          </div>
                        </div>

                        {plan.summary && (
                          <p className="text-[11px] text-[var(--text-secondary)]">
                            {plan.summary}
                          </p>
                        )}

                        {conflictCount > 0 && (
                          <div className="flex items-start gap-1.5 p-2 rounded-[3px] border border-[var(--accent-signal)] bg-[var(--bg-panel)] text-[10px] font-mono-tabular text-[var(--accent-signal)]">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>
                              {conflictCount} operation conflict(s) block human approval until resolved.
                            </span>
                          </div>
                        )}

                        {plan.items.length > 0 && (
                          <div className="space-y-1 max-h-[160px] overflow-y-auto braun-scroll">
                            {plan.items.slice(0, 15).map((item) => (
                              <div
                                key={item.id}
                                className="px-2 py-1.5 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-panel)] text-[10px] font-mono-tabular space-y-0.5"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-semibold text-[var(--text-primary)]">
                                    {item.type}
                                  </span>
                                  <span
                                    style={{
                                      color:
                                        item.status === 'CONFLICT' || item.status === 'FAILED'
                                          ? 'var(--accent-signal)'
                                          : 'var(--text-muted)',
                                    }}
                                  >
                                    {item.status}
                                  </span>
                                </div>
                                <div className="text-[var(--text-secondary)] truncate">
                                  {item.sourcePath}
                                  {item.destinationPath ? ` -> ${item.destinationPath}` : ''}
                                </div>
                                {item.conflictDetail && (
                                  <div className="text-[var(--accent-signal)]">
                                    {item.conflictDetail}
                                  </div>
                                )}
                              </div>
                            ))}
                            {plan.items.length > 15 && (
                              <div className="text-[10px] font-mono-tabular text-[var(--text-muted)] px-1">
                                +{plan.items.length - 15} more items in plan
                              </div>
                            )}
                          </div>
                        )}

                        <div className="flex items-center flex-wrap gap-1.5 pt-0.5">
                          {plan.state === 'DRAFT' && onValidatePlan && (
                            <button
                              type="button"
                              onClick={() => onValidatePlan(plan.id)}
                              className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] font-mono-tabular"
                            >
                              Validate Dry-Run
                            </button>
                          )}

                          {canApprove && onApprovePlan && (
                            <button
                              type="button"
                              onClick={() => onApprovePlan(plan.id)}
                              className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] font-mono-tabular"
                            >
                              <Check className="w-3 h-3" />
                              <span>Approve Plan (Human)</span>
                            </button>
                          )}

                          {canDownload && onDownloadPlanScript && (
                            <button
                              type="button"
                              onClick={() => onDownloadPlanScript(plan.id)}
                              className="braun-btn h-7 px-2.5 text-[10px] font-mono-tabular"
                            >
                              <Download className="w-3 h-3" />
                              <span>Export Safe .ps1</span>
                            </button>
                          )}

                          {canCancel && onCancelPlan && (
                            <button
                              type="button"
                              onClick={() => onCancelPlan(plan.id)}
                              className="braun-btn h-7 px-2.5 text-[10px] font-mono-tabular"
                            >
                              Cancel Plan
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {activeTab === 'history' && (
            <div className="space-y-4">
              {/* Scan Sessions */}
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text-primary)]">
                  <History className="w-3.5 h-3.5 text-[var(--text-secondary)]" />
                  <span>Scan Sessions ({scanSessions.length})</span>
                </div>
                {recentSessions.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    No scan sessions recorded for this vault yet.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {recentSessions.map((session) => (
                      <div
                        key={session.id}
                        className="p-2 braun-well rounded-[3px] text-[10px] font-mono-tabular space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[var(--text-primary)]">
                          <span className="font-semibold">{session.state}</span>
                          <span className="text-[var(--text-muted)]">
                            {formatClock(session.startedAt)}
                          </span>
                        </div>
                        <div className="text-[var(--text-secondary)]">
                          {session.discoveredCount} discovered · {session.processedCount} processed ·{' '}
                          {session.skippedCount} skipped · {session.failedCount} failed
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <hr className="border-[var(--border-hairline)]" />

              {/* Audit Trail */}
              <div className="space-y-2">
                <div className="text-[12px] font-semibold text-[var(--text-primary)]">
                  Audit Trail ({auditLog.length})
                </div>
                {recentAuditEvents.length === 0 ? (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    State transitions, human approvals, and scan events are logged here automatically.
                  </p>
                ) : (
                  <div className="space-y-1 max-h-[260px] overflow-y-auto braun-scroll">
                    {recentAuditEvents.map((ev) => (
                      <div
                        key={ev.id}
                        className="px-2 py-1.5 braun-well rounded-[3px] text-[10px] font-mono-tabular space-y-0.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-[var(--text-primary)] font-semibold truncate">
                            {ev.category} · {ev.action}
                          </span>
                          <span className="text-[var(--text-muted)] shrink-0">
                            {ev.actor} · {formatClock(ev.timestamp).slice(11)}
                          </span>
                        </div>
                        {(ev.fromState || ev.toState || ev.detail) && (
                          <div className="text-[var(--text-secondary)] truncate">
                            {ev.fromState && ev.toState
                              ? `${ev.fromState} -> ${ev.toState}${ev.detail ? ' · ' : ''}`
                              : ''}
                            {ev.detail || ''}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
