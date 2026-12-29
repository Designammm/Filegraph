import {
  AuditEvent,
  EdgeKind,
  FileNode,
  GraphEdge,
  ManualLink,
  ManualLinkType,
  RelationshipEvidence,
  RelationshipState,
  SemanticRelationship,
  SemanticRelationshipType,
} from '../types/graph';
import { createAuditEvent, transitionRelationshipState } from './stateMachine';
import { sanitizeShortText } from './storage';

// ============================================================================
// CONSTANTS & SEMANTIC MAPPINGS
// ============================================================================

const SYMMETRIC_TYPES = new Set<SemanticRelationshipType>([
  'SAME_PROJECT',
  'SAME_TOPIC',
  'DUPLICATE_OF',
  'RELATED_TO',
]);

const MASTER_SOURCE_EXTS = new Set([
  '.psd',
  '.psb',
  '.ai',
  '.indd',
  '.idml',
  '.afdesign',
  '.eps',
  '.aep',
  '.prproj',
]);

const DELIVERABLE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
  '.pdf',
  '.mp4',
  '.mov',
]);

const GENERIC_SINGLE_WORD_STEMS = new Set([
  'logo',
  'brand',
  'mockup',
  'poster',
  'render',
  'banner',
  'untitled',
  'draft',
  'index',
  'readme',
  'concept',
  'sketch',
  'new text document',
  'image',
  'photo',
  'scan',
  'final',
  'export',
  'notes',
  'test',
  'temp',
]);

const DUMP_FOLDER_RX = /(^|\/)(00_?inbox|inbox|downloads|desktop|temp|tmp|scratch|misc|unsorted)$/i;
const VERSION_NAME_RX =
  /(?:\[recovered\]|\(\d+\)|[-_\s]+(?:v\d+|versio?n\s*\d+|final|draft|wip|master|copy|bak))(?=\.[^.]+$|$)/i;
const INDEX_NOTE_RX = /^(?:readme|index|moc|overview|home)\.(?:md|txt)$/i;

export const WEAK_RELATIONSHIP_THRESHOLD = 0.62;

export function mapManualLinkToSemanticType(relation: ManualLinkType): SemanticRelationshipType {
  switch (relation) {
    case 'belongs-to-project':
      return 'PART_OF';
    case 'derived-from':
      return 'DERIVED_FROM';
    case 'references':
    default:
      return 'REFERENCES';
  }
}

export function isSymmetricRelationshipType(type: SemanticRelationshipType): boolean {
  return SYMMETRIC_TYPES.has(type);
}

