import {
  AuditEvent,
  FileNode,
  FolderRule,
  ScanCheckpoint,
  ScanSession,
  WorkspacePersistedState,
} from '../types/graph';
import { serializeWorkspaceForExport } from './migrations';
import {
  computeFileFingerprint,
  createScanExecutionController,
  DEFAULT_SCAN_BATCH_SIZE,
  DEFAULT_SCAN_QUEUE_CAP,
  discoverFilesFromFileList,
  FsHandleLike,
  FsWritableLike,
  makeNodeKey,
  MAX_SCAN_FILES,
  runIncrementalDirectoryScan,
  runManagedScanPipeline,
  ScanCommitFailureMode,
  ScanExecutionController,
  SIDECAR_FILENAME,
} from './processPipeline';
import { revalidateDirectoryPermission } from './scanRecovery';

export {
  computeFileFingerprint,
  createScanExecutionController,
  DEFAULT_SCAN_BATCH_SIZE,
  DEFAULT_SCAN_QUEUE_CAP,
  makeNodeKey,
  MAX_SCAN_FILES,
  runIncrementalDirectoryScan,
  SIDECAR_FILENAME,
  type FsHandleLike,
  type FsWritableLike,
  type ScanCommitFailureMode,
  type ScanExecutionController,
};

export interface ScanResult {
  rootName: string;
  nodes: FileNode[];
  skippedCount: number;
  capped: boolean;
  idRemap: Record<string, string>;
  fileAccessors: Map<string, () => Promise<File>>;
  directoryHandle?: FsHandleLike;
  sidecarBackup?: WorkspacePersistedState;
  // Phase 2 Process & State Foundation + V01.16 Checkpointing
  session?: ScanSession;
  auditEvents?: AuditEvent[];
  checkpoint?: ScanCheckpoint;
  commitError?: string;
  peakQueueLength?: number;
  committedBatchCount?: number;
}

export interface ScanRunOptions {
  controller?: ScanExecutionController;
  batchSize?: number;
  maxQueueSize?: number;
  maxFiles?: number;
  ignoreFolders?: string[];
  commitFailureMode?: ScanCommitFailureMode;
  onDiscoverProgress?: (discoveredCount: number, activeDirectory?: string) => void;
  resumeCheckpoint?: ScanCheckpoint;
  existingNodes?: FileNode[];
  onCheckpoint?: (
    checkpoint: ScanCheckpoint,
    batchNodes: FileNode[],
    session: ScanSession,
    allCommittedNodes?: FileNode[]
  ) => Promise<void> | void;
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FsHandleLike>;
}

async function scanDirectoryHandleInternal(
  rootHandle: FsHandleLike,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number, session?: ScanSession) => void,
  options?: ScanRunOptions
): Promise<ScanResult> {
  // Streaming, bounded-memory discovery + Stages 4 -> 5 -> 8 + atomic batch checkpointing
  const result = await runIncrementalDirectoryScan(rootHandle, {
    folderRules,
    existingPreservedMap,
    onProgress: onProgress ? (count, session) => onProgress(count, session) : undefined,
    onDiscoverProgress: options?.onDiscoverProgress,
    controller: options?.controller,
    batchSize: options?.batchSize,
    maxQueueSize: options?.maxQueueSize,
    maxFiles: options?.maxFiles,
    ignoreFolders: options?.ignoreFolders,
    commitFailureMode: options?.commitFailureMode,
    onCheckpoint: options?.onCheckpoint,
    resumeCheckpoint: options?.resumeCheckpoint,
    existingNodes: options?.existingNodes,
  });

  return {
    rootName: result.rootName,
    nodes: result.nodes,
    skippedCount: result.skippedCount,
    capped: result.capped,
    idRemap: result.idRemap,
    fileAccessors: result.fileAccessors,
    directoryHandle: result.directoryHandle,
    sidecarBackup: result.sidecarBackup,
    session: result.session,
    auditEvents: result.auditEvents,
    checkpoint: result.checkpoint,
    commitError: result.commitError,
    peakQueueLength: result.peakQueueLength,
    committedBatchCount: result.committedBatchCount,
  };
}

/**
 * Explicitly writes `.braun-graph.json` inside a mounted native directory handle.
 * Requests `readwrite` permission ONLY when invoked by a direct user button click.
 */
