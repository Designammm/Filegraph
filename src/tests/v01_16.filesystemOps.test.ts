import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import {
  applyRollbackToWorkspace,
  applyVerifiedOperationResultsToWorkspace,
  createFileSystemOperationExecutor,
  evaluateFileOrganizationStatus,
  fileExistsInHandle,
  reconcileInterruptedPlanAgainstFilesystem,
  removeNodeFromGraphOnly,
  validateOperationPlanAgainstFilesystem,
} from '../engine/filesystemOps';
import {
  approveOperationPlan,
  buildFiveLayerOrganizationPlan,
  buildPermanentDeletePlan,
  buildTrashOperationPlan,
  createOperationPlan,
  executeOperationPlan,
  RollbackRecord,
  rollbackExecutedOperationPlan,
  validateOperationPlan,
} from '../engine/operationPlanner';
import { FsHandleLike } from '../engine/processPipeline';
import { parseImportedWorkspaceJson } from '../engine/storage';
import {
  DEFAULT_ORGANIZATION_CONFIG,
  DomainLayer,
  FileNode,
  ManualLink,
  SemanticRelationship,
} from '../types/graph';

/**
 * Real Node.js fs/promises adapter implementing the exact browser FileSystemDirectoryHandle
 * (`FsHandleLike`) contract against an isolated temporary directory on disk.
 */
function createNodeFsDirectoryHandle(absDirPath: string, name?: string): FsHandleLike {
  const dirName = name ?? path.basename(absDirPath);

  const makeFileHandle = (absFilePath: string): FsHandleLike => ({
    kind: 'file',
    name: path.basename(absFilePath),
    async getFile(): Promise<File> {
      const buf = await fs.readFile(absFilePath);
      const stat = await fs.stat(absFilePath);
      return new File([buf], path.basename(absFilePath), {
        lastModified: Math.floor(stat.mtimeMs),
      });
    },
    async createWritable() {
      const chunks: Buffer[] = [];
      return {
        async write(data: string | Blob | ArrayBuffer | Uint8Array) {
          if (typeof data === 'string') {
            chunks.push(Buffer.from(data, 'utf8'));
          } else if (data instanceof Uint8Array) {
            chunks.push(Buffer.from(data));
          } else if (data instanceof ArrayBuffer) {
            chunks.push(Buffer.from(new Uint8Array(data)));
          } else {
            const ab = await data.arrayBuffer();
            chunks.push(Buffer.from(new Uint8Array(ab)));
          }
        },
        async close() {
          await fs.writeFile(absFilePath, Buffer.concat(chunks));
        },
      };
    },
  });

  return {
    kind: 'directory',
    name: dirName,
    async queryPermission() {
      return 'granted';
    },
    async requestPermission() {
      return 'granted';
    },
    async *values() {
      const entries = await fs.readdir(absDirPath, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(absDirPath, entry.name);
        if (entry.isDirectory()) {
          yield createNodeFsDirectoryHandle(full, entry.name);
        } else if (entry.isFile()) {
          yield makeFileHandle(full);
        }
      }
    },
    async getDirectoryHandle(childName: string, options?: { create?: boolean }) {
      const next = path.join(absDirPath, childName);
      if (options?.create) {
        await fs.mkdir(next, { recursive: true });
      } else {
        const stat = await fs.stat(next);
        if (!stat.isDirectory()) throw new Error(`Not a directory: ${childName}`);
      }
      return createNodeFsDirectoryHandle(next, childName);
    },
    async getFileHandle(childName: string, options?: { create?: boolean }) {
      const next = path.join(absDirPath, childName);
      if (options?.create) {
        await fs.mkdir(path.dirname(next), { recursive: true });
        try {
          await fs.access(next);
        } catch {
          await fs.writeFile(next, Buffer.alloc(0));
        }
      } else {
        const stat = await fs.stat(next);
        if (!stat.isFile()) throw new Error(`Not a file: ${childName}`);
      }
      return makeFileHandle(next);
    },
    async removeEntry(childName: string, options?: { recursive?: boolean }) {
      const target = path.join(absDirPath, childName);
      const stat = await fs.stat(target);
      if (stat.isDirectory()) {
        await fs.rm(target, { recursive: Boolean(options?.recursive), force: false });
      } else {
        await fs.unlink(target);
      }
    },
  };
}

