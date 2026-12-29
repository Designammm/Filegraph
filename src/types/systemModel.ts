/**
 * BRAUN // GRAPH-01 — System Modeling & Architecture Evolution (V01.16 Contracts)
 *
 * Additive, backward-compatible logical data structures and explicit state types.
 * Extends FileNode, ManualLink, GraphEdge, FolderRule, OllamaConfig, and
 * WorkspacePersistedState without parallel data duplication.
 */

export const WORKSPACE_SCHEMA_VERSION = 2 as const;

// ============================================================================
// 1. EXPLICIT PROCESS STATE TYPES (INDEPENDENT FROM DOMAIN / PARA / GTD)
// ============================================================================

export type WorkspaceLifecycleState =
  | 'UNMOUNTED'
  | 'MOUNTED'
  | 'SCANNING'
  | 'PAUSED'
  | 'READY'
  | 'ERROR';

export type ScanSessionState =
  | 'CREATED'
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
  | 'INTERRUPTED'
  | 'RESUMABLE'
  | 'COMPLETED'
  | 'PARTIALLY_COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type FileProcessingState =
  | 'DISCOVERED'
  | 'METADATA_EXTRACTED'
  | 'CONTENT_EXTRACTED'
  | 'ANALYZED'
  | 'CLASSIFIED'
  | 'NEEDS_REVIEW'
  | 'VERIFIED'
  | 'FAILED';

export type FileOrganizationStatus =
  | 'UNORGANIZED'
  | 'READY'
  | 'AWAITING_APPROVAL'
  | 'ORGANIZING'
  | 'ORGANIZED'
  | 'FAILED'
  | 'CONFLICT';

export type RelationshipState =
  | 'PROPOSED'
  | 'NEEDS_REVIEW'
  | 'ACCEPTED'
  | 'REJECTED'
  | 'MANUAL';

export type OperationPlanState =
  | 'DRAFT'
  | 'VALIDATING'
  | 'READY'
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'EXECUTING'
  | 'VERIFYING'
  | 'COMPLETED'
  | 'PARTIALLY_COMPLETED'
  | 'FAILED'
  | 'ROLLING_BACK'
  | 'ROLLED_BACK'
  | 'ROLLBACK_FAILED'
  | 'CANCELLED';

export type WorkspacePermissionStatus = 'granted' | 'prompt' | 'denied' | 'unsupported';

// ============================================================================
// 2. EVIDENCE, CONTENT REPRESENTATIONS & CLASSIFICATION PROVENANCE
// ============================================================================

/**
 * Priority-ordered evidence provenance categories.
 * Human verification and manual edits always outrank automated/AI suggestions.
 */
export type EvidenceSource =
  | 'HUMAN_VERIFIED'
  | 'MANUAL_EDIT'
  | 'FOLDER_RULE'
  | 'EXPLICIT_CONTENT'
  | 'FILE_METADATA'
  | 'PATH_HEURISTIC'
  | 'AI_SUGGESTION'
  | 'RELATIONSHIP_SIGNAL'
  | 'MIGRATED_LEGACY';

export type DecisionActor = 'SYSTEM' | 'AI' | 'HUMAN';

export type ContentRepresentationKind =
  | 'text_excerpt'
  | 'frontmatter'
  | 'binary_header'
  | 'xmp_metadata'
  | 'token_summary';

export type ExtractionStatus = 'PENDING' | 'READY' | 'SKIPPED' | 'FAILED';

export interface ContentRepresentation {
  id: string;
  fileId: string;
  kind: ContentRepresentationKind;
  status: ExtractionStatus;
  mimeOrExt: string;
  byteLength?: number;
  contentHash?: string;
  summary?: string;
  extractedAt: number;
  errorMessage?: string;
}

export type ExtractedFactKind =
  | 'metadata'
  | 'content'
  | 'frontmatter'
  | 'wikilink'
  | 'xmp'
  | 'structure'
  | 'fingerprint';

export interface ExtractedFact {
  id: string;
  fileId: string;
  kind: ExtractedFactKind;
  key: string;
  value: string;
  source: EvidenceSource;
  extractedAt: number;
  confidence?: number;
}

export type ClassificationDimension =
  | 'DOMAIN_LAYER'
  | 'PARA_STATUS'
  | 'GTD_STATE'
  | 'TAGS'
  | 'COMPOSITE';

export interface ClassificationDecision {
  id: string;
  fileId: string;
  dimension: ClassificationDimension;
  proposedValue: string;
  source: EvidenceSource;
  confidence: number;
  verified: boolean;
  reason: string;
  supportingFactIds: string[];
  conflictingWithIds?: string[];
  createdAt: number;
  decidedBy: DecisionActor;
}