export async function writeSidecarBackupToDirectory(
  rootHandle: FsHandleLike,
  state: WorkspacePersistedState
): Promise<void> {
  if (typeof rootHandle.getFileHandle !== 'function') {
    throw new Error('Mounted folder handle does not support writing files.');
  }

  const perm = await revalidateDirectoryPermission(rootHandle, 'readwrite', true);
  if (perm !== 'granted') {
    throw new Error('Folder write permission was not granted.');
  }

  const fileHandle = await rootHandle.getFileHandle(SIDECAR_FILENAME, { create: true });
  if (typeof fileHandle.createWritable !== 'function') {
    throw new Error('Browser does not support FileSystemWritableFileStream.');
  }
  const writable = await fileHandle.createWritable();
  try {
    const portable = serializeWorkspaceForExport(state);
    await writable.write(JSON.stringify(portable, null, 2));
  } finally {
    await writable.close();
  }
}

export async function scanWithDirectoryPicker(
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number, session?: ScanSession) => void,
  controllerOrOptions?: ScanExecutionController | ScanRunOptions
): Promise<ScanResult> {
  const win = window as WindowWithDirectoryPicker;
  if (typeof win.showDirectoryPicker !== 'function') {
    const err = new Error('Directory Picker API unavailable');
    err.name = 'NotSupportedError';
    throw err;
  }

  const options: ScanRunOptions =
    controllerOrOptions && 'isCancelled' in controllerOrOptions
      ? { controller: controllerOrOptions }
      : (controllerOrOptions ?? {});

  const rootHandle = await win.showDirectoryPicker({ mode: 'read' });
  return scanDirectoryHandleInternal(
    rootHandle,
    folderRules,
    existingPreservedMap,
    onProgress,
    options
  );
}

export async function rescanFromDirectoryHandle(
  rootHandle: FsHandleLike,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number, session?: ScanSession) => void,
  controllerOrOptions?: ScanExecutionController | ScanRunOptions
): Promise<ScanResult> {
  const perm = await revalidateDirectoryPermission(rootHandle, 'read', true);
  if (perm !== 'granted') {
    throw new Error('Folder read permission was not granted.');
  }

  const options: ScanRunOptions =
    controllerOrOptions && 'isCancelled' in controllerOrOptions
      ? { controller: controllerOrOptions }
      : (controllerOrOptions ?? {});

  return scanDirectoryHandleInternal(
    rootHandle,
    folderRules,
    existingPreservedMap,
    onProgress,
    options
  );
}

export async function resumeScanFromDirectoryHandle(
  rootHandle: FsHandleLike,
  checkpoint: ScanCheckpoint,
  existingNodes: FileNode[],
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number, session?: ScanSession) => void,
  options?: Omit<ScanRunOptions, 'resumeCheckpoint' | 'existingNodes'>
): Promise<ScanResult> {
  return rescanFromDirectoryHandle(rootHandle, folderRules, existingPreservedMap, onProgress, {
    ...options,
    resumeCheckpoint: checkpoint,
    existingNodes,
  });
}

export async function scanFromFileList(
  fileList: FileList,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number, session?: ScanSession) => void,
  controllerOrOptions?: ScanExecutionController | ScanRunOptions
): Promise<ScanResult> {
  const options: ScanRunOptions =
    controllerOrOptions && 'isCancelled' in controllerOrOptions
      ? { controller: controllerOrOptions }
      : (controllerOrOptions ?? {});

  // Stage 3: Pure File Discovery (unbounded)
  const discovery = await discoverFilesFromFileList(fileList, options.controller, {
    ignoreFolders: options.ignoreFolders,
  });

  // Stages 4 -> 5 -> 8 coordinated under explicit ScanSession state machine
  const result = await runManagedScanPipeline(discovery, {
    folderRules,
    existingPreservedMap,
    onProgress: onProgress ? (count, session) => onProgress(count, session) : undefined,
    controller: options.controller,
    batchSize: options.batchSize,
    onCheckpoint: options.onCheckpoint,
    resumeCheckpoint: options.resumeCheckpoint,
    existingNodes: options.existingNodes,
  });

  return {
    rootName: result.rootName,
    nodes: result.nodes,
    skippedCount: result.skippedCount,
    capped: result.capped,
    idRemap: result.idRemap,
    fileAccessors: result.fileAccessors,
    sidecarBackup: result.sidecarBackup,
    session: result.session,
    auditEvents: result.auditEvents,
    checkpoint: result.checkpoint,
  };
}
