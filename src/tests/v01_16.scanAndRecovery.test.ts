import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createScanExecutionController,
  DEFAULT_SCAN_BATCH_SIZE,
  DiscoveredFileEntry,
  FileDiscoveryResult,
  FsHandleLike,
  MAX_SCAN_FILES,
  runManagedScanPipeline,
} from '../engine/processPipeline';
import {
  detectInterruptedScan,
  revalidateDirectoryPermission,
} from '../engine/scanRecovery';
import {
  clearScanCheckpoint,
  loadScanCheckpoint,
  saveScanCheckpoint,
} from '../engine/storage';
import { FileNode, ScanCheckpoint, ScanSession } from '../types/graph';

function makeDiscovery(count: number, rootName = 'MegaVault'): FileDiscoveryResult {
  const exts = ['md', 'pdf', 'psd', 'ts', 'zip'];
  const folders = ['notes', 'assets/raw', 'projects/alpha', 'scripts', 'archive/2025'];
  const entries: DiscoveredFileEntry[] = [];
  for (let i = 0; i < count; i++) {
    const ext = exts[i % exts.length];
    const folder = folders[i % folders.length];
    const name = `file_${String(i).padStart(5, '0')}.${ext}`;
    const rel = `${folder}/${name}`;
    const content = `synthetic content #${i} for ${name}`;
    entries.push({
      rootName,
      relativePath: rel,
      name,
      processingState: 'DISCOVERED',
      getFile: async () =>
        new File([content], name, {
          lastModified: 1700000000000 + i * 1000,
        }),
    });
  }
  return {
    rootName,
    discovered: entries,
    skippedCount: 0,
    capped: false,
  };
}

function installInMemoryLocalStorage(): () => void {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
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
  return () => {
    g.localStorage = prev;
  };
}

