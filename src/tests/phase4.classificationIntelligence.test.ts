import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  applyAiClassificationProposal,
  canSourceOverride,
  evaluateClassificationWithEvidence,
  getEvidencePriority,
  proposeClassificationWithOllama,
  recordHumanClassificationDecision,
} from '../engine/classificationEngine';
import { discoverFilesFromFileList, runManagedScanPipeline } from '../engine/processPipeline';
import { serializeWorkspaceForExport } from '../engine/migrations';
import { hydrateStateDefaults, parseImportedWorkspaceJson } from '../engine/storage';
import { FileNode, FolderRule, OllamaConfig } from '../types/graph';

function makeMockFile(name: string, relPath: string, content: string): File {
  const file = new File([content], name, { type: 'text/markdown', lastModified: 1710000000000 });
  Object.defineProperty(file, 'webkitRelativePath', {
    value: relPath,
    configurable: true,
  });
  return file;
}

function makeMockFileList(files: File[]): FileList {
  const list: Record<number | string, unknown> = {
    length: files.length,
    item: (idx: number) => files[idx] ?? null,
    [Symbol.iterator]: function* () {
      for (const f of files) yield f;
    },
  };
  files.forEach((f, idx) => {
    list[idx] = f;
  });
  return list as unknown as FileList;
}

describe('Phase 4 — Evidence Priority Hierarchy & Conflict Detection', () => {
  it('enforces strict priority ordering and protects locked human decisions', () => {
    assert.ok(getEvidencePriority('HUMAN_VERIFIED') > getEvidencePriority('MANUAL_EDIT'));
    assert.ok(getEvidencePriority('MANUAL_EDIT') > getEvidencePriority('FOLDER_RULE'));
    assert.ok(getEvidencePriority('FOLDER_RULE') > getEvidencePriority('EXPLICIT_CONTENT'));
    assert.ok(getEvidencePriority('EXPLICIT_CONTENT') > getEvidencePriority('FILE_METADATA'));
    assert.ok(getEvidencePriority('FILE_METADATA') > getEvidencePriority('PATH_HEURISTIC'));
    assert.ok(getEvidencePriority('PATH_HEURISTIC') > getEvidencePriority('AI_SUGGESTION'));
    assert.ok(getEvidencePriority('AI_SUGGESTION') > getEvidencePriority('RELATIONSHIP_SIGNAL'));
    assert.ok(getEvidencePriority('RELATIONSHIP_SIGNAL') > getEvidencePriority('MIGRATED_LEGACY'));

    // Human-locked nodes reject automated/AI overrides
    assert.equal(canSourceOverride('AI_SUGGESTION', 'HUMAN_VERIFIED', true), false);
    assert.equal(canSourceOverride('FOLDER_RULE', 'HUMAN_VERIFIED', true), false);
    assert.equal(canSourceOverride('EXPLICIT_CONTENT', 'MANUAL_EDIT', true), false);
    // Humans can always update their own decisions
    assert.equal(canSourceOverride('HUMAN_VERIFIED', 'HUMAN_VERIFIED', true), true);
    assert.equal(canSourceOverride('MANUAL_EDIT', 'HUMAN_VERIFIED', true), true);
  });

  it('resolves explicit frontmatter over conflicting archive path and flags NEEDS_REVIEW with linked conflicts', async () => {
    const conflictingMd = `---
para: PROJECT
type: brief
project: Revival-2026
---
# Active Brief Stored Inside Archive Folder`;

    const file = makeMockFile(
      'Revival_Brief.md',
      'Studio/Archive/2023/Revival_Brief.md',
      conflictingMd
    );
    const discovery = await discoverFilesFromFileList(makeMockFileList([file]));
    const result = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
    });

    assert.equal(result.nodes.length, 1);
    const node = result.nodes[0];

    // EXPLICIT_CONTENT (70) beats PATH_HEURISTIC (50) -> PARA becomes PROJECT instead of ARCHIVE
    assert.equal(node.paraStatus, 'PROJECT');
    // Conflict lowers confidence below 0.65 so the file enters NEEDS_REVIEW
    assert.ok(node.confidence < 0.65);
    assert.equal(node.processingState, 'NEEDS_REVIEW');

    const history = node.classificationHistory ?? [];
    assert.ok(history.length >= 3);
    const explicitDecision = history.find(
      (d) => d.source === 'EXPLICIT_CONTENT' && d.dimension === 'PARA_STATUS'
    );
    const pathDecision = history.find(
      (d) => d.source === 'PATH_HEURISTIC' && d.dimension === 'PARA_STATUS'
    );
    assert.ok(explicitDecision);
    assert.ok(pathDecision);
    assert.equal(explicitDecision.proposedValue, 'PROJECT');
    assert.equal(pathDecision.proposedValue, 'ARCHIVE');
    assert.ok(explicitDecision.conflictingWithIds?.includes(pathDecision.id));
    assert.ok(pathDecision.conflictingWithIds?.includes(explicitDecision.id));
    assert.ok(explicitDecision.supportingFactIds.length > 0);
  });

  it('lets learned FOLDER_RULE outrank EXPLICIT_CONTENT while recording the conflict transparently', async () => {
    const md = `---
para: RESOURCE
type: knowledge
---
# Reference Spec`;
    const file = makeMockFile('spec.md', 'Studio/Clients/Solaris/spec.md', md);
    const folderRule: FolderRule = {
      id: 'rule-solaris',
      folderPath: 'Clients/Solaris',
      extPattern: 'markdown',
      domainLayer: 'TASKS_PROJECTS',
      paraStatus: 'PROJECT',
      gtdState: 'NEXT_ACTION',
      tags: ['solaris-client'],
      createdAt: 1710000000000,
    };

    const discovery = await discoverFilesFromFileList(makeMockFileList([file]));
    const result = await runManagedScanPipeline(discovery, {
      folderRules: [folderRule],
      existingPreservedMap: new Map(),
    });

    const node = result.nodes[0];
    assert.equal(node.domainLayer, 'TASKS_PROJECTS');
    assert.equal(node.paraStatus, 'PROJECT');
    assert.equal(node.confidence, 0.78);
    const ruleDec = node.classificationHistory?.find((d) => d.source === 'FOLDER_RULE');
    assert.ok(ruleDec);
    assert.ok((ruleDec.conflictingWithIds?.length ?? 0) >= 1);
  });
});

