/**
 * BRAUN // GRAPH-01 — Real Filesystem Execution, Verification, Trash & Rollback Engine (V01.16)
 *
 * Bridges validated, human-approved OperationPlans to real physical directory handles
 * (Web File System Access API in browsers, or fs/promises adapter in Node integration tests).
 *
 * Strict Safety Guarantees:
 * - Never simulates or fabricates physical disk mutations when write capability is missing.
 * - Never overwrites an existing file during move, copy, trash, restore, or rollback.
 * - Verifies physical disk state (size + content fingerprint or verified absence) before
 *   marking any operation VERIFIED or updating graph locations.
 * - Explicitly distinguishes:
 *   1. Remove from Graph (workspace metadata only; file untouched on disk)
 *   2. Move to Vault Trash (.braun-trash; physical reversible move — NOT OS Recycle Bin)
 *   3. Delete Permanently (irreversible physical removeEntry; requires explicit confirmation)
 */

import {
  AuditEvent,
  DEFAULT_ORGANIZATION_CONFIG,
  DomainLayer,
  FileNode,
  FileOrganizationStatus,
  ManualLink,
  OperationItem,
  OperationJournalEntry,
  OperationPlan,
  OperationResult,
  OrganizationConfig,
  SemanticRelationship,
  WorkspacePermissionStatus,
} from '../types/graph';
import {
  OperationExecutor,
  RollbackRecord,
  validateOperationPlan,
  validateSafeRelativePath,
} from './operationPlanner';
import { computeFileFingerprint, FsHandleLike } from './processPipeline';
import { revalidateDirectoryPermission } from './scanRecovery';
import { createAuditEvent } from './stateMachine';

export interface FilesystemCapabilityReport {
  supported: boolean;
  permission: WorkspacePermissionStatus;
  canWrite: boolean;
  reason: string;
}

export async function checkFilesystemWriteCapability(
  rootHandle: FsHandleLike | null | undefined,
  requestIfPrompt = false
): Promise<FilesystemCapabilityReport> {
  if (!rootHandle) {
    return {
      supported: false,
      permission: 'unsupported',
      canWrite: false,
      reason:
        'No live FileSystemDirectoryHandle is mounted (e.g., folder input fallback or unmounted vault). Re-mount with a supported browser directory picker for in-app file operations.',
    };
  }

  const hasApi =
    typeof rootHandle.getFileHandle === 'function' &&
    typeof rootHandle.getDirectoryHandle === 'function' &&
    typeof rootHandle.removeEntry === 'function';

  if (!hasApi) {
    return {
      supported: false,
      permission: 'unsupported',
      canWrite: false,
      reason:
        'Mounted directory handle does not expose File System Access write methods (getFileHandle/getDirectoryHandle/removeEntry).',
    };
  }

  const permission = await revalidateDirectoryPermission(rootHandle, 'readwrite', requestIfPrompt);
  if (permission !== 'granted') {
    return {
      supported: true,
      permission,
      canWrite: false,
      reason:
        permission === 'prompt'
          ? 'Read/write permission is required. Approve browser folder write prompt before executing.'
          : 'Folder write permission was denied by the browser or operating system.',
    };
  }

  return {
    supported: true,
    permission: 'granted',
    canWrite: true,
    reason: 'Live read/write FileSystemDirectoryHandle ready.',
  };
}

// ============================================================================
// 1. LOW-LEVEL PATH-SAFE FILESYSTEM HANDLE HELPERS
// ============================================================================

function splitValidatedPath(relativePath: string): string[] {
  const check = validateSafeRelativePath(relativePath);
  if (!check.valid || !check.normalized) {
    throw new Error(`Unsafe filesystem path "${relativePath}": ${check.error}`);
  }
  return check.normalized.split('/');
}

async function resolveDirectorySegments(
  rootHandle: FsHandleLike,
  dirSegments: string[],
  create: boolean
): Promise<FsHandleLike> {
  let current = rootHandle;
  for (const seg of dirSegments) {
    if (typeof current.getDirectoryHandle !== 'function') {
      throw new Error(`Directory handle "${current.name}" does not support getDirectoryHandle.`);
    }
    current = await current.getDirectoryHandle(seg, { create });
  }
  return current;
}

export async function ensureDirectoryInHandle(
  rootHandle: FsHandleLike,
  folderPath: string
): Promise<FsHandleLike> {
  const segments = splitValidatedPath(folderPath);
  return resolveDirectorySegments(rootHandle, segments, true);
}

