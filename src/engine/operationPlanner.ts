import {
  AuditEvent,
  DecisionActor,
  DEFAULT_ORGANIZATION_CONFIG,
  FileNode,
  OperationItem,
  OperationItemStatus,
  OperationItemType,
  OperationJournalEntry,
  OperationPlan,
  OperationPlanState,
  OperationResult,
  OrganizationConfig,
  SemanticRelationship,
} from '../types/graph';
import { SIDECAR_FILENAME } from './processPipeline';
import {
  createAuditEvent,
  InvalidStateTransitionError,
  transitionOperationPlanState,
} from './stateMachine';
import { sanitizeShortText } from './storage';

const MAX_PATH_LENGTH = 240;
const MAX_IMPORTED_PLANS = 30;
const MAX_ITEMS_PER_PLAN = 200;

const WINDOWS_RESERVED_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9',
]);

const DUMP_FOLDER_RX = /(^|\/)(00_?inbox|inbox|downloads|desktop|temp|tmp|scratch|misc|unsorted)$/i;

// ============================================================================
// 1. STRICT PATH TRAVERSAL & SAFETY VALIDATOR
// ============================================================================

export interface PathValidationResult {
  valid: boolean;
  normalized?: string;
  error?: string;
}

/**
 * Strictly validates that a path is a safe workspace-relative POSIX path with zero
 * traversal (`..`), zero absolute/drive/UNC escapes, zero control characters, and
 * no reserved OS device names or protected sidecar overwrites.
 */
export function validateSafeRelativePath(rawPath: string): PathValidationResult {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { valid: false, error: 'Path cannot be empty.' };
  }

  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F]/.test(rawPath)) {
    return { valid: false, error: 'Path contains forbidden ASCII control characters.' };
  }

  const trimmed = rawPath.trim();
  if (trimmed.length > MAX_PATH_LENGTH) {
    return { valid: false, error: `Path exceeds ${MAX_PATH_LENGTH}-character safety limit.` };
  }

  // Block absolute POSIX paths, UNC paths, and Windows drive-letter paths (C:\, D:/)
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    /^[a-zA-Z]:/.test(trimmed) ||
    trimmed.startsWith('~')
  ) {
    return { valid: false, error: 'Absolute, home-relative, or drive-letter paths are forbidden.' };
  }

  const normalized = trimmed.replace(/\\/g, '/');
  if (normalized.includes('//')) {
    return { valid: false, error: 'Path contains empty or duplicate path separators.' };
  }

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      return { valid: false, error: 'Path traversal segments ("." or "..") are forbidden.' };
    }
    if (/[<>:"|?*]/.test(seg)) {
      return { valid: false, error: `Path segment "${seg}" contains illegal filesystem characters.` };
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return { valid: false, error: `Path segment "${seg}" cannot end with a trailing dot or space.` };
    }
    const baseWithoutExt = seg.split('.')[0].toLowerCase();
    if (WINDOWS_RESERVED_NAMES.has(baseWithoutExt)) {
      return { valid: false, error: `Path segment "${seg}" uses a reserved OS device name.` };
    }
    if (seg.toLowerCase() === SIDECAR_FILENAME) {
      return { valid: false, error: `Protected metadata sidecar "${SIDECAR_FILENAME}" cannot be targeted by operation plans.` };
    }
  }

  return { valid: true, normalized };
}

// ============================================================================
// 2. OPERATION PLAN CREATION & SUGGESTION BUILDERS
// ============================================================================

let opPlanSeq = 0;

export function createOperationPlan(params: {
  workspaceName: string;
  title: string;
  items: Array<{
    type: OperationItemType;
    sourcePath?: string;
    destinationPath: string;
    reason: string;
    targetAssetId?: string;
    targetFingerprint?: string;
    targetDomainLayer?: FileNode['domainLayer'];
    confirmedIrreversible?: boolean;
  }>;
  summary?: string;
  now?: number;
}): { plan: OperationPlan; auditEvent: AuditEvent } {
  const now = params.now ?? Date.now();
  opPlanSeq = (opPlanSeq + 1) % 100_000;
  const planId = `op-plan-${now}-${opPlanSeq}`;

  const items: OperationItem[] = params.items.slice(0, MAX_ITEMS_PER_PLAN).map((item, idx) => ({
    id: `${planId}-item-${idx + 1}`,
    type: item.type,
    sourcePath: item.sourcePath,
    destinationPath: item.destinationPath,
    status: 'PENDING',
    reason: sanitizeShortText(item.reason, 180) || item.type,
    ...(item.targetAssetId ? { targetAssetId: item.targetAssetId } : {}),
    ...(item.targetFingerprint ? { targetFingerprint: item.targetFingerprint } : {}),
    ...(item.targetDomainLayer ? { targetDomainLayer: item.targetDomainLayer } : {}),
    ...(item.confirmedIrreversible ? { confirmedIrreversible: true } : {}),
  }));

  const plan: OperationPlan = {
    id: planId,
    workspaceName: sanitizeShortText(params.workspaceName, 64) || 'Workspace',
    title: sanitizeShortText(params.title, 96) || 'File Organization Plan',
    state: 'DRAFT',
    items,
    createdAt: now,
    summary: params.summary ? sanitizeShortText(params.summary, 200) : undefined,
  };

  const auditEvent = createAuditEvent({
    category: 'OPERATION',
    action: 'OPERATION_PLAN_CREATED',
    actor: 'HUMAN',
    targetId: plan.id,
    toState: 'DRAFT',
    detail: `Created DRAFT operation plan "${plan.title}" with ${items.length} proposed item(s).`,
    now,
  });

  return { plan, auditEvent };
}

