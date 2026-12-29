import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildGraphEdges,
  classifyRawFile,
} from '../engine/classifier';
import {
  deriveInitialProcessingState,
  deriveStableAssetId,
  migrateWorkspaceState,
  serializeWorkspaceForExport,
  validateRawWorkspacePayload,
} from '../engine/migrations';
import {
  makeNodeKey,
  scanFromFileList,
  SIDECAR_FILENAME,
} from '../engine/scanner';
import {
  DEFAULT_OLLAMA_CONFIG,
  deleteVault,
  isSafeLoopbackOllamaUrl,
  listSavedVaults,
  loadMigrationRecoverySnapshot,
  loadWorkspaceState,
  parseImportedWorkspaceJson,
  resetStorageMigrationLatchForTests,
  restoreMigrationRecoverySnapshot,
  saveWorkspaceState,
} from '../engine/storage';
import {
  FileNode,
  FolderRule,
  ManualLink,
  WORKSPACE_SCHEMA_VERSION,
  WorkspacePersistedState,
} from '../types/graph';

// ============================================================================
// ISOLATED LOCALSTORAGE SHIM FOR NODE TEST ENVIRONMENT
// ============================================================================

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

const memoryStorage = new MemoryStorage();
Object.defineProperty(globalThis, 'localStorage', {
  value: memoryStorage,
  configurable: true,
  writable: true,
});

function makeLegacyV1Node(overrides: Partial<FileNode> = {}): FileNode {
  return {
    id: '01_Projects/Brand_Guide.md',
    name: 'Brand_Guide.md',
    ext: '.md',
    relativePath: '01_Projects/Brand_Guide.md',
    folderPath: '01_Projects',
    rootName: 'Studio_Alpha',
    sizeBytes: 2048,
    lastModified: 1730000000000,
    domainLayer: 'KNOWLEDGE',
    paraStatus: 'PROJECT',
    johnnyDecimal: '11.01',
    suggestedJd: '11.01',
    gtdState: 'NEXT_ACTION',
    tags: ['branding', 'یادداشت-فارسی'],
    wikilinks: ['Logo_Master'],
    projectRef: 'alpha-rebrand',
    excerpt: 'Brand typography and grid rules.',
    confidence: 0.92,
    confidenceReason: 'Verified by user Q&A',
    locked: true,
    userModified: true,
    fingerprint: 'abcd1234ef567890',
    pinned: true,
    fx: 120,
    fy: -45,
    ...overrides,
  };
}

function makeLegacyV1Workspace(name = 'Studio_Alpha'): Record<string, unknown> {
  const lockedNode = makeLegacyV1Node({ rootName: name });
  const uncertainNode = makeLegacyV1Node({
    id: 'Inbox/untitled_draft.psd',
    name: 'untitled_draft.psd',
    ext: '.psd',
    relativePath: 'Inbox/untitled_draft.psd',
    folderPath: 'Inbox',
    rootName: name,
    domainLayer: 'FILES_ASSETS',
    paraStatus: 'RESOURCE',
    johnnyDecimal: null,
    suggestedJd: '31.02',
    damMeta: {
      assetRole: 'Master Source',
      brandContext: 'Alpha',
      sizeBytes: 15_000_000,
    },
    gtdState: 'INBOX_CLARIFY',
    tags: ['master-file'],
    wikilinks: [],
    confidence: 0.42,
    confidenceReason: 'Generic filename in Inbox',
    locked: false,
    userModified: false,
    fingerprint: undefined,
    pinned: false,
    fx: undefined,
    fy: undefined,
  });

  const manualLinks: ManualLink[] = [
    {
      id: 'ml-1',
      sourceId: lockedNode.id,
      targetId: uncertainNode.id,
      relation: 'belongs-to-project',
      createdAt: 1730000001000,
    },
  ];

  const folderRules: FolderRule[] = [
    {
      id: 'rule-1',
      folderPath: '01_Projects',
      extPattern: 'markdown',
      domainLayer: 'TASKS_PROJECTS',
      paraStatus: 'PROJECT',
      gtdState: 'NEXT_ACTION',
      tags: ['work-project'],
      createdAt: 1730000002000,
    },
  ];

  return {
    version: 1,
    workspaceName: name,
    nodes: [lockedNode, uncertainNode],
    manualLinks,
    folderRules,
    globalTags: ['branding', 'master-file', 'custom-legacy-tag'],
    theme: 'crt80',
    ollama: {
      enabled: false,
      endpoint: 'http://127.0.0.1:11434/api/generate',
      model: 'qwen3.5:9b',
    },
    updatedAt: 1730000005000,
    // Unknown future/legacy field that must never be silently discarded
    customStudioMeta: { team: 'industrial-design', rev: 4 },
  };
}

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

