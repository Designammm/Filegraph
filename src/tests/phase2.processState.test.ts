import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  appendAuditEvents,
  canTransitionFileProcessing,
  canTransitionOperationPlan,
  canTransitionRelationship,
  canTransitionScanSession,
  canTransitionWorkspace,
  InvalidStateTransitionError,
  transitionFileProcessingState,
  transitionOperationPlanState,
  transitionRelationshipState,
  transitionScanSession,
  transitionWorkspaceState,
} from '../engine/stateMachine';
import {
  createQueuedScanSession,
  createScanExecutionController,
  discoverFilesFromFileList,
  extractFileContent,
  extractFileMetadata,
  FileDiscoveryResult,
  runManagedScanPipeline,
} from '../engine/processPipeline';
import { OperationPlan, SemanticRelationship } from '../types/graph';

function makeFakeFileList(entries: Array<{ relPath: string; content: string }>): FileList {
  const files = entries.map(({ relPath, content }) => {
    const baseName = relPath.split('/').pop() || relPath;
    const f = new File([content], baseName, {
      type: 'text/plain',
      lastModified: 1735000000000,
    });
    Object.defineProperty(f, 'webkitRelativePath', {
      value: relPath,
      configurable: true,
    });
    return f;
  });

  const list: Record<number, File> & {
    length: number;
    item: (index: number) => File | null;
    [Symbol.iterator]: () => IterableIterator<File>;
  } = {
    length: files.length,
    item: (i: number) => files[i] ?? null,
    [Symbol.iterator]: function* () {
      for (const f of files) yield f;
    },
  };
  files.forEach((f, idx) => {
    list[idx] = f;
  });
  return list as unknown as FileList;
}

// ============================================================================
// 1. ALL 5 EXPLICIT STATE MACHINES & INVALID TRANSITION REJECTION
// ============================================================================

