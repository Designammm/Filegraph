import {
  AuditEvent,
  FileNode,
  OperationPlan,
  ReviewTask,
  ReviewTaskKind,
  SemanticRelationship,
} from '../types/graph';
import { createAuditEvent } from './stateMachine';
import { sanitizeShortText } from './storage';

const MAX_IMPORTED_REVIEW_TASKS = 500;

export function makeReviewTaskId(kind: ReviewTaskKind, targetId: string): string {
  return `rev:${kind.toLowerCase()}:${targetId}`;
}

function hasUnresolvedClassificationConflict(node: FileNode): boolean {
  if (node.locked || node.verified) return false;
  if (!Array.isArray(node.classificationHistory) || node.classificationHistory.length === 0) {
    return false;
  }
  return node.classificationHistory.some(
    (d) => Array.isArray(d.conflictingWithIds) && d.conflictingWithIds.length > 0
  );
}

/**
 * Synthesizes a prioritized, deduplicated human ReviewTask queue from workspace nodes,
 * semantic relationships, and pending operation plans while honoring existing
 * RESOLVED and DISMISSED human task states.
 */
export function buildReviewTaskQueue(params: {
  nodes: FileNode[];
  relationships: SemanticRelationship[];
  operationPlans?: OperationPlan[];
  existingTasks?: ReviewTask[];
  now?: number;
}): ReviewTask[] {
  const { nodes, relationships } = params;
  const operationPlans = params.operationPlans ?? [];
  const existingTasks = params.existingTasks ?? [];
  const now = params.now ?? Date.now();

  const existingById = new Map<string, ReviewTask>();
  for (const t of existingTasks) {
    existingById.set(t.id, t);
  }

  const tasks = new Map<string, ReviewTask>();

  const registerTask = (
    kind: ReviewTaskKind,
    targetId: string,
    priority: number,
    reason: string
  ) => {
    const id = makeReviewTaskId(kind, targetId);
    const prior = existingById.get(id);
    if (prior && (prior.status === 'RESOLVED' || prior.status === 'DISMISSED')) {
      tasks.set(id, prior);
      return;
    }
    tasks.set(id, {
      id,
      kind,
      targetId,
      status: 'OPEN',
      priority,
      reason: sanitizeShortText(reason, 180) || 'Needs human review',
      createdAt: prior?.createdAt ?? now,
    });
  };

  // 1. Classification conflicts (Priority 100) & low-confidence classifications (Priority 72-84)
  for (const node of nodes) {
    if (node.trashed || node.locked || node.verified) continue;

    if (hasUnresolvedClassificationConflict(node)) {
      registerTask(
        'CONFLICT',
        node.id,
        100,
        `Classification conflict on "${node.name}": ${node.confidenceReason}`
      );
      continue;
    }

    if (node.processingState === 'NEEDS_REVIEW' || node.confidence < 0.65) {
      const priority = node.confidence < 0.45 ? 84 : 72;
      registerTask(
        'CLASSIFICATION',
        node.id,
        priority,
        `Low-confidence classification (${Math.round(node.confidence * 100)}%) on "${node.name}": ${node.confidenceReason}`
      );
    }
  }

  // 2. Pending READY Operation Plans awaiting human approval (Priority 92)
  for (const plan of operationPlans) {
    if (plan.state === 'READY') {
      registerTask(
        'OPERATION',
        plan.id,
        92,
        `Operation plan "${plan.title}" (${plan.items.length} item${plan.items.length === 1 ? '' : 's'}) is validated and awaiting human approval.`
      );
    }
  }

  // 3. Relationships needing review: Contradictions (96), Duplicates (80), Weak Signals (58)
  for (const rel of relationships) {
    if (rel.state !== 'NEEDS_REVIEW') continue;
    const isContradiction = rel.evidence.some((e) =>
      e.summary.toLowerCase().includes('contradictory')
    );
    if (isContradiction) {
      registerTask(
        'CONFLICT',
        rel.id,
        96,
        `Contradictory ${rel.type} relationship between "${rel.sourceId}" and "${rel.targetId}".`
      );
    } else if (rel.type === 'DUPLICATE_OF') {
      registerTask(
        'RELATIONSHIP',
        rel.id,
        80,
        `Potential duplicate files detected: "${rel.sourceId}" and "${rel.targetId}".`
      );
    } else {
      registerTask(
        'RELATIONSHIP',
        rel.id,
        58,
        `Weak ${rel.type} link (${Math.round(rel.confidence * 100)}%) between "${rel.sourceId}" and "${rel.targetId}".`
      );
    }
  }

  return Array.from(tasks.values()).sort(
    (a, b) =>
      (a.status === 'OPEN' ? 0 : 1) - (b.status === 'OPEN' ? 0 : 1) ||
      b.priority - a.priority ||
      a.createdAt - b.createdAt ||
      a.id.localeCompare(b.id)
  );
}