function getBaseStemLocal(filename: string): string {
  const idx = filename.lastIndexOf('.');
  let stem = (idx > 0 ? filename.slice(0, idx) : filename).toLowerCase().trim();
  let prev = '';
  let guard = 0;
  while (stem !== prev && guard < 8) {
    prev = stem;
    guard++;
    stem = stem
      .replace(/\s*\[recovered\]\s*/gi, ' ')
      .replace(/\s*\(\d+\)\s*$/g, '')
      .replace(/[-_\s]+(?:versio?n|versin)\s*\d+$/i, '')
      .replace(/[-_\s]+(v\d+|final|draft|brief|notes|spec|export|master|wip|copy|bak|\d{1,3})$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return stem;
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function makeCanonicalRelationshipKey(
  sourceId: string,
  targetId: string,
  type: SemanticRelationshipType
): string {
  if (isSymmetricRelationshipType(type)) {
    const [a, b] = sourceId < targetId ? [sourceId, targetId] : [targetId, sourceId];
    return `${type}::${a}|${b}`;
  }
  return `${type}::${sourceId}->${targetId}`;
}

export function makeRelationshipId(
  sourceId: string,
  targetId: string,
  type: SemanticRelationshipType
): string {
  const key = makeCanonicalRelationshipKey(sourceId, targetId, type);
  return `rel:${type.toLowerCase()}:${fnv1a32Hex(key)}`;
}

function findFactId(node: FileNode, kind: string, key?: string, value?: string): string | undefined {
  if (!Array.isArray(node.facts)) return undefined;
  const match = node.facts.find(
    (f) =>
      f.kind === kind &&
      (key === undefined || f.key === key) &&
      (value === undefined || f.value.toLowerCase() === value.toLowerCase())
  );
  return match?.id;
}

// ============================================================================
// STAGE 9: EXPLAINABLE SEMANTIC RELATIONSHIP DISCOVERY ENGINE
// ============================================================================

export interface RelationshipDiscoveryOptions {
  includeTagRelationships?: boolean;
  existingRelationships?: SemanticRelationship[];
  now?: number;
}

export interface RelationshipDiscoveryResult {
  relationships: SemanticRelationship[];
  anomalies: Array<{
    relationshipId: string;
    kind: 'WEAK_SIGNAL' | 'CONTRADICTION';
    detail: string;
  }>;
}

/**
 * Discovers typed, explainable, deduplicated SemanticRelationships across workspace files,
 * honoring previously saved human decisions (ACCEPTED, REJECTED, MANUAL, locked) and
 * detecting weak or contradictory links for human review.
 */
export function discoverSemanticRelationships(
  nodes: FileNode[],
  manualLinks: ManualLink[] = [],
  options: RelationshipDiscoveryOptions = {}
): RelationshipDiscoveryResult {
  const includeTagRelationships = options.includeTagRelationships ?? true;
  const existingRelationships = options.existingRelationships ?? [];
  const now = options.now ?? Date.now();

  const nodeById = new Map<string, FileNode>();
  const nodeByNameLower = new Map<string, FileNode>();
  const nodeByBareNameLower = new Map<string, FileNode>();

  for (const n of nodes) {
    if (n.trashed) continue;
    nodeById.set(n.id, n);
    nodeByNameLower.set(n.name.toLowerCase(), n);
    const bare = n.ext ? n.name.slice(0, -n.ext.length).toLowerCase() : n.name.toLowerCase();
    nodeByBareNameLower.set(bare, n);
  }

  // Index existing relationships by canonical key AND unordered pair for preservation
  const existingByKey = new Map<string, SemanticRelationship>();
  const existingManualByLinkId = new Map<string, SemanticRelationship>();
  for (const rel of existingRelationships) {
    const key = makeCanonicalRelationshipKey(rel.sourceId, rel.targetId, rel.type);
    existingByKey.set(key, rel);
    if (rel.manualLinkId) {
      existingManualByLinkId.set(rel.manualLinkId, rel);
    }
  }

  const candidateMap = new Map<string, SemanticRelationship>();

  const upsertCandidate = (params: {
    sourceId: string;
    targetId: string;
    type: SemanticRelationshipType;
    baseConfidence: number;
    defaultState: RelationshipState;
    createdBy: SemanticRelationship['createdBy'];
    evidence: RelationshipEvidence[];
    locked?: boolean;
    manualLinkId?: string;
  }) => {
    const { sourceId, targetId, type } = params;
    if (sourceId === targetId) return;
    if (!nodeById.has(sourceId) || !nodeById.has(targetId)) return;

    const canonicalSource =
      isSymmetricRelationshipType(type) && sourceId > targetId ? targetId : sourceId;
    const canonicalTarget =
      isSymmetricRelationshipType(type) && sourceId > targetId ? sourceId : targetId;
    const key = makeCanonicalRelationshipKey(canonicalSource, canonicalTarget, type);
    const existing = candidateMap.get(key);

    if (existing) {
      // Deduplicate: merge unique evidence summaries & gently boost confidence
      const seenSummaries = new Set(existing.evidence.map((e) => e.summary));
      const newEv = params.evidence.filter((e) => !seenSummaries.has(e.summary));
      if (newEv.length > 0) {
        existing.evidence = [...existing.evidence, ...newEv].slice(0, 8);
        const boost = Math.min(0.12, newEv.reduce((acc, e) => acc + e.weight * 0.08, 0));
        existing.confidence = Number(Math.min(0.99, existing.confidence + boost).toFixed(2));
        if (existing.state === 'NEEDS_REVIEW' && existing.confidence >= WEAK_RELATIONSHIP_THRESHOLD) {
          existing.state = 'PROPOSED';
        }
      }
      if (params.manualLinkId && !existing.manualLinkId) {
        existing.manualLinkId = params.manualLinkId;
      }
      if (params.locked) {
        existing.locked = true;
      }
      return;
    }

    const prior =
      (params.manualLinkId ? existingManualByLinkId.get(params.manualLinkId) : undefined) ??
      existingByKey.get(key);

    let state = params.defaultState;
    let locked = params.locked;
    let createdAt = now;
    let updatedAt = now;

    // Honor prior human review decisions strictly (never resurrect a human REJECTED link!)
    if (prior) {
      createdAt = prior.createdAt;
      if (prior.state === 'REJECTED' || prior.state === 'ACCEPTED' || prior.state === 'MANUAL' || prior.locked) {
        state = prior.state;
        locked = prior.locked ?? (prior.state === 'REJECTED' || prior.state === 'ACCEPTED' || prior.state === 'MANUAL');
        updatedAt = prior.updatedAt;
      }
    }

    candidateMap.set(key, {
      id: prior?.id ?? makeRelationshipId(canonicalSource, canonicalTarget, type),
      sourceId: canonicalSource,
      targetId: canonicalTarget,
      type,
      state,
      confidence: Number(Math.max(0.18, Math.min(1.0, params.baseConfidence)).toFixed(2)),
      evidence: params.evidence.slice(0, 8),
      createdBy: prior?.createdBy ?? params.createdBy,
      locked,
      manualLinkId: params.manualLinkId ?? prior?.manualLinkId,
      createdAt,
      updatedAt,
    });
  };

  // 1. Human Manual Links (highest authority, state='MANUAL', locked=true)
  for (const ml of manualLinks) {
    const semType = mapManualLinkToSemanticType(ml.relation);
    upsertCandidate({
      sourceId: ml.sourceId,
      targetId: ml.targetId,
      type: semType,
      baseConfidence: 1.0,
      defaultState: 'MANUAL',
      createdBy: 'HUMAN',
      locked: true,
      manualLinkId: ml.id,
      evidence: [
        {
          source: 'HUMAN_VERIFIED',
          summary: `Manual user link (${ml.relation})`,
          weight: 1.0,
        },
      ],
    });
  }

  // 2. Exact Content Fingerprint Duplicates -> DUPLICATE_OF (always flagged NEEDS_REVIEW for safety)
  const fpGroups = new Map<string, FileNode[]>();
  for (const n of nodeById.values()) {
    if (n.fingerprint && n.sizeBytes > 0) {
      const list = fpGroups.get(n.fingerprint) ?? [];
      list.push(n);
      fpGroups.set(n.fingerprint, list);
    }
  }
  for (const [fp, group] of fpGroups) {
    if (group.length < 2 || group.length > 24) continue;
    const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
    const canonical = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const dup = sorted[i];
      upsertCandidate({
        sourceId: canonical.id,
        targetId: dup.id,
        type: 'DUPLICATE_OF',
        baseConfidence: 0.98,
        defaultState: 'NEEDS_REVIEW',
        createdBy: 'SYSTEM',
        evidence: [
          {
            factId: findFactId(dup, 'fingerprint', 'content_fingerprint'),
            source: 'FILE_METADATA',
            summary: `Identical 64-bit content fingerprint (${fp.slice(0, 10)}…) and size (${dup.sizeBytes} B)`,
            weight: 0.98,
          },
        ],
      });
    }
  }

  // 3. Explicit Markdown [[wikilinks]] -> REFERENCES
  for (const n of nodeById.values()) {
    for (const wl of n.wikilinks) {
      const clean = wl.toLowerCase().trim();
      const target =
        nodeById.get(wl) ||
        nodeByNameLower.get(clean) ||
        nodeByBareNameLower.get(clean) ||
        Array.from(nodeById.values()).find(
          (c) =>
            c.relativePath.toLowerCase().endsWith(`/${clean}`) ||
            c.relativePath.toLowerCase().endsWith(`/${clean}.md`)
        );
      if (target) {
        upsertCandidate({
          sourceId: n.id,
          targetId: target.id,
          type: 'REFERENCES',
          baseConfidence: 0.95,
          defaultState: 'ACCEPTED',
          createdBy: 'SYSTEM',
          evidence: [
            {
              factId: findFactId(n, 'wikilink', 'target', wl),
              source: 'EXPLICIT_CONTENT',
              summary: `Explicit wikilink [[${wl}]]`,
              weight: 0.95,
            },
          ],
        });
      }
    }
  }

  // 4. Shared Project Stem -> VERSION_OF, DERIVED_FROM, or SAME_PROJECT (Star-Hub topology)
  const stemGroups = new Map<string, FileNode[]>();
  for (const n of nodeById.values()) {
    const stem = getBaseStemLocal(n.name);
    if (stem.length >= 4) {
      const arr = stemGroups.get(stem) ?? [];
      arr.push(n);
      stemGroups.set(stem, arr);
    }
  }

  const masterHubScore = (n: FileNode): number => {
    let score = 0;
    if (!/\[recovered\]/i.test(n.name)) score += 20;
    if (MASTER_SOURCE_EXTS.has(n.ext)) score += 12;
    else if (n.ext === '.md') score += 10;
    else if (n.ext === '.pdf') score += 5;
    return score;
  };

  for (const [stem, group] of stemGroups) {
    if (group.length < 2) continue;
    const isDistinctMultiWord = /[-_\s]/.test(stem) && !GENERIC_SINGLE_WORD_STEMS.has(stem);
    const buckets = new Map<string, FileNode[]>();

    if (isDistinctMultiWord && group.length <= 16) {
      buckets.set('multiword', group);
    } else {
      for (const n of group) {
        if (n.johnnyDecimal) {
          const key = `jd:${n.johnnyDecimal}`;
          const arr = buckets.get(key) ?? [];
          arr.push(n);
          buckets.set(key, arr);
        } else if (n.folderPath && !DUMP_FOLDER_RX.test(n.folderPath)) {
          const key = `dir:${n.folderPath}`;
          const arr = buckets.get(key) ?? [];
          arr.push(n);
          buckets.set(key, arr);
        }
      }
    }

    for (const cluster of buckets.values()) {
      if (cluster.length < 2 || cluster.length > 16) continue;
      const sorted = [...cluster].sort((a, b) => {
        const diff = masterHubScore(b) - masterHubScore(a);
        if (diff !== 0) return diff;
        if (a.name.length !== b.name.length) return a.name.length - b.name.length;
        return a.id.localeCompare(b.id);
      });

      const hub = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        const peer = sorted[i];
        const sameExt = hub.ext === peer.ext;
        const hasVersionCue = VERSION_NAME_RX.test(peer.name) || VERSION_NAME_RX.test(hub.name);
        const isMasterToExport = MASTER_SOURCE_EXTS.has(hub.ext) && DELIVERABLE_EXTS.has(peer.ext);
        const isExportToMaster = DELIVERABLE_EXTS.has(hub.ext) && MASTER_SOURCE_EXTS.has(peer.ext);

        if (sameExt && hasVersionCue) {
          upsertCandidate({
            sourceId: peer.id,
            targetId: hub.id,
            type: 'VERSION_OF',
            baseConfidence: 0.88,
            defaultState: 'ACCEPTED',
            createdBy: 'SYSTEM',
            evidence: [
              {
                factId: findFactId(peer, 'metadata', 'base_stem'),
                source: 'FILE_METADATA',
                summary: `Version sibling sharing stem "${stem}" (${peer.ext})`,
                weight: 0.88,
              },
            ],
          });
        } else if (isMasterToExport) {
          upsertCandidate({
            sourceId: peer.id,
            targetId: hub.id,
            type: 'DERIVED_FROM',
            baseConfidence: 0.86,
            defaultState: 'ACCEPTED',
            createdBy: 'SYSTEM',
            evidence: [
              {
                factId: findFactId(peer, 'metadata', 'base_stem'),
                source: 'FILE_METADATA',
                summary: `Export deliverable (${peer.ext}) derived from master (${hub.ext}) on stem "${stem}"`,
                weight: 0.86,
              },
            ],
          });
        } else if (isExportToMaster) {
          upsertCandidate({
            sourceId: hub.id,
            targetId: peer.id,
            type: 'DERIVED_FROM',
            baseConfidence: 0.86,
            defaultState: 'ACCEPTED',
            createdBy: 'SYSTEM',
            evidence: [
              {
                factId: findFactId(hub, 'metadata', 'base_stem'),
                source: 'FILE_METADATA',
                summary: `Export deliverable (${hub.ext}) derived from master (${peer.ext}) on stem "${stem}"`,
                weight: 0.86,
              },
            ],
          });
        } else {
          upsertCandidate({
            sourceId: hub.id,
            targetId: peer.id,
            type: 'SAME_PROJECT',
            baseConfidence: 0.82,
            defaultState: 'ACCEPTED',
            createdBy: 'SYSTEM',
            evidence: [
              {
                factId: findFactId(peer, 'metadata', 'base_stem'),
                source: 'PATH_HEURISTIC',
                summary: `Shared project stem "${stem}"`,
                weight: 0.82,
              },
            ],
          });
        }
      }
    }
  }

  // 5. Explicit Frontmatter `projectRef` & Shared Johnny Decimal AC.ID -> SAME_PROJECT
  const projectGroups = new Map<string, FileNode[]>();
  const jdGroups = new Map<string, FileNode[]>();
  for (const n of nodeById.values()) {
    if (n.projectRef && n.projectRef.trim()) {
      const key = n.projectRef.trim().toLowerCase();
      const arr = projectGroups.get(key) ?? [];
      arr.push(n);
      projectGroups.set(key, arr);
    }
    if (n.johnnyDecimal) {
      const arr = jdGroups.get(n.johnnyDecimal) ?? [];
      arr.push(n);
      jdGroups.set(n.johnnyDecimal, arr);
    }
  }

  for (const [projKey, group] of projectGroups) {
    if (group.length < 2 || group.length > 32) continue;
    const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
    const hub = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const peer = sorted[i];
      upsertCandidate({
        sourceId: hub.id,
        targetId: peer.id,
        type: 'SAME_PROJECT',
        baseConfidence: 0.9,
        defaultState: 'ACCEPTED',
        createdBy: 'SYSTEM',
        evidence: [
          {
            factId: findFactId(peer, 'frontmatter', 'project'),
            source: 'EXPLICIT_CONTENT',
            summary: `Shared frontmatter project "${hub.projectRef || projKey}"`,
            weight: 0.9,
          },
        ],
      });
    }
  }

  for (const [jd, group] of jdGroups) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => {
      const score = (x: FileNode) =>
        x.domainLayer === 'TASKS_PROJECTS' ? 3 : x.ext === '.md' ? 2 : x.ext === '.psd' ? 1 : 0;
      return score(b) - score(a) || a.id.localeCompare(b.id);
    });
    const hub = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const peer = sorted[i];
      upsertCandidate({
        sourceId: hub.id,
        targetId: peer.id,
        type: 'SAME_PROJECT',
        baseConfidence: 0.88,
        defaultState: 'ACCEPTED',
        createdBy: 'SYSTEM',
        evidence: [
          {
            factId: findFactId(peer, 'structure', 'johnny_decimal') ?? findFactId(peer, 'frontmatter', 'johnny_decimal'),
            source: 'PATH_HEURISTIC',
            summary: `Shared Johnny Decimal code JD ${jd}`,
            weight: 0.88,
          },
        ],
      });
    }
  }

  // 6. Folder Index / README Containment -> CONTAINS (bounded to max 6 children per index)
  const folderBuckets = new Map<string, FileNode[]>();
  for (const n of nodeById.values()) {
    if (!n.folderPath || DUMP_FOLDER_RX.test(n.folderPath)) continue;
    const arr = folderBuckets.get(n.folderPath) ?? [];
    arr.push(n);
    folderBuckets.set(n.folderPath, arr);
  }
  for (const [folder, files] of folderBuckets) {
    const indexNote = files.find((f) => INDEX_NOTE_RX.test(f.name));
    if (!indexNote || files.length < 2) continue;
    const children = files
      .filter((f) => f.id !== indexNote.id)
      .sort((a, b) => a.id.localeCompare(b.id))
      .slice(0, 6);
    for (const child of children) {
      upsertCandidate({
        sourceId: indexNote.id,
        targetId: child.id,
        type: 'CONTAINS',
        baseConfidence: 0.76,
        defaultState: 'PROPOSED',
        createdBy: 'SYSTEM',
        evidence: [
          {
            factId: findFactId(child, 'structure', 'folder_path'),
            source: 'PATH_HEURISTIC',
            summary: `Folder index "${indexNote.name}" organizes sibling in /${folder}`,
            weight: 0.76,
          },
        ],
      });
    }
  }

  // 7. Config/Script Dependency Mentions -> DEPENDS_ON
  for (const n of nodeById.values()) {
    if (!['.json', '.yaml', '.yml', '.toml', '.ts', '.py', '.sh'].includes(n.ext)) continue;
    if (!n.excerpt) continue;
    const lowerExcerpt = n.excerpt.toLowerCase();
    for (const candidate of nodeById.values()) {
      if (candidate.id === n.id || candidate.name.length < 6) continue;
      if (lowerExcerpt.includes(candidate.name.toLowerCase())) {
        upsertCandidate({
          sourceId: n.id,
          targetId: candidate.id,
          type: 'DEPENDS_ON',
          baseConfidence: 0.84,
          defaultState: 'PROPOSED',
          createdBy: 'SYSTEM',
          evidence: [
            {
              source: 'EXPLICIT_CONTENT',
              summary: `Config/system file mentions "${candidate.name}"`,
              weight: 0.84,
            },
          ],
        });
      }
    }
  }

  // 8. Locality-Aware Top-2 Shared Topic Links -> SAME_TOPIC / RELATED_TO (O(N) edges)
  const activeList = Array.from(nodeById.values());
  if (includeTagRelationships && activeList.length > 1) {
    const tagFreq = new Map<string, number>();
    const tagToNodes = new Map<string, FileNode[]>();

    for (const n of activeList) {
      for (const tag of n.tags) {
        tagFreq.set(tag, (tagFreq.get(tag) || 0) + 1);
      }
    }

    const maxAllowedFreq =
      activeList.length <= 10 ? activeList.length : Math.floor(activeList.length * 0.65);

    for (const n of activeList) {
      for (const tag of n.tags) {
        const freq = tagFreq.get(tag) || 0;
        if (freq >= 2 && freq <= maxAllowedFreq) {
          const list = tagToNodes.get(tag) || [];
          list.push(n);
          tagToNodes.set(tag, list);
        }
      }
    }

    for (const a of activeList) {
      const validTags = a.tags.filter((t) => {
        const f = tagFreq.get(t) || 0;
        return f >= 2 && f <= maxAllowedFreq;
      });
      if (validTags.length === 0) continue;

      const peerScores = new Map<
        string,
        { score: number; sharedTags: string[]; bestTag: string; bestTagWeight: number; sameFolder: boolean }
      >();

      for (const tag of validTags) {
        const freq = tagFreq.get(tag) || 2;
        const idfWeight = 1 / Math.log2(freq + 2);
        const peers = tagToNodes.get(tag);
        if (!peers) continue;

        for (const b of peers) {
          if (b.id === a.id) continue;
          let entry = peerScores.get(b.id);
          if (!entry) {
            const sameFolder = Boolean(a.folderPath && a.folderPath === b.folderPath);
            let bonus = 0;
            if (sameFolder) bonus += 0.45;
            if (a.paraStatus === b.paraStatus) bonus += 0.35;
            entry = {
              score: bonus,
              sharedTags: [],
              bestTag: tag,
              bestTagWeight: 0,
              sameFolder,
            };
            peerScores.set(b.id, entry);
          }
          entry.score += idfWeight;
          entry.sharedTags.push(tag);
          if (idfWeight > entry.bestTagWeight) {
            entry.bestTagWeight = idfWeight;
            entry.bestTag = tag;
          }
        }
      }

      const topPeers = Array.from(peerScores.entries())
        .sort((x, y) => y[1].score - x[1].score || x[0].localeCompare(y[0]))
        .slice(0, 2);

      for (const [peerId, info] of topPeers) {
        const strongTopic = info.sharedTags.length >= 2 || info.sameFolder || info.score >= 0.85;
        const conf = Number(Math.min(0.78, Math.max(0.46, 0.42 + info.score * 0.25)).toFixed(2));
        const semType: SemanticRelationshipType = strongTopic ? 'SAME_TOPIC' : 'RELATED_TO';
        const defaultState: RelationshipState =
          conf < WEAK_RELATIONSHIP_THRESHOLD ? 'NEEDS_REVIEW' : 'PROPOSED';

        upsertCandidate({
          sourceId: a.id,
          targetId: peerId,
          type: semType,
          baseConfidence: conf,
          defaultState,
          createdBy: 'SYSTEM',
          evidence: [
            {
              source: 'RELATIONSHIP_SIGNAL',
              summary: `Shared topic tags: ${info.sharedTags.slice(0, 3).map((t) => `#${t}`).join(', ')}`,
              weight: conf,
            },
          ],
        });
      }
    }
  }

  // Preserve any human-accepted/rejected/locked historical relationships between valid nodes
  // that weren't re-generated automatically (e.g., human edited a type or rejected an earlier link)
  for (const prev of existingRelationships) {
    if (!nodeById.has(prev.sourceId) || !nodeById.has(prev.targetId)) continue;
    const key = makeCanonicalRelationshipKey(prev.sourceId, prev.targetId, prev.type);
    if (!candidateMap.has(key) && (prev.locked || prev.state === 'REJECTED' || prev.state === 'ACCEPTED')) {
      candidateMap.set(key, prev);
    }
  }

  // 9. Weak & Contradictory Relationship Anomaly Detection
  const relationships = Array.from(candidateMap.values());
  const anomalies = detectRelationshipAnomalies(relationships);

  return { relationships, anomalies };
}

