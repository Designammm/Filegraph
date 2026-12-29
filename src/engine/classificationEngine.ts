import {
  AuditEvent,
  ClassificationDecision,
  ClassificationDimension,
  DomainLayer,
  EvidenceSource,
  ExtractedFact,
  FileNode,
  FileProcessingState,
  FolderRule,
  GtdState,
  OllamaConfig,
  ParaStatus,
} from '../types/graph';
import {
  canTransitionFileProcessing,
  createAuditEvent,
  transitionFileProcessingState,
} from './stateMachine';
import { isSafeLoopbackOllamaUrl, sanitizeShortText } from './storage';

// ============================================================================
// 1. PRIORITY-ORDERED EVIDENCE AUTHORITY HIERARCHY
// ============================================================================

export const EVIDENCE_SOURCE_PRIORITY: Record<EvidenceSource, number> = {
  HUMAN_VERIFIED: 100,
  MANUAL_EDIT: 90,
  FOLDER_RULE: 80,
  EXPLICIT_CONTENT: 70,
  FILE_METADATA: 60,
  PATH_HEURISTIC: 50,
  AI_SUGGESTION: 45,
  RELATIONSHIP_SIGNAL: 40,
  MIGRATED_LEGACY: 30,
};

export const MAX_CLASSIFICATION_HISTORY = 16;
export const DEFAULT_OLLAMA_TIMEOUT_MS = 15_000;

const VALID_DOMAINS: readonly DomainLayer[] = [
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];
const VALID_PARA: readonly ParaStatus[] = ['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'];
const VALID_GTD: readonly GtdState[] = [
  'INBOX_CLARIFY',
  'NEXT_ACTION',
  'WAITING',
  'REFERENCE',
  'DONE',
];

export function getEvidencePriority(source: EvidenceSource): number {
  return EVIDENCE_SOURCE_PRIORITY[source] ?? 0;
}

/**
 * Determines whether an incoming evidence source is allowed to override an existing
 * classification source. Human-verified/locked records are immutable to automated/AI sources.
 */
export function canSourceOverride(
  incomingSource: EvidenceSource,
  existingSource: EvidenceSource | undefined,
  isHumanLocked: boolean
): boolean {
  if (incomingSource === 'HUMAN_VERIFIED' || incomingSource === 'MANUAL_EDIT') {
    return true;
  }
  if (isHumanLocked) {
    return false;
  }
  if (!existingSource) {
    return true;
  }
  return getEvidencePriority(incomingSource) >= getEvidencePriority(existingSource);
}

// ============================================================================
// 2. DETERMINISTIC DECISION HELPERS & CONFLICT DETECTION
// ============================================================================

let decisionSeq = 0;

