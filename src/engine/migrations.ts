import {
  AuditEvent,
  FileNode,
  FileProcessingState,
  OperationPlan,
  ReviewTask,
  ScanSession,
  SemanticRelationship,
  WORKSPACE_SCHEMA_VERSION,
  WorkspaceLifecycleState,
  WorkspacePersistedState,
} from '../types/graph';

const VALID_PROCESSING_STATES = new Set<FileProcessingState>([
  'DISCOVERED',
  'METADATA_EXTRACTED',
  'CONTENT_EXTRACTED',
  'ANALYZED',
  'CLASSIFIED',
  'NEEDS_REVIEW',
  'VERIFIED',
  'FAILED',
]);

const VALID_WORKSPACE_STATES = new Set<WorkspaceLifecycleState>([
  'UNMOUNTED',
  'MOUNTED',
  'SCANNING',
  'PAUSED',
  'READY',
  'ERROR',
]);

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const KNOWN_WORKSPACE_TOP_KEYS = new Set([
  'version',
  'schemaVersion',
  'workspaceName',
  'nodes',
  'manualLinks',
  'folderRules',
  'globalTags',
  'theme',
  'ollama',
  'updatedAt',
  'workspaceState',
  'relationships',
  'scanSessions',
  'reviewTasks',
  'operationPlans',
  'operationJournal',
  'organizationConfig',
  'activeScanCheckpoint',
  'auditLog',
  'preservedUnknownFields',
]);

export interface WorkspaceValidationResult {
  valid: boolean;
  errors: string[];
  detectedVersion: number;
}

export interface WorkspaceMigrationResult {
  state: WorkspacePersistedState;
  fromVersion: number;
  toVersion: number;
  migrated: boolean;
  preservedUnknownKeys: string[];
}

export interface MigrationRecoveryRecord {
  vaultName: string;
  capturedAt: number;
  fromVersion: number;
  rawPayload: unknown;
}

export function deriveStableAssetId(
  node: Pick<FileNode, 'assetId' | 'fingerprint' | 'rootName' | 'relativePath' | 'id'>
): string {
  if (typeof node.assetId === 'string' && node.assetId.trim().length > 0) {
    return node.assetId.trim();
  }
  if (typeof node.fingerprint === 'string' && node.fingerprint.trim().length > 0) {
    return `fp:${node.fingerprint.trim()}`;
  }
  const root = node.rootName || 'vault';
  const rel = node.relativePath || node.id;
  return `path:${root}:${rel}`;
}

export function deriveInitialProcessingState(
  node: Pick<FileNode, 'processingState' | 'locked' | 'verified' | 'confidence'>
): FileProcessingState {
  if (node.processingState && VALID_PROCESSING_STATES.has(node.processingState)) {
    return node.processingState;
  }
  if (node.verified || node.locked) {
    return 'VERIFIED';
  }
  if (typeof node.confidence === 'number' && node.confidence < 0.65) {
    return 'NEEDS_REVIEW';
  }
  return 'CLASSIFIED';
}

export function detectSchemaVersion(raw: Record<string, unknown>): number {
  if (typeof raw.schemaVersion === 'number' && Number.isFinite(raw.schemaVersion)) {
    return Math.floor(raw.schemaVersion);
  }
  if (typeof raw.version === 'number' && Number.isFinite(raw.version)) {
    return Math.floor(raw.version);
  }
  return 1;
}

export function validateRawWorkspacePayload(raw: unknown): WorkspaceValidationResult {
  const errors: string[] = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      valid: false,
      errors: ['Workspace payload must be a JSON object.'],
      detectedVersion: 0,
    };
  }

  const obj = raw as Record<string, unknown>;
  const detectedVersion = detectSchemaVersion(obj);

  if (!Array.isArray(obj.nodes)) {
    errors.push('Invalid workspace payload: missing nodes array.');
  }

  const optionalArrayFields = [
    'manualLinks',
    'folderRules',
    'globalTags',
    'relationships',
    'scanSessions',
    'reviewTasks',
    'operationPlans',
    'operationJournal',
    'auditLog',
  ] as const;

  for (const field of optionalArrayFields) {
    if (obj[field] !== undefined && !Array.isArray(obj[field])) {
      errors.push(`Invalid workspace payload: "${field}" must be an array when present.`);
    }
  }

  if (obj.workspaceName !== undefined && typeof obj.workspaceName !== 'string') {
    errors.push('Invalid workspace payload: "workspaceName" must be a string.');
  }

  return {
    valid: errors.length === 0,
    errors,
    detectedVersion,
  };
}

export function extractUnknownTopLevelFields(
  raw: Record<string, unknown>
): Record<string, unknown> | undefined {
  const preserved: Record<string, unknown> = {};

  if (
    raw.preservedUnknownFields &&
    typeof raw.preservedUnknownFields === 'object' &&
    !Array.isArray(raw.preservedUnknownFields)
  ) {
    for (const [k, v] of Object.entries(raw.preservedUnknownFields as Record<string, unknown>)) {
      if (!FORBIDDEN_OBJECT_KEYS.has(k) && !KNOWN_WORKSPACE_TOP_KEYS.has(k)) {
        preserved[k] = v;
      }
    }
  }

  for (const [key, value] of Object.entries(raw)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key) || KNOWN_WORKSPACE_TOP_KEYS.has(key)) continue;
    preserved[key] = value;
  }

  return Object.keys(preserved).length > 0 ? preserved : undefined;
}