beforeEach(() => {
  memoryStorage.clear();
  resetStorageMigrationLatchForTests();
});

// ============================================================================
// 1. SCHEMA MIGRATION, COMPATIBILITY & UNKNOWN FIELD PRESERVATION
// ============================================================================

describe('Phase 1 — Versioned Workspace Migration (v1 -> v2)', () => {
  it('validates payloads and rejects malformed structures safely', () => {
    assert.equal(validateRawWorkspacePayload(null).valid, false);
    assert.equal(validateRawWorkspacePayload([]).valid, false);
    assert.equal(validateRawWorkspacePayload({ workspaceName: 'Bad' }).valid, false);
    assert.equal(
      validateRawWorkspacePayload({ nodes: [], manualLinks: 'not-an-array' }).valid,
      false
    );
    assert.throws(() => migrateWorkspaceState({ version: 1, workspaceName: 'Corrupt' }));
  });

  it('migrates legacy v1 workspaces to v2 without losing any human decisions or unknown fields', () => {
    const legacy = makeLegacyV1Workspace('Studio_Alpha');
    const result = migrateWorkspaceState(legacy, { now: 1740000000000 });

    assert.equal(result.migrated, true);
    assert.equal(result.fromVersion, 1);
    assert.equal(result.toVersion, WORKSPACE_SCHEMA_VERSION);
    assert.equal(result.state.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(result.state.schemaVersion, WORKSPACE_SCHEMA_VERSION);
    assert.equal(result.state.workspaceState, 'READY');

    // Legacy user data preserved verbatim
    assert.equal(result.state.nodes.length, 2);
    const locked = result.state.nodes[0];
    const uncertain = result.state.nodes[1];

    assert.equal(locked.domainLayer, 'KNOWLEDGE');
    assert.equal(locked.paraStatus, 'PROJECT');
    assert.equal(locked.gtdState, 'NEXT_ACTION');
    assert.equal(locked.johnnyDecimal, '11.01');
    assert.equal(locked.locked, true);
    assert.equal(locked.pinned, true);
    assert.equal(locked.fx, 120);
    assert.equal(locked.fy, -45);
    assert.deepEqual(locked.tags, ['branding', 'یادداشت-فارسی']);

    // Additive Phase 1 fields enriched cleanly
    assert.equal(locked.assetId, 'fp:abcd1234ef567890');
    assert.equal(locked.verified, true);
    assert.equal(locked.processingState, 'VERIFIED');

    assert.equal(uncertain.assetId, 'path:Studio_Alpha:Inbox/untitled_draft.psd');
    assert.equal(uncertain.verified, false);
    assert.equal(uncertain.processingState, 'NEEDS_REVIEW');
    assert.equal(uncertain.damMeta?.assetRole, 'Master Source');

    // Manual links, folder rules, theme, unknown fields & migration audit event preserved
    assert.equal(result.state.manualLinks.length, 1);
    assert.equal(result.state.folderRules.length, 1);
    assert.equal(result.state.theme, 'crt80');
    assert.deepEqual(result.state.preservedUnknownFields, {
      customStudioMeta: { team: 'industrial-design', rev: 4 },
    });
    assert.equal(result.state.auditLog?.length, 1);
    assert.equal(result.state.auditLog?.[0].category, 'MIGRATION');
    assert.equal(result.state.auditLog?.[0].fromState, 'v1');
    assert.equal(result.state.auditLog?.[0].toState, 'v2');
  });

  it('is idempotent on already-migrated v2 workspaces and preserves unknown fields across export/import round-trips', () => {
    const legacy = makeLegacyV1Workspace('RoundTrip_Vault');
    const first = migrateWorkspaceState(legacy, { now: 1740000000000 });
    const second = migrateWorkspaceState(first.state, { now: 1740000009999 });

    assert.equal(second.migrated, false);
    assert.equal(second.state.auditLog?.length, 1); // No duplicate migration audit events

    // Export -> Import round-trip preserves unknown fields and ignores prototype pollution keys
    const exportedObj = serializeWorkspaceForExport(first.state);
    assert.deepEqual(exportedObj.customStudioMeta, { team: 'industrial-design', rev: 4 });
    const jsonText = JSON.stringify({
      ...exportedObj,
      __proto__: { polluted: true },
    });
    const reimported = parseImportedWorkspaceJson(jsonText);
    assert.deepEqual(reimported.preservedUnknownFields, {
      customStudioMeta: { team: 'industrial-design', rev: 4 },
    });
    assert.equal(({} as Record<string, unknown>).polluted, undefined);
  });

  it('derives stable asset IDs and initial processing states accurately', () => {
    assert.equal(
      deriveStableAssetId({
        id: 'a.md',
        relativePath: 'a.md',
        rootName: 'Vault',
        assetId: 'custom-uuid-1',
        fingerprint: '1234',
      }),
      'custom-uuid-1'
    );
    assert.equal(
      deriveInitialProcessingState({ locked: false, verified: false, confidence: 0.8 }),
      'CLASSIFIED'
    );
    assert.equal(
      deriveInitialProcessingState({ locked: false, verified: true, confidence: 0.4 }),
      'VERIFIED'
    );
  });
});

// ============================================================================
// 2. MULTI-VAULT ISOLATION, RECOVERY SNAPSHOTS & ROLLBACK
// ============================================================================

describe('Phase 1 — Multi-Vault Persistence & Migration Recovery Rollback', () => {
  it('isolates multiple vaults cleanly in storage and preserves unaffected vaults on delete', async () => {
    const vaultA = migrateWorkspaceState(makeLegacyV1Workspace('Vault_Alpha')).state;
    const vaultB = migrateWorkspaceState(makeLegacyV1Workspace('Vault_Beta')).state;
    vaultB.nodes = [makeLegacyV1Node({ id: 'beta.md', relativePath: 'beta.md', rootName: 'Vault_Beta' })];
    vaultB.manualLinks = [];

    await saveWorkspaceState(vaultA);
    await saveWorkspaceState(vaultB);

    const vaults = await listSavedVaults();
    assert.equal(vaults.length, 2);
    assert.deepEqual(
      vaults.map((v) => v.name).sort(),
      ['Vault_Alpha', 'Vault_Beta']
    );

    const loadedA = await loadWorkspaceState('Vault_Alpha');
    const loadedB = await loadWorkspaceState('Vault_Beta');
    assert.equal(loadedA?.nodes.length, 2);
    assert.equal(loadedA?.manualLinks.length, 1);
    assert.equal(loadedB?.nodes.length, 1);
    assert.equal(loadedB?.manualLinks.length, 0);

    await deleteVault('Vault_Alpha');
    const afterDelete = await listSavedVaults();
    assert.deepEqual(
      afterDelete.map((v) => v.name),
      ['Vault_Beta']
    );
    assert.equal(await loadWorkspaceState('Vault_Alpha'), null);
    assert.equal((await loadWorkspaceState('Vault_Beta'))?.nodes[0].id, 'beta.md');
  });

  it('captures a pre-migration recovery snapshot before upgrading stored v1 vault and supports rollback', async () => {
    const legacyV1 = makeLegacyV1Workspace('Legacy_Vault');
    // Plant raw v1 payload directly into storage slot
    memoryStorage.setItem('braun_graph_01_vault_v1::Legacy_Vault', JSON.stringify(legacyV1));
    memoryStorage.setItem(
      'braun_graph_01_registry_v1',
      JSON.stringify([{ name: 'Legacy_Vault', updatedAt: 1730000005000, fileCount: 2 }])
    );
    memoryStorage.setItem('braun_graph_01_active_vault_v1', 'Legacy_Vault');

    // Loading triggers safe migration v1 -> v2 + recovery point capture
    const upgraded = await loadWorkspaceState('Legacy_Vault');
    assert.ok(upgraded);
    assert.equal(upgraded.version, WORKSPACE_SCHEMA_VERSION);
    assert.equal(upgraded.schemaVersion, WORKSPACE_SCHEMA_VERSION);

    // Recovery snapshot must contain original v1 payload
    const snapshot = await loadMigrationRecoverySnapshot('Legacy_Vault');
    assert.ok(snapshot);
    assert.equal(snapshot.fromVersion, 1);
    assert.equal((snapshot.rawPayload as { version: number }).version, 1);

    // Rollback restores original v1 payload into storage
    const rolledBack = await restoreMigrationRecoverySnapshot('Legacy_Vault');
    assert.ok(rolledBack);
    assert.equal(rolledBack.version, 1);
    const storedAfterRollback = JSON.parse(
      memoryStorage.getItem('braun_graph_01_vault_v1::Legacy_Vault') || '{}'
    );
    assert.equal(storedAfterRollback.version, 1);
  });
});

// ============================================================================
// 3. LOCAL-ONLY OLLAMA SECURITY & IMPORT SANITIZATION
// ============================================================================

describe('Phase 1 — Security Boundaries & Import Sanitization', () => {
  it('enforces loopback-only HTTP for Ollama endpoints', () => {
    assert.equal(isSafeLoopbackOllamaUrl('http://127.0.0.1:11434/api/generate'), true);
    assert.equal(isSafeLoopbackOllamaUrl('http://localhost:11434/api/generate'), true);
    assert.equal(isSafeLoopbackOllamaUrl('https://127.0.0.1:11434/api/generate'), false);
    assert.equal(isSafeLoopbackOllamaUrl('http://192.168.1.20:11434/api/generate'), false);
    assert.equal(isSafeLoopbackOllamaUrl('https://evil.example.com/api/generate'), false);
    assert.equal(isSafeLoopbackOllamaUrl('javascript:alert(1)'), false);
  });

  it('forces ollama.enabled=false, resets unsafe URLs, and sanitizes control chars on JSON import', () => {
    const maliciousPayload = {
      ...makeLegacyV1Workspace('Imported_Secure'),
      ollama: {
        enabled: true,
        endpoint: 'http://10.0.0.99:11434/api/generate',
        model: 'qwen3.5:9b\u0000\r\n',
      },
      globalTags: ['ok-tag', 'bad\u0007tag\n', 'x'.repeat(80)],
      relationships: [
        {
          id: 'rel-1',
          sourceId: '01_Projects/Brand_Guide.md',
          targetId: 'Inbox/untitled_draft.psd',
          type: 'REFERENCES',
          state: 'ACCEPTED',
          confidence: 0.88,
          evidence: [{ source: 'EXPLICIT_CONTENT', summary: 'Wikilink match', weight: 0.9 }],
          createdBy: 'SYSTEM',
          createdAt: 1740000000000,
          updatedAt: 1740000000000,
        },
      ],
    };

    const imported = parseImportedWorkspaceJson(JSON.stringify(maliciousPayload));
    assert.equal(imported.ollama.enabled, false);
    assert.equal(imported.ollama.endpoint, DEFAULT_OLLAMA_CONFIG.endpoint);
    assert.equal(imported.ollama.model, 'qwen3.5:9b');
    assert.ok(imported.globalTags.includes('badtag'));
    assert.ok(imported.globalTags.every((t) => t.length <= 48));
    // Phase 1 v2 collections survive import intact
    assert.equal(imported.relationships?.length, 1);
    assert.equal(imported.relationships?.[0].type, 'REFERENCES');
  });
});

// ============================================================================
// 4. RESCAN PRESERVATION, MOVE/RENAME FINGERPRINTING & SIDECAR AUTO-DETECT
// ============================================================================

describe('Phase 1 — Rescan Preservation & Sidecar Detection Regression', () => {
  it('preserves manual edits and Phase 1 fields across move/rename and auto-detects .braun-graph.json', async () => {
    const contentA = '# Architecture Notes\nThis file has stable content for fingerprinting.';
    const firstList = makeFakeFileList([
      { relPath: 'DesignVault/Notes/guide.md', content: contentA },
    ]);

    const firstScan = await scanFromFileList(firstList, [], new Map());
    assert.equal(firstScan.rootName, 'DesignVault');
    assert.equal(firstScan.nodes.length, 1);

    const editedNode: FileNode = {
      ...firstScan.nodes[0],
      domainLayer: 'TASKS_PROJECTS',
      paraStatus: 'PROJECT',
      gtdState: 'NEXT_ACTION',
      johnnyDecimal: '12.04',
      tags: ['verified-tag'],
      locked: true,
      verified: true,
      userModified: true,
      processingState: 'VERIFIED',
      assetId: `fp:${firstScan.nodes[0].fingerprint}`,
      facts: [
        {
          id: 'fact-1',
          fileId: firstScan.nodes[0].id,
          kind: 'content',
          key: 'heading',
          value: 'Architecture Notes',
          source: 'EXPLICIT_CONTENT',
          extractedAt: 1740000000000,
        },
      ],
    };

    const preservedMap = new Map<string, FileNode>([
      [makeNodeKey(editedNode.rootName, editedNode.relativePath), editedNode],
    ]);

    // Move/rename the file + include a root-level .braun-graph.json sidecar
    const sidecarPayload: WorkspacePersistedState = migrateWorkspaceState(
      makeLegacyV1Workspace('DesignVault')
    ).state;

    const secondList = makeFakeFileList([
      { relPath: 'DesignVault/Projects/guide_renamed.md', content: contentA },
      {
        relPath: `DesignVault/${SIDECAR_FILENAME}`,
        content: JSON.stringify(sidecarPayload),
      },
    ]);

    const secondScan = await scanFromFileList(secondList, [], preservedMap);
    // Sidecar is detected and NOT indexed as a graph node
    assert.equal(secondScan.nodes.length, 1);
    assert.ok(secondScan.sidecarBackup);
    assert.equal(secondScan.sidecarBackup?.workspaceName, 'DesignVault');

    // Moved/renamed file preserved all user metadata + Phase 1 facts & emitted idRemap
    const remapped = secondScan.nodes[0];
    assert.equal(remapped.relativePath, 'Projects/guide_renamed.md');
    assert.equal(secondScan.idRemap['Notes/guide.md'], 'Projects/guide_renamed.md');
    assert.equal(remapped.domainLayer, 'TASKS_PROJECTS');
    assert.equal(remapped.paraStatus, 'PROJECT');
    assert.equal(remapped.johnnyDecimal, '12.04');
    assert.equal(remapped.locked, true);
    assert.equal(remapped.verified, true);
    assert.equal(remapped.processingState, 'VERIFIED');
    assert.equal(remapped.facts?.length, 1);
  });
});

// ============================================================================
// 5. CLASSIFIER & EDGE BUILDER REGRESSION BASELINE
// ============================================================================

describe('Phase 1 — Existing Classifier & Graph Edge Compatibility', () => {
  it('keeps DomainLayer, PARA, and GTD orthogonal and preserves manual links without duplicate edges', () => {
    const rule: FolderRule = {
      id: 'r-1',
      folderPath: 'Clients/Braun',
      extPattern: 'markdown',
      domainLayer: 'TASKS_PROJECTS',
      paraStatus: 'PROJECT',
      gtdState: 'NEXT_ACTION',
      tags: ['client-brief'],
      createdAt: 1740000000000,
    };

    const nodeA = classifyRawFile(
      {
        relativePath: 'Clients/Braun/Brief.md',
        rootName: 'Studio',
        sizeBytes: 512,
        lastModified: 1740000000000,
        textContent: '# Brief\nSee [[Hero_Poster]] for assets.',
      },
      [rule]
    );
    const nodeB = classifyRawFile(
      {
        relativePath: 'Clients/Braun/Hero_Poster.psd',
        rootName: 'Studio',
        sizeBytes: 4_000_000,
        lastModified: 1740000000000,
      },
      [rule]
    );

    assert.equal(nodeA.domainLayer, 'TASKS_PROJECTS');
    assert.equal(nodeA.paraStatus, 'PROJECT');
    assert.equal(nodeA.gtdState, 'NEXT_ACTION');
    assert.equal(nodeB.domainLayer, 'FILES_ASSETS');

    const manualLinks: ManualLink[] = [
      {
        id: 'ml-a-b',
        sourceId: nodeA.id,
        targetId: nodeB.id,
        relation: 'belongs-to-project',
        createdAt: 1740000000000,
      },
    ];

    const edges = buildGraphEdges([nodeA, nodeB], manualLinks, true);
    const manualEdges = edges.filter((e) => e.kind === 'manual');
    assert.equal(manualEdges.length, 1);
    assert.equal(manualEdges[0].manualLinkId, 'ml-a-b');
    // Verify unique edge IDs (no duplicates)
    assert.equal(new Set(edges.map((e) => e.id)).size, edges.length);
  });
});