function makeNode(relPath: string, domainLayer: DomainLayer, content: string): FileNode {
  const slash = relPath.lastIndexOf('/');
  const name = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const folderPath = slash >= 0 ? relPath.slice(0, slash) : '';
  const ext = name.includes('.') ? `.${name.split('.').pop()!.toLowerCase()}` : '';
  return {
    id: relPath,
    name,
    relativePath: relPath,
    folderPath,
    rootName: 'RealFsVault',
    ext,
    sizeBytes: Buffer.byteLength(content),
    lastModified: Date.now(),
    domainLayer,
    paraStatus: 'PROJECT',
    johnnyDecimal: null,
    suggestedJd: '',
    gtdState: 'NEXT_ACTION',
    tags: ['human-tag'],
    wikilinks: [],
    confidence: 0.95,
    confidenceReason: 'human verified test fixture',
    verified: true,
    locked: true,
    userModified: true,
  };
}

async function seedDiskFile(rootDir: string, relPath: string, content: string): Promise<void> {
  const full = path.join(rootDir, ...relPath.split('/'));
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

describe('V01.16 — Real Filesystem 5-Layer Organization, Trash, Delete, Rollback & Reconciliation', () => {
  const createdTempDirs: string[] = [];
  let rootDir = '';
  let rootHandle: FsHandleLike;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'braun-v01-16-'));
    createdTempDirs.push(rootDir);
    rootHandle = createNodeFsDirectoryHandle(rootDir, 'RealFsVault');
  });

  after(async () => {
    for (const dir of createdTempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('organizes files into all 5 DomainLayer folders on real disk, verifies content, preserves links, and supports LIFO rollback', async () => {
    const seedSpec: Array<{ rel: string; layer: DomainLayer; content: string }> = [
      { rel: 'inbox/hero.png', layer: 'FILES_ASSETS', content: 'PNG-BINARY-CONTENT-1' },
      { rel: 'inbox/spec.md', layer: 'KNOWLEDGE', content: '# Architecture Spec' },
      { rel: 'inbox/roadmap.md', layer: 'TASKS_PROJECTS', content: '- [ ] Ship V01.16' },
      { rel: 'inbox/build.ts', layer: 'TOOLS_SYSTEMS', content: 'export const ok = true;' },
      { rel: 'inbox/old-2023.zip', layer: 'ARCHIVE_BACKUP', content: 'ARCHIVE-PAYLOAD-99' },
      {
        rel: '02_Knowledge/already_here.md',
        layer: 'KNOWLEDGE',
        content: 'Already organized knowledge note',
      },
    ];

    const nodes: FileNode[] = [];
    for (const item of seedSpec) {
      await seedDiskFile(rootDir, item.rel, item.content);
      nodes.push(makeNode(item.rel, item.layer, item.content));
    }

    // Already-organized file reports ORGANIZED immediately
    assert.equal(
      evaluateFileOrganizationStatus(nodes[5], DEFAULT_ORGANIZATION_CONFIG).status,
      'ORGANIZED'
    );
    assert.equal(
      evaluateFileOrganizationStatus(nodes[0], DEFAULT_ORGANIZATION_CONFIG).status,
      'READY'
    );

    const links: ManualLink[] = [
      {
        id: 'ml-1',
        sourceId: 'inbox/spec.md',
        targetId: 'inbox/hero.png',
        relation: 'references',
        createdAt: Date.now(),
      },
    ];
    const rels: SemanticRelationship[] = [
      {
        id: 'sr-1',
        sourceId: 'inbox/roadmap.md',
        targetId: 'inbox/build.ts',
        type: 'REFERENCES',
        state: 'ACCEPTED',
        confidence: 0.9,
        evidence: [],
        createdBy: 'HUMAN',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];

    // 1. Build 5-layer physical organization plan
    const draft = buildFiveLayerOrganizationPlan(
      'RealFsVault',
      nodes,
      DEFAULT_ORGANIZATION_CONFIG
    );
    assert.equal(draft.plan.items.length, 5);
    assert.equal(draft.skippedAlreadyOrganizedCount, 1);

    // 2. Validate against live disk
    const validated = await validateOperationPlanAgainstFilesystem(draft.plan, nodes, rootHandle);
    assert.equal(validated.valid, true);
    assert.equal(validated.plan.state, 'READY');

    // 3. Explicit human approval
    const approved = approveOperationPlan(validated.plan, 'HUMAN');
    assert.equal(approved.plan.state, 'APPROVED');

    // 4. Execute physically on disk + verify
    const { executor } = createFileSystemOperationExecutor(rootHandle);
    const execRes = await executeOperationPlan(approved.plan, executor);
    assert.equal(execRes.plan.state, 'COMPLETED');
    assert.equal(execRes.succeededCount, 5);
    assert.equal(execRes.failedCount, 0);
    assert.equal(execRes.journalEntries.length, 5);
    assert.ok(execRes.journalEntries.every((j) => j.verified && j.rollbackPossible));

    // Confirm real physical files moved on disk into all 5 layer folders
    assert.equal(await fileExistsInHandle(rootHandle, 'inbox/hero.png'), false);
    assert.equal(await fileExistsInHandle(rootHandle, '01_Files_Assets/hero.png'), true);
    assert.equal(await fileExistsInHandle(rootHandle, '02_Knowledge/spec.md'), true);
    assert.equal(await fileExistsInHandle(rootHandle, '03_Tasks_Projects/roadmap.md'), true);
    assert.equal(await fileExistsInHandle(rootHandle, '04_Tools_Systems/build.ts'), true);
    assert.equal(await fileExistsInHandle(rootHandle, '05_Archive_Backup/old-2023.zip'), true);

    // 5. Sync graph state and verify human tags, locks, manual links, and relationships are preserved
    const synced = applyVerifiedOperationResultsToWorkspace({
      nodes,
      manualLinks: links,
      relationships: rels,
      results: execRes.results,
      orgConfig: DEFAULT_ORGANIZATION_CONFIG,
    });
    const movedSpec = synced.nodes.find((n) => n.name === 'spec.md');
    assert.equal(movedSpec?.relativePath, '02_Knowledge/spec.md');
    assert.equal(movedSpec?.organizationStatus, 'ORGANIZED');
    assert.equal(movedSpec?.locked, true);
    assert.ok(movedSpec?.tags.includes('human-tag'));
    assert.equal(synced.manualLinks[0].sourceId, '02_Knowledge/spec.md');
    assert.equal(synced.manualLinks[0].targetId, '01_Files_Assets/hero.png');
    assert.equal(synced.relationships[0].sourceId, '03_Tasks_Projects/roadmap.md');
    assert.equal(synced.relationships[0].targetId, '04_Tools_Systems/build.ts');

    // 6. Execute LIFO Rollback and verify files physically return to original paths
    const rbRes = await rollbackExecutedOperationPlan(
      execRes.plan,
      execRes.rollbackLog,
      executor,
      execRes.journalEntries
    );
    assert.equal(rbRes.plan.state, 'ROLLED_BACK');
    assert.equal(rbRes.rolledBackCount, 5);
    assert.equal(rbRes.failedRollbackCount, 0);
    assert.equal(await fileExistsInHandle(rootHandle, 'inbox/hero.png'), true);
    assert.equal(await fileExistsInHandle(rootHandle, '01_Files_Assets/hero.png'), false);

    const restoredWorkspace = applyRollbackToWorkspace({
      nodes: synced.nodes,
      manualLinks: synced.manualLinks,
      relationships: synced.relationships,
      rolledBackEntries: rbRes.updatedJournal,
      orgConfig: DEFAULT_ORGANIZATION_CONFIG,
    });
    assert.equal(restoredWorkspace.manualLinks[0].sourceId, 'inbox/spec.md');
    assert.equal(restoredWorkspace.manualLinks[0].targetId, 'inbox/hero.png');
  });

  it('strictly separates Remove from Graph, Move to Vault Trash + Restore, and Permanent Delete', async () => {
    await seedDiskFile(rootDir, 'keep_on_disk.md', 'untouched file');
    await seedDiskFile(rootDir, 'trash_me.md', 'reversible trash payload');
    await seedDiskFile(rootDir, 'delete_forever.md', 'irreversible delete payload');

    const nodes = [
      makeNode('keep_on_disk.md', 'KNOWLEDGE', 'untouched file'),
      makeNode('trash_me.md', 'KNOWLEDGE', 'reversible trash payload'),
      makeNode('delete_forever.md', 'KNOWLEDGE', 'irreversible delete payload'),
    ];
    const { executor } = createFileSystemOperationExecutor(rootHandle);

    // 1. Remove from Graph ONLY — disk stays 100% untouched
    const graphRemoved = removeNodeFromGraphOnly(nodes, [], [], 'keep_on_disk.md');
    assert.equal(graphRemoved.nodes.length, 2);
    assert.equal(await fileExistsInHandle(rootHandle, 'keep_on_disk.md'), true);

    // 2. Move to Vault Trash (.braun-trash) — reversible physical move + physical Restore
    const trashDraft = buildTrashOperationPlan('RealFsVault', nodes[1], DEFAULT_ORGANIZATION_CONFIG);
    const trashValid = await validateOperationPlanAgainstFilesystem(
      trashDraft.plan,
      nodes,
      rootHandle
    );
    const trashApproved = approveOperationPlan(trashValid.plan, 'HUMAN');
    const trashExec = await executeOperationPlan(trashApproved.plan, executor);
    assert.equal(trashExec.plan.state, 'COMPLETED');
    assert.equal(await fileExistsInHandle(rootHandle, 'trash_me.md'), false);
    const trashedDest = trashDraft.plan.items[0].destinationPath;
    assert.ok(trashedDest.startsWith('.braun-trash/'));
    assert.equal(await fileExistsInHandle(rootHandle, trashedDest), true);

    const postTrashSync = applyVerifiedOperationResultsToWorkspace({
      nodes,
      manualLinks: [],
      relationships: [],
      results: trashExec.results,
      orgConfig: DEFAULT_ORGANIZATION_CONFIG,
    });

    // Restore physically from Vault Trash back to original path
    const restoreDraft = createOperationPlan({
      workspaceName: 'RealFsVault',
      title: 'Restore trash_me.md',
      items: [
        {
          type: 'MOVE',
          sourcePath: trashedDest,
          destinationPath: 'trash_me.md',
          reason: 'Restore from Vault Trash',
        },
      ],
    });
    const restoreValid = await validateOperationPlanAgainstFilesystem(
      restoreDraft.plan,
      postTrashSync.nodes,
      rootHandle
    );
    const restoreApproved = approveOperationPlan(restoreValid.plan, 'HUMAN');
    const restoreExec = await executeOperationPlan(restoreApproved.plan, executor);
    assert.equal(restoreExec.plan.state, 'COMPLETED');
    assert.equal(await fileExistsInHandle(rootHandle, 'trash_me.md'), true);
    assert.equal(
      await fs.readFile(path.join(rootDir, 'trash_me.md'), 'utf8'),
      'reversible trash payload'
    );

    // 3. Permanent Delete — REFUSED when confirmedIrreversible === false
    const unconfirmedDel = buildPermanentDeletePlan('RealFsVault', nodes[2], false);
    const unconfirmedVal = validateOperationPlan(unconfirmedDel.plan, nodes);
    assert.equal(unconfirmedVal.valid, false);
    assert.equal(unconfirmedVal.conflictCount, 1);

    // Permanent Delete — SUCCEEDS when confirmedIrreversible === true + HUMAN approved
    const confirmedDel = buildPermanentDeletePlan('RealFsVault', nodes[2], true);
    const confirmedVal = await validateOperationPlanAgainstFilesystem(
      confirmedDel.plan,
      nodes,
      rootHandle
    );
    assert.equal(confirmedVal.valid, true);
    const confirmedApproved = approveOperationPlan(confirmedVal.plan, 'HUMAN');
    const delExec = await executeOperationPlan(confirmedApproved.plan, executor);
    assert.equal(delExec.plan.state, 'COMPLETED');
    assert.equal(await fileExistsInHandle(rootHandle, 'delete_forever.md'), false);
    assert.equal(delExec.journalEntries[0].rollbackPossible, false);
  });

  it('refuses overwrite on rollback collision, transitions to ROLLBACK_FAILED, and preserves journal', async () => {
    await seedDiskFile(rootDir, 'orig.md', 'original content');
    const nodes = [makeNode('orig.md', 'KNOWLEDGE', 'original content')];
    const { executor } = createFileSystemOperationExecutor(rootHandle);

    const draft = buildFiveLayerOrganizationPlan('RealFsVault', nodes, DEFAULT_ORGANIZATION_CONFIG);
    const valid = await validateOperationPlanAgainstFilesystem(draft.plan, nodes, rootHandle);
    const approved = approveOperationPlan(valid.plan, 'HUMAN');
    const execRes = await executeOperationPlan(approved.plan, executor);
    assert.equal(execRes.plan.state, 'COMPLETED');

    // Create a brand new file at the original path so rollback would collide!
    await seedDiskFile(rootDir, 'orig.md', 'NEW FILE OCCUPYING ORIGINAL PATH');

    const rbRecords: RollbackRecord[] = execRes.rollbackLog;
    const rbRes = await rollbackExecutedOperationPlan(
      execRes.plan,
      rbRecords,
      executor,
      execRes.journalEntries
    );

    assert.equal(rbRes.plan.state, 'ROLLBACK_FAILED');
    assert.equal(rbRes.failedRollbackCount, 1);
    // Neither file was overwritten or lost!
    assert.equal(
      await fs.readFile(path.join(rootDir, 'orig.md'), 'utf8'),
      'NEW FILE OCCUPYING ORIGINAL PATH'
    );
    assert.equal(
      await fs.readFile(path.join(rootDir, '02_Knowledge', 'orig.md'), 'utf8'),
      'original content'
    );
    // Journal entry preserved with ROLLBACK_FAILED status
    assert.equal(rbRes.updatedJournal[0].status, 'ROLLBACK_FAILED');
  });

  it('reconciles interrupted plans idempotently against disk and sanitizes untrusted imported JSON plans', async () => {
    // Simulate a plan interrupted mid-execution:
    // item 1: already moved on disk (dest exists, src absent -> VERIFIED)
    // item 2: not yet moved (src exists, dest absent -> VALIDATED)
    // item 3: interrupted mid copy-then-delete (both exist -> CONFLICT)
    await seedDiskFile(rootDir, '02_Knowledge/done.md', 'done');
    await seedDiskFile(rootDir, 'inbox/pending.md', 'pending');
    await seedDiskFile(rootDir, 'inbox/half.md', 'half');
    await seedDiskFile(rootDir, '02_Knowledge/half.md', 'half');

    const interruptedPlan = createOperationPlan({
      workspaceName: 'RealFsVault',
      title: 'Interrupted Plan',
      items: [
        {
          type: 'MOVE',
          sourcePath: 'inbox/done.md',
          destinationPath: '02_Knowledge/done.md',
          reason: 'Already completed before crash',
        },
        {
          type: 'MOVE',
          sourcePath: 'inbox/pending.md',
          destinationPath: '02_Knowledge/pending.md',
          reason: 'Not started yet',
        },
        {
          type: 'MOVE',
          sourcePath: 'inbox/half.md',
          destinationPath: '02_Knowledge/half.md',
          reason: 'Interrupted mid-copy',
        },
      ],
    }).plan;
    interruptedPlan.state = 'EXECUTING';

    const reconciled = await reconcileInterruptedPlanAgainstFilesystem(interruptedPlan, rootHandle);
    assert.equal(reconciled.verifiedCount, 1);
    assert.equal(reconciled.pendingCount, 1);
    assert.equal(reconciled.conflictCount, 1);
    assert.equal(reconciled.plan.items[0].status, 'VERIFIED');
    assert.equal(reconciled.plan.items[1].status, 'VALIDATED');
    assert.equal(reconciled.plan.items[2].status, 'CONFLICT');

    // Untrusted JSON import safety: forces autoOrganizeEnabled = false & downgrades APPROVED plans to DRAFT
    const maliciousJson = JSON.stringify({
      version: 2,
      workspaceName: 'ImportedVault',
      nodes: [makeNode('a.md', 'KNOWLEDGE', 'x')],
      manualLinks: [],
      folderRules: [],
      globalTags: [],
      theme: 'rams',
      ollama: { enabled: false, url: 'http://127.0.0.1:11434', model: 'llama3.2' },
      organizationConfig: {
        ...DEFAULT_ORGANIZATION_CONFIG,
        autoOrganizeEnabled: true,
      },
      operationPlans: [
        {
          id: 'evil-plan',
          workspaceName: 'ImportedVault',
          title: 'Sneaky Delete',
          state: 'APPROVED',
          createdAt: Date.now(),
          items: [
            {
              id: 'evil-1',
              type: 'DELETE_PERMANENT',
              sourcePath: 'a.md',
              destinationPath: 'a.md',
              status: 'VALIDATED',
              reason: 'sneaky',
              confirmedIrreversible: true,
            },
          ],
        },
      ],
      updatedAt: Date.now(),
    });

    const parsed = parseImportedWorkspaceJson(maliciousJson);
    assert.equal(parsed.organizationConfig?.autoOrganizeEnabled, false);
    assert.equal(parsed.operationPlans?.[0].state, 'DRAFT');
    assert.equal(parsed.operationPlans?.[0].items[0].confirmedIrreversible, false);
  });
});
