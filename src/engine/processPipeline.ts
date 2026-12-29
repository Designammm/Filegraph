import {
  assignDynamicSuggestedJd,
  classifyRawFile,
  getExtension,
  matchFolderRule,
  RawFileInput,
  shouldIgnorePath,
} from './classifier';
import { evaluateClassificationWithEvidence } from './classificationEngine';
import {
  AnalyzedFileEvidence,
  analyzeExtractedFile,
} from './evidenceExtractor';
import { deriveStableAssetId } from './migrations';
import { parseImportedWorkspaceJson } from './storage';
import {
  createAuditEvent,
  transitionFileProcessingState,
  transitionScanSession,
} from './stateMachine';
import {
  AuditEvent,
  FileNode,
  FileProcessingState,
  FolderRule,
  ScanCheckpoint,
  ScanSession,
  TEXT_EXTENSIONS,
  WorkspacePersistedState,
} from '../types/graph';

export const MAX_SCAN_FILES = Number.POSITIVE_INFINITY;
export const DEFAULT_SCAN_BATCH_SIZE = 200;
export const DEFAULT_SCAN_QUEUE_CAP = 600;
export const SIDECAR_FILENAME = '.braun-graph.json';

const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_SIDECAR_BYTES = 25 * 1024 * 1024; // 25MB safety cap
const TEXT_SLICE_BYTES = 8192; // First 8KB offline read
const FINGERPRINT_SLICE_BYTES = 4096; // 4KB head + 4KB tail
const YIELD_INTERVAL = 50;

export interface FsWritableLike {
  write: (data: string | Blob | ArrayBuffer | Uint8Array) => Promise<void>;
  close: () => Promise<void>;
}