describe('Phase 2 — Explicit State Machines & Transition Validation', () => {
  it('enforces valid WorkspaceState transitions and rejects skipping mount/scan', () => {
    assert.equal(canTransitionWorkspace('UNMOUNTED', 'READY'), false);
    assert.throws(
      () => transitionWorkspaceState('UNMOUNTED', 'READY'),
      InvalidStateTransitionError
    );

    const s1 = transitionWorkspaceState('UNMOUNTED', 'SCANNING', { actor: 'HUMAN', now: 100 });
    assert.equal(s1.state, 'SCANNING');
    assert.equal(s1.changed, true);
    assert.equal(s1.auditEvent?.fromState, 'UNMOUNTED');
    assert.equal(s1.auditEvent?.toState, 'SCANNING');

    const s2 = transitionWorkspaceState(s1.state, 'READY', { now: 200 });
    assert.equal(s2.state, 'READY');
    assert.equal(s2.auditEvent?.category, 'WORKSPACE');

    // No-op transition returns changed=false and no redundant audit event
    const noop = transitionWorkspaceState('READY', 'READY');
    assert.equal(noop.changed, false);
    assert.equal(noop.auditEvent, null);
  });

  it('enforces ScanSessionState lifecycle and blocks transitions out of terminal states', () => {
    const queued = createQueuedScanSession('Vault_One', 1000);
    const running = transitionScanSession(queued, 'RUNNING', { discoveredCount: 4 }, { now: 1010 });
    assert.equal(running.session.state, 'RUNNING');

    const paused = transitionScanSession(running.session, 'PAUSED', {
      processedCount: 2,
      resumeCursor: 'b.md',
    });
    assert.equal(paused.session.state, 'PAUSED');
    assert.equal(paused.session.resumeCursor, 'b.md');

    const resumed = transitionScanSession(paused.session, 'RUNNING');
    const completed = transitionScanSession(resumed.session, 'COMPLETED', { processedCount: 4 });
    assert.equal(completed.session.state, 'COMPLETED');
    assert.ok(completed.session.completedAt);

    // Terminal state cannot regress to RUNNING or PAUSED
    assert.equal(canTransitionScanSession('COMPLETED', 'RUNNING'), false);
    assert.throws(
      () => transitionScanSession(completed.session, 'RUNNING'),
      InvalidStateTransitionError
    );
  });

  it('enforces FileProcessingState progression independently from DomainLayer/PARA/GTD', () => {
    // Cannot jump straight from DISCOVERED to VERIFIED without extraction
    assert.equal(canTransitionFileProcessing('DISCOVERED', 'VERIFIED'), false);
    assert.throws(
      () => transitionFileProcessingState('DISCOVERED', 'VERIFIED'),
      InvalidStateTransitionError
    );

    const m = transitionFileProcessingState('DISCOVERED', 'METADATA_EXTRACTED');
    const c = transitionFileProcessingState(m.state, 'CONTENT_EXTRACTED');
    const cl = transitionFileProcessingState(c.state, 'CLASSIFIED');
    const v = transitionFileProcessingState(cl.state, 'VERIFIED', { actor: 'HUMAN' });
    assert.equal(v.state, 'VERIFIED');
    assert.equal(v.auditEvent?.actor, 'HUMAN');

    // Failure recovery path: FAILED -> DISCOVERED -> METADATA_EXTRACTED
    const failed = transitionFileProcessingState('METADATA_EXTRACTED', 'FAILED');
    const retry = transitionFileProcessingState(failed.state, 'DISCOVERED');
    assert.equal(retry.state, 'DISCOVERED');
  });

  it('enforces RelationshipState rules and prevents downgrading MANUAL links to PROPOSED', () => {
    const manualRel: SemanticRelationship = {
      id: 'rel-m-1',
      sourceId: 'a.md',
      targetId: 'b.psd',
      type: 'DERIVED_FROM',
      state: 'MANUAL',
      confidence: 1.0,
      evidence: [{ source: 'MANUAL_EDIT', summary: 'Created by user', weight: 1.0 }],
      createdBy: 'HUMAN',
      createdAt: 1000,
      updatedAt: 1000,
    };

    assert.equal(canTransitionRelationship('MANUAL', 'PROPOSED'), false);
    assert.throws(
      () => transitionRelationshipState(manualRel, 'PROPOSED'),
      InvalidStateTransitionError
    );

    const proposedRel: SemanticRelationship = {
      ...manualRel,
      id: 'rel-p-1',
      state: 'PROPOSED',
      createdBy: 'AI',
    };
    const inReview = transitionRelationshipState(proposedRel, 'NEEDS_REVIEW');
    const accepted = transitionRelationshipState(inReview.relationship, 'ACCEPTED', {
      actor: 'HUMAN',
    });
    assert.equal(accepted.relationship.state, 'ACCEPTED');
    assert.equal(accepted.auditEvent?.category, 'RELATIONSHIP');
  });

  it('enforces OperationPlanState approval gate (never executes without HUMAN approval)', () => {
    const draftPlan: OperationPlan = {
      id: 'plan-1',
      workspaceName: 'Vault_One',
      title: 'Archive 2024 assets',
      state: 'DRAFT',
      items: [],
      createdAt: 1000,
    };

    // Cannot jump from DRAFT or READY directly to EXECUTING
    assert.equal(canTransitionOperationPlan('DRAFT', 'EXECUTING'), false);
    assert.equal(canTransitionOperationPlan('READY', 'EXECUTING'), false);
    assert.throws(
      () => transitionOperationPlanState(draftPlan, 'EXECUTING'),
      InvalidStateTransitionError
    );

    const validating = transitionOperationPlanState(draftPlan, 'VALIDATING');
    const ready = transitionOperationPlanState(validating.plan, 'READY');

    // AI / SYSTEM cannot approve an operation plan
    assert.throws(
      () => transitionOperationPlanState(ready.plan, 'APPROVED', { actor: 'AI' }),
      InvalidStateTransitionError
    );
    assert.throws(
      () => transitionOperationPlanState(ready.plan, 'APPROVED', { actor: 'SYSTEM' }),
      InvalidStateTransitionError
    );

    // Explicit HUMAN approval unlocks execution
    const approved = transitionOperationPlanState(ready.plan, 'APPROVED', { actor: 'HUMAN' });
    assert.equal(approved.plan.approvedBy, 'HUMAN');
    const executing = transitionOperationPlanState(approved.plan, 'EXECUTING');
    const completed = transitionOperationPlanState(executing.plan, 'COMPLETED');
    assert.equal(completed.plan.state, 'COMPLETED');
  });

  it('bounds audit log ring buffer cleanly', () => {
    const events = Array.from({ length: 15 }, (_, i) =>
      transitionWorkspaceState(i % 2 === 0 ? 'UNMOUNTED' : 'MOUNTED', i % 2 === 0 ? 'MOUNTED' : 'UNMOUNTED').auditEvent!
    );
    const bounded = appendAuditEvents([], events, 5);
    assert.equal(bounded.length, 5);
    assert.equal(bounded[4].id, events[14].id);
  });
});

// ============================================================================
// 2. SEPARATED PROCESS PIPELINE: DISCOVERY, EXTRACTION, PAUSE/RESUME & FAULT ISOLATION
// ============================================================================