// ============================================================================
// 3. TYPED SEMANTIC RELATIONSHIPS
// ============================================================================

export type SemanticRelationshipType =
  | 'SAME_PROJECT'
  | 'SAME_TOPIC'
  | 'REFERENCES'
  | 'DEPENDS_ON'
  | 'VERSION_OF'
  | 'DUPLICATE_OF'
  | 'DERIVED_FROM'
  | 'RELATED_TO'
  | 'CONTAINS'
  | 'PART_OF';

export interface RelationshipEvidence {
  factId?: string;
  source: EvidenceSource;
  summary: string;
  weight: number;
}

export interface SemanticRelationship {
  id: string;
  sourceId: string;
  targetId: string;
  type: SemanticRelationshipType;
  state: RelationshipState;
  confidence: number;
  evidence: RelationshipEvidence[];
  createdBy: DecisionActor;
  locked?: boolean;
  manualLinkId?: string;
  createdAt: number;
  updatedAt: number;
}

// ============================================================================
// 4. FIVE-LAYER ORGANIZATION MAPPING, SCAN CHECKPOINTS, OPERATIONS & JOURNAL
// ============================================================================

export type DomainLayerDestinationMap = Record<
  'FILES_ASSETS' | 'KNOWLEDGE' | 'TASKS_PROJECTS' | 'TOOLS_SYSTEMS' | 'ARCHIVE_BACKUP',
  string
>;

export interface OrganizationConfig {
  /** Optional relative subfolder root inside the mounted workspace ('' = workspace root) */
  organizationRootSubpath: string;
  /** Explicit configurable physical destination folder per DomainLayer */
  layerFolders: DomainLayerDestinationMap;
  /** Workspace-local recoverable trash directory (honest browser-safe alternative to OS Recycle Bin) */
  trashFolder: string;
  /** Explicit user opt-in for auto-creating organization plans on classification (off by default) */
  autoOrganizeEnabled: boolean;
  /** Even when autoOrganizeEnabled is on, require explicit human approval before executing */
  requireApprovalForAutoOrganize: boolean;
}

export const DEFAULT_DOMAIN_LAYER_FOLDERS: DomainLayerDestinationMap = {
  FILES_ASSETS: '01_Files_Assets',
  KNOWLEDGE: '02_Knowledge',
  TASKS_PROJECTS: '03_Tasks_Projects',
  TOOLS_SYSTEMS: '04_Tools_Systems',
  ARCHIVE_BACKUP: '05_Archive_Backup',
};

export const DEFAULT_ORGANIZATION_CONFIG: OrganizationConfig = {
  organizationRootSubpath: '',
  layerFolders: { ...DEFAULT_DOMAIN_LAYER_FOLDERS },
  trashFolder: '.braun-trash',
  autoOrganizeEnabled: false,
  requireApprovalForAutoOrganize: true,
};

export interface ScanSession {
  id: string;
  workspaceName: string;
  state: ScanSessionState;
  startedAt: number;
  completedAt?: number;
  discoveredCount: number;
  processedCount: number;
  failedCount: number;
  skippedCount: number;
  capped: boolean;
  resumeCursor?: string;
  checkpointId?: string;
  errorMessage?: string;
}

export interface ScanCheckpointTraversalState {
  /** Deterministic queue of unvisited directory relative paths ('' represents workspace root) */
  pendingDirectories: string[];
  /** Directory currently being iterated when paused mid-directory */
  activeDirectory?: string;
  /** Lexicographically sorted last entry name already queued/handled in activeDirectory */
  activeDirectoryCursor?: string;
  /** True once directory traversal has exhausted all discoverable directories */
  discoveryCompleted: boolean;
  /** Relative paths of directories skipped due to permission or read errors */
  inaccessibleDirectories?: string[];
}

export interface ScanCheckpoint {
  id: string;
  sessionId: string;
  workspaceName: string;
  state: ScanSessionState;
  startedAt: number;
  updatedAt: number;
  discoveredCount: number;
  processedCount: number;
  failedCount: number;
  skippedCount: number;
  /** Normalized relative paths already processed in durably committed batches */
  processedPaths: string[];
  /** Normalized relative paths that failed with isolated per-file errors */
  failedPaths: string[];
  /** Remaining queued-but-unprocessed relative paths for duplicate-safe continuation */
  pendingPaths: string[];
  resumeCursor?: string;
  /** Strictly monotonic batch commit counter (advances ONLY after durable persistence succeeds) */
  commitSequence?: number;
  /** Timestamp of last durably committed batch */
  committedAt?: number;
  /** Total number of durably committed batches in this scan session */
  committedBatchCount?: number;
  /** Durable bounded-discovery traversal state for crash-safe pause/resume */
  traversal?: ScanCheckpointTraversalState;
}