function makeDecisionId(fileId: string, dimension: ClassificationDimension, now: number): string {
  decisionSeq = (decisionSeq + 1) % 100_000;
  let hash = 0x811c9dc5;
  for (let i = 0; i < fileId.length; i++) {
    hash ^= fileId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `cls-${dimension.toLowerCase()}-${hash.toString(16).padStart(8, '0')}-${now}-${decisionSeq}`;
}

export function appendClassificationHistory(
  existing: ClassificationDecision[] | undefined,
  incoming: ClassificationDecision[],
  maxEntries = MAX_CLASSIFICATION_HISTORY
): ClassificationDecision[] {
  const base = Array.isArray(existing) ? existing : [];
  if (incoming.length === 0) return base.slice(-maxEntries);
  return [...base, ...incoming].slice(-maxEntries);
}

function normalizeParaSignal(raw: string): ParaStatus | null {
  const p = raw.trim().toUpperCase();
  if (p.startsWith('PROJ')) return 'PROJECT';
  if (p.startsWith('AREA')) return 'AREA';
  if (p.startsWith('RES')) return 'RESOURCE';
  if (p.startsWith('ARC')) return 'ARCHIVE';
  return null;
}

function normalizeDomainFromTypeSignal(raw: string): DomainLayer | null {
  const t = raw.trim().toLowerCase();
  if (t.includes('podcast') || t.includes('article') || t.includes('note') || t.includes('knowledge')) {
    return 'KNOWLEDGE';
  }
  if (t.includes('brief') || t.includes('task') || t.includes('project')) {
    return 'TASKS_PROJECTS';
  }
  if (t.includes('tool') || t.includes('system') || t.includes('workflow')) {
    return 'TOOLS_SYSTEMS';
  }
  if (t.includes('archive') || t.includes('backup')) {
    return 'ARCHIVE_BACKUP';
  }
  return null;
}

function inferPathParaSignal(folderPath: string): { para: ParaStatus; reason: string } | null {
  const lower = folderPath.toLowerCase();
  if (!lower) return null;
  if (/(^|\/)(90\.|archive|backup|old|legacy|202[0-4]|deprecated|آرشیو|بایگانی)/i.test(lower)) {
    return { para: 'ARCHIVE', reason: 'Archive folder path heuristic' };
  }
  if (/(^|\/)(10\.|11\.|12\.|01[_-]?projects?|projects?|clients?|sprint|briefs?|پروژه)/i.test(lower)) {
    return { para: 'PROJECT', reason: 'Project folder path heuristic' };
  }
  if (/(^|\/)\d{3}\s*[-_]/.test(lower)) {
    return { para: 'PROJECT', reason: 'Numbered client project folder heuristic' };
  }
  if (/(^|\/)(20\.|21\.|22\.|02[_-]?areas?|areas?|studio|operations|brand|برند|پادکست)/i.test(lower)) {
    return { para: 'AREA', reason: 'Area folder path heuristic' };
  }
  if (/(^|\/)(30\.|31\.|03[_-]?resources?|resources?|knowledge|notes|podcast|articles|library|منابع|یادداشت)/i.test(lower)) {
    return { para: 'RESOURCE', reason: 'Resource/Knowledge folder path heuristic' };
  }
  return null;
}

export interface EvidenceClassificationResult {
  node: FileNode;
  decisions: ClassificationDecision[];
  hasConflict: boolean;
  conflictSummary?: string;
}

/**
 * Stage 8 Evidence-Driven Classification Coordinator.
 * Evaluates extracted facts, matched folder rules, path heuristics, and preserved
 * human decisions under the strict evidence priority hierarchy, recording structured
 * ClassificationDecisions and flagging cross-source conflicts.
 */
export function evaluateClassificationWithEvidence(params: {
  baseNode: FileNode;
  facts?: ExtractedFact[];
  matchedFolderRule?: FolderRule;
  preservedNode?: FileNode | null;
  now?: number;
}): EvidenceClassificationResult {
  const { baseNode, matchedFolderRule, preservedNode } = params;
  const facts = Array.isArray(params.facts) ? params.facts : (baseNode.facts ?? []);
  const now = params.now ?? Date.now();
  const decisions: ClassificationDecision[] = [];

  // 1. If a preserved human-verified/locked node exists, it strictly outranks all automated signals.
  if (preservedNode && (preservedNode.locked || preservedNode.verified)) {
    const existingHistory = preservedNode.classificationHistory ?? [];
    const hasExistingHuman = existingHistory.some(
      (d) => d.source === 'HUMAN_VERIFIED' && d.verified
    );
    const preservedDecision: ClassificationDecision | null = hasExistingHuman
      ? null
      : {
          id: makeDecisionId(baseNode.id, 'COMPOSITE', now),
          fileId: baseNode.id,
          dimension: 'COMPOSITE',
          proposedValue: `${preservedNode.domainLayer}|${preservedNode.paraStatus}|${preservedNode.gtdState}`,
          source: 'HUMAN_VERIFIED',
          confidence: 1.0,
          verified: true,
          reason: preservedNode.confidenceReason || 'Preserved human-verified classification',
          supportingFactIds: facts.slice(0, 4).map((f) => f.id),
          createdAt: now,
          decidedBy: 'HUMAN',
        };

    const nextDecisions = preservedDecision ? [preservedDecision] : [];
    const mergedHistory = appendClassificationHistory(existingHistory, nextDecisions);
    return {
      node: {
        ...baseNode,
        classificationHistory: mergedHistory,
      },
      decisions: nextDecisions,
      hasConflict: false,
    };
  }

  // Gather provenance-indexed facts
  const explicitContentFacts = facts.filter((f) => f.source === 'EXPLICIT_CONTENT');
  const metadataFacts = facts.filter((f) => f.source === 'FILE_METADATA');
  const pathFacts = facts.filter((f) => f.source === 'PATH_HEURISTIC');

  const fmParaFact = explicitContentFacts.find((f) => f.kind === 'frontmatter' && f.key === 'para');
  const fmTypeFact = explicitContentFacts.find((f) => f.kind === 'frontmatter' && f.key === 'type');
  const pathParaSignal = inferPathParaSignal(baseNode.folderPath);

  let resolvedDomain = baseNode.domainLayer;
  let resolvedPara = baseNode.paraStatus;
  let resolvedGtd = baseNode.gtdState;
  let confidence = baseNode.confidence;
  let hasConflict = false;
  let conflictSummary: string | undefined;

  // Determine winning source for PARA and detect explicit-vs-path or rule-vs-explicit conflicts
  const fmPara = fmParaFact ? normalizeParaSignal(fmParaFact.value) : null;
  const fmDomain = fmTypeFact ? normalizeDomainFromTypeSignal(fmTypeFact.value) : null;

  if (matchedFolderRule) {
    // FOLDER_RULE (priority 80) beats EXPLICIT_CONTENT (70) and PATH_HEURISTIC (50),
    // but conflicts with explicit frontmatter are explicitly recorded!
    const ruleDecision: ClassificationDecision = {
      id: makeDecisionId(baseNode.id, 'COMPOSITE', now),
      fileId: baseNode.id,
      dimension: 'COMPOSITE',
      proposedValue: `${matchedFolderRule.domainLayer}|${matchedFolderRule.paraStatus}|${matchedFolderRule.gtdState}`,
      source: 'FOLDER_RULE',
      confidence: 0.94,
      verified: false,
      reason: `Matched learned folder rule (${matchedFolderRule.folderPath || 'root'})`,
      supportingFactIds: pathFacts.slice(0, 3).map((f) => f.id),
      createdAt: now,
      decidedBy: 'SYSTEM',
    };

    const conflictsWithRule: ClassificationDecision[] = [];
    if (fmPara && fmPara !== matchedFolderRule.paraStatus) {
      hasConflict = true;
      const fmDecision: ClassificationDecision = {
        id: makeDecisionId(baseNode.id, 'PARA_STATUS', now),
        fileId: baseNode.id,
        dimension: 'PARA_STATUS',
        proposedValue: fmPara,
        source: 'EXPLICIT_CONTENT',
        confidence: 0.88,
        verified: false,
        reason: `YAML frontmatter specifies PARA=${fmPara}, conflicting with folder rule PARA=${matchedFolderRule.paraStatus}`,
        supportingFactIds: fmParaFact ? [fmParaFact.id] : [],
        conflictingWithIds: [ruleDecision.id],
        createdAt: now,
        decidedBy: 'SYSTEM',
      };
      conflictsWithRule.push(fmDecision);
    }

    if (fmDomain && fmDomain !== matchedFolderRule.domainLayer) {
      hasConflict = true;
      const fmDomDecision: ClassificationDecision = {
        id: makeDecisionId(baseNode.id, 'DOMAIN_LAYER', now),
        fileId: baseNode.id,
        dimension: 'DOMAIN_LAYER',
        proposedValue: fmDomain,
        source: 'EXPLICIT_CONTENT',
        confidence: 0.86,
        verified: false,
        reason: `YAML frontmatter type implies ${fmDomain}, conflicting with folder rule ${matchedFolderRule.domainLayer}`,
        supportingFactIds: fmTypeFact ? [fmTypeFact.id] : [],
        conflictingWithIds: [ruleDecision.id],
        createdAt: now,
        decidedBy: 'SYSTEM',
      };
      conflictsWithRule.push(fmDomDecision);
    }

    if (conflictsWithRule.length > 0) {
      ruleDecision.conflictingWithIds = conflictsWithRule.map((c) => c.id);
      ruleDecision.confidence = 0.78;
      confidence = 0.78;
      conflictSummary = `Folder rule (${matchedFolderRule.paraStatus}) conflicts with frontmatter`;
    }

    decisions.push(ruleDecision, ...conflictsWithRule);
  } else {
    // No folder rule: compare EXPLICIT_CONTENT (70) vs FILE_METADATA (60) vs PATH_HEURISTIC (50)
    const primarySource: EvidenceSource =
      explicitContentFacts.length > 0
        ? 'EXPLICIT_CONTENT'
        : pathFacts.some((f) => f.key === 'johnny_decimal' || f.key === 'numbered_project_folder')
          ? 'PATH_HEURISTIC'
          : metadataFacts.length > 0
            ? 'FILE_METADATA'
            : 'PATH_HEURISTIC';

    const supportingIds = (
      primarySource === 'EXPLICIT_CONTENT'
        ? explicitContentFacts
        : primarySource === 'FILE_METADATA'
          ? metadataFacts
          : pathFacts
    )
      .slice(0, 6)
      .map((f) => f.id);

    // Check explicit frontmatter PARA vs folder path PARA conflict
    if (fmPara && pathParaSignal && fmPara !== pathParaSignal.para) {
      hasConflict = true;
      // EXPLICIT_CONTENT (70) outranks PATH_HEURISTIC (50)
      resolvedPara = fmPara;
      if (fmPara === 'ARCHIVE') {
        resolvedDomain = 'ARCHIVE_BACKUP';
        resolvedGtd = 'DONE';
      } else if (pathParaSignal.para === 'ARCHIVE' && resolvedDomain === 'ARCHIVE_BACKUP') {
        // Explicit frontmatter rescued a file placed inside an archive folder
        resolvedDomain = fmDomain ?? (baseNode.ext === '.md' ? 'KNOWLEDGE' : baseNode.domainLayer);
        resolvedGtd = fmPara === 'PROJECT' ? 'NEXT_ACTION' : 'REFERENCE';
      }

      const explicitDecision: ClassificationDecision = {
        id: makeDecisionId(baseNode.id, 'PARA_STATUS', now),
        fileId: baseNode.id,
        dimension: 'PARA_STATUS',
        proposedValue: fmPara,
        source: 'EXPLICIT_CONTENT',
        confidence: 0.62,
        verified: false,
        reason: `Explicit frontmatter PARA=${fmPara} outranks ${pathParaSignal.reason} (${pathParaSignal.para})`,
        supportingFactIds: fmParaFact ? [fmParaFact.id] : [],
        createdAt: now,
        decidedBy: 'SYSTEM',
      };

      const pathDecision: ClassificationDecision = {
        id: makeDecisionId(baseNode.id, 'PARA_STATUS', now),
        fileId: baseNode.id,
        dimension: 'PARA_STATUS',
        proposedValue: pathParaSignal.para,
        source: 'PATH_HEURISTIC',
        confidence: 0.48,
        verified: false,
        reason: `${pathParaSignal.reason} suggests PARA=${pathParaSignal.para}`,
        supportingFactIds: pathFacts.slice(0, 2).map((f) => f.id),
        conflictingWithIds: [explicitDecision.id],
        createdAt: now,
        decidedBy: 'SYSTEM',
      };

      explicitDecision.conflictingWithIds = [pathDecision.id];
      decisions.push(explicitDecision, pathDecision);

      // Penalize confidence below review threshold (0.65) so human can resolve the conflict
      confidence = Math.min(confidence, 0.58);
      conflictSummary = `Conflict: frontmatter (${fmPara}) vs folder path (${pathParaSignal.para})`;
    }

    // Record composite evidence decision
    const compositeDecision: ClassificationDecision = {
      id: makeDecisionId(baseNode.id, 'COMPOSITE', now),
      fileId: baseNode.id,
      dimension: 'COMPOSITE',
      proposedValue: `${resolvedDomain}|${resolvedPara}|${resolvedGtd}`,
      source: primarySource,
      confidence: Number(Math.max(0.18, Math.min(0.99, confidence)).toFixed(2)),
      verified: false,
      reason: conflictSummary || baseNode.confidenceReason || 'Evidence-based classification',
      supportingFactIds: supportingIds,
      conflictingWithIds: hasConflict ? decisions.map((d) => d.id) : undefined,
      createdAt: now,
      decidedBy: 'SYSTEM',
    };
    decisions.push(compositeDecision);
  }

  const finalConfidence = Number(Math.max(0.18, Math.min(0.99, confidence)).toFixed(2));
  const mergedHistory = appendClassificationHistory(baseNode.classificationHistory, decisions);

  return {
    node: {
      ...baseNode,
      domainLayer: resolvedDomain,
      paraStatus: resolvedPara,
      gtdState: resolvedGtd,
      confidence: finalConfidence,
      confidenceReason: conflictSummary || baseNode.confidenceReason,
      classificationHistory: mergedHistory,
    },
    decisions,
    hasConflict,
    conflictSummary,
  };
}

// ============================================================================
// 3. HUMAN VERIFICATION & MANUAL EDIT RECORDING
// ============================================================================

export function recordHumanClassificationDecision(
  node: FileNode,
  patch: Partial<FileNode>,
  options: {
    verified?: boolean;
    reason?: string;
    now?: number;
  } = {}
): { node: FileNode; decision: ClassificationDecision; auditEvent: AuditEvent } {
  const now = options.now ?? Date.now();
  const nextLocked = typeof patch.locked === 'boolean' ? patch.locked : node.locked;
  const nextVerified =
    typeof options.verified === 'boolean'
      ? options.verified
      : typeof patch.verified === 'boolean'
        ? patch.verified
        : nextLocked;

  const nextDomain = patch.domainLayer ?? node.domainLayer;
  const nextPara = patch.paraStatus ?? node.paraStatus;
  const nextGtd = patch.gtdState ?? node.gtdState;
  const nextConf =
    typeof patch.confidence === 'number'
      ? patch.confidence
      : nextVerified
        ? 1.0
        : Math.max(node.confidence, 0.92);

  const source: EvidenceSource = nextVerified ? 'HUMAN_VERIFIED' : 'MANUAL_EDIT';
  const reason =
    options.reason ??
    patch.confidenceReason ??
    (nextVerified ? 'Verified by human user' : 'Manually edited by human user');

  const decision: ClassificationDecision = {
    id: makeDecisionId(node.id, 'COMPOSITE', now),
    fileId: node.id,
    dimension: 'COMPOSITE',
    proposedValue: `${nextDomain}|${nextPara}|${nextGtd}`,
    source,
    confidence: Number(Math.max(0.18, Math.min(1.0, nextConf)).toFixed(2)),
    verified: nextVerified,
    reason,
    supportingFactIds: (node.facts ?? []).slice(0, 4).map((f) => f.id),
    createdAt: now,
    decidedBy: 'HUMAN',
  };

  const currentProc: FileProcessingState =
    node.processingState ?? (node.locked ? 'VERIFIED' : node.confidence < 0.65 ? 'NEEDS_REVIEW' : 'CLASSIFIED');
  const desiredProc: FileProcessingState = nextVerified
    ? 'VERIFIED'
    : nextConf < 0.65
      ? 'NEEDS_REVIEW'
      : 'CLASSIFIED';
  const nextProc = canTransitionFileProcessing(currentProc, desiredProc)
    ? transitionFileProcessingState(currentProc, desiredProc, {
        actor: 'HUMAN',
        targetId: node.id,
        now,
      }).state
    : currentProc;

  const updatedNode: FileNode = {
    ...node,
    ...patch,
    domainLayer: nextDomain,
    paraStatus: nextPara,
    gtdState: nextGtd,
    confidence: decision.confidence,
    confidenceReason: reason,
    locked: nextLocked,
    verified: nextVerified,
    processingState: nextProc,
    userModified: true,
    classificationHistory: appendClassificationHistory(node.classificationHistory, [decision]),
  };

  const auditEvent = createAuditEvent({
    category: 'CLASSIFICATION',
    action: nextVerified ? 'HUMAN_VERIFIED' : 'MANUAL_EDIT',
    actor: 'HUMAN',
    targetId: node.id,
    fromState: currentProc,
    toState: nextProc,
    detail: `${nextVerified ? 'Verified' : 'Edited'} "${node.name}" -> ${nextDomain} / ${nextPara} / ${nextGtd}.`,
    now,
  });

  return { node: updatedNode, decision, auditEvent };
}

// ============================================================================
// 4. HARDENED LOCAL OLLAMA PROPOSAL ENGINE & IMMUTABLE HUMAN PROTECTION
// ============================================================================

export interface AiClassificationProposal {
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  gtdState: GtdState;
  tags: string[];
  reason: string;
  confidence: number;
  model: string;
}

export interface ApplyAiProposalResult {
  applied: boolean;
  blockedByHumanLock: boolean;
  hasConflict: boolean;
  node: FileNode;
  decision: ClassificationDecision;
  auditEvent: AuditEvent;
}

/**
 * Queries a local loopback-only Ollama endpoint with strict timeout, schema validation,
 * and evidence-grounded context. Always returns a validated proposal (never mutates nodes).
 */
export async function proposeClassificationWithOllama(
  node: FileNode,
  config: OllamaConfig,
  options?: {
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  }
): Promise<AiClassificationProposal> {
  if (!isSafeLoopbackOllamaUrl(config.endpoint)) {
    throw new Error(
      'Blocked non-loopback Ollama endpoint. Only http://127.0.0.1 or http://localhost is permitted.'
    );
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS;
  const fetchFn = options?.fetchImpl ?? fetch;

  const factSummary = (node.facts ?? [])
    .slice(0, 8)
    .map((f) => `${f.kind}.${f.key}=${f.value}`)
    .join('; ');

  const prompt = `Classify this local file into strict JSON with keys: domainLayer (one of FILES_ASSETS, KNOWLEDGE, TASKS_PROJECTS, TOOLS_SYSTEMS, ARCHIVE_BACKUP), paraStatus (one of PROJECT, AREA, RESOURCE, ARCHIVE), gtdState (one of INBOX_CLARIFY, NEXT_ACTION, WAITING, REFERENCE, DONE), tags (array of 2-4 lowercase hyphenated tags), reason (short 1-sentence justification).
File path: ${node.relativePath}
Extension: ${node.ext}
Excerpt: ${node.excerpt || 'None'}
Extracted evidence: ${factSummary || 'None'}
Respond ONLY with valid JSON.`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let res: Response;
  try {
    res = await fetchFn(config.endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        prompt,
        stream: false,
        format: 'json',
        think: false,
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Local Ollama request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    throw new Error(`Ollama returned HTTP ${res.status}`);
  }

  const data = (await res.json()) as { response?: unknown };
  if (typeof data.response !== 'string' || !data.response.trim()) {
    throw new Error('Ollama returned an empty response payload.');
  }

  const cleanedResponse = data.response
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(cleanedResponse);
  } catch {
    throw new Error('Ollama returned invalid JSON.');
  }

  if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
    throw new Error('Ollama response must be a JSON object.');
  }

  const parsed = parsedRaw as Record<string, unknown>;
  const hasValidDomain = VALID_DOMAINS.includes(parsed.domainLayer as DomainLayer);
  const hasValidPara = VALID_PARA.includes(parsed.paraStatus as ParaStatus);
  const hasValidGtd = VALID_GTD.includes(parsed.gtdState as GtdState);

  if (!hasValidDomain && !hasValidPara && !hasValidGtd) {
    throw new Error(
      'Ollama JSON failed schema validation: missing valid domainLayer, paraStatus, and gtdState.'
    );
  }

  const tags = Array.isArray(parsed.tags)
    ? Array.from(
        new Set(
          parsed.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => sanitizeShortText(t, 48).replace(/^#/, '').replace(/\s+/g, '-').toLowerCase())
            .filter(Boolean)
        )
      ).slice(0, 8)
    : [];

  const reason =
    typeof parsed.reason === 'string' && sanitizeShortText(parsed.reason, 120)
      ? sanitizeShortText(parsed.reason, 120)
      : `Suggested locally via Ollama (${config.model})`;

  // Confidence scales by schema completeness, strictly capped below human verification (<= 0.82)
  const completeness = (hasValidDomain ? 1 : 0) + (hasValidPara ? 1 : 0) + (hasValidGtd ? 1 : 0);
  const confidence = completeness === 3 ? 0.82 : completeness === 2 ? 0.72 : 0.6;

  return {
    domainLayer: hasValidDomain ? (parsed.domainLayer as DomainLayer) : node.domainLayer,
    paraStatus: hasValidPara ? (parsed.paraStatus as ParaStatus) : node.paraStatus,
    gtdState: hasValidGtd ? (parsed.gtdState as GtdState) : node.gtdState,
    tags,
    reason,
    confidence,
    model: config.model,
  };
}

/**
 * Safely applies an AI classification proposal under strict human-in-the-loop governance:
 * - NEVER overwrites a human-locked or verified node (records a non-destructive suggestion + audit event).
 * - NEVER sets `verified: true` or `locked: true`.
 * - Detects conflicts against explicit frontmatter/folder-rule evidence and flags `NEEDS_REVIEW` when conflicting.
 */
export function applyAiClassificationProposal(
  node: FileNode,
  proposal: {
    domainLayer: DomainLayer;
    paraStatus: ParaStatus;
    gtdState: GtdState;
    tags: string[];
    reason?: string;
    confidence?: number;
    model?: string;
  },
  options?: { now?: number }
): ApplyAiProposalResult {
  const now = options?.now ?? Date.now();
  const isHumanProtected = Boolean(
    node.locked || node.verified || node.processingState === 'VERIFIED'
  );
  const proposedComposite = `${proposal.domainLayer}|${proposal.paraStatus}|${proposal.gtdState}`;
  const currentComposite = `${node.domainLayer}|${node.paraStatus}|${node.gtdState}`;
  const existingHistory = node.classificationHistory ?? [];
  const latestHumanDecision = [...existingHistory]
    .reverse()
    .find((d) => d.source === 'HUMAN_VERIFIED' || d.source === 'MANUAL_EDIT');

  const safeConfidence = Number(
    Math.min(0.82, Math.max(0.4, proposal.confidence ?? 0.8)).toFixed(2)
  );
  const reason =
    proposal.reason ||
    (proposal.model
      ? `Suggested locally via Ollama (${proposal.model})`
      : 'Suggested locally via Ollama');

  // Guard 1: Immutable Human Lock / Verification Protection
  if (isHumanProtected) {
    const differs = proposedComposite !== currentComposite;
    const suggestionDecision: ClassificationDecision = {
      id: makeDecisionId(node.id, 'COMPOSITE', now),
      fileId: node.id,
      dimension: 'COMPOSITE',
      proposedValue: proposedComposite,
      source: 'AI_SUGGESTION',
      confidence: safeConfidence,
      verified: false,
      reason: `${reason} (blocked: human-verified record protected)`,
      supportingFactIds: (node.facts ?? []).slice(0, 4).map((f) => f.id),
      conflictingWithIds: differs && latestHumanDecision ? [latestHumanDecision.id] : undefined,
      createdAt: now,
      decidedBy: 'AI',
    };

    const updatedNode: FileNode = {
      ...node,
      classificationHistory: appendClassificationHistory(existingHistory, [suggestionDecision]),
    };

    const auditEvent = createAuditEvent({
      category: 'CLASSIFICATION',
      action: 'AI_OVERWRITE_BLOCKED',
      actor: 'AI',
      targetId: node.id,
      fromState: node.processingState ?? 'VERIFIED',
      toState: node.processingState ?? 'VERIFIED',
      detail: `Blocked AI overwrite on human-verified "${node.name}"; recorded non-destructive suggestion (${proposedComposite}).`,
      now,
    });

    return {
      applied: false,
      blockedByHumanLock: true,
      hasConflict: differs,
      node: updatedNode,
      decision: suggestionDecision,
      auditEvent,
    };
  }

  // Guard 2: Check conflict against higher-priority EXPLICIT_CONTENT frontmatter or FOLDER_RULE
  const higherPriorityDecision = [...existingHistory]
    .reverse()
    .find((d) => d.source === 'FOLDER_RULE' || d.source === 'EXPLICIT_CONTENT');
  const fmParaFact = (node.facts ?? []).find(
    (f) => f.source === 'EXPLICIT_CONTENT' && f.kind === 'frontmatter' && f.key === 'para'
  );
  const explicitPara = fmParaFact ? normalizeParaSignal(fmParaFact.value) : null;
  const conflictsWithExplicit = Boolean(explicitPara && explicitPara !== proposal.paraStatus);

  const effectiveConfidence = conflictsWithExplicit
    ? Math.min(safeConfidence, 0.58)
    : safeConfidence;

  const decision: ClassificationDecision = {
    id: makeDecisionId(node.id, 'COMPOSITE', now),
    fileId: node.id,
    dimension: 'COMPOSITE',
    proposedValue: proposedComposite,
    source: 'AI_SUGGESTION',
    confidence: effectiveConfidence,
    verified: false,
    reason: conflictsWithExplicit
      ? `${reason} (conflicts with explicit frontmatter PARA=${explicitPara})`
      : reason,
    supportingFactIds: (node.facts ?? []).slice(0, 4).map((f) => f.id),
    conflictingWithIds:
      conflictsWithExplicit && higherPriorityDecision ? [higherPriorityDecision.id] : undefined,
    createdAt: now,
    decidedBy: 'AI',
  };

  const currentProc: FileProcessingState =
    node.processingState ?? (node.confidence < 0.65 ? 'NEEDS_REVIEW' : 'CLASSIFIED');
  const targetProc: FileProcessingState =
    effectiveConfidence < 0.65 ? 'NEEDS_REVIEW' : 'CLASSIFIED';
  const nextProc = canTransitionFileProcessing(currentProc, targetProc)
    ? transitionFileProcessingState(currentProc, targetProc, {
        actor: 'AI',
        targetId: node.id,
        now,
      }).state
    : currentProc;

  const updatedNode: FileNode = {
    ...node,
    domainLayer: proposal.domainLayer,
    paraStatus: proposal.paraStatus,
    gtdState: proposal.gtdState,
    tags: Array.from(new Set([...node.tags, ...proposal.tags])),
    confidence: effectiveConfidence,
    confidenceReason: decision.reason,
    locked: false,
    verified: false,
    processingState: nextProc,
    classificationHistory: appendClassificationHistory(existingHistory, [decision]),
  };

  const auditEvent = createAuditEvent({
    category: 'CLASSIFICATION',
    action: 'AI_SUGGESTION_APPLIED',
    actor: 'AI',
    targetId: node.id,
    fromState: currentProc,
    toState: nextProc,
    detail: `Applied local AI suggestion on "${node.name}" -> ${proposedComposite} (confidence ${effectiveConfidence}, unverified).`,
    now,
  });

  return {
    applied: true,
    blockedByHumanLock: false,
    hasConflict: conflictsWithExplicit,
    node: updatedNode,
    decision,
    auditEvent,
  };
}

export function buildFolderRuleDecision(
  node: FileNode,
  rule: FolderRule,
  now = Date.now()
): ClassificationDecision {
  return {
    id: makeDecisionId(node.id, 'COMPOSITE', now),
    fileId: node.id,
    dimension: 'COMPOSITE',
    proposedValue: `${rule.domainLayer}|${rule.paraStatus}|${rule.gtdState}`,
    source: 'FOLDER_RULE',
    confidence: 0.94,
    verified: false,
    reason: `Matched learned folder rule (${rule.folderPath || 'root'})`,
    supportingFactIds: (node.facts ?? [])
      .filter((f) => f.source === 'PATH_HEURISTIC')
      .slice(0, 3)
      .map((f) => f.id),
    createdAt: now,
    decidedBy: 'SYSTEM',
  };
}