/**
 * Detects weak signals and contradictory directional cycles (e.g., A DERIVED_FROM B
 * simultaneously with B DERIVED_FROM A, or mutual VERSION_OF cycles), routing unverified
 * contradictory links to `NEEDS_REVIEW` with explicit conflict evidence.
 */
export function detectRelationshipAnomalies(
  relationships: SemanticRelationship[]
): RelationshipDiscoveryResult['anomalies'] {
  const anomalies: RelationshipDiscoveryResult['anomalies'] = [];
  const directionalTypes = new Set<SemanticRelationshipType>([
    'DERIVED_FROM',
    'VERSION_OF',
    'CONTAINS',
    'PART_OF',
  ]);

  const byDirectedKey = new Map<string, SemanticRelationship>();
  for (const rel of relationships) {
    if (rel.state === 'REJECTED') continue;
    if (directionalTypes.has(rel.type)) {
      byDirectedKey.set(`${rel.type}::${rel.sourceId}->${rel.targetId}`, rel);
    }
  }

  const flaggedCycles = new Set<string>();
  for (const rel of relationships) {
    if (rel.state === 'REJECTED') continue;

    // Contradiction check: inverse directional cycle on asymmetric type
    if (directionalTypes.has(rel.type)) {
      const inverseKey = `${rel.type}::${rel.targetId}->${rel.sourceId}`;
      const inverse = byDirectedKey.get(inverseKey);
      if (inverse && !flaggedCycles.has(rel.id)) {
        flaggedCycles.add(rel.id);
        flaggedCycles.add(inverse.id);
        const detail = `Contradictory bidirectional ${rel.type} cycle between "${rel.sourceId}" and "${rel.targetId}".`;
        if (rel.state !== 'MANUAL' && !rel.locked) {
          rel.state = 'NEEDS_REVIEW';
          rel.confidence = Math.min(rel.confidence, 0.5);
          if (!rel.evidence.some((e) => e.summary.includes('Contradictory'))) {
            rel.evidence = [
              ...rel.evidence,
              { source: 'RELATIONSHIP_SIGNAL', summary: detail, weight: 0.2 },
            ];
          }
        }
        anomalies.push({ relationshipId: rel.id, kind: 'CONTRADICTION', detail });
      }
    }

    // Weak signal check
    if (
      rel.state !== 'MANUAL' &&
      rel.state !== 'ACCEPTED' &&
      rel.confidence < WEAK_RELATIONSHIP_THRESHOLD
    ) {
      if (!rel.locked) {
        rel.state = 'NEEDS_REVIEW';
      }
      anomalies.push({
        relationshipId: rel.id,
        kind: 'WEAK_SIGNAL',
        detail: `Low-confidence ${rel.type} (${Math.round(rel.confidence * 100)}%) needs human review.`,
      });
    }
  }

  return anomalies;
}