export function resolveReviewTask(
  tasks: ReviewTask[],
  taskId: string,
  options?: { now?: number; detail?: string }
): { tasks: ReviewTask[]; auditEvent: AuditEvent | null } {
  const now = options?.now ?? Date.now();
  let auditEvent: AuditEvent | null = null;

  const next = tasks.map((t) => {
    if (t.id !== taskId) return t;
    if (t.status === 'RESOLVED') return t;
    auditEvent = createAuditEvent({
      category: t.kind === 'OPERATION' ? 'OPERATION' : t.kind === 'RELATIONSHIP' ? 'RELATIONSHIP' : 'CLASSIFICATION',
      action: 'REVIEW_TASK_RESOLVED',
      actor: 'HUMAN',
      targetId: t.targetId,
      fromState: t.status,
      toState: 'RESOLVED',
      detail: options?.detail ?? `Resolved ${t.kind} review task for "${t.targetId}".`,
      now,
    });
    return {
      ...t,
      status: 'RESOLVED' as const,
      resolvedAt: now,
    };
  });

  return { tasks: next, auditEvent };
}

export function dismissReviewTask(
  tasks: ReviewTask[],
  taskId: string,
  options?: { now?: number; detail?: string }
): { tasks: ReviewTask[]; auditEvent: AuditEvent | null } {
  const now = options?.now ?? Date.now();
  let auditEvent: AuditEvent | null = null;

  const next = tasks.map((t) => {
    if (t.id !== taskId) return t;
    if (t.status === 'DISMISSED') return t;
    auditEvent = createAuditEvent({
      category: t.kind === 'OPERATION' ? 'OPERATION' : t.kind === 'RELATIONSHIP' ? 'RELATIONSHIP' : 'CLASSIFICATION',
      action: 'REVIEW_TASK_DISMISSED',
      actor: 'HUMAN',
      targetId: t.targetId,
      fromState: t.status,
      toState: 'DISMISSED',
      detail: options?.detail ?? `Dismissed ${t.kind} review task for "${t.targetId}".`,
      now,
    });
    return {
      ...t,
      status: 'DISMISSED' as const,
      resolvedAt: now,
    };
  });

  return { tasks: next, auditEvent };
}

export interface ReviewQueueSummary {
  total: number;
  open: number;
  resolved: number;
  dismissed: number;
  openByKind: Record<ReviewTaskKind, number>;
}

export function summarizeReviewQueue(tasks: ReviewTask[]): ReviewQueueSummary {
  const openByKind: Record<ReviewTaskKind, number> = {
    CLASSIFICATION: 0,
    RELATIONSHIP: 0,
    CONFLICT: 0,
    OPERATION: 0,
  };
  let open = 0;
  let resolved = 0;
  let dismissed = 0;

  for (const t of tasks) {
    if (t.status === 'OPEN') {
      open++;
      openByKind[t.kind]++;
    } else if (t.status === 'RESOLVED') {
      resolved++;
    } else {
      dismissed++;
    }
  }

  return { total: tasks.length, open, resolved, dismissed, openByKind };
}

export function sanitizeImportedReviewTasks(raw: unknown): ReviewTask[] {
  if (!Array.isArray(raw)) return [];
  const validKinds = new Set<ReviewTaskKind>([
    'CLASSIFICATION',
    'RELATIONSHIP',
    'CONFLICT',
    'OPERATION',
  ]);
  const validStatuses = new Set<ReviewTask['status']>(['OPEN', 'RESOLVED', 'DISMISSED']);

  const cleaned: ReviewTask[] = [];
  for (const item of raw.slice(0, MAX_IMPORTED_REVIEW_TASKS)) {
    if (!item || typeof item !== 'object') continue;
    const t = item as Partial<ReviewTask>;
    if (
      typeof t.id !== 'string' ||
      typeof t.targetId !== 'string' ||
      !validKinds.has(t.kind as ReviewTaskKind) ||
      !validStatuses.has(t.status as ReviewTask['status'])
    ) {
      continue;
    }
    cleaned.push({
      id: sanitizeShortText(t.id, 120) || t.id,
      kind: t.kind as ReviewTaskKind,
      targetId: sanitizeShortText(t.targetId, 240) || t.targetId,
      status: t.status as ReviewTask['status'],
      priority:
        typeof t.priority === 'number' && Number.isFinite(t.priority)
          ? Math.max(0, Math.min(100, Math.round(t.priority)))
          : 50,
      reason: sanitizeShortText(t.reason, 180) || 'Imported review task',
      createdAt: typeof t.createdAt === 'number' ? t.createdAt : Date.now(),
      resolvedAt: typeof t.resolvedAt === 'number' ? t.resolvedAt : undefined,
    });
  }
  return cleaned;
}
