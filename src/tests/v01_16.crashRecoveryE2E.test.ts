import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, it } from 'node:test';
import {
  createScanExecutionController,
  FsHandleLike,
  makeNodeKey,
  runIncrementalDirectoryScan,
} from '../engine/processPipeline';
import {
  acceptRelationship,
  discoverSemanticRelationships,
  rejectRelationship,
} from '../engine/relationshipEngine';
import { detectInterruptedScan } from '../engine/scanRecovery';
import {
  rescanFromDirectoryHandle,
  resumeScanFromDirectoryHandle,
  ScanResult,
} from '../engine/scanner';
import {
  commitScanBatchAtomically,
  DEFAULT_OLLAMA_CONFIG,
  loadScanCheckpoint,
  loadWorkspaceState,
  resetStorageMigrationLatchForTests,
  saveWorkspaceState,
  StoragePersistenceError,
} from '../engine/storage';
import {
  DEFAULT_GLOBAL_TAGS,
  DEFAULT_ORGANIZATION_CONFIG,
  FileNode,
  ManualLink,
  ScanCheckpoint,
  ScanSession,
  SemanticRelationship,
  WORKSPACE_SCHEMA_VERSION,
  WorkspacePersistedState,
} from '../types/graph';

// ============================================================================
// REAL FILESYSTEM ADAPTER (ISOLATED TEMP DIR + OPTIONAL FAULT INJECTION)
// ============================================================================

interface NodeFsAdapterOptions {
  /** Directory relative paths that throw EACCES when enumerated */
  inaccessibleDirPaths?: Set<string>;
  /** Optional hook called whenever a file is opened for reading */
  onFileRead?: (relPath: string) => void;
  /** Optional hook called whenever a directory is enumerated */
  onDirRead?: (relDirPath: string) => void;
}

function createRealNodeFsHandle(
  absDirPath: string,
  rootName: string,
  relPrefix = '',
  opts?: NodeFsAdapterOptions
): FsHandleLike {
  const dirName = relPrefix ? path.basename(absDirPath) : rootName;

  const makeFileHandle = (absFilePath: string, fileRelPath: string): FsHandleLike => ({
    kind: 'file',
    name: path.basename(absFilePath),
    async getFile(): Promise<File> {
      opts?.onFileRead?.(fileRelPath);
      const buf = await fs.readFile(absFilePath);
      const stat = await fs.stat(absFilePath);
      return new File([buf], path.basename(absFilePath), {
        lastModified: Math.floor(stat.mtimeMs),
      });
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
      if (relPrefix && opts?.inaccessibleDirPaths?.has(relPrefix)) {
        const err = new Error(`EACCES: permission denied, scandir '${relPrefix}'`);
        err.name = 'NotAllowedError';
        throw err;
      }
      opts?.onDirRead?.(relPrefix);
      const entries = await fs.readdir(absDirPath, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(absDirPath, entry.name);
        const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          yield createRealNodeFsHandle(full, rootName, childRel, opts);
        } else if (entry.isFile()) {
          yield makeFileHandle(full, childRel);
        }
      }
    },
    async getDirectoryHandle(childName: string) {
      const childRel = relPrefix ? `${relPrefix}/${childName}` : childName;
      if (opts?.inaccessibleDirPaths?.has(childRel)) {
        const err = new Error(`EACCES: permission denied, open '${childRel}'`);
        err.name = 'NotAllowedError';
        throw err;
      }
      const next = path.join(absDirPath, childName);
      const stat = await fs.stat(next);
      if (!stat.isDirectory()) throw new Error(`Not a directory: ${childRel}`);
      return createRealNodeFsHandle(next, rootName, childRel, opts);
    },
    async getFileHandle(childName: string) {
      const childRel = relPrefix ? `${relPrefix}/${childName}` : childName;
      const next = path.join(absDirPath, childName);
      const stat = await fs.stat(next);
      if (!stat.isFile()) throw new Error(`Not a file: ${childRel}`);
      return makeFileHandle(next, childRel);
    },
  };
}

// ============================================================================
// ISOLATED DURABLE STORAGE WITH CONTROLLABLE FAULT INJECTION
// ============================================================================

interface FaultableStorageController {
  store: Map<string, string>;
  setFailNextWrite: (err: Error | null, matchKeySubstring?: string) => void;
  restore: () => void;
}

function installFaultableStorage(): FaultableStorageController {
  resetStorageMigrationLatchForTests();
  const store = new Map<string, string>();
  let failError: Error | null = null;
  let failKeyMatch: string | undefined;

  const mockStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      if (failError && (!failKeyMatch || k.includes(failKeyMatch))) {
        const err = failError;
        failError = null;
        failKeyMatch = undefined;
        throw err;
      }
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
    key: (idx: number) => Array.from(store.keys())[idx] ?? null,
    get length() {
      return store.size;
    },
  };

  const g = globalThis as unknown as { localStorage?: unknown };
  const prev = g.localStorage;
  g.localStorage = mockStorage;

  return {
    store,
    setFailNextWrite: (err, matchKeySubstring) => {
      failError = err;
      failKeyMatch = matchKeySubstring;
    },
    restore: () => {
      g.localStorage = prev;
      resetStorageMigrationLatchForTests();
    },
  };
}