describe('Phase 4 — Human Verification & AI Proposal Governance', () => {
  it('blocks AI overwrite on human-verified nodes while logging non-destructive conflicting suggestion', async () => {
    const file = makeMockFile('draft.md', 'Studio/Inbox/draft.md', 'Initial rough notes.');
    const discovery = await discoverFilesFromFileList(makeMockFileList([file]));
    const scanned = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
    });

    const baseNode = scanned.nodes[0];
    const verifiedRes = recordHumanClassificationDecision(
      baseNode,
      {
        domainLayer: 'TASKS_PROJECTS',
        paraStatus: 'PROJECT',
        gtdState: 'NEXT_ACTION',
        tags: ['human-approved'],
        locked: true,
        verified: true,
      },
      { verified: true, reason: 'Confirmed in review' }
    );

    assert.equal(verifiedRes.node.processingState, 'VERIFIED');
    assert.equal(verifiedRes.node.verified, true);
    assert.equal(verifiedRes.node.confidence, 1.0);
    assert.equal(verifiedRes.decision.source, 'HUMAN_VERIFIED');
    assert.equal(verifiedRes.auditEvent.action, 'HUMAN_VERIFIED');

    // Now attempt to apply a disagreeing AI proposal
    const aiAttempt = applyAiClassificationProposal(verifiedRes.node, {
      domainLayer: 'ARCHIVE_BACKUP',
      paraStatus: 'ARCHIVE',
      gtdState: 'DONE',
      tags: ['ai-archive'],
      model: 'qwen3.5:9b',
      reason: 'Looks old',
    });

    assert.equal(aiAttempt.applied, false);
    assert.equal(aiAttempt.blockedByHumanLock, true);
    assert.equal(aiAttempt.hasConflict, true);
    assert.equal(aiAttempt.auditEvent.action, 'AI_OVERWRITE_BLOCKED');

    // Original human classification is strictly unchanged
    assert.equal(aiAttempt.node.domainLayer, 'TASKS_PROJECTS');
    assert.equal(aiAttempt.node.paraStatus, 'PROJECT');
    assert.equal(aiAttempt.node.gtdState, 'NEXT_ACTION');
    assert.deepEqual(aiAttempt.node.tags, ['human-approved']);
    assert.equal(aiAttempt.node.verified, true);
    assert.equal(aiAttempt.node.locked, true);

    // Non-destructive AI suggestion is recorded in history linked to human decision
    assert.equal(aiAttempt.decision.source, 'AI_SUGGESTION');
    assert.equal(aiAttempt.decision.verified, false);
    assert.ok(aiAttempt.decision.conflictingWithIds?.includes(verifiedRes.decision.id));
  });

  it('applies AI proposal to unlocked nodes as unverified and flags conflict against frontmatter', async () => {
    const md = `---
para: PROJECT
---
# Product Launch Checklist`;
    const file = makeMockFile('launch.md', 'Studio/Inbox/launch.md', md);
    const discovery = await discoverFilesFromFileList(makeMockFileList([file]));
    const scanned = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
    });

    const unlockedNode = scanned.nodes[0];
    const aiRes = applyAiClassificationProposal(unlockedNode, {
      domainLayer: 'KNOWLEDGE',
      paraStatus: 'RESOURCE',
      gtdState: 'REFERENCE',
      tags: ['ai-tag'],
      confidence: 0.82,
      model: 'qwen3.5:9b',
    });

    assert.equal(aiRes.applied, true);
    assert.equal(aiRes.blockedByHumanLock, false);
    assert.equal(aiRes.hasConflict, true);
    // AI NEVER marks a file verified or locked
    assert.equal(aiRes.node.verified, false);
    assert.equal(aiRes.node.locked, false);
    // Conflict with explicit frontmatter lowers confidence below 0.65 -> NEEDS_REVIEW
    assert.ok(aiRes.node.confidence <= 0.58);
    assert.equal(aiRes.node.processingState, 'NEEDS_REVIEW');
    assert.equal(aiRes.decision.decidedBy, 'AI');
    assert.equal(aiRes.decision.verified, false);
  });
});

