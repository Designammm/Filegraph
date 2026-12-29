import type {
  AuditEvent,
  ClassificationDecision,
  ContentRepresentation,
  ExtractedFact,
  FileOrganizationStatus,
  FileProcessingState,
  OperationJournalEntry,
  OperationPlan,
  OrganizationConfig,
  RelationshipEvidence,
  RelationshipState,
  ReviewTask,
  ScanCheckpoint,
  ScanSession,
  SemanticRelationship,
  SemanticRelationshipType,
  WorkspaceLifecycleState,
} from './systemModel';

export * from './systemModel';

export type DomainLayer =
  | 'FILES_ASSETS'
  | 'KNOWLEDGE'
  | 'TASKS_PROJECTS'
  | 'TOOLS_SYSTEMS'
  | 'ARCHIVE_BACKUP';

export type ParaStatus = 'PROJECT' | 'AREA' | 'RESOURCE' | 'ARCHIVE';

export type AssetRole =
  | 'Master Source'
  | 'Export Deliverable'
  | 'Reference'
  | 'Font/3D';

export type GtdState =
  | 'INBOX_CLARIFY'
  | 'NEXT_ACTION'
  | 'WAITING'
  | 'REFERENCE'
  | 'DONE';

export type ManualLinkType =
  | 'belongs-to-project'
  | 'derived-from'
  | 'references';

export type EdgeKind =
  | 'wikilink'
  | 'stem'
  | 'johnny_decimal'
  | 'manual'
  | 'tag';

export type LayoutMode = 'FREE_FORCE' | 'EXPLODE_RADIAL' | 'PARA_QUADRANTS' | 'FIVE_LAYERS';

export type ThemeMode = 'rams' | 'crt80';

export interface DamMeta {
  assetRole: AssetRole;
  brandContext: string;
  sizeBytes: number;
}

export interface FileNode {
  id: string;
  name: string;
  ext: string;
  relativePath: string;
  folderPath: string;
  rootName: string;
  sizeBytes: number;
  lastModified: number;

  // Orthogonal Architecture (5 Layers x 5 Standards, PARA as Spine)
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  johnnyDecimal: string | null;
  suggestedJd: string;
  damMeta?: DamMeta;
  gtdState: GtdState;
  tags: string[];

  // Parsing & Extraction
  wikilinks: string[];
  projectRef?: string;
  excerpt?: string;

  // Human-in-the-loop Confidence & Lock
  confidence: number;
  confidenceReason: string;
  locked: boolean;
  userModified?: boolean;
  trashed?: boolean;
  fingerprint?: string;

  // Optional pinned canvas position
  pinned?: boolean;
  fx?: number;
  fy?: number;

  // Phase 1 Additive System-Modeling Extensions (FileAsset identity, processing state, evidence)
  assetId?: string;
  processingState?: FileProcessingState;
  verified?: boolean;
  representations?: ContentRepresentation[];
  facts?: ExtractedFact[];
  classificationHistory?: ClassificationDecision[];
  lastError?: string;

  // V01.16 Physical Organization & Trash Recovery Tracking
  organizationStatus?: FileOrganizationStatus;
  intendedDestinationPath?: string;
  lastVerifiedAt?: number;
  trashedFromPath?: string;
  trashedAt?: number;
}

export interface ManualLink {
  id: string;
  sourceId: string;
  targetId: string;
  relation: ManualLinkType;
  createdAt: number;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  hard: boolean;
  label?: string;
  manualLinkId?: string;

  // Phase 1 Additive Relationship Semantics
  relationshipId?: string;
  semanticType?: SemanticRelationshipType;
  state?: RelationshipState;
  confidence?: number;
  evidence?: RelationshipEvidence[];
}

export interface FolderRule {
  id: string;
  folderPath: string;
  extPattern: string; // e.g., '.psd', 'media', 'markdown', '*'
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  gtdState: GtdState;
  assetRole?: AssetRole;
  tags: string[];
  createdAt: number;
}

export interface OllamaConfig {
  enabled: boolean;
  endpoint: string;
  model: string;
}