export type ReviewTaskKind = 'CLASSIFICATION' | 'RELATIONSHIP' | 'CONFLICT' | 'OPERATION';

export interface ReviewTask {
  id: string;
  kind: ReviewTaskKind;
  targetId: string;
  status: 'OPEN' | 'RESOLVED' | 'DISMISSED';
  priority: number;
  reason: string;
  createdAt: number;
  resolvedAt?: number;
}

export type OperationItemType =
  | 'MOVE'
  | 'RENAME'
  | 'COPY'
  | 'CREATE_FOLDER'
  | 'ARCHIVE'
  | 'DUPLICATE_RESOLUTION'
  | 'TRASH'
  | 'DELETE_PERMANENT';

export type OperationItemStatus =
  | 'PENDING'
  | 'VALIDATED'
  | 'CONFLICT'
  | 'EXECUTED'
  | 'VERIFIED'
  | 'FAILED'
  | 'SKIPPED'
  | 'ROLLED_BACK'
  | 'ROLLBACK_FAILED';

export interface OperationItem {
  id: string;
  type: OperationItemType;
  sourcePath?: string;
  destinationPath: string;
  status: OperationItemStatus;
  reason: string;
  conflictDetail?: string;
  errorMessage?: string;
  rollbackHint?: string;
  /** Optional stable FileNode asset identity for idempotent verification & rollback */
  targetAssetId?: string;
  targetFingerprint?: string;
  targetDomainLayer?: 'FILES_ASSETS' | 'KNOWLEDGE' | 'TASKS_PROJECTS' | 'TOOLS_SYSTEMS' | 'ARCHIVE_BACKUP';
  /** Required explicit confirmation flag for DELETE_PERMANENT */
  confirmedIrreversible?: boolean;
}

export interface OperationPlan {
  id: string;
  workspaceName: string;
  title: string;
  state: OperationPlanState;
  items: OperationItem[];
  createdAt: number;
  approvedAt?: number;
  approvedBy?: 'HUMAN';
  executedAt?: number;
  verifiedAt?: number;
  rolledBackAt?: number;
  summary?: string;
}

export interface OperationResult {
  itemId: string;
  type: OperationItemType;
  sourcePath?: string;
  destinationPath: string;
  status: OperationItemStatus;
  verified: boolean;
  verifiedSizeBytes?: number;
  verifiedFingerprint?: string;
  rollbackPossible: boolean;
  errorMessage?: string;
  timestamp: number;
}

export interface OperationJournalEntry {
  id: string;
  planId: string;
  workspaceName: string;
  itemId: string;
  type: OperationItemType;
  sourcePath?: string;
  destinationPath: string;
  originalAssetId?: string;
  originalFingerprint?: string;
  status: OperationItemStatus;
  verified: boolean;
  rollbackPossible: boolean;
  rollbackHint?: string;
  conflictDetail?: string;
  errorMessage?: string;
  startedAt: number;
  completedAt?: number;
  verifiedAt?: number;
  rolledBackAt?: number;
}

export type AuditCategory =
  | 'WORKSPACE'
  | 'SCAN'
  | 'CLASSIFICATION'
  | 'RELATIONSHIP'
  | 'OPERATION'
  | 'MIGRATION'
  | 'SECURITY';

export interface AuditEvent {
  id: string;
  timestamp: number;
  category: AuditCategory;
  action: string;
  actor: DecisionActor;
  targetId?: string;
  detail: string;
  fromState?: string;
  toState?: string;
}

// ============================================================================
// 5. V2 WORKSPACE ENVELOPE (ADDITIVE PERSISTENCE EXTENSION)
// ============================================================================

export interface WorkspaceEvolutionEnvelope {
  schemaVersion?: number;
  workspaceState?: WorkspaceLifecycleState;
  relationships?: SemanticRelationship[];
  scanSessions?: ScanSession[];
  reviewTasks?: ReviewTask[];
  operationPlans?: OperationPlan[];
  operationJournal?: OperationJournalEntry[];
  organizationConfig?: OrganizationConfig;
  activeScanCheckpoint?: ScanCheckpoint | null;
  auditLog?: AuditEvent[];
  /**
   * Preserves unknown/future top-level fields found during load/import
   * so migrations never silently discard unrecognized workspace data.
   */
  preservedUnknownFields?: Record<string, unknown>;
}