function normalizeNodeForV2(node: FileNode): FileNode {
  const verified = typeof node.verified === 'boolean' ? node.verified : Boolean(node.locked);
  const processingState = deriveInitialProcessingState({
    processingState: node.processingState,
    locked: node.locked,
    verified,
    confidence: node.confidence,
  });

  return {
    ...node,
    assetId: deriveStableAssetId(node),
    verified,
    processingState,
  };
}

function migrateV1ToV2(
  rawObj: Record<string, unknown>,
  now: number,
  preservedUnknownFields: Record<string, unknown> | undefined
): WorkspacePersistedState {
  const rawNodes = Array.isArray(rawObj.nodes) ? (rawObj.nodes as FileNode[]) : [];
  const upgradedNodes = rawNodes
    .filter((n): n is FileNode => Boolean(n && typeof n === 'object' && typeof n.id === 'string'))
    .map(normalizeNodeForV2);

  const existingAuditLog = Array.isArray(rawObj.auditLog)
    ? (rawObj.auditLog as AuditEvent[])
    : [];

  const migrationEvent: AuditEvent = {
    id: `mig-v1-v2-${now}`,
    timestamp: now,
    category: 'MIGRATION',
    action: 'SCHEMA_UPGRADE',
    actor: 'SYSTEM',
    detail: `Migrated workspace schema from v1 to v${WORKSPACE_SCHEMA_VERSION} (${upgradedNodes.length} files preserved).`,
    fromState: 'v1',
    toState: `v${WORKSPACE_SCHEMA_VERSION}`,
  };

  const rawWsState = rawObj.workspaceState as WorkspaceLifecycleState | undefined;
  const workspaceState: WorkspaceLifecycleState =
    rawWsState && VALID_WORKSPACE_STATES.has(rawWsState)
      ? rawWsState
      : upgradedNodes.length > 0
        ? 'READY'
        : 'UNMOUNTED';

  return {
    version: WORKSPACE_SCHEMA_VERSION,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    workspaceName:
      typeof rawObj.workspaceName === 'string' && rawObj.workspaceName.trim()
        ? rawObj.workspaceName
        : 'UNMOUNTED',
    nodes: upgradedNodes,
    manualLinks: Array.isArray(rawObj.manualLinks)
      ? (rawObj.manualLinks as WorkspacePersistedState['manualLinks'])
      : [],
    folderRules: Array.isArray(rawObj.folderRules)
      ? (rawObj.folderRules as WorkspacePersistedState['folderRules'])
      : [],
    globalTags: Array.isArray(rawObj.globalTags)
      ? (rawObj.globalTags as WorkspacePersistedState['globalTags'])
      : [],
    theme: rawObj.theme === 'crt80' ? 'crt80' : 'rams',
    ollama: (rawObj.ollama as WorkspacePersistedState['ollama']) || {
      enabled: false,
      endpoint: 'http://127.0.0.1:11434/api/generate',
      model: 'qwen3.5:9b',
    },
    updatedAt: typeof rawObj.updatedAt === 'number' ? rawObj.updatedAt : now,
    workspaceState,
    relationships: Array.isArray(rawObj.relationships)
      ? (rawObj.relationships as SemanticRelationship[])
      : [],
    scanSessions: Array.isArray(rawObj.scanSessions)
      ? (rawObj.scanSessions as ScanSession[]).slice(-20)
      : [],
    reviewTasks: Array.isArray(rawObj.reviewTasks) ? (rawObj.reviewTasks as ReviewTask[]) : [],
    operationPlans: Array.isArray(rawObj.operationPlans)
      ? (rawObj.operationPlans as OperationPlan[])
      : [],
    auditLog: [...existingAuditLog, migrationEvent].slice(-200),
    ...(preservedUnknownFields ? { preservedUnknownFields } : {}),
  };
}

/**
 * Validates and incrementally migrates any v1 or v2 workspace payload to the current
 * schema version (`WORKSPACE_SCHEMA_VERSION`). Idempotent on already-migrated v2 data,
 * preserves all legacy user decisions, and retains unknown/future top-level fields.
 */