export async function resolveFileHandleInRoot(
  rootHandle: FsHandleLike,
  relativePath: string,
  create = false
): Promise<{ parentDir: FsHandleLike; fileHandle: FsHandleLike; fileName: string }> {
  const segments = splitValidatedPath(relativePath);
  const fileName = segments[segments.length - 1];
  const parentSegments = segments.slice(0, -1);
  const parentDir = await resolveDirectorySegments(rootHandle, parentSegments, create);
  if (typeof parentDir.getFileHandle !== 'function') {
    throw new Error(`Directory handle "${parentDir.name}" does not support getFileHandle.`);
  }
  const fileHandle = await parentDir.getFileHandle(fileName, { create });
  return { parentDir, fileHandle, fileName };
}

export async function fileExistsInHandle(
  rootHandle: FsHandleLike,
  relativePath: string
): Promise<boolean> {
  try {
    const { fileHandle } = await resolveFileHandleInRoot(rootHandle, relativePath, false);
    return fileHandle.kind === 'file';
  } catch {
    return false;
  }
}

export async function directoryExistsInHandle(
  rootHandle: FsHandleLike,
  folderPath: string
): Promise<boolean> {
  try {
    const segments = splitValidatedPath(folderPath);
    const dir = await resolveDirectorySegments(rootHandle, segments, false);
    return dir.kind === 'directory';
  } catch {
    return false;
  }
}

export async function readFileMetadataFromHandle(
  rootHandle: FsHandleLike,
  relativePath: string
): Promise<{ file: File; sizeBytes: number; fingerprint: string } | null> {
  try {
    const { fileHandle } = await resolveFileHandleInRoot(rootHandle, relativePath, false);
    if (typeof fileHandle.getFile !== 'function') return null;
    const file = await fileHandle.getFile();
    const fingerprint = await computeFileFingerprint(file);
    return { file, sizeBytes: file.size, fingerprint };
  } catch {
    return null;
  }
}

export interface VerifiedFileTransfer {
  sizeBytes: number;
  fingerprint: string;
}

/**
 * Physically copies a file inside `rootHandle` with strict collision prevention
 * and post-write verification (byte size + 64-bit content fingerprint).
 */
export async function copyFileInHandle(
  rootHandle: FsHandleLike,
  sourcePath: string,
  destinationPath: string
): Promise<VerifiedFileTransfer> {
  if (await fileExistsInHandle(rootHandle, destinationPath)) {
    throw new Error(`Destination collision: "${destinationPath}" already exists on disk.`);
  }

  const srcMeta = await readFileMetadataFromHandle(rootHandle, sourcePath);
  if (!srcMeta) {
    throw new Error(`Source file "${sourcePath}" was not found on disk.`);
  }

  const bytes = await srcMeta.file.arrayBuffer();
  const { fileHandle: destHandle } = await resolveFileHandleInRoot(rootHandle, destinationPath, true);
  if (typeof destHandle.createWritable !== 'function') {
    throw new Error('Destination handle does not support createWritable().');
  }

  const writable = await destHandle.createWritable();
  try {
    await writable.write(bytes);
  } finally {
    await writable.close();
  }

  const destMeta = await readFileMetadataFromHandle(rootHandle, destinationPath);
  if (
    !destMeta ||
    destMeta.sizeBytes !== srcMeta.sizeBytes ||
    destMeta.fingerprint !== srcMeta.fingerprint
  ) {
    throw new Error(
      `Post-copy verification failed for "${destinationPath}" (size/fingerprint mismatch).`
    );
  }

  return { sizeBytes: destMeta.sizeBytes, fingerprint: destMeta.fingerprint };
}

/**
 * Physically moves a file inside `rootHandle` without silent overwrite:
 * 1. Confirms source exists and destination does NOT exist.
 * 2. Captures source byte size + content fingerprint.
 * 3. Uses verified copy -> verify destination -> remove source (or native move + verify).
 * 4. Confirms destination matches expected size/fingerprint AND source is absent.
 */