export interface FsHandleLike {
  kind: 'file' | 'directory';
  name: string;
  getFile?: () => Promise<File>;
  getFileHandle?: (name: string, options?: { create?: boolean }) => Promise<FsHandleLike>;
  getDirectoryHandle?: (name: string, options?: { create?: boolean }) => Promise<FsHandleLike>;
  removeEntry?: (name: string, options?: { recursive?: boolean }) => Promise<void>;
  move?: (targetDir: FsHandleLike, newName?: string) => Promise<void>;
  createWritable?: () => Promise<FsWritableLike>;
  values?: () => AsyncIterable<FsHandleLike>;
  queryPermission?: (descriptor: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

// ============================================================================
// EXPLICIT PIPELINE STAGE DATA CONTRACTS
// ============================================================================

export type PipelineStageId =
  | 'WORKSPACE_INITIALIZATION'
  | 'DIRECTORY_MOUNTING'
  | 'FILE_DISCOVERY'
  | 'FILE_METADATA_EXTRACTION'
  | 'CONTENT_EXTRACTION'
  | 'CONTENT_REPRESENTATION'
  | 'EVIDENCE_GENERATION'
  | 'CLASSIFICATION'
  | 'RELATIONSHIP_DISCOVERY'
  | 'HUMAN_REVIEW'
  | 'GRAPH_UPDATE'
  | 'PERSISTENCE_AUDIT';

/** Stage 3 Output: Pure discovered file entry (no content read yet) */
export interface DiscoveredFileEntry {
  relativePath: string;
  name: string;
  rootName: string;
  getFile: () => Promise<File>;
  processingState: FileProcessingState;
}

export interface FileDiscoveryResult {
  rootName: string;
  discovered: DiscoveredFileEntry[];
  skippedCount: number;
  capped: boolean;
  directoryHandle?: FsHandleLike;
  sidecarBackup?: WorkspacePersistedState;
  /** True when cooperative pause halted discovery before full tree enumeration */
  paused?: boolean;
  /** Unvisited directory paths remaining when discovery paused */
  pendingDirectories?: string[];
  /** Directories skipped due to permission or read errors */
  inaccessibleDirectories?: string[];
}

/** Stage 4 Output: Extracted file metadata + content fingerprint */
export interface ExtractedFileMetadata {
  entry: DiscoveredFileEntry;
  file: File;
  ext: string;
  sizeBytes: number;
  lastModified: number;
  fingerprint: string;
  assetId: string;
  processingState: FileProcessingState;
}

/** Stage 5 Output: Bounded offline text extraction (never corrupts metadata on failure) */
export interface ExtractedFileContent {
  metadata: ExtractedFileMetadata;
  textContent?: string;
  contentExtracted: boolean;
  contentError?: string;
  processingState: FileProcessingState;
}

/**
 * Cooperative controller allowing callers (UI or tests) to pause, resume, or
 * cancel a running scan session safely without corrupting workspace data.
 */
export interface ScanExecutionController {
  isPaused: () => boolean;
  isCancelled: () => boolean;
  pause: () => void;
  resume: () => void;
  cancel: () => void;
}

export function createScanExecutionController(): ScanExecutionController {
  let paused = false;
  let cancelled = false;
  return {
    isPaused: () => paused,
    isCancelled: () => cancelled,
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
    },
    cancel: () => {
      cancelled = true;
    },
  };
}

export interface ManagedScanResult {
  rootName: string;
  nodes: FileNode[];
  skippedCount: number;
  capped: boolean;
  idRemap: Record<string, string>;
  fileAccessors: Map<string, () => Promise<File>>;
  directoryHandle?: FsHandleLike;
  sidecarBackup?: WorkspacePersistedState;
  session: ScanSession;
  auditEvents: AuditEvent[];
  /** Remaining unprocessed entries when paused so callers can resume seamlessly */
  remainingEntries?: DiscoveredFileEntry[];
  /** Latest durably committed checkpoint snapshot (non-null when paused/interrupted; undefined when completed/cancelled) */
  checkpoint?: ScanCheckpoint;
  /** Non-null when a batch commit failed due to storage/quota error (checkpoint never advanced past last durable commit) */
  commitError?: string;
  /** Peak in-memory discovery work-queue depth observed during this scan run */
  peakQueueLength?: number;
  /** Number of durably committed batches during this scan run */
  committedBatchCount?: number;
}

export type ScanCommitFailureMode = 'pause' | 'throw';

export interface ManagedScanOptions {
  folderRules: FolderRule[];
  existingPreservedMap: Map<string, FileNode>;
  onProgress?: (scanned: number, session: ScanSession) => void;
  onDiscoverProgress?: (discoveredCount: number, activeDirectory?: string) => void;
  controller?: ScanExecutionController;
  /** Batch size for incremental checkpoint persistence (defaults to 200) */
  batchSize?: number;
  /** Bounded in-memory discovery work-queue ceiling (defaults to 600, always >= batchSize) */
  maxQueueSize?: number;
  /** Optional safety ceiling; defaults to unbounded (Number.POSITIVE_INFINITY) */
  maxFiles?: number;
  /** Additional workspace-relative folder names to ignore (e.g. custom trashFolder) */
  ignoreFolders?: string[];
  /** Behavior when onCheckpoint/storage commit throws (defaults to 'pause' to preserve last committed batch) */
  commitFailureMode?: ScanCommitFailureMode;
  /**
   * Called after every batch and on pause so caller can persist processed nodes,
   * scan session state, and checkpoint atomically. A checkpoint ONLY advances after
   * this callback resolves without error.
   */
  onCheckpoint?: (
    checkpoint: ScanCheckpoint,
    batchNodes: FileNode[],
    session: ScanSession,
    allCommittedNodes?: FileNode[]
  ) => Promise<void> | void;
  /** Optional persisted ScanCheckpoint to resume after reload/restart without duplicating files */
  resumeCheckpoint?: ScanCheckpoint;
  /** Previously persisted nodes for this workspace when resuming from a ScanCheckpoint */
  existingNodes?: FileNode[];
  /** Optional in-memory resume state from a previously PAUSED ManagedScanResult */
  resumeFrom?: {
    session: ScanSession;
    processedNodes: FileNode[];
    idRemap: Record<string, string>;
    fileAccessors: Map<string, () => Promise<File>>;
    auditEvents: AuditEvent[];
  };
}

export function makeNodeKey(rootName: string, relativePath: string): string {
  return `${rootName}::${relativePath}`;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ============================================================================
// SHARED DETERMINISTIC FINGERPRINT & PRESERVATION HELPERS
// ============================================================================

/**
 * Fast offline 64-bit FNV-1a content fingerprint hashing size + first 4KB + last 4KB.
 * Deliberately excludes filename/path so moves and renames preserve node identity.
 */
export async function computeFileFingerprint(file: File): Promise<string> {
  const FNV_OFFSET = 0xcbf29ce484222325n;
  const FNV_PRIME = 0x100000001b3n;
  const MASK_64 = 0xffffffffffffffffn;

  let hash = FNV_OFFSET;

  const mixBytes = (bytes: Uint8Array) => {
    for (let i = 0; i < bytes.length; i++) {
      hash ^= BigInt(bytes[i]);
      hash = (hash * FNV_PRIME) & MASK_64;
    }
  };

  let sizeVal = BigInt(file.size);
  for (let i = 0; i < 8; i++) {
    hash ^= sizeVal & 0xffn;
    hash = (hash * FNV_PRIME) & MASK_64;
    sizeVal >>= 8n;
  }

  try {
    const headBuf = await file.slice(0, FINGERPRINT_SLICE_BYTES).arrayBuffer();
    mixBytes(new Uint8Array(headBuf));

    if (file.size > FINGERPRINT_SLICE_BYTES) {
      const tailStart = Math.max(0, file.size - FINGERPRINT_SLICE_BYTES);
      const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
      mixBytes(new Uint8Array(tailBuf));
    }
  } catch {
    // Fallback to size-only hash if slice read fails
  }

  return hash.toString(16).padStart(16, '0');
}

interface PreservationIndex {
  byKey: Map<string, FileNode>;
  byFingerprint: Map<string, FileNode[]>;
  claimedIds: Set<string>;
}

function buildPreservationIndex(
  rootName: string,
  existingPreservedMap: Map<string, FileNode>
): PreservationIndex {
  const byKey = new Map<string, FileNode>();
  const byFingerprint = new Map<string, FileNode[]>();

  for (const [key, node] of existingPreservedMap.entries()) {
    byKey.set(key, node);
    if (node.rootName === rootName && node.fingerprint && node.sizeBytes > 0) {
      const list = byFingerprint.get(node.fingerprint) || [];
      list.push(node);
      byFingerprint.set(node.fingerprint, list);
    }
  }

  return { byKey, byFingerprint, claimedIds: new Set<string>() };
}

function resolvePreservedNode(
  rootName: string,
  relPath: string,
  sizeBytes: number,
  fingerprint: string,
  index: PreservationIndex,
  idRemap: Record<string, string>
): FileNode | null {
  const exactKey = makeNodeKey(rootName, relPath);
  const exact = index.byKey.get(exactKey);
  if (
    exact &&
    !index.claimedIds.has(exact.id) &&
    (exact.locked || exact.userModified || exact.verified)
  ) {
    index.claimedIds.add(exact.id);
    return exact;
  }

  if (sizeBytes > 0 && fingerprint) {
    const candidates = index.byFingerprint.get(fingerprint);
    if (candidates) {
      const match = candidates.find(
        (c) => !index.claimedIds.has(c.id) && (c.locked || c.userModified || c.verified)
      );
      if (match) {
        index.claimedIds.add(match.id);
        if (match.id !== relPath) {
          idRemap[match.id] = relPath;
        }
        return match;
      }
    }
  }

  return null;
}

export function mergePreservedMetadata(fresh: FileNode, existing: FileNode): FileNode {
  return {
    ...fresh,
    domainLayer: existing.domainLayer,
    paraStatus: existing.paraStatus,
    johnnyDecimal: existing.johnnyDecimal,
    suggestedJd: existing.suggestedJd,
    gtdState: existing.gtdState,
    damMeta: existing.damMeta
      ? { ...existing.damMeta, sizeBytes: fresh.sizeBytes }
      : fresh.damMeta,
    tags: existing.tags,
    confidence: existing.confidence,
    confidenceReason: existing.confidenceReason,
    locked: existing.locked,
    pinned: existing.pinned,
    fx: existing.fx,
    fy: existing.fy,
    userModified: existing.userModified,
    trashed: existing.trashed,
    trashedFromPath: existing.trashedFromPath,
    trashedAt: existing.trashedAt,
    organizationStatus: existing.organizationStatus,
    intendedDestinationPath: existing.intendedDestinationPath,
    lastVerifiedAt: existing.lastVerifiedAt,
    assetId: deriveStableAssetId({
      assetId: existing.assetId,
      fingerprint: fresh.fingerprint || existing.fingerprint,
      rootName: fresh.rootName,
      relativePath: fresh.relativePath,
      id: fresh.id,
    }),
    processingState: existing.processingState,
    verified: typeof existing.verified === 'boolean' ? existing.verified : existing.locked,
    representations:
      existing.representations &&
      existing.representations.length > 0 &&
      (!fresh.fingerprint || !existing.fingerprint || fresh.fingerprint === existing.fingerprint)
        ? existing.representations
        : fresh.representations && fresh.representations.length > 0
          ? fresh.representations
          : existing.representations,
    facts:
      existing.facts &&
      existing.facts.length > 0 &&
      (!fresh.fingerprint || !existing.fingerprint || fresh.fingerprint === existing.fingerprint)
        ? existing.facts
        : fresh.facts && fresh.facts.length > 0
          ? fresh.facts
          : existing.facts,
    classificationHistory: existing.classificationHistory,
  };
}

// ============================================================================
// STAGE 3: FILE DISCOVERY (SEPARATED FROM METADATA & CONTENT EXTRACTION)
// ============================================================================

export interface FileDiscoveryOptions {
  /** Optional safety ceiling; defaults to unbounded (Number.POSITIVE_INFINITY) */
  maxFiles?: number;
  /** Additional workspace-relative folder names to ignore (e.g. custom trashFolder) */
  ignoreFolders?: string[];
  onDiscoverProgress?: (discoveredCount: number) => void;
}

export async function discoverFilesFromDirectoryHandle(
  rootHandle: FsHandleLike,
  controller?: ScanExecutionController,
  options?: FileDiscoveryOptions
): Promise<FileDiscoveryResult> {
  const rootName = rootHandle.name || 'Local_Folder';
  const maxFiles = options?.maxFiles ?? MAX_SCAN_FILES;
  const extraIgnored = new Set(
    (options?.ignoreFolders ?? []).map((f) => f.replace(/\\/g, '/').toLowerCase()).filter(Boolean)
  );
  const discovered: DiscoveredFileEntry[] = [];
  const inaccessibleDirectories: string[] = [];
  let skippedCount = 0;
  let capped = false;
  let paused = false;
  let sidecarBackup: WorkspacePersistedState | undefined;

  // Fair BFS traversal so top-level & shallow folders discover before deep trees
  const queue: Array<{ dir: FsHandleLike; prefix: string }> = [{ dir: rootHandle, prefix: '' }];
  let visitedEntries = 0;

  while (queue.length > 0 && !capped) {
    if (controller?.isCancelled()) break;
    if (controller?.isPaused()) {
      paused = true;
      break;
    }
    const current = queue.shift()!;
    const { dir, prefix } = current;
    if (!dir.values) continue;

    const childDirs: Array<{ dir: FsHandleLike; prefix: string }> = [];

    try {
      for await (const entry of dir.values()) {
        if (controller?.isCancelled()) break;
        if (controller?.isPaused()) {
          paused = true;
          break;
        }
        visitedEntries++;
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

        // Auto-detect root-level portable sidecar backup without indexing it as a graph node
        if (
          !prefix &&
          entry.kind === 'file' &&
          entry.name.toLowerCase() === SIDECAR_FILENAME &&
          entry.getFile
        ) {
          try {
            const sidecarFile = await entry.getFile();
            if (sidecarFile.size <= MAX_SIDECAR_BYTES) {
              const rawText = await sidecarFile.text();
              sidecarBackup = parseImportedWorkspaceJson(rawText);
            }
          } catch {
            // Ignore malformed sidecar JSON
          }
          continue;
        }

        const relLower = relPath.toLowerCase();
        if (
          shouldIgnorePath(relPath) ||
          extraIgnored.has(relLower) ||
          extraIgnored.has(entry.name.toLowerCase())
        ) {
          skippedCount++;
          continue;
        }

        if (entry.kind === 'directory') {
          childDirs.push({ dir: entry, prefix: relPath });
        } else if (entry.kind === 'file' && entry.getFile) {
          if (discovered.length >= maxFiles) {
            capped = true;
            break;
          }
          const fileHandle = entry;
          discovered.push({
            relativePath: relPath,
            name: entry.name,
            rootName,
            getFile: () => fileHandle.getFile!(),
            processingState: 'DISCOVERED',
          });
          if (options?.onDiscoverProgress && discovered.length % 250 === 0) {
            options.onDiscoverProgress(discovered.length);
          }
        }

        if (visitedEntries % 250 === 0) {
          await yieldToEventLoop();
        }
      }
    } catch {
      inaccessibleDirectories.push(prefix || '.');
      skippedCount++;
      continue;
    }

    if (paused) {
      queue.unshift(current);
      break;
    }

    if (!capped && !controller?.isCancelled()) {
      for (const sub of childDirs) {
        queue.push(sub);
      }
    }
  }

  return {
    rootName,
    discovered,
    skippedCount,
    capped,
    directoryHandle: rootHandle,
    sidecarBackup,
    paused,
    pendingDirectories: queue.map((q) => q.prefix),
    inaccessibleDirectories,
  };
}

export async function discoverFilesFromFileList(
  fileList: FileList,
  controller?: ScanExecutionController,
  options?: FileDiscoveryOptions
): Promise<FileDiscoveryResult> {
  const rawFiles = Array.from(fileList);
  const maxFiles = options?.maxFiles ?? MAX_SCAN_FILES;
  const extraIgnored = new Set(
    (options?.ignoreFolders ?? []).map((f) => f.replace(/\\/g, '/').toLowerCase()).filter(Boolean)
  );
  if (rawFiles.length === 0) {
    return {
      rootName: 'Selected_Folder',
      discovered: [],
      skippedCount: 0,
      capped: false,
    };
  }

  const firstRel =
    (rawFiles[0] as File & { webkitRelativePath?: string }).webkitRelativePath || rawFiles[0].name;
  const firstSegments = firstRel.replace(/\\/g, '/').split('/').filter(Boolean);
  const rootName = firstSegments.length > 1 ? firstSegments[0] : 'Local_Folder';

  const normalized = rawFiles.map((file) => {
    const fullRel = (
      (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    ).replace(/\\/g, '/');
    const segments = fullRel.split('/').filter(Boolean);
    const relPath =
      segments.length > 1 && segments[0] === rootName ? segments.slice(1).join('/') : fullRel;
    return { file, relPath, depth: relPath.split('/').length };
  });
  normalized.sort((a, b) => a.depth - b.depth || a.relPath.localeCompare(b.relPath));

  const discovered: DiscoveredFileEntry[] = [];
  let skippedCount = 0;
  let capped = false;
  let sidecarBackup: WorkspacePersistedState | undefined;

  for (let i = 0; i < normalized.length; i++) {
    const { file, relPath } = normalized[i];
    if (controller?.isCancelled()) break;

    if (relPath.toLowerCase() === SIDECAR_FILENAME) {
      try {
        if (file.size <= MAX_SIDECAR_BYTES) {
          const rawText = await file.text();
          sidecarBackup = parseImportedWorkspaceJson(rawText);
        }
      } catch {
        // Ignore malformed sidecar JSON
      }
      continue;
    }

    const relLower = relPath.toLowerCase();
    const topSeg = relLower.split('/')[0];
    if (!relPath || shouldIgnorePath(relPath) || extraIgnored.has(relLower) || extraIgnored.has(topSeg)) {
      skippedCount++;
      continue;
    }

    if (discovered.length >= maxFiles) {
      capped = true;
      break;
    }

    discovered.push({
      relativePath: relPath,
      name: file.name,
      rootName,
      getFile: () => Promise.resolve(file),
      processingState: 'DISCOVERED',
    });

    if (i > 0 && i % 500 === 0) {
      await yieldToEventLoop();
    }
  }

  return {
    rootName,
    discovered,
    skippedCount,
    capped,
    sidecarBackup,
  };
}

// ============================================================================
// STAGE 4: FILE METADATA EXTRACTION
// ============================================================================

export async function extractFileMetadata(
  entry: DiscoveredFileEntry
): Promise<ExtractedFileMetadata> {
  const file = await entry.getFile();
  const ext = getExtension(file.name);
  const fingerprint = await computeFileFingerprint(file);
  const assetId = deriveStableAssetId({
    id: entry.relativePath,
    relativePath: entry.relativePath,
    rootName: entry.rootName,
    fingerprint,
  });

  const transitioned = transitionFileProcessingState(entry.processingState, 'METADATA_EXTRACTED', {
    targetId: entry.relativePath,
  });

  return {
    entry,
    file,
    ext,
    sizeBytes: file.size,
    lastModified: file.lastModified,
    fingerprint,
    assetId,
    processingState: transitioned.state,
  };
}

// ============================================================================
// STAGE 5: BOUNDED OFFLINE CONTENT EXTRACTION
// ============================================================================

export async function extractFileContent(
  metadata: ExtractedFileMetadata
): Promise<ExtractedFileContent> {
  if (!TEXT_EXTENSIONS.has(metadata.ext) || metadata.sizeBytes > MAX_TEXT_READ_BYTES) {
    return {
      metadata,
      textContent: undefined,
      contentExtracted: false,
      processingState: metadata.processingState,
    };
  }

  try {
    const textContent = await metadata.file.slice(0, TEXT_SLICE_BYTES).text();
    const transitioned = transitionFileProcessingState(
      metadata.processingState,
      'CONTENT_EXTRACTED',
      { targetId: metadata.entry.relativePath }
    );
    return {
      metadata,
      textContent,
      contentExtracted: true,
      processingState: transitioned.state,
    };
  } catch (err) {
    return {
      metadata,
      textContent: undefined,
      contentExtracted: false,
      contentError: err instanceof Error ? err.message : 'Content extraction failed',
      processingState: metadata.processingState,
    };
  }
}

// ============================================================================
// STAGES 6 & 7: CONTENT REPRESENTATION & EVIDENCE FACT EXTRACTION
// ============================================================================

export async function analyzeFileContent(
  extracted: ExtractedFileContent,
  options?: { now?: number }
): Promise<AnalyzedFileEvidence> {
  return analyzeExtractedFile(
    {
      metadata: {
        relativePath: extracted.metadata.entry.relativePath,
        name: extracted.metadata.entry.name,
        rootName: extracted.metadata.entry.rootName,
        ext: extracted.metadata.ext,
        sizeBytes: extracted.metadata.sizeBytes,
        lastModified: extracted.metadata.lastModified,
        fingerprint: extracted.metadata.fingerprint,
        assetId: extracted.metadata.assetId,
        file: extracted.metadata.file,
        processingState: extracted.metadata.processingState,
      },
      textContent: extracted.textContent,
      contentExtracted: extracted.contentExtracted,
      contentError: extracted.contentError,
      processingState: extracted.processingState,
    },
    options
  );
}

// ============================================================================
// STAGE 8: CLASSIFICATION & PRESERVATION TRANSITION
// ============================================================================

export function classifyExtractedFile(
  extracted: ExtractedFileContent,
  folderRules: FolderRule[],
  preserved: FileNode | null,
  analysis?: AnalyzedFileEvidence
): FileNode {
  const { metadata, textContent } = extracted;
  const raw: RawFileInput = {
    relativePath: metadata.entry.relativePath,
    rootName: metadata.entry.rootName,
    sizeBytes: metadata.sizeBytes,
    lastModified: metadata.lastModified,
    textContent,
  };

  const baseClassified = classifyRawFile(raw, folderRules);
  const matchedRule = matchFolderRule(baseClassified.folderPath, baseClassified.ext, folderRules);
  const enrichedTags =
    analysis && analysis.xmpTags.length > 0
      ? Array.from(new Set([...baseClassified.tags, ...analysis.xmpTags]))
      : baseClassified.tags;

  const candidateNode: FileNode = {
    ...baseClassified,
    tags: enrichedTags,
    fingerprint: metadata.fingerprint,
    assetId: metadata.assetId,
    verified: false,
    representations: analysis?.representations,
    facts: analysis?.facts,
  };

  const evaluated = evaluateClassificationWithEvidence({
    baseNode: candidateNode,
    facts: analysis?.facts,
    matchedFolderRule: matchedRule,
    preservedNode: preserved,
  });

  const merged = preserved ? mergePreservedMetadata(evaluated.node, preserved) : evaluated.node;
  const mergedWithHistory: FileNode = {
    ...merged,
    classificationHistory: evaluated.node.classificationHistory,
  };
  const isVerified = Boolean(mergedWithHistory.verified || mergedWithHistory.locked);
  const targetState: FileProcessingState = isVerified
    ? 'VERIFIED'
    : mergedWithHistory.confidence < 0.65
      ? 'NEEDS_REVIEW'
      : 'CLASSIFIED';

  const priorState = analysis ? analysis.processingState : extracted.processingState;
  const transitioned = transitionFileProcessingState(priorState, targetState, {
    targetId: mergedWithHistory.id,
  });

  const combinedWarning = extracted.contentError || analysis?.warnings[0];

  return {
    ...mergedWithHistory,
    verified: isVerified,
    processingState: transitioned.state,
    lastError: combinedWarning,
  };
}

// ============================================================================
// MANAGED SCAN SESSION COORDINATOR (STAGES 3 -> 4 -> 5 -> 8 + PAUSE/RESUME/CANCEL)
// ============================================================================

export function createQueuedScanSession(workspaceName: string, now = Date.now()): ScanSession {
  return {
    id: `scan-${now}-${Math.random().toString(36).slice(2, 6)}`,
    workspaceName,
    state: 'QUEUED',
    startedAt: now,
    discoveredCount: 0,
    processedCount: 0,
    failedCount: 0,
    skippedCount: 0,
    capped: false,
  };
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').toLowerCase();
}

export async function runManagedScanPipeline(
  discovery: FileDiscoveryResult,
  options: ManagedScanOptions
): Promise<ManagedScanResult> {
  const {
    folderRules,
    existingPreservedMap,
    onProgress,
    controller,
    resumeFrom,
    resumeCheckpoint,
    existingNodes,
    onCheckpoint,
    commitFailureMode = 'pause',
  } = options;
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_SCAN_BATCH_SIZE));
  const rootName = discovery.rootName;

  // Seed committed nodes by normalized relativePath so resume/replay never produces duplicates
  const committedNodeByNormPath = new Map<string, FileNode>();
  if (resumeFrom) {
    for (const n of resumeFrom.processedNodes) {
      committedNodeByNormPath.set(normalizePathKey(n.relativePath), n);
    }
  } else if (Array.isArray(existingNodes)) {
    for (const n of existingNodes) {
      committedNodeByNormPath.set(normalizePathKey(n.relativePath), n);
    }
  }

  const fileAccessors = resumeFrom
    ? new Map<string, () => Promise<File>>(resumeFrom.fileAccessors)
    : new Map<string, () => Promise<File>>();
  const idRemap: Record<string, string> = resumeFrom ? { ...resumeFrom.idRemap } : {};
  const auditEvents: AuditEvent[] = resumeFrom ? [...resumeFrom.auditEvents] : [];

  // Only treat a path as already processed in this session if it is BOTH in checkpoint.processedPaths
  // (or resumeFrom) AND actually present in persisted/committed nodes (prevents skipping uncommitted files).
  const committedProcessedPaths = new Set<string>();
  const committedProcessedPathList: string[] = [];
  if (resumeFrom) {
    for (const n of resumeFrom.processedNodes) {
      const key = normalizePathKey(n.relativePath);
      if (!committedProcessedPaths.has(key)) {
        committedProcessedPaths.add(key);
        committedProcessedPathList.push(n.relativePath);
      }
    }
  } else if (resumeCheckpoint) {
    for (const relPath of resumeCheckpoint.processedPaths) {
      const key = normalizePathKey(relPath);
      if (committedNodeByNormPath.has(key) && !committedProcessedPaths.has(key)) {
        committedProcessedPaths.add(key);
        committedProcessedPathList.push(relPath);
      }
    }
  }

  const committedFailedPathSet = new Set<string>(
    (resumeCheckpoint?.failedPaths ?? []).map(normalizePathKey)
  );
  const committedFailedPathList: string[] = [...(resumeCheckpoint?.failedPaths ?? [])];

  // Ensure fileAccessors remain wired for already-processed entries discovered on disk during resume
  for (const entry of discovery.discovered) {
    const key = normalizePathKey(entry.relativePath);
    if (committedProcessedPaths.has(key) && !fileAccessors.has(entry.relativePath)) {
      fileAccessors.set(entry.relativePath, entry.getFile);
    }
  }

  const preservation = buildPreservationIndex(rootName, existingPreservedMap);

  // Initialize or resume ScanSession state machine
  let session: ScanSession;
  if (resumeFrom) {
    session = resumeFrom.session;
  } else if (resumeCheckpoint) {
    session = {
      id: resumeCheckpoint.sessionId,
      workspaceName: rootName,
      state:
        resumeCheckpoint.state === 'PAUSED' ||
        resumeCheckpoint.state === 'RESUMABLE' ||
        resumeCheckpoint.state === 'QUEUED' ||
        resumeCheckpoint.state === 'CREATED'
          ? resumeCheckpoint.state
          : 'RESUMABLE',
      startedAt: resumeCheckpoint.startedAt,
      discoveredCount: Math.max(resumeCheckpoint.discoveredCount, discovery.discovered.length),
      processedCount: committedProcessedPaths.size,
      failedCount: resumeCheckpoint.failedCount,
      skippedCount: resumeCheckpoint.skippedCount,
      capped: discovery.capped,
      resumeCursor: resumeCheckpoint.resumeCursor,
      checkpointId: resumeCheckpoint.id,
    };
  } else {
    session = createQueuedScanSession(rootName);
  }

  const checkpointId = session.checkpointId ?? `ckpt-${session.id}`;
  const totalDiscoveredCount = new Set([
    ...committedProcessedPaths,
    ...discovery.discovered.map((e) => normalizePathKey(e.relativePath)),
  ]).size;

  const startTransition = transitionScanSession(session, 'RUNNING', {
    discoveredCount: Math.max(session.discoveredCount, totalDiscoveredCount),
    skippedCount: Math.max(session.skippedCount, discovery.skippedCount),
    capped: discovery.capped,
    checkpointId,
  });
  session = startTransition.session;
  if (startTransition.auditEvent) auditEvents.push(startTransition.auditEvent);

  let commitSequence = resumeCheckpoint?.commitSequence ?? 0;
  let committedBatchCount = resumeCheckpoint?.committedBatchCount ?? 0;
  let lastDurableCheckpoint: ScanCheckpoint | undefined = resumeCheckpoint;

  // Pending uncommitted batch staging buffers (only promoted after onCheckpoint resolves)
  let pendingBatchNodes: FileNode[] = [];
  let pendingProcessedPaths: string[] = [];
  let pendingFailedPaths: string[] = [];
  let pendingFailedDelta = 0;
  let pendingSkippedDelta = 0;
  let pendingResumeCursor = session.resumeCursor;

  const mergeCommittedWithPendingNodes = (): FileNode[] => {
    const merged = new Map<string, FileNode>(committedNodeByNormPath);
    for (const node of pendingBatchNodes) {
      merged.set(normalizePathKey(node.relativePath), node);
    }
    return Array.from(merged.values());
  };

  const commitStagedBatch = async (
    checkpointState: ScanSession['state'],
    nextIndex: number
  ): Promise<{ ok: true; checkpoint: ScanCheckpoint } | { ok: false; error: string }> => {
    const mergedProcessedSet = new Set<string>(committedProcessedPaths);
    const mergedProcessedList = [...committedProcessedPathList];
    for (const p of pendingProcessedPaths) {
      const key = normalizePathKey(p);
      if (!mergedProcessedSet.has(key)) {
        mergedProcessedSet.add(key);
        mergedProcessedList.push(p);
      }
    }

    const mergedFailedSet = new Set<string>(committedFailedPathSet);
    const mergedFailedList = [...committedFailedPathList];
    for (const fp of pendingFailedPaths) {
      const key = normalizePathKey(fp);
      if (!mergedFailedSet.has(key)) {
        mergedFailedSet.add(key);
        mergedFailedList.push(fp);
      }
    }

    const now = Date.now();
    const nextSeq = commitSequence + 1;
    const nextBatchCount = committedBatchCount + (pendingBatchNodes.length > 0 ? 1 : 0);
    const candidateNodes = mergeCommittedWithPendingNodes();

    const candidateSession: ScanSession = {
      ...session,
      state: checkpointState,
      processedCount: mergedProcessedList.length,
      failedCount: session.failedCount + pendingFailedDelta,
      skippedCount: session.skippedCount + pendingSkippedDelta,
      resumeCursor: pendingResumeCursor,
    };

    const candidateCheckpoint: ScanCheckpoint = {
      id: checkpointId,
      sessionId: session.id,
      workspaceName: rootName,
      state: checkpointState,
      startedAt: session.startedAt,
      updatedAt: now,
      discoveredCount: candidateSession.discoveredCount,
      processedCount: mergedProcessedList.length,
      failedCount: candidateSession.failedCount,
      skippedCount: candidateSession.skippedCount,
      processedPaths: mergedProcessedList,
      failedPaths: mergedFailedList,
      pendingPaths: discovery.discovered
        .slice(nextIndex)
        .filter((e) => !mergedProcessedSet.has(normalizePathKey(e.relativePath)))
        .map((e) => e.relativePath),
      resumeCursor: pendingResumeCursor,
      commitSequence: nextSeq,
      committedAt: now,
      committedBatchCount: nextBatchCount,
      traversal: {
        pendingDirectories: [],
        discoveryCompleted: true,
        inaccessibleDirectories: discovery.inaccessibleDirectories ?? [],
      },
    };

    if (onCheckpoint) {
      try {
        await onCheckpoint(
          candidateCheckpoint,
          pendingBatchNodes,
          candidateSession,
          assignDynamicSuggestedJd(candidateNodes)
        );
      } catch (err) {
        const errorMsg =
          err instanceof Error ? err.message : 'Failed to durably commit scan batch checkpoint.';
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'SCAN_BATCH_COMMIT_FAILED',
            actor: 'SYSTEM',
            targetId: session.id,
            detail: `Atomic batch commit failed (${pendingBatchNodes.length} uncommitted nodes rolled back in memory): ${errorMsg}`,
          })
        );
        if (commitFailureMode === 'throw') {
          throw err;
        }
        return { ok: false, error: errorMsg };
      }
    }

    // Commit succeeded: promote staged batch to committed state
    for (const node of pendingBatchNodes) {
      committedNodeByNormPath.set(normalizePathKey(node.relativePath), node);
    }
    for (const p of pendingProcessedPaths) {
      const key = normalizePathKey(p);
      if (!committedProcessedPaths.has(key)) {
        committedProcessedPaths.add(key);
        committedProcessedPathList.push(p);
      }
    }
    for (const fp of pendingFailedPaths) {
      const key = normalizePathKey(fp);
      if (!committedFailedPathSet.has(key)) {
        committedFailedPathSet.add(key);
        committedFailedPathList.push(fp);
      }
    }
    commitSequence = nextSeq;
    committedBatchCount = nextBatchCount;
    session = candidateSession;
    lastDurableCheckpoint = candidateCheckpoint;

    pendingBatchNodes = [];
    pendingProcessedPaths = [];
    pendingFailedPaths = [];
    pendingFailedDelta = 0;
    pendingSkippedDelta = 0;

    return { ok: true, checkpoint: candidateCheckpoint };
  };

  // If cancelled already during discovery
  if (controller?.isCancelled()) {
    const cancelRes = transitionScanSession(session, 'CANCELLED', {
      processedCount: committedProcessedPathList.length,
    });
    if (cancelRes.auditEvent) auditEvents.push(cancelRes.auditEvent);
    return {
      rootName,
      nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
      skippedCount: session.skippedCount,
      capped: discovery.capped,
      idRemap,
      fileAccessors,
      directoryHandle: discovery.directoryHandle,
      sidecarBackup: discovery.sidecarBackup,
      session: cancelRes.session,
      auditEvents,
      committedBatchCount,
    };
  }

  let processedCounter = 0;
  const stagedProcessedSet = new Set<string>(committedProcessedPaths);

  for (let i = 0; i < discovery.discovered.length; i++) {
    const entry = discovery.discovered[i];
    const normPath = normalizePathKey(entry.relativePath);

    // Skip already-processed entries on resume (guarantees zero duplicate nodes)
    if (stagedProcessedSet.has(normPath)) {
      continue;
    }

    // Cooperative cancellation check — preserves all previously committed batches cleanly
    if (controller?.isCancelled()) {
      const cancelRes = transitionScanSession(session, 'CANCELLED', {
        processedCount: committedProcessedPathList.length,
        resumeCursor: entry.relativePath,
      });
      if (cancelRes.auditEvent) auditEvents.push(cancelRes.auditEvent);
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
        skippedCount: session.skippedCount,
        capped: discovery.capped,
        idRemap,
        fileAccessors,
        directoryHandle: discovery.directoryHandle,
        sidecarBackup: discovery.sidecarBackup,
        session: cancelRes.session,
        auditEvents,
        committedBatchCount,
      };
    }

    // Cooperative pause check — atomically commits staged batch + PAUSED checkpoint before returning
    if (controller?.isPaused()) {
      pendingResumeCursor = entry.relativePath;
      const pauseRes = transitionScanSession(session, 'PAUSED', {
        processedCount: committedProcessedPathList.length + pendingProcessedPaths.length,
        resumeCursor: entry.relativePath,
      });
      session = pauseRes.session;
      if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);

      const commitOutcome = await commitStagedBatch('PAUSED', i);
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
        skippedCount: session.skippedCount,
        capped: discovery.capped,
        idRemap,
        fileAccessors,
        directoryHandle: discovery.directoryHandle,
        sidecarBackup: discovery.sidecarBackup,
        session: commitOutcome.ok
          ? session
          : {
              ...session,
              processedCount: committedProcessedPathList.length,
              errorMessage: commitOutcome.error,
            },
        auditEvents,
        remainingEntries: discovery.discovered.slice(i),
        checkpoint: commitOutcome.ok ? commitOutcome.checkpoint : lastDurableCheckpoint,
        commitError: commitOutcome.ok ? undefined : commitOutcome.error,
        committedBatchCount,
      };
    }

    try {
      // Stage 4: Metadata Extraction
      const metadata = await extractFileMetadata(entry);
      // Stage 5: Content Extraction
      const extracted = await extractFileContent(metadata);
      // Stages 6 & 7: Content Representation & Evidence Fact Extraction
      const analysis = await analyzeFileContent(extracted);
      // Preservation lookup (exact path -> move/rename content fingerprint)
      const preserved = resolvePreservedNode(
        rootName,
        entry.relativePath,
        metadata.sizeBytes,
        metadata.fingerprint,
        preservation,
        idRemap
      );
      // Stage 8: Classification + validated FileProcessingState transition
      const node = classifyExtractedFile(extracted, folderRules, preserved, analysis);

      pendingBatchNodes.push(node);
      pendingProcessedPaths.push(entry.relativePath);
      stagedProcessedSet.add(normPath);
      fileAccessors.set(entry.relativePath, entry.getFile);

      const warningDetail = extracted.contentError || analysis.warnings[0];
      if (warningDetail) {
        pendingFailedDelta++;
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'CONTENT_EXTRACTION_WARNING',
            actor: 'SYSTEM',
            targetId: entry.relativePath,
            detail: `Extraction warning on "${entry.relativePath}": ${warningDetail}`,
          })
        );
      }

      processedCounter++;
      pendingResumeCursor = entry.relativePath;
    } catch (err) {
      const failedState = transitionFileProcessingState(entry.processingState, 'FAILED', {
        targetId: entry.relativePath,
        detail: err instanceof Error ? err.message : 'File extraction failed',
      });
      if (failedState.auditEvent) auditEvents.push(failedState.auditEvent);
      if (!committedFailedPathSet.has(normPath)) {
        pendingFailedPaths.push(entry.relativePath);
      }
      pendingFailedDelta++;
      pendingSkippedDelta++;
      continue;
    }

    if (onProgress && processedCounter % 10 === 0) {
      onProgress(committedProcessedPathList.length + pendingProcessedPaths.length, {
        ...session,
        processedCount: committedProcessedPathList.length + pendingProcessedPaths.length,
        resumeCursor: pendingResumeCursor,
      });
    }

    // Incremental atomic batch checkpoint persistence (never inside per-file extraction catch)
    if (pendingBatchNodes.length >= batchSize) {
      const commitOutcome = await commitStagedBatch('RUNNING', i + 1);
      if (!commitOutcome.ok) {
        const pauseRes = transitionScanSession(session, 'PAUSED', {
          processedCount: committedProcessedPathList.length,
          errorMessage: commitOutcome.error,
        });
        if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);
        return {
          rootName,
          nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
          skippedCount: pauseRes.session.skippedCount,
          capped: discovery.capped,
          idRemap,
          fileAccessors,
          directoryHandle: discovery.directoryHandle,
          sidecarBackup: discovery.sidecarBackup,
          session: pauseRes.session,
          auditEvents,
          checkpoint: lastDurableCheckpoint,
          commitError: commitOutcome.error,
          committedBatchCount,
        };
      }
    }

    if (processedCounter % YIELD_INTERVAL === 0) {
      await yieldToEventLoop();
    }
  }

  // Promote any final staged batch before finalizing terminal session state
  if (
    pendingBatchNodes.length > 0 ||
    pendingFailedDelta > 0 ||
    pendingSkippedDelta > 0
  ) {
    if (onCheckpoint && pendingBatchNodes.length > 0) {
      const finalCommit = await commitStagedBatch('RUNNING', discovery.discovered.length);
      if (!finalCommit.ok) {
        const pauseRes = transitionScanSession(session, 'PAUSED', {
          processedCount: committedProcessedPathList.length,
          errorMessage: finalCommit.error,
        });
        if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);
        return {
          rootName,
          nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
          skippedCount: pauseRes.session.skippedCount,
          capped: discovery.capped,
          idRemap,
          fileAccessors,
          directoryHandle: discovery.directoryHandle,
          sidecarBackup: discovery.sidecarBackup,
          session: pauseRes.session,
          auditEvents,
          checkpoint: lastDurableCheckpoint,
          commitError: finalCommit.error,
          committedBatchCount,
        };
      }
    } else {
      for (const node of pendingBatchNodes) {
        committedNodeByNormPath.set(normalizePathKey(node.relativePath), node);
      }
      for (const p of pendingProcessedPaths) {
        const key = normalizePathKey(p);
        if (!committedProcessedPaths.has(key)) {
          committedProcessedPaths.add(key);
          committedProcessedPathList.push(p);
        }
      }
      session = {
        ...session,
        processedCount: committedProcessedPathList.length,
        failedCount: session.failedCount + pendingFailedDelta,
        skippedCount: session.skippedCount + pendingSkippedDelta,
      };
    }
  }

  const finalNodes = Array.from(committedNodeByNormPath.values());

  // Finalize ScanSession state accurately based on failures vs successes
  let terminalState: ScanSession['state'] = 'COMPLETED';
  if (session.failedCount > 0 && finalNodes.length === 0 && discovery.discovered.length > 0) {
    terminalState = 'FAILED';
  } else if (session.failedCount > 0 || discovery.capped) {
    terminalState = 'PARTIALLY_COMPLETED';
  }

  const endRes = transitionScanSession(session, terminalState, {
    processedCount: committedProcessedPathList.length,
    resumeCursor: undefined,
  });
  if (endRes.auditEvent) auditEvents.push(endRes.auditEvent);

  if (onProgress) {
    onProgress(finalNodes.length, endRes.session);
  }

  return {
    rootName,
    nodes: assignDynamicSuggestedJd(finalNodes),
    skippedCount: endRes.session.skippedCount,
    capped: discovery.capped,
    idRemap,
    fileAccessors,
    directoryHandle: discovery.directoryHandle,
    sidecarBackup: discovery.sidecarBackup,
    session: endRes.session,
    auditEvents,
    committedBatchCount,
  };
}

