import {
  AuditCategory,
  AuditEvent,
  DecisionActor,
  FileProcessingState,
  OperationPlan,
  OperationPlanState,
  RelationshipState,
  ScanSession,
  ScanSessionState,
  SemanticRelationship,
  WorkspaceLifecycleState,
} from '../types/graph';

/**
 * Thrown whenever code attempts a state transition not permitted by the
 * explicit state machine graph.
 */
export class InvalidStateTransitionError extends Error {
  public readonly machine: string;
  public readonly fromState: string;
  public readonly toState: string;

  constructor(machine: string, fromState: string, toState: string) {
    super(`Invalid ${machine} transition: ${fromState} -> ${toState}`);
    this.name = 'InvalidStateTransitionError';
    this.machine = machine;
    this.fromState = fromState;
    this.toState = toState;
  }
}

export interface TransitionResult<TState> {
  state: TState;
  changed: boolean;
  auditEvent: AuditEvent | null;
}

export interface TransitionOptions {
  actor?: DecisionActor;
  targetId?: string;
  detail?: string;
  now?: number;
}

let auditSeq = 0;

export function createAuditEvent(params: {
  category: AuditCategory;
  action: string;
  actor: DecisionActor;
  detail: string;
  targetId?: string;
  fromState?: string;
  toState?: string;
  now?: number;
}): AuditEvent {
  const ts = params.now ?? Date.now();
  auditSeq = (auditSeq + 1) % 100_000;
  return {
    id: `aud-${ts}-${auditSeq}`,
    timestamp: ts,
    category: params.category,
    action: params.action,
    actor: params.actor,
    targetId: params.targetId,
    detail: params.detail,
    fromState: params.fromState,
    toState: params.toState,
  };
}

export function appendAuditEvents(
  existing: AuditEvent[] | undefined,
  incoming: AuditEvent[],
  maxEntries = 300
): AuditEvent[] {
  const base = Array.isArray(existing) ? existing : [];
  if (incoming.length === 0) return base.slice(-maxEntries);
  return [...base, ...incoming].slice(-maxEntries);
}

// ============================================================================
// A. WORKSPACE STATE MACHINE
// ============================================================================

export const ALLOWED_WORKSPACE_TRANSITIONS: Record<
  WorkspaceLifecycleState,
  readonly WorkspaceLifecycleState[]
> = {
  UNMOUNTED: ['MOUNTED', 'SCANNING', 'ERROR'],
  MOUNTED: ['SCANNING', 'PAUSED', 'READY', 'UNMOUNTED', 'ERROR'],
  SCANNING: ['PAUSED', 'READY', 'MOUNTED', 'UNMOUNTED', 'ERROR'],
  PAUSED: ['SCANNING', 'READY', 'MOUNTED', 'UNMOUNTED', 'ERROR'],
  READY: ['SCANNING', 'PAUSED', 'MOUNTED', 'UNMOUNTED', 'ERROR'],
  ERROR: ['UNMOUNTED', 'MOUNTED', 'SCANNING', 'PAUSED', 'READY'],
};

export function canTransitionWorkspace(
  from: WorkspaceLifecycleState,
  to: WorkspaceLifecycleState
): boolean {
  if (from === to) return true;
  return ALLOWED_WORKSPACE_TRANSITIONS[from].includes(to);
}

export function transitionWorkspaceState(
  from: WorkspaceLifecycleState,
  to: WorkspaceLifecycleState,
  options: TransitionOptions = {}
): TransitionResult<WorkspaceLifecycleState> {
  if (!canTransitionWorkspace(from, to)) {
    throw new InvalidStateTransitionError('WorkspaceState', from, to);
  }
  if (from === to) {
    return { state: to, changed: false, auditEvent: null };
  }
  return {
    state: to,
    changed: true,
    auditEvent: createAuditEvent({
      category: 'WORKSPACE',
      action: 'STATE_TRANSITION',
      actor: options.actor ?? 'SYSTEM',
      targetId: options.targetId,
      fromState: from,
      toState: to,
      detail: options.detail ?? `Workspace transitioned ${from} -> ${to}.`,
      now: options.now,
    }),
  };
}

// ============================================================================
// B. SCAN SESSION STATE MACHINE (WITH INTERRUPTION & RESUME RECOVERY)
// ============================================================================

export const ALLOWED_SCAN_SESSION_TRANSITIONS: Record<
  ScanSessionState,
  readonly ScanSessionState[]
