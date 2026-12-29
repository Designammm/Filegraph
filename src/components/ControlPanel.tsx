import React, { useMemo, useRef } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Download,
  FolderOpen,
  FolderTree,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Save,
  Search,
  Settings,
  Square,
  Upload,
  X,
} from 'lucide-react';
import { isRtlText } from '../engine/classifier';
import { UNMOUNTED_WORKSPACE, VaultRegistryEntry } from '../engine/storage';
import {
  DOMAIN_META,
  DomainLayer,
  GtdState,
  LayoutMode,
  PARA_META,
  ParaStatus,
  ThemeMode,
} from '../types/graph';

interface ControlPanelProps {
  workspaceName: string;
  savedVaults: VaultRegistryEntry[];
  onSwitchVault: (vaultName: string) => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
  scanning: boolean;
  scanStatus: string | null;
  canResync: boolean;
  resyncFolderName: string | null;
  canSaveSidecar: boolean;
  savingSidecar: boolean;
  pendingSidecarInfo: { vaultName: string; fileCount: number } | null;
  onScanDirectory: () => void;
  onResyncDirectory: () => void;
  onSaveSidecar: () => void;
  onApplySidecar: () => void;
  onDismissSidecar: () => void;
  folders: string[];
  folderScope: string;
  onFolderScopeChange: (folder: string) => void;
  searchQuery: string;
  onSearchChange: (q: string) => void;
  searchIncludeNeighbors: boolean;
  onToggleSearchIncludeNeighbors: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  activeDomains: Set<DomainLayer>;
  onToggleDomain: (d: DomainLayer) => void;
  domainCounts: Record<DomainLayer, number>;
  activePara: Set<ParaStatus>;
  onTogglePara: (p: ParaStatus) => void;
  gtdFilter: 'ALL' | GtdState;
  onGtdFilterChange: (g: 'ALL' | GtdState) => void;
  topTags: Array<{ tag: string; count: number }>;
  selectedTagFilter: string | null;
  onToggleTagFilter: (tag: string) => void;
  hideOrphans: boolean;
  onToggleHideOrphans: () => void;
  showTagEdges: boolean;
  onToggleShowTagEdges: () => void;
  layoutMode: LayoutMode;
  onLayoutModeChange: (m: LayoutMode) => void;
  visibleNodeCount: number;
  totalNodeCount: number;
  visibleEdgeCount: number;
  onExportJson: () => void;
  onImportJsonFile: (file: File) => void;
  onOpenSettings: () => void;
  openReviewCount?: number;
  onOpenReviewQueue?: () => void;
  onPauseScan?: () => void;
  onCancelScan?: () => void;
  recoverableScanInfo?: {
    processedCount: number;
    discoveredCount: number;
    reason: string;
  } | null;
  onResumeScan?: () => void;
  onDismissRecoverableScan?: () => void;
  interruptedOpsSummary?: string | null;
  onOpenInterruptedPlans?: () => void;
}

const DOMAIN_ORDER: DomainLayer[] = [
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];

const PARA_ORDER: ParaStatus[] = ['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'];

const GTD_FILTER_OPTIONS: Array<{ id: 'ALL' | GtdState; label: string }> = [
  { id: 'ALL', label: 'All' },
  { id: 'NEXT_ACTION', label: 'Next' },
  { id: 'INBOX_CLARIFY', label: 'Inbox' },
  { id: 'WAITING', label: 'Wait' },
  { id: 'REFERENCE', label: 'Ref' },
];