describe('Phase 2 — Staged Scan Pipeline (Discovery -> Metadata -> Content -> Classification)', () => {
  it('strictly separates Stage 3 File Discovery from Stage 4 Metadata and Stage 5 Content Extraction', async () => {
    const fileList = makeFakeFileList([
      { relPath: 'Alpha/Notes/spec.md', content: '# Spec\nSee [[Diagram]]' },
      { relPath: 'Alpha/Assets/hero.psd', content: 'binary-placeholder' },
    ]);

    // Stage 3: Pure discovery returns DISCOVERED entries without reading content
    const discovery = await discoverFilesFromFileList(fileList);
    assert.equal(discovery.rootName, 'Alpha');
    assert.equal(discovery.discovered.length, 2);
    assert.ok(discovery.discovered.every((d) => d.processingState === 'DISCOVERED'));

    const specEntry = discovery.discovered.find((d) => d.relativePath === 'Notes/spec.md');
    const psdEntry = discovery.discovered.find((d) => d.relativePath === 'Assets/hero.psd');
    assert.ok(specEntry);
    assert.ok(psdEntry);

    // Stage 4: Metadata extraction transitions DISCOVERED -> METADATA_EXTRACTED with fingerprint & assetId
    const mdMeta = await extractFileMetadata(specEntry);
    assert.equal(mdMeta.processingState, 'METADATA_EXTRACTED');
    assert.ok(mdMeta.fingerprint.length === 16);
    assert.ok(mdMeta.assetId.startsWith('fp:'));

    // Stage 5: Text content extracted for .md, skipped cleanly for binary .psd
    const mdContent = await extractFileContent(mdMeta);
    assert.equal(mdContent.contentExtracted, true);
    assert.equal(mdContent.processingState, 'CONTENT_EXTRACTED');
    assert.ok(mdContent.textContent?.includes('[[Diagram]]'));

    const psdMeta = await extractFileMetadata(psdEntry);
    const psdContent = await extractFileContent(psdMeta);
    assert.equal(psdContent.contentExtracted, false);
    assert.equal(psdContent.processingState, 'METADATA_EXTRACTED');
  });

  it('supports cooperative PAUSE and RESUME from resumeCursor without duplicate nodes', async () => {
    const fileList = makeFakeFileList([
      { relPath: 'Studio/a.md', content: '# File A' },
      { relPath: 'Studio/b.md', content: '# File B' },
      { relPath: 'Studio/c.md', content: '# File C' },
      { relPath: 'Studio/d.md', content: '# File D' },
    ]);

    const discovery = await discoverFilesFromFileList(fileList);
    const controller = createScanExecutionController();

    // Pause right after 2nd file's getFile is invoked
    let readCount = 0;
    const instrumentedDiscovery: FileDiscoveryResult = {
      ...discovery,
      discovered: discovery.discovered.map((entry) => ({
        ...entry,
        getFile: async () => {
          readCount++;
          const f = await entry.getFile();
          if (readCount === 2) controller.pause();
          return f;
        },
      })),
    };

    const pausedResult = await runManagedScanPipeline(instrumentedDiscovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
      controller,
    });

    assert.equal(pausedResult.session.state, 'PAUSED');
    assert.equal(pausedResult.nodes.length, 2);
    assert.equal(pausedResult.remainingEntries?.length, 2);
    assert.equal(pausedResult.session.resumeCursor, 'c.md');

    // Resume from paused state
    controller.resume();
    const resumedResult = await runManagedScanPipeline(
      {
        ...discovery,
        discovered: pausedResult.remainingEntries!,
      },
      {
        folderRules: [],
        existingPreservedMap: new Map(),
        controller,
        resumeFrom: {
          session: pausedResult.session,
          processedNodes: pausedResult.nodes,
          idRemap: pausedResult.idRemap,
          fileAccessors: pausedResult.fileAccessors,
          auditEvents: pausedResult.auditEvents,
        },
      }
    );

    assert.equal(resumedResult.session.state, 'COMPLETED');
    assert.equal(resumedResult.nodes.length, 4);
    assert.equal(new Set(resumedResult.nodes.map((n) => n.id)).size, 4);
  });

  it('isolates single-file extraction failures into PARTIALLY_COMPLETED without corrupting valid files', async () => {
    const goodFile = new File(['# Good Doc'], 'good.md', { lastModified: 1735000000000 });
    const discovery: FileDiscoveryResult = {
      rootName: 'FaultTest',
      skippedCount: 0,
      capped: false,
      discovered: [
        {
          relativePath: 'good.md',
          name: 'good.md',
          rootName: 'FaultTest',
          getFile: () => Promise.resolve(goodFile),
          processingState: 'DISCOVERED',
        },
        {
          relativePath: 'corrupt.md',
          name: 'corrupt.md',
          rootName: 'FaultTest',
          getFile: () => Promise.reject(new Error('Disk I/O permission error')),
          processingState: 'DISCOVERED',
        },
      ],
    };

    const result = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
    });

    assert.equal(result.session.state, 'PARTIALLY_COMPLETED');
    assert.equal(result.session.failedCount, 1);
    assert.equal(result.nodes.length, 1);
    assert.equal(result.nodes[0].id, 'good.md');
    assert.ok(result.auditEvents.some((e) => e.toState === 'FAILED' && e.targetId === 'corrupt.md'));
  });

  it('handles cooperative CANCELLATION cleanly with CANCELLED terminal session state', async () => {
    const fileList = makeFakeFileList([
      { relPath: 'CancelVault/one.md', content: '# One' },
      { relPath: 'CancelVault/two.md', content: '# Two' },
    ]);
    const discovery = await discoverFilesFromFileList(fileList);
    const controller = createScanExecutionController();
    controller.cancel();

    const result = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
      controller,
    });

    assert.equal(result.session.state, 'CANCELLED');
    assert.equal(result.nodes.length, 0);
  });
});
