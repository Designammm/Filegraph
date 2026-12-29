import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyAiClassificationProposal,
  recordHumanClassificationDecision,
} from '../engine/classificationEngine';
import { buildGraphEdges } from '../engine/classifier';
import { migrateWorkspaceState } from '../engine/migrations';
import {
  approveOperationPlan,
  buildSuggestedOrganizationPlan,
  executeOperationPlan,
  generateSafeOperationPlanScript,
  rollbackExecutedOperationPlan,
  validateOperationPlan,
} from '../engine/operationPlanner';
import { runManagedScanPipeline } from '../engine/processPipeline';
import {
  acceptRelationship,
  discoverSemanticRelationships,
  rejectRelationship,
} from '../engine/relationshipEngine';
import {
  buildReviewTaskQueue,
  dismissReviewTask,
  resolveReviewTask,
  summarizeReviewQueue,
} from '../engine/reviewQueue';
import { parseImportedWorkspaceJson } from '../engine/storage';
import {
  AuditEvent,
  FileNode,
  ManualLink,
  WORKSPACE_SCHEMA_VERSION,
  WorkspacePersistedState,
} from '../types/graph';

function makeMockFile(name: string, content: string, lastModified = 1_710_000_000_000): File {
  return new File([content], name, { lastModified });
}