/**
 * Generates a physical Five-Layer organization plan mapping each eligible FileNode
 * into its configured `OrganizationConfig.layerFolders[node.domainLayer]`.
 *
 * - Strictly separates DomainLayer physical placement from PARA/GTD metadata.
 * - Skips files already physically located inside their target layer folder.
 * - Disambiguates colliding filenames deterministically so no silent overwrite occurs.
 */
export function buildFiveLayerOrganizationPlan(
  workspaceName: string,
  nodes: FileNode[],
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG,
  options?: {
    targetNodeIds?: Set<string>;
    title?: string;
    onlyConfidentOrVerified?: boolean;
    now?: number;
  }
): {
  plan: OperationPlan;
  skippedAlreadyOrganizedCount: number;
  auditEvent: AuditEvent;
} {
  const rootSub = orgConfig.organizationRootSubpath.trim().replace(/^\/+|\/+$/g, '');
  const existingPathsLower = new Set(
    nodes.map((n) => n.relativePath.replace(/\\/g, '/').toLowerCase())
  );
  const plannedDestsLower = new Set<string>();
  const proposedItems: Array<{
    type: OperationItemType;
    sourcePath?: string;
    destinationPath: string;
    reason: string;
    targetAssetId?: string;
    targetFingerprint?: string;
    targetDomainLayer?: FileNode['domainLayer'];
  }> = [];

  let skippedAlreadyOrganizedCount = 0;

  const claimNonCollidingDest = (desired: string): string => {
    const isOccupied = (candidate: string) => {
      const low = candidate.toLowerCase();
      return plannedDestsLower.has(low) || existingPathsLower.has(low);
    };
    if (!isOccupied(desired)) {
      plannedDestsLower.add(desired.toLowerCase());
      return desired;
    }
    const dotIdx = desired.lastIndexOf('.');
    const slashIdx = desired.lastIndexOf('/');
    const hasExt = dotIdx > slashIdx;
    const base = hasExt ? desired.slice(0, dotIdx) : desired;
    const ext = hasExt ? desired.slice(dotIdx) : '';
    let counter = 2;
    let candidate = `${base}_${counter}${ext}`;
    while (isOccupied(candidate) && counter < 999) {
      counter++;
      candidate = `${base}_${counter}${ext}`;
    }
    plannedDestsLower.add(candidate.toLowerCase());
    return candidate;
  };

  for (const node of nodes) {
    if (node.trashed) continue;
    if (options?.targetNodeIds && !options.targetNodeIds.has(node.id)) continue;
    if (
      options?.onlyConfidentOrVerified &&
      !node.verified &&
      !node.locked &&
      node.confidence < 0.65
    ) {
      continue;
    }

    const layerFolder =
      orgConfig.layerFolders[node.domainLayer] ||
      DEFAULT_ORGANIZATION_CONFIG.layerFolders[node.domainLayer];
    const targetDir = rootSub ? `${rootSub}/${layerFolder}` : layerFolder;
    const relNorm = node.relativePath.replace(/\\/g, '/');

    if (relNorm.toLowerCase().startsWith(`${targetDir.toLowerCase()}/`)) {
      skippedAlreadyOrganizedCount++;
      continue;
    }

    const desiredDest = `${targetDir}/${node.name}`;
    const dest = claimNonCollidingDest(desiredDest);
    proposedItems.push({
      type: 'MOVE',
      sourcePath: relNorm,
      destinationPath: dest,
      reason: `Organize "${node.name}" into ${node.domainLayer} layer folder (${targetDir}).`,
      targetAssetId: node.assetId,
      targetFingerprint: node.fingerprint,
      targetDomainLayer: node.domainLayer,
    });
  }

  const created = createOperationPlan({
    workspaceName,
    title:
      options?.title ??
      `Five-Layer Physical Organization (${proposedItems.length} move${proposedItems.length === 1 ? '' : 's'})`,
    items: proposedItems,
    summary: `Maps ${proposedItems.length} file(s) to their configured 5-layer destination folders (${skippedAlreadyOrganizedCount} already organized).`,
    now: options?.now,
  });

  return {
    plan: created.plan,
    skippedAlreadyOrganizedCount,
    auditEvent: created.auditEvent,
  };
}

/**
 * Builds a reversible physical Vault Trash plan moving a file into `<trashFolder>/<stamp>_<seq>/<relativePath>`.
 * Honestly scoped to workspace Vault Trash (`.braun-trash`), NOT the OS Recycle Bin.
 */