// ============================================================================
// HEADLESS APPLICATION WORKSPACE HELPER (MIRRORS App.tsx + useWorkspaceOrchestrator)
// ============================================================================

function buildPreservedMap(nodes: FileNode[]): Map<string, FileNode> {
  const map = new Map<string, FileNode>();
  for (const n of nodes) {
    if (n.locked || n.userModified || n.verified) {
      map.set(makeNodeKey(n.rootName, n.relativePath), n);
    }
  }
  return map;
}

function makeWorkspaceSnapshot(
  workspaceName: string,
  nodes: FileNode[],
  session?: ScanSession,
  existing?: WorkspacePersistedState | null
): WorkspacePersistedState {
  const prevSessions = existing?.scanSessions ?? [];
  const mergedSessions = session
    ? [...prevSessions.filter((s) => s.id !== session.id), session].slice(-20)
    : prevSessions;

  return {
    ...(existing ?? {}),
    version: WORKSPACE_SCHEMA_VERSION,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    workspaceName,
    workspaceState:
      session?.state === 'PAUSED'
        ? 'PAUSED'
        : session?.state === 'RUNNING'
          ? 'SCANNING'
          : 'READY',
    nodes,
    manualLinks: existing?.manualLinks ?? [],
    relationships: existing?.relationships ?? [],
    reviewTasks: existing?.reviewTasks ?? [],
    operationPlans: existing?.operationPlans ?? [],
    operationJournal: existing?.operationJournal ?? [],
    organizationConfig: existing?.organizationConfig ?? DEFAULT_ORGANIZATION_CONFIG,
    scanSessions: mergedSessions,
    folderRules: existing?.folderRules ?? [],
    globalTags: existing?.globalTags ?? DEFAULT_GLOBAL_TAGS,
    theme: existing?.theme ?? 'rams',
    ollama: existing?.ollama ?? DEFAULT_OLLAMA_CONFIG,
    updatedAt: Date.now(),
  };
}

async function seedNestedFiles(
  rootDir: string,
  count: number,
  folderCount = 5
): Promise<string[]> {
  const created: string[] = [];
  const exts = ['md', 'txt', 'json', 'ts', 'pdf'];
  for (let i = 0; i < count; i++) {
    const folder = `dir_${String(i % folderCount).padStart(2, '0')}/sub_${String(Math.floor(i / folderCount) % 3).padStart(2, '0')}`;
    const ext = exts[i % exts.length];
    const name = `item_${String(i).padStart(4, '0')}.${ext}`;
    const rel = `${folder}/${name}`;
    const abs = path.join(rootDir, ...rel.split('/'));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(
      abs,
      `# File ${i}\nProject: Alpha-${i % 4}\nUnique token: tok_${i}\n`,
      'utf8'
    );
    created.push(rel);
  }
  return created;
}

function assertExactCoverageNoDuplicates(nodes: FileNode[], expectedPaths: string[]): void {
  const actualPaths = nodes.map((n) => n.relativePath);
  const actualUnique = new Set(actualPaths.map((p) => p.toLowerCase()));
  assert.equal(
    actualUnique.size,
    actualPaths.length,
    `Duplicate file nodes detected: ${actualPaths.length} total vs ${actualUnique.size} unique`
  );
  assert.equal(
    actualUnique.size,
    expectedPaths.length,
    `Expected ${expectedPaths.length} files, found ${actualUnique.size}`
  );
  for (const exp of expectedPaths) {
    assert.ok(actualUnique.has(exp.toLowerCase()), `Missing expected file after recovery: ${exp}`);
  }
}

// ============================================================================
// END-TO-END CRASH RECOVERY & BOUNDED DISCOVERY SUITE
// ============================================================================

