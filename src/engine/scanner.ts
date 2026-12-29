import { AuditEvent, FileNode, FolderRule, ScanSession, WorkspacePersistedState } from '../types/graph';
import { serializeWorkspaceForExport } from './migrations';
import {
  computeFileFingerprint,
  discoverFilesFromDirectoryHandle,
  discoverFilesFromFileList,
  FsHandleLike,
  FsWritableLike,
  makeNodeKey,
  MAX_SCAN_FILES,
  runManagedScanPipeline,
  ScanExecutionController,
  SIDECAR_FILENAME,
} from './processPipeline';

export {
  computeFileFingerprint,
  makeNodeKey,
  MAX_SCAN_FILES,
  SIDECAR_FILENAME,
  type FsHandleLike,
  type FsWritableLike,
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
  // Phase 2 Process & State Foundation
  session?: ScanSession;
  auditEvents?: AuditEvent[];
}

interface WindowWithDirectoryPicker extends Window {
  showDirectoryPicker?: (options?: { mode?: 'read' | 'readwrite' }) => Promise<FsHandleLike>;
}

async function scanDirectoryHandleInternal(
  rootHandle: FsHandleLike,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number) => void,
  controller?: ScanExecutionController
): Promise<ScanResult> {
  // Stage 3: Pure File Discovery
  const discovery = await discoverFilesFromDirectoryHandle(rootHandle, controller);

  // Stages 4 -> 5 -> 8 coordinated under explicit ScanSession state machine
  const result = await runManagedScanPipeline(discovery, {
    folderRules,
    existingPreservedMap,
    onProgress: onProgress ? (count) => onProgress(count) : undefined,
    controller,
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

  if (typeof rootHandle.queryPermission === 'function') {
    let perm = await rootHandle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted' && typeof rootHandle.requestPermission === 'function') {
      perm = await rootHandle.requestPermission({ mode: 'readwrite' });
    }
    if (perm !== 'granted') {
      throw new Error('Folder write permission was not granted.');
    }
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
  onProgress?: (scanned: number) => void,
  controller?: ScanExecutionController
): Promise<ScanResult> {
  const win = window as WindowWithDirectoryPicker;
  if (typeof win.showDirectoryPicker !== 'function') {
    const err = new Error('Directory Picker API unavailable');
    err.name = 'NotSupportedError';
    throw err;
  }

  const rootHandle = await win.showDirectoryPicker({ mode: 'read' });
  return scanDirectoryHandleInternal(
    rootHandle,
    folderRules,
    existingPreservedMap,
    onProgress,
    controller
  );
}

export async function rescanFromDirectoryHandle(
  rootHandle: FsHandleLike,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number) => void,
  controller?: ScanExecutionController
): Promise<ScanResult> {
  if (typeof rootHandle.queryPermission === 'function') {
    let perm = await rootHandle.queryPermission({ mode: 'read' });
    if (perm !== 'granted' && typeof rootHandle.requestPermission === 'function') {
      perm = await rootHandle.requestPermission({ mode: 'read' });
    }
    if (perm !== 'granted') {
      throw new Error('Folder read permission was not granted.');
    }
  }

  return scanDirectoryHandleInternal(
    rootHandle,
    folderRules,
    existingPreservedMap,
    onProgress,
    controller
  );
}

export async function scanFromFileList(
  fileList: FileList,
  folderRules: FolderRule[],
  existingPreservedMap: Map<string, FileNode>,
  onProgress?: (scanned: number) => void,
  controller?: ScanExecutionController
): Promise<ScanResult> {
  // Stage 3: Pure File Discovery
  const discovery = await discoverFilesFromFileList(fileList, controller);

  // Stages 4 -> 5 -> 8 coordinated under explicit ScanSession state machine
  const result = await runManagedScanPipeline(discovery, {
    folderRules,
    existingPreservedMap,
    onProgress: onProgress ? (count) => onProgress(count) : undefined,
    controller,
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
  };
}
