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
  ScanSession,
  TEXT_EXTENSIONS,
  WorkspacePersistedState,
} from '../types/graph';

export const MAX_SCAN_FILES = 2500;
export const SIDECAR_FILENAME = '.braun-graph.json';

const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2MB
const MAX_SIDECAR_BYTES = 25 * 1024 * 1024; // 25MB safety cap
const TEXT_SLICE_BYTES = 8192; // First 8KB offline read
const FINGERPRINT_SLICE_BYTES = 4096; // 4KB head + 4KB tail
const YIELD_INTERVAL = 50;

export interface FsWritableLike {
  write: (data: string | Blob) => Promise<void>;
  close: () => Promise<void>;
}

export interface FsHandleLike {
  kind: 'file' | 'directory';
  name: string;
  getFile?: () => Promise<File>;
  getFileHandle?: (name: string, options?: { create?: boolean }) => Promise<FsHandleLike>;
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
}

export interface ManagedScanOptions {
  folderRules: FolderRule[];
  existingPreservedMap: Map<string, FileNode>;
  onProgress?: (scanned: number, session: ScanSession) => void;
  controller?: ScanExecutionController;
  /** Optional resume state from a previously PAUSED ManagedScanResult */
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
  if (exact && !index.claimedIds.has(exact.id) && (exact.locked || exact.userModified)) {
    index.claimedIds.add(exact.id);
    return exact;
  }