export async function moveFileInHandle(
  rootHandle: FsHandleLike,
  sourcePath: string,
  destinationPath: string
): Promise<VerifiedFileTransfer> {
  const normSrc = validateSafeRelativePath(sourcePath).normalized;
  const normDest = validateSafeRelativePath(destinationPath).normalized;
  if (!normSrc || !normDest) {
    throw new Error('Invalid source or destination path for move operation.');
  }
  if (normSrc.toLowerCase() === normDest.toLowerCase()) {
    throw new Error('Source and destination paths are identical.');
  }

  if (await fileExistsInHandle(rootHandle, normDest)) {
    throw new Error(`Destination collision: "${normDest}" already exists on disk.`);
  }

  const srcResolved = await resolveFileHandleInRoot(rootHandle, normSrc, false);
  const srcMeta = await readFileMetadataFromHandle(rootHandle, normSrc);
  if (!srcMeta) {
    throw new Error(`Source file "${normSrc}" could not be read from disk.`);
  }

  const destSegments = normDest.split('/');
  const destFileName = destSegments[destSegments.length - 1];
  const destParentDir = await resolveDirectorySegments(
    rootHandle,
    destSegments.slice(0, -1),
    true
  );

  // Prefer native handle.move when supported, falling back to verified copy-then-remove
  let movedNatively = false;
  if (typeof srcResolved.fileHandle.move === 'function') {
    try {
      await srcResolved.fileHandle.move(destParentDir, destFileName);
      movedNatively = true;
    } catch {
      movedNatively = false;
    }
  }

  if (!movedNatively) {
    await copyFileInHandle(rootHandle, normSrc, normDest);
    if (typeof srcResolved.parentDir.removeEntry !== 'function') {
      throw new Error('Source directory handle does not support removeEntry().');
    }
    await srcResolved.parentDir.removeEntry(srcResolved.fileName);
  }

  // Mandatory Post-Move Verification on Disk
  const destMeta = await readFileMetadataFromHandle(rootHandle, normDest);
  const sourceStillThere = await fileExistsInHandle(rootHandle, normSrc);

  if (
    !destMeta ||
    destMeta.sizeBytes !== srcMeta.sizeBytes ||
    destMeta.fingerprint !== srcMeta.fingerprint
  ) {
    throw new Error(`Move verification failed: "${normDest}" missing or corrupted after move.`);
  }
  if (sourceStillThere) {
    throw new Error(`Move verification failed: source "${normSrc}" still exists on disk.`);
  }

  return { sizeBytes: destMeta.sizeBytes, fingerprint: destMeta.fingerprint };
}

/**
 * Permanently deletes a physical file inside `rootHandle` ONLY when `confirmedIrreversible === true`.
 * Verifies file absence on disk after deletion.
 */
export async function permanentlyDeleteFileInHandle(
  rootHandle: FsHandleLike,
  relativePath: string,
  confirmedIrreversible: boolean
): Promise<void> {
  if (!confirmedIrreversible) {
    throw new Error('Permanent deletion refused: explicit irreversible confirmation is required.');
  }
  const { parentDir, fileName } = await resolveFileHandleInRoot(rootHandle, relativePath, false);
  if (typeof parentDir.removeEntry !== 'function') {
    throw new Error('Directory handle does not support removeEntry().');
  }
  await parentDir.removeEntry(fileName);

  if (await fileExistsInHandle(rootHandle, relativePath)) {
    throw new Error(`Permanent deletion verification failed: "${relativePath}" still exists.`);
  }
}

export async function removeEmptyFolderInHandle(
  rootHandle: FsHandleLike,
  folderPath: string
): Promise<void> {
  const segments = splitValidatedPath(folderPath);
  const folderName = segments[segments.length - 1];
  const parentDir = await resolveDirectorySegments(rootHandle, segments.slice(0, -1), false);
  if (typeof parentDir.removeEntry !== 'function') {
    throw new Error('Directory handle does not support removeEntry().');
  }
  await parentDir.removeEntry(folderName, { recursive: false });
}

// ============================================================================
// 2. FIVE-LAYER DESTINATION MAPPING & FILE ORGANIZATION STATUS EVALUATION
// ============================================================================

export function computeLayerFolderPath(
  layer: DomainLayer,
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG
): string {
  const layerFolder =
    orgConfig.layerFolders[layer] || DEFAULT_ORGANIZATION_CONFIG.layerFolders[layer];
  const rootSub = orgConfig.organizationRootSubpath.trim().replace(/^\/+|\/+$/g, '');
  return rootSub ? `${rootSub}/${layerFolder}` : layerFolder;
}

/**
 * Computes the intended physical relative path for a FileNode according to its
 * assigned DomainLayer and configurable OrganizationConfig.
 * Note: DomainLayer drives physical folder placement; PARA/GTD remain orthogonal metadata.
 */