export function migrateWorkspaceState(
  raw: unknown,
  options?: { now?: number }
): WorkspaceMigrationResult {
  const validation = validateRawWorkspacePayload(raw);
  if (!validation.valid) {
    throw new Error(validation.errors.join(' '));
  }

  const now = options?.now ?? Date.now();
  const rawObj = raw as Record<string, unknown>;
  const fromVersion = validation.detectedVersion;
  const preservedUnknownFields = extractUnknownTopLevelFields(rawObj);
  const preservedUnknownKeys = preservedUnknownFields ? Object.keys(preservedUnknownFields) : [];

  if (fromVersion < WORKSPACE_SCHEMA_VERSION) {
    const upgraded = migrateV1ToV2(rawObj, now, preservedUnknownFields);
    return {
      state: upgraded,
      fromVersion,
      toVersion: WORKSPACE_SCHEMA_VERSION,
      migrated: true,
      preservedUnknownKeys,
    };
  }

  // Already v2 (or newer compatible envelope): normalize gently without duplicating migration audit events
  const rawNodes = Array.isArray(rawObj.nodes) ? (rawObj.nodes as FileNode[]) : [];
  const normalizedNodes = rawNodes
    .filter((n): n is FileNode => Boolean(n && typeof n === 'object' && typeof n.id === 'string'))
    .map(normalizeNodeForV2);

  const rawWsState = rawObj.workspaceState as WorkspaceLifecycleState | undefined;
  const workspaceState: WorkspaceLifecycleState =
    rawWsState && VALID_WORKSPACE_STATES.has(rawWsState)
      ? rawWsState
      : normalizedNodes.length > 0
        ? 'READY'
        : 'UNMOUNTED';

  const normalized: WorkspacePersistedState = {
    version: WORKSPACE_SCHEMA_VERSION,
    schemaVersion: Math.max(WORKSPACE_SCHEMA_VERSION, fromVersion),
    workspaceName:
      typeof rawObj.workspaceName === 'string' && rawObj.workspaceName.trim()
        ? rawObj.workspaceName
        : 'UNMOUNTED',
    nodes: normalizedNodes,
    manualLinks: Array.isArray(rawObj.manualLinks)
      ? (rawObj.manualLinks as WorkspacePersistedState['manualLinks'])
      : [],
    folderRules: Array.isArray(rawObj.folderRules)
      ? (rawObj.folderRules as WorkspacePersistedState['folderRules'])
      : [],
    globalTags: Array.isArray(rawObj.globalTags)
      ? (rawObj.globalTags as WorkspacePersistedState['globalTags'])
      : [],
    theme: rawObj.theme === 'crt80' ? 'crt80' : 'rams',
    ollama: (rawObj.ollama as WorkspacePersistedState['ollama']) || {
      enabled: false,
      endpoint: 'http://127.0.0.1:11434/api/generate',
      model: 'qwen3.5:9b',
    },
    updatedAt: typeof rawObj.updatedAt === 'number' ? rawObj.updatedAt : now,
    workspaceState,
    relationships: Array.isArray(rawObj.relationships)
      ? (rawObj.relationships as SemanticRelationship[])
      : [],
    scanSessions: Array.isArray(rawObj.scanSessions)
      ? (rawObj.scanSessions as ScanSession[]).slice(-20)
      : [],
    reviewTasks: Array.isArray(rawObj.reviewTasks) ? (rawObj.reviewTasks as ReviewTask[]) : [],
    operationPlans: Array.isArray(rawObj.operationPlans)
      ? (rawObj.operationPlans as OperationPlan[])
      : [],
    operationJournal: Array.isArray(rawObj.operationJournal)
      ? (rawObj.operationJournal as WorkspacePersistedState['operationJournal'])
      : [],
    ...(rawObj.organizationConfig && typeof rawObj.organizationConfig === 'object'
      ? { organizationConfig: rawObj.organizationConfig as WorkspacePersistedState['organizationConfig'] }
      : {}),
    ...(rawObj.activeScanCheckpoint && typeof rawObj.activeScanCheckpoint === 'object'
      ? { activeScanCheckpoint: rawObj.activeScanCheckpoint as WorkspacePersistedState['activeScanCheckpoint'] }
      : {}),
    auditLog: Array.isArray(rawObj.auditLog)
      ? (rawObj.auditLog as AuditEvent[]).slice(-300)
      : [],
    ...(preservedUnknownFields ? { preservedUnknownFields } : {}),
  };

  return {
    state: normalized,
    fromVersion,
    toVersion: normalized.schemaVersion ?? WORKSPACE_SCHEMA_VERSION,
    migrated: false,
    preservedUnknownKeys,
  };
}

/**
 * Produces a portable JSON object for export/sidecar backup, re-attaching any
 * preserved unknown/future top-level fields without overwriting core fields.
 */
export function serializeWorkspaceForExport(
  state: WorkspacePersistedState
): Record<string, unknown> {
  const { preservedUnknownFields, ...core } = state;
  const output: Record<string, unknown> = {
    ...core,
    version: WORKSPACE_SCHEMA_VERSION,
    schemaVersion: Math.max(WORKSPACE_SCHEMA_VERSION, state.schemaVersion ?? WORKSPACE_SCHEMA_VERSION),
  };

  if (preservedUnknownFields) {
    for (const [k, v] of Object.entries(preservedUnknownFields)) {
      if (!FORBIDDEN_OBJECT_KEYS.has(k) && !KNOWN_WORKSPACE_TOP_KEYS.has(k)) {
        output[k] = v;
      }
    }
  }

  return output;
}
