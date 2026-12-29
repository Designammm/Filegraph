/**
 * BRAUN // GRAPH-01 — Scan & Operation Interrupted-Session Recovery (V01.16)
 *
 * Detects incomplete ScanSessions / ScanCheckpoints and interrupted OperationPlans
 * on startup or vault switch, transitions RUNNING -> INTERRUPTED -> RESUMABLE,
 * and revalidates FileSystemDirectoryHandle permissions cleanly.
 */

import {
  AuditEvent,
  OperationJournalEntry,
  OperationPlan,
  ScanCheckpoint,
  ScanSession,
  WorkspacePermissionStatus,
} from '../types/graph';
import { FsHandleLike } from './processPipeline';
import { createAuditEvent, transitionScanSession } from './stateMachine';

export interface InterruptedScanRecoveryInfo {
  hasRecoverableScan: boolean;
  checkpoint: ScanCheckpoint | null;
  recoveredSession: ScanSession | null;
  updatedSessions: ScanSession[];
  auditEvents: AuditEvent[];
  processedCount: number;
  discoveredCount: number;
  reason: string;
}

export interface InterruptedOperationRecoveryInfo {
  hasInterruptedPlans: boolean;
  interruptedPlanIds: string[];
  summary: string;
}

/**
 * Revalidates a persisted FileSystemDirectoryHandle permission state honestly
 * without fabricating granted access.
 */
export async function revalidateDirectoryPermission(
  handle: FsHandleLike | null | undefined,
  mode: 'read' | 'readwrite' = 'read',
  requestIfPrompt = false
): Promise<WorkspacePermissionStatus> {
  if (!handle) return 'unsupported';
  if (typeof handle.queryPermission !== 'function') {
    // Non-browser adapters (e.g., Node fs test harness) that implement directory iteration directly
    return typeof handle.values === 'function' ? 'granted' : 'unsupported';
  }

  try {
    let perm = await handle.queryPermission({ mode });
    if (perm === 'prompt' && requestIfPrompt && typeof handle.requestPermission === 'function') {
      perm = await handle.requestPermission({ mode });
    }
    if (perm === 'granted' || perm === 'prompt' || perm === 'denied') {
      return perm;
    }
    return 'denied';
  } catch {
    return 'denied';
  }
}