describe('Phase 7 — End-to-End Architecture Evolution Validation', () => {
  it('migrates legacy v1 workspace without losing human classifications, tags, rules, or links', () => {
    const legacyV1 = {
      version: 1,
      workspaceName: 'LegacyDesignStudio',
      nodes: [
        {
          id: 'n-legacy-1',
          name: 'Brand_Guidelines.md',
          relativePath: '01_Projects/Acme/Brand_Guidelines.md',
          folderPath: '01_Projects/Acme',
          ext: '.md',
          sizeBytes: 2048,
          lastModified: 1_700_000_000_000,
          fingerprint: '2048:1700000000000:brand_guidelines.md',
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'PROJECT',
          johnnyDecimal: '10.01',
          suggestedJd: '10.01',
          gtdState: 'REFERENCE',
          tags: ['branding', 'client-acme'],
          confidence: 1.0,
          confidenceReason: 'Verified by user',
          locked: true,
          pinned: true,
          fx: 120,
          fy: -40,
          userModified: true,
        },
      ],
      manualLinks: [
        {
          id: 'ml-1',
          sourceId: 'n-legacy-1',
          targetId: 'n-legacy-1',
          relation: 'references',
          createdAt: 1_700_000_000_000,
        },
      ],
      folderRules: [
        {
          id: 'fr-1',
          folderPath: '01_Projects/Acme',
          extPattern: '.md',
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'PROJECT',
          tags: ['branding'],
          createdAt: 1_700_000_000_000,
        },
      ],
      globalTags: ['branding', 'client-acme'],
      theme: 'rams',
      ollama: {
        enabled: true,
        endpoint: 'http://127.0.0.1:11434/api/generate',
        model: 'qwen3.5:9b',
      },
      updatedAt: 1_700_000_000_000,
    };

    const migrated = migrateWorkspaceState(legacyV1);
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.state.schemaVersion, WORKSPACE_SCHEMA_VERSION);
    assert.equal(migrated.state.nodes.length, 1);
    assert.equal(migrated.state.nodes[0].locked, true);
    assert.equal(migrated.state.nodes[0].verified, true);
    assert.equal(migrated.state.nodes[0].processingState, 'VERIFIED');
    assert.deepEqual(migrated.state.nodes[0].tags, ['branding', 'client-acme']);
    assert.equal(migrated.state.folderRules.length, 1);
  });

  it('runs the full 12-stage workflow end-to-end with fault isolation, provenance, relationships, review queue, and dry-run plan rollback', async () => {
    const mdBrief = makeMockFile(
      'Acme_Brief.md',
      [
        '---',
        'title: Acme Brand Launch Brief',
        'project: Acme',
        'tags: [branding, client-brief]',
        '---',
        '# Acme Brand Launch',
        'See master artwork in [[Hero_Banner.ai]] and budget sheet.',
      ].join('\n')
    );

    const xmpPayload =
      '%PDF-1.7\n' +
      '<x:xmpmeta><rdf:RDF><rdf:Description><dc:subject><rdf:Bag><rdf:li>branding</rdf:li><rdf:li>master-file</rdf:li></rdf:Bag></dc:subject></rdf:Description></rdf:RDF></x:xmpmeta>';
    const aiMaster = makeMockFile('Hero_Banner.ai', xmpPayload, 1_710_000_100_000);
    const aiCopy = makeMockFile('Hero_Banner.ai', xmpPayload, 1_710_000_100_000);

    // Run Stages 3 -> 4 -> 5 -> 6 -> 7 -> 8 with an intentionally failing reader to verify fault isolation
    const scanResult = await runManagedScanPipeline(
      {
        rootName: 'AcmeStudio',
        discovered: [
          {
            name: 'Acme_Brief.md',
            relativePath: 'Inbox/Acme_Brief.md',
            rootName: 'AcmeStudio',
            processingState: 'DISCOVERED',
            getFile: async () => mdBrief,
          },
          {
            name: 'Hero_Banner.ai',
            relativePath: 'Inbox/Hero_Banner.ai',
            rootName: 'AcmeStudio',
            processingState: 'DISCOVERED',
            getFile: async () => aiMaster,
          },
          {
            name: 'Hero_Banner.ai',
            relativePath: 'Backup/Hero_Banner.ai',
            rootName: 'AcmeStudio',
            processingState: 'DISCOVERED',
            getFile: async () => aiCopy,
          },
          {
            name: 'Corrupt_Asset.psd',
            relativePath: 'Inbox/Corrupt_Asset.psd',
            rootName: 'AcmeStudio',
            processingState: 'DISCOVERED',
            getFile: async () => {
              throw new Error('EACCES: permission denied');
            },
          },
        ],
        skippedCount: 0,
        capped: false,
      },
      {
        folderRules: [],
        existingPreservedMap: new Map(),
      }
    );

    assert.equal(scanResult.session.state, 'PARTIALLY_COMPLETED');
    assert.equal(scanResult.session.failedCount, 1);
    assert.equal(scanResult.nodes.length, 3);

    const briefNode = scanResult.nodes.find((n) => n.name === 'Acme_Brief.md')!;
    const masterNode = scanResult.nodes.find((n) => n.relativePath === 'Inbox/Hero_Banner.ai')!;
    const copyNode = scanResult.nodes.find((n) => n.relativePath === 'Backup/Hero_Banner.ai')!;
    assert.ok(briefNode && masterNode && copyNode);

    // Verify Stage 6 & Stage 7 outputs
    assert.ok((briefNode.representations?.length ?? 0) >= 1);
    assert.ok((briefNode.facts?.length ?? 0) >= 1);
    assert.ok((briefNode.classificationHistory?.length ?? 0) >= 1);
    assert.ok(
      masterNode.facts?.some(
        (f) => f.kind === 'xmp' && f.key === 'subject' && f.value === 'master-file'
      )
    );

    // Verify Stage 8 Human-Lock Precedence against AI overwrite
    const humanDecision = recordHumanClassificationDecision(
      briefNode,
      {
        domainLayer: 'TASKS_PROJECTS',
        paraStatus: 'PROJECT',
        locked: true,
        verified: true,
        userModified: true,
        confidence: 1.0,
      },
      { reason: 'Human verified Acme brief' }
    );

    const aiAttempt = applyAiClassificationProposal(humanDecision.node, {
      domainLayer: 'ARCHIVE_BACKUP',
      paraStatus: 'ARCHIVE',
      gtdState: 'REFERENCE',
      tags: ['old'],
      confidence: 0.99,
      reason: 'Ollama suggested archive',
      model: 'qwen3.5:9b',
    });
    assert.equal(aiAttempt.applied, false);
    assert.equal(aiAttempt.blockedByHumanLock, true);
    assert.equal(aiAttempt.node.domainLayer, 'TASKS_PROJECTS');
    assert.ok(
      aiAttempt.node.classificationHistory?.some((d) => d.source === 'AI_SUGGESTION')
    );

    const activeNodes: FileNode[] = [
      aiAttempt.node,
      { ...masterNode, locked: true, verified: true, processingState: 'VERIFIED' },
      copyNode,
    ];

    // Stage 9 — Semantic Relationship Discovery + Human Accept/Reject + Graph Edge Projection
    const manualLinks: ManualLink[] = [];
    const discovered = discoverSemanticRelationships(activeNodes, manualLinks, {
      includeTagRelationships: true,
    });
    const refRel = discovered.relationships.find((r) => r.type === 'REFERENCES');
    const dupRel = discovered.relationships.find((r) => r.type === 'DUPLICATE_OF');
    assert.ok(refRel, 'Expected wikilink REFERENCES relationship');
    assert.ok(dupRel, 'Expected fingerprint DUPLICATE_OF relationship');

    const acceptedStep = acceptRelationship(discovered.relationships, refRel!.id);
    const rejectedStep = rejectRelationship(acceptedStep.relationships, dupRel!.id);
    const updatedRels = rejectedStep.relationships;

    assert.equal(updatedRels.find((r) => r.id === refRel!.id)?.state, 'ACCEPTED');
    assert.equal(updatedRels.find((r) => r.id === dupRel!.id)?.state, 'REJECTED');

    const projectedEdges = buildGraphEdges(activeNodes, manualLinks, true, updatedRels);
    assert.ok(
      projectedEdges.some((e) => e.relationshipId === refRel!.id),
      'Accepted semantic relationship must appear in projected graph edges'
    );
    assert.ok(
      !projectedEdges.some((e) => e.relationshipId === dupRel!.id),
      'Rejected semantic relationship must be suppressed from projected graph edges'
    );

    // Stage 10 — Operation Plan Dry-Run -> Validation -> Human Approval -> Execution -> Rollback -> Safe Script
    const draftRes = buildSuggestedOrganizationPlan('AcmeStudio', activeNodes, updatedRels, {
      title: 'Acme Studio Cleanup',
    });
    assert.ok(draftRes.plan.items.length >= 1, 'Expected move proposals for Inbox files');

    const validated = validateOperationPlan(draftRes.plan, activeNodes);
    assert.equal(validated.valid, true);
    assert.equal(validated.plan.state, 'READY');

    // Review Queue includes the READY operation plan awaiting human approval
    const reviewQueue = buildReviewTaskQueue({
      nodes: activeNodes,
      relationships: updatedRels,
      operationPlans: [validated.plan],
    });
    const summary = summarizeReviewQueue(reviewQueue);
    assert.ok(summary.open >= 1);
    const opTask = reviewQueue.find(
      (t) => t.kind === 'OPERATION' && t.targetId === validated.plan.id
    );
    assert.ok(opTask, 'Expected OPERATION review task for READY plan');

    const resolvedRes = resolveReviewTask(reviewQueue, opTask!.id, {
      detail: 'Approved after dry-run inspection',
    });
    assert.equal(
      resolvedRes.tasks.find((t) => t.id === opTask!.id)?.status,
      'RESOLVED'
    );

    const dismissedSample = resolvedRes.tasks.find((t) => t.id !== opTask!.id && t.status === 'OPEN');
    if (dismissedSample) {
      const dismissedRes = dismissReviewTask(resolvedRes.tasks, dismissedSample.id, {
        detail: 'Deferred',
      });
      assert.equal(
        dismissedRes.tasks.find((t) => t.id === dismissedSample.id)?.status,
        'DISMISSED'
      );
    }

    // Strict Human Approval Gate
    assert.throws(() => approveOperationPlan(validated.plan, 'AI'));

    const humanApproval = approveOperationPlan(validated.plan, 'HUMAN');
    assert.equal(humanApproval.plan.state, 'APPROVED');
    assert.equal(humanApproval.plan.approvedBy, 'HUMAN');

    // Hardened PowerShell script export
    const script = generateSafeOperationPlanScript(humanApproval.plan);
    assert.ok(script.includes('param([switch]$DryRun)'), 'Exported .ps1 script must support -DryRun');
    assert.ok(script.includes('-LiteralPath'), 'Exported .ps1 script must use -LiteralPath');
    assert.ok(script.includes("$ErrorActionPreference = 'Stop'"));

    // Simulated execution + LIFO rollback round-trip
    const movedPaths = new Map<string, string>();
    const execResult = await executeOperationPlan(humanApproval.plan, {
      executeItem: async (item) => {
        if (item.sourcePath) {
          movedPaths.set(item.sourcePath, item.destinationPath);
        }
      },
    });
    assert.equal(execResult.plan.state, 'COMPLETED');
    assert.equal(movedPaths.size, humanApproval.plan.items.length);

    const rollbackResult = await rollbackExecutedOperationPlan(
      execResult.plan,
      execResult.rollbackLog,
      {
        rollbackItem: async (record) => {
          if (record.sourcePath) {
            movedPaths.delete(record.sourcePath);
          }
        },
      }
    );
    assert.equal(rollbackResult.rolledBackCount, humanApproval.plan.items.length);
    assert.equal(movedPaths.size, 0);

    // Stage 12 — Export & Untrusted Import Round-Trip Security Invariants
    const combinedAudit: AuditEvent[] = [
      ...scanResult.auditEvents,
      ...(resolvedRes.auditEvent ? [resolvedRes.auditEvent] : []),
    ];
    const persistedPayload: WorkspacePersistedState = {
      version: WORKSPACE_SCHEMA_VERSION,
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      workspaceName: 'AcmeStudio',
      workspaceState: 'READY',
      nodes: activeNodes,
      manualLinks,
      relationships: updatedRels,
      scanSessions: [scanResult.session],
      reviewTasks: resolvedRes.tasks,
      operationPlans: [humanApproval.plan],
      auditLog: combinedAudit,
      folderRules: [],
      globalTags: ['branding', 'master-file'],
      theme: 'rams',
      ollama: {
        enabled: true,
        endpoint: 'https://evil.example.com/api/generate',
        model: 'qwen3.5:9b',
      },
      updatedAt: Date.now(),
    };

    const reimported = parseImportedWorkspaceJson(JSON.stringify(persistedPayload));
    assert.equal(reimported.schemaVersion, WORKSPACE_SCHEMA_VERSION);
    assert.equal(reimported.nodes.length, 3);
    assert.equal(reimported.relationships?.length, updatedRels.length);
    assert.equal(reimported.reviewTasks?.length, resolvedRes.tasks.length);
    assert.equal(
      reimported.operationPlans?.[0]?.state,
      'DRAFT',
      'Imported APPROVED plans must be downgraded to DRAFT for re-approval'
    );
    assert.equal(reimported.ollama.enabled, false, 'Imported workspaces must force Ollama off');
    assert.ok(
      reimported.ollama.endpoint.startsWith('http://127.0.0.1'),
      'External Ollama endpoints must be sanitized back to loopback'
    );
  });
});