export function computeIntendedLayerDestination(
  node: FileNode,
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG
): string {
  const targetFolder = computeLayerFolderPath(node.domainLayer, orgConfig);
  return `${targetFolder}/${node.name}`;
}

export function isFileAlreadyOrganizedForLayer(
  node: FileNode,
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG
): boolean {
  const targetFolder = computeLayerFolderPath(node.domainLayer, orgConfig).toLowerCase();
  const relNorm = node.relativePath.replace(/\\/g, '/').toLowerCase();
  return relNorm.startsWith(`${targetFolder}/`);
}

export function evaluateFileOrganizationStatus(
  node: FileNode,
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG,
  plans: OperationPlan[] = []
): {
  status: FileOrganizationStatus;
  intendedDestinationPath: string;
  alreadyOrganized: boolean;
} {
  const intendedDestinationPath = computeIntendedLayerDestination(node, orgConfig);
  const alreadyOrganized = isFileAlreadyOrganizedForLayer(node, orgConfig);

  if (alreadyOrganized) {
    return {
      status: 'ORGANIZED',
      intendedDestinationPath: node.relativePath,
      alreadyOrganized: true,
    };
  }

  // Check most recent plan referencing this file
  const normPath = node.relativePath.replace(/\\/g, '/').toLowerCase();
  for (let i = plans.length - 1; i >= 0; i--) {
    const p = plans[i];
    if (p.state === 'CANCELLED' || p.state === 'ROLLED_BACK') continue;
    const item = p.items.find(
      (it) => it.sourcePath && it.sourcePath.replace(/\\/g, '/').toLowerCase() === normPath
    );
    if (!item) continue;

    if (item.status === 'CONFLICT') {
      return { status: 'CONFLICT', intendedDestinationPath, alreadyOrganized: false };
    }
    if (item.status === 'FAILED' || item.status === 'ROLLBACK_FAILED') {
      return { status: 'FAILED', intendedDestinationPath, alreadyOrganized: false };
    }
    if (p.state === 'EXECUTING' || p.state === 'VERIFYING') {
      return { status: 'ORGANIZING', intendedDestinationPath, alreadyOrganized: false };
    }
    if (p.state === 'AWAITING_APPROVAL' || p.state === 'APPROVED' || p.state === 'READY') {
      return { status: 'AWAITING_APPROVAL', intendedDestinationPath, alreadyOrganized: false };
    }
  }

  const readyToOrganize = Boolean(node.verified || node.locked || node.confidence >= 0.65);
  return {
    status: readyToOrganize ? 'READY' : 'UNORGANIZED',
    intendedDestinationPath,
    alreadyOrganized: false,
  };
}

// ============================================================================
// 3. LIVE FILESYSTEM PLAN VALIDATION + REAL EXECUTOR WITH VERIFICATION & ROLLBACK
// ============================================================================