describe('V01.16 — Real End-to-End Crash Recovery & Bounded Pausable Discovery', () => {
  const tempDirs: string[] = [];
  let rootDir = '';
  let storage: FaultableStorageController;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'braun-e2e-recovery-'));
    tempDirs.push(rootDir);
    storage = installFaultableStorage();
  });

  after(async () => {
    storage?.restore();
    for (const dir of tempDirs) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  // --------------------------------------------------------------------------
  // SCENARIO A: CRASH BEFORE COMMIT
  // --------------------------------------------------------------------------
  it('Scenario A — Crash before batch commit (batch 1 and mid-batch 2) recovers all files without skips or duplicates', async () => {
    const vaultName = 'ScenarioA_Vault';
    const expectedPaths = await seedNestedFiles(rootDir, 45, 5);

    // Sub-case A1: Abrupt crash at file #6 BEFORE batch 1 (size 10) commits
    let readsBeforeCrash = 0;
    const crashBeforeBatch1Handle = createRealNodeFsHandle(rootDir, vaultName, '', {
      onFileRead: () => {
        readsBeforeCrash++;
        if (readsBeforeCrash === 6) {
          throw new Error('SIMULATED_PROCESS_CRASH_BEFORE_BATCH1_COMMIT');
        }
      },
    });

    // Simulate abrupt kill while scanning (thrown inside onProgress / file processing)
    let crashedEarly = false;
    try {
      await runIncrementalDirectoryScan(crashBeforeBatch1Handle, {
        folderRules: [],
        existingPreservedMap: new Map(),
        batchSize: 10,
        maxQueueSize: 20,
        onProgress: (count) => {
          if (count >= 5) {
            // Note: single-file read errors are isolated; simulate a fatal host crash via callback
            throw new Error('SIMULATED_HOST_CRASH_BEFORE_COMMIT');
          }
        },
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      });
    } catch (err) {
      crashedEarly = (err as Error).message === 'SIMULATED_HOST_CRASH_BEFORE_COMMIT';
    }
    assert.equal(crashedEarly, true, 'Expected simulated crash before batch 1 commit');

    // Reinitialize strictly from durable storage: nothing was committed yet -> clean state
    assert.equal(await loadWorkspaceState(vaultName), null);
    assert.equal(await loadScanCheckpoint(vaultName), null);

    // Sub-case A2: Batch 1 (10 files) commits durably; crash during batch 2 (at 15 files) BEFORE batch 2 commits
    const cleanHandle = createRealNodeFsHandle(rootDir, vaultName);
    let crashedMidBatch2 = false;
    try {
      await runIncrementalDirectoryScan(cleanHandle, {
        folderRules: [],
        existingPreservedMap: new Map(),
        batchSize: 10,
        maxQueueSize: 20,
        onProgress: (count) => {
          // Fires at count === 10 (before batch 1 commits? No, batch 1 commits at 10; next progress fires at 20).
          // Use exact count === 10 only after batch 1 already committed? Wait: check committed count!
          if (count > 10) {
            throw new Error('SIMULATED_CRASH_MID_BATCH_2');
          }
        },
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      });
    } catch (err) {
      crashedMidBatch2 = (err as Error).message === 'SIMULATED_CRASH_MID_BATCH_2';
    }
    assert.equal(crashedMidBatch2, true, 'Expected simulated crash mid-batch 2');

    // Wipe all in-memory state; reload strictly from durable storage
    const reloadedWs = await loadWorkspaceState(vaultName);
    const reloadedCkpt = await loadScanCheckpoint(vaultName);
    assert.ok(reloadedWs, 'Batch 1 workspace must survive crash mid-batch 2');
    assert.ok(reloadedCkpt, 'Batch 1 checkpoint must survive crash mid-batch 2');
    assert.equal(reloadedWs!.nodes.length, 10);
    assert.equal(reloadedCkpt!.processedCount, 10);
    assert.equal(reloadedCkpt!.commitSequence, 1);

    // Detect interrupted scan and resume from durable checkpoint
    const recovery = detectInterruptedScan(
      vaultName,
      reloadedWs!.scanSessions ?? [],
      reloadedCkpt,
      Date.now(),
      reloadedWs!.nodes
    );
    assert.equal(recovery.hasRecoverableScan, true);
    assert.equal(recovery.checkpoint?.state, 'RESUMABLE');

    const resumed = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      recovery.checkpoint!,
      reloadedWs!.nodes,
      [],
      buildPreservedMap(reloadedWs!.nodes),
      undefined,
      {
        batchSize: 10,
        maxQueueSize: 20,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session, reloadedWs);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      }
    );

    assert.equal(resumed.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(resumed.nodes, expectedPaths);
    storage.restore();
  });

  // --------------------------------------------------------------------------
  // SCENARIO B: CRASH DURING COMMIT (INJECTED STORAGE / QUOTA FAILURE)
  // --------------------------------------------------------------------------
  it('Scenario B — Injected storage/quota failure during commit rolls back cleanly and never advances checkpoint', async () => {
    const vaultName = 'ScenarioB_Vault';
    const expectedPaths = await seedNestedFiles(rootDir, 35, 4);
    const handle = createRealNodeFsHandle(rootDir, vaultName);

    let commitAttempts = 0;
    const firstRun = await runIncrementalDirectoryScan(handle, {
      folderRules: [],
      existingPreservedMap: new Map(),
      batchSize: 10,
      maxQueueSize: 20,
      commitFailureMode: 'pause',
      onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
        commitAttempts++;
        if (commitAttempts === 2) {
          const quotaErr = new Error('Simulated QuotaExceededError during batch 2 commit');
          quotaErr.name = 'QuotaExceededError';
          storage.setFailNextWrite(quotaErr, vaultName);
        }
        const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
        await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
      },
    });

    // Must explicitly surface storage failure & pause WITHOUT advancing checkpoint to batch 2!
    assert.equal(firstRun.session.state, 'PAUSED');
    assert.ok(firstRun.commitError, 'Expected explicit commitError when storage quota fails');
    assert.match(firstRun.commitError!, /quota/i);
    assert.equal(firstRun.checkpoint?.processedCount, 10);
    assert.equal(firstRun.checkpoint?.commitSequence, 1);
    assert.equal(firstRun.nodes.length, 10);
    assert.ok(firstRun.auditEvents.some((e) => e.action === 'SCAN_BATCH_COMMIT_FAILED'));

    // Also verify StoragePersistenceError is thrown directly when commitFailureMode === 'throw'
    const quotaErr2 = new Error('Direct QuotaExceededError');
    quotaErr2.name = 'QuotaExceededError';
    storage.setFailNextWrite(quotaErr2, vaultName);
    await assert.rejects(
      () =>
        commitScanBatchAtomically({
          workspaceState: makeWorkspaceSnapshot(vaultName, firstRun.nodes, firstRun.session),
          checkpoint: firstRun.checkpoint!,
        }),
      (err: unknown) =>
        err instanceof StoragePersistenceError && err.code === 'QUOTA_EXCEEDED'
    );

    // Reload strictly from durable storage: verify zero partial batch 2 contamination
    const persistedWs = await loadWorkspaceState(vaultName);
    const persistedCkpt = await loadScanCheckpoint(vaultName);
    assert.ok(persistedWs);
    assert.ok(persistedCkpt);
    assert.equal(persistedWs!.nodes.length, 10);
    assert.equal(persistedCkpt!.processedCount, 10);
    assert.equal(persistedCkpt!.commitSequence, 1);

    // Resume after storage failure is resolved -> completes all 35 files with zero duplicates
    const recovery = detectInterruptedScan(
      vaultName,
      persistedWs!.scanSessions ?? [],
      persistedCkpt,
      Date.now(),
      persistedWs!.nodes
    );
    const resumed = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      recovery.checkpoint!,
      persistedWs!.nodes,
      [],
      buildPreservedMap(persistedWs!.nodes),
      undefined,
      {
        batchSize: 10,
        maxQueueSize: 20,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session, persistedWs);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      }
    );

    assert.equal(resumed.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(resumed.nodes, expectedPaths);
    storage.restore();
  });

  // --------------------------------------------------------------------------
  // SCENARIO C: CRASH AFTER COMMIT BUT BEFORE CHECKPOINT ACKNOWLEDGEMENT
  // --------------------------------------------------------------------------
  it('Scenario C — Crash after durable commit before ack (and split-state replay) recovers idempotently with zero duplicates', async () => {
    const vaultName = 'ScenarioC_Vault';
    const expectedPaths = await seedNestedFiles(rootDir, 30, 3);
    const handle = createRealNodeFsHandle(rootDir, vaultName);

    // Sub-case C1: Commit batch 1 durably, then crash strictly AFTER durable commit BEFORE ack returns to scanner
    let crashedAfterCommitBeforeAck = false;
    try {
      await runIncrementalDirectoryScan(handle, {
        folderRules: [],
        existingPreservedMap: new Map(),
        batchSize: 10,
        maxQueueSize: 20,
        commitFailureMode: 'throw',
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
          await commitScanBatchAtomically({
            workspaceState: snapshot,
            checkpoint: ckpt,
            onAfterDurableCommitBeforeAck: () => {
              throw new Error('SIMULATED_CRASH_AFTER_DURABLE_COMMIT_BEFORE_ACK');
            },
          });
        },
      });
    } catch (err) {
      crashedAfterCommitBeforeAck =
        (err as Error).message === 'SIMULATED_CRASH_AFTER_DURABLE_COMMIT_BEFORE_ACK';
    }
    assert.equal(crashedAfterCommitBeforeAck, true);

    // Reload from durable storage: batch 1 IS durably stored!
    const wsAfterAckCrash = await loadWorkspaceState(vaultName);
    const ckptAfterAckCrash = await loadScanCheckpoint(vaultName);
    assert.ok(wsAfterAckCrash);
    assert.ok(ckptAfterAckCrash);
    assert.equal(wsAfterAckCrash!.nodes.length, 10);
    assert.equal(ckptAfterAckCrash!.processedCount, 10);

    // Sub-case C2: Simulate split-state where checkpoint lagged behind persisted workspace
    // (workspace has 10 nodes, stale checkpoint only claims 5 processedPaths and restarts from root)
    const staleLaggingCheckpoint: ScanCheckpoint = {
      ...ckptAfterAckCrash!,
      processedPaths: ckptAfterAckCrash!.processedPaths.slice(0, 5),
      processedCount: 5,
      traversal: {
        pendingDirectories: [''],
        discoveryCompleted: false,
        inaccessibleDirectories: [],
      },
    };
    const resumedFromLag = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      staleLaggingCheckpoint,
      wsAfterAckCrash!.nodes,
      [],
      buildPreservedMap(wsAfterAckCrash!.nodes),
      undefined,
      {
        batchSize: 10,
        maxQueueSize: 20,
      }
    );

    assert.equal(resumedFromLag.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(resumedFromLag.nodes, expectedPaths);

    // Verify semantic relationships built on recovered nodes contain ZERO duplicate relationship IDs/pairs
    const relRes = discoverSemanticRelationships(resumedFromLag.nodes, []);
    const relKeys = new Set(relRes.relationships.map((r) => `${r.sourceId}|${r.targetId}|${r.type}`));
    assert.equal(relKeys.size, relRes.relationships.length, 'Expected zero duplicate relationships');

    // Sub-case C3: Stale-ahead checkpoint (claims 10 processedPaths, but workspace only persisted 6 nodes)
    // Recovery MUST reconcile and requeue the 4 missing files so 0 files are skipped!
    const partialNodes = wsAfterAckCrash!.nodes.slice(0, 6);
    const reconciled = detectInterruptedScan(
      vaultName,
      wsAfterAckCrash!.scanSessions ?? [],
      ckptAfterAckCrash,
      Date.now(),
      partialNodes
    );
    assert.equal(reconciled.checkpoint?.processedCount, 6);
    assert.ok(reconciled.auditEvents.some((e) => e.action === 'SCAN_CHECKPOINT_RECONCILED'));

    const resumedFromAhead = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      reconciled.checkpoint!,
      partialNodes,
      [],
      buildPreservedMap(partialNodes),
      undefined,
      { batchSize: 10, maxQueueSize: 20 }
    );
    assert.equal(resumedFromAhead.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(resumedFromAhead.nodes, expectedPaths);
    storage.restore();
  });

  // --------------------------------------------------------------------------
  // SCENARIO D: PAUSE & RESUME DURING DISCOVERY (LARGE TREE + BOUNDED MEMORY + EACCES)
  // --------------------------------------------------------------------------
  it('Scenario D — Pausable bounded discovery across 1,200 files + 40 nested dirs + inaccessible dir resumes with 100% coverage', async () => {
    const vaultName = 'ScenarioD_LargeVault';
    const expectedPaths = await seedNestedFiles(rootDir, 1200, 40);

    // Also create a real restricted directory on disk that throws EACCES on read
    const blockedDirRel = 'dir_10/restricted_vault';
    await fs.mkdir(path.join(rootDir, 'dir_10', 'restricted_vault'), { recursive: true });
    await fs.writeFile(
      path.join(rootDir, 'dir_10', 'restricted_vault', 'secret.txt'),
      'inaccessible payload',
      'utf8'
    );
    const inaccessibleSet = new Set<string>([blockedDirRel]);

    const BATCH_SIZE = 40;
    const MAX_QUEUE = 120;

    // Pass 1: Pause strictly DURING directory discovery after visiting only 4 directories
    const ctrl1 = createScanExecutionController();
    let dirsVisitedPass1 = 0;
    const handle1 = createRealNodeFsHandle(rootDir, vaultName, '', {
      inaccessibleDirPaths: inaccessibleSet,
      onDirRead: () => {
        dirsVisitedPass1++;
        if (dirsVisitedPass1 >= 4) {
          ctrl1.pause();
        }
      },
    });

    const pass1 = await runIncrementalDirectoryScan(handle1, {
      folderRules: [],
      existingPreservedMap: new Map(),
      controller: ctrl1,
      batchSize: BATCH_SIZE,
      maxQueueSize: MAX_QUEUE,
      onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
        const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
        await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
      },
    });

    assert.equal(pass1.session.state, 'PAUSED');
    assert.ok(pass1.checkpoint, 'Expected durable checkpoint on discovery pause');
    assert.equal(
      pass1.checkpoint!.traversal?.discoveryCompleted,
      false,
      'Discovery must pause BEFORE traversing the entire tree'
    );
    assert.ok(
      (pass1.checkpoint!.traversal?.pendingDirectories.length ?? 0) > 0,
      'Expected remaining unvisited directories persisted in traversal queue'
    );
    assert.ok(
      (pass1.peakQueueLength ?? 0) <= MAX_QUEUE,
      `In-memory queue depth ${pass1.peakQueueLength} exceeded bound ${MAX_QUEUE}`
    );
    assert.ok(
      dirsVisitedPass1 < 20,
      `Expected early pause during discovery, but visited ${dirsVisitedPass1} dirs`
    );

    // Completely reinitialize from durable storage (simulate app restart)
    const ws1 = await loadWorkspaceState(vaultName);
    const ckpt1 = await loadScanCheckpoint(vaultName);
    assert.ok(ws1 && ckpt1, 'Workspace and discovery-pause checkpoint must reload cleanly');

    // Pass 2: Resume from durable traversal state, then pause a SECOND time after committing ~400 files
    const ctrl2 = createScanExecutionController();
    const pass2 = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName, '', { inaccessibleDirPaths: inaccessibleSet }),
      ckpt1!,
      ws1!.nodes,
      [],
      buildPreservedMap(ws1!.nodes),
      undefined,
      {
        controller: ctrl2,
        batchSize: BATCH_SIZE,
        maxQueueSize: MAX_QUEUE,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session, ws1);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
          if (ckpt.processedCount >= 400) {
            ctrl2.pause();
          }
        },
      }
    );

    assert.equal(pass2.session?.state, 'PAUSED');
    assert.ok((pass2.peakQueueLength ?? 0) <= MAX_QUEUE);
    assert.ok(pass2.nodes.length >= 400 && pass2.nodes.length < 1200);

    // Reinitialize from durable storage a second time and finish to completion
    const ws2 = await loadWorkspaceState(vaultName);
    const ckpt2 = await loadScanCheckpoint(vaultName);
    assert.ok(ws2 && ckpt2);

    const pass3 = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName, '', { inaccessibleDirPaths: inaccessibleSet }),
      ckpt2!,
      ws2!.nodes,
      [],
      buildPreservedMap(ws2!.nodes),
      undefined,
      {
        batchSize: BATCH_SIZE,
        maxQueueSize: MAX_QUEUE,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session, ws2);
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      }
    );

    assert.equal(
      pass3.session?.state,
      'PARTIALLY_COMPLETED',
      'Expected PARTIALLY_COMPLETED because inaccessible directory was isolated'
    );
    assert.ok((pass3.peakQueueLength ?? 0) <= MAX_QUEUE);
    const combinedAuditEvents = [
      ...pass1.auditEvents,
      ...(pass2.auditEvents ?? []),
      ...(pass3.auditEvents ?? []),
    ];
    assert.ok(
      combinedAuditEvents.some(
        (e) => e.action === 'DIRECTORY_ACCESS_FAILED' && e.targetId === blockedDirRel
      ),
      'Expected audit event for inaccessible directory across multi-pass scan'
    );
    assertExactCoverageNoDuplicates(pass3.nodes, expectedPaths);
    storage.restore();
  });

  // --------------------------------------------------------------------------
  // SCENARIO E: CANCELLATION DURING DISCOVERY & DURING PROCESSING
  // --------------------------------------------------------------------------
  it('Scenario E — Cancellation during discovery and during processing preserves committed results and keeps workspace consistent', async () => {
    const vaultName = 'ScenarioE_Vault';
    const expectedPaths = await seedNestedFiles(rootDir, 60, 6);

    // Sub-case E1: Cancel during discovery right after batch 1 (10 files) commits
    const ctrlDiscovery = createScanExecutionController();
    let batch1Committed = false;
    const handleE1 = createRealNodeFsHandle(rootDir, vaultName, '', {
      onDirRead: () => {
        if (batch1Committed) {
          ctrlDiscovery.cancel();
        }
      },
    });

    const resE1 = await runIncrementalDirectoryScan(handleE1, {
      folderRules: [],
      existingPreservedMap: new Map(),
      controller: ctrlDiscovery,
      batchSize: 10,
      maxQueueSize: 15,
      onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
        const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session);
        await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        batch1Committed = true;
      },
    });

    assert.equal(resE1.session.state, 'CANCELLED');
    assert.ok(resE1.nodes.length >= 10 && resE1.nodes.length < 60);

    // Finalize cancellation atomically (preserves committed nodes, clears checkpoint)
    await commitScanBatchAtomically({
      workspaceState: makeWorkspaceSnapshot(vaultName, resE1.nodes, resE1.session),
      checkpoint: null,
    });
    const afterCancelE1 = await loadWorkspaceState(vaultName);
    assert.ok(afterCancelE1);
    assert.equal(afterCancelE1!.nodes.length, resE1.nodes.length);
    assert.equal(await loadScanCheckpoint(vaultName), null);

    // Sub-case E2: Cancel during processing of batch 2 (after batch 1 committed cleanly)
    const ctrlProc = createScanExecutionController();
    let fileReadsInE2 = 0;
    const handleE2 = createRealNodeFsHandle(rootDir, vaultName, '', {
      onFileRead: () => {
        fileReadsInE2++;
        if (fileReadsInE2 === 14) {
          ctrlProc.cancel();
        }
      },
    });

    const resE2 = await runIncrementalDirectoryScan(handleE2, {
      folderRules: [],
      existingPreservedMap: new Map(),
      existingNodes: afterCancelE1!.nodes,
      controller: ctrlProc,
      batchSize: 10,
      maxQueueSize: 20,
      onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
        const snapshot = makeWorkspaceSnapshot(vaultName, allNodes ?? [], session, afterCancelE1);
        await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
      },
    });

    assert.equal(resE2.session.state, 'CANCELLED');
    assert.ok(
      resE2.nodes.length >= 10,
      `Committed batch nodes must remain intact on cancel, got ${resE2.nodes.length}`
    );
    await commitScanBatchAtomically({
      workspaceState: makeWorkspaceSnapshot(vaultName, resE2.nodes, resE2.session, afterCancelE1),
      checkpoint: null,
    });

    // Subsequent fresh scan succeeds completely without corruption
    const fullAfterCancel = await rescanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      [],
      buildPreservedMap(resE2.nodes),
      undefined,
      { batchSize: 15, maxQueueSize: 30 }
    );
    assert.equal(fullAfterCancel.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(fullAfterCancel.nodes, expectedPaths);
    storage.restore();
  });

  // --------------------------------------------------------------------------
  // SCENARIO F: HUMAN DATA PRESERVATION ACROSS INTERRUPTION & RESUME
  // --------------------------------------------------------------------------
  it('Scenario F — Classifications, tags, manual links, semantic relationship decisions, verification flags, and locks survive interruption & resume', async () => {
    const vaultName = 'ScenarioF_HumanVault';
    const seededPaths = await seedNestedFiles(rootDir, 22, 5);
    // Add 3 linked/versioned markdown files so discoverSemanticRelationships produces real auto edges
    const linkedSpecs = [
      {
        rel: 'dir_00/sub_00/alpha_spec_v1.md',
        body: '# Alpha Spec v1\nProject: Alpha\nSee also [[alpha_spec_v2]] and [[alpha_overview]].\n',
      },
      {
        rel: 'dir_00/sub_00/alpha_spec_v2.md',
        body: '# Alpha Spec v2\nProject: Alpha\nSupersedes [[alpha_spec_v1]].\n',
      },
      {
        rel: 'dir_00/sub_00/alpha_overview.md',
        body: '# Alpha Overview\nProject: Alpha\nMaster index linking [[alpha_spec_v1]] and [[alpha_spec_v2]].\n',
      },
    ];
    for (const spec of linkedSpecs) {
      const abs = path.join(rootDir, ...spec.rel.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, spec.body, 'utf8');
    }
    const initialPaths = [...seededPaths, ...linkedSpecs.map((s) => s.rel)];

    // 1. Initial full scan
    const initialScan = await rescanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      [],
      new Map(),
      undefined,
      { batchSize: 10, maxQueueSize: 20 }
    );
    assert.equal(initialScan.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(initialScan.nodes, initialPaths);

    // 2. Apply rich human decisions across distinct nodes
    const sortedNodes = [...initialScan.nodes].sort((a, b) =>
      a.relativePath.localeCompare(b.relativePath)
    );
    const lockedTarget = sortedNodes[0];
    const verifiedOnlyTarget = sortedNodes[12];
    const userModifiedTarget = sortedNodes[24];

    const humanEditedNodes: FileNode[] = initialScan.nodes.map((n) => {
      if (n.id === lockedTarget.id) {
        return {
          ...n,
          domainLayer: 'TOOLS_SYSTEMS',
          paraStatus: 'PROJECT',
          gtdState: 'NEXT_ACTION',
          johnnyDecimal: '10.01',
          tags: ['human-locked-tag', 'priority-alpha'],
          verified: true,
          locked: true,
          userModified: true,
          confidence: 1,
          confidenceReason: 'Locked by human architect',
        };
      }
      if (n.id === verifiedOnlyTarget.id) {
        // Specifically test verified=true even when locked=false & userModified=false
        return {
          ...n,
          domainLayer: 'ARCHIVE_BACKUP',
          paraStatus: 'ARCHIVE',
          gtdState: 'DONE',
          tags: ['verified-flag-only'],
          verified: true,
          locked: false,
          userModified: false,
          confidence: 1,
          confidenceReason: 'Verified flag test',
        };
      }
      if (n.id === userModifiedTarget.id) {
        return {
          ...n,
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'RESOURCE',
          gtdState: 'REFERENCE',
          tags: ['user-curated-note'],
          verified: false,
          locked: false,
          userModified: true,
        };
      }
      return n;
    });

    const humanManualLinks: ManualLink[] = [
      {
        id: 'ml-human-1',
        sourceId: lockedTarget.id,
        targetId: userModifiedTarget.id,
        relation: 'belongs-to-project',
        createdAt: Date.now(),
      },
      {
        id: 'ml-human-2',
        sourceId: verifiedOnlyTarget.id,
        targetId: lockedTarget.id,
        relation: 'references',
        createdAt: Date.now(),
      },
    ];

    const initialRels = discoverSemanticRelationships(humanEditedNodes, humanManualLinks).relationships;
    let customizedRels: SemanticRelationship[] = [...initialRels];
    const autoCandidates = customizedRels.filter((r) => r.state !== 'MANUAL');
    assert.ok(
      autoCandidates.length >= 2,
      `Expected at least 2 auto-discovered semantic relationships to test human ACCEPT/REJECT preservation, got ${autoCandidates.length}`
    );
    const acceptedRelId = autoCandidates[0].id;
    const rejectedRelId = autoCandidates[1].id;
    customizedRels = acceptRelationship(customizedRels, acceptedRelId).relationships;
    customizedRels = rejectRelationship(customizedRels, rejectedRelId).relationships;

    const savedHumanWorkspace: WorkspacePersistedState = {
      ...makeWorkspaceSnapshot(vaultName, humanEditedNodes, initialScan.session),
      manualLinks: humanManualLinks,
      relationships: customizedRels,
    };
    await saveWorkspaceState(savedHumanWorkspace);

    // 3. Add 15 new files on disk (40 total) and start a rescan that pauses mid-way
    const extraPaths: string[] = [];
    for (let i = 25; i < 40; i++) {
      const rel = `dir_04/sub_02/new_item_${String(i).padStart(4, '0')}.md`;
      const abs = path.join(rootDir, ...rel.split('/'));
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, `# New file ${i}\nProject: Alpha-${i % 4}\n`, 'utf8');
      extraPaths.push(rel);
    }
    const all40Paths = [...initialPaths, ...extraPaths];

    const preRescanWs = (await loadWorkspaceState(vaultName))!;
    const ctrl = createScanExecutionController();
    const pausedRescan: ScanResult = await rescanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      [],
      buildPreservedMap(preRescanWs.nodes),
      undefined,
      {
        controller: ctrl,
        existingNodes: preRescanWs.nodes,
        batchSize: 8,
        maxQueueSize: 16,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(
            vaultName,
            allNodes ?? [],
            session,
            preRescanWs
          );
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
          if (ckpt.processedCount >= 16) {
            ctrl.pause();
          }
        },
      }
    );

    assert.equal(pausedRescan.session?.state, 'PAUSED');

    // 4. Wipe all in-memory state, reload strictly from durable storage, and resume to completion
    const reloadedMidWs = (await loadWorkspaceState(vaultName))!;
    const reloadedMidCkpt = (await loadScanCheckpoint(vaultName))!;
    assert.ok(reloadedMidWs && reloadedMidCkpt);
    // Manual links MUST still be intact while paused!
    assert.equal(reloadedMidWs.manualLinks.length, 2);

    const resumedFinal = await resumeScanFromDirectoryHandle(
      createRealNodeFsHandle(rootDir, vaultName),
      reloadedMidCkpt,
      reloadedMidWs.nodes,
      [],
      buildPreservedMap(reloadedMidWs.nodes),
      undefined,
      {
        batchSize: 8,
        maxQueueSize: 16,
        onCheckpoint: async (ckpt, _batchNodes, session, allNodes) => {
          const snapshot = makeWorkspaceSnapshot(
            vaultName,
            allNodes ?? [],
            session,
            reloadedMidWs
          );
          await commitScanBatchAtomically({ workspaceState: snapshot, checkpoint: ckpt });
        },
      }
    );

    assert.equal(resumedFinal.session?.state, 'COMPLETED');
    assertExactCoverageNoDuplicates(resumedFinal.nodes, all40Paths);

    // 5. Verify EVERY human decision survived intact!
    const recoveredLocked = resumedFinal.nodes.find((n) => n.id === lockedTarget.id)!;
    assert.equal(recoveredLocked.domainLayer, 'TOOLS_SYSTEMS');
    assert.equal(recoveredLocked.paraStatus, 'PROJECT');
    assert.equal(recoveredLocked.gtdState, 'NEXT_ACTION');
    assert.equal(recoveredLocked.johnnyDecimal, '10.01');
    assert.equal(recoveredLocked.locked, true);
    assert.equal(recoveredLocked.verified, true);
    assert.ok(recoveredLocked.tags.includes('human-locked-tag'));
    assert.ok(recoveredLocked.tags.includes('priority-alpha'));

    const recoveredVerifiedOnly = resumedFinal.nodes.find((n) => n.id === verifiedOnlyTarget.id)!;
    assert.equal(recoveredVerifiedOnly.domainLayer, 'ARCHIVE_BACKUP');
    assert.equal(recoveredVerifiedOnly.paraStatus, 'ARCHIVE');
    assert.equal(recoveredVerifiedOnly.gtdState, 'DONE');
    assert.equal(recoveredVerifiedOnly.verified, true);
    assert.equal(recoveredVerifiedOnly.locked, false);
    assert.ok(recoveredVerifiedOnly.tags.includes('verified-flag-only'));

    const recoveredModified = resumedFinal.nodes.find((n) => n.id === userModifiedTarget.id)!;
    assert.equal(recoveredModified.domainLayer, 'KNOWLEDGE');
    assert.equal(recoveredModified.paraStatus, 'RESOURCE');
    assert.equal(recoveredModified.gtdState, 'REFERENCE');
    assert.equal(recoveredModified.userModified, true);
    assert.ok(recoveredModified.tags.includes('user-curated-note'));

    // Manual links & semantic relationship human decisions survive intact
    const finalRels = discoverSemanticRelationships(resumedFinal.nodes, reloadedMidWs.manualLinks, {
      existingRelationships: reloadedMidWs.relationships,
    }).relationships;
    assert.equal(
      finalRels.filter((r) => r.state === 'MANUAL').length,
      2,
      'Both human manual links must survive interruption and resume'
    );
    const keptAcc = finalRels.find((r) => r.id === acceptedRelId);
    assert.equal(keptAcc?.state, 'ACCEPTED', 'Human ACCEPTED relationship must survive');
    const keptRej = finalRels.find((r) => r.id === rejectedRelId);
    assert.equal(keptRej?.state, 'REJECTED', 'Human REJECTED relationship must survive');
    storage.restore();
  });
});