  if (sizeBytes > 0 && fingerprint) {
    const candidates = index.byFingerprint.get(fingerprint);
    if (candidates) {
      const match = candidates.find(
        (c) => !index.claimedIds.has(c.id) && (c.locked || c.userModified)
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

export async function discoverFilesFromDirectoryHandle(
  rootHandle: FsHandleLike,
  controller?: ScanExecutionController
): Promise<FileDiscoveryResult> {
  const rootName = rootHandle.name || 'Local_Folder';
  const discovered: DiscoveredFileEntry[] = [];
  let skippedCount = 0;
  let capped = false;
  let sidecarBackup: WorkspacePersistedState | undefined;

  // Fair BFS traversal so top-level & shallow folders discover before deep trees
  const queue: Array<{ dir: FsHandleLike; prefix: string }> = [{ dir: rootHandle, prefix: '' }];
  let qHead = 0;

  while (qHead < queue.length && !capped) {
    if (controller?.isCancelled()) break;
    const { dir, prefix } = queue[qHead++];
    if (!dir.values) continue;

    const childDirs: Array<{ dir: FsHandleLike; prefix: string }> = [];

    for await (const entry of dir.values()) {
      if (controller?.isCancelled()) break;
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

      if (shouldIgnorePath(relPath)) {
        skippedCount++;
        continue;
      }

      if (entry.kind === 'directory') {
        childDirs.push({ dir: entry, prefix: relPath });
      } else if (entry.kind === 'file' && entry.getFile) {
        if (discovered.length >= MAX_SCAN_FILES) {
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
      }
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
  };
}

export async function discoverFilesFromFileList(
  fileList: FileList,
  controller?: ScanExecutionController
): Promise<FileDiscoveryResult> {
  const rawFiles = Array.from(fileList);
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

  for (const { file, relPath } of normalized) {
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

    if (!relPath || shouldIgnorePath(relPath)) {
      skippedCount++;
      continue;
    }

    if (discovered.length >= MAX_SCAN_FILES) {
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

export async function runManagedScanPipeline(
  discovery: FileDiscoveryResult,
  options: ManagedScanOptions
): Promise<ManagedScanResult> {
  const { folderRules, existingPreservedMap, onProgress, controller, resumeFrom } = options;
  const rootName = discovery.rootName;

  const nodes: FileNode[] = resumeFrom ? [...resumeFrom.processedNodes] : [];
  const fileAccessors = resumeFrom
    ? new Map<string, () => Promise<File>>(resumeFrom.fileAccessors)
    : new Map<string, () => Promise<File>>();
  const idRemap: Record<string, string> = resumeFrom ? { ...resumeFrom.idRemap } : {};
  const auditEvents: AuditEvent[] = resumeFrom ? [...resumeFrom.auditEvents] : [];
  const processedPaths = new Set<string>(nodes.map((n) => n.relativePath));

  const preservation = buildPreservationIndex(rootName, existingPreservedMap);

  // Initialize or resume ScanSession state machine
  let session: ScanSession = resumeFrom
    ? resumeFrom.session
    : createQueuedScanSession(rootName);

  const startTransition = transitionScanSession(session, 'RUNNING', {
    discoveredCount: Math.max(session.discoveredCount, discovery.discovered.length + processedPaths.size),
    skippedCount: discovery.skippedCount,
    capped: discovery.capped,
  });
  session = startTransition.session;
  if (startTransition.auditEvent) auditEvents.push(startTransition.auditEvent);

  // If cancelled already during discovery
  if (controller?.isCancelled()) {
    const cancelRes = transitionScanSession(session, 'CANCELLED', {
      processedCount: nodes.length,
    });
    if (cancelRes.auditEvent) auditEvents.push(cancelRes.auditEvent);
    return {
      rootName,
      nodes: assignDynamicSuggestedJd(nodes),
      skippedCount: discovery.skippedCount,
      capped: discovery.capped,
      idRemap,
      fileAccessors,
      directoryHandle: discovery.directoryHandle,
      sidecarBackup: discovery.sidecarBackup,
      session: cancelRes.session,
      auditEvents,
    };
  }

  let processedCounter = 0;

  for (let i = 0; i < discovery.discovered.length; i++) {
    const entry = discovery.discovered[i];

    // Skip already-processed entries on resume
    if (processedPaths.has(entry.relativePath)) {
      continue;
    }

    // Cooperative cancellation check (leaves caller free to discard partial scan without corrupting active vault)
    if (controller?.isCancelled()) {
      const cancelRes = transitionScanSession(session, 'CANCELLED', {
        processedCount: nodes.length,
        resumeCursor: entry.relativePath,
      });
      if (cancelRes.auditEvent) auditEvents.push(cancelRes.auditEvent);
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(nodes),
        skippedCount: discovery.skippedCount,
        capped: discovery.capped,
        idRemap,
        fileAccessors,
        directoryHandle: discovery.directoryHandle,
        sidecarBackup: discovery.sidecarBackup,
        session: cancelRes.session,
        auditEvents,
      };
    }

    // Cooperative pause check (saves exact resumeCursor + remainingEntries for safe resumption)
    if (controller?.isPaused()) {
      const pauseRes = transitionScanSession(session, 'PAUSED', {
        processedCount: nodes.length,
        resumeCursor: entry.relativePath,
      });
      if (pauseRes.auditEvent) auditEvents.push(pauseRes.auditEvent);
      return {
        rootName,
        nodes: assignDynamicSuggestedJd(nodes),
        skippedCount: discovery.skippedCount,
        capped: discovery.capped,
        idRemap,
        fileAccessors,
        directoryHandle: discovery.directoryHandle,
        sidecarBackup: discovery.sidecarBackup,
        session: pauseRes.session,
        auditEvents,
        remainingEntries: discovery.discovered.slice(i),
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

      nodes.push(node);
      processedPaths.add(entry.relativePath);
      fileAccessors.set(entry.relativePath, entry.getFile);

      const warningDetail = extracted.contentError || analysis.warnings[0];
      if (warningDetail) {
        session = { ...session, failedCount: session.failedCount + 1 };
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
      session = {
        ...session,
        processedCount: nodes.length,
        resumeCursor: entry.relativePath,
      };

      if (onProgress && processedCounter % 10 === 0) {
        onProgress(nodes.length, session);
      }
      if (processedCounter % YIELD_INTERVAL === 0) {
        await yieldToEventLoop();
      }
    } catch (err) {
      const failedState = transitionFileProcessingState(entry.processingState, 'FAILED', {
        targetId: entry.relativePath,
        detail: err instanceof Error ? err.message : 'File extraction failed',
      });
      if (failedState.auditEvent) auditEvents.push(failedState.auditEvent);
      session = {
        ...session,
        failedCount: session.failedCount + 1,
        skippedCount: session.skippedCount + 1,
      };
    }
  }

  // Finalize ScanSession state accurately based on failures vs successes
  let terminalState: ScanSession['state'] = 'COMPLETED';
  if (session.failedCount > 0 && nodes.length === 0 && discovery.discovered.length > 0) {
    terminalState = 'FAILED';
  } else if (session.failedCount > 0 || discovery.capped) {
    terminalState = 'PARTIALLY_COMPLETED';
  }

  const endRes = transitionScanSession(session, terminalState, {
    processedCount: nodes.length,
    resumeCursor: undefined,
  });
  if (endRes.auditEvent) auditEvents.push(endRes.auditEvent);

  return {
    rootName,
    nodes: assignDynamicSuggestedJd(nodes),
    skippedCount: endRes.session.skippedCount,
    capped: discovery.capped,
    idRemap,
    fileAccessors,
    directoryHandle: discovery.directoryHandle,
    sidecarBackup: discovery.sidecarBackup,
    session: endRes.session,
    auditEvents,
  };
}
