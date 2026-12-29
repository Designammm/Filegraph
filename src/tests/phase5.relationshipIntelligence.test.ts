import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildGraphEdges } from '../engine/classifier';
import {
  acceptRelationship,
  detectRelationshipAnomalies,
  discoverSemanticRelationships,
  editRelationshipType,
  projectRelationshipsToGraphEdges,
  rejectRelationship,
  remapSemanticRelationships,
} from '../engine/relationshipEngine';
import { serializeWorkspaceForExport } from '../engine/migrations';
import { hydrateStateDefaults, parseImportedWorkspaceJson } from '../engine/storage';
import { FileNode, ManualLink, SemanticRelationship } from '../types/graph';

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
    domainLayer: overrides.domainLayer ?? 'FILES_ASSETS',
    paraStatus: overrides.paraStatus ?? 'PROJECT',
    johnnyDecimal: overrides.johnnyDecimal ?? null,
    suggestedJd: overrides.suggestedJd ?? '10.01',
    gtdState: overrides.gtdState ?? 'NEXT_ACTION',
    tags: overrides.tags ?? [],
    wikilinks: overrides.wikilinks ?? [],
    projectRef: overrides.projectRef,
    excerpt: overrides.excerpt,
    confidence: overrides.confidence ?? 0.85,
    confidenceReason: overrides.confidenceReason ?? 'Test fixture',
    locked: overrides.locked ?? false,
    fingerprint: overrides.fingerprint,
    facts: overrides.facts,
  };
}