> = {
  CREATED: ['RUNNING', 'CANCELLED', 'FAILED'],
  QUEUED: ['RUNNING', 'CANCELLED', 'FAILED'],
  RUNNING: ['PAUSED', 'INTERRUPTED', 'COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'CANCELLED'],
  PAUSED: ['RUNNING', 'RESUMABLE', 'CANCELLED', 'FAILED'],
  INTERRUPTED: ['RESUMABLE', 'CANCELLED', 'FAILED'],
  RESUMABLE: ['RUNNING', 'CANCELLED', 'FAILED'],
  COMPLETED: [],
  PARTIALLY_COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export function canTransitionScanSession(
  from: ScanSessionState,
  to: ScanSessionState
): boolean {
  if (from === to) return true;
  return ALLOWED_SCAN_SESSION_TRANSITIONS[from].includes(to);
}

export function transitionScanSession(
  session: ScanSession,
  to: ScanSessionState,
  patch: Partial<
    Pick<
      ScanSession,
      | 'discoveredCount'
      | 'processedCount'
      | 'failedCount'
      | 'skippedCount'
      | 'capped'
      | 'resumeCursor'
      | 'checkpointId'
      | 'errorMessage'
      | 'completedAt'
    >
  > = {},
  options: TransitionOptions = {}
): { session: ScanSession; changed: boolean; auditEvent: AuditEvent | null } {
  const from = session.state;
  if (!canTransitionScanSession(from, to)) {
    throw new InvalidStateTransitionError('ScanSessionState', from, to);
  }

  const now = options.now ?? Date.now();
  const isTerminal =
    to === 'COMPLETED' || to === 'PARTIALLY_COMPLETED' || to === 'FAILED' || to === 'CANCELLED';

  const nextSession: ScanSession = {
    ...session,
    ...patch,
    state: to,
    completedAt: isTerminal ? (patch.completedAt ?? session.completedAt ?? now) : session.completedAt,
  };

  if (from === to) {
    return { session: nextSession, changed: false, auditEvent: null };
  }

  return {
    session: nextSession,
    changed: true,
    auditEvent: createAuditEvent({
      category: 'SCAN',
      action: 'SESSION_STATE_TRANSITION',
      actor: options.actor ?? 'SYSTEM',
      targetId: options.targetId ?? session.id,
      fromState: from,
      toState: to,
      detail:
        options.detail ??
        `Scan session "${session.workspaceName}" transitioned ${from} -> ${to} (${nextSession.processedCount}/${nextSession.discoveredCount} processed).`,
      now,
    }),
  };
}

// ============================================================================
// C. FILE PROCESSING STATE MACHINE (INDEPENDENT FROM DOMAIN / PARA / GTD)
// ============================================================================

export const ALLOWED_FILE_PROCESSING_TRANSITIONS: Record<
  FileProcessingState,
  readonly FileProcessingState[]
> = {
  DISCOVERED: ['METADATA_EXTRACTED', 'FAILED'],
  METADATA_EXTRACTED: ['CONTENT_EXTRACTED', 'ANALYZED', 'CLASSIFIED', 'NEEDS_REVIEW', 'VERIFIED', 'FAILED'],
  CONTENT_EXTRACTED: ['ANALYZED', 'CLASSIFIED', 'NEEDS_REVIEW', 'VERIFIED', 'FAILED'],
  ANALYZED: ['CLASSIFIED', 'NEEDS_REVIEW', 'VERIFIED', 'FAILED'],
  CLASSIFIED: ['NEEDS_REVIEW', 'VERIFIED', 'ANALYZED', 'FAILED'],
  NEEDS_REVIEW: ['CLASSIFIED', 'VERIFIED', 'ANALYZED', 'FAILED'],
  VERIFIED: ['NEEDS_REVIEW', 'CLASSIFIED'],
  FAILED: ['DISCOVERED', 'METADATA_EXTRACTED', 'NEEDS_REVIEW'],
};

export function canTransitionFileProcessing(
  from: FileProcessingState,
  to: FileProcessingState
): boolean {
  if (from === to) return true;
  return ALLOWED_FILE_PROCESSING_TRANSITIONS[from].includes(to);
}

export function transitionFileProcessingState(
  from: FileProcessingState,
  to: FileProcessingState,
  options: TransitionOptions = {}
): TransitionResult<FileProcessingState> {
  if (!canTransitionFileProcessing(from, to)) {
    throw new InvalidStateTransitionError('FileProcessingState', from, to);
  }
  if (from === to) {
    return { state: to, changed: false, auditEvent: null };
  }
  return {
    state: to,
    changed: true,
    auditEvent: createAuditEvent({
      category: 'CLASSIFICATION',
      action: 'FILE_PROCESSING_TRANSITION',
      actor: options.actor ?? 'SYSTEM',
      targetId: options.targetId,
      fromState: from,
      toState: to,
      detail: options.detail ?? `File processing transitioned ${from} -> ${to}.`,
      now: options.now,
    }),
  };
}

// ============================================================================
// D. RELATIONSHIP STATE MACHINE
// ============================================================================

export const ALLOWED_RELATIONSHIP_TRANSITIONS: Record<
  RelationshipState,
  readonly RelationshipState[]
> = {
  PROPOSED: ['NEEDS_REVIEW', 'ACCEPTED', 'REJECTED'],
  NEEDS_REVIEW: ['ACCEPTED', 'REJECTED'],
  ACCEPTED: ['NEEDS_REVIEW', 'REJECTED'],
  REJECTED: ['NEEDS_REVIEW', 'ACCEPTED'],
  MANUAL: ['REJECTED'],
};

export function canTransitionRelationship(
  from: RelationshipState,
  to: RelationshipState
): boolean {
  if (from === to) return true;
  return ALLOWED_RELATIONSHIP_TRANSITIONS[from].includes(to);
}

export function transitionRelationshipState(
  relationship: SemanticRelationship,
  to: RelationshipState,
  options: TransitionOptions = {}
): { relationship: SemanticRelationship; changed: boolean; auditEvent: AuditEvent | null } {
  const from = relationship.state;
  if (!canTransitionRelationship(from, to)) {
    throw new InvalidStateTransitionError('RelationshipState', from, to);
  }

  const now = options.now ?? Date.now();
  const nextRel: SemanticRelationship = {
    ...relationship,
    state: to,
    updatedAt: now,
  };

  if (from === to) {
    return { relationship: nextRel, changed: false, auditEvent: null };
  }

  return {
    relationship: nextRel,
    changed: true,
    auditEvent: createAuditEvent({
      category: 'RELATIONSHIP',
      action: 'RELATIONSHIP_STATE_TRANSITION',
      actor: options.actor ?? 'HUMAN',
      targetId: options.targetId ?? relationship.id,
      fromState: from,
      toState: to,
      detail:
        options.detail ??
        `Relationship ${relationship.type} (${relationship.sourceId} -> ${relationship.targetId}) transitioned ${from} -> ${to}.`,
      now,
    }),
  };
}

// ============================================================================
// E. OPERATION PLAN STATE MACHINE (STRICT HUMAN APPROVAL + VERIFICATION + ROLLBACK)
// ============================================================================

export const ALLOWED_OPERATION_PLAN_TRANSITIONS: Record<
  OperationPlanState,
  readonly OperationPlanState[]
> = {
  DRAFT: ['VALIDATING', 'CANCELLED'],
  VALIDATING: ['READY', 'DRAFT', 'FAILED', 'CANCELLED'],
  READY: ['AWAITING_APPROVAL', 'APPROVED', 'DRAFT', 'CANCELLED'],
  AWAITING_APPROVAL: ['APPROVED', 'DRAFT', 'CANCELLED'],
  APPROVED: ['EXECUTING', 'CANCELLED'],
  EXECUTING: ['VERIFYING', 'COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED', 'CANCELLED'],
  VERIFYING: ['COMPLETED', 'PARTIALLY_COMPLETED', 'FAILED'],
  COMPLETED: ['ROLLING_BACK'],
  PARTIALLY_COMPLETED: ['ROLLING_BACK'],
  FAILED: ['ROLLING_BACK'],
  ROLLING_BACK: ['ROLLED_BACK', 'ROLLBACK_FAILED'],
  ROLLED_BACK: [],
  ROLLBACK_FAILED: [],
  CANCELLED: [],
};

export function canTransitionOperationPlan(
  from: OperationPlanState,
  to: OperationPlanState
): boolean {
  if (from === to) return true;
  return ALLOWED_OPERATION_PLAN_TRANSITIONS[from].includes(to);
}

export function transitionOperationPlanState(
  plan: OperationPlan,
  to: OperationPlanState,
  options: TransitionOptions = {}
): { plan: OperationPlan; changed: boolean; auditEvent: AuditEvent | null } {
  const from = plan.state;
  if (!canTransitionOperationPlan(from, to)) {
    throw new InvalidStateTransitionError('OperationPlanState', from, to);
  }

  // Enforce strict human approval boundary: AI/SYSTEM can never approve a plan
  if (to === 'APPROVED' && options.actor && options.actor !== 'HUMAN') {
    throw new InvalidStateTransitionError(
      'OperationPlanState',
      from,
      `${to} (actor=${options.actor} forbidden; HUMAN required)`
    );
  }

  const now = options.now ?? Date.now();
  const nextPlan: OperationPlan = {
    ...plan,
    state: to,
    approvedAt: to === 'APPROVED' ? now : plan.approvedAt,
    approvedBy: to === 'APPROVED' ? 'HUMAN' : plan.approvedBy,
    executedAt: to === 'EXECUTING' ? now : plan.executedAt,
    verifiedAt: to === 'COMPLETED' || to === 'PARTIALLY_COMPLETED' ? now : plan.verifiedAt,
    rolledBackAt: to === 'ROLLED_BACK' ? now : plan.rolledBackAt,
  };

  if (from === to) {
    return { plan: nextPlan, changed: false, auditEvent: null };
  }

  return {
    plan: nextPlan,
    changed: true,
    auditEvent: createAuditEvent({
      category: 'OPERATION',
      action: 'OPERATION_PLAN_TRANSITION',
      actor: options.actor ?? (to === 'APPROVED' ? 'HUMAN' : 'SYSTEM'),
      targetId: options.targetId ?? plan.id,
      fromState: from,
      toState: to,
      detail: options.detail ?? `Operation plan "${plan.title}" transitioned ${from} -> ${to}.`,
      now,
    }),
  };
}