// ============================================================================
// BOUNDED, PAUSABLE, CRASH-SAFE INCREMENTAL DIRECTORY SCANNER
// ============================================================================

async function resolveDirectoryHandleByPath(
  rootHandle: FsHandleLike,
  relDirPath: string
): Promise<FsHandleLike> {
  if (!relDirPath) return rootHandle;
  const segments = relDirPath.split('/').filter(Boolean);
  let current = rootHandle;

  for (const seg of segments) {
    if (typeof current.getDirectoryHandle === 'function') {
      current = await current.getDirectoryHandle(seg);
    } else if (typeof current.values === 'function') {
      let found: FsHandleLike | null = null;
      for await (const child of current.values()) {
        if (child.kind === 'directory' && child.name === seg) {
          found = child;
          break;
        }
      }
      if (!found) {
        throw new Error(`Directory not found: "${relDirPath}"`);
      }
      current = found;
    } else {
      throw new Error(`Directory handle does not support traversal for "${relDirPath}"`);
    }
  }

  return current;
}

async function resolveFileHandleByPath(
  rootHandle: FsHandleLike,
  relFilePath: string
): Promise<FsHandleLike> {
  const normalized = relFilePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const slash = normalized.lastIndexOf('/');
  const parentPath = slash >= 0 ? normalized.slice(0, slash) : '';
  const fileName = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const parentDir = await resolveDirectoryHandleByPath(rootHandle, parentPath);

  if (typeof parentDir.getFileHandle === 'function') {
    return parentDir.getFileHandle(fileName);
  }
  if (typeof parentDir.values === 'function') {
    for await (const child of parentDir.values()) {
      if (child.kind === 'file' && child.name === fileName) {
        return child;
      }
    }
  }
  throw new Error(`File not found: "${relFilePath}"`);
}

