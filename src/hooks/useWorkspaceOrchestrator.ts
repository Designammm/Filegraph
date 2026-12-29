import { useCallback, useRef, useState } from 'react';
import {
  applyRollbackToWorkspace,
  applyVerifiedOperationResultsToWorkspace,
  checkFilesystemWriteCapability,
  createFileSystemOperationExecutor,
  reconcileInterruptedPlanAgainstFilesystem,
  removeNodeFromGraphOnly,
  validateOperationPlanAgainstFilesystem,
} from '../engine/filesystemOps';
import {
  approveOperationPlan,
  buildFiveLayerOrganizationPlan,
  buildPermanentDeletePlan,
  buildTrashOperationPlan,
  createOperationPlan,
  executeOperationPlan,
  RollbackRecord,
  rollbackExecutedOperationPlan,
  validateOperationPlan,
} from '../engine/operationPlanner';
import {
  createScanExecutionController,
  ScanExecutionController,
} from '../engine/processPipeline';
import {
  detectInterruptedOperations,
  detectInterruptedScan,
  InterruptedOperationRecoveryInfo,
  InterruptedScanRecoveryInfo,
} from '../engine/scanRecovery';
import {
  FsHandleLike,
  resumeScanFromDirectoryHandle,
  ScanResult,
} from '../engine/scanner';
import { createAuditEvent } from '../engine/stateMachine';
import {
  appendOperationJournalEntries,
  clearScanCheckpoint,
  commitScanBatchAtomically,
  saveOperationJournal,
  StoragePersistenceError,
  UNMOUNTED_WORKSPACE,
  VaultRegistryEntry,
} from '../engine/storage';
import {
  AuditEvent,
  FileNode,
  FolderRule,
  ManualLink,
  OperationJournalEntry,
  OperationPlan,
  OrganizationConfig,
  ScanCheckpoint,
  ScanSession,
  SemanticRelationship,
  WorkspaceLifecycleState,
  WorkspacePersistedState,
} from '../types/graph';

export interface WorkspaceOrchestratorParams {
  workspaceName: string;
  nodes: FileNode[];
  manualLinks: ManualLink[];
  semanticRelationships: SemanticRelationship[];
  operationPlans: OperationPlan[];
  operationJournal: OperationJournalEntry[];
  organizationConfig: OrganizationConfig;
  folderRules: FolderRule[];
  savedDirHandle: FsHandleLike | null;
  setWorkspaceName: React.Dispatch<React.SetStateAction<string>>;
  setSavedVaults: React.Dispatch<React.SetStateAction<VaultRegistryEntry[]>>;
  setNodes: React.Dispatch<React.SetStateAction<FileNode[]>>;
  setManualLinks: React.Dispatch<React.SetStateAction<ManualLink[]>>;
  setRelationships: React.Dispatch<React.SetStateAction<SemanticRelationship[]>>;
  setOperationPlans: React.Dispatch<React.SetStateAction<OperationPlan[]>>;
  setOperationJournal: React.Dispatch<React.SetStateAction<OperationJournalEntry[]>>;
  setScanSessions: React.Dispatch<React.SetStateAction<ScanSession[]>>;
  setSelectedNodeId: React.Dispatch<React.SetStateAction<string | null>>;
  setScanning: React.Dispatch<React.SetStateAction<boolean>>;
  setScanStatus: React.Dispatch<React.SetStateAction<string | null>>;
  recordAuditEvents: (events: AuditEvent[]) => void;
  advanceWorkspaceState: (
    next: WorkspaceLifecycleState,
    detail?: string,
    actor?: 'SYSTEM' | 'HUMAN'
  ) => void;
  buildPreservedNodeMap: () => Map<string, FileNode>;
  buildWorkspaceSnapshotForCommit: (
    targetWorkspaceName: string,
    committedNodes: FileNode[],
    session?: ScanSession,
    workspaceStateOverride?: WorkspaceLifecycleState
  ) => WorkspacePersistedState;
  applyScanResult: (result: ScanResult) => void;
  openPlansModal: () => void;
}

function mergeNodesByNormalizedPath(base: FileNode[], incoming: FileNode[]): FileNode[] {
  const byPath = new Map<string, FileNode>();
  for (const n of base) {
    byPath.set(n.relativePath.replace(/\\/g, '/').toLowerCase(), n);
  }
  for (const n of incoming) {
    byPath.set(n.relativePath.replace(/\\/g, '/').toLowerCase(), n);
  }
  return Array.from(byPath.values());
}