describe('Phase 4 — Hardened Local Ollama Proposal Validation & Persistence', () => {
  const sampleNode: FileNode = {
    id: 'Inbox/note.md',
    name: 'note.md',
    ext: '.md',
    relativePath: 'Inbox/note.md',
    folderPath: 'Inbox',
    rootName: 'Studio',
    sizeBytes: 100,
    lastModified: 1710000000000,
    domainLayer: 'KNOWLEDGE',
    paraStatus: 'RESOURCE',
    johnnyDecimal: null,
    suggestedJd: '30.01',
    gtdState: 'INBOX_CLARIFY',
    tags: [],
    wikilinks: [],
    confidence: 0.45,
    confidenceReason: 'Inbox heuristic',
    locked: false,
  };

  it('blocks non-loopback Ollama endpoints, rejects invalid schemas, and enforces request timeouts', async () => {
    const remoteConfig: OllamaConfig = {
      enabled: true,
      endpoint: 'https://remote-llm.example.com/api/generate',
      model: 'qwen3.5:9b',
    };
    await assert.rejects(
      () => proposeClassificationWithOllama(sampleNode, remoteConfig),
      /Blocked non-loopback Ollama endpoint/
    );

    const localConfig: OllamaConfig = {
      enabled: true,
      endpoint: 'http://127.0.0.1:11434/api/generate',
      model: 'qwen3.5:9b',
    };

    // Invalid schema (no valid domain/para/gtd values)
    const badSchemaFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({ response: JSON.stringify({ domainLayer: 'BOGUS', paraStatus: 'NOPE' }) }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    await assert.rejects(
      () => proposeClassificationWithOllama(sampleNode, localConfig, { fetchImpl: badSchemaFetch }),
      /failed schema validation/
    );

    // Timeout enforcement via AbortSignal
    const stallingFetch: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    await assert.rejects(
      () =>
        proposeClassificationWithOllama(sampleNode, localConfig, {
          fetchImpl: stallingFetch,
          timeoutMs: 25,
        }),
      /timed out/
    );

    // Valid fenced JSON response
    const goodFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          response:
            '```json\n{"domainLayer":"TASKS_PROJECTS","paraStatus":"PROJECT","gtdState":"NEXT_ACTION","tags":["Client Brief","#Sprint-1"],"reason":"Actionable sprint brief"}\n```',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const proposal = await proposeClassificationWithOllama(sampleNode, localConfig, {
      fetchImpl: goodFetch,
    });
    assert.equal(proposal.domainLayer, 'TASKS_PROJECTS');
    assert.equal(proposal.paraStatus, 'PROJECT');
    assert.equal(proposal.gtdState, 'NEXT_ACTION');
    assert.deepEqual(proposal.tags, ['client-brief', 'sprint-1']);
    assert.equal(proposal.confidence, 0.82);
    assert.equal(proposal.reason, 'Actionable sprint brief');
  });

  it('persists and sanitizes classificationHistory cleanly across JSON export/import', () => {
    const evaluated = evaluateClassificationWithEvidence({
      baseNode: sampleNode,
      facts: [],
    });
    const dirtyHistory = [
      ...(evaluated.node.classificationHistory ?? []),
      {
        id: 'cls-dirty-1',
        fileId: sampleNode.id,
        dimension: 'COMPOSITE' as const,
        proposedValue: 'KNOWLEDGE|RESOURCE|REFERENCE',
        source: 'AI_SUGGESTION' as const,
        confidence: 0.75,
        verified: false,
        reason: 'Clean\x00Reason\x1bText',
        supportingFactIds: ['fact-1'],
        createdAt: 1710000000000,
        decidedBy: 'AI' as const,
      },
    ];

    const persisted = hydrateStateDefaults({
      workspaceName: 'Studio',
      nodes: [{ ...evaluated.node, classificationHistory: dirtyHistory }],
    });
    const exported = JSON.stringify(serializeWorkspaceForExport(persisted));
    const reimported = parseImportedWorkspaceJson(exported);

    const history = reimported.nodes[0].classificationHistory ?? [];
    assert.equal(history.length, dirtyHistory.length);
    assert.equal(history[history.length - 1].reason, 'CleanReasonText');
  });
});