export interface ClarificationOption {
  key: '1' | '2' | '3' | '4';
  label: string;
  description: string;
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  gtdState: GtdState;
  assetRole?: AssetRole;
  defaultTags: string[];
}

export interface ClarificationQuestion {
  prompt: string;
  extGroup: string;
  options: ClarificationOption[];
  suggestedTags: string[];
}

export interface WorkspacePersistedState {
  version: 1 | 2;
  schemaVersion?: number;
  workspaceName: string;
  nodes: FileNode[];
  manualLinks: ManualLink[];
  folderRules: FolderRule[];
  globalTags: string[];
  theme: ThemeMode;
  ollama: OllamaConfig;
  updatedAt: number;

  // Phase 1 + V01.16 Additive System-Modeling Extensions
  workspaceState?: WorkspaceLifecycleState;
  relationships?: SemanticRelationship[];
  scanSessions?: ScanSession[];
  reviewTasks?: ReviewTask[];
  operationPlans?: OperationPlan[];
  operationJournal?: OperationJournalEntry[];
  organizationConfig?: OrganizationConfig;
  activeScanCheckpoint?: ScanCheckpoint | null;
  auditLog?: AuditEvent[];
  preservedUnknownFields?: Record<string, unknown>;
}

export const DOMAIN_META: Record<
  DomainLayer,
  { label: string; shortLabel: string; cssVar: string; ramsHex: string; crtHex: string }
> = {
  FILES_ASSETS: {
    label: 'Files & Assets',
    shortLabel: 'DAM Assets',
    cssVar: '--domain-files',
    ramsHex: '#D95326',
    crtHex: '#FFB000',
  },
  KNOWLEDGE: {
    label: 'Knowledge',
    shortLabel: 'Knowledge',
    cssVar: '--domain-knowledge',
    ramsHex: '#2B5B84',
    crtHex: '#5CFF8D',
  },
  TASKS_PROJECTS: {
    label: 'Tasks & Projects',
    shortLabel: 'Projects',
    cssVar: '--domain-tasks',
    ramsHex: '#3E6B48',
    crtHex: '#B8FF42',
  },
  TOOLS_SYSTEMS: {
    label: 'Tools & Systems',
    shortLabel: 'Systems',
    cssVar: '--domain-tools',
    ramsHex: '#2B2B29',
    crtHex: '#D4E6C3',
  },
  ARCHIVE_BACKUP: {
    label: 'Archive & Backup',
    shortLabel: 'Archive',
    cssVar: '--domain-archive',
    ramsHex: '#8E8B82',
    crtHex: '#4F7848',
  },
};

export const PARA_META: Record<ParaStatus, { index: string; label: string; shortLabel: string }> = {
  PROJECT: { index: '1', label: '1. Projects', shortLabel: 'Projects' },
  AREA: { index: '2', label: '2. Areas', shortLabel: 'Areas' },
  RESOURCE: { index: '3', label: '3. Resources', shortLabel: 'Resources' },
  ARCHIVE: { index: '4', label: '4. Archives', shortLabel: 'Archives' },
};

export const GTD_META: Record<GtdState, string> = {
  INBOX_CLARIFY: 'Inbox / Clarify',
  NEXT_ACTION: 'Next Action',
  WAITING: 'Waiting',
  REFERENCE: 'Reference',
  DONE: 'Done',
};

export const DAM_EXTENSIONS = new Set([
  '.psd',
  '.psb',
  '.ai',
  '.indd',
  '.idml',
  '.eps',
  '.pdf',
  '.afdesign',
  '.svg',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.mp4',
  '.mov',
  '.mp3',
  '.wav',
  '.aep',
  '.prproj',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
  '.glb',
  '.gltf',
  '.dxf',
  '.stl',
  '.step',
  '.obj',
  '.fbx',
  '.toe',
  '.tox',
]);

export const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.json', '.yaml', '.yml']);

export const DEFAULT_GLOBAL_TAGS = [
  'branding',
  'work-project',
  'self-authored',
  'knowledge-base',
  'podcast-article',
  'ai-system',
  'master-file',
  'deliverable',
  '3d-asset',
  'typography',
  'client-brief',
  'design-system',
  'archive-2025',
  'یادداشت-فارسی',
];