describe('Phase 5 — Explainable Semantic Relationship Discovery & Deduplication', () => {
  it('discovers typed relationships (REFERENCES, VERSION_OF, DERIVED_FROM, DUPLICATE_OF, SAME_PROJECT, CONTAINS, DEPENDS_ON, PART_OF)', () => {
    const readme = makeNode({
      id: '10.01_Solaris/README.md',
      name: 'README.md',
      domainLayer: 'KNOWLEDGE',
      johnnyDecimal: '10.01',
      projectRef: 'Solaris',
      wikilinks: ['Solaris_Hero_v2.psd'],
      facts: [
        {
          id: 'fact-wl-1',
          fileId: '10.01_Solaris/README.md',
          kind: 'wikilink',
          key: 'target',
          value: 'Solaris_Hero_v2.psd',
          source: 'EXPLICIT_CONTENT',
          extractedAt: 1710000000000,
        },
      ],
    });
    const heroV1 = makeNode({
      id: '10.01_Solaris/Solaris_Hero_v1.psd',
      name: 'Solaris_Hero_v1.psd',
      johnnyDecimal: '10.01',
      projectRef: 'Solaris',
      fingerprint: 'fp_hero_v1_11111',
    });
    const heroV2 = makeNode({
      id: '10.01_Solaris/Solaris_Hero_v2.psd',
      name: 'Solaris_Hero_v2.psd',
      johnnyDecimal: '10.01',
      projectRef: 'Solaris',
      fingerprint: 'fp_hero_v2_22222',
    });
    const heroExport = makeNode({
      id: '10.01_Solaris/Solaris_Hero.png',
      name: 'Solaris_Hero.png',
      johnnyDecimal: '10.01',
      fingerprint: 'fp_export_33333',
    });
    const heroDup = makeNode({
      id: 'Backup/Solaris_Hero_copy.png',
      name: 'Solaris_Hero_copy.png',
      paraStatus: 'ARCHIVE',
      domainLayer: 'ARCHIVE_BACKUP',
      fingerprint: 'fp_export_33333',
      facts: [
        {
          id: 'fact-fp-dup',
          fileId: 'Backup/Solaris_Hero_copy.png',
          kind: 'fingerprint',
          key: 'content_fingerprint',
          value: 'fp_export_33333',
          source: 'FILE_METADATA',
          extractedAt: 1710000000000,
        },
      ],
    });
    const workflow = makeNode({
      id: 'Tools/export_pipeline.json',
      name: 'export_pipeline.json',
      domainLayer: 'TOOLS_SYSTEMS',
      paraStatus: 'AREA',
      excerpt: '{"input": "Solaris_Hero_v2.psd", "format": "png"}',
    });

    const manualLinks: ManualLink[] = [
      {
        id: 'ml-1',
        sourceId: workflow.id,
        targetId: readme.id,
        relation: 'belongs-to-project',
        createdAt: 1710000000000,
      },
    ];

    const nodes = [readme, heroV1, heroV2, heroExport, heroDup, workflow];
    const discovered = discoverSemanticRelationships(nodes, manualLinks);
    const rels = discovered.relationships;

    // 1. Explicit wikilink -> REFERENCES with factId provenance
    const refRel = rels.find(
      (r) => r.type === 'REFERENCES' && r.sourceId === readme.id && r.targetId === heroV2.id
    );
    assert.ok(refRel);
    assert.equal(refRel.state, 'ACCEPTED');
    assert.equal(refRel.evidence[0].factId, 'fact-wl-1');

    // 2. Version siblings -> VERSION_OF
    const verRel = rels.find(
      (r) =>
        r.type === 'VERSION_OF' &&
        ((r.sourceId === heroV1.id && r.targetId === heroV2.id) ||
          (r.sourceId === heroV2.id && r.targetId === heroV1.id))
    );
    assert.ok(verRel);

    // 3. Master PSD -> PNG deliverable -> DERIVED_FROM
    const derivedRel = rels.find((r) => r.type === 'DERIVED_FROM' && r.sourceId === heroExport.id);
    assert.ok(derivedRel);

    // 4. Identical fingerprint -> DUPLICATE_OF flagged NEEDS_REVIEW for safety
    const dupRel = rels.find((r) => r.type === 'DUPLICATE_OF');
    assert.ok(dupRel);
    assert.equal(dupRel.state, 'NEEDS_REVIEW');
    assert.equal(dupRel.evidence[0].factId, 'fact-fp-dup');

    // 5. Shared projectRef + Johnny Decimal -> deduplicated SAME_PROJECT with merged evidence
    const sameProj = rels.find(
      (r) =>
        r.type === 'SAME_PROJECT' &&
        ((r.sourceId === readme.id && r.targetId === heroV1.id) ||
          (r.sourceId === heroV1.id && r.targetId === readme.id))
    );
    assert.ok(sameProj);
    assert.ok(sameProj.evidence.length >= 2);
    assert.ok(sameProj.confidence > 0.9);

    // 6. Folder README -> CONTAINS
    assert.ok(rels.some((r) => r.type === 'CONTAINS' && r.sourceId === readme.id));

    // 7. JSON workflow mentioning PSD -> DEPENDS_ON
    assert.ok(
      rels.some((r) => r.type === 'DEPENDS_ON' && r.sourceId === workflow.id && r.targetId === heroV2.id)
    );

    // 8. Manual link -> PART_OF with state='MANUAL' and locked=true
    const manualRel = rels.find((r) => r.manualLinkId === 'ml-1');
    assert.ok(manualRel);
    assert.equal(manualRel.type, 'PART_OF');
    assert.equal(manualRel.state, 'MANUAL');
    assert.equal(manualRel.locked, true);
  });

  it('detects contradictory directional cycles and weak single-tag signals', () => {
    const cycleA: SemanticRelationship = {
      id: 'rel-cyc-a',
      sourceId: 'a.png',
      targetId: 'b.psd',
      type: 'DERIVED_FROM',
      state: 'PROPOSED',
      confidence: 0.8,
      evidence: [{ source: 'FILE_METADATA', summary: 'Stem match', weight: 0.8 }],
      createdBy: 'SYSTEM',
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };
    const cycleB: SemanticRelationship = {
      id: 'rel-cyc-b',
      sourceId: 'b.psd',
      targetId: 'a.png',
      type: 'DERIVED_FROM',
      state: 'PROPOSED',
      confidence: 0.8,
      evidence: [{ source: 'FILE_METADATA', summary: 'Reverse stem match', weight: 0.8 }],
      createdBy: 'SYSTEM',
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };
    const weakRel: SemanticRelationship = {
      id: 'rel-weak-1',
      sourceId: 'x.md',
      targetId: 'y.md',
      type: 'RELATED_TO',
      state: 'PROPOSED',
      confidence: 0.48,
      evidence: [{ source: 'RELATIONSHIP_SIGNAL', summary: 'Single loose tag', weight: 0.48 }],
      createdBy: 'SYSTEM',
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };

    const anomalies = detectRelationshipAnomalies([cycleA, cycleB, weakRel]);
    assert.ok(anomalies.some((a) => a.kind === 'CONTRADICTION'));
    assert.ok(anomalies.some((a) => a.kind === 'WEAK_SIGNAL' && a.relationshipId === 'rel-weak-1'));
    assert.equal(cycleA.state, 'NEEDS_REVIEW');
    assert.equal(weakRel.state, 'NEEDS_REVIEW');
  });
});

