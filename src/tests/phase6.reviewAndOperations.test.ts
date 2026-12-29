import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildReviewTaskQueue,
  dismissReviewTask,
  resolveReviewTask,
  summarizeReviewQueue,
} from '../engine/reviewQueue';
import {
  approveOperationPlan,
  buildSuggestedOrganizationPlan,
  cancelOperationPlan,
  createOperationPlan,
  executeOperationPlan,
  generateSafeOperationPlanScript,
  rollbackExecutedOperationPlan,
  validateOperationPlan,
  validateSafeRelativePath,
} from '../engine/operationPlanner';
import { InvalidStateTransitionError } from '../engine/stateMachine';
import { serializeWorkspaceForExport } from '../engine/migrations';
import { hydrateStateDefaults, parseImportedWorkspaceJson } from '../engine/storage';
import { FileNode, OperationPlan, SemanticRelationship } from '../types/graph';

function makeNode(overrides: Partial<FileNode> & { id: string; name: string }): FileNode {
  const rel = overrides.relativePath ?? overrides.id;
  const parts = rel.split('/');
  const folderPath = overrides.folderPath ?? (parts.length > 1 ? parts.slice(0, -1).join('/') : '');
  const dotIdx = overrides.name.lastIndexOf('.');
  const ext = overrides.ext ?? (dotIdx > 0 ? overrides.name.slice(dotIdx).toLowerCase() : '');
  return {
    id: overrides.id,
    name: overrides.name,
    ext,
    relativePath: rel,
    folderPath,
    rootName: 'Studio',
    sizeBytes: overrides.sizeBytes ?? 1024,
    lastModified: 1710000000000,
    domainLayer: overrides.domainLayer ?? 'KNOWLEDGE',
    paraStatus: overrides.paraStatus ?? 'RESOURCE',
    johnnyDecimal: overrides.johnnyDecimal ?? null,
    suggestedJd: overrides.suggestedJd ?? '30.01',
    gtdState: overrides.gtdState ?? 'REFERENCE',
    tags: overrides.tags ?? [],
    wikilinks: overrides.wikilinks ?? [],
    confidence: overrides.confidence ?? 0.85,
    confidenceReason: overrides.confidenceReason ?? 'Fixture',
    locked: overrides.locked ?? false,
    verified: overrides.verified ?? false,
    processingState: overrides.processingState ?? 'CLASSIFIED',
    classificationHistory: overrides.classificationHistory,
  };
}

describe('Phase 6 — Unified Human Review Queue', () => {
  it('synthesizes prioritized CONFLICT, OPERATION, RELATIONSHIP, and CLASSIFICATION tasks and honors resolve/dismiss', () => {
    const conflictNode = makeNode({
      id: 'Archive/active_brief.md',
      name: 'active_brief.md',
      confidence: 0.58,
      processingState: 'NEEDS_REVIEW',
      confidenceReason: 'Conflict: frontmatter (PROJECT) vs folder path (ARCHIVE)',
      classificationHistory: [
        {
          id: 'cls-1',
          fileId: 'Archive/active_brief.md',
          dimension: 'PARA_STATUS',
          proposedValue: 'PROJECT',
          source: 'EXPLICIT_CONTENT',
          confidence: 0.58,
          verified: false,
          reason: 'Conflict',
          supportingFactIds: [],
          conflictingWithIds: ['cls-2'],
          createdAt: 1710000000000,
          decidedBy: 'SYSTEM',
        },
      ],
    });

    const lowConfNode = makeNode({
      id: 'Inbox/untitled.md',
      name: 'untitled.md',
      confidence: 0.42,
      processingState: 'NEEDS_REVIEW',
      confidenceReason: 'Ambiguous filename',
    });

    const dupRel: SemanticRelationship = {
      id: 'rel:duplicate_of:1234',
      sourceId: 'Assets/hero.png',
      targetId: 'Backup/hero_copy.png',
      type: 'DUPLICATE_OF',
      state: 'NEEDS_REVIEW',
      confidence: 0.98,
      evidence: [{ source: 'FILE_METADATA', summary: 'Identical fingerprint', weight: 0.98 }],
      createdBy: 'SYSTEM',
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };

    const readyPlan: OperationPlan = {
      id: 'op-plan-ready',
      workspaceName: 'Studio',
      title: 'Archive Old Files',
      state: 'READY',
      items: [
        {
          id: 'op-1',
          type: 'ARCHIVE',
          sourcePath: 'Inbox/untitled.md',
          destinationPath: '90_Archive/untitled.md',
          status: 'VALIDATED',
          reason: 'Archive old note',
        },
      ],
      createdAt: 1710000000000,
    };

    const tasks = buildReviewTaskQueue({
      nodes: [conflictNode, lowConfNode],
      relationships: [dupRel],
      operationPlans: [readyPlan],
    });

    assert.equal(tasks.length, 4);
    assert.equal(tasks[0].kind, 'CONFLICT');
    assert.equal(tasks[1].kind, 'OPERATION');
    assert.equal(tasks[2].kind, 'CLASSIFICATION');
    assert.equal(tasks[3].kind, 'RELATIONSHIP');

    const summary = summarizeReviewQueue(tasks);
    assert.equal(summary.open, 4);
    assert.equal(summary.openByKind.CONFLICT, 1);
    assert.equal(summary.openByKind.OPERATION, 1);

    // Resolve first task and dismiss last task -> re-running queue preserves human resolution
    const resolved = resolveReviewTask(tasks, tasks[0].id);
    assert.equal(resolved.auditEvent?.action, 'REVIEW_TASK_RESOLVED');
    const dismissed = dismissReviewTask(resolved.tasks, tasks[3].id);
    assert.equal(dismissed.auditEvent?.action, 'REVIEW_TASK_DISMISSED');

    const rebuilt = buildReviewTaskQueue({
      nodes: [conflictNode, lowConfNode],
      relationships: [dupRel],
      operationPlans: [readyPlan],
      existingTasks: dismissed.tasks,
    });

    const summaryAfter = summarizeReviewQueue(rebuilt);
    assert.equal(summaryAfter.open, 2);
    assert.equal(summaryAfter.resolved, 1);
    assert.equal(summaryAfter.dismissed, 1);
  });
});