export async function validateOperationPlanAgainstFilesystem(
  plan: OperationPlan,
  workspaceNodes: FileNode[],
  rootHandle: FsHandleLike | null | undefined,
  options?: { requestPermissionIfPrompt?: boolean; now?: number }
): Promise<{
  plan: OperationPlan;
  valid: boolean;
  conflictCount: number;
  capability: FilesystemCapabilityReport;
  auditEvents: AuditEvent[];
}> {
  const capability = await checkFilesystemWriteCapability(
    rootHandle,
    options?.requestPermissionIfPrompt ?? false
  );

  // First run structural validation (paths, duplicates, batch collisions, write perm flag)
  const base = validateOperationPlan(plan, workspaceNodes, {
    hasWritePermission: capability.canWrite,
    now: options?.now,
  });

  if (!rootHandle || !capability.canWrite) {
    return {
      ...base,
      capability,
    };
  }

  // Live physical disk verification for every item that passed structural validation
  let extraConflicts = 0;
  const movedAwayLower = new Set<string>();
  for (const it of base.plan.items) {
    if (
      it.sourcePath &&
      (it.type === 'MOVE' ||
        it.type === 'RENAME' ||
        it.type === 'ARCHIVE' ||
        it.type === 'DUPLICATE_RESOLUTION' ||
        it.type === 'TRASH')
    ) {
      movedAwayLower.add(it.sourcePath.replace(/\\/g, '/').toLowerCase());
    }
  }

  const checkedItems: OperationItem[] = [];
  for (const item of base.plan.items) {
    if (item.status !== 'VALIDATED') {
      checkedItems.push(item);
      continue;
    }

    const liveConflicts: string[] = [];

    // Guard moving a folder into itself or descendant
    if (item.sourcePath && item.destinationPath) {
      const sLow = item.sourcePath.toLowerCase();
      const dLow = item.destinationPath.toLowerCase();
      if (dLow.startsWith(`${sLow}/`)) {
        liveConflicts.push('Cannot move a path into itself or its own descendant.');
      }
    }

    if (item.type === 'DELETE_PERMANENT' && !item.confirmedIrreversible) {
      liveConflicts.push(
        'Permanent deletion requires explicit irreversible human confirmation.'
      );
    }

    if (item.type !== 'CREATE_FOLDER' && item.sourcePath) {
      const srcExists = await fileExistsInHandle(rootHandle, item.sourcePath);
      if (!srcExists) {
        liveConflicts.push(`Source "${item.sourcePath}" no longer exists on disk.`);
      }
    }

    if (item.type !== 'DELETE_PERMANENT' && item.type !== 'CREATE_FOLDER') {
      const destExists = await fileExistsInHandle(rootHandle, item.destinationPath);
      if (destExists && !movedAwayLower.has(item.destinationPath.toLowerCase())) {
        liveConflicts.push(`Destination "${item.destinationPath}" already exists on disk.`);
      }
    }

    if (liveConflicts.length > 0) {
      extraConflicts++;
      checkedItems.push({
        ...item,
        status: 'CONFLICT',
        conflictDetail: liveConflicts.join(' '),
      });
    } else {
      checkedItems.push(item);
    }
  }

  const totalConflicts = base.conflictCount + extraConflicts;
  const isValid = checkedItems.length > 0 && totalConflicts === 0;
  const finalPlan: OperationPlan = {
    ...base.plan,
    state: isValid ? 'READY' : 'DRAFT',
    items: checkedItems,
  };

  return {
    plan: finalPlan,
    valid: isValid,
    conflictCount: totalConflicts,
    capability,
    auditEvents: base.auditEvents,
  };
}

export interface FileSystemExecutorBundle {
  executor: OperationExecutor;
  getResults: () => OperationResult[];
}

/**
 * Creates a real FileSystem Access API OperationExecutor that performs physical
 * operations, verifies every result on disk, and supports collision-safe LIFO rollback.
 */
export function createFileSystemOperationExecutor(
  rootHandle: FsHandleLike
): FileSystemExecutorBundle {
  const resultsByItemId = new Map<string, OperationResult>();

  const executor: OperationExecutor = {
    executeItem: async (item: OperationItem): Promise<OperationResult> => {
      const ts = Date.now();
      if (item.type === 'CREATE_FOLDER') {
        await ensureDirectoryInHandle(rootHandle, item.destinationPath);
        const exists = await directoryExistsInHandle(rootHandle, item.destinationPath);
        if (!exists) {
          throw new Error(`Directory creation verification failed for "${item.destinationPath}".`);
        }
        const res: OperationResult = {
          itemId: item.id,
          type: item.type,
          destinationPath: item.destinationPath,
          status: 'VERIFIED',
          verified: true,
          rollbackPossible: true,
          timestamp: ts,
        };
        resultsByItemId.set(item.id, res);
        return res;
      }

      if (!item.sourcePath) {
        throw new Error(`Operation ${item.type} requires a valid sourcePath.`);
      }

      if (item.type === 'COPY') {
        const verified = await copyFileInHandle(rootHandle, item.sourcePath, item.destinationPath);
        const res: OperationResult = {
          itemId: item.id,
          type: item.type,
          sourcePath: item.sourcePath,
          destinationPath: item.destinationPath,
          status: 'VERIFIED',
          verified: true,
          verifiedSizeBytes: verified.sizeBytes,
          verifiedFingerprint: verified.fingerprint,
          rollbackPossible: true,
          timestamp: ts,
        };
        resultsByItemId.set(item.id, res);
        return res;
      }

      if (item.type === 'DELETE_PERMANENT') {
        await permanentlyDeleteFileInHandle(
          rootHandle,
          item.sourcePath,
          Boolean(item.confirmedIrreversible)
        );
        const res: OperationResult = {
          itemId: item.id,
          type: item.type,
          sourcePath: item.sourcePath,
          destinationPath: item.destinationPath,
          status: 'VERIFIED',
          verified: true,
          rollbackPossible: false,
          timestamp: ts,
        };
        resultsByItemId.set(item.id, res);
        return res;
      }

      // MOVE, RENAME, ARCHIVE, DUPLICATE_RESOLUTION, TRASH
      const verified = await moveFileInHandle(rootHandle, item.sourcePath, item.destinationPath);
      const res: OperationResult = {
        itemId: item.id,
        type: item.type,
        sourcePath: item.sourcePath,
        destinationPath: item.destinationPath,
        status: 'VERIFIED',
        verified: true,
        verifiedSizeBytes: verified.sizeBytes,
        verifiedFingerprint: verified.fingerprint,
        rollbackPossible: true,
        timestamp: ts,
      };
      resultsByItemId.set(item.id, res);
      return res;
    },

    rollbackItem: async (record: RollbackRecord): Promise<void> => {
      if (record.type === 'DELETE_PERMANENT') {
        throw new Error('Permanent deletions are irreversible and cannot be rolled back.');
      }

      if (record.type === 'CREATE_FOLDER') {
        await removeEmptyFolderInHandle(rootHandle, record.destinationPath);
        return;
      }

      if (record.type === 'COPY') {
        await permanentlyDeleteFileInHandle(rootHandle, record.destinationPath, true);
        return;
      }

      if (!record.sourcePath) {
        throw new Error(`Rollback record for "${record.destinationPath}" is missing original sourcePath.`);
      }

      // Strict pre-restore collision check: NEVER silently overwrite a file at the original path!
      if (await fileExistsInHandle(rootHandle, record.sourcePath)) {
        throw new Error(
          `Rollback collision: "${record.sourcePath}" already exists on disk; refusing to overwrite.`
        );
      }

      await moveFileInHandle(rootHandle, record.destinationPath, record.sourcePath);
    },
  };

  return {
    executor,
    getResults: () => Array.from(resultsByItemId.values()),
  };
}