// ============================================================================
// HUMAN REVIEW & GOVERNANCE OPERATIONS (ACCEPT / REJECT / EDIT / LOCK / REMAP)
// ============================================================================

export function acceptRelationship(
  relationships: SemanticRelationship[],
  relationshipId: string,
  options?: { now?: number }
): { relationships: SemanticRelationship[]; auditEvent: AuditEvent | null } {
  let auditEvent: AuditEvent | null = null;
  const next = relationships.map((rel) => {
    if (rel.id !== relationshipId) return rel;
    if (rel.state === 'MANUAL') return { ...rel, locked: true };
    const res = transitionRelationshipState(rel, 'ACCEPTED', {
      actor: 'HUMAN',
      now: options?.now,
    });
    auditEvent = res.auditEvent;
    return {
      ...res.relationship,
      locked: true,
      confidence: Math.max(res.relationship.confidence, 0.95),
    };
  });
  return { relationships: next, auditEvent };
}

export function rejectRelationship(
  relationships: SemanticRelationship[],
  relationshipId: string,
  options?: { now?: number }
): { relationships: SemanticRelationship[]; auditEvent: AuditEvent | null } {
  let auditEvent: AuditEvent | null = null;
  const next = relationships.map((rel) => {
    if (rel.id !== relationshipId) return rel;
    const res = transitionRelationshipState(rel, 'REJECTED', {
      actor: 'HUMAN',
      now: options?.now,
    });
    auditEvent = res.auditEvent;
    return {
      ...res.relationship,
      locked: true,
    };
  });
  return { relationships: next, auditEvent };
}

