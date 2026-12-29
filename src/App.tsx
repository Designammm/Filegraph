import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FolderOpen, HardDrive, Upload } from 'lucide-react';
import { ClarificationDeck } from './components/ClarificationDeck';
import { ControlPanel } from './components/ControlPanel';
import { GraphCanvas } from './components/GraphCanvas';
import { HandOrganizeArena } from './components/HandOrganizeArena';
import { NodeInspector } from './components/NodeInspector';
import { SettingsModal, SettingsTab } from './components/SettingsModal';
import { assignDynamicSuggestedJd, buildGraphEdges, matchFolderRule } from './engine/classifier';
import {
  appendClassificationHistory,
  applyAiClassificationProposal,
  buildFolderRuleDecision,
  recordHumanClassificationDecision,
} from './engine/classificationEngine';
import {
  approveOperationPlan,
  buildSuggestedOrganizationPlan,
  cancelOperationPlan,
  generateSafeOperationPlanScript,
  validateOperationPlan,
} from './engine/operationPlanner';
import {
  acceptRelationship,
  discoverSemanticRelationships,
  rejectRelationship,
  remapSemanticRelationships,
} from './engine/relationshipEngine';
import {
  buildReviewTaskQueue,
  dismissReviewTask,
  resolveReviewTask,
} from './engine/reviewQueue';
import {
  FsHandleLike,
  makeNodeKey,
  MAX_SCAN_FILES,
  rescanFromDirectoryHandle,
  scanFromFileList,
  ScanResult,
  scanWithDirectoryPicker,
  SIDECAR_FILENAME,
  writeSidecarBackupToDirectory,
} from './engine/scanner';
import { useWorkspaceOrchestrator } from './hooks/useWorkspaceOrchestrator';
import {
  clearScanCheckpoint,
  clearWorkspaceState,
  DEFAULT_OLLAMA_CONFIG,
  deleteVault,
  exportWorkspaceToJson,
  listSavedVaults,
  loadActiveVaultName,
  loadDirectoryHandle,
  loadOperationJournal,
  loadScanCheckpoint,
  loadWorkspaceState,
  parseImportedWorkspaceJson,
  saveDirectoryHandle,
  saveWorkspaceState,
  setActiveVaultName,
  UNMOUNTED_WORKSPACE,
  VaultRegistryEntry,
} from './engine/storage';
import {
  appendAuditEvents,
  canTransitionWorkspace,
  transitionWorkspaceState,
} from './engine/stateMachine';
import {
  AuditEvent,
  ClarificationOption,
  DAM_EXTENSIONS,
  DEFAULT_GLOBAL_TAGS,
  DEFAULT_ORGANIZATION_CONFIG,
  DomainLayer,
  FileNode,
  FileProcessingState,
  FolderRule,
  GtdState,
  LayoutMode,
  ManualLink,
  ManualLinkType,
  OllamaConfig,
  OperationJournalEntry,
  OperationPlan,
  OrganizationConfig,
  ParaStatus,
  ReviewTask,
  ScanCheckpoint,
  ScanSession,
  SemanticRelationship,
  ThemeMode,
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceEvolutionEnvelope,
  WorkspaceLifecycleState,
  WorkspacePersistedState,
} from './types/graph';

const ALL_DOMAINS: DomainLayer[] = [
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];

const ALL_PARA: ParaStatus[] = ['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'];