// ============================================================================
// 4. POST-EXECUTION WORKSPACE GRAPH SYNC & METADATA-ONLY REMOVAL
// ============================================================================

export function removeNodeFromGraphOnly(
  nodes: FileNode[],
  manualLinks: ManualLink[],
  relationships: SemanticRelationship[],
  nodeId: string
): {
  nodes: FileNode[];
  manualLinks: ManualLink[];
  relationships: SemanticRelationship[];
  removedNode: FileNode | null;
} {
  const removedNode = nodes.find((n) => n.id === nodeId) ?? null;
  if (!removedNode) {
    return { nodes, manualLinks, relationships, removedNode: null };
  }
  return {
    nodes: nodes.filter((n) => n.id !== nodeId),
    manualLinks: manualLinks.filter((l) => l.sourceId !== nodeId && l.targetId !== nodeId),
    relationships: relationships.filter((r) => r.sourceId !== nodeId && r.targetId !== nodeId),
    removedNode,
  };
}

function remapNodeLocation(
  node: FileNode,
  newRelativePath: string,
  orgConfig: OrganizationConfig,
  now: number,
  verifiedFingerprint?: string
): FileNode {
  const cleanRel = newRelativePath.replace(/\\/g, '/');
  const slashIdx = cleanRel.lastIndexOf('/');
  const nextName = slashIdx >= 0 ? cleanRel.slice(slashIdx + 1) : cleanRel;
  const nextFolder = slashIdx >= 0 ? cleanRel.slice(0, slashIdx) : '';
  const organized = isFileAlreadyOrganizedForLayer(
    { ...node, relativePath: cleanRel, folderPath: nextFolder, name: nextName },
    orgConfig
  );

  return {
    ...node,
    id: cleanRel,
    relativePath: cleanRel,
    folderPath: nextFolder,
    name: nextName,
    fingerprint: verifiedFingerprint ?? node.fingerprint,
    organizationStatus: organized ? 'ORGANIZED' : 'READY',
    intendedDestinationPath: computeIntendedLayerDestination(
      { ...node, relativePath: cleanRel, folderPath: nextFolder, name: nextName },
      orgConfig
    ),
    lastVerifiedAt: now,
    trashed: false,
    trashedFromPath: undefined,
    trashedAt: undefined,
  };
}

/**
 * Applies verified physical filesystem OperationResults to the workspace graph state,
 * preserving all human classifications, tags, locks, evidence, manual links, and relationships.
 */