export function editRelationshipType(
  relationships: SemanticRelationship[],
  relationshipId: string,
  nextType: SemanticRelationshipType,
  options?: { lock?: boolean; now?: number }
): { relationships: SemanticRelationship[]; auditEvent: AuditEvent | null } {
  const now = options?.now ?? Date.now();
  let auditEvent: AuditEvent | null = null;
  const next = relationships.map((rel) => {
    if (rel.id !== relationshipId) return rel;
    const prevType = rel.type;
    const updatedState: RelationshipState =
      rel.state === 'MANUAL' ? 'MANUAL' : 'ACCEPTED';
    auditEvent = createAuditEvent({
      category: 'RELATIONSHIP',
      action: 'RELATIONSHIP_TYPE_EDITED',
      actor: 'HUMAN',
      targetId: rel.id,
      fromState: prevType,
      toState: nextType,
      detail: `Changed relationship (${rel.sourceId} -> ${rel.targetId}) type ${prevType} -> ${nextType}.`,
      now,
    });
    return {
      ...rel,
      type: nextType,
      state: updatedState,
      locked: options?.lock ?? true,
      updatedAt: now,
    };
  });
  return { relationships: next, auditEvent };
}

export function remapSemanticRelationships(
  relationships: SemanticRelationship[],
  idRemap: Record<string, string>,
  validNodeIds: Set<string>
): SemanticRelationship[] {
  const dedup = new Map<string, SemanticRelationship>();
  for (const rel of relationships) {
    const sourceId = idRemap[rel.sourceId] || rel.sourceId;
    const targetId = idRemap[rel.targetId] || rel.targetId;
    if (sourceId === targetId) continue;
    if (!validNodeIds.has(sourceId) || !validNodeIds.has(targetId)) continue;
    const key = makeCanonicalRelationshipKey(sourceId, targetId, rel.type);
    if (!dedup.has(key)) {
      dedup.set(key, { ...rel, sourceId, targetId });
    }
  }
  return Array.from(dedup.values());
}