function normalizeRelPathKey(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

/**
 * Reconciles a persisted ScanCheckpoint against the actual persisted workspace nodes.
 * Guarantees crash-safety invariant: a path is only treated as processed if it is
 * actually present in persisted workspace nodes; any path missing from persisted nodes
 * is moved back to pendingPaths so recovery replays it idempotently instead of skipping it.
 */
export function reconcileCheckpointWithPersistedNodes(
  checkpoint: ScanCheckpoint,
  persistedNodes?: ReadonlyArray<{ relativePath: string }>
): { checkpoint: ScanCheckpoint; revertedUncommittedPaths: string[] } {
  if (!persistedNodes) {
    return { checkpoint, revertedUncommittedPaths: [] };
  }

  const persistedPathSet = new Set<string>(
    persistedNodes.map((n) => normalizeRelPathKey(n.relativePath))
  );

  const verifiedProcessed: string[] = [];
  const revertedUncommittedPaths: string[] = [];
  const seenProcessed = new Set<string>();

  for (const relPath of checkpoint.processedPaths) {
    const key = normalizeRelPathKey(relPath);
    if (seenProcessed.has(key)) continue;
    if (persistedPathSet.has(key)) {
      seenProcessed.add(key);
      verifiedProcessed.push(relPath);
    } else {
      revertedUncommittedPaths.push(relPath);
    }
  }

  if (revertedUncommittedPaths.length === 0) {
    return { checkpoint, revertedUncommittedPaths: [] };
  }

  const pendingSet = new Set<string>(checkpoint.pendingPaths.map(normalizeRelPathKey));
  const mergedPending = [...checkpoint.pendingPaths];
  for (const reverted of revertedUncommittedPaths) {
    const key = normalizeRelPathKey(reverted);
    if (!pendingSet.has(key)) {
      pendingSet.add(key);
      mergedPending.push(reverted);
    }
  }

  return {
    checkpoint: {
      ...checkpoint,
      processedPaths: verifiedProcessed,
      processedCount: verifiedProcessed.length,
      pendingPaths: mergedPending,
    },
    revertedUncommittedPaths,
  };
}

/**
 * Inspects persisted ScanSessions and an optional ScanCheckpoint on workspace load.
 * If a session was left `RUNNING` (browser reload/crash) or a non-terminal checkpoint
 * exists, marks it `INTERRUPTED` -> `RESUMABLE` so the user can resume without
 * losing progress or duplicating already-processed files.
 */
export function detectInterruptedScan(
  workspaceName: string,
  sessions: ScanSession[],
  checkpoint: ScanCheckpoint | null,
  now = Date.now(),
  persistedNodes?: ReadonlyArray<{ relativePath: string }>
): InterruptedScanRecoveryInfo {
  const auditEvents: AuditEvent[] = [];
  let updatedSessions = [...sessions];
  let recoveredSession: ScanSession | null = null;

  const runningIdx = updatedSessions.findIndex((s) => s.state === 'RUNNING');
  if (runningIdx >= 0) {
    const running = updatedSessions[runningIdx];
    const interrupted = transitionScanSession(running, 'INTERRUPTED', undefined, {
      now,
      detail: `Scan session ${running.id} was interrupted before completion (reload or crash).`,
    });
    if (interrupted.auditEvent) auditEvents.push(interrupted.auditEvent);

    const resumable = transitionScanSession(interrupted.session, 'RESUMABLE', undefined, {
      now: now + 1,
      detail: `Scan session ${running.id} marked RESUMABLE from last checkpoint.`,
    });
    if (resumable.auditEvent) auditEvents.push(resumable.auditEvent);

    updatedSessions[runningIdx] = resumable.session;
    recoveredSession = resumable.session;
  }

  // Also detect a checkpoint belonging to this workspace that is PAUSED, RUNNING, INTERRUPTED, or RESUMABLE
  if (
    checkpoint &&
    checkpoint.workspaceName === workspaceName &&
    (checkpoint.state === 'RUNNING' ||
      checkpoint.state === 'PAUSED' ||
      checkpoint.state === 'INTERRUPTED' ||
      checkpoint.state === 'RESUMABLE')
  ) {
    const reconciled = reconcileCheckpointWithPersistedNodes(checkpoint, persistedNodes);
    const reconciledCkpt = reconciled.checkpoint;
    if (reconciled.revertedUncommittedPaths.length > 0) {
      auditEvents.push(
        createAuditEvent({
          category: 'SCAN',
          action: 'SCAN_CHECKPOINT_RECONCILED',
          actor: 'SYSTEM',
          targetId: reconciledCkpt.sessionId,
          detail: `Requeued ${reconciled.revertedUncommittedPaths.length} path(s) present in checkpoint but missing from persisted workspace nodes.`,
          now,
        })
      );
    }

    const normalizedCheckpoint: ScanCheckpoint = {
      ...reconciledCkpt,
      state: reconciledCkpt.state === 'PAUSED' ? 'PAUSED' : 'RESUMABLE',
      updatedAt: now,
    };

    if (!recoveredSession) {
      const matchIdx = updatedSessions.findIndex((s) => s.id === normalizedCheckpoint.sessionId);
      if (matchIdx >= 0) {
        const matched = updatedSessions[matchIdx];
        if (matched.state === 'INTERRUPTED') {
          const res = transitionScanSession(matched, 'RESUMABLE', undefined, { now });
          updatedSessions[matchIdx] = res.session;
          recoveredSession = res.session;
          if (res.auditEvent) auditEvents.push(res.auditEvent);
        } else {
          recoveredSession = matched;
        }
      } else {
        recoveredSession = {
          id: normalizedCheckpoint.sessionId,
          workspaceName,
          state: normalizedCheckpoint.state,
          startedAt: normalizedCheckpoint.startedAt,
          discoveredCount: normalizedCheckpoint.discoveredCount,
          processedCount: normalizedCheckpoint.processedCount,
          failedCount: normalizedCheckpoint.failedCount,
          skippedCount: normalizedCheckpoint.skippedCount,
          capped: false,
          resumeCursor: normalizedCheckpoint.resumeCursor,
          checkpointId: normalizedCheckpoint.id,
        };
        updatedSessions = [...updatedSessions, recoveredSession].slice(-20);
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'SCAN_CHECKPOINT_RECOVERED',
            actor: 'SYSTEM',
            targetId: normalizedCheckpoint.sessionId,
            toState: normalizedCheckpoint.state,
            detail: `Recovered ${normalizedCheckpoint.state} scan checkpoint (${normalizedCheckpoint.processedCount}/${normalizedCheckpoint.discoveredCount} files).`,
            now,
          })
        );
      }
    }

    return {
      hasRecoverableScan: true,
      checkpoint: normalizedCheckpoint,
      recoveredSession,
      updatedSessions,
      auditEvents,
      processedCount: normalizedCheckpoint.processedCount,
      discoveredCount: normalizedCheckpoint.discoveredCount,
      reason:
        normalizedCheckpoint.state === 'PAUSED'
          ? `Paused scan checkpoint available (${normalizedCheckpoint.processedCount}/${normalizedCheckpoint.discoveredCount} files).`
          : `Interrupted scan detected (${normalizedCheckpoint.processedCount}/${normalizedCheckpoint.discoveredCount} files). Resume to finish without duplicates.`,
    };
  }

  if (recoveredSession) {
    return {
      hasRecoverableScan: true,
      checkpoint: {
        id: `ckpt-${recoveredSession.id}`,
        sessionId: recoveredSession.id,
        workspaceName,
        state: 'RESUMABLE',
        startedAt: recoveredSession.startedAt,
        updatedAt: now,
        discoveredCount: recoveredSession.discoveredCount,
        processedCount: recoveredSession.processedCount,
        failedCount: recoveredSession.failedCount,
        skippedCount: recoveredSession.skippedCount,
        processedPaths: [],
        failedPaths: [],
        pendingPaths: [],
        resumeCursor: recoveredSession.resumeCursor,
        traversal: {
          pendingDirectories: [''],
          discoveryCompleted: false,
          inaccessibleDirectories: [],
        },
      },
      recoveredSession,
      updatedSessions,
      auditEvents,
      processedCount: recoveredSession.processedCount,
      discoveredCount: recoveredSession.discoveredCount,
      reason: `Interrupted scan session ${recoveredSession.id} detected. Re-run scan to resume safely.`,
    };
  }

  return {
    hasRecoverableScan: false,
    checkpoint: null,
    recoveredSession: null,
    updatedSessions,
    auditEvents,
    processedCount: 0,
    discoveredCount: 0,
    reason: 'No interrupted scans detected.',
  };
}