export function applyVerifiedOperationResultsToWorkspace(params: {
  nodes: FileNode[];
  manualLinks: ManualLink[];
  relationships: SemanticRelationship[];
  results: OperationResult[];
  orgConfig?: OrganizationConfig;
  now?: number;
}): {
  nodes: FileNode[];
  manualLinks: ManualLink[];
  relationships: SemanticRelationship[];
  idRemap: Record<string, string>;
} {
  const orgConfig = params.orgConfig ?? DEFAULT_ORGANIZATION_CONFIG;
  const now = params.now ?? Date.now();
  const idRemap: Record<string, string> = {};
  const deletedIds = new Set<string>();

  let nextNodes = [...params.nodes];

  for (const res of params.results) {
    if (!res.verified || (res.status !== 'VERIFIED' && res.status !== 'EXECUTED')) continue;

    if (res.type === 'DELETE_PERMANENT' && res.sourcePath) {
      const match = nextNodes.find(
        (n) => n.relativePath.toLowerCase() === res.sourcePath!.toLowerCase()
      );
      if (match) {
        deletedIds.add(match.id);
        nextNodes = nextNodes.filter((n) => n.id !== match.id);
      }
      continue;
    }

    if (res.type === 'TRASH' && res.sourcePath) {
      nextNodes = nextNodes.map((n) => {
        if (n.relativePath.toLowerCase() !== res.sourcePath!.toLowerCase()) return n;
        const prevId = n.id;
        idRemap[prevId] = res.destinationPath;
        return {
          ...n,
          id: res.destinationPath,
          relativePath: res.destinationPath,
          folderPath: res.destinationPath.includes('/')
            ? res.destinationPath.slice(0, res.destinationPath.lastIndexOf('/'))
            : '',
          trashed: true,
          trashedFromPath: res.sourcePath,
          trashedAt: now,
          organizationStatus: 'UNORGANIZED',
          lastVerifiedAt: now,
        };
      });
      continue;
    }

    if (
      res.sourcePath &&
      (res.type === 'MOVE' ||
        res.type === 'RENAME' ||
        res.type === 'ARCHIVE' ||
        res.type === 'DUPLICATE_RESOLUTION')
    ) {
      nextNodes = nextNodes.map((n) => {
        if (n.relativePath.toLowerCase() !== res.sourcePath!.toLowerCase()) return n;
        const prevId = n.id;
        const updated = remapNodeLocation(
          n,
          res.destinationPath,
          orgConfig,
          now,
          res.verifiedFingerprint
        );
        if (prevId !== updated.id) {
          idRemap[prevId] = updated.id;
        }
        return updated;
      });
    }
  }

  const remapId = (id: string) => idRemap[id] ?? id;

  const nextManualLinks = params.manualLinks
    .filter((l) => !deletedIds.has(l.sourceId) && !deletedIds.has(l.targetId))
    .map((l) => ({
      ...l,
      sourceId: remapId(l.sourceId),
      targetId: remapId(l.targetId),
    }));

  const nextRelationships = params.relationships
    .filter((r) => !deletedIds.has(r.sourceId) && !deletedIds.has(r.targetId))
    .map((r) => ({
      ...r,
      sourceId: remapId(r.sourceId),
      targetId: remapId(r.targetId),
    }));

  return {
    nodes: nextNodes,
    manualLinks: nextManualLinks,
    relationships: nextRelationships,
    idRemap,
  };
}

/**
 * Reverses graph location updates after a verified LIFO rollback so FileNodes,
 * ManualLinks, and SemanticRelationships match physical disk paths cleanly.
 */
export function applyRollbackToWorkspace(params: {
  nodes: FileNode[];
  manualLinks: ManualLink[];
  relationships: SemanticRelationship[];
  rolledBackEntries: OperationJournalEntry[];
  orgConfig?: OrganizationConfig;
  now?: number;
}): {
  nodes: FileNode[];
  manualLinks: ManualLink[];
  relationships: SemanticRelationship[];
  idRemap: Record<string, string>;
} {
  const orgConfig = params.orgConfig ?? DEFAULT_ORGANIZATION_CONFIG;
  const now = params.now ?? Date.now();
  const idRemap: Record<string, string> = {};

  let nextNodes = [...params.nodes];
  for (const entry of params.rolledBackEntries) {
    if (entry.status !== 'ROLLED_BACK' || !entry.sourcePath) continue;
    nextNodes = nextNodes.map((n) => {
      if (n.relativePath.toLowerCase() !== entry.destinationPath.toLowerCase()) return n;
      const prevId = n.id;
      const restored = remapNodeLocation(n, entry.sourcePath!, orgConfig, now);
      if (prevId !== restored.id) {
        idRemap[prevId] = restored.id;
      }
      return restored;
    });
  }

  const remapId = (id: string) => idRemap[id] ?? id;
  return {
    nodes: nextNodes,
    manualLinks: params.manualLinks.map((l) => ({
      ...l,
      sourceId: remapId(l.sourceId),
      targetId: remapId(l.targetId),
    })),
    relationships: params.relationships.map((r) => ({
      ...r,
      sourceId: remapId(r.sourceId),
      targetId: remapId(r.targetId),
    })),
    idRemap,
  };
}