// ============================================================================
// GRAPH EDGE PROJECTION & LEGACY EDGE ENRICHMENT
// ============================================================================

export function mapSemanticTypeToLegacyEdgeKind(
  rel: SemanticRelationship
): { kind: EdgeKind; hard: boolean; label: string } {
  if (rel.state === 'MANUAL' || rel.manualLinkId) {
    return { kind: 'manual', hard: true, label: rel.type.toLowerCase().replace(/_/g, '-') };
  }
  if (rel.type === 'REFERENCES') {
    return { kind: 'wikilink', hard: true, label: 'references' };
  }
  if (rel.type === 'VERSION_OF' || rel.type === 'DERIVED_FROM' || rel.type === 'DUPLICATE_OF') {
    return { kind: 'stem', hard: true, label: rel.type.toLowerCase().replace(/_/g, ' ') };
  }
  if (rel.type === 'SAME_PROJECT' || rel.type === 'CONTAINS' || rel.type === 'PART_OF' || rel.type === 'DEPENDS_ON') {
    return { kind: 'johnny_decimal', hard: true, label: rel.type.toLowerCase().replace(/_/g, ' ') };
  }
  return { kind: 'tag', hard: false, label: rel.type.toLowerCase().replace(/_/g, ' ') };
}

/**
 * Projects active (non-REJECTED) SemanticRelationships onto GraphEdge[] for canvas rendering.
 */