function compareEntryNameDeterministic(a: FsHandleLike, b: FsHandleLike): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return 0;
}

/**
 * Streaming, bounded-memory directory scanner that interleaves directory discovery,
 * file processing, and atomic batch checkpointing without loading the full tree
 * into RAM.
 *
 * Guarantees:
 * - In-memory discovery workQueue is strictly bounded by `maxQueueSize` (default 600).
 * - Cooperative `pause()` and `cancel()` signals are checked during BOTH directory
 *   traversal AND file processing.
 * - Checkpoints ONLY advance after `onCheckpoint` durably commits the batch + session.
 * - Inaccessible directories (EACCES / permission errors) are isolated without
 *   terminating the scan.
 * - Resuming from a persisted `ScanCheckpoint` continues from the exact durable
 *   traversal position without skipping files or duplicating nodes.
 */
export async function runIncrementalDirectoryScan(
  rootHandle: FsHandleLike,
  options: ManagedScanOptions
): Promise<ManagedScanResult> {
  const {
    folderRules,
    existingPreservedMap,
    onProgress,
    onDiscoverProgress,
    controller,
    resumeCheckpoint,
    existingNodes,
    onCheckpoint,
    commitFailureMode = 'pause',
  } = options;

  const rootName = rootHandle.name || 'Local_Folder';
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_SCAN_BATCH_SIZE));
  const maxQueueSize = Math.max(
    batchSize,
    Math.floor(options.maxQueueSize ?? DEFAULT_SCAN_QUEUE_CAP)
  );
  const maxFiles = options.maxFiles ?? MAX_SCAN_FILES;
  const extraIgnored = new Set(
    (options.ignoreFolders ?? []).map((f) => f.replace(/\\/g, '/').toLowerCase()).filter(Boolean)
  );

  // 1. Seed durably committed workspace nodes (prevents losing pre-existing vault nodes or prior batches)
  const committedNodeByNormPath = new Map<string, FileNode>();
  if (Array.isArray(existingNodes)) {
    for (const n of existingNodes) {
      committedNodeByNormPath.set(normalizePathKey(n.relativePath), n);
    }
  }

  // 2. Crash-safe verification: only treat a path as already processed in THIS session if
  //    it is BOTH listed in resumeCheckpoint.processedPaths AND present in persisted existingNodes.
  const committedProcessedPaths = new Set<string>();
  const committedProcessedPathList: string[] = [];
  const requeuedMissingFromWorkspace: string[] = [];
  if (resumeCheckpoint) {
    for (const relPath of resumeCheckpoint.processedPaths) {
      const key = normalizePathKey(relPath);
      if (committedNodeByNormPath.has(key)) {
        if (!committedProcessedPaths.has(key)) {
          committedProcessedPaths.add(key);
          committedProcessedPathList.push(relPath);
        }
      } else {
        requeuedMissingFromWorkspace.push(relPath);
      }
    }
  }

  const committedFailedPathSet = new Set<string>(
    (resumeCheckpoint?.failedPaths ?? []).map(normalizePathKey)
  );
  const committedFailedPathList: string[] = [...(resumeCheckpoint?.failedPaths ?? [])];
  const inaccessibleDirsSet = new Set<string>(
    resumeCheckpoint?.traversal?.inaccessibleDirectories ?? []
  );

  const fileAccessors = new Map<string, () => Promise<File>>();
  const idRemap: Record<string, string> = {};
  const auditEvents: AuditEvent[] = [];
  const preservation = buildPreservationIndex(rootName, existingPreservedMap);

  // 3. Restore durable traversal position (or start fresh at root '')
  let pendingDirectories: string[];
  let activeDirectory: string | undefined;
  let activeDirectoryCursor: string | undefined;
  let discoveryCompleted: boolean;

  if (resumeCheckpoint?.traversal) {
    pendingDirectories = [...resumeCheckpoint.traversal.pendingDirectories];
    activeDirectory = resumeCheckpoint.traversal.activeDirectory;
    activeDirectoryCursor = resumeCheckpoint.traversal.activeDirectoryCursor;
    discoveryCompleted = Boolean(resumeCheckpoint.traversal.discoveryCompleted);
  } else {
    // Fresh scan OR legacy checkpoint without traversal state: start from root (processedPaths skip already committed files)
    pendingDirectories = [''];
    activeDirectory = undefined;
    activeDirectoryCursor = undefined;
    discoveryCompleted = false;
  }

  const pendingDirDedup = new Set<string>(pendingDirectories);
  if (activeDirectory !== undefined) {
    pendingDirDedup.add(activeDirectory);
  }

  // Deferred string paths from checkpoint.pendingPaths + any checkpoint paths missing from workspace
  const deferredPendingPaths: string[] = [];
  const deferredSeen = new Set<string>();
  const enqueueDeferredPath = (relPath: string) => {
    const key = normalizePathKey(relPath);
    if (committedProcessedPaths.has(key) || deferredSeen.has(key)) return;
    deferredSeen.add(key);
    deferredPendingPaths.push(relPath);
  };
  for (const p of requeuedMissingFromWorkspace) enqueueDeferredPath(p);
  for (const p of resumeCheckpoint?.pendingPaths ?? []) enqueueDeferredPath(p);

  // Bounded in-memory discovery work queue
  const workQueue: DiscoveredFileEntry[] = [];
  const queuedPathSet = new Set<string>();
  let peakQueueLength = 0;
  let sidecarBackup: WorkspacePersistedState | undefined;
  let capped = false;
  let totalEligibleSeen = Math.max(
    resumeCheckpoint?.discoveredCount ?? 0,
    committedProcessedPathList.length + deferredPendingPaths.length
  );

  // 4. Initialize or resume ScanSession
  let session: ScanSession;
  if (resumeCheckpoint) {
    session = {
      id: resumeCheckpoint.sessionId,
      workspaceName: rootName,
      state:
        resumeCheckpoint.state === 'PAUSED' ||
        resumeCheckpoint.state === 'RESUMABLE' ||
        resumeCheckpoint.state === 'QUEUED' ||
        resumeCheckpoint.state === 'CREATED'
          ? resumeCheckpoint.state
          : 'RESUMABLE',
      startedAt: resumeCheckpoint.startedAt,
      discoveredCount: totalEligibleSeen,
      processedCount: committedProcessedPathList.length,
      failedCount: resumeCheckpoint.failedCount,
      skippedCount: resumeCheckpoint.skippedCount,
      capped: false,
      resumeCursor: resumeCheckpoint.resumeCursor,
      checkpointId: resumeCheckpoint.id,
    };
  } else {
    session = createQueuedScanSession(rootName);
  }

  const checkpointId = session.checkpointId ?? `ckpt-${session.id}`;
  const startTransition = transitionScanSession(session, 'RUNNING', {
    discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
    checkpointId,
  });
  session = startTransition.session;
  if (startTransition.auditEvent) auditEvents.push(startTransition.auditEvent);

  let commitSequence = resumeCheckpoint?.commitSequence ?? 0;
  let committedBatchCount = resumeCheckpoint?.committedBatchCount ?? 0;
  let lastDurableCheckpoint: ScanCheckpoint | undefined = resumeCheckpoint;

  // Staged uncommitted batch buffers
  let pendingBatchNodes: FileNode[] = [];
  let pendingProcessedPaths: string[] = [];
  let pendingFailedPaths: string[] = [];
  let pendingFailedDelta = 0;
  let pendingSkippedDelta = 0;
  let pendingResumeCursor = session.resumeCursor;
  const stagedProcessedSet = new Set<string>(committedProcessedPaths);

  // Active single-directory sorted buffer (cleared on directory completion, pause, or cancel)
  let activeDirChildren: FsHandleLike[] | null = null;
  let activeDirChildIdx = 0;
  let visitedEntries = 0;
  let processedCounter = 0;

  const mergeCommittedWithPendingNodes = (): FileNode[] => {
    const merged = new Map<string, FileNode>(committedNodeByNormPath);
    for (const node of pendingBatchNodes) {
      merged.set(normalizePathKey(node.relativePath), node);
    }
    return Array.from(merged.values());
  };

  const buildCurrentPendingPathList = (): string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const entry of workQueue) {
      const key = normalizePathKey(entry.relativePath);
      if (!stagedProcessedSet.has(key) && !seen.has(key)) {
        seen.add(key);
        out.push(entry.relativePath);
      }
    }
    for (const relPath of deferredPendingPaths) {
      const key = normalizePathKey(relPath);
      if (!stagedProcessedSet.has(key) && !seen.has(key)) {
        seen.add(key);
        out.push(relPath);
      }
    }
    return out;
  };

  const commitStagedBatch = async (
    checkpointState: ScanSession['state']
  ): Promise<{ ok: true; checkpoint: ScanCheckpoint } | { ok: false; error: string }> => {
    const mergedProcessedSet = new Set<string>(committedProcessedPaths);
    const mergedProcessedList = [...committedProcessedPathList];
    for (const p of pendingProcessedPaths) {
      const key = normalizePathKey(p);
      if (!mergedProcessedSet.has(key)) {
        mergedProcessedSet.add(key);
        mergedProcessedList.push(p);
      }
    }

    const mergedFailedSet = new Set<string>(committedFailedPathSet);
    const mergedFailedList = [...committedFailedPathList];
    for (const fp of pendingFailedPaths) {
      const key = normalizePathKey(fp);
      if (!mergedFailedSet.has(key)) {
        mergedFailedSet.add(key);
        mergedFailedList.push(fp);
      }
    }

    const now = Date.now();
    const nextSeq = commitSequence + 1;
    const nextBatchCount = committedBatchCount + (pendingBatchNodes.length > 0 ? 1 : 0);
    const candidateNodes = mergeCommittedWithPendingNodes();

    const candidateSession: ScanSession = {
      ...session,
      state: checkpointState,
      discoveredCount: Math.max(
        session.discoveredCount,
        totalEligibleSeen,
        mergedProcessedList.length
      ),
      processedCount: mergedProcessedList.length,
      failedCount: session.failedCount + pendingFailedDelta,
      skippedCount: session.skippedCount + pendingSkippedDelta,
      capped,
      resumeCursor: pendingResumeCursor,
    };

    const candidateCheckpoint: ScanCheckpoint = {
      id: checkpointId,
      sessionId: session.id,
      workspaceName: rootName,
      state: checkpointState,
      startedAt: session.startedAt,
      updatedAt: now,
      discoveredCount: candidateSession.discoveredCount,
      processedCount: mergedProcessedList.length,
      failedCount: candidateSession.failedCount,
      skippedCount: candidateSession.skippedCount,
      processedPaths: mergedProcessedList,
      failedPaths: mergedFailedList,
      pendingPaths: buildCurrentPendingPathList(),
      resumeCursor: pendingResumeCursor,
      commitSequence: nextSeq,
      committedAt: now,
      committedBatchCount: nextBatchCount,
      traversal: {
        pendingDirectories: [...pendingDirectories],
        ...(activeDirectory !== undefined ? { activeDirectory } : {}),
        ...(activeDirectoryCursor !== undefined ? { activeDirectoryCursor } : {}),
        discoveryCompleted,
        inaccessibleDirectories: Array.from(inaccessibleDirsSet),
      },
    };

    if (onCheckpoint) {
      try {
        await onCheckpoint(
          candidateCheckpoint,
          pendingBatchNodes,
          candidateSession,
          assignDynamicSuggestedJd(candidateNodes)
        );
      } catch (err) {
        const errorMsg =
          err instanceof Error ? err.message : 'Failed to durably commit scan batch checkpoint.';
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'SCAN_BATCH_COMMIT_FAILED',
            actor: 'SYSTEM',
            targetId: session.id,
            detail: `Atomic batch commit failed (${pendingBatchNodes.length} uncommitted nodes not marked processed): ${errorMsg}`,
          })
        );
        if (commitFailureMode === 'throw') {
          throw err;
        }
        return { ok: false, error: errorMsg };
      }
    }

    // Commit durably persisted -> promote staged batch into committed state
    for (const node of pendingBatchNodes) {
      committedNodeByNormPath.set(normalizePathKey(node.relativePath), node);
    }
    for (const p of pendingProcessedPaths) {
      const key = normalizePathKey(p);
      if (!committedProcessedPaths.has(key)) {
        committedProcessedPaths.add(key);
        committedProcessedPathList.push(p);
      }
    }
    for (const fp of pendingFailedPaths) {
      const key = normalizePathKey(fp);
      if (!committedFailedPathSet.has(key)) {
        committedFailedPathSet.add(key);
        committedFailedPathList.push(fp);
      }
    }
    commitSequence = nextSeq;
    committedBatchCount = nextBatchCount;
    session = candidateSession;
    lastDurableCheckpoint = candidateCheckpoint;

    pendingBatchNodes = [];
    pendingProcessedPaths = [];
    pendingFailedPaths = [];
    pendingFailedDelta = 0;
    pendingSkippedDelta = 0;

    return { ok: true, checkpoint: candidateCheckpoint };
  };

  /**
   * Refills bounded workQueue up to `targetFill` (never exceeding `maxQueueSize`)
   * using deferred checkpoint paths first, then streaming directory traversal.
   * Checks pause and cancellation on every single entry.
   */
  const discoverUntilQueueTarget = async (targetFill: number): Promise<void> => {
    const capTarget = Math.min(maxQueueSize, Math.max(1, targetFill));

    // 1. Hydrate deferred pendingPaths from previous checkpoint up to capTarget
    while (deferredPendingPaths.length > 0 && workQueue.length < capTarget) {
      if (controller?.isCancelled() || controller?.isPaused()) return;
      const relPath = deferredPendingPaths.shift()!;
      const normKey = normalizePathKey(relPath);
      if (stagedProcessedSet.has(normKey) || queuedPathSet.has(normKey)) continue;

      try {
        const fileHandle = await resolveFileHandleByPath(rootHandle, relPath);
        if (!fileHandle.getFile) continue;
        queuedPathSet.add(normKey);
        workQueue.push({
          relativePath: relPath,
          name: fileHandle.name,
          rootName,
          getFile: () => fileHandle.getFile!(),
          processingState: 'DISCOVERED',
        });
        peakQueueLength = Math.max(peakQueueLength, workQueue.length);
      } catch (err) {
        // File may have been deleted/unreadable between pause and resume; record isolated error
        if (!committedFailedPathSet.has(normKey)) {
          pendingFailedPaths.push(relPath);
        }
        pendingFailedDelta++;
        pendingSkippedDelta++;
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'RESUME_PENDING_FILE_MISSING',
            actor: 'SYSTEM',
            targetId: relPath,
            detail: `Skipped pending file "${relPath}" on resume: ${err instanceof Error ? err.message : 'unavailable'}`,
          })
        );
      }
    }

    // 2. Incrementally stream directories while workQueue has capacity
    while (!discoveryCompleted && !capped && workQueue.length < capTarget) {
      if (controller?.isCancelled() || controller?.isPaused()) return;

      // Select next directory if none is currently open
      if (activeDirectory === undefined) {
        if (pendingDirectories.length === 0) {
          discoveryCompleted = true;
          break;
        }
        activeDirectory = pendingDirectories.shift()!;
        activeDirectoryCursor = undefined;
        activeDirChildren = null;
        activeDirChildIdx = 0;
      }

      // Enumerate immediate children of `activeDirectory` once (sorted deterministically)
      if (activeDirChildren === null) {
        const dirPathForRead = activeDirectory;
        try {
          const dirHandle = await resolveDirectoryHandleByPath(rootHandle, dirPathForRead);
          if (!dirHandle.values) {
            activeDirectory = undefined;
            activeDirectoryCursor = undefined;
            continue;
          }

          const rawChildren: FsHandleLike[] = [];
          let interruptedDuringRead = false;
          for await (const entry of dirHandle.values()) {
            if (controller?.isCancelled() || controller?.isPaused()) {
              interruptedDuringRead = true;
              break;
            }
            rawChildren.push(entry);
            visitedEntries++;
            if (visitedEntries % 250 === 0) {
              await yieldToEventLoop();
            }
          }

          if (interruptedDuringRead) {
            // Leave activeDirectory + activeDirectoryCursor untouched so resume re-opens cleanly
            return;
          }

          rawChildren.sort(compareEntryNameDeterministic);
          activeDirChildren = rawChildren;
          activeDirChildIdx = 0;

          // Fast-forward past activeDirectoryCursor if resuming mid-directory
          if (activeDirectoryCursor !== undefined) {
            while (
              activeDirChildIdx < activeDirChildren.length &&
              activeDirChildren[activeDirChildIdx].name <= activeDirectoryCursor
            ) {
              activeDirChildIdx++;
            }
          }
        } catch (err) {
          // Isolate inaccessible / permission-denied directory without terminating scan
          const label = dirPathForRead || '.';
          inaccessibleDirsSet.add(label);
          const normDirKey = normalizePathKey(label);
          if (!committedFailedPathSet.has(normDirKey)) {
            pendingFailedPaths.push(label);
          }
          pendingFailedDelta++;
          pendingSkippedDelta++;
          auditEvents.push(
            createAuditEvent({
              category: 'SCAN',
              action: 'DIRECTORY_ACCESS_FAILED',
              actor: 'SYSTEM',
              targetId: label,
              detail: `Inaccessible directory "${label}" skipped: ${err instanceof Error ? err.message : 'permission denied'}`,
            })
          );
          activeDirectory = undefined;
          activeDirectoryCursor = undefined;
          activeDirChildren = null;
          activeDirChildIdx = 0;
          continue;
        }
      }

      // Consume immediate children up to bounded queue target, checking pause/cancel on EVERY entry
      while (
        activeDirChildren !== null &&
        activeDirChildIdx < activeDirChildren.length &&
        workQueue.length < capTarget &&
        !capped
      ) {
        if (controller?.isCancelled() || controller?.isPaused()) {
          return;
        }

        const entry = activeDirChildren[activeDirChildIdx++];
        const prefix = activeDirectory;
        const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;

        // Auto-detect root-level portable sidecar backup without indexing it as a graph node
        if (
          !prefix &&
          entry.kind === 'file' &&
          entry.name.toLowerCase() === SIDECAR_FILENAME &&
          entry.getFile
        ) {
          try {
            const sidecarFile = await entry.getFile();
            if (sidecarFile.size <= MAX_SIDECAR_BYTES) {
              const rawText = await sidecarFile.text();
              sidecarBackup = parseImportedWorkspaceJson(rawText);
            }
          } catch {
            // Ignore malformed sidecar JSON
          }
          activeDirectoryCursor = entry.name;
          continue;
        }

        const relLower = relPath.toLowerCase();
        if (
          shouldIgnorePath(relPath) ||
          extraIgnored.has(relLower) ||
          extraIgnored.has(entry.name.toLowerCase())
        ) {
          pendingSkippedDelta++;
          activeDirectoryCursor = entry.name;
          continue;
        }

        if (entry.kind === 'directory') {
          if (!pendingDirDedup.has(relPath)) {
            pendingDirDedup.add(relPath);
            pendingDirectories.push(relPath);
          }
          activeDirectoryCursor = entry.name;
        } else if (entry.kind === 'file' && entry.getFile) {
          const normKey = normalizePathKey(relPath);
          if (stagedProcessedSet.has(normKey)) {
            // Wire file accessor for already-processed file on resume without re-queuing
            if (!fileAccessors.has(relPath)) {
              const fh = entry;
              fileAccessors.set(relPath, () => fh.getFile!());
            }
            activeDirectoryCursor = entry.name;
            continue;
          }

          if (committedProcessedPathList.length + pendingProcessedPaths.length + workQueue.length >= maxFiles) {
            capped = true;
            break;
          }

          if (!queuedPathSet.has(normKey)) {
            const fileHandle = entry;
            queuedPathSet.add(normKey);
            workQueue.push({
              relativePath: relPath,
              name: entry.name,
              rootName,
              getFile: () => fileHandle.getFile!(),
              processingState: 'DISCOVERED',
            });
            totalEligibleSeen++;
            peakQueueLength = Math.max(peakQueueLength, workQueue.length);

            if (onDiscoverProgress && totalEligibleSeen % 25 === 0) {
              onDiscoverProgress(totalEligibleSeen, activeDirectory);
            }
          }
          activeDirectoryCursor = entry.name;
        }
      }

      // Finished all entries in `activeDirectory`
      if (activeDirChildren !== null && activeDirChildIdx >= activeDirChildren.length) {
        activeDirectory = undefined;
        activeDirectoryCursor = undefined;
        activeDirChildren = null;
        activeDirChildIdx = 0;
      }
    }
  };

  // ============================================================================
  // MAIN INTERLEAVED DISCOVERY + BATCH PROCESSING + ATOMIC COMMIT LOOP
  // ============================================================================

  while (true) {
    // 1. Check cancellation before discovery/processing step
    if (controller?.isCancelled()) {
      activeDirChildren = null;
      const cancelRes = transitionScanSession(session, 'CANCELLED', {
        processedCount: committedProcessedPathList.length,
        discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
        resumeCursor: pendingResumeCursor,
      });
      if (cancelRes.auditEvent) auditEvents.push(cancelRes.auditEvent);
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
        skippedCount: cancelRes.session.skippedCount,
        capped,
        idRemap,
        fileAccessors,
        directoryHandle: rootHandle,
        sidecarBackup,
        session: cancelRes.session,
        auditEvents,
        peakQueueLength,
        committedBatchCount,
      };
    }

    // 2. Check pause before discovery/processing step
    if (controller?.isPaused()) {
      activeDirChildren = null;
      const pauseRes = transitionScanSession(session, 'PAUSED', {
        processedCount: committedProcessedPathList.length + pendingProcessedPaths.length,
        discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
        resumeCursor: pendingResumeCursor,
      });
      session = pauseRes.session;
      if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);

      const commitOutcome = await commitStagedBatch('PAUSED');
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
        skippedCount: session.skippedCount,
        capped,
        idRemap,
        fileAccessors,
        directoryHandle: rootHandle,
        sidecarBackup,
        session: commitOutcome.ok
          ? session
          : {
              ...session,
              processedCount: committedProcessedPathList.length,
              errorMessage: commitOutcome.error,
            },
        auditEvents,
        checkpoint: commitOutcome.ok ? commitOutcome.checkpoint : lastDurableCheckpoint,
        commitError: commitOutcome.ok ? undefined : commitOutcome.error,
        peakQueueLength,
        committedBatchCount,
      };
    }

    // 3. Refill bounded queue when it drops below batchSize and discovery still has work
    if (
      workQueue.length < batchSize &&
      (!discoveryCompleted || deferredPendingPaths.length > 0) &&
      !capped
    ) {
      await discoverUntilQueueTarget(Math.min(maxQueueSize, Math.max(batchSize * 2, batchSize)));
    }

    // Re-check pause/cancel immediately after discovery step
    if (controller?.isCancelled() || controller?.isPaused()) {
      continue;
    }

    // 4. Exit loop once queue is drained AND discovery is exhausted (or capped)
    if (workQueue.length === 0) {
      if (discoveryCompleted || capped || (pendingDirectories.length === 0 && activeDirectory === undefined && deferredPendingPaths.length === 0)) {
        discoveryCompleted = true;
        break;
      }
      continue;
    }

    // 5. Process one file at a time (atomic unit of work), committing every `batchSize` files
    const entry = workQueue.shift()!;
    const normPath = normalizePathKey(entry.relativePath);
    queuedPathSet.delete(normPath);

    if (stagedProcessedSet.has(normPath)) {
      continue;
    }

    try {
      const metadata = await extractFileMetadata(entry);
      const extracted = await extractFileContent(metadata);
      const analysis = await analyzeFileContent(extracted);
      const preserved = resolvePreservedNode(
        rootName,
        entry.relativePath,
        metadata.sizeBytes,
        metadata.fingerprint,
        preservation,
        idRemap
      );
      const node = classifyExtractedFile(extracted, folderRules, preserved, analysis);

      pendingBatchNodes.push(node);
      pendingProcessedPaths.push(entry.relativePath);
      stagedProcessedSet.add(normPath);
      fileAccessors.set(entry.relativePath, entry.getFile);

      const warningDetail = extracted.contentError || analysis.warnings[0];
      if (warningDetail) {
        pendingFailedDelta++;
        auditEvents.push(
          createAuditEvent({
            category: 'SCAN',
            action: 'CONTENT_EXTRACTION_WARNING',
            actor: 'SYSTEM',
            targetId: entry.relativePath,
            detail: `Extraction warning on "${entry.relativePath}": ${warningDetail}`,
          })
        );
      }

      processedCounter++;
      pendingResumeCursor = entry.relativePath;
    } catch (err) {
      const failedState = transitionFileProcessingState(entry.processingState, 'FAILED', {
        targetId: entry.relativePath,
        detail: err instanceof Error ? err.message : 'File extraction failed',
      });
      if (failedState.auditEvent) auditEvents.push(failedState.auditEvent);
      if (!committedFailedPathSet.has(normPath)) {
        pendingFailedPaths.push(entry.relativePath);
      }
      pendingFailedDelta++;
      pendingSkippedDelta++;
      continue;
    }

    if (onProgress && processedCounter % 10 === 0) {
      onProgress(committedProcessedPathList.length + pendingProcessedPaths.length, {
        ...session,
        discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
        processedCount: committedProcessedPathList.length + pendingProcessedPaths.length,
        resumeCursor: pendingResumeCursor,
      });
    }

    // Atomic batch commit once batchSize files are staged (never inside per-file extraction catch)
    if (pendingBatchNodes.length >= batchSize) {
      const commitOutcome = await commitStagedBatch('RUNNING');
      if (!commitOutcome.ok) {
        activeDirChildren = null;
        const pauseRes = transitionScanSession(session, 'PAUSED', {
          processedCount: committedProcessedPathList.length,
          discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
          errorMessage: commitOutcome.error,
        });
        if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);
        return {
          rootName,
          nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
          skippedCount: pauseRes.session.skippedCount,
          capped,
          idRemap,
          fileAccessors,
          directoryHandle: rootHandle,
          sidecarBackup,
          session: pauseRes.session,
          auditEvents,
          checkpoint: lastDurableCheckpoint,
          commitError: commitOutcome.error,
          peakQueueLength,
          committedBatchCount,
        };
      }
    }

    if (processedCounter % YIELD_INTERVAL === 0) {
      await yieldToEventLoop();
    }
  }

  // 6. Commit any remaining partial batch before finalizing terminal state
  if (
    pendingBatchNodes.length > 0 ||
    pendingFailedDelta > 0 ||
    pendingSkippedDelta > 0
  ) {
    if (onCheckpoint && pendingBatchNodes.length > 0) {
      const finalCommit = await commitStagedBatch('RUNNING');
      if (!finalCommit.ok) {
        const pauseRes = transitionScanSession(session, 'PAUSED', {
          processedCount: committedProcessedPathList.length,
          discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
          errorMessage: finalCommit.error,
        });
        if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);
        return {
          rootName,
          nodes: assignDynamicSuggestedJd(Array.from(committedNodeByNormPath.values())),
          skippedCount: pauseRes.session.skippedCount,
          capped,
          idRemap,
          fileAccessors,
          directoryHandle: rootHandle,
          sidecarBackup,
          session: pauseRes.session,
          auditEvents,
          checkpoint: lastDurableCheckpoint,
          commitError: finalCommit.error,
          peakQueueLength,
          committedBatchCount,
        };
      }
    } else {
      for (const node of pendingBatchNodes) {
        committedNodeByNormPath.set(normalizePathKey(node.relativePath), node);
      }
      for (const p of pendingProcessedPaths) {
        const key = normalizePathKey(p);
        if (!committedProcessedPaths.has(key)) {
          committedProcessedPaths.add(key);
          committedProcessedPathList.push(p);
        }
      }
      session = {
        ...session,
        discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
        processedCount: committedProcessedPathList.length,
        failedCount: session.failedCount + pendingFailedDelta,
        skippedCount: session.skippedCount + pendingSkippedDelta,
      };
    }
  }

  const finalNodes =
    discoveryCompleted && !capped && inaccessibleDirsSet.size === 0
      ? Array.from(committedNodeByNormPath.entries())
          .filter(([normKey]) => committedProcessedPaths.has(normKey))
          .map(([, node]) => node)
      : Array.from(committedNodeByNormPath.values());

  let terminalState: ScanSession['state'] = 'COMPLETED';
  if (session.failedCount > 0 && finalNodes.length === 0 && totalEligibleSeen > 0) {
    terminalState = 'FAILED';
  } else if (session.failedCount > 0 || inaccessibleDirsSet.size > 0 || capped) {
    terminalState = 'PARTIALLY_COMPLETED';
  }

  const endRes = transitionScanSession(session, terminalState, {
    discoveredCount: Math.max(session.discoveredCount, totalEligibleSeen),
    processedCount: committedProcessedPathList.length,
    resumeCursor: undefined,
  });
  if (endRes.auditEvent) auditEvents.push(endRes.auditEvent);

  if (onProgress) {
    onProgress(finalNodes.length, endRes.session);
  }

  return {
    rootName,
    nodes: assignDynamicSuggestedJd(finalNodes),
    skippedCount: endRes.session.skippedCount,
    capped,
    idRemap,
    fileAccessors,
    directoryHandle: rootHandle,
    sidecarBackup,
    session: endRes.session,
    auditEvents,
    peakQueueLength,
    committedBatchCount,
  };
}