export const ControlPanel: React.FC<ControlPanelProps> = ({
  workspaceName,
  savedVaults,
  onSwitchVault,
  collapsed,
  onToggleCollapse,
  theme,
  onThemeChange,
  scanning,
  scanStatus,
  canResync,
  resyncFolderName,
  canSaveSidecar,
  savingSidecar,
  pendingSidecarInfo,
  onScanDirectory,
  onResyncDirectory,
  onSaveSidecar,
  onApplySidecar,
  onDismissSidecar,
  folders,
  folderScope,
  onFolderScopeChange,
  searchQuery,
  onSearchChange,
  searchIncludeNeighbors,
  onToggleSearchIncludeNeighbors,
  searchInputRef,
  activeDomains,
  onToggleDomain,
  domainCounts,
  activePara,
  onTogglePara,
  gtdFilter,
  onGtdFilterChange,
  topTags,
  selectedTagFilter,
  onToggleTagFilter,
  hideOrphans,
  onToggleHideOrphans,
  showTagEdges,
  onToggleShowTagEdges,
  layoutMode,
  onLayoutModeChange,
  visibleNodeCount,
  totalNodeCount,
  visibleEdgeCount,
  onExportJson,
  onImportJsonFile,
  onOpenSettings,
  openReviewCount = 0,
  onOpenReviewQueue,
  onPauseScan,
  onCancelScan,
  recoverableScanInfo = null,
  onResumeScan,
  onDismissRecoverableScan,
  interruptedOpsSummary = null,
  onOpenInterruptedPlans,
}) => {
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const scopeBreadcrumbs = useMemo(() => {
    if (!folderScope) return [workspaceName];
    return [workspaceName, ...folderScope.split('/')];
  }, [workspaceName, folderScope]);

  const isMounted = workspaceName !== UNMOUNTED_WORKSPACE && totalNodeCount > 0;

  return (
    <aside
      className="fixed top-4 left-4 z-30 w-[332px] max-w-[calc(100vw-2rem)] braun-panel rounded-[4px] overflow-hidden"
      aria-label="Graph control module"
    >
      {/* Minimal Header Strip (always visible) */}
      <div className="flex items-center justify-between gap-2 px-3 py-2.5 border-b border-[var(--border-hairline)]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[13px] font-bold tracking-[0.04em] text-[var(--text-primary)] whitespace-nowrap shrink-0">
            BRAUN // GRAPH-01
          </span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {/* Physical Two-Position Theme Switch [ RAMS | CRT-80 ] */}
          <div
            className="braun-well rounded-[3px] p-[2px] flex items-center"
            role="group"
            aria-label="Hardware visual theme switch"
          >
            <button
              type="button"
              onClick={() => onThemeChange('rams')}
              className={`px-1.5 py-1 text-[10px] font-mono-tabular font-semibold rounded-[2px] whitespace-nowrap transition-colors cursor-pointer ${
                theme === 'rams'
                  ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              RAMS
            </button>
            <button
              type="button"
              onClick={() => onThemeChange('crt80')}
              className={`px-1.5 py-1 text-[10px] font-mono-tabular font-semibold rounded-[2px] whitespace-nowrap transition-colors cursor-pointer ${
                theme === 'crt80'
                  ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              CRT-80
            </button>
          </div>

          <button
            type="button"
            onClick={onOpenSettings}
            className="braun-btn w-7 h-7 p-0"
            title="System Settings & Vault Memory"
            aria-label="Open settings"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onToggleCollapse}
            className="braun-btn w-7 h-7 p-0"
            title={collapsed ? 'Expand control panel' : 'Collapse to header strip'}
            aria-label={collapsed ? 'Expand control panel' : 'Collapse control panel'}
          >
            {collapsed ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronUp className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* Collapsible Body: Fixed Top Chrome + Middle Scrollable Filters + Fixed Bottom Footer */}
      {!collapsed && (
        <div className="flex flex-col max-h-[calc(100vh-8.5rem)]">
          {/* Top Pinned Hardware Actions */}
          <div className="shrink-0 p-3 pb-2.5 border-b border-[var(--border-hairline)] space-y-2">
            {/* Compact Multi-Vault Switcher */}
            {savedVaults.length > 0 && (
              <div className="flex items-center gap-1.5">
                <HardDrive className="w-3.5 h-3.5 text-[var(--text-muted)] shrink-0" />
                <select
                  value={savedVaults.some((v) => v.name === workspaceName) ? workspaceName : ''}
                  onChange={(e) => {
                    if (e.target.value) onSwitchVault(e.target.value);
                  }}
                  aria-label="Switch saved vault"
                  className="braun-input flex-1 min-w-0 h-7 px-2 font-mono-tabular text-[11px] cursor-pointer"
                >
                  {!savedVaults.some((v) => v.name === workspaceName) && (
                    <option value="">
                      {workspaceName === UNMOUNTED_WORKSPACE
                        ? `SELECT SAVED VAULT (${savedVaults.length})`
                        : workspaceName}
                    </option>
                  )}
                  {savedVaults.map((vault) => (
                    <option key={vault.name} value={vault.name}>
                      {vault.name} ({vault.fileCount})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Primary Full-Width SCAN DIRECTORY Action + Optional RE-SYNC */}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onScanDirectory}
                disabled={scanning}
                className="braun-btn braun-btn-primary flex-1 h-9 px-3 text-[11px] tracking-[0.02em]"
              >
                <FolderOpen className="w-3.5 h-3.5 shrink-0" />
                <span>{scanning ? 'SCANNING...' : 'SCAN DIRECTORY'}</span>
              </button>

              {canResync && (
                <button
                  type="button"
                  onClick={onResyncDirectory}
                  disabled={scanning}
                  className="braun-btn h-9 px-2.5 text-[11px] shrink-0"
                  title={`One-click re-sync "${resyncFolderName || workspaceName}"`}
                >
                  <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${scanning ? 'animate-spin' : ''}`} />
                  <span>RE-SYNC</span>
                </button>
              )}
            </div>

            {/* Active Scan Pause / Cancel Controls */}
            {scanning && (onPauseScan || onCancelScan) && (
              <div className="flex items-center gap-1.5">
                {onPauseScan && (
                  <button
                    type="button"
                    onClick={onPauseScan}
                    className="braun-btn flex-1 h-7 px-2 text-[10px] font-mono-tabular"
                    title="Pause scan cleanly at next batch checkpoint"
                  >
                    <Pause className="w-3 h-3 shrink-0" />
                    <span>PAUSE SCAN</span>
                  </button>
                )}
                {onCancelScan && (
                  <button
                    type="button"
                    onClick={onCancelScan}
                    className="braun-btn flex-1 h-7 px-2 text-[10px] font-mono-tabular"
                    title="Cancel scan cleanly without losing existing workspace"
                  >
                    <Square className="w-3 h-3 shrink-0" />
                    <span>CANCEL</span>
                  </button>
                )}
              </div>
            )}

            {/* Recoverable Interrupted / Paused Scan Checkpoint Card */}
            {!scanning && recoverableScanInfo && (
              <div className="p-2 braun-well rounded-[3px] border border-[var(--accent-primary)] space-y-1.5">
                <div className="text-[10px] font-mono-tabular text-[var(--text-primary)] leading-snug">
                  <span className="font-semibold">RESUMABLE SCAN</span> ·{' '}
                  {recoverableScanInfo.processedCount.toLocaleString()}
                  {recoverableScanInfo.discoveredCount > 0
                    ? `/${recoverableScanInfo.discoveredCount.toLocaleString()}`
                    : ''}{' '}
                  files checkpointed.
                </div>
                <div className="text-[10px] text-[var(--text-muted)] leading-snug">
                  {recoverableScanInfo.reason}
                </div>
                <div className="flex items-center gap-1.5">
                  {onResumeScan && (
                    <button
                      type="button"
                      onClick={onResumeScan}
                      className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] font-mono-tabular flex-1"
                    >
                      <Play className="w-3 h-3 shrink-0" />
                      <span>RESUME SCAN</span>
                    </button>
                  )}
                  {onDismissRecoverableScan && (
                    <button
                      type="button"
                      onClick={onDismissRecoverableScan}
                      className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                    >
                      DISMISS
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* Interrupted Operation Plan Reconciliation Alert */}
            {interruptedOpsSummary && onOpenInterruptedPlans && (
              <div className="p-2 braun-well rounded-[3px] border border-[var(--accent-signal)] space-y-1.5">
                <div className="flex items-start gap-1.5 text-[10px] font-mono-tabular text-[var(--accent-signal)] leading-snug">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{interruptedOpsSummary}</span>
                </div>
                <button
                  type="button"
                  onClick={onOpenInterruptedPlans}
                  className="braun-btn w-full h-7 px-2 text-[10px] font-mono-tabular"
                >
                  RECONCILE PLANS
                </button>
              </div>
            )}

            {/* Auto-Detected Portable Sidecar Backup Banner */}
            {pendingSidecarInfo && (
              <div className="p-2 braun-well rounded-[3px] border border-[var(--accent-primary)] space-y-1.5">
                <div className="text-[11px] font-mono-tabular text-[var(--text-primary)] leading-snug">
                  Detected <span className="font-semibold">.braun-graph.json</span> sidecar (
                  {pendingSidecarInfo.fileCount} files). Restore tags, links &amp; locks?
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={onApplySidecar}
                    className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] flex-1"
                  >
                    LOAD SIDECAR
                  </button>
                  <button
                    type="button"
                    onClick={onDismissSidecar}
                    className="braun-btn h-7 px-2 text-[10px]"
                  >
                    DISMISS
                  </button>
                </div>
              </div>
            )}

            {scanStatus && (
              <div className="text-[11px] text-[var(--text-secondary)] font-mono-tabular px-2 py-1.5 braun-well rounded-[3px] leading-snug">
                {scanStatus}
              </div>
            )}
          </div>

          {/* Middle Scrollable Filter Stack */}
          <div className="flex-1 min-h-0 overflow-y-auto braun-scroll p-3 space-y-3">
            {/* Relative Folder Scope Breadcrumb Dropdown */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                <span className="font-medium flex items-center gap-1.5">
                  <FolderTree className="w-3 h-3" />
                  Folder Scope
                </span>
                {folderScope && (
                  <button
                    type="button"
                    onClick={() => onFolderScopeChange('')}
                    className="text-[11px] text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    Reset Root
                  </button>
                )}
              </div>
              <select
                value={folderScope}
                onChange={(e) => onFolderScopeChange(e.target.value)}
                disabled={!isMounted}
                aria-label="Filter graph by folder scope"
                className="braun-input w-full h-8 px-2 font-mono-tabular text-[11px] cursor-pointer disabled:opacity-50"
              >
                <option value="">
                  {workspaceName === UNMOUNTED_WORKSPACE
                    ? 'UNMOUNTED (No Vault Active)'
                    : `${workspaceName} (All Folders)`}
                </option>
                {folders.map((folder) => (
                  <option key={folder} value={folder}>
                    /{folder}
                  </option>
                ))}
              </select>
              {scopeBreadcrumbs.length > 1 && (
                <div className="flex items-center flex-wrap gap-1 text-[10px] font-mono-tabular text-[var(--text-muted)] pt-0.5">
                  {scopeBreadcrumbs.map((crumb, idx) => {
                    const targetScope =
                      idx === 0 ? '' : scopeBreadcrumbs.slice(1, idx + 1).join('/');
                    return (
                      <React.Fragment key={`${crumb}-${idx}`}>
                        {idx > 0 && <span aria-hidden="true">/</span>}
                        <button
                          type="button"
                          onClick={() => onFolderScopeChange(targetScope)}
                          className="hover:text-[var(--text-primary)] underline-offset-2 hover:underline cursor-pointer"
                        >
                          {crumb}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Search Input ('/' shortcut) + 1-Hop Context Spotlight Toggle */}
            <div className="flex items-center gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={searchQuery}
                  onChange={(e) => onSearchChange(e.target.value)}
                  placeholder="Search files, #tags, JD... ( / )"
                  dir="auto"
                  className="braun-input w-full h-8 pl-8 pr-7 text-[12px]"
                  aria-label="Search files, tags, or Johnny Decimal codes"
                />
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => onSearchChange('')}
                    className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                    aria-label="Clear search"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </div>

              {searchQuery.trim() && (
                <button
                  type="button"
                  onClick={onToggleSearchIncludeNeighbors}
                  title="Include 1-hop connected neighbors around search matches"
                  className={`h-8 px-2 rounded-[3px] border text-[10px] font-mono-tabular font-semibold whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    searchIncludeNeighbors
                      ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-muted)]'
                  }`}
                >
                  +1 HOP
                </button>
              )}
            </div>

            {/* Layout Mode 4-Way Selector */}
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                Layout Physics
              </span>
              <div className="braun-well rounded-[3px] p-[2px] grid grid-cols-4 gap-1">
                {(
                  [
                    { id: 'FREE_FORCE', label: 'Free' },
                    { id: 'EXPLODE_RADIAL', label: 'Explode' },
                    { id: 'PARA_QUADRANTS', label: 'PARA' },
                    { id: 'FIVE_LAYERS', label: '5-Layer' },
                  ] as const
                ).map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    onClick={() => onLayoutModeChange(mode.id)}
                    className={`h-7 text-[11px] font-medium rounded-[2px] whitespace-nowrap transition-colors cursor-pointer ${
                      layoutMode === mode.id
                        ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {mode.label}
                  </button>
                ))}
              </div>
            </div>

            {/* GTD Action Focus Filter */}
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                GTD Action Focus
              </span>
              <div className="braun-well rounded-[3px] p-[2px] grid grid-cols-5 gap-1">
                {GTD_FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onGtdFilterChange(opt.id)}
                    className={`h-7 text-[10px] font-medium rounded-[2px] whitespace-nowrap transition-colors cursor-pointer ${
                      gtdFilter === opt.id
                        ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Clickable Top Tags Strip */}
            {topTags.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                  <span className="font-medium">Top Tags</span>
                  {selectedTagFilter && (
                    <button
                      type="button"
                      onClick={() => onToggleTagFilter(selectedTagFilter)}
                      className="text-[10px] text-[var(--accent-primary)] hover:underline cursor-pointer"
                    >
                      Clear #{selectedTagFilter}
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  {topTags.map(({ tag, count }) => {
                    const active = selectedTagFilter === tag;
                    return (
                      <button
                        key={tag}
                        type="button"
                        onClick={() => onToggleTagFilter(tag)}
                        dir={isRtlText(tag) ? 'rtl' : 'ltr'}
                        className={`h-6 px-1.5 rounded-[2px] border text-[10px] font-mono-tabular flex items-center gap-1 transition-colors cursor-pointer ${
                          active
                            ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                            : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                        }`}
                      >
                        <span>#{tag}</span>
                        <span className="opacity-70">{count}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 5-Layer Domain Filter Controls */}
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                5-Layer Domains
              </span>
              <div className="grid grid-cols-1 gap-1">
                {DOMAIN_ORDER.map((layer) => {
                  const meta = DOMAIN_META[layer];
                  const active = activeDomains.has(layer);
                  const swatchColor = theme === 'crt80' ? meta.crtHex : meta.ramsHex;
                  return (
                    <button
                      key={layer}
                      type="button"
                      onClick={() => onToggleDomain(layer)}
                      className={`flex items-center justify-between px-2.5 h-7 rounded-[3px] border text-[11px] transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--bg-panel-elevated)] border-[var(--border-hairline)] text-[var(--text-primary)]'
                          : 'bg-[var(--bg-well)] border-transparent text-[var(--text-muted)] opacity-60'
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-2.5 h-2.5 rounded-full shrink-0"
                          style={{ backgroundColor: swatchColor }}
                          aria-hidden="true"
                        />
                        <span className="truncate font-medium">{meta.label}</span>
                      </span>
                      <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
                        {domainCounts[layer] || 0}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* PARA Lifecycle Spine Filter Controls */}
            <div className="space-y-1.5">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                PARA Lifecycle Spine
              </span>
              <div className="grid grid-cols-4 gap-1">
                {PARA_ORDER.map((status) => {
                  const active = activePara.has(status);
                  const info = PARA_META[status];
                  return (
                    <button
                      key={status}
                      type="button"
                      onClick={() => onTogglePara(status)}
                      className={`h-7 rounded-[3px] border text-[11px] font-medium whitespace-nowrap transition-colors cursor-pointer ${
                        active
                          ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                          : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-muted)]'
                      }`}
                    >
                      {info.shortLabel}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Graph Display Switches */}
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <button
                type="button"
                onClick={onToggleShowTagEdges}
                className={`h-8 px-2.5 rounded-[3px] border text-[11px] font-medium flex items-center justify-between cursor-pointer transition-colors ${
                  showTagEdges
                    ? 'bg-[var(--bg-panel-elevated)] border-[var(--border-strong)] text-[var(--text-primary)]'
                    : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-muted)]'
                }`}
              >
                <span>Tag Links</span>
                <span className="font-mono-tabular text-[10px]">{showTagEdges ? 'ON' : 'OFF'}</span>
              </button>

              <button
                type="button"
                onClick={onToggleHideOrphans}
                className={`h-8 px-2.5 rounded-[3px] border text-[11px] font-medium flex items-center justify-between cursor-pointer transition-colors ${
                  hideOrphans
                    ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                    : 'bg-[var(--bg-well)] border-[var(--border-hairline)] text-[var(--text-muted)]'
                }`}
              >
                <span>Hide Orphans</span>
                <span className="font-mono-tabular text-[10px]">{hideOrphans ? 'ON' : 'OFF'}</span>
              </button>
            </div>
          </div>

          {/* Bottom Pinned Footer: Sidecar Backup + Export / Import JSON + Clean Count Readout */}
          <div className="shrink-0 p-3 pt-2 border-t border-[var(--border-hairline)] space-y-2">
            {canSaveSidecar && isMounted && (
              <button
                type="button"
                onClick={onSaveSidecar}
                disabled={savingSidecar || scanning}
                className="braun-btn w-full h-8 px-2.5 text-[10px] font-mono-tabular tracking-[0.02em]"
                title="Write portable .braun-graph.json metadata backup directly into the mounted folder"
              >
                <Save className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  {savingSidecar ? 'SAVING SIDECAR...' : 'SAVE .BRAUN-GRAPH.JSON TO FOLDER'}
                </span>
              </button>
            )}

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={onExportJson}
                disabled={!isMounted}
                className="braun-btn h-8 px-2.5 text-[11px] disabled:opacity-45"
              >
                <Download className="w-3.5 h-3.5" />
                <span>EXPORT JSON</span>
              </button>

              <button
                type="button"
                onClick={() => importInputRef.current?.click()}
                className="braun-btn h-8 px-2.5 text-[11px]"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>IMPORT JSON</span>
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept=".json,application/json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) {
                    onImportJsonFile(file);
                    e.target.value = '';
                  }
                }}
              />
            </div>

            <div className="flex items-center justify-between text-[11px] font-mono-tabular text-[var(--text-muted)]">
              <span>
                {visibleNodeCount}/{totalNodeCount} files · {visibleEdgeCount} links
              </span>
              {isMounted && onOpenReviewQueue && (
                <button
                  type="button"
                  onClick={onOpenReviewQueue}
                  className="text-[10px] font-mono-tabular font-semibold hover:underline cursor-pointer"
                  style={{
                    color:
                      openReviewCount > 0 ? 'var(--accent-primary)' : 'var(--text-secondary)',
                  }}
                >
                  {openReviewCount > 0 ? `REVIEW (${openReviewCount})` : 'PLANS & LOG'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
};