/**
 * Identifies operation plans that were left in `EXECUTING`, `VERIFYING`, or `ROLLING_BACK`
 * before a reload or crash, so they can be reconciled against disk idempotently.
 */
export function detectInterruptedOperations(
  plans: OperationPlan[],
  journal: OperationJournalEntry[]
): InterruptedOperationRecoveryInfo {
  const interrupted = plans.filter(
    (p) => p.state === 'EXECUTING' || p.state === 'VERIFYING' || p.state === 'ROLLING_BACK'
  );
  if (interrupted.length === 0) {
    return {
      hasInterruptedPlans: false,
      interruptedPlanIds: [],
      summary: 'No interrupted operation plans.',
    };
  }

  const journalByPlan = new Map<string, number>();
  for (const entry of journal) {
    journalByPlan.set(entry.planId, (journalByPlan.get(entry.planId) ?? 0) + 1);
  }

  const details = interrupted.map(
    (p) => `"${p.title}" (${p.state}, ${journalByPlan.get(p.id) ?? 0} journaled)`
  );

  return {
    hasInterruptedPlans: true,
    interruptedPlanIds: interrupted.map((p) => p.id),
    summary: `Detected ${interrupted.length} interrupted operation plan(s): ${details.join(', ')}. Reconcile against disk before retrying.`,
  };
}
