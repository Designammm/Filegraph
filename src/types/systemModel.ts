/**
 * BRAUN // GRAPH-01 — System Modeling & Architecture Evolution (Phase 1 Foundation)
 *
 * Additive, backward-compatible logical data structures and explicit state types.
 * Designed to extend existing FileNode, ManualLink, GraphEdge, FolderRule,
 * OllamaConfig, and WorkspacePersistedState without parallel data duplication.
 */

export const WORKSPACE_SCHEMA_VERSION = 2 as const;

// ============================================================================
// 1. EXPLICIT PROCESS STATE TYPES (INDEPENDENT FROM DOMAIN / PARA / GTD)
// ============================================================================

export type WorkspaceLifecycleState =
  | 'UNMOUNTED'
  | 'MOUNTED'
  | 'SCANNING'
  | 'READY'
  | 'ERROR';

export type ScanSessionState =
  | 'QUEUED'
  | 'RUNNING'
  | 'PAUSED'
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
  | 'APPROVED'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'PARTIALLY_COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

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
// 4. SCAN SESSIONS, REVIEW TASKS, SAFE OPERATION PLANS & AUDIT TRAIL
// ============================================================================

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
  errorMessage?: string;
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
  | 'DUPLICATE_RESOLUTION';

export type OperationItemStatus =
  | 'PENDING'
  | 'VALIDATED'
  | 'CONFLICT'
  | 'EXECUTED'
  | 'FAILED'
  | 'SKIPPED'
  | 'ROLLED_BACK';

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
  summary?: string;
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
  auditLog?: AuditEvent[];
  /**
   * Preserves unknown/future top-level fields found during load/import
   * so migrations never silently discard unrecognized workspace data.
   */
  preservedUnknownFields?: Record<string, unknown>;
}