export function projectRelationshipsToGraphEdges(
  relationships: SemanticRelationship[],
  options?: { includeWeakReview?: boolean }
): GraphEdge[] {
  const includeWeakReview = options?.includeWeakReview ?? true;
  const edges: GraphEdge[] = [];

  for (const rel of relationships) {
    if (rel.state === 'REJECTED') continue;
    if (!includeWeakReview && rel.state === 'NEEDS_REVIEW' && rel.confidence < WEAK_RELATIONSHIP_THRESHOLD) {
      continue;
    }
    const mapped = mapSemanticTypeToLegacyEdgeKind(rel);
    edges.push({
      id: rel.id,
      source: rel.sourceId,
      target: rel.targetId,
      kind: mapped.kind,
      hard: mapped.hard,
      label: mapped.label,
      manualLinkId: rel.manualLinkId,
      relationshipId: rel.id,
      semanticType: rel.type,
      state: rel.state,
      confidence: rel.confidence,
      evidence: rel.evidence,
    });
  }

  return edges;
}

/**
 * Sanitizes imported SemanticRelationships cleanly during workspace JSON import.
 */
export function sanitizeImportedRelationships(raw: unknown): SemanticRelationship[] {
  if (!Array.isArray(raw)) return [];
  const validTypes = new Set<SemanticRelationshipType>([
    'SAME_PROJECT',
    'SAME_TOPIC',
    'REFERENCES',
    'DEPENDS_ON',
    'VERSION_OF',
    'DUPLICATE_OF',
    'DERIVED_FROM',
    'RELATED_TO',
    'CONTAINS',
    'PART_OF',
  ]);
  const validStates = new Set<RelationshipState>([
    'PROPOSED',
    'NEEDS_REVIEW',
    'ACCEPTED',
    'REJECTED',
    'MANUAL',
  ]);

  const cleaned: SemanticRelationship[] = [];
  for (const item of raw.slice(0, 4000)) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Partial<SemanticRelationship>;
    if (
      typeof r.id !== 'string' ||
      typeof r.sourceId !== 'string' ||
      typeof r.targetId !== 'string' ||
      !validTypes.has(r.type as SemanticRelationshipType) ||
      !validStates.has(r.state as RelationshipState)
    ) {
      continue;
    }
    const cleanEvidence: RelationshipEvidence[] = Array.isArray(r.evidence)
      ? r.evidence
          .filter((e) => Boolean(e && typeof e === 'object' && typeof e.summary === 'string'))
          .slice(0, 8)
          .map((e) => ({
            factId: e.factId ? sanitizeShortText(e.factId, 80) || undefined : undefined,
            source: e.source || 'RELATIONSHIP_SIGNAL',
            summary: sanitizeShortText(e.summary, 180) || 'Imported evidence',
            weight: typeof e.weight === 'number' && Number.isFinite(e.weight) ? Math.max(0, Math.min(1, e.weight)) : 0.5,
          }))
      : [];

    cleaned.push({
      id: sanitizeShortText(r.id, 80) || r.id,
      sourceId: sanitizeShortText(r.sourceId, 240) || r.sourceId,
      targetId: sanitizeShortText(r.targetId, 240) || r.targetId,
      type: r.type as SemanticRelationshipType,
      state: r.state as RelationshipState,
      confidence:
        typeof r.confidence === 'number' && Number.isFinite(r.confidence)
          ? Number(Math.max(0, Math.min(1, r.confidence)).toFixed(2))
          : 0.7,
      evidence: cleanEvidence,
      createdBy: r.createdBy === 'HUMAN' || r.createdBy === 'AI' ? r.createdBy : 'SYSTEM',
      locked: Boolean(r.locked),
      manualLinkId: r.manualLinkId ? sanitizeShortText(r.manualLinkId, 80) || undefined : undefined,
      createdAt: typeof r.createdAt === 'number' ? r.createdAt : Date.now(),
      updatedAt: typeof r.updatedAt === 'number' ? r.updatedAt : Date.now(),
    });
  }
  return cleaned;
}