export function useWorkspaceOrchestrator(params: WorkspaceOrchestratorParams) {
  const {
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
  } = params;

  const [recoverableScan, setRecoverableScan] = useState<InterruptedScanRecoveryInfo | null>(null);
  const [interruptedOps, setInterruptedOps] = useState<InterruptedOperationRecoveryInfo | null>(
    null
  );
  const [executingPlanId, setExecutingPlanId] = useState<string | null>(null);

  const activeScanControllerRef = useRef<ScanExecutionController | null>(null);
  const latestNodesRef = useRef<FileNode[]>(nodes);
  latestNodesRef.current = nodes;

  const createScanControlSignal = useCallback((): ScanExecutionController => {
    const controller = createScanExecutionController();
    activeScanControllerRef.current = controller;
    return controller;
  }, []);

  const clearScanControlSignal = useCallback(() => {
    activeScanControllerRef.current = null;
  }, []);

  const handlePauseScan = useCallback(() => {
    if (!activeScanControllerRef.current) return;
    activeScanControllerRef.current.pause();
    setScanStatus('Pausing scan cleanly at next atomic unit...');
  }, [setScanStatus]);

  const handleCancelScan = useCallback(() => {
    if (!activeScanControllerRef.current) return;
    activeScanControllerRef.current.cancel();
    setScanStatus('Cancelling scan cleanly — preserving committed files...');
  }, [setScanStatus]);

  /**
   * Crash-safe atomic batch persistence handler.
   * Persists processed workspace nodes, scan session state, and ScanCheckpoint
   * inside a single atomic commit. Propagates persistence/quota failures explicitly
   * so the scan pipeline NEVER advances a checkpoint beyond durably committed data.
   */
  const handleCheckpointEmitted = useCallback(
    async (
      checkpoint: ScanCheckpoint,
      batchNodes: FileNode[],
      session: ScanSession,
      allCommittedNodes?: FileNode[]
    ): Promise<void> => {
      const committedNodes =
        allCommittedNodes ?? mergeNodesByNormalizedPath(latestNodesRef.current, batchNodes);

      const snapshot = buildWorkspaceSnapshotForCommit(
        checkpoint.workspaceName,
        committedNodes,
        session,
        checkpoint.state === 'PAUSED' ? 'PAUSED' : 'SCANNING'
      );

      try {
        const commitRes = await commitScanBatchAtomically({
          workspaceState: snapshot,
          checkpoint,
        });

        latestNodesRef.current = committedNodes;
        setSavedVaults(commitRes.registry);
        setWorkspaceName(checkpoint.workspaceName);
        setNodes(committedNodes);
        setScanSessions((prev) => {
          const filtered = prev.filter((s) => s.id !== session.id);
          return [...filtered, session].slice(-20);
        });
      } catch (err) {
        const msg =
          err instanceof StoragePersistenceError
            ? err.message
            : err instanceof Error
              ? err.message
              : 'Storage write failed during scan checkpoint commit.';
        recordAuditEvents([
          createAuditEvent({
            category: 'SCAN',
            action: 'CHECKPOINT_PERSISTENCE_FAILED',
            actor: 'SYSTEM',
            targetId: session.id,
            detail: `Failed to atomically commit scan batch (${batchNodes.length} nodes): ${msg}`,
          }),
        ]);
        setScanStatus(`Storage commit failed — checkpoint not advanced: ${msg}`);
        throw err;
      }
    },
    [
      buildWorkspaceSnapshotForCommit,
      setSavedVaults,
      setWorkspaceName,
      setNodes,
      setScanSessions,
      recordAuditEvents,
      setScanStatus,
    ]
  );

  /**
   * Atomically commits final post-scan workspace state (clearing checkpoint on completion/cancel
   * or updating recoverable UI state on pause/commitError).
   */
  const finalizeScanPersistence = useCallback(
    async (result: ScanResult): Promise<void> => {
      const state = result.session?.state;

      if (state === 'PAUSED') {
        if (result.commitError) {
          if (result.checkpoint) {
            setRecoverableScan({
              hasRecoverableScan: true,
              checkpoint: result.checkpoint,
              recoveredSession: result.session ?? null,
              updatedSessions: [],
              auditEvents: [],
              processedCount: result.checkpoint.processedCount,
              discoveredCount: result.checkpoint.discoveredCount,
              reason: `Paused after storage commit failure at ${result.checkpoint.processedCount} committed files.`,
            });
          }
          advanceWorkspaceState('PAUSED', `Scan paused after storage commit error: ${result.commitError}`);
          setScanStatus(
            `Storage commit error (${result.commitError}) — scan paused at last committed batch (${result.nodes.length.toLocaleString()} files preserved).`
          );
          return;
        }

        if (result.checkpoint) {
          setRecoverableScan({
            hasRecoverableScan: true,
            checkpoint: result.checkpoint,
            recoveredSession: result.session ?? null,
            updatedSessions: [],
            auditEvents: [],
            processedCount: result.checkpoint.processedCount,
            discoveredCount: result.checkpoint.discoveredCount,
            reason: `Paused at ${result.checkpoint.processedCount}/${result.checkpoint.discoveredCount} files.`,
          });
          advanceWorkspaceState('PAUSED', 'Scan paused cleanly at durable checkpoint.', 'HUMAN');
          setScanStatus(
            `Scan paused at ${result.checkpoint.processedCount.toLocaleString()} files. Progress committed durably.`
          );
        }
        return;
      }

      if (state === 'CANCELLED') {
        if (result.rootName && result.rootName !== UNMOUNTED_WORKSPACE) {
          const snapshot = buildWorkspaceSnapshotForCommit(
            result.rootName,
            result.nodes,
            result.session,
            result.nodes.length > 0 ? 'READY' : 'MOUNTED'
          );
          try {
            const commitRes = await commitScanBatchAtomically({
              workspaceState: snapshot,
              checkpoint: null,
            });
            setSavedVaults(commitRes.registry);
          } catch {
            await clearScanCheckpoint(result.rootName);
          }
        }
        setRecoverableScan(null);
        return;
      }

      // COMPLETED / PARTIALLY_COMPLETED / FAILED: atomically commit final workspace + clear checkpoint
      if (result.rootName && result.rootName !== UNMOUNTED_WORKSPACE) {
        const snapshot = buildWorkspaceSnapshotForCommit(
          result.rootName,
          result.nodes,
          result.session,
          result.nodes.length > 0 ? 'READY' : 'MOUNTED'
        );
        try {
          const commitRes = await commitScanBatchAtomically({
            workspaceState: snapshot,
            checkpoint: null,
          });
          setSavedVaults(commitRes.registry);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Failed to commit final scan state.';
          setScanStatus(`Warning: scan finished in memory but final save failed: ${msg}`);
          return;
        }
      }
      setRecoverableScan(null);
    },
    [
      advanceWorkspaceState,
      buildWorkspaceSnapshotForCommit,
      setSavedVaults,
      setScanStatus,
    ]
  );

  const inspectRecoveryState = useCallback(
    (
      targetWorkspace: string,
      sessions: ScanSession[],
      checkpoint: ScanCheckpoint | null,
      plans: OperationPlan[],
      journal: OperationJournalEntry[],
      persistedNodes?: FileNode[]
    ) => {
      const scanInfo = detectInterruptedScan(
        targetWorkspace,
        sessions,
        checkpoint,
        Date.now(),
        persistedNodes
      );
      if (scanInfo.hasRecoverableScan) {
        setRecoverableScan(scanInfo);
        if (scanInfo.auditEvents.length > 0) {
          recordAuditEvents(scanInfo.auditEvents);
        }
        setScanSessions(scanInfo.updatedSessions);
      } else {
        setRecoverableScan(null);
      }

      const opsInfo = detectInterruptedOperations(plans, journal);
      setInterruptedOps(opsInfo.hasInterruptedPlans ? opsInfo : null);
    },
    [recordAuditEvents, setScanSessions]
  );

  const handleDismissRecoverableScan = useCallback(async () => {
    if (workspaceName && workspaceName !== UNMOUNTED_WORKSPACE) {
      await clearScanCheckpoint(workspaceName);
    }
    setRecoverableScan(null);
    setScanStatus('Dismissed saved scan checkpoint.');
  }, [workspaceName, setScanStatus]);

  const handleResumeInterruptedScan = useCallback(async () => {
    if (!recoverableScan?.checkpoint) return;
    if (!savedDirHandle) {
      setScanStatus(
        'Saved directory handle unavailable in this browser session. Use SCAN DIRECTORY to re-mount and resume.'
      );
      return;
    }

    const control = createScanControlSignal();
    advanceWorkspaceState('SCANNING', 'Resuming interrupted/paused scan from checkpoint.', 'HUMAN');
    setScanning(true);
    setScanStatus(
      `Resuming "${savedDirHandle.name}" from ${recoverableScan.checkpoint.processedCount} committed files...`
    );
    const preservedMap = buildPreservedNodeMap();

    try {
      const result = await resumeScanFromDirectoryHandle(
        savedDirHandle,
        recoverableScan.checkpoint,
        nodes,
        folderRules,
        preservedMap,
        (count) => {
          setScanStatus(`Resuming scan (${count.toLocaleString()} files indexed)...`);
        },
        {
          controller: control,
          ignoreFolders: [organizationConfig.trashFolder],
          onCheckpoint: handleCheckpointEmitted,
        }
      );

      applyScanResult(result);
      await finalizeScanPersistence(result);
      if (result.session?.state === 'CANCELLED') {
        advanceWorkspaceState(
          result.nodes.length > 0 ? 'READY' : 'MOUNTED',
          'Resumed scan cancelled by user — committed files preserved.',
          'HUMAN'
        );
        setScanStatus(
          `Scan cancelled cleanly — ${result.nodes.length.toLocaleString()} committed file(s) preserved.`
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to resume interrupted scan.';
      advanceWorkspaceState('READY', `Resume failed safely: ${msg}`);
      setScanStatus(msg);
    } finally {
      clearScanControlSignal();
      setScanning(false);
    }
  }, [
    recoverableScan,
    savedDirHandle,
    createScanControlSignal,
    advanceWorkspaceState,
    setScanning,
    setScanStatus,
    buildPreservedNodeMap,
    nodes,
    folderRules,
    organizationConfig.trashFolder,
    handleCheckpointEmitted,
    applyScanResult,
    finalizeScanPersistence,
    clearScanControlSignal,
  ]);

  // ============================================================================
  // FIVE-LAYER PHYSICAL ORGANIZATION & PLAN EXECUTION
  // ============================================================================

  const handleGenerateFiveLayerPlan = useCallback(
    async (targetNodeIds?: Set<string>, customTitle?: string) => {
      if (workspaceName === UNMOUNTED_WORKSPACE || nodes.length === 0) return;
      const draft = buildFiveLayerOrganizationPlan(workspaceName, nodes, organizationConfig, {
        targetNodeIds,
        title: customTitle ?? `5-Layer Physical Organization — ${workspaceName}`,
      });

      const validated = savedDirHandle
        ? await validateOperationPlanAgainstFilesystem(draft.plan, nodes, savedDirHandle)
        : validateOperationPlan(draft.plan, nodes);

      setOperationPlans((prev) => [validated.plan, ...prev].slice(0, 25));
      recordAuditEvents([draft.auditEvent, ...validated.auditEvents]);

      if (validated.plan.items.length === 0) {
        setScanStatus(
          `All eligible files are already organized into their configured 5-layer folders (${draft.skippedAlreadyOrganizedCount} verified).`
        );
      } else {
        setScanStatus(
          `Built 5-layer plan (${validated.plan.items.length} moves, ${draft.skippedAlreadyOrganizedCount} already organized, ${validated.conflictCount} conflicts). Review & approve in Plans.`
        );
        openPlansModal();
      }
    },
    [
      workspaceName,
      nodes,
      organizationConfig,
      savedDirHandle,
      setOperationPlans,
      recordAuditEvents,
      setScanStatus,
      openPlansModal,
    ]
  );

  const handleOrganizeSingleNode = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return;
      await handleGenerateFiveLayerPlan(
        new Set([node.id]),
        `Organize "${node.name}" -> ${organizationConfig.layerFolders[node.domainLayer]}`
      );
    },
    [nodes, organizationConfig, handleGenerateFiveLayerPlan]
  );

  const handleValidatePlanLive = useCallback(
    async (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      const res = savedDirHandle
        ? await validateOperationPlanAgainstFilesystem(target, nodes, savedDirHandle)
        : validateOperationPlan(target, nodes);
      setOperationPlans((prev) => prev.map((p) => (p.id === planId ? res.plan : p)));
      recordAuditEvents(res.auditEvents);
      setScanStatus(
        res.valid
          ? `Validated "${res.plan.title}" ${savedDirHandle ? 'against live disk ' : ''}with 0 conflicts — ready for human approval.`
          : `Validation found ${res.conflictCount} conflict(s) in "${res.plan.title}".`
      );
    },
    [operationPlans, savedDirHandle, nodes, setOperationPlans, recordAuditEvents, setScanStatus]
  );

  const handleExecutePlanInApp = useCallback(
    async (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      if (target.state !== 'APPROVED') {
        setScanStatus('Plan must be explicitly approved by a human before execution.');
        return;
      }

      const cap = await checkFilesystemWriteCapability(savedDirHandle, true);
      if (!cap.canWrite || !savedDirHandle) {
        setScanStatus(`In-app execution blocked: ${cap.reason}`);
        return;
      }

      setExecutingPlanId(planId);
      setScanStatus(`Executing "${target.title}" against mounted folder "${savedDirHandle.name}"...`);

      try {
        // Re-validate against live disk immediately prior to execution
        const preCheck = await validateOperationPlanAgainstFilesystem(
          target,
          nodes,
          savedDirHandle
        );
        if (!preCheck.valid) {
          setOperationPlans((prev) => prev.map((p) => (p.id === planId ? preCheck.plan : p)));
          recordAuditEvents(preCheck.auditEvents);
          setScanStatus(
            `Execution stopped: live disk re-validation found ${preCheck.conflictCount} conflict(s).`
          );
          return;
        }

        const { executor } = createFileSystemOperationExecutor(savedDirHandle);
        const execResult = await executeOperationPlan(target, executor, {
          onJournalEntry: async (entry) => {
            await appendOperationJournalEntries(workspaceName, [entry]);
          },
        });

        setOperationPlans((prev) => prev.map((p) => (p.id === planId ? execResult.plan : p)));
        recordAuditEvents(execResult.auditEvents);

        if (execResult.journalEntries.length > 0) {
          const nextJournal = await appendOperationJournalEntries(
            workspaceName,
            execResult.journalEntries
          );
          setOperationJournal(nextJournal);
        }

        // Sync verified disk mutations back to graph preserving human edits, tags, locks, and links
        const synced = applyVerifiedOperationResultsToWorkspace({
          nodes,
          manualLinks,
          relationships: semanticRelationships,
          results: execResult.results,
          orgConfig: organizationConfig,
        });

        setNodes(synced.nodes);
        setManualLinks(synced.manualLinks);
        setRelationships(synced.relationships);
        setSelectedNodeId((prev) => {
          if (!prev) return null;
          const mapped = synced.idRemap[prev] ?? prev;
          return synced.nodes.some((n) => n.id === mapped && !n.trashed) ? mapped : null;
        });

        setScanStatus(
          `Executed "${execResult.plan.title}": ${execResult.succeededCount} verified on disk, ${execResult.failedCount} failed.`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Operation execution failed.');
      } finally {
        setExecutingPlanId(null);
      }
    },
    [
      operationPlans,
      savedDirHandle,
      nodes,
      manualLinks,
      semanticRelationships,
      organizationConfig,
      workspaceName,
      setOperationPlans,
      recordAuditEvents,
      setOperationJournal,
      setNodes,
      setManualLinks,
      setRelationships,
      setSelectedNodeId,
      setScanStatus,
    ]
  );

  const handleRollbackPlanInApp = useCallback(
    async (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;

      const cap = await checkFilesystemWriteCapability(savedDirHandle, true);
      if (!cap.canWrite || !savedDirHandle) {
        setScanStatus(`Rollback blocked: ${cap.reason}`);
        return;
      }

      const reversibleEntries = operationJournal.filter(
        (e) =>
          e.planId === planId &&
          e.rollbackPossible &&
          (e.status === 'VERIFIED' || e.status === 'EXECUTED')
      );

      if (reversibleEntries.length === 0) {
        setScanStatus('No reversible journal entries remain for this operation plan.');
        return;
      }

      const rollbackRecords: RollbackRecord[] = reversibleEntries.map((entry) => ({
        itemId: entry.itemId,
        type: entry.type,
        sourcePath: entry.sourcePath,
        destinationPath: entry.destinationPath,
        executedAt: entry.completedAt ?? entry.startedAt,
      }));

      setExecutingPlanId(planId);
      setScanStatus(`Rolling back "${target.title}" in strict LIFO order...`);

      try {
        const { executor } = createFileSystemOperationExecutor(savedDirHandle);
        const rbRes = await rollbackExecutedOperationPlan(
          target,
          rollbackRecords,
          executor,
          operationJournal
        );

        setOperationPlans((prev) => prev.map((p) => (p.id === planId ? rbRes.plan : p)));
        recordAuditEvents(rbRes.auditEvents);
        setOperationJournal(rbRes.updatedJournal);
        await saveOperationJournal(workspaceName, rbRes.updatedJournal);

        const rolledBackEntries = rbRes.updatedJournal.filter(
          (e) => e.planId === planId && e.status === 'ROLLED_BACK'
        );
        const synced = applyRollbackToWorkspace({
          nodes,
          manualLinks,
          relationships: semanticRelationships,
          rolledBackEntries,
          orgConfig: organizationConfig,
        });

        setNodes(synced.nodes);
        setManualLinks(synced.manualLinks);
        setRelationships(synced.relationships);
        setSelectedNodeId((prev) => (prev ? (synced.idRemap[prev] ?? prev) : null));

        setScanStatus(
          rbRes.failedRollbackCount === 0
            ? `Rolled back ${rbRes.rolledBackCount} item(s) cleanly and restored original paths.`
            : `Rollback partial/failed: ${rbRes.rolledBackCount} restored, ${rbRes.failedRollbackCount} blocked (journal preserved).`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Rollback failed.');
      } finally {
        setExecutingPlanId(null);
      }
    },
    [
      operationPlans,
      savedDirHandle,
      operationJournal,
      workspaceName,
      nodes,
      manualLinks,
      semanticRelationships,
      organizationConfig,
      setOperationPlans,
      recordAuditEvents,
      setOperationJournal,
      setNodes,
      setManualLinks,
      setRelationships,
      setSelectedNodeId,
      setScanStatus,
    ]
  );

  const handleReconcileInterruptedPlan = useCallback(
    async (planId: string) => {
      const target = operationPlans.find((p) => p.id === planId);
      if (!target) return;
      if (!savedDirHandle) {
        setScanStatus(
          'Reconciliation requires the mounted local directory handle to inspect live disk state.'
        );
        return;
      }

      setExecutingPlanId(planId);
      try {
        const reconciled = await reconcileInterruptedPlanAgainstFilesystem(target, savedDirHandle);
        const nextPlans = operationPlans.map((p) => (p.id === planId ? reconciled.plan : p));
        setOperationPlans(nextPlans);
        recordAuditEvents([reconciled.auditEvent]);
        const opsInfo = detectInterruptedOperations(nextPlans, operationJournal);
        setInterruptedOps(opsInfo.hasInterruptedPlans ? opsInfo : null);
        setScanStatus(
          `Reconciled "${reconciled.plan.title}": ${reconciled.verifiedCount} verified on disk, ${reconciled.pendingCount} pending, ${reconciled.conflictCount} conflict(s).`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Reconciliation failed.');
      } finally {
        setExecutingPlanId(null);
      }
    },
    [
      operationPlans,
      savedDirHandle,
      operationJournal,
      setOperationPlans,
      recordAuditEvents,
      setScanStatus,
    ]
  );

  // ============================================================================
  // EXPLICIT 3-WAY FILE LIFECYCLE ACTIONS
  // 1. Remove from Graph (workspace metadata only; disk untouched)
  // 2. Move to Vault Trash (.braun-trash; physical reversible move)
  // 3. Delete Permanently (irreversible physical removal with confirmation)
  // ============================================================================

  const handleRemoveNodeFromGraph = useCallback(
    (nodeId: string) => {
      const res = removeNodeFromGraphOnly(nodes, manualLinks, semanticRelationships, nodeId);
      if (!res.removedNode) return;
      setNodes(res.nodes);
      setManualLinks(res.manualLinks);
      setRelationships(res.relationships);
      setSelectedNodeId((prev) => (prev === nodeId ? null : prev));
      recordAuditEvents([
        createAuditEvent({
          category: 'CLASSIFICATION',
          action: 'NODE_REMOVED_FROM_GRAPH_ONLY',
          actor: 'HUMAN',
          targetId: res.removedNode.id,
          detail: `Removed "${res.removedNode.relativePath}" from workspace graph only (physical file untouched on disk).`,
        }),
      ]);
      setScanStatus(
        `Removed "${res.removedNode.name}" from graph only — physical file untouched on disk.`
      );
    },
    [
      nodes,
      manualLinks,
      semanticRelationships,
      setNodes,
      setManualLinks,
      setRelationships,
      setSelectedNodeId,
      recordAuditEvents,
      setScanStatus,
    ]
  );

  const handleMoveNodeToVaultTrash = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId);
      if (!node || workspaceName === UNMOUNTED_WORKSPACE) return;

      const cap = await checkFilesystemWriteCapability(savedDirHandle, true);
      if (!cap.canWrite || !savedDirHandle) {
        setScanStatus(
          `Cannot physically move to Vault Trash (${organizationConfig.trashFolder}): ${cap.reason}`
        );
        return;
      }

      try {
        const draft = buildTrashOperationPlan(workspaceName, node, organizationConfig);
        const validated = await validateOperationPlanAgainstFilesystem(
          draft.plan,
          nodes,
          savedDirHandle
        );
        if (!validated.valid) {
          setOperationPlans((prev) => [validated.plan, ...prev].slice(0, 25));
          recordAuditEvents([draft.auditEvent, ...validated.auditEvents]);
          setScanStatus(
            `Vault Trash move blocked by validation (${validated.conflictCount} conflict).`
          );
          return;
        }

        const approved = approveOperationPlan(validated.plan, 'HUMAN');
        const { executor } = createFileSystemOperationExecutor(savedDirHandle);
        const execRes = await executeOperationPlan(approved.plan, executor);

        setOperationPlans((prev) => [execRes.plan, ...prev].slice(0, 25));
        recordAuditEvents([
          draft.auditEvent,
          ...validated.auditEvents,
          ...(approved.auditEvent ? [approved.auditEvent] : []),
          ...execRes.auditEvents,
        ]);

        if (execRes.journalEntries.length > 0) {
          const nextJournal = await appendOperationJournalEntries(
            workspaceName,
            execRes.journalEntries
          );
          setOperationJournal(nextJournal);
        }

        const synced = applyVerifiedOperationResultsToWorkspace({
          nodes,
          manualLinks,
          relationships: semanticRelationships,
          results: execRes.results,
          orgConfig: organizationConfig,
        });
        setNodes(synced.nodes);
        setManualLinks(synced.manualLinks);
        setRelationships(synced.relationships);
        setSelectedNodeId((prev) => (prev === nodeId ? null : prev));

        setScanStatus(
          execRes.succeededCount > 0
            ? `Moved "${node.name}" physically into Vault Trash (${organizationConfig.trashFolder}). Reversible via Settings -> Plans.`
            : `Failed to move "${node.name}" to Vault Trash.`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Vault Trash move failed.');
      }
    },
    [
      nodes,
      workspaceName,
      savedDirHandle,
      organizationConfig,
      manualLinks,
      semanticRelationships,
      setOperationPlans,
      recordAuditEvents,
      setOperationJournal,
      setNodes,
      setManualLinks,
      setRelationships,
      setSelectedNodeId,
      setScanStatus,
    ]
  );

  const handleRestoreTrashedNodePhysical = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId && n.trashed);
      if (!node) return;

      // If node was only quarantined in Hand Organize Arcade (not physically moved into .braun-trash), restore metadata cleanly
      if (!node.trashedFromPath) {
        setNodes((prev) =>
          prev.map((n) => (n.id === nodeId ? { ...n, trashed: false, userModified: true } : n))
        );
        setScanStatus(`Restored "${node.name}" from quarantine staging.`);
        return;
      }

      const cap = await checkFilesystemWriteCapability(savedDirHandle, true);
      if (!cap.canWrite || !savedDirHandle) {
        setScanStatus(`Cannot physically restore from Vault Trash: ${cap.reason}`);
        return;
      }

      try {
        const draft = createOperationPlan({
          workspaceName,
          title: `Restore from Vault Trash: ${node.name}`,
          items: [
            {
              type: 'MOVE',
              sourcePath: node.relativePath,
              destinationPath: node.trashedFromPath,
              reason: `Restore "${node.name}" from Vault Trash to original path "${node.trashedFromPath}".`,
              targetAssetId: node.assetId,
              targetFingerprint: node.fingerprint,
              targetDomainLayer: node.domainLayer,
            },
          ],
          summary: `Restores file physically from ${organizationConfig.trashFolder} back to "${node.trashedFromPath}".`,
        });

        const validated = await validateOperationPlanAgainstFilesystem(
          draft.plan,
          nodes,
          savedDirHandle
        );
        if (!validated.valid) {
          setOperationPlans((prev) => [validated.plan, ...prev].slice(0, 25));
          recordAuditEvents([draft.auditEvent, ...validated.auditEvents]);
          setScanStatus(
            `Restore blocked: original path "${node.trashedFromPath}" is occupied or conflicted.`
          );
          return;
        }

        const approved = approveOperationPlan(validated.plan, 'HUMAN');
        const { executor } = createFileSystemOperationExecutor(savedDirHandle);
        const execRes = await executeOperationPlan(approved.plan, executor);

        setOperationPlans((prev) => [execRes.plan, ...prev].slice(0, 25));
        recordAuditEvents([
          draft.auditEvent,
          ...validated.auditEvents,
          ...(approved.auditEvent ? [approved.auditEvent] : []),
          ...execRes.auditEvents,
        ]);

        if (execRes.journalEntries.length > 0) {
          const nextJournal = await appendOperationJournalEntries(
            workspaceName,
            execRes.journalEntries
          );
          setOperationJournal(nextJournal);
        }

        const synced = applyVerifiedOperationResultsToWorkspace({
          nodes,
          manualLinks,
          relationships: semanticRelationships,
          results: execRes.results,
          orgConfig: organizationConfig,
        });
        setNodes(synced.nodes);
        setManualLinks(synced.manualLinks);
        setRelationships(synced.relationships);

        setScanStatus(
          execRes.succeededCount > 0
            ? `Restored "${node.name}" physically to "${node.trashedFromPath}".`
            : `Restore failed for "${node.name}".`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Physical restore failed.');
      }
    },
    [
      nodes,
      savedDirHandle,
      workspaceName,
      organizationConfig,
      manualLinks,
      semanticRelationships,
      setNodes,
      setOperationPlans,
      recordAuditEvents,
      setOperationJournal,
      setManualLinks,
      setRelationships,
      setScanStatus,
    ]
  );

  const handlePermanentlyDeleteNode = useCallback(
    async (nodeId: string, confirmedIrreversible: boolean) => {
      if (!confirmedIrreversible) {
        setScanStatus('Permanent deletion requires explicit irreversible confirmation.');
        return;
      }
      const node = nodes.find((n) => n.id === nodeId);
      if (!node || workspaceName === UNMOUNTED_WORKSPACE) return;

      const cap = await checkFilesystemWriteCapability(savedDirHandle, true);
      if (!cap.canWrite || !savedDirHandle) {
        setScanStatus(`Permanent delete blocked: ${cap.reason}`);
        return;
      }

      try {
        const draft = buildPermanentDeletePlan(workspaceName, node, true);
        const validated = await validateOperationPlanAgainstFilesystem(
          draft.plan,
          nodes,
          savedDirHandle
        );
        if (!validated.valid) {
          setOperationPlans((prev) => [validated.plan, ...prev].slice(0, 25));
          recordAuditEvents([draft.auditEvent, ...validated.auditEvents]);
          setScanStatus(`Permanent delete blocked by validation (${validated.conflictCount} issue).`);
          return;
        }

        const approved = approveOperationPlan(validated.plan, 'HUMAN');
        const { executor } = createFileSystemOperationExecutor(savedDirHandle);
        const execRes = await executeOperationPlan(approved.plan, executor);

        setOperationPlans((prev) => [execRes.plan, ...prev].slice(0, 25));
        recordAuditEvents([
          draft.auditEvent,
          ...validated.auditEvents,
          ...(approved.auditEvent ? [approved.auditEvent] : []),
          ...execRes.auditEvents,
        ]);

        if (execRes.journalEntries.length > 0) {
          const nextJournal = await appendOperationJournalEntries(
            workspaceName,
            execRes.journalEntries
          );
          setOperationJournal(nextJournal);
        }

        const synced = applyVerifiedOperationResultsToWorkspace({
          nodes,
          manualLinks,
          relationships: semanticRelationships,
          results: execRes.results,
          orgConfig: organizationConfig,
        });
        setNodes(synced.nodes);
        setManualLinks(synced.manualLinks);
        setRelationships(synced.relationships);
        setSelectedNodeId((prev) => (prev === nodeId ? null : prev));

        setScanStatus(
          execRes.succeededCount > 0
            ? `Permanently deleted "${node.relativePath}" from disk (verified absent; irreversible).`
            : `Permanent delete failed for "${node.relativePath}".`
        );
      } catch (err) {
        setScanStatus(err instanceof Error ? err.message : 'Permanent deletion failed.');
      }
    },
    [
      nodes,
      workspaceName,
      savedDirHandle,
      manualLinks,
      semanticRelationships,
      organizationConfig,
      setOperationPlans,
      recordAuditEvents,
      setOperationJournal,
      setNodes,
      setManualLinks,
      setRelationships,
      setSelectedNodeId,
      setScanStatus,
    ]
  );

  return {
    recoverableScan,
    setRecoverableScan,
    interruptedOps,
    setInterruptedOps,
    executingPlanId,
    createScanControlSignal,
    clearScanControlSignal,
    handlePauseScan,
    handleCancelScan,
    handleCheckpointEmitted,
    finalizeScanPersistence,
    inspectRecoveryState,
    handleDismissRecoverableScan,
    handleResumeInterruptedScan,
    handleGenerateFiveLayerPlan,
    handleOrganizeSingleNode,
    handleValidatePlanLive,
    handleExecutePlanInApp,
    handleRollbackPlanInApp,
    handleReconcileInterruptedPlan,
    handleRemoveNodeFromGraph,
    handleMoveNodeToVaultTrash,
    handleRestoreTrashedNodePhysical,
    handlePermanentlyDeleteNode,
  };
}