// ============================================================================
// 5. IDEMPOTENT RECONCILIATION FOR INTERRUPTED OPERATION PLANS
// ============================================================================

export async function reconcileInterruptedPlanAgainstFilesystem(
  plan: OperationPlan,
  rootHandle: FsHandleLike,
  now = Date.now()
): Promise<{
  plan: OperationPlan;
  verifiedCount: number;
  pendingCount: number;
  conflictCount: number;
  auditEvent: AuditEvent;
}> {
  let verifiedCount = 0;
  let pendingCount = 0;
  let conflictCount = 0;
  const reconciledItems: OperationItem[] = [];

  for (const item of plan.items) {
    if (item.status === 'VERIFIED' || item.status === 'ROLLED_BACK' || item.status === 'SKIPPED') {
      if (item.status === 'VERIFIED') verifiedCount++;
      reconciledItems.push(item);
      continue;
    }

    if (item.type === 'CREATE_FOLDER') {
      const exists = await directoryExistsInHandle(rootHandle, item.destinationPath);
      if (exists) {
        verifiedCount++;
        reconciledItems.push({ ...item, status: 'VERIFIED' });
      } else {
        pendingCount++;
        reconciledItems.push({ ...item, status: 'VALIDATED' });
      }
      continue;
    }

    if (item.type === 'DELETE_PERMANENT' && item.sourcePath) {
      const stillExists = await fileExistsInHandle(rootHandle, item.sourcePath);
      if (!stillExists) {
        verifiedCount++;
        reconciledItems.push({ ...item, status: 'VERIFIED' });
      } else {
        pendingCount++;
        reconciledItems.push({ ...item, status: 'VALIDATED' });
      }
      continue;
    }

    if (item.sourcePath) {
      const srcExists = await fileExistsInHandle(rootHandle, item.sourcePath);
      const destExists = await fileExistsInHandle(rootHandle, item.destinationPath);

      if (!srcExists && destExists) {
        // Move already succeeded on disk before interruption — mark VERIFIED without duplicating!
        verifiedCount++;
        reconciledItems.push({ ...item, status: 'VERIFIED' });
      } else if (srcExists && !destExists) {
        // Not executed yet — safe to resume or cancel
        pendingCount++;
        reconciledItems.push({ ...item, status: 'VALIDATED' });
      } else if (srcExists && destExists) {
        // Both exist (interrupted mid copy-then-delete) — surface explicit conflict for human review
        conflictCount++;
        reconciledItems.push({
          ...item,
          status: 'CONFLICT',
          conflictDetail:
            'Both source and destination exist on disk after interruption. Inspect before retrying.',
        });
      } else {
        conflictCount++;
        reconciledItems.push({
          ...item,
          status: 'FAILED',
          errorMessage: 'Neither source nor destination found on disk during reconciliation.',
        });
      }
    } else {
      reconciledItems.push(item);
    }
  }

  const nextState: OperationPlan['state'] =
    conflictCount > 0
      ? 'PARTIALLY_COMPLETED'
      : pendingCount === 0
        ? 'COMPLETED'
        : verifiedCount > 0
          ? 'PARTIALLY_COMPLETED'
          : 'APPROVED';

  const updatedPlan: OperationPlan = {
    ...plan,
    state: nextState,
    items: reconciledItems,
    verifiedAt: now,
  };

  const auditEvent = createAuditEvent({
    category: 'OPERATION',
    action: 'OPERATION_PLAN_RECONCILED',
    actor: 'SYSTEM',
    targetId: plan.id,
    fromState: plan.state,
    toState: nextState,
    detail: `Reconciled interrupted plan "${plan.title}": ${verifiedCount} verified on disk, ${pendingCount} pending, ${conflictCount} conflict(s).`,
    now,
  });

  return { plan: updatedPlan, verifiedCount, pendingCount, conflictCount, auditEvent };
}