export function buildTrashOperationPlan(
  workspaceName: string,
  node: FileNode,
  orgConfig: OrganizationConfig = DEFAULT_ORGANIZATION_CONFIG,
  options?: { now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent } {
  const now = options?.now ?? Date.now();
  const trashRoot = (orgConfig.trashFolder || '.braun-trash').replace(/^\/+|\/+$/g, '');
  const cleanRel = node.relativePath.replace(/\\/g, '/');
  const stamp = `${now}`;
  const dest = `${trashRoot}/${stamp}/${cleanRel}`;

  return createOperationPlan({
    workspaceName,
    title: `Move to Vault Trash: ${node.name}`,
    items: [
      {
        type: 'TRASH',
        sourcePath: cleanRel,
        destinationPath: dest,
        reason: `Move "${node.name}" to reversible Workspace Vault Trash (${trashRoot}).`,
        targetAssetId: node.assetId,
        targetFingerprint: node.fingerprint,
        targetDomainLayer: node.domainLayer,
      },
    ],
    summary: `Reversible physical move into ${trashRoot} (browser API cannot access OS Recycle Bin).`,
    now,
  });
}

/**
 * Builds an irreversible permanent-deletion plan. Execution is strictly blocked unless
 * `confirmedIrreversible === true` AND explicit human plan approval is recorded.
 */
export function buildPermanentDeletePlan(
  workspaceName: string,
  node: FileNode,
  confirmedIrreversible: boolean,
  options?: { now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent } {
  const now = options?.now ?? Date.now();
  const cleanRel = node.relativePath.replace(/\\/g, '/');

  return createOperationPlan({
    workspaceName,
    title: `Permanent Delete: ${node.name}`,
    items: [
      {
        type: 'DELETE_PERMANENT',
        sourcePath: cleanRel,
        destinationPath: cleanRel,
        reason: `IRREVERSIBLE permanent deletion of "${cleanRel}" from disk.`,
        targetAssetId: node.assetId,
        targetFingerprint: node.fingerprint,
        targetDomainLayer: node.domainLayer,
        confirmedIrreversible,
      },
    ],
    summary: 'Irreversible physical deletion (rollback impossible once executed).',
    now,
  });
}

/**
 * Generates a non-destructive DRAFT organization plan from classified workspace nodes
 * and detected duplicate relationships (moves/archives/duplicate staging — never deletes).
 */
export function buildSuggestedOrganizationPlan(
  workspaceName: string,
  nodes: FileNode[],
  relationships: SemanticRelationship[],
  options?: { title?: string; now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent } {
  const proposedItems: Array<{
    type: OperationItemType;
    sourcePath?: string;
    destinationPath: string;
    reason: string;
  }> = [];
  const plannedSources = new Set<string>();
  const plannedDests = new Set<string>();

  const claimDest = (desired: string): string => {
    if (!plannedDests.has(desired.toLowerCase())) {
      plannedDests.add(desired.toLowerCase());
      return desired;
    }
    const dotIdx = desired.lastIndexOf('.');
    const base = dotIdx > 0 ? desired.slice(0, dotIdx) : desired;
    const ext = dotIdx > 0 ? desired.slice(dotIdx) : '';
    let counter = 2;
    let candidate = `${base}_${counter}${ext}`;
    while (plannedDests.has(candidate.toLowerCase()) && counter < 99) {
      counter++;
      candidate = `${base}_${counter}${ext}`;
    }
    plannedDests.add(candidate.toLowerCase());
    return candidate;
  };

  // 1. Duplicate staging (safe DUPLICATE_RESOLUTION move to 99_Duplicates_Review/)
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const rel of relationships) {
    if (rel.type !== 'DUPLICATE_OF' || rel.state === 'REJECTED') continue;
    const dupNode = nodeById.get(rel.targetId);
    if (!dupNode || dupNode.trashed || plannedSources.has(dupNode.relativePath)) continue;
    if (dupNode.relativePath.startsWith('99_Duplicates_Review/')) continue;

    const dest = claimDest(`99_Duplicates_Review/${dupNode.name}`);
    plannedSources.add(dupNode.relativePath);
    proposedItems.push({
      type: 'DUPLICATE_RESOLUTION',
      sourcePath: dupNode.relativePath,
      destinationPath: dest,
      reason: `Stage duplicate of "${rel.sourceId}" into review quarantine folder.`,
    });
  }

  // 2. Archive misfiled ARCHIVE nodes
  for (const n of nodes) {
    if (n.trashed || plannedSources.has(n.relativePath)) continue;
    if (n.paraStatus === 'ARCHIVE' && !/^90[_.\s-]|archive|backup/i.test(n.folderPath)) {
      const dest = claimDest(`90_Archive/${n.name}`);
      plannedSources.add(n.relativePath);
      proposedItems.push({
        type: 'ARCHIVE',
        sourcePath: n.relativePath,
        destinationPath: dest,
        reason: `Archive file classified as ARCHIVE (${n.suggestedJd}).`,
      });
    }
  }

  // 3. Relocate classified inbox/root files into Johnny Decimal target folders
  for (const n of nodes) {
    if (n.trashed || plannedSources.has(n.relativePath)) continue;
    const inDumpOrRoot = !n.folderPath || DUMP_FOLDER_RX.test(n.folderPath);
    if (!inDumpOrRoot) continue;
    if (n.confidence < 0.65 && !n.verified && !n.locked) continue;

    const jdCode = n.johnnyDecimal || n.suggestedJd || '10.01';
    const targetFolder = `${jdCode}_${n.paraStatus}`;
    const dest = claimDest(`${targetFolder}/${n.name}`);
    plannedSources.add(n.relativePath);
    proposedItems.push({
      type: 'MOVE',
      sourcePath: n.relativePath,
      destinationPath: dest,
      reason: `Organize "${n.name}" from inbox/root into ${targetFolder}.`,
    });
  }

  return createOperationPlan({
    workspaceName,
    title: options?.title ?? `Suggested Workspace Organization (${proposedItems.length} ops)`,
    items: proposedItems,
    summary: `Non-destructive plan covering ${proposedItems.length} move/archive/duplicate-staging actions.`,
    now: options?.now,
  });
}

// ============================================================================
// 3. PRE-EXECUTION VALIDATOR (PATH, COLLISION, SYMLINK & PERMISSION CHECKS)
// ============================================================================

export interface OperationValidationOptions {
  symlinkPaths?: Set<string>;
  readOnlyPaths?: Set<string>;
  hasWritePermission?: boolean;
  now?: number;
}

export interface OperationValidationResult {
  plan: OperationPlan;
  valid: boolean;
  conflictCount: number;
  auditEvents: AuditEvent[];
}

export function validateOperationPlan(
  plan: OperationPlan,
  workspaceNodes: FileNode[],
  options: OperationValidationOptions = {}
): OperationValidationResult {
  const now = options.now ?? Date.now();
  const auditEvents: AuditEvent[] = [];

  // Enter VALIDATING state via explicit state machine
  const toValidating = transitionOperationPlanState(plan, 'VALIDATING', {
    actor: 'SYSTEM',
    now,
  });
  if (toValidating.auditEvent) auditEvents.push(toValidating.auditEvent);

  const existingPaths = new Set<string>(
    workspaceNodes.map((n) => n.relativePath.replace(/\\/g, '/').toLowerCase())
  );
  const movedAwaySources = new Set<string>();
  for (const item of plan.items) {
    if (
      item.sourcePath &&
      (item.type === 'MOVE' ||
        item.type === 'RENAME' ||
        item.type === 'ARCHIVE' ||
        item.type === 'DUPLICATE_RESOLUTION')
    ) {
      movedAwaySources.add(item.sourcePath.replace(/\\/g, '/').toLowerCase());
    }
  }

  const symlinkLower = new Set(
    Array.from(options.symlinkPaths ?? []).map((p) => p.replace(/\\/g, '/').toLowerCase())
  );
  const readOnlyLower = new Set(
    Array.from(options.readOnlyPaths ?? []).map((p) => p.replace(/\\/g, '/').toLowerCase())
  );
  const hasWritePerm = options.hasWritePermission ?? true;

  const claimedDestinations = new Set<string>();
  const claimedSources = new Set<string>();
  let conflictCount = 0;

  const validatedItems: OperationItem[] = toValidating.plan.items.map((item) => {
    const conflicts: string[] = [];

    if (!hasWritePerm) {
      conflicts.push('Workspace folder lacks write permission.');
    }

    const destCheck = validateSafeRelativePath(item.destinationPath);
    if (!destCheck.valid) {
      conflicts.push(`Invalid destinationPath: ${destCheck.error}`);
    }

    let normalizedSource: string | undefined;
    if (item.type !== 'CREATE_FOLDER') {
      const srcCheck = validateSafeRelativePath(item.sourcePath ?? '');
      if (!srcCheck.valid) {
        conflicts.push(`Invalid sourcePath: ${srcCheck.error}`);
      } else {
        normalizedSource = srcCheck.normalized;
        const srcLower = normalizedSource!.toLowerCase();
        if (!existingPaths.has(srcLower)) {
          conflicts.push(`Source file "${normalizedSource}" does not exist in mounted workspace.`);
        }
        if (symlinkLower.has(srcLower)) {
          conflicts.push(`Source "${normalizedSource}" is a symlink/reparse point (blocked for safety).`);
        }
        if (readOnlyLower.has(srcLower)) {
          conflicts.push(`Source "${normalizedSource}" is read-only / lacks write permission.`);
        }
        if (item.type !== 'COPY' && claimedSources.has(srcLower)) {
          conflicts.push(`Source "${normalizedSource}" is targeted by multiple operations in this plan.`);
        }
        if (item.type !== 'COPY') {
          claimedSources.add(srcLower);
        }
      }
    }

    if (destCheck.valid && destCheck.normalized && item.type !== 'DELETE_PERMANENT') {
      const destLower = destCheck.normalized.toLowerCase();
      if (normalizedSource && normalizedSource.toLowerCase() === destLower) {
        conflicts.push('Destination path is identical to source path (no-op).');
      }
      if (normalizedSource && destLower.startsWith(`${normalizedSource.toLowerCase()}/`)) {
        conflicts.push('Destination cannot be placed inside its own source path.');
      }
      if (symlinkLower.has(destLower)) {
        conflicts.push(`Destination "${destCheck.normalized}" targets a symlink (blocked for safety).`);
      }
      if (claimedDestinations.has(destLower)) {
        conflicts.push(`Batch destination collision on "${destCheck.normalized}".`);
      }
      // Existing file collision (unless that existing file is itself being moved away in the same plan)
      if (existingPaths.has(destLower) && !movedAwaySources.has(destLower)) {
        conflicts.push(`Destination "${destCheck.normalized}" already exists in workspace.`);
      }
      claimedDestinations.add(destLower);
    }

    if (item.type === 'DELETE_PERMANENT' && !item.confirmedIrreversible) {
      conflicts.push('Permanent deletion requires explicit irreversible confirmation.');
    }

    if (conflicts.length > 0) {
      conflictCount++;
      return {
        ...item,
        status: 'CONFLICT' as OperationItemStatus,
        conflictDetail: conflicts.join(' '),
      };
    }

    const cleanDest = destCheck.normalized!;
    const rollbackHint =
      item.type === 'DELETE_PERMANENT'
        ? 'Irreversible deletion — rollback not possible'
        : item.type === 'CREATE_FOLDER'
          ? `Remove empty folder "${cleanDest}"`
          : item.type === 'COPY'
            ? `Remove copied file "${cleanDest}"`
            : item.type === 'TRASH'
              ? `Restore "${cleanDest}" back to "${normalizedSource}"`
              : `Move "${cleanDest}" back to "${normalizedSource}"`;

    return {
      ...item,
      sourcePath: normalizedSource,
      destinationPath: cleanDest,
      status: 'VALIDATED' as OperationItemStatus,
      conflictDetail: undefined,
      rollbackHint,
    };
  });

  const isPlanValid = validatedItems.length > 0 && conflictCount === 0;
  const targetState: OperationPlanState = isPlanValid ? 'READY' : 'DRAFT';
  const finalizeRes = transitionOperationPlanState(
    { ...toValidating.plan, items: validatedItems },
    targetState,
    {
      actor: 'SYSTEM',
      detail: isPlanValid
        ? `Validated operation plan "${plan.title}" (${validatedItems.length} safe items) -> READY.`
        : `Validation found ${conflictCount} conflict(s) in "${plan.title}"; returned to DRAFT.`,
      now,
    }
  );
  if (finalizeRes.auditEvent) auditEvents.push(finalizeRes.auditEvent);

  return {
    plan: finalizeRes.plan,
    valid: isPlanValid,
    conflictCount,
    auditEvents,
  };
}

// ============================================================================
// 4. EXPLICIT HUMAN APPROVAL GATE & SAFE EXECUTION / ROLLBACK ENGINE
// ============================================================================

export function submitPlanForApproval(
  plan: OperationPlan,
  options?: { now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent | null } {
  return transitionOperationPlanState(plan, 'AWAITING_APPROVAL', {
    actor: 'SYSTEM',
    now: options?.now,
  });
}

export function approveOperationPlan(
  plan: OperationPlan,
  actor: DecisionActor,
  options?: { now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent | null } {
  if (actor !== 'HUMAN') {
    throw new InvalidStateTransitionError(
      'OperationPlanState',
      plan.state,
      `APPROVED (actor=${actor} forbidden; HUMAN approval required)`
    );
  }
  const hasConflicts = plan.items.some((i) => i.status === 'CONFLICT' || i.status === 'PENDING');
  if (hasConflicts || plan.items.length === 0) {
    throw new InvalidStateTransitionError(
      'OperationPlanState',
      plan.state,
      'APPROVED (plan must be validated with zero conflicts before approval)'
    );
  }

  return transitionOperationPlanState(plan, 'APPROVED', {
    actor: 'HUMAN',
    now: options?.now,
  });
}

export function cancelOperationPlan(
  plan: OperationPlan,
  actor: DecisionActor = 'HUMAN',
  options?: { now?: number }
): { plan: OperationPlan; auditEvent: AuditEvent | null } {
  return transitionOperationPlanState(plan, 'CANCELLED', {
    actor,
    now: options?.now,
  });
}

export interface RollbackRecord {
  itemId: string;
  type: OperationItemType;
  sourcePath?: string;
  destinationPath: string;
  executedAt: number;
}

export interface OperationExecutor {
  executeItem: (item: OperationItem) => Promise<void | OperationResult>;
  rollbackItem?: (record: RollbackRecord) => Promise<void>;
}

export interface OperationExecutionResult {
  plan: OperationPlan;
  succeededCount: number;
  failedCount: number;
  rollbackLog: RollbackRecord[];
  results: OperationResult[];
  journalEntries: OperationJournalEntry[];
  auditEvents: AuditEvent[];
}

/**
 * Executes an OperationPlan ONLY if it has passed explicit HUMAN approval
 * (`state === 'APPROVED' && approvedBy === 'HUMAN'`). Isolates per-item failures,
 * transitions through `EXECUTING -> VERIFYING -> terminal`, and records an ordered
 * rollback log + persistent OperationJournalEntry list for every executed item.
 */
export async function executeOperationPlan(
  plan: OperationPlan,
  executor: OperationExecutor,
  options?: { now?: number; onJournalEntry?: (entry: OperationJournalEntry) => Promise<void> | void }
): Promise<OperationExecutionResult> {
  if (plan.state !== 'APPROVED' || plan.approvedBy !== 'HUMAN') {
    throw new InvalidStateTransitionError(
      'OperationPlanState',
      plan.state,
      'EXECUTING (strict HUMAN approval gate required)'
    );
  }

  const now = options?.now ?? Date.now();
  const auditEvents: AuditEvent[] = [];
  const rollbackLog: RollbackRecord[] = [];
  const results: OperationResult[] = [];
  const journalEntries: OperationJournalEntry[] = [];

  const startRes = transitionOperationPlanState(plan, 'EXECUTING', {
    actor: 'HUMAN',
    now,
  });
  if (startRes.auditEvent) auditEvents.push(startRes.auditEvent);

  let succeededCount = 0;
  let failedCount = 0;
  const updatedItems: OperationItem[] = [];

  for (const item of startRes.plan.items) {
    if (item.status !== 'VALIDATED') {
      updatedItems.push({ ...item, status: 'SKIPPED' });
      continue;
    }

    const itemStartedAt = Date.now();
    try {
      const execOut = await executor.executeItem(item);
      succeededCount++;
      const execTs = Date.now();
      const verified = Boolean(execOut && execOut.verified);
      const itemStatus: OperationItemStatus = verified ? 'VERIFIED' : 'EXECUTED';
      const rollbackPossible =
        item.type === 'DELETE_PERMANENT'
          ? false
          : execOut
            ? execOut.rollbackPossible
            : true;

      if (rollbackPossible) {
        rollbackLog.push({
          itemId: item.id,
          type: item.type,
          sourcePath: item.sourcePath,
          destinationPath: item.destinationPath,
          executedAt: execTs,
        });
      }

      const opResult: OperationResult = execOut ?? {
        itemId: item.id,
        type: item.type,
        sourcePath: item.sourcePath,
        destinationPath: item.destinationPath,
        status: itemStatus,
        verified,
        rollbackPossible,
        timestamp: execTs,
      };
      results.push(opResult);

      const journalEntry: OperationJournalEntry = {
        id: `jrn-${plan.id}-${item.id}`,
        planId: plan.id,
        workspaceName: plan.workspaceName,
        itemId: item.id,
        type: item.type,
        sourcePath: item.sourcePath,
        destinationPath: item.destinationPath,
        originalAssetId: item.targetAssetId,
        originalFingerprint: item.targetFingerprint ?? opResult.verifiedFingerprint,
        status: itemStatus,
        verified,
        rollbackPossible,
        rollbackHint: item.rollbackHint,
        startedAt: itemStartedAt,
        completedAt: execTs,
        verifiedAt: verified ? execTs : undefined,
      };
      journalEntries.push(journalEntry);
      if (options?.onJournalEntry) {
        await options.onJournalEntry(journalEntry);
      }

      updatedItems.push({
        ...item,
        status: itemStatus,
        errorMessage: undefined,
      });
    } catch (err) {
      failedCount++;
      const msg = err instanceof Error ? err.message : 'Operation execution failed';
      const cleanMsg = sanitizeShortText(msg, 160);
      const failTs = Date.now();

      results.push({
        itemId: item.id,
        type: item.type,
        sourcePath: item.sourcePath,
        destinationPath: item.destinationPath,
        status: 'FAILED',
        verified: false,
        rollbackPossible: false,
        errorMessage: cleanMsg,
        timestamp: failTs,
      });

      const failJournal: OperationJournalEntry = {
        id: `jrn-${plan.id}-${item.id}`,
        planId: plan.id,
        workspaceName: plan.workspaceName,
        itemId: item.id,
        type: item.type,
        sourcePath: item.sourcePath,
        destinationPath: item.destinationPath,
        originalAssetId: item.targetAssetId,
        originalFingerprint: item.targetFingerprint,
        status: 'FAILED',
        verified: false,
        rollbackPossible: false,
        errorMessage: cleanMsg,
        startedAt: itemStartedAt,
        completedAt: failTs,
      };
      journalEntries.push(failJournal);
      if (options?.onJournalEntry) {
        await options.onJournalEntry(failJournal);
      }

      updatedItems.push({
        ...item,
        status: 'FAILED',
        errorMessage: cleanMsg,
      });
      auditEvents.push(
        createAuditEvent({
          category: 'OPERATION',
          action: 'OPERATION_ITEM_FAILED',
          actor: 'SYSTEM',
          targetId: item.id,
          detail: `Operation ${item.type} failed on "${item.sourcePath ?? item.destinationPath}": ${msg}`,
        })
      );
    }
  }

  // Pass through VERIFYING before settling to terminal state
  const verifyRes = transitionOperationPlanState(
    { ...startRes.plan, items: updatedItems },
    'VERIFYING',
    { actor: 'SYSTEM' }
  );
  if (verifyRes.auditEvent) auditEvents.push(verifyRes.auditEvent);

  const terminalState: OperationPlanState =
    failedCount === 0
      ? 'COMPLETED'
      : succeededCount > 0
        ? 'PARTIALLY_COMPLETED'
        : 'FAILED';

  const endRes = transitionOperationPlanState(verifyRes.plan, terminalState, {
    actor: 'SYSTEM',
    detail: `Operation plan "${plan.title}" finished ${terminalState} (${succeededCount} executed, ${failedCount} failed).`,
  });
  if (endRes.auditEvent) auditEvents.push(endRes.auditEvent);

  return {
    plan: endRes.plan,
    succeededCount,
    failedCount,
    rollbackLog,
    results,
    journalEntries,
    auditEvents,
  };
}

/**
 * Rolls back executed items in strict reverse (LIFO) order, transitions the plan
 * through `ROLLING_BACK -> ROLLED_BACK / ROLLBACK_FAILED`, and preserves journal entries
 * whenever any rollback fails (e.g. destination occupied collision).
 */
export async function rollbackExecutedOperationPlan(
  plan: OperationPlan,
  rollbackLog: RollbackRecord[],
  executor: Pick<OperationExecutor, 'rollbackItem'>,
  existingJournal: OperationJournalEntry[] = []
): Promise<{
  plan: OperationPlan;
  rolledBackCount: number;
  failedRollbackCount: number;
  updatedJournal: OperationJournalEntry[];
  auditEvents: AuditEvent[];
}> {
  if (typeof executor.rollbackItem !== 'function') {
    throw new Error('Executor does not provide a rollbackItem handler.');
  }

  const auditEvents: AuditEvent[] = [];
  let workingPlan = plan;
  if (
    plan.state === 'COMPLETED' ||
    plan.state === 'PARTIALLY_COMPLETED' ||
    plan.state === 'FAILED'
  ) {
    const startRb = transitionOperationPlanState(plan, 'ROLLING_BACK', { actor: 'HUMAN' });
    workingPlan = startRb.plan;
    if (startRb.auditEvent) auditEvents.push(startRb.auditEvent);
  }

  const rolledBackIds = new Set<string>();
  const failedRollbackErrors = new Map<string, string>();
  let rolledBackCount = 0;
  let failedRollbackCount = 0;

  // Reverse LIFO order
  for (let i = rollbackLog.length - 1; i >= 0; i--) {
    const rec = rollbackLog[i];
    try {
      await executor.rollbackItem(rec);
      rolledBackIds.add(rec.itemId);
      rolledBackCount++;
    } catch (err) {
      failedRollbackCount++;
      const msg = err instanceof Error ? err.message : 'Unknown error';
      failedRollbackErrors.set(rec.itemId, sanitizeShortText(msg, 160));
      auditEvents.push(
        createAuditEvent({
          category: 'OPERATION',
          action: 'OPERATION_ROLLBACK_FAILED',
          actor: 'SYSTEM',
          targetId: rec.itemId,
          detail: `Rollback failed for "${rec.destinationPath}": ${msg}`,
        })
      );
    }
  }

  const nextItems: OperationItem[] = workingPlan.items.map((item) => {
    if (rolledBackIds.has(item.id)) return { ...item, status: 'ROLLED_BACK' };
    if (failedRollbackErrors.has(item.id)) {
      return {
        ...item,
        status: 'ROLLBACK_FAILED',
        errorMessage: failedRollbackErrors.get(item.id),
      };
    }
    return item;
  });

  const now = Date.now();
  const updatedJournal: OperationJournalEntry[] = existingJournal.map((entry) => {
    if (entry.planId !== plan.id) return entry;
    if (rolledBackIds.has(entry.itemId)) {
      return {
        ...entry,
        status: 'ROLLED_BACK',
        rollbackPossible: false,
        rolledBackAt: now,
      };
    }
    if (failedRollbackErrors.has(entry.itemId)) {
      return {
        ...entry,
        status: 'ROLLBACK_FAILED',
        errorMessage: failedRollbackErrors.get(entry.itemId),
      };
    }
    return entry;
  });

  const finalState: OperationPlanState =
    failedRollbackCount > 0 ? 'ROLLBACK_FAILED' : 'ROLLED_BACK';

  let finalizedPlan: OperationPlan = { ...workingPlan, items: nextItems };
  if (workingPlan.state === 'ROLLING_BACK') {
    const endRb = transitionOperationPlanState(finalizedPlan, finalState, {
      actor: 'HUMAN',
      detail: `Rolled back ${rolledBackCount} item(s) for plan "${plan.title}" (${failedRollbackCount} rollback failure(s)).`,
      now,
    });
    finalizedPlan = endRb.plan;
    if (endRb.auditEvent) auditEvents.push(endRb.auditEvent);
  } else {
    auditEvents.push(
      createAuditEvent({
        category: 'OPERATION',
        action: 'OPERATION_PLAN_ROLLED_BACK',
        actor: 'HUMAN',
        targetId: plan.id,
        detail: `Rolled back ${rolledBackCount} item(s) for plan "${plan.title}" (${failedRollbackCount} rollback failure(s)).`,
        now,
      })
    );
  }

  return {
    plan: finalizedPlan,
    rolledBackCount,
    failedRollbackCount,
    updatedJournal,
    auditEvents,
  };
}

// ============================================================================
// 5. HARDENED LITERAL-PATH SCRIPT PREVIEW & IMPORT SANITIZATION
// ============================================================================

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Generates a safe, non-interpolated PowerShell organization script with `-DryRun`
 * support for READY or APPROVED operation plans.
 */
export function generateSafeOperationPlanScript(plan: OperationPlan): string {
  if (plan.state !== 'READY' && plan.state !== 'APPROVED') {
    throw new Error('Only validated READY or APPROVED operation plans can generate an execution script.');
  }

  const lines: string[] = [
    '# BRAUN // GRAPH-01 — Validated Local Organization Plan Script',
    `# Plan: ${plan.title}`,
    `# Workspace: ${plan.workspaceName}`,
    'param([switch]$DryRun)',
    "$ErrorActionPreference = 'Stop'",
    '$Root = $PSScriptRoot',
    '',
  ];

  for (const item of plan.items) {
    if (item.status !== 'VALIDATED') continue;
    const destWin = item.destinationPath.replace(/\//g, '\\');
    const srcWin = item.sourcePath ? item.sourcePath.replace(/\//g, '\\') : '';

    if (item.type === 'CREATE_FOLDER') {
      lines.push(`$dest = Join-Path $Root ${psSingleQuote(destWin)}`);
      lines.push('if ($DryRun) { Write-Host "[DRY-RUN] mkdir $dest" } else { New-Item -ItemType Directory -Force -LiteralPath $dest | Out-Null }');
    } else if (item.type === 'COPY') {
      lines.push(`$src = Join-Path $Root ${psSingleQuote(srcWin)}`);
      lines.push(`$dest = Join-Path $Root ${psSingleQuote(destWin)}`);
      lines.push('if ($DryRun) { Write-Host "[DRY-RUN] copy $src -> $dest" } else { New-Item -ItemType Directory -Force -LiteralPath (Split-Path -Parent $dest) | Out-Null; Copy-Item -LiteralPath $src -Destination $dest }');
    } else {
      lines.push(`$src = Join-Path $Root ${psSingleQuote(srcWin)}`);
      lines.push(`$dest = Join-Path $Root ${psSingleQuote(destWin)}`);
      lines.push('if ($DryRun) { Write-Host "[DRY-RUN] move $src -> $dest" } else { New-Item -ItemType Directory -Force -LiteralPath (Split-Path -Parent $dest) | Out-Null; Move-Item -LiteralPath $src -Destination $dest }');
    }
  }

  return lines.join('\r\n') + '\r\n';
}

export function sanitizeImportedOperationPlans(raw: unknown): OperationPlan[] {
  if (!Array.isArray(raw)) return [];
  const validStates = new Set<OperationPlanState>([
    'DRAFT',
    'VALIDATING',
    'READY',
    'AWAITING_APPROVAL',
    'APPROVED',
    'EXECUTING',
    'VERIFYING',
    'COMPLETED',
    'PARTIALLY_COMPLETED',
    'FAILED',
    'ROLLING_BACK',
    'ROLLED_BACK',
    'ROLLBACK_FAILED',
    'CANCELLED',
  ]);
  const validItemTypes = new Set<OperationItemType>([
    'MOVE',
    'RENAME',
    'COPY',
    'CREATE_FOLDER',
    'ARCHIVE',
    'DUPLICATE_RESOLUTION',
    'TRASH',
    'DELETE_PERMANENT',
  ]);
  const validItemStatuses = new Set<OperationItemStatus>([
    'PENDING',
    'VALIDATED',
    'CONFLICT',
    'EXECUTED',
    'VERIFIED',
    'FAILED',
    'SKIPPED',
    'ROLLED_BACK',
    'ROLLBACK_FAILED',
  ]);

  const cleaned: OperationPlan[] = [];
  for (const item of raw.slice(-MAX_IMPORTED_PLANS)) {
    if (!item || typeof item !== 'object') continue;
    const p = item as Partial<OperationPlan>;
    if (typeof p.id !== 'string' || typeof p.title !== 'string') continue;
    let state: OperationPlanState = validStates.has(p.state as OperationPlanState)
      ? (p.state as OperationPlanState)
      : 'DRAFT';
    // Never allow an untrusted imported JSON file to auto-enter APPROVED, EXECUTING, VERIFYING, or ROLLING_BACK
    if (
      state === 'APPROVED' ||
      state === 'EXECUTING' ||
      state === 'VALIDATING' ||
      state === 'VERIFYING' ||
      state === 'ROLLING_BACK'
    ) {
      state = 'DRAFT';
    }

    const cleanItems: OperationItem[] = Array.isArray(p.items)
      ? p.items
          .filter((it) => Boolean(it && typeof it === 'object' && typeof it.id === 'string'))
          .slice(0, MAX_ITEMS_PER_PLAN)
          .map((it) => ({
            id: sanitizeShortText(it.id, 80) || it.id,
            type: validItemTypes.has(it.type as OperationItemType)
              ? (it.type as OperationItemType)
              : 'MOVE',
            sourcePath: it.sourcePath ? sanitizeShortText(it.sourcePath, MAX_PATH_LENGTH) : undefined,
            destinationPath: sanitizeShortText(it.destinationPath, MAX_PATH_LENGTH),
            status: validItemStatuses.has(it.status as OperationItemStatus)
              ? (it.status as OperationItemStatus)
              : 'PENDING',
            reason: sanitizeShortText(it.reason, 180) || 'Imported operation',
            conflictDetail: it.conflictDetail ? sanitizeShortText(it.conflictDetail, 200) : undefined,
            errorMessage: it.errorMessage ? sanitizeShortText(it.errorMessage, 160) : undefined,
            rollbackHint: it.rollbackHint ? sanitizeShortText(it.rollbackHint, 200) : undefined,
            // Never import pre-confirmed irreversible delete flags from untrusted JSON
            confirmedIrreversible: false,
          }))
      : [];

    cleaned.push({
      id: sanitizeShortText(p.id, 80) || p.id,
      workspaceName: sanitizeShortText(p.workspaceName, 64) || 'Workspace',
      title: sanitizeShortText(p.title, 96) || 'Imported Plan',
      state,
      items: cleanItems,
      createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
      approvedAt: state === 'DRAFT' ? undefined : p.approvedAt,
      approvedBy: state === 'DRAFT' ? undefined : p.approvedBy,
      executedAt: typeof p.executedAt === 'number' ? p.executedAt : undefined,
      verifiedAt: typeof p.verifiedAt === 'number' ? p.verifiedAt : undefined,
      rolledBackAt: typeof p.rolledBackAt === 'number' ? p.rolledBackAt : undefined,
      summary: p.summary ? sanitizeShortText(p.summary, 200) : undefined,
    });
  }
  return cleaned;
}