export default function App() {
  const [hydrated, setHydrated] = useState(false);
  const [workspaceName, setWorkspaceName] = useState(UNMOUNTED_WORKSPACE);
  const [savedVaults, setSavedVaults] = useState<VaultRegistryEntry[]>([]);
  const [nodes, setNodes] = useState<FileNode[]>([]);
  const [manualLinks, setManualLinks] = useState<ManualLink[]>([]);
  const [relationships, setRelationships] = useState<SemanticRelationship[]>([]);
  const [reviewTasks, setReviewTasks] = useState<ReviewTask[]>([]);
  const [operationPlans, setOperationPlans] = useState<OperationPlan[]>([]);
  const [operationJournal, setOperationJournal] = useState<OperationJournalEntry[]>([]);
  const [organizationConfig, setOrganizationConfig] = useState<OrganizationConfig>(
    DEFAULT_ORGANIZATION_CONFIG
  );
  const [scanSessions, setScanSessions] = useState<ScanSession[]>([]);
  const [auditLog, setAuditLog] = useState<AuditEvent[]>([]);
  const [folderRules, setFolderRules] = useState<FolderRule[]>([]);
  const [globalTags, setGlobalTags] = useState<string[]>(DEFAULT_GLOBAL_TAGS);
  const [theme, setTheme] = useState<ThemeMode>('rams');
  const [ollama, setOllama] = useState<OllamaConfig>(DEFAULT_OLLAMA_CONFIG);

  // UI & Filter state
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [folderScope, setFolderScope] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [searchIncludeNeighbors, setSearchIncludeNeighbors] = useState(true);
  const [activeDomains, setActiveDomains] = useState<Set<DomainLayer>>(() => new Set(ALL_DOMAINS));
  const [activePara, setActivePara] = useState<Set<ParaStatus>>(() => new Set(ALL_PARA));
  const [gtdFilter, setGtdFilter] = useState<'ALL' | GtdState>('ALL');
  const [selectedTagFilter, setSelectedTagFilter] = useState<string | null>(null);
  const [hideOrphans, setHideOrphans] = useState(false);
  const [showTagEdges, setShowTagEdges] = useState(true);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>('FREE_FORCE');

  // Interactive selections
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [qaOpen, setQaOpen] = useState(false);
  const [arcadeMode, setArcadeMode] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('system');

  // Scanner state, persisted native directory handle, sidecar backup, and in-memory session file getters (never serialized)
  const [scanning, setScanning] = useState(false);
  const [savingSidecar, setSavingSidecar] = useState(false);
  const [scanStatus, setScanStatus] = useState<string | null>(null);
  const [savedDirHandle, setSavedDirHandle] = useState<FsHandleLike | null>(null);
  const [pendingSidecar, setPendingSidecar] = useState<WorkspacePersistedState | null>(null);
  const workspaceStateRef = useRef<WorkspaceLifecycleState>('UNMOUNTED');
  const evolutionEnvelopeRef = useRef<WorkspaceEvolutionEnvelope>({});
  const sessionFileAccessRef = useRef<Map<string, () => Promise<File>>>(new Map());
  const fallbackFolderInputRef = useRef<HTMLInputElement | null>(null);
  const zeroStateImportRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const inspectRecoveryRef = useRef<
    | ((
        targetWorkspace: string,
        sessions: ScanSession[],
        checkpoint: ScanCheckpoint | null,
        plans: OperationPlan[],
        journal: OperationJournalEntry[],
        persistedNodes?: FileNode[]
      ) => void)
    | null
  >(null);

  const recordAuditEvents = useCallback((events: AuditEvent[]) => {
    if (events.length === 0) return;
    const nextAudit = appendAuditEvents(evolutionEnvelopeRef.current.auditLog, events);
    evolutionEnvelopeRef.current = {
      ...evolutionEnvelopeRef.current,
      auditLog: nextAudit,
    };
    setAuditLog(nextAudit);
  }, []);

  const advanceWorkspaceState = useCallback(
    (next: WorkspaceLifecycleState, detail?: string, actor: 'SYSTEM' | 'HUMAN' = 'SYSTEM') => {
      const current = workspaceStateRef.current;
      if (!canTransitionWorkspace(current, next)) return;
      const res = transitionWorkspaceState(current, next, { actor, detail });
      workspaceStateRef.current = res.state;
      const nextAudit = res.auditEvent
        ? appendAuditEvents(evolutionEnvelopeRef.current.auditLog, [res.auditEvent])
        : evolutionEnvelopeRef.current.auditLog;
      evolutionEnvelopeRef.current = {
        ...evolutionEnvelopeRef.current,
        workspaceState: res.state,
        auditLog: nextAudit,
      };
      if (nextAudit) {
        setAuditLog(nextAudit);
      }
    },
    []
  );

  // Apply webkitdirectory attribute imperatively for clean TS compatibility
  useEffect(() => {
    const el = fallbackFolderInputRef.current;
    if (el) {
      el.setAttribute('webkitdirectory', '');
      el.setAttribute('directory', '');
    }
  }, []);

  // Sync theme to <html data-theme="...">
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme);
  }, [theme]);

  // Initial load from Multi-Vault IndexedDB storage; boot into clean UNMOUNTED zero-state if no active vault
  useEffect(() => {
    let active = true;
    (async () => {
      const [registry, activeVaultName] = await Promise.all([
        listSavedVaults(),
        loadActiveVaultName(),
      ]);
      if (!active) return;
      setSavedVaults(registry);

      if (activeVaultName) {
        const [saved, dirHandle, savedCheckpoint, savedJournal] = await Promise.all([
          loadWorkspaceState(activeVaultName),
          loadDirectoryHandle<FsHandleLike>(activeVaultName),
          loadScanCheckpoint(activeVaultName),
          loadOperationJournal(activeVaultName),
        ]);
        if (!active) return;
        const effectiveCheckpoint = savedCheckpoint ?? saved?.activeScanCheckpoint ?? null;
        if (
          saved &&
          saved.workspaceName !== UNMOUNTED_WORKSPACE &&
          (saved.nodes.length > 0 || Boolean(effectiveCheckpoint))
        ) {
          const mergedJournal =
            savedJournal.length > 0 ? savedJournal : (saved.operationJournal ?? []);
          const nextOrgConfig = saved.organizationConfig ?? DEFAULT_ORGANIZATION_CONFIG;
          const hydratedState: WorkspaceLifecycleState =
            effectiveCheckpoint?.state === 'PAUSED'
              ? 'PAUSED'
              : saved.nodes.length > 0
                ? 'READY'
                : 'MOUNTED';
          workspaceStateRef.current = hydratedState;
          evolutionEnvelopeRef.current = {
            schemaVersion: saved.schemaVersion,
            workspaceState: hydratedState,
            relationships: saved.relationships,
            scanSessions: saved.scanSessions,
            reviewTasks: saved.reviewTasks,
            operationPlans: saved.operationPlans,
            operationJournal: mergedJournal,
            organizationConfig: nextOrgConfig,
            auditLog: saved.auditLog,
            preservedUnknownFields: saved.preservedUnknownFields,
          };
          setWorkspaceName(saved.workspaceName);
          setNodes(assignDynamicSuggestedJd(saved.nodes));
          setManualLinks(saved.manualLinks);
          setRelationships(saved.relationships ?? []);
          setReviewTasks(saved.reviewTasks ?? []);
          setOperationPlans(saved.operationPlans ?? []);
          setOperationJournal(mergedJournal);
          setOrganizationConfig(nextOrgConfig);
          setScanSessions(saved.scanSessions ?? []);
          setAuditLog(saved.auditLog ?? []);
          setFolderRules(saved.folderRules);
          setGlobalTags(saved.globalTags);
          setTheme(saved.theme);
          setOllama(saved.ollama);
          setSavedDirHandle(dirHandle);
          inspectRecoveryRef.current?.(
            saved.workspaceName,
            saved.scanSessions ?? [],
            effectiveCheckpoint,
            saved.operationPlans ?? [],
            mergedJournal,
            saved.nodes
          );
        } else {
          workspaceStateRef.current = 'UNMOUNTED';
          evolutionEnvelopeRef.current = { workspaceState: 'UNMOUNTED' };
          setWorkspaceName(UNMOUNTED_WORKSPACE);
          setNodes([]);
          setRelationships([]);
          setReviewTasks([]);
          setOperationPlans([]);
          setOperationJournal([]);
          setOrganizationConfig(DEFAULT_ORGANIZATION_CONFIG);
          setScanSessions([]);
          setAuditLog([]);
          setSavedDirHandle(null);
        }
      } else {
        workspaceStateRef.current = 'UNMOUNTED';
        evolutionEnvelopeRef.current = { workspaceState: 'UNMOUNTED' };
        setWorkspaceName(UNMOUNTED_WORKSPACE);
        setNodes([]);
        setRelationships([]);
        setReviewTasks([]);
        setOperationPlans([]);
        setOperationJournal([]);
        setOrganizationConfig(DEFAULT_ORGANIZATION_CONFIG);
        setScanSessions([]);
        setAuditLog([]);
        setSavedDirHandle(null);
      }

      setHydrated(true);
    })();
    return () => {
      active = false;
    };
  }, []);

  // Derive explainable, deduplicated SemanticRelationships preserving human accept/reject/lock overrides
  const semanticRelationships = useMemo(
    () =>
      discoverSemanticRelationships(nodes, manualLinks, {
        includeTagRelationships: showTagEdges,
        existingRelationships: relationships,
      }).relationships,
    [nodes, manualLinks, showTagEdges, relationships]
  );

  // Derive unified prioritized human ReviewTask queue preserving resolved/dismissed history
  const activeReviewTasks = useMemo(
    () =>
      buildReviewTaskQueue({
        nodes,
        relationships: semanticRelationships,
        operationPlans,
        existingTasks: reviewTasks,
      }),
    [nodes, semanticRelationships, operationPlans, reviewTasks]
  );

  // Keep evolution envelope in sync for sidecar/export/auto-save persistence
  useEffect(() => {
    evolutionEnvelopeRef.current = {
      ...evolutionEnvelopeRef.current,
      relationships: semanticRelationships,
      reviewTasks: activeReviewTasks,
      operationPlans,
      operationJournal,
      organizationConfig,
    };
  }, [
    semanticRelationships,
    activeReviewTasks,
    operationPlans,
    operationJournal,
    organizationConfig,
  ]);

  // Auto-persist active mounted workspace to Multi-Vault IndexedDB + update registry
  useEffect(() => {
    if (!hydrated) return;
    if (workspaceName === UNMOUNTED_WORKSPACE || nodes.length === 0) return;

    const timer = window.setTimeout(() => {
      const payload: WorkspacePersistedState = {
        ...evolutionEnvelopeRef.current,
        version: WORKSPACE_SCHEMA_VERSION,
        schemaVersion: Math.max(
          WORKSPACE_SCHEMA_VERSION,
          evolutionEnvelopeRef.current.schemaVersion ?? WORKSPACE_SCHEMA_VERSION
        ),
        workspaceName,
        nodes,
        manualLinks,
        relationships: semanticRelationships,
        reviewTasks: activeReviewTasks,
        operationPlans,
        operationJournal,
        organizationConfig,
        folderRules,
        globalTags,
        theme,
        ollama,
        updatedAt: Date.now(),
      };
      void saveWorkspaceState(payload).then((nextRegistry) => {
        setSavedVaults(nextRegistry);
      });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [
    hydrated,
    workspaceName,
    nodes,
    manualLinks,
    semanticRelationships,
    activeReviewTasks,
    operationPlans,
    operationJournal,
    organizationConfig,
    folderRules,
    globalTags,
    theme,
    ollama,
  ]);

  // Global keyboard shortcuts: '/' focuses search, 'E' toggles Explode, 'G' toggles Pinball Arcade, 'Escape' closes panels
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inField =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');

      if (e.key === '/' && !inField) {
        e.preventDefault();
        setPanelCollapsed(false);
        window.setTimeout(() => searchInputRef.current?.focus(), 20);
      } else if (
        (e.key === 'e' || e.key === 'E') &&
        !inField &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !arcadeMode &&
        nodes.length > 0
      ) {
        e.preventDefault();
        setLayoutMode((prev) => (prev === 'EXPLODE_RADIAL' ? 'FREE_FORCE' : 'EXPLODE_RADIAL'));
      } else if (
        (e.key === 'g' || e.key === 'G') &&
        !inField &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        nodes.length > 0
      ) {
        e.preventDefault();
        setArcadeMode((prev) => {
          const next = !prev;
          if (next) setQaOpen(false);
          return next;
        });
      } else if (e.key === 'Escape' && !inField) {
        if (settingsOpen) {
          setSettingsOpen(false);
        } else if (qaOpen) {
          setQaOpen(false);
        } else if (arcadeMode) {
          setArcadeMode(false);
        } else if (selectedNodeId) {
          setSelectedNodeId(null);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settingsOpen, qaOpen, arcadeMode, selectedNodeId, nodes.length]);

  // Auto-clear transient scanStatus banner
  useEffect(() => {
    if (!scanStatus || scanning) return;
    const timer = window.setTimeout(() => setScanStatus(null), 5000);
    return () => window.clearTimeout(timer);
  }, [scanStatus, scanning]);

  // Extract sorted list of relative folders (including parent folders) for Folder Scope dropdown
  const availableFolders = useMemo(() => {
    const set = new Set<string>();
    for (const n of nodes) {
      if (!n.folderPath) continue;
      const parts = n.folderPath.split('/').filter(Boolean);
      let acc = '';
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        set.add(acc);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [nodes]);

  // 1. Folder-scoped active (non-trashed) nodes
  const scopedNodes = useMemo(() => {
    const active = nodes.filter((n) => !n.trashed);
    if (!folderScope) return active;
    return active.filter(
      (n) => n.folderPath === folderScope || n.folderPath.startsWith(`${folderScope}/`)
    );
  }, [nodes, folderScope]);

  // Quarantined trashed nodes (safe non-destructive staging)
  const trashedNodes = useMemo(() => nodes.filter((n) => Boolean(n.trashed)), [nodes]);

  // Domain counts within current folder scope
  const domainCounts = useMemo(() => {
    const counts: Record<DomainLayer, number> = {
      FILES_ASSETS: 0,
      KNOWLEDGE: 0,
      TASKS_PROJECTS: 0,
      TOOLS_SYSTEMS: 0,
      ARCHIVE_BACKUP: 0,
    };
    for (const n of scopedNodes) {
      counts[n.domainLayer]++;
    }
    return counts;
  }, [scopedNodes]);

  // Top 10 tags with frequency counts within current folder scope
  const topTags = useMemo(() => {
    const freq = new Map<string, number>();
    for (const n of scopedNodes) {
      for (const tag of n.tags) {
        freq.set(tag, (freq.get(tag) || 0) + 1);
      }
    }
    return Array.from(freq.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, 10);
  }, [scopedNodes]);

  // 2. Facet filters (Domain, PARA, GTD, Selected Tag)
  const facetNodes = useMemo(() => {
    return scopedNodes.filter((n) => {
      if (!activeDomains.has(n.domainLayer)) return false;
      if (!activePara.has(n.paraStatus)) return false;
      if (gtdFilter !== 'ALL' && n.gtdState !== gtdFilter) return false;
      if (selectedTagFilter && !n.tags.includes(selectedTagFilter)) return false;
      return true;
    });
  }, [scopedNodes, activeDomains, activePara, gtdFilter, selectedTagFilter]);

  // 3. Build graph edges among facet-filtered nodes (also powers 1-hop search expansion)
  const facetEdges = useMemo(
    () => buildGraphEdges(facetNodes, manualLinks, showTagEdges, semanticRelationships),
    [facetNodes, manualLinks, showTagEdges, semanticRelationships]
  );

  // 4. Search Filter with optional 1-Hop Context Spotlight
  const { filteredNodesBeforeOrphans, rawFilteredEdges, searchMatchedIds } = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) {
      return {
        filteredNodesBeforeOrphans: facetNodes,
        rawFilteredEdges: facetEdges,
        searchMatchedIds: null as Set<string> | null,
      };
    }

    const directMatchIds = new Set<string>();
    for (const n of facetNodes) {
      const hay = [
        n.name,
        n.relativePath,
        n.johnnyDecimal || '',
        n.projectRef || '',
        n.tags.map((t) => `#${t}`).join(' '),
        n.excerpt || '',
      ]
        .join(' ')
        .toLowerCase();
      if (hay.includes(q)) {
        directMatchIds.add(n.id);
      }
    }

    const keptIds = new Set<string>(directMatchIds);
    if (searchIncludeNeighbors && directMatchIds.size > 0) {
      for (const e of facetEdges) {
        if (directMatchIds.has(e.source)) keptIds.add(e.target);
        if (directMatchIds.has(e.target)) keptIds.add(e.source);
      }
    }

    const keptNodes = facetNodes.filter((n) => keptIds.has(n.id));
    const keptEdges = facetEdges.filter((e) => keptIds.has(e.source) && keptIds.has(e.target));

    return {
      filteredNodesBeforeOrphans: keptNodes,
      rawFilteredEdges: keptEdges,
      searchMatchedIds: searchIncludeNeighbors && directMatchIds.size > 0 ? directMatchIds : null,
    };
  }, [facetNodes, facetEdges, searchQuery, searchIncludeNeighbors]);

  // 5. Optional Hide Orphans pass
  const { visibleNodes, visibleEdges } = useMemo(() => {
    if (!hideOrphans) {
      return { visibleNodes: filteredNodesBeforeOrphans, visibleEdges: rawFilteredEdges };
    }
    const connectedIds = new Set<string>();
    for (const e of rawFilteredEdges) {
      connectedIds.add(e.source);
      connectedIds.add(e.target);
    }
    const kept = filteredNodesBeforeOrphans.filter((n) => connectedIds.has(n.id));
    const keptSet = new Set(kept.map((n) => n.id));
    const keptEdges = rawFilteredEdges.filter(
      (e) => keptSet.has(e.source) && keptSet.has(e.target)
    );
    return { visibleNodes: kept, visibleEdges: keptEdges };
  }, [hideOrphans, filteredNodesBeforeOrphans, rawFilteredEdges]);

  // Full edges for inspector neighbor view (regardless of hideOrphans)
  const fullEdges = useMemo(
    () => buildGraphEdges(scopedNodes, manualLinks, showTagEdges, semanticRelationships),
    [scopedNodes, manualLinks, showTagEdges, semanticRelationships]
  );

  // Orphan node IDs within current scope (degree 0 in fullEdges)
  const orphanIds = useMemo(() => {
    const connected = new Set<string>();
    for (const e of fullEdges) {
      connected.add(e.source);
      connected.add(e.target);
    }
    const orphans = new Set<string>();
    for (const n of scopedNodes) {
      if (!connected.has(n.id)) orphans.add(n.id);
    }
    return orphans;
  }, [scopedNodes, fullEdges]);

  // Queue of low-confidence files (< 0.65) in current scope (excludes trashed via scopedNodes)
  const clarificationQueue = useMemo(
    () => scopedNodes.filter((n) => !n.trashed && n.confidence < 0.65 && !n.locked),
    [scopedNodes]
  );

  const selectedNode = useMemo(
    () => nodes.find((n) => n.id === selectedNodeId && !n.trashed) || null,
    [nodes, selectedNodeId]
  );

  const hasPinnedNodes = useMemo(() => nodes.some((n) => n.pinned), [nodes]);

  // Handlers
  const buildPreservedNodeMap = useCallback(() => {
    const map = new Map<string, FileNode>();
    nodes.forEach((n) => {
      if (n.locked || n.userModified || n.verified) {
        map.set(makeNodeKey(n.rootName, n.relativePath), n);
      }
    });
    return map;
  }, [nodes]);

  const buildWorkspaceSnapshotForCommit = useCallback(
    (
      targetWorkspaceName: string,
      committedNodes: FileNode[],
      session?: ScanSession,
      workspaceStateOverride?: WorkspaceLifecycleState
    ): WorkspacePersistedState => {
      const sameWorkspace = targetWorkspaceName === workspaceName;
      const baseSessions = sameWorkspace ? (evolutionEnvelopeRef.current.scanSessions ?? scanSessions) : [];
      const mergedSessions = session
        ? [...baseSessions.filter((s) => s.id !== session.id), session].slice(-20)
        : baseSessions;

      return {
        ...(sameWorkspace ? evolutionEnvelopeRef.current : {}),
        version: WORKSPACE_SCHEMA_VERSION,
        schemaVersion: Math.max(
          WORKSPACE_SCHEMA_VERSION,
          evolutionEnvelopeRef.current.schemaVersion ?? WORKSPACE_SCHEMA_VERSION
        ),
        workspaceName: targetWorkspaceName,
        workspaceState:
          workspaceStateOverride ??
          (committedNodes.length > 0 ? 'READY' : 'MOUNTED'),
        nodes: committedNodes,
        manualLinks: sameWorkspace ? manualLinks : [],
        relationships: sameWorkspace ? semanticRelationships : [],
        reviewTasks: sameWorkspace ? activeReviewTasks : [],
        operationPlans: sameWorkspace ? operationPlans : [],
        operationJournal: sameWorkspace ? operationJournal : [],
        organizationConfig,
        scanSessions: mergedSessions,
        folderRules,
        globalTags,
        theme,
        ollama,
        updatedAt: Date.now(),
      };
    },
    [
      workspaceName,
      scanSessions,
      manualLinks,
      semanticRelationships,
      activeReviewTasks,
      operationPlans,
      operationJournal,
      organizationConfig,
      folderRules,
      globalTags,
      theme,
      ollama,
    ]
  );

  const applyScanResult = useCallback(
    (result: ScanResult) => {
      sessionFileAccessRef.current = result.fileAccessors;

      if (result.directoryHandle) {
        setSavedDirHandle(result.directoryHandle);
        void saveDirectoryHandle(result.rootName, result.directoryHandle);
      } else if (result.rootName !== workspaceName) {
        setSavedDirHandle(null);
      }

      const newNodeIds = new Set(result.nodes.map((n) => n.id));
      const remappedCount = Object.keys(result.idRemap).length;
      const isIncompleteScan =
        result.session?.state === 'PAUSED' || result.session?.state === 'CANCELLED';

      // Preserve scan session history and audit events cleanly across scans
      const prevSessions =
        result.rootName === workspaceName ? (evolutionEnvelopeRef.current.scanSessions ?? []) : [];
      const prevAudit =
        result.rootName === workspaceName ? (evolutionEnvelopeRef.current.auditLog ?? []) : [];

      if (result.rootName !== workspaceName) {
        evolutionEnvelopeRef.current = {};
        setManualLinks([]);
        setRelationships([]);
        setReviewTasks([]);
        setOperationPlans([]);
        setSelectedNodeId(null);
      } else if (!isIncompleteScan) {
        setManualLinks((prev) => {
          const seen = new Set<string>();
          const remapped: ManualLink[] = [];
          for (const link of prev) {
            const sourceId = result.idRemap[link.sourceId] || link.sourceId;
            const targetId = result.idRemap[link.targetId] || link.targetId;
            if (sourceId === targetId) continue;
            if (!newNodeIds.has(sourceId) || !newNodeIds.has(targetId)) continue;
            const dedupKey = `${sourceId}|${targetId}|${link.relation}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            remapped.push({ ...link, sourceId, targetId });
          }
          return remapped;
        });

        setRelationships((prev) => remapSemanticRelationships(prev, result.idRemap, newNodeIds));

        setSelectedNodeId((prev) => {
          if (!prev) return null;
          const mapped = result.idRemap[prev] || prev;
          return newNodeIds.has(mapped) ? mapped : null;
        });
      }

      const incomingSessions = result.session
        ? [...prevSessions.filter((s) => s.id !== result.session!.id), result.session].slice(-20)
        : prevSessions;
      const incomingAudit: AuditEvent[] = result.auditEvents ?? [];
      const mergedAudit = appendAuditEvents(prevAudit, incomingAudit);
      evolutionEnvelopeRef.current = {
        ...evolutionEnvelopeRef.current,
        scanSessions: incomingSessions,
        auditLog: mergedAudit,
      };
      setScanSessions(incomingSessions);
      setAuditLog(mergedAudit);
      if (!isIncompleteScan) {
        advanceWorkspaceState(
          result.nodes.length > 0 ? 'READY' : 'MOUNTED',
          `Scan session completed for "${result.rootName}" (${result.nodes.length} files).`
        );
      }

      setWorkspaceName(result.rootName);
      setNodes(result.nodes);
      setFolderScope('');
      setSelectedTagFilter(null);
      setPendingSidecar(result.sidecarBackup ?? null);

      if (!isIncompleteScan) {
        const moveNotice =
          remappedCount > 0 ? ` Preserved ${remappedCount} moved/renamed file(s).` : '';
        const sidecarNotice = result.sidecarBackup
          ? ` Found ${SIDECAR_FILENAME} sidecar backup.`
          : '';
        const capNotice = result.capped
          ? ` Safety cap reached (${MAX_SCAN_FILES.toLocaleString()} files max) — scan a subfolder for full coverage.`
          : '';
        setScanStatus(
          `Scanned ${result.nodes.length} files from "${result.rootName}" (${result.skippedCount} ignored).${moveNotice}${sidecarNotice}${capNotice}`
        );
      }
    },
    [workspaceName, advanceWorkspaceState]
  );

  const openPlansModal = useCallback(() => {
    setSettingsTab('plans');
    setSettingsOpen(true);
  }, []);

  const orchestrator = useWorkspaceOrchestrator({
    workspaceName,
    nodes,
    manualLinks,
    semanticRelationships,
    operationPlans,
    operationJournal,
    organizationConfig,
    folderRules,
    savedDirHandle,
    setWorkspaceName,
    setSavedVaults,
    setNodes,
    setManualLinks,
    setRelationships,
    setOperationPlans,
    setOperationJournal,
    setScanSessions,
    setSelectedNodeId,
    setScanning,
    setScanStatus,
    recordAuditEvents,
    advanceWorkspaceState,
    buildPreservedNodeMap,
    buildWorkspaceSnapshotForCommit,
    applyScanResult,
    openPlansModal,
  });

  inspectRecoveryRef.current = orchestrator.inspectRecoveryState;

  const handleScanDirectory = useCallback(async () => {
    const prevState = workspaceStateRef.current;
    const control = orchestrator.createScanControlSignal();
    advanceWorkspaceState('SCANNING', 'Starting directory scan.', 'HUMAN');
    setScanning(true);
    setScanStatus('Opening folder picker...');
    const preservedMap = buildPreservedNodeMap();

    try {
      const result = await scanWithDirectoryPicker(
        folderRules,
        preservedMap,
        (count) => {
          setScanStatus(`Scanning ${count.toLocaleString()} files...`);
        },
        {
          controller: control,
          ignoreFolders: [organizationConfig.trashFolder],
          onCheckpoint: orchestrator.handleCheckpointEmitted,
        }
      );
      if (result.session?.state === 'CANCELLED') {
        if (result.nodes.length > 0) {
          applyScanResult(result);
          await orchestrator.finalizeScanPersistence(result);
          advanceWorkspaceState('READY', 'Directory scan cancelled — committed files preserved.', 'HUMAN');
          setScanStatus(
            `Scan cancelled cleanly — ${result.nodes.length.toLocaleString()} committed file(s) preserved.`
          );
        } else {
          await orchestrator.finalizeScanPersistence(result);
          advanceWorkspaceState(prevState, 'Directory scan cancelled by user.', 'HUMAN');
          setScanStatus('Scan cancelled cleanly — existing workspace preserved.');
        }
        setScanning(false);
        return;
      }
      applyScanResult(result);
      await orchestrator.finalizeScanPersistence(result);
      setScanning(false);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      // User cancelled native picker — restore previous workspace state cleanly without corrupting data
      if (name === 'AbortError') {
        advanceWorkspaceState(prevState, 'Directory picker cancelled by user.', 'HUMAN');
        setScanStatus(null);
        setScanning(false);
        return;
      }
      // Mandatory Sandbox Fallback (SecurityError inside iframe or unsupported browser)
      advanceWorkspaceState(prevState, 'Falling back to browser directory selector.');
      setScanStatus('Using sandbox folder selector...');
      setScanning(false);
      fallbackFolderInputRef.current?.click();
    } finally {
      orchestrator.clearScanControlSignal();
    }
  }, [
    advanceWorkspaceState,
    applyScanResult,
    buildPreservedNodeMap,
    folderRules,
    organizationConfig.trashFolder,
    orchestrator,
  ]);

  const handleResyncDirectory = useCallback(async () => {
    if (!savedDirHandle) return;
    const prevState = workspaceStateRef.current;
    const control = orchestrator.createScanControlSignal();
    advanceWorkspaceState('SCANNING', `Re-syncing "${savedDirHandle.name}".`, 'HUMAN');
    setScanning(true);
    setScanStatus(`Re-syncing "${savedDirHandle.name}"...`);
    const preservedMap = buildPreservedNodeMap();

    try {
      const result = await rescanFromDirectoryHandle(
        savedDirHandle,
        folderRules,
        preservedMap,
        (count) => {
          setScanStatus(`Re-syncing ${count.toLocaleString()} files...`);
        },
        {
          controller: control,
          existingNodes: nodes,
          ignoreFolders: [organizationConfig.trashFolder],
          onCheckpoint: orchestrator.handleCheckpointEmitted,
        }
      );
      if (result.session?.state === 'CANCELLED') {
        applyScanResult(result);
        await orchestrator.finalizeScanPersistence(result);
        advanceWorkspaceState(
          result.nodes.length > 0 ? 'READY' : prevState,
          'Directory re-sync cancelled by user — committed results preserved.',
          'HUMAN'
        );
        setScanStatus(
          `Re-sync cancelled cleanly — ${result.nodes.length.toLocaleString()} file(s) preserved.`
        );
        return;
      }
      applyScanResult(result);
      await orchestrator.finalizeScanPersistence(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Folder re-sync failed.';
      advanceWorkspaceState(prevState, `Re-sync aborted safely: ${msg}`);
      setScanStatus(msg);
    } finally {
      orchestrator.clearScanControlSignal();
      setScanning(false);
    }
  }, [
    advanceWorkspaceState,
    applyScanResult,
    buildPreservedNodeMap,
    folderRules,
    nodes,
    organizationConfig.trashFolder,
    savedDirHandle,
    orchestrator,
  ]);

  const handleFallbackFolderChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) {
      setScanStatus(null);
      return;
    }
    const prevState = workspaceStateRef.current;
    advanceWorkspaceState('SCANNING', 'Indexing directory from fallback file selector.', 'HUMAN');
    setScanning(true);
    setScanStatus(`Reading ${fileList.length} selected files...`);
    const preservedMap = buildPreservedNodeMap();

    try {
      const result = await scanFromFileList(fileList, folderRules, preservedMap, (count) => {
        setScanStatus(`Indexed ${count} files...`);
      });
      applyScanResult(result);
    } catch {
      advanceWorkspaceState(prevState, 'Fallback directory read failed; existing vault preserved.');
      setScanStatus('Failed to read selected directory.');
    } finally {
      setScanning(false);
      e.target.value = '';
    }
  };

  const handleSwitchVault = useCallback(async (targetVaultName: string) => {
    if (!targetVaultName || targetVaultName === UNMOUNTED_WORKSPACE) return;
    const [saved, dirHandle, savedCheckpoint, savedJournal] = await Promise.all([
      loadWorkspaceState(targetVaultName),
      loadDirectoryHandle<FsHandleLike>(targetVaultName),
      loadScanCheckpoint(targetVaultName),
      loadOperationJournal(targetVaultName),
    ]);
    if (!saved) {
      setScanStatus(`Saved vault "${targetVaultName}" could not be loaded.`);
      return;
    }
    const mergedJournal =
      savedJournal.length > 0 ? savedJournal : (saved.operationJournal ?? []);
    const nextOrgConfig = saved.organizationConfig ?? DEFAULT_ORGANIZATION_CONFIG;
    sessionFileAccessRef.current.clear();
    evolutionEnvelopeRef.current = {
      schemaVersion: saved.schemaVersion,
      workspaceState: saved.workspaceState,
      relationships: saved.relationships,
      scanSessions: saved.scanSessions,
      reviewTasks: saved.reviewTasks,
      operationPlans: saved.operationPlans,
      operationJournal: mergedJournal,
      organizationConfig: nextOrgConfig,
      auditLog: saved.auditLog,
      preservedUnknownFields: saved.preservedUnknownFields,
    };
    await setActiveVaultName(saved.workspaceName);
    setWorkspaceName(saved.workspaceName);
    setNodes(assignDynamicSuggestedJd(saved.nodes));
    setManualLinks(saved.manualLinks);
    setRelationships(saved.relationships ?? []);
    setReviewTasks(saved.reviewTasks ?? []);
    setOperationPlans(saved.operationPlans ?? []);
    setOperationJournal(mergedJournal);
    setOrganizationConfig(nextOrgConfig);
    setScanSessions(saved.scanSessions ?? []);
    setAuditLog(saved.auditLog ?? []);
    setFolderRules(saved.folderRules);
    setGlobalTags(saved.globalTags);
    setOllama(saved.ollama);
    setSavedDirHandle(dirHandle);
    setPendingSidecar(null);
    setFolderScope('');
    setSearchQuery('');
    setGtdFilter('ALL');
    setSelectedTagFilter(null);
    setSelectedNodeId(null);
    setArcadeMode(false);
    inspectRecoveryRef.current?.(
      saved.workspaceName,
      saved.scanSessions ?? [],
      savedCheckpoint ?? saved.activeScanCheckpoint ?? null,
      saved.operationPlans ?? [],
      mergedJournal,
      saved.nodes
    );
    setScanStatus(`Mounted saved vault "${saved.workspaceName}" (${saved.nodes.length} files).`);
  }, []);

  const handleDeleteVault = useCallback(
    async (targetVaultName: string) => {
      const nextRegistry = await deleteVault(targetVaultName);
      setSavedVaults(nextRegistry);
      if (targetVaultName === workspaceName) {
        sessionFileAccessRef.current.clear();
        evolutionEnvelopeRef.current = {};
        setSavedDirHandle(null);
        setPendingSidecar(null);
        setWorkspaceName(UNMOUNTED_WORKSPACE);
        setNodes([]);
        setManualLinks([]);
        setRelationships([]);
        setReviewTasks([]);
        setOperationPlans([]);
        setOperationJournal([]);
        setOrganizationConfig(DEFAULT_ORGANIZATION_CONFIG);
        setScanSessions([]);
        setAuditLog([]);
        setFolderRules([]);
        setGlobalTags(DEFAULT_GLOBAL_TAGS);
        setFolderScope('');
        setSearchQuery('');
        setGtdFilter('ALL');
        setSelectedTagFilter(null);
        setSelectedNodeId(null);
        setArcadeMode(false);
        setQaOpen(false);
        orchestrator.setRecoverableScan(null);
        orchestrator.setInterruptedOps(null);
        setScanStatus(`Deleted saved vault "${targetVaultName}".`);
      } else {
        setScanStatus(`Removed saved vault "${targetVaultName}" from local memory.`);
      }
    },
    [workspaceName, orchestrator]
  );

  const handleSaveSidecar = useCallback(async () => {
    if (!savedDirHandle || workspaceName === UNMOUNTED_WORKSPACE || nodes.length === 0) return;
    setSavingSidecar(true);
    try {
      const payload: WorkspacePersistedState = {
        ...evolutionEnvelopeRef.current,
        version: WORKSPACE_SCHEMA_VERSION,
        schemaVersion: Math.max(
          WORKSPACE_SCHEMA_VERSION,
          evolutionEnvelopeRef.current.schemaVersion ?? WORKSPACE_SCHEMA_VERSION
        ),
        workspaceName,
        nodes,
        manualLinks,
        folderRules,
        globalTags,
        theme,
        ollama,
        updatedAt: Date.now(),
      };
      await writeSidecarBackupToDirectory(savedDirHandle, payload);
      setScanStatus(`Saved ${SIDECAR_FILENAME} directly inside "${savedDirHandle.name}".`);
    } catch (err) {
      setScanStatus(err instanceof Error ? err.message : `Failed to write ${SIDECAR_FILENAME}.`);
    } finally {
      setSavingSidecar(false);
    }
  }, [savedDirHandle, workspaceName, nodes, manualLinks, folderRules, globalTags, theme, ollama]);

  const handleApplySidecar = useCallback(() => {
    if (!pendingSidecar) return;

    const sidecarByPath = new Map<string, FileNode>();
    const sidecarByFp = new Map<string, FileNode>();
    for (const sNode of pendingSidecar.nodes) {
      sidecarByPath.set(sNode.relativePath, sNode);
      if (sNode.fingerprint && sNode.sizeBytes > 0) {
        sidecarByFp.set(sNode.fingerprint, sNode);
      }
    }

    let restoredCount = 0;
    const idMap: Record<string, string> = {};
    const nextNodes = nodes.map((node) => {
      const match =
        sidecarByPath.get(node.relativePath) ||
        (node.fingerprint ? sidecarByFp.get(node.fingerprint) : undefined);
      if (!match) return node;
      restoredCount++;
      if (match.id !== node.id) {
        idMap[match.id] = node.id;
      }
      return {
        ...node,
        domainLayer: match.domainLayer,
        paraStatus: match.paraStatus,
        johnnyDecimal: match.johnnyDecimal,
        suggestedJd: match.suggestedJd ?? node.suggestedJd,
        gtdState: match.gtdState,
        damMeta: match.damMeta
          ? { ...match.damMeta, sizeBytes: node.sizeBytes }
          : node.damMeta,
        tags: match.tags,
        confidence: match.confidence,
        confidenceReason: match.confidenceReason,
        locked: match.locked,
        pinned: match.pinned,
        fx: match.fx,
        fy: match.fy,
        userModified: match.userModified,
        trashed: match.trashed,
        verified: match.verified ?? node.verified,
        processingState: match.processingState ?? node.processingState,
        classificationHistory: match.classificationHistory ?? node.classificationHistory,
      };
    });

    const activeIds = new Set(nextNodes.map((n) => n.id));
    const mergedLinks: ManualLink[] = [];
    const seenLinks = new Set<string>();
    for (const link of [...manualLinks, ...pendingSidecar.manualLinks]) {
      const sourceId = idMap[link.sourceId] || link.sourceId;
      const targetId = idMap[link.targetId] || link.targetId;
      if (sourceId === targetId) continue;
      if (!activeIds.has(sourceId) || !activeIds.has(targetId)) continue;
      const key = `${sourceId}|${targetId}|${link.relation}`;
      if (seenLinks.has(key)) continue;
      seenLinks.add(key);
      mergedLinks.push({ ...link, sourceId, targetId });
    }

    setNodes(assignDynamicSuggestedJd(nextNodes));
    setManualLinks(mergedLinks);
    if (pendingSidecar.relationships && pendingSidecar.relationships.length > 0) {
      setRelationships((prev) => [
        ...prev,
        ...remapSemanticRelationships(pendingSidecar.relationships ?? [], idMap, activeIds),
      ]);
    }
    if (pendingSidecar.folderRules.length > 0) {
      setFolderRules(pendingSidecar.folderRules);
    }
    setGlobalTags(Array.from(new Set([...globalTags, ...pendingSidecar.globalTags])));
    setPendingSidecar(null);
    setScanStatus(
      `Restored ${SIDECAR_FILENAME} sidecar metadata onto ${restoredCount} file(s) and ${mergedLinks.length} manual link(s).`
    );
  }, [pendingSidecar, nodes, manualLinks, globalTags]);

  const handleToggleDomain = useCallback((d: DomainLayer) => {
    setActiveDomains((prev) => {
      const next = new Set(prev);
      if (next.has(d)) {
        if (next.size > 1) next.delete(d);
      } else {
        next.add(d);
      }
      return next;
    });
  }, []);

  const handleTogglePara = useCallback((p: ParaStatus) => {
    setActivePara((prev) => {
      const next = new Set(prev);
      if (next.has(p)) {
        if (next.size > 1) next.delete(p);
      } else {
        next.add(p);
      }
      return next;
    });
  }, []);

  const handleToggleTagFilter = useCallback((tag: string) => {
    setSelectedTagFilter((prev) => (prev === tag ? null : tag));
  }, []);

  const handleUpdateNode = useCallback((id: string, patch: Partial<FileNode>) => {
    const newAuditEvents: AuditEvent[] = [];
    setNodes((prev) =>
      prev.map((n) => {
        if (n.id !== id) return n;
        const result = recordHumanClassificationDecision(n, patch, {
          reason: patch.confidenceReason,
        });
        newAuditEvents.push(result.auditEvent);
        return result.node;
      })
    );
    if (newAuditEvents.length > 0) {
      evolutionEnvelopeRef.current = {
        ...evolutionEnvelopeRef.current,
        auditLog: appendAuditEvents(evolutionEnvelopeRef.current.auditLog, newAuditEvents),
      };
    }
  }, []);

  const handleApplyArcadePatch = useCallback(
    (id: string, patch: Partial<FileNode>, exactSnapshot?: boolean) => {
      setNodes((prev) =>
        prev.map((n) =>
          n.id === id
            ? exactSnapshot
              ? { ...n, ...patch }
              : { ...n, ...patch, userModified: true }
            : n
        )
      );
    },
    []
  );

  const handleRestoreNode = useCallback((id: string) => {
    setNodes((prev) =>
      prev.map((n) => (n.id === id ? { ...n, trashed: false, userModified: true } : n))
    );
  }, []);

  const handleRestoreAllTrashed = useCallback(() => {
    setNodes((prev) =>
      prev.map((n) => (n.trashed ? { ...n, trashed: false, userModified: true } : n))
    );
  }, []);

  const handleToggleArcadeMode = useCallback(() => {
    setArcadeMode((prev) => {
      const next = !prev;
      if (next) setQaOpen(false);
      return next;
    });
  }, []);

  const handlePinNode = useCallback((id: string, pinned: boolean, fx?: number, fy?: number) => {
    setNodes((prev) =>
      prev.map((n) =>
        n.id === id
          ? {
              ...n,
              pinned,
              fx: pinned ? fx : undefined,
              fy: pinned ? fy : undefined,
              userModified: true,
            }
          : n
      )
    );
  }, []);

  const handleUnpinAll = useCallback(() => {
    setNodes((prev) =>
      prev.map((n) => (n.pinned ? { ...n, pinned: false, fx: undefined, fy: undefined } : n))
    );
  }, []);

  const handleAddGlobalTag = useCallback((tag: string) => {
    setGlobalTags((prev) => (prev.includes(tag) ? prev : [...prev, tag]));
  }, []);

  const handleAddManualLink = useCallback(
    (sourceId: string, targetId: string, relation: ManualLinkType) => {
      const newLink: ManualLink = {
        id: `ml-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        sourceId,
        targetId,
        relation,
        createdAt: Date.now(),
      };
      setManualLinks((prev) => [...prev, newLink]);
    },
    []
  );

  const handleDeleteManualLink = useCallback((linkId: string) => {
    setManualLinks((prev) => prev.filter((l) => l.id !== linkId));
  }, []);

  const handleFocusNode = useCallback((id: string) => {
    setSelectedNodeId(id);
    setFocusRequest({ id, nonce: Date.now() });
  }, []);

  const handleResolveClarification = useCallback(
    (
      targetNode: FileNode,
      option: ClarificationOption,
      selectedTags: string[],
      rememberFolderRule: boolean,
      extPattern: string
    ) => {
      const mergedTags = Array.from(new Set([...targetNode.tags, ...selectedTags]));
      mergedTags.forEach((t) => handleAddGlobalTag(t));

      let newRule: FolderRule | null = null;
      if (rememberFolderRule) {
        newRule = {
          id: `rule-${Date.now()}`,
          folderPath: targetNode.folderPath,
          extPattern,
          domainLayer: option.domainLayer,
          paraStatus: option.paraStatus,
          gtdState: option.gtdState,
          assetRole: option.assetRole,
          tags: selectedTags,
          createdAt: Date.now(),
        };
        setFolderRules((prev) => [
          ...prev.filter(
            (r) => !(r.folderPath === newRule!.folderPath && r.extPattern === newRule!.extPattern)
          ),
          newRule!,
        ]);
      }

      let siblingUpdates = 0;
      const newAuditEvents: AuditEvent[] = [];
      setNodes((prev) =>
        prev.map((n) => {
          if (n.id === targetNode.id) {
            const recorded = recordHumanClassificationDecision(
              n,
              {
                domainLayer: option.domainLayer,
                paraStatus: option.paraStatus,
                gtdState: option.gtdState,
                damMeta: n.damMeta
                  ? {
                      ...n.damMeta,
                      assetRole: option.assetRole || n.damMeta.assetRole,
                    }
                  : undefined,
                tags: mergedTags,
                confidence: 1.0,
                locked: true,
                verified: true,
              },
              {
                verified: true,
                reason: 'Verified by user Q&A',
              }
            );
            newAuditEvents.push(recorded.auditEvent);
            return recorded.node;
          }

          // Apply learned folder rule immediately to unlocked, unverified sibling files
          if (
            newRule &&
            !n.locked &&
            !n.verified &&
            matchFolderRule(n.folderPath, n.ext, [newRule])
          ) {
            siblingUpdates++;
            const ruleDecision = buildFolderRuleDecision(n, newRule);
            return {
              ...n,
              domainLayer: newRule.domainLayer,
              paraStatus: newRule.paraStatus,
              gtdState: newRule.gtdState,
              damMeta:
                n.damMeta && DAM_EXTENSIONS.has(n.ext)
                  ? {
                      ...n.damMeta,
                      assetRole: newRule.assetRole || n.damMeta.assetRole,
                    }
                  : n.damMeta,
              tags: Array.from(new Set([...n.tags, ...newRule.tags])),
              confidence: 0.94,
              confidenceReason: ruleDecision.reason,
              processingState: 'CLASSIFIED' as FileProcessingState,
              classificationHistory: appendClassificationHistory(n.classificationHistory, [
                ruleDecision,
              ]),
            };
          }

          return n;
        })
      );

      if (newAuditEvents.length > 0) {
        evolutionEnvelopeRef.current = {
          ...evolutionEnvelopeRef.current,
          auditLog: appendAuditEvents(evolutionEnvelopeRef.current.auditLog, newAuditEvents),
        };
      }

      if (newRule) {
        setScanStatus(
          siblingUpdates > 0
            ? `Saved folder rule & auto-classified ${siblingUpdates} sibling file${siblingUpdates > 1 ? 's' : ''}.`
            : `Saved folder rule for /${targetNode.folderPath || 'root'}.`
        );
      }
    },
    [handleAddGlobalTag]
  );

  const handleApplyOllama = useCallback(
    (
      targetNode: FileNode,
      result: {
        domainLayer: FileNode['domainLayer'];
        paraStatus: FileNode['paraStatus'];
        gtdState: FileNode['gtdState'];
        tags: string[];
        reason?: string;
        confidence?: number;
      }
    ) => {
      let blockedByLock = false;
      const newAuditEvents: AuditEvent[] = [];

      setNodes((prev) =>
        prev.map((n) => {
          if (n.id !== targetNode.id) return n;
          const applied = applyAiClassificationProposal(n, {
            ...result,
            model: ollama.model,
          });
          blockedByLock = applied.blockedByHumanLock;
          newAuditEvents.push(applied.auditEvent);
          if (applied.applied) {
            result.tags.forEach((t) => handleAddGlobalTag(t));
          }
          return applied.node;
        })
      );

      if (newAuditEvents.length > 0) {
        evolutionEnvelopeRef.current = {
          ...evolutionEnvelopeRef.current,
          auditLog: appendAuditEvents(evolutionEnvelopeRef.current.auditLog, newAuditEvents),
        };
      }

      setScanStatus(
        blockedByLock
          ? `Protected human-verified "${targetNode.name}" from AI overwrite (suggestion logged).`
          : `Suggested classification for "${targetNode.name}" via local Ollama (${ollama.model}).`
      );
    },
    [handleAddGlobalTag, ollama.model]
  );

  const handleExportJson = useCallback(() => {
    if (workspaceName === UNMOUNTED_WORKSPACE || nodes.length === 0) return;
    const payload: WorkspacePersistedState = {
      ...evolutionEnvelopeRef.current,
      version: WORKSPACE_SCHEMA_VERSION,
      schemaVersion: Math.max(
        WORKSPACE_SCHEMA_VERSION,
        evolutionEnvelopeRef.current.schemaVersion ?? WORKSPACE_SCHEMA_VERSION
      ),
      workspaceName,
      nodes,
      manualLinks,
      folderRules,
      globalTags,
      theme,
      ollama,
      updatedAt: Date.now(),
    };
    exportWorkspaceToJson(payload);
    setScanStatus('Exported workspace state to JSON.');
  }, [workspaceName, nodes, manualLinks, folderRules, globalTags, theme, ollama]);

  const handleImportJsonFile = useCallback(async (file: File) => {
    try {
      sessionFileAccessRef.current.clear();
      setSavedDirHandle(null);
      setPendingSidecar(null);
      const text = await file.text();
      const imported = parseImportedWorkspaceJson(text);
      const nextOrgConfig = imported.organizationConfig ?? DEFAULT_ORGANIZATION_CONFIG;
      const nextJournal = imported.operationJournal ?? [];
      evolutionEnvelopeRef.current = {
        schemaVersion: imported.schemaVersion,
        workspaceState: imported.workspaceState,
        relationships: imported.relationships,
        scanSessions: imported.scanSessions,
        reviewTasks: imported.reviewTasks,
        operationPlans: imported.operationPlans,
        operationJournal: nextJournal,
        organizationConfig: nextOrgConfig,
        auditLog: imported.auditLog,
        preservedUnknownFields: imported.preservedUnknownFields,
      };
      const dirHandle = await loadDirectoryHandle<FsHandleLike>(imported.workspaceName);
      setSavedDirHandle(dirHandle);
      setWorkspaceName(imported.workspaceName);
      setNodes(assignDynamicSuggestedJd(imported.nodes));
      setManualLinks(imported.manualLinks);
      setRelationships(imported.relationships ?? []);
      setReviewTasks(imported.reviewTasks ?? []);
      setOperationPlans(imported.operationPlans ?? []);
      setOperationJournal(nextJournal);
      setOrganizationConfig(nextOrgConfig);
      setScanSessions(imported.scanSessions ?? []);
      setAuditLog(imported.auditLog ?? []);
      setFolderRules(imported.folderRules);
      setGlobalTags(imported.globalTags);
      setTheme(imported.theme);
      setOllama(imported.ollama);
      setFolderScope('');
      setGtdFilter('ALL');
      setSelectedTagFilter(null);
      setSelectedNodeId(null);
      orchestrator.setRecoverableScan(null);
      orchestrator.setInterruptedOps(null);
      setScanStatus(`Imported ${imported.nodes.length} files from "${file.name}".`);
    } catch (err) {
      setScanStatus(err instanceof Error ? err.message : 'Invalid JSON file.');
    }
  }, [orchestrator]);

  const handleResetWorkspace = useCallback(async () => {
    sessionFileAccessRef.current.clear();
    workspaceStateRef.current = 'UNMOUNTED';
    evolutionEnvelopeRef.current = { workspaceState: 'UNMOUNTED' };
    setSavedDirHandle(null);
    setPendingSidecar(null);
    if (workspaceName !== UNMOUNTED_WORKSPACE) {
      await clearScanCheckpoint(workspaceName);
    }
    const nextRegistry = await clearWorkspaceState(
      workspaceName !== UNMOUNTED_WORKSPACE ? workspaceName : undefined
    );
    setSavedVaults(nextRegistry);
    setWorkspaceName(UNMOUNTED_WORKSPACE);
    setNodes([]);
    setRelationships([]);
    setReviewTasks([]);
    setOperationPlans([]);
    setOperationJournal([]);
    setOrganizationConfig(DEFAULT_ORGANIZATION_CONFIG);
    setScanSessions([]);
    setAuditLog([]);
    setManualLinks([]);
    setFolderRules([]);
    setGlobalTags(DEFAULT_GLOBAL_TAGS);
    setFolderScope('');
    setSearchQuery('');
    setGtdFilter('ALL');
    setSelectedTagFilter(null);
    setSelectedNodeId(null);
    setArcadeMode(false);
    setQaOpen(false);
    orchestrator.setRecoverableScan(null);
    orchestrator.setInterruptedOps(null);
    setScanStatus('Vault cleared. Mount a local directory to begin.');
  }, [workspaceName, orchestrator]);

  // Phase 5/6/7 Interactive Governance Handlers
  const handleAcceptRelationship = useCallback(
    (relationshipId: string) => {
      const target = semanticRelationships.find((r) => r.id === relationshipId);
      if (!target) return;
      const res = acceptRelationship(semanticRelationships, relationshipId);
      setRelationships(res.relationships);
      if (res.auditEvent) recordAuditEvents([res.auditEvent]);
      setScanStatus(`Accepted semantic relationship (${target.type}).`);
    },
    [semanticRelationships, recordAuditEvents]
  );

  const handleRejectRelationship = useCallback(
    (relationshipId: string) => {
      const target = semanticRelationships.find((r) => r.id === relationshipId);
      if (!target) return;
      const res = rejectRelationship(semanticRelationships, relationshipId);
      setRelationships(res.relationships);
      if (res.auditEvent) recordAuditEvents([res.auditEvent]);
      setScanStatus(`Rejected semantic relationship (${target.type}).`);
    },
    [semanticRelationships, recordAuditEvents]
  );

  const handleResolveReviewTask = useCallback(
    (taskId: string) => {
      const res = resolveReviewTask(activeReviewTasks, taskId, {
        detail: 'Resolved by human reviewer.',
      });
      setReviewTasks(res.tasks);
      if (res.auditEvent) recordAuditEvents([res.auditEvent]);
    },
    [activeReviewTasks, recordAuditEvents]
  );

  const handleDismissReviewTask = useCallback(
    (taskId: string) => {
      const res = dismissReviewTask(activeReviewTasks, taskId, {
        detail: 'Dismissed by human reviewer.',
      });
      setReviewTasks(res.tasks);
      if (res.auditEvent) recordAuditEvents([res.auditEvent]);
    },
    [activeReviewTasks, recordAuditEvents]
  );

  const handleGenerateSuggestedPlan = useCallback(() => {
    if (workspaceName === UNMOUNTED_WORKSPACE || nodes.length === 0) return;
    const draft = buildSuggestedOrganizationPlan(
      workspaceName,
      nodes,
      semanticRelationships,
      { title: `Suggested PARA Organization — ${workspaceName}` }
    );
    const validated = validateOperationPlan(draft.plan, nodes);
    setOperationPlans((prev) => [validated.plan, ...prev].slice(0, 20));
    recordAuditEvents([draft.auditEvent, ...validated.auditEvents]);
    setScanStatus(
      validated.plan.items.length === 0
        ? 'All classified files are already aligned with suggested target paths.'
        : `Generated dry-run plan (${validated.plan.items.length} ops, ${validated.conflictCount} conflicts).`
    );
  }, [workspaceName, nodes, semanticRelationships, recordAuditEvents]);

  const handleValidatePlan = useCallback(
    (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      const res = validateOperationPlan(target, nodes);
      setOperationPlans((prev) => prev.map((p) => (p.id === planId ? res.plan : p)));
      recordAuditEvents(res.auditEvents);
      setScanStatus(
        res.valid
          ? `Dry-run validated "${res.plan.title}" with 0 conflicts — ready for human approval.`
          : `Validation found ${res.conflictCount} conflict(s) in "${res.plan.title}".`
      );
    },
    [operationPlans, nodes, recordAuditEvents]
  );

  const handleApprovePlan = useCallback(
    (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      try {
        const res = approveOperationPlan(target, 'HUMAN');
        setOperationPlans((prev) => prev.map((p) => (p.id === planId ? res.plan : p)));
        if (res.auditEvent) recordAuditEvents([res.auditEvent]);
        setScanStatus(`Approved "${res.plan.title}". Export safe .ps1 script to execute locally.`);
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Plan could not be approved.');
      }
    },
    [operationPlans, recordAuditEvents]
  );

  const handleCancelPlan = useCallback(
    (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      try {
        const res = cancelOperationPlan(target, 'HUMAN');
        setOperationPlans((prev) => prev.map((p) => (p.id === planId ? res.plan : p)));
        if (res.auditEvent) recordAuditEvents([res.auditEvent]);
        setScanStatus(`Cancelled operation plan "${res.plan.title}".`);
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Plan could not be cancelled.');
      }
    },
    [operationPlans, recordAuditEvents]
  );

  const handleDownloadPlanScript = useCallback(
    (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      const script = generateSafeOperationPlanScript(target);
      const blob = new Blob(['\uFEFF', script], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const safeSlug = workspaceName.replace(/[^a-z0-9-_]+/gi, '-').toLowerCase() || 'vault';
      a.download = `braun-plan-${safeSlug}-${target.id.slice(-6)}.ps1`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setScanStatus(`Exported safe PowerShell script for "${target.title}".`);
    },
    [operationPlans, workspaceName]
  );

  const openReviewCount = useMemo(
    () => activeReviewTasks.filter((t) => t.status === 'OPEN').length,
    [activeReviewTasks]
  );

  const getSessionFile = useCallback(
    (relPath: string) => sessionFileAccessRef.current.get(relPath)?.() ?? null,
    []
  );

  const showZeroState = hydrated && nodes.length === 0 && !arcadeMode;
  const canSaveSidecar = Boolean(
    savedDirHandle && typeof savedDirHandle.getFileHandle === 'function'
  );
  const hasLiveWriteHandle = Boolean(
    savedDirHandle &&
      typeof savedDirHandle.getFileHandle === 'function' &&
      typeof savedDirHandle.getDirectoryHandle === 'function' &&
      typeof savedDirHandle.removeEntry === 'function'
  );

  return (
    <main className="relative w-screen h-screen overflow-hidden">
      {/* Hidden Sandbox Fallback Directory Input */}
      <input
        ref={fallbackFolderInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFallbackFolderChange}
        aria-hidden="true"
      />

      {/* Hidden Zero-State JSON Import Input */}
      <input
        ref={zeroStateImportRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) {
            void handleImportJsonFile(file);
            e.target.value = '';
          }
        }}
        aria-hidden="true"
      />

      {/* Full-Viewport HTML5 Canvas 2D Force-Directed Graph */}
      <GraphCanvas
        nodes={visibleNodes}
        edges={visibleEdges}
        layoutMode={layoutMode}
        theme={theme}
        selectedNodeId={selectedNodeId}
        focusRequestId={focusRequest}
        searchMatchedIds={searchMatchedIds}
        leftInset={panelCollapsed ? 0 : 348}
        rightInset={selectedNode ? 372 : 0}
        hasPinnedNodes={hasPinnedNodes}
        arcadeMode={arcadeMode}
        onSelectNode={setSelectedNodeId}
        onPinNode={handlePinNode}
        onUnpinAll={handleUnpinAll}
        onLayoutModeChange={setLayoutMode}
        onToggleArcadeMode={handleToggleArcadeMode}
      />

      {/* Centered Dieter Rams / CRT-80 Zero-State Hardware Mount Card */}
      {showZeroState && (
        <div
          className="fixed inset-0 z-20 flex items-center justify-center p-6 pointer-events-none"
          style={{ paddingLeft: panelCollapsed ? 24 : 364 }}
        >
          <section
            className="braun-panel pointer-events-auto w-full max-w-[440px] rounded-[4px] overflow-hidden"
            aria-label="Mount local directory"
          >
            <div className="px-5 py-4 border-b border-[var(--border-hairline)] flex items-center justify-between">
              <div>
                <div className="text-[13px] font-bold tracking-[0.06em] text-[var(--text-primary)]">
                  BRAUN // GRAPH-01
                </div>
                <div className="text-[11px] font-mono-tabular text-[var(--text-muted)] mt-0.5">
                  OFFLINE FILE KNOWLEDGE GRAPH · UNMOUNTED
                </div>
              </div>
              <span className="px-2 py-1 rounded-[2px] border border-[var(--border-hairline)] bg-[var(--bg-well)] text-[10px] font-mono-tabular text-[var(--text-secondary)]">
                LOCAL ONLY
              </span>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-[12px] text-[var(--text-secondary)] leading-relaxed">
                Select any local project folder to build a private, offline force-directed knowledge
                graph. Files stay strictly on your machine with read-only indexing and instant binary
                previews.
              </p>

              <div className="space-y-2">
                <button
                  type="button"
                  onClick={handleScanDirectory}
                  disabled={scanning}
                  className="braun-btn braun-btn-primary w-full h-10 px-4 text-[12px] tracking-[0.03em]"
                >
                  <FolderOpen className="w-4 h-4 shrink-0" />
                  <span>{scanning ? 'SCANNING DIRECTORY...' : 'MOUNT LOCAL DIRECTORY'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => zeroStateImportRef.current?.click()}
                  disabled={scanning}
                  className="braun-btn w-full h-9 px-4 text-[11px] tracking-[0.02em]"
                >
                  <Upload className="w-3.5 h-3.5 shrink-0" />
                  <span>IMPORT WORKSPACE JSON</span>
                </button>
              </div>

              {savedVaults.length > 0 && (
                <div className="pt-3 border-t border-[var(--border-hairline)] space-y-2">
                  <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span className="font-medium flex items-center gap-1.5">
                      <HardDrive className="w-3.5 h-3.5" />
                      Saved Vaults ({savedVaults.length})
                    </span>
                    <span className="font-mono-tabular text-[10px]">1-CLICK MOUNT</span>
                  </div>
                  <div className="space-y-1.5 max-h-[168px] overflow-y-auto braun-scroll">
                    {savedVaults.map((vault) => (
                      <button
                        key={vault.name}
                        type="button"
                        onClick={() => void handleSwitchVault(vault.name)}
                        className="w-full flex items-center justify-between gap-2 px-3 py-2 rounded-[3px] border border-[var(--border-hairline)] bg-[var(--bg-well)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-panel-elevated)] transition-colors text-left cursor-pointer"
                      >
                        <div className="min-w-0">
                          <div className="text-[11px] font-mono-tabular font-semibold text-[var(--text-primary)] truncate">
                            {vault.name}
                          </div>
                          <div className="text-[10px] font-mono-tabular text-[var(--text-muted)]">
                            {vault.fileCount} files · {new Date(vault.updatedAt).toLocaleDateString()}
                          </div>
                        </div>
                        <span className="text-[10px] font-mono-tabular font-semibold text-[var(--accent-primary)] shrink-0">
                          OPEN
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </section>
        </div>
      )}

      {/* Pinball-Magazine HAND ORGANIZE Arcade Triage Arena */}
      {arcadeMode && (
        <HandOrganizeArena
          workspaceName={workspaceName}
          scopedNodes={scopedNodes}
          trashedNodes={trashedNodes}
          orphanIds={orphanIds}
          globalTags={globalTags}
          topTags={topTags}
          theme={theme}
          leftInset={panelCollapsed ? 16 : 356}
          rightInset={selectedNode ? 380 : 16}
          onClose={() => setArcadeMode(false)}
          onSelectNode={setSelectedNodeId}
          onApplyNodePatch={handleApplyArcadePatch}
          onAddGlobalTag={handleAddGlobalTag}
          onRestoreNode={handleRestoreNode}
          onRestoreAllTrashed={handleRestoreAllTrashed}
        />
      )}

      {/* Top-Left Compact Floating Control Module */}
      <ControlPanel
        workspaceName={workspaceName}
        savedVaults={savedVaults}
        onSwitchVault={(name) => void handleSwitchVault(name)}
        collapsed={panelCollapsed}
        onToggleCollapse={() => setPanelCollapsed((c) => !c)}
        theme={theme}
        onThemeChange={setTheme}
        scanning={scanning}
        scanStatus={scanStatus}
        canResync={Boolean(savedDirHandle)}
        resyncFolderName={savedDirHandle?.name || null}
        canSaveSidecar={canSaveSidecar}
        savingSidecar={savingSidecar}
        pendingSidecarInfo={
          pendingSidecar
            ? { vaultName: pendingSidecar.workspaceName, fileCount: pendingSidecar.nodes.length }
            : null
        }
        onScanDirectory={handleScanDirectory}
        onResyncDirectory={handleResyncDirectory}
        onSaveSidecar={() => void handleSaveSidecar()}
        onApplySidecar={handleApplySidecar}
        onDismissSidecar={() => setPendingSidecar(null)}
        onPauseScan={orchestrator.handlePauseScan}
        onCancelScan={orchestrator.handleCancelScan}
        recoverableScanInfo={
          orchestrator.recoverableScan?.hasRecoverableScan
            ? {
                processedCount: orchestrator.recoverableScan.processedCount,
                discoveredCount: orchestrator.recoverableScan.discoveredCount,
                reason: orchestrator.recoverableScan.reason,
              }
            : null
        }
        onResumeScan={() => void orchestrator.handleResumeInterruptedScan()}
        onDismissRecoverableScan={() => void orchestrator.handleDismissRecoverableScan()}
        interruptedOpsSummary={
          orchestrator.interruptedOps?.hasInterruptedPlans
            ? orchestrator.interruptedOps.summary
            : null
        }
        onOpenInterruptedPlans={openPlansModal}
        folders={availableFolders}
        folderScope={folderScope}
        onFolderScopeChange={setFolderScope}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        searchIncludeNeighbors={searchIncludeNeighbors}
        onToggleSearchIncludeNeighbors={() => setSearchIncludeNeighbors((v) => !v)}
        searchInputRef={searchInputRef}
        activeDomains={activeDomains}
        onToggleDomain={handleToggleDomain}
        domainCounts={domainCounts}
        activePara={activePara}
        onTogglePara={handleTogglePara}
        gtdFilter={gtdFilter}
        onGtdFilterChange={setGtdFilter}
        topTags={topTags}
        selectedTagFilter={selectedTagFilter}
        onToggleTagFilter={handleToggleTagFilter}
        hideOrphans={hideOrphans}
        onToggleHideOrphans={() => setHideOrphans((h) => !h)}
        showTagEdges={showTagEdges}
        onToggleShowTagEdges={() => setShowTagEdges((s) => !s)}
        layoutMode={layoutMode}
        onLayoutModeChange={setLayoutMode}
        visibleNodeCount={visibleNodes.length}
        totalNodeCount={scopedNodes.length}
        visibleEdgeCount={visibleEdges.length}
        onExportJson={handleExportJson}
        onImportJsonFile={handleImportJsonFile}
        onOpenSettings={() => {
          setSettingsTab('system');
          setSettingsOpen(true);
        }}
        openReviewCount={openReviewCount}
        onOpenReviewQueue={() => {
          setSettingsTab(openReviewCount > 0 ? 'review' : 'plans');
          setSettingsOpen(true);
        }}
      />

      {/* Bottom-Left Interactive Clarification Deck (Human-in-the-Loop) + Launch Arcade */}
      <ClarificationDeck
        queue={clarificationQueue}
        allNodes={scopedNodes}
        isOpen={qaOpen}
        arcadeMode={arcadeMode}
        onToggleOpen={(open) => {
          if (open) setArcadeMode(false);
          setQaOpen(open);
        }}
        onLaunchArcade={handleToggleArcadeMode}
        ollamaConfig={ollama}
        onFocusNode={handleFocusNode}
        onResolveNode={handleResolveClarification}
        onApplyOllamaSuggestion={handleApplyOllama}
      />

      {/* Right Slide-In Node Inspector */}
      {selectedNode && (
        <NodeInspector
          node={selectedNode}
          allNodes={nodes}
          edges={fullEdges}
          manualLinks={manualLinks}
          relationships={semanticRelationships}
          globalTags={globalTags}
          theme={theme}
          getSessionFile={getSessionFile}
          onClose={() => setSelectedNodeId(null)}
          onUpdateNode={handleUpdateNode}
          onAddGlobalTag={handleAddGlobalTag}
          onAddManualLink={handleAddManualLink}
          onDeleteManualLink={handleDeleteManualLink}
          onAcceptRelationship={handleAcceptRelationship}
          onRejectRelationship={handleRejectRelationship}
          onFocusNode={handleFocusNode}
          organizationConfig={organizationConfig}
          operationPlans={operationPlans}
          hasLiveWriteHandle={hasLiveWriteHandle}
          onOrganizeNodeToLayer={(id) => void orchestrator.handleOrganizeSingleNode(id)}
          onRemoveFromGraphOnly={orchestrator.handleRemoveNodeFromGraph}
          onMoveToVaultTrash={(id) => void orchestrator.handleMoveNodeToVaultTrash(id)}
          onPermanentDeleteNode={(id, confirmed) =>
            void orchestrator.handlePermanentlyDeleteNode(id, confirmed)
          }
        />
      )}

      {/* Compact System Settings, Review Queue, Operation Plans & Audit Modal */}
      {settingsOpen && (
        <SettingsModal
          ollama={ollama}
          folderRules={folderRules}
          savedVaults={savedVaults}
          activeWorkspaceName={workspaceName}
          initialTab={settingsTab}
          reviewTasks={activeReviewTasks}
          operationPlans={operationPlans}
          operationJournal={operationJournal}
          organizationConfig={organizationConfig}
          trashedNodes={trashedNodes}
          hasLiveWriteHandle={hasLiveWriteHandle}
          executingPlanId={orchestrator.executingPlanId}
          scanSessions={scanSessions}
          auditLog={auditLog}
          hasMountedNodes={nodes.length > 0}
          onClose={() => setSettingsOpen(false)}
          onSaveOllama={setOllama}
          onSaveOrganizationConfig={setOrganizationConfig}
          onDeleteFolderRule={(id) =>
            setFolderRules((prev) => prev.filter((r) => r.id !== id))
          }
          onDeleteVault={(name) => void handleDeleteVault(name)}
          onResetLocalStorage={handleResetWorkspace}
          onFocusNode={handleFocusNode}
          onAcceptRelationship={handleAcceptRelationship}
          onRejectRelationship={handleRejectRelationship}
          onResolveReviewTask={handleResolveReviewTask}
          onDismissReviewTask={handleDismissReviewTask}
          onGenerateSuggestedPlan={handleGenerateSuggestedPlan}
          onGenerateFiveLayerPlan={() => void orchestrator.handleGenerateFiveLayerPlan()}
          onValidatePlan={(planId) => void orchestrator.handleValidatePlanLive(planId)}
          onApprovePlan={handleApprovePlan}
          onExecutePlanInApp={(planId) => void orchestrator.handleExecutePlanInApp(planId)}
          onRollbackPlanInApp={(planId) => void orchestrator.handleRollbackPlanInApp(planId)}
          onReconcilePlan={(planId) => void orchestrator.handleReconcileInterruptedPlan(planId)}
          onCancelPlan={handleCancelPlan}
          onDownloadPlanScript={handleDownloadPlanScript}
          onRestoreTrashedNode={(nodeId) =>
            void orchestrator.handleRestoreTrashedNodePhysical(nodeId)
          }
        />
      )}

      {/* Subtle CRT-80 Scanline Overlay (inactive in Rams theme) */}
      <div className="crt-overlay" aria-hidden="true" />
    </main>
  );
}