describe('Phase 5 — Human Review Governance, Edge Enrichment & Persistence', () => {
  it('supports accept, reject, edit type, move/rename remapping, and suppresses rejected edges permanently', () => {
    const nodeA = makeNode({
      id: 'Notes/alpha.md',
      name: 'alpha.md',
      domainLayer: 'KNOWLEDGE',
      paraStatus: 'RESOURCE',
      tags: ['design-system', 'braun'],
    });
    const nodeB = makeNode({
      id: 'Assets/beta.png',
      name: 'beta.png',
      domainLayer: 'FILES_ASSETS',
      paraStatus: 'PROJECT',
      tags: ['design-system', 'braun'],
    });

    const initial = discoverSemanticRelationships([nodeA, nodeB], []);
    assert.ok(initial.relationships.length >= 1);
    const targetRel = initial.relationships[0];

    // 1. Accept relationship -> locked ACCEPTED + audit event
    const accepted = acceptRelationship(initial.relationships, targetRel.id);
    assert.equal(accepted.relationships[0].state, 'ACCEPTED');
    assert.equal(accepted.relationships[0].locked, true);
    assert.equal(accepted.auditEvent?.category, 'RELATIONSHIP');

    // 2. Edit semantic type -> locked + audit event
    const edited = editRelationshipType(accepted.relationships, targetRel.id, 'REFERENCES');
    assert.equal(edited.relationships[0].type, 'REFERENCES');
    assert.equal(edited.auditEvent?.action, 'RELATIONSHIP_TYPE_EDITED');

    // 3. Reject original relationship -> suppressed in buildGraphEdges AND never resurrected on re-discovery!
    const rejected = rejectRelationship(initial.relationships, targetRel.id);
    assert.equal(rejected.relationships[0].state, 'REJECTED');
    assert.equal(rejected.relationships[0].locked, true);

    const rediscovered = discoverSemanticRelationships([nodeA, nodeB], [], {
      existingRelationships: rejected.relationships,
    });
    const persistedRejected = rediscovered.relationships.find((r) => r.id === targetRel.id);
    assert.equal(persistedRejected?.state, 'REJECTED');

    // Graph projection & buildGraphEdges both suppress the REJECTED relationship
    const projectedEdges = projectRelationshipsToGraphEdges(rediscovered.relationships);
    assert.equal(projectedEdges.length, 0);

    const graphEdges = buildGraphEdges([nodeA, nodeB], [], true, rediscovered.relationships);
    assert.equal(graphEdges.length, 0);

    // Without rejection, buildGraphEdges emits enriched semantic metadata
    const activeEdges = buildGraphEdges([nodeA, nodeB], [], true, accepted.relationships);
    assert.equal(activeEdges.length, 1);
    assert.ok(activeEdges[0].relationshipId);
    assert.ok(activeEdges[0].semanticType);
    assert.equal(activeEdges[0].state, 'ACCEPTED');
    assert.ok((activeEdges[0].evidence?.length ?? 0) >= 1);

    // 4. Move/rename remapping preserves relationships cleanly
    const remapped = remapSemanticRelationships(
      rejected.relationships,
      { 'Notes/alpha.md': 'Archive/alpha_moved.md' },
      new Set(['Archive/alpha_moved.md', 'Assets/beta.png'])
    );
    assert.equal(remapped.length, 1);
    assert.ok(
      remapped[0].sourceId === 'Archive/alpha_moved.md' ||
        remapped[0].targetId === 'Archive/alpha_moved.md'
    );
    assert.equal(remapped[0].state, 'REJECTED');
  });

  it('sanitizes and preserves SemanticRelationships across JSON export/import round-trips', () => {
    const nodeA = makeNode({ id: 'a.md', name: 'a.md' });
    const nodeB = makeNode({ id: 'b.md', name: 'b.md' });
    const dirtyRel: SemanticRelationship = {
      id: 'rel:references:12345678',
      sourceId: 'a.md',
      targetId: 'b.md',
      type: 'REFERENCES',
      state: 'ACCEPTED',
      confidence: 0.95,
      evidence: [
        {
          source: 'EXPLICIT_CONTENT',
          summary: 'Clean\x00Evidence\x1bSummary',
          weight: 0.95,
        },
      ],
      createdBy: 'HUMAN',
      locked: true,
      createdAt: 1710000000000,
      updatedAt: 1710000000000,
    };

    const persisted = hydrateStateDefaults({
      workspaceName: 'Studio',
      nodes: [nodeA, nodeB],
      relationships: [dirtyRel],
    });
    const exported = JSON.stringify(serializeWorkspaceForExport(persisted));
    const reimported = parseImportedWorkspaceJson(exported);

    assert.equal(reimported.relationships?.length, 1);
    assert.equal(reimported.relationships?.[0].type, 'REFERENCES');
    assert.equal(reimported.relationships?.[0].evidence[0].summary, 'CleanEvidenceSummary');
  });
});