describe('Phase 6 — Safe Operation Planning, Path Validation, Approval Gate & Rollback', () => {
  it('blocks path traversal, absolute/drive paths, reserved OS names, control chars, and protected sidecar', () => {
    const forbidden = [
      '',
      '../escape.txt',
      'Projects/../../etc/passwd',
      '/etc/passwd',
      'C:\\Windows\\system.ini',
      '\\\\server\\share\\file.psd',
      'Inbox/bad\x00null.md',
      'Inbox/CON.txt',
      'Inbox/bad:char.md',
      '.braun-graph.json',
      'Projects/file. ',
    ];
    for (const p of forbidden) {
      assert.equal(validateSafeRelativePath(p).valid, false, `Expected "${p}" to be rejected`);
    }

    const okWin = validateSafeRelativePath('10.01_Projects\\یادداشت_برند.md');
    assert.equal(okWin.valid, true);
    assert.equal(okWin.normalized, '10.01_Projects/یادداشت_برند.md');
  });

  it('validates collisions, symlinks, and permissions strictly, keeping conflicted plans in DRAFT', () => {
    const fileA = makeNode({ id: 'Inbox/a.md', name: 'a.md' });
    const fileB = makeNode({ id: 'Inbox/b.md', name: 'b.md' });
    const existingDest = makeNode({ id: '10.01_PROJECT/taken.md', name: 'taken.md' });

    const { plan } = createOperationPlan({
      workspaceName: 'Studio',
      title: 'Conflicted Plan',
      items: [
        { type: 'MOVE', sourcePath: 'Inbox/a.md', destinationPath: '10.01_PROJECT/taken.md', reason: 'Collides with existing file' },
        { type: 'MOVE', sourcePath: 'Inbox/b.md', destinationPath: '../outside/b.md', reason: 'Traversal attack' },
        { type: 'MOVE', sourcePath: 'Inbox/missing.md', destinationPath: '10.01_PROJECT/ok.md', reason: 'Missing source' },
      ],
    });

    const validated = validateOperationPlan(plan, [fileA, fileB, existingDest], {
      symlinkPaths: new Set(['Inbox/a.md']),
    });
    assert.equal(validated.valid, false);
    assert.equal(validated.conflictCount, 3);
    assert.equal(validated.plan.state, 'DRAFT');
    assert.ok(validated.plan.items.every((i) => i.status === 'CONFLICT'));

    // Cannot approve a conflicted DRAFT plan
    assert.throws(
      () => approveOperationPlan(validated.plan, 'HUMAN'),
      InvalidStateTransitionError
    );

    // Valid items still fail validation when write permission is absent
    const { plan: cleanDraft } = createOperationPlan({
      workspaceName: 'Studio',
      title: 'Read-Only Check',
      items: [
        { type: 'MOVE', sourcePath: 'Inbox/a.md', destinationPath: '10.01_PROJECT/a.md', reason: 'Move' },
      ],
    });
    const noPerm = validateOperationPlan(cleanDraft, [fileA], { hasWritePermission: false });
    assert.equal(noPerm.valid, false);
    assert.ok(noPerm.plan.items[0].conflictDetail?.includes('write permission'));
  });

  it('enforces HUMAN-only approval gate, executes with fault isolation, supports LIFO rollback, and exports hardened scripts', async () => {
    const fileA = makeNode({ id: 'Inbox/a.md', name: 'a.md', paraStatus: 'ARCHIVE' });
    const fileB = makeNode({ id: 'Inbox/b.md', name: 'b.md', paraStatus: 'PROJECT', suggestedJd: '10.01' });
    const fileC = makeNode({ id: 'Backup/b_dup.md', name: 'b_dup.md', paraStatus: 'PROJECT' });

    const dupRel: SemanticRelationship = {
      id: 'rel:duplicate_of:999',
      sourceId: fileB.id,
      targetId: fileC.id,
      type: 'DUPLICATE_OF',
      state: 'NEEDS_REVIEW',
      confidence: 0.98,
      evidence: [{ source: 'FILE_METADATA', summary: 'Same fingerprint', weight: 0.98 }],
      createdBy: 'SYSTEM',
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };

    // 1. Build suggested organization plan -> DRAFT
    const { plan: draft } = buildSuggestedOrganizationPlan('Studio', [fileA, fileB, fileC], [dupRel]);
    assert.equal(draft.state, 'DRAFT');
    assert.equal(draft.items.length, 3);
    assert.throws(() => generateSafeOperationPlanScript(draft), /READY or APPROVED/);

    // 2. Validate -> READY
    const validated = validateOperationPlan(draft, [fileA, fileB, fileC]);
    assert.equal(validated.valid, true);
    assert.equal(validated.plan.state, 'READY');
    assert.ok(validated.plan.items.every((i) => i.status === 'VALIDATED' && Boolean(i.rollbackHint)));

    // 3. AI / SYSTEM cannot approve; unapproved READY plan cannot execute
    assert.throws(() => approveOperationPlan(validated.plan, 'AI'), InvalidStateTransitionError);
    assert.throws(() => approveOperationPlan(validated.plan, 'SYSTEM'), InvalidStateTransitionError);
    await assert.rejects(
      () => executeOperationPlan(validated.plan, { executeItem: async () => {} }),
      InvalidStateTransitionError
    );

    // 4. HUMAN approves -> APPROVED, hardened script exports cleanly
    const approved = approveOperationPlan(validated.plan, 'HUMAN');
    assert.equal(approved.plan.state, 'APPROVED');
    assert.equal(approved.plan.approvedBy, 'HUMAN');

    const script = generateSafeOperationPlanScript(approved.plan);
    assert.ok(script.includes('param([switch]$DryRun)'));
    assert.ok(script.includes("Move-Item -LiteralPath $src -Destination $dest"));

    // 5. Execute with simulated failure on 3rd item -> PARTIALLY_COMPLETED + rollbackLog
    const executedOps: string[] = [];
    const execResult = await executeOperationPlan(approved.plan, {
      executeItem: async (item) => {
        if (item.sourcePath === 'Inbox/b.md') {
          throw new Error('Disk busy');
        }
        executedOps.push(item.destinationPath);
      },
    });

    assert.equal(execResult.plan.state, 'PARTIALLY_COMPLETED');
    assert.equal(execResult.succeededCount, 2);
    assert.equal(execResult.failedCount, 1);
    assert.equal(execResult.rollbackLog.length, 2);

    // 6. Rollback runs in strict LIFO order
    const rolledBackOrder: string[] = [];
    const rbResult = await rollbackExecutedOperationPlan(
      execResult.plan,
      execResult.rollbackLog,
      {
        rollbackItem: async (rec) => {
          rolledBackOrder.push(rec.destinationPath);
        },
      }
    );

    assert.equal(rbResult.rolledBackCount, 2);
    assert.equal(rbResult.failedRollbackCount, 0);
    assert.deepEqual(rolledBackOrder, [...executedOps].reverse());
    assert.equal(rbResult.plan.items.filter((i) => i.status === 'ROLLED_BACK').length, 2);

    // 7. Cancel transition works cleanly on DRAFT/READY
    const cancelled = cancelOperationPlan(validated.plan, 'HUMAN');
    assert.equal(cancelled.plan.state, 'CANCELLED');
  });

  it('downgrades untrusted imported APPROVED/EXECUTING operation plans back to DRAFT on JSON import', () => {
    const forgedPlan: OperationPlan = {
      id: 'op-forged-1',
      workspaceName: 'Studio',
      title: 'Forged\x00Plan',
      state: 'APPROVED',
      approvedBy: 'HUMAN',
      approvedAt: 1710000000000,
      items: [
        {
          id: 'item-1',
          type: 'MOVE',
          sourcePath: 'Inbox/a.md',
          destinationPath: '90_Archive/a.md',
          status: 'VALIDATED',
          reason: 'Auto\x1bReason',
        },
      ],
      createdAt: 1710000000000,
    };

    const persisted = hydrateStateDefaults({
      workspaceName: 'Studio',
      nodes: [makeNode({ id: 'Inbox/a.md', name: 'a.md' })],
      operationPlans: [forgedPlan],
    });
    const exported = JSON.stringify(serializeWorkspaceForExport(persisted));
    const reimported = parseImportedWorkspaceJson(exported);

    assert.equal(reimported.operationPlans?.length, 1);
    assert.equal(reimported.operationPlans?.[0].state, 'DRAFT');
    assert.equal(reimported.operationPlans?.[0].approvedBy, undefined);
    assert.equal(reimported.operationPlans?.[0].title, 'ForgedPlan');
    assert.equal(reimported.operationPlans?.[0].items[0].reason, 'AutoReason');
  });
});