describe('V01.16 — Unbounded Persistent Scanning & Recovery', () => {
  it('removes the legacy 2,500-file hard cap and indexes 3,000 files without truncation', async () => {
    assert.equal(MAX_SCAN_FILES, Number.POSITIVE_INFINITY);
    const discovery = makeDiscovery(3000, 'ScaleVault3000');
    const checkpoints: ScanCheckpoint[] = [];

    const result = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
      batchSize: 500,
      onCheckpoint: (ckpt) => {
        checkpoints.push(ckpt);
      },
    });

    assert.equal(result.capped, false);
    assert.equal(result.nodes.length, 3000);
    assert.equal(result.session.state, 'COMPLETED');
    assert.equal(result.session.discoveredCount, 3000);
    assert.equal(result.session.processedCount, 3000);
    assert.ok(checkpoints.length >= 6, `Expected >= 6 batch checkpoints, got ${checkpoints.length}`);
  });

  it('supports pause at checkpoint and duplicate-safe resume to completion', async () => {
    const discovery = makeDiscovery(650, 'PauseResumeVault');
    const controller = createScanExecutionController();
    let lastCheckpoint: ScanCheckpoint | null = null;

    const firstPass = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
      batchSize: 100,
      controller,
      onCheckpoint: (ckpt) => {
        lastCheckpoint = ckpt;
        if (ckpt.processedCount >= 200) {
          controller.pause();
        }
      },
    });

    assert.equal(firstPass.session.state, 'PAUSED');
    assert.ok(firstPass.checkpoint, 'Expected a persisted checkpoint when paused');
    assert.ok(
      firstPass.nodes.length >= 200 && firstPass.nodes.length < 650,
      `Expected partial node count between 200 and 649, got ${firstPass.nodes.length}`
    );

    const resumed = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: new Map(),
      existingNodes: firstPass.nodes,
      resumeCheckpoint: firstPass.checkpoint ?? lastCheckpoint ?? undefined,
      batchSize: 150,
    });

    assert.equal(resumed.session.state, 'COMPLETED');
    assert.equal(resumed.nodes.length, 650);

    // Guarantee zero duplicate paths or IDs after resume
    const uniquePaths = new Set(resumed.nodes.map((n) => n.relativePath.toLowerCase()));
    assert.equal(uniquePaths.size, 650);
  });

  it('recovers simulated mid-scan reload (RUNNING -> INTERRUPTED -> RESUMABLE) and persists checkpoints', async () => {
    const restoreLs = installInMemoryLocalStorage();
    try {
      const simulatedRunningSession: ScanSession = {
        id: 'scan-crash-1',
        workspaceName: 'CrashVault',
        state: 'RUNNING',
        startedAt: Date.now() - 20_000,
        discoveredCount: 1200,
        processedCount: 400,
        failedCount: 0,
        skippedCount: 12,
        capped: false,
        resumeCursor: 'batch:400',
      };

      const ckpt: ScanCheckpoint = {
        id: 'ckpt-scan-crash-1',
        sessionId: 'scan-crash-1',
        workspaceName: 'CrashVault',
        state: 'RUNNING',
        startedAt: simulatedRunningSession.startedAt,
        updatedAt: Date.now() - 5_000,
        discoveredCount: 1200,
        processedCount: 400,
        failedCount: 0,
        skippedCount: 12,
        processedPaths: ['notes/a.md', 'notes/b.md'],
        failedPaths: [],
        pendingPaths: ['notes/c.md'],
        resumeCursor: 'batch:400',
      };

      await saveScanCheckpoint(ckpt);
      const loadedCkpt = await loadScanCheckpoint('CrashVault');
      assert.ok(loadedCkpt);
      assert.equal(loadedCkpt?.processedCount, 400);

      const recovery = detectInterruptedScan('CrashVault', [simulatedRunningSession], loadedCkpt);
      assert.equal(recovery.hasRecoverableScan, true);
      assert.equal(recovery.recoveredSession?.state, 'RESUMABLE');
      assert.equal(recovery.checkpoint?.state, 'RESUMABLE');
      assert.ok(
        recovery.auditEvents.some((e) => e.toState === 'INTERRUPTED') &&
          recovery.auditEvents.some((e) => e.toState === 'RESUMABLE'),
        'Expected audit trail to record RUNNING -> INTERRUPTED -> RESUMABLE'
      );

      await clearScanCheckpoint('CrashVault');
      const afterClear = await loadScanCheckpoint('CrashVault');
      assert.equal(afterClear, null);
    } finally {
      restoreLs();
    }
  });

  it('isolates per-file failures (PARTIALLY_COMPLETED) and preserves locked human edits on rescan', async () => {
    const discovery: FileDiscoveryResult = {
      rootName: 'PartialVault',
      skippedCount: 0,
      capped: false,
      discovered: [
        {
          rootName: 'PartialVault',
          relativePath: 'docs/keep.md',
          name: 'keep.md',
          processingState: 'DISCOVERED',
          getFile: async () => new File(['hello world'], 'keep.md', { lastModified: 1700000000000 }),
        },
        {
          rootName: 'PartialVault',
          relativePath: 'docs/broken.bin',
          name: 'broken.bin',
          processingState: 'DISCOVERED',
          getFile: async () => {
            throw new Error('EACCES: unreadable file');
          },
        },
        {
          rootName: 'PartialVault',
          relativePath: 'docs/second.md',
          name: 'second.md',
          processingState: 'DISCOVERED',
          getFile: async () => new File(['second doc'], 'second.md', { lastModified: 1700000001000 }),
        },
      ],
    };

    const lockedHumanNode: FileNode = {
      id: 'docs/keep.md',
      name: 'keep.md',
      relativePath: 'docs/keep.md',
      folderPath: 'docs',
      rootName: 'PartialVault',
      ext: '.md',
      sizeBytes: 11,
      lastModified: 1700000000000,
      domainLayer: 'TOOLS_SYSTEMS',
      paraStatus: 'PROJECT',
      johnnyDecimal: null,
      suggestedJd: '',
      gtdState: 'NEXT_ACTION',
      tags: ['custom-human-tag'],
      wikilinks: [],
      confidence: 1,
      confidenceReason: 'human locked',
      verified: true,
      locked: true,
      userModified: true,
    };

    const preservedMap = new Map<string, FileNode>([
      ['PartialVault::docs/keep.md', lockedHumanNode],
    ]);

    const res = await runManagedScanPipeline(discovery, {
      folderRules: [],
      existingPreservedMap: preservedMap,
      batchSize: DEFAULT_SCAN_BATCH_SIZE,
    });

    assert.equal(res.session.state, 'PARTIALLY_COMPLETED');
    assert.equal(res.session.failedCount, 1);
    assert.equal(res.nodes.length, 2);

    const kept = res.nodes.find((n) => n.relativePath === 'docs/keep.md');
    assert.ok(kept);
    assert.equal(kept?.domainLayer, 'TOOLS_SYSTEMS');
    assert.equal(kept?.paraStatus, 'PROJECT');
    assert.equal(kept?.locked, true);
    assert.ok(kept?.tags.includes('custom-human-tag'));
  });

  it('honestly revalidates directory handle permissions across granted, prompt, denied, and missing handles', async () => {
    assert.equal(await revalidateDirectoryPermission(null, 'read', false), 'unsupported');

    const deniedHandle: FsHandleLike = {
      kind: 'directory',
      name: 'Locked',
      queryPermission: async () => 'denied',
    };
    assert.equal(await revalidateDirectoryPermission(deniedHandle, 'readwrite', true), 'denied');

    let requested = false;
    const promptThenGrantHandle: FsHandleLike = {
      kind: 'directory',
      name: 'Prompted',
      queryPermission: async () => 'prompt',
      requestPermission: async () => {
        requested = true;
        return 'granted';
      },
    };
    assert.equal(await revalidateDirectoryPermission(promptThenGrantHandle, 'read', false), 'prompt');
    assert.equal(requested, false);
    assert.equal(await revalidateDirectoryPermission(promptThenGrantHandle, 'read', true), 'granted');
    assert.equal(requested, true);
  });
});
