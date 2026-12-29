import {
  AssetRole,
  ClarificationQuestion,
  DAM_EXTENSIONS,
  DomainLayer,
  FileNode,
  FolderRule,
  GraphEdge,
  GtdState,
  ManualLink,
  OllamaConfig,
  ParaStatus,
  SemanticRelationship,
} from '../types/graph';
import { proposeClassificationWithOllama } from './classificationEngine';
import {
  discoverSemanticRelationships,
  mapSemanticTypeToLegacyEdgeKind,
} from './relationshipEngine';

const IGNORED_SEGMENTS = new Set([
  'node_modules',
  '.git',
  'dist',
  'appdata',
  '$recycle.bin',
  'system volume information',
  '.ds_store',
  '__macosx',
  '.venv',
  'venv',
  '__pycache__',
  '.obsidian',
  '.next',
  'build',
  'coverage',
  'steamlibrary',
  'program files',
  'program files (x86)',
  'windows',
  'temp',
  'cache',
  '.braun-trash',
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

const IGNORED_FILES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

export function shouldIgnorePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const lower = seg.toLowerCase();
    if (IGNORED_SEGMENTS.has(lower)) return true;
    if (i === segments.length - 1) {
      if (IGNORED_FILES.has(lower)) return true;
      if (seg.startsWith('~$') || lower.endsWith('.tmp')) return true;
    }
  }
  return false;
}

export function isRtlText(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text);
}

export function getExtension(filename: string): string {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0) return '';
  return filename.slice(idx).toLowerCase();
}

export function getBaseStem(filename: string): string {
  const idx = filename.lastIndexOf('.');
  let stem = (idx > 0 ? filename.slice(0, idx) : filename).toLowerCase().trim();

  // Iteratively strip recovery markers, copy counters, version labels, and trailing export indices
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

export function extractJohnnyDecimal(text: string): string | null {
  const match = text.match(/\b(\d{2}\.\d{2})\b/);
  return match ? match[1] : null;
}

export function suggestJohnnyDecimal(domain: DomainLayer, para: ParaStatus): string {
  if (para === 'ARCHIVE' || domain === 'ARCHIVE_BACKUP') return '90.01';
  switch (domain) {
    case 'TASKS_PROJECTS':
      return '10.01';
    case 'FILES_ASSETS':
      return para === 'PROJECT' ? '12.01' : '22.01';
    case 'KNOWLEDGE':
      return para === 'AREA' ? '30.01' : '31.01';
    case 'TOOLS_SYSTEMS':
      return '40.01';
    default:
      return '00.01';
  }
}

export interface ParsedTextMeta {
  frontmatter: Record<string, string | string[]>;
  hashtags: string[];
  wikilinks: string[];
  keywords: string[];
  excerpt: string;
}

export function parseOfflineTextContent(content: string): ParsedTextMeta {
  const frontmatter: Record<string, string | string[]> = {};
  let body = content;

  // Extract YAML frontmatter if present
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch) {
    body = content.slice(fmMatch[0].length);
    const lines = fmMatch[1].split(/\r?\n/);
    let currentKey: string | null = null;
    for (const line of lines) {
      const listMatch = line.match(/^\s*-\s+(.+)$/);
      if (listMatch && currentKey) {
        const val = listMatch[1].trim().replace(/^["']|["']$/g, '');
        const existing = frontmatter[currentKey];
        if (Array.isArray(existing)) {
          existing.push(val);
        } else {
          frontmatter[currentKey] = [val];
        }
        continue;
      }
      const kvMatch = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (kvMatch) {
        currentKey = kvMatch[1].toLowerCase();
        const rawVal = kvMatch[2].trim();
        if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
          frontmatter[currentKey] = rawVal
            .slice(1, -1)
            .split(',')
            .map((s) => s.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean);
        } else if (rawVal) {
          frontmatter[currentKey] = rawVal.replace(/^["']|["']$/g, '');
        } else {
          frontmatter[currentKey] = [];
        }
      }
    }
  }

  // Extract [[wikilinks]]
  const wikilinks = new Set<string>();
  const wikiRegex = /\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g;
  let wm: RegExpExecArray | null;
  while ((wm = wikiRegex.exec(content)) !== null) {
    const target = wm[1].trim();
    if (target) wikilinks.add(target);
  }

  // Extract #hashtags (supports Latin + Persian characters + Persian ZWNJ \u200C)
  const hashtags = new Set<string>();
  const hashRegex = /(?:^|[\s,(])#([a-zA-Z0-9_\-\u0600-\u06FF\u200C]{2,32})/g;
  let hm: RegExpExecArray | null;
  while ((hm = hashRegex.exec(body)) !== null) {
    const tag = hm[1].toLowerCase();
    // Ignore pure hex color codes
    if (/^[0-9a-f]{3,6}$/i.test(tag)) continue;
    hashtags.add(tag);
  }

  // Semantic keyword scanning (English + Persian studio vocabulary)
  const lower = content.toLowerCase();
  const keywords: string[] = [];
  const keywordSignals: Array<[RegExp, string]> = [
    [/podcast|episode|script|transcript|پادکست/, 'podcast-article'],
    [/brand|logo|identity|typography|palette|هویت|برند|فونت/, 'branding'],
    [/prompt|workflow|ollama|agent|pipeline|automation|mcp|ابزار/, 'ai-system'],
    [/brief|deliverable|milestone|deadline|sprint|client|پروژه/, 'work-project'],
    [/evergreen|zettelkasten|synthesis|essay|note|یادداشت|منابع/, 'knowledge-base'],
    [/self-authored|essay|article|draft/, 'self-authored'],
    [/backup|deprecated|archived|legacy|آرشیو|بایگانی/, 'archive'],
  ];
  for (const [rx, kw] of keywordSignals) {
    if (rx.test(lower)) keywords.push(kw);
  }

  const excerpt = body
    .replace(/#+\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260);

  return {
    frontmatter,
    hashtags: Array.from(hashtags),
    wikilinks: Array.from(wikilinks),
    keywords,
    excerpt,
  };
}

function inferAssetRole(ext: string, pathLower: string): AssetRole {
  if (
    ['.ttf', '.otf', '.woff', '.woff2', '.glb', '.gltf', '.dxf', '.stl', '.step', '.obj', '.fbx'].includes(ext)
  ) {
    return 'Font/3D';
  }
  if (['.psd', '.psb', '.ai', '.indd', '.idml', '.afdesign', '.eps', '.aep', '.prproj', '.toe', '.tox'].includes(ext)) {
    return 'Master Source';
  }
  if (ext === '.pdf') {
    if (
      /(project|brand|client|export|final|deliverable|print|پروژه|برند)/i.test(pathLower)
    ) {
      return 'Export Deliverable';
    }
    return 'Reference';
  }
  if (pathLower.includes('ref') || pathLower.includes('mood') || pathLower.includes('inspo')) {
    return 'Reference';
  }
  if (['.svg', '.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.mp3', '.wav'].includes(ext)) {
    return pathLower.includes('export') || pathLower.includes('final') || pathLower.includes('deliverable')
      ? 'Export Deliverable'
      : 'Reference';
  }
  return 'Reference';
}

function inferBrandContext(relativePath: string): string {
  const segments = relativePath.split('/').filter(Boolean);
  for (const seg of segments) {
    const cleaned = seg.replace(/^\d{2}\.\d{2}[_\-\s]*/, '');
    if (/brand|studio|identity|client|braun|atelier|kinetik|solaris|برند|پروژه/i.test(cleaned)) {
      return cleaned.replace(/[-_]/g, ' ').trim();
    }
  }
  return segments.length > 1 ? segments[segments.length - 2].replace(/^\d{2}\.\d{2}[_\-\s]*/, '') : 'General Studio';
}

export interface RawFileInput {
  relativePath: string;
  rootName: string;
  sizeBytes: number;
  lastModified: number;
  textContent?: string;
}

export function matchFolderRule(
  folderPath: string,
  ext: string,
  rules: FolderRule[]
): FolderRule | undefined {
  return rules.find((r) => {
    if (r.folderPath !== folderPath) return false;
    if (r.extPattern === '*') return true;
    if (r.extPattern === 'media') return DAM_EXTENSIONS.has(ext);
    if (r.extPattern === 'markdown') return ext === '.md' || ext === '.txt';
    if (r.extPattern === 'config') return ext === '.json' || ext === '.yaml' || ext === '.yml';
    return r.extPattern.toLowerCase() === ext.toLowerCase();
  });
}

export function classifyRawFile(
  raw: RawFileInput,
  folderRules: FolderRule[] = []
): FileNode {
  const normalizedPath = raw.relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalizedPath.split('/').filter(Boolean);
  const name = parts[parts.length - 1] || normalizedPath;
  const folderPath = parts.length > 1 ? parts.slice(0, -1).join('/') : '';
  const ext = getExtension(name);
  const pathLower = normalizedPath.toLowerCase();

  const parsed = raw.textContent ? parseOfflineTextContent(raw.textContent) : null;
  const jdFromPath = extractJohnnyDecimal(normalizedPath);
  const jdFromFm =
    parsed && typeof parsed.frontmatter.jd === 'string'
      ? extractJohnnyDecimal(parsed.frontmatter.jd)
      : null;
  const johnnyDecimal = jdFromPath || jdFromFm;

  // Check learned folder rule first
  const matchedRule = matchFolderRule(folderPath, ext, folderRules);
  if (matchedRule) {
    const tags = new Set<string>(matchedRule.tags);
    if (parsed) {
      parsed.hashtags.forEach((t) => tags.add(t));
    }
    const isDam = DAM_EXTENSIONS.has(ext);
    return {
      id: normalizedPath,
      name,
      ext,
      relativePath: normalizedPath,
      folderPath,
      rootName: raw.rootName,
      sizeBytes: raw.sizeBytes,
      lastModified: raw.lastModified,
      domainLayer: matchedRule.domainLayer,
      paraStatus: matchedRule.paraStatus,
      johnnyDecimal,
      suggestedJd: johnnyDecimal || suggestJohnnyDecimal(matchedRule.domainLayer, matchedRule.paraStatus),
      damMeta: isDam
        ? {
            assetRole: matchedRule.assetRole || inferAssetRole(ext, pathLower),
            brandContext: inferBrandContext(normalizedPath),
            sizeBytes: raw.sizeBytes,
          }
        : undefined,
      gtdState: matchedRule.gtdState,
      tags: Array.from(tags),
      wikilinks: parsed?.wikilinks || [],
      projectRef: typeof parsed?.frontmatter.project === 'string' ? parsed.frontmatter.project : undefined,
      excerpt: parsed?.excerpt,
      confidence: 0.94,
      confidenceReason: `Matched learned folder rule (${folderPath || 'root'})`,
      locked: false,
    };
  }

  // Deterministic classification signals
  let domainLayer: DomainLayer = 'KNOWLEDGE';
  let paraStatus: ParaStatus = 'RESOURCE';
  let gtdState: GtdState = 'REFERENCE';
  let confidence = 0.42;
  const reasons: string[] = [];
  const tags = new Set<string>();

  // 1. Path & Folder structural signals (English + Persian keywords + numbered client folders)
  if (/(^|\/)(90\.|archive|backup|old|legacy|202[0-4]|deprecated|آرشیو|بایگانی)/i.test(pathLower)) {
    domainLayer = 'ARCHIVE_BACKUP';
    paraStatus = 'ARCHIVE';
    gtdState = 'DONE';
    confidence += 0.42;
    reasons.push('Archive folder path');
  } else if (/(^|\/)(10\.|11\.|12\.|01[_-]?projects?|projects?|clients?|sprint|briefs?|پروژه)/i.test(pathLower)) {
    paraStatus = 'PROJECT';
    gtdState = 'NEXT_ACTION';
    confidence += 0.28;
    reasons.push('Active project path');
  } else if (/(^|\/)\d{3}\s*[-_]/.test(pathLower)) {
    paraStatus = 'PROJECT';
    gtdState = 'NEXT_ACTION';
    confidence += 0.22;
    reasons.push('Numbered client project folder');
  } else if (/(^|\/)(20\.|21\.|22\.|02[_-]?areas?|areas?|studio|operations|brand|برند|پادکست)/i.test(pathLower)) {
    paraStatus = 'AREA';
    gtdState = 'REFERENCE';
    confidence += 0.25;
    reasons.push('Area folder structure');
  } else if (/(^|\/)(30\.|31\.|03[_-]?resources?|resources?|knowledge|notes|podcast|articles|library|منابع|یادداشت)/i.test(pathLower)) {
    paraStatus = 'RESOURCE';
    gtdState = 'REFERENCE';
    confidence += 0.26;
    reasons.push('Resource / Knowledge path');
  }

  // Persian path keyword tag hints
  if (/برند/.test(normalizedPath)) tags.add('branding');
  if (/پادکست/.test(normalizedPath)) tags.add('podcast-article');
  if (/یادداشت|منابع/.test(normalizedPath)) tags.add('knowledge-base');
  if (/پروژه/.test(normalizedPath)) tags.add('work-project');
  if (/فونت/.test(normalizedPath)) tags.add('typography');
  if (/ابزار/.test(normalizedPath)) {
    domainLayer = 'TOOLS_SYSTEMS';
    tags.add('ai-system');
    confidence += 0.18;
  }

  // 2. Extension-based Domain Layer
  const isDam = DAM_EXTENSIONS.has(ext);
  if (domainLayer !== 'ARCHIVE_BACKUP') {
    if (ext === '.toe' || ext === '.tox') {
      domainLayer = /(asset|render|visual|media|motion)/i.test(pathLower)
        ? 'FILES_ASSETS'
        : 'TOOLS_SYSTEMS';
      tags.add('ai-system');
      confidence += 0.22;
    } else if (isDam) {
      domainLayer = 'FILES_ASSETS';
      confidence += 0.14;
      if (['.psd', '.psb', '.ai', '.indd', '.idml', '.afdesign', '.eps', '.aep', '.prproj'].includes(ext)) {
        tags.add('master-file');
      }
      if (['.glb', '.gltf', '.dxf', '.stl', '.step', '.obj', '.fbx'].includes(ext)) {
        tags.add('3d-asset');
      }
      if (['.ttf', '.otf', '.woff', '.woff2'].includes(ext)) {
        tags.add('typography');
      }
      if (ext === '.pdf' && /(project|brand|client|پروژه|برند)/i.test(pathLower)) {
        tags.add('deliverable');
        confidence += 0.14;
      }
      if (pathLower.includes('brand') || pathLower.includes('logo') || normalizedPath.includes('برند')) {
        tags.add('branding');
        confidence += 0.18;
      }
    } else if (['.json', '.yaml', '.yml', '.toml', '.sh', '.py', '.ts'].includes(ext)) {
      domainLayer = 'TOOLS_SYSTEMS';
      confidence += 0.24;
      if (
        pathLower.includes('ai') ||
        pathLower.includes('workflow') ||
        pathLower.includes('prompt') ||
        pathLower.includes('ollama') ||
        normalizedPath.includes('ابزار')
      ) {
        tags.add('ai-system');
        confidence += 0.16;
      }
    } else if (['.md', '.txt'].includes(ext)) {
      if (/(brief|task|todo|sprint|roadmap|milestone|checklist|action|پروژه)/i.test(name)) {
        domainLayer = 'TASKS_PROJECTS';
        paraStatus = 'PROJECT';
        gtdState = 'NEXT_ACTION';
        tags.add('work-project');
        confidence += 0.3;
        reasons.push('Project brief/task filename');
      } else {
        domainLayer = 'KNOWLEDGE';
        confidence += 0.12;
      }
    } else if (['.zip', '.tar', '.gz', '.7z', '.bak'].includes(ext)) {
      domainLayer = 'ARCHIVE_BACKUP';
      paraStatus = 'ARCHIVE';
      gtdState = 'DONE';
      confidence += 0.35;
    }
  }

  // 3. Johnny Decimal boosts confidence
  if (johnnyDecimal) {
    confidence += 0.16;
    reasons.push(`JD ${johnnyDecimal}`);
  }

  // 4. Frontmatter & content signals
  let projectRef: string | undefined;
  if (parsed) {
    const fm = parsed.frontmatter;
    if (Array.isArray(fm.tags)) {
      fm.tags.forEach((t) => tags.add(t.toLowerCase()));
      confidence += 0.18;
      reasons.push('YAML tags');
    } else if (typeof fm.tags === 'string') {
      fm.tags.split(',').forEach((t) => t.trim() && tags.add(t.trim().toLowerCase()));
      confidence += 0.16;
    }

    if (typeof fm.para === 'string') {
      const p = fm.para.toUpperCase();
      if (p.startsWith('PROJ')) paraStatus = 'PROJECT';
      else if (p.startsWith('AREA')) paraStatus = 'AREA';
      else if (p.startsWith('RES')) paraStatus = 'RESOURCE';
      else if (p.startsWith('ARC')) paraStatus = 'ARCHIVE';
      confidence += 0.22;
      reasons.push('YAML PARA');
    }

    if (typeof fm.type === 'string') {
      const t = fm.type.toLowerCase();
      if (t.includes('podcast') || t.includes('article')) {
        domainLayer = 'KNOWLEDGE';
        tags.add('podcast-article');
        tags.add('self-authored');
        confidence += 0.2;
      } else if (t.includes('brief') || t.includes('task') || t.includes('project')) {
        domainLayer = 'TASKS_PROJECTS';
        paraStatus = 'PROJECT';
        gtdState = 'NEXT_ACTION';
        confidence += 0.2;
      } else if (t.includes('tool') || t.includes('system') || t.includes('workflow')) {
        domainLayer = 'TOOLS_SYSTEMS';
        tags.add('ai-system');
        confidence += 0.2;
      } else if (t.includes('note') || t.includes('knowledge')) {
        domainLayer = 'KNOWLEDGE';
        tags.add('knowledge-base');
        confidence += 0.18;
      }
    }

    if (typeof fm.project === 'string') {
      projectRef = fm.project;
      tags.add('work-project');
      confidence += 0.12;
    }

    parsed.hashtags.forEach((h) => tags.add(h));
    if (parsed.hashtags.length > 0) confidence += 0.08;
    if (parsed.wikilinks.length > 0) confidence += 0.08;
    parsed.keywords.forEach((k) => {
      if (k !== 'archive') tags.add(k);
    });
  }

  // 5. Ambiguity penalties for vague inbox/unsorted filenames lacking structure
  const isVagueFolder = !folderPath || /(^|\/)(inbox|unsorted|misc|desktop|downloads|temp|scratch|new folder)/i.test(folderPath);
  const isVagueName = /(draft|concept|untitled|temp|misc|notes|test|sketch|v\d+|scan|img_\d+|capture)/i.test(name);
  const hasFrontmatter = Boolean(parsed && Object.keys(parsed.frontmatter).length > 0);

  if (isVagueFolder && !johnnyDecimal && !hasFrontmatter) {
    confidence = Math.min(confidence, 0.54);
    gtdState = 'INBOX_CLARIFY';
    reasons.push('Unstructured folder / missing frontmatter');
  }
  if (isVagueName && !johnnyDecimal && !hasFrontmatter) {
    confidence = Math.min(confidence, 0.52);
    gtdState = 'INBOX_CLARIFY';
    reasons.push('Ambiguous filename');
  }

  confidence = Math.max(0.18, Math.min(0.99, Number(confidence.toFixed(2))));

  const damMeta = isDam
    ? {
        assetRole: inferAssetRole(ext, pathLower),
        brandContext: inferBrandContext(normalizedPath),
        sizeBytes: raw.sizeBytes,
      }
    : undefined;

  return {
    id: normalizedPath,
    name,
    ext,
    relativePath: normalizedPath,
    folderPath,
    rootName: raw.rootName,
    sizeBytes: raw.sizeBytes,
    lastModified: raw.lastModified,
    domainLayer,
    paraStatus,
    johnnyDecimal,
    suggestedJd: johnnyDecimal || suggestJohnnyDecimal(domainLayer, paraStatus),
    damMeta,
    gtdState,
    tags: Array.from(tags),
    wikilinks: parsed?.wikilinks || [],
    projectRef,
    excerpt: parsed?.excerpt,
    confidence,
    confidenceReason: reasons.length > 0 ? reasons.join(' · ') : 'Heuristic extension match',
    locked: false,
  };
}

export function buildGraphEdges(
  nodes: FileNode[],
  manualLinks: ManualLink[],
  includeTagEdges: boolean,
  persistedRelationships?: SemanticRelationship[]
): GraphEdge[] {
  const edges: GraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const nodeById = new Map<string, FileNode>();
  const nodeByNameLower = new Map<string, FileNode>();
  const nodeByBareNameLower = new Map<string, FileNode>();

  for (const n of nodes) {
    nodeById.set(n.id, n);
    nodeByNameLower.set(n.name.toLowerCase(), n);
    const bare = n.ext ? n.name.slice(0, -n.ext.length).toLowerCase() : n.name.toLowerCase();
    nodeByBareNameLower.set(bare, n);
  }

  // Run Phase 5 SemanticRelationship discovery to enrich edges with types, confidence, evidence,
  // and honor any human REJECTED suppressions cleanly.
  const discovered = discoverSemanticRelationships(nodes, manualLinks, {
    includeTagRelationships: includeTagEdges,
    existingRelationships: persistedRelationships,
  });

  const relByManualId = new Map<string, SemanticRelationship>();
  const relByUnorderedPair = new Map<string, SemanticRelationship[]>();
  for (const rel of discovered.relationships) {
    if (rel.manualLinkId) relByManualId.set(rel.manualLinkId, rel);
    const uKey =
      rel.sourceId < rel.targetId
        ? `${rel.sourceId}|${rel.targetId}`
        : `${rel.targetId}|${rel.sourceId}`;
    const list = relByUnorderedPair.get(uKey) ?? [];
    list.push(rel);
    relByUnorderedPair.set(uKey, list);
  }

  const findMatchingSemanticRel = (
    source: string,
    target: string,
    kind: GraphEdge['kind'],
    manualLinkId?: string
  ): SemanticRelationship | undefined => {
    if (manualLinkId && relByManualId.has(manualLinkId)) {
      return relByManualId.get(manualLinkId);
    }
    const uKey = source < target ? `${source}|${target}` : `${target}|${source}`;
    const candidates = relByUnorderedPair.get(uKey);
    if (!candidates || candidates.length === 0) return undefined;

    const preferredTypes: Record<GraphEdge['kind'], SemanticRelationship['type'][]> = {
      manual: ['PART_OF', 'DERIVED_FROM', 'REFERENCES'],
      wikilink: ['REFERENCES'],
      stem: ['VERSION_OF', 'DERIVED_FROM', 'SAME_PROJECT', 'DUPLICATE_OF'],
      johnny_decimal: ['SAME_PROJECT', 'CONTAINS', 'DEPENDS_ON'],
      tag: ['SAME_TOPIC', 'RELATED_TO'],
    };

    const types = preferredTypes[kind] ?? [];
    return candidates.find((c) => types.includes(c.type)) ?? candidates[0];
  };

  const addEdge = (
    source: string,
    target: string,
    kind: GraphEdge['kind'],
    hard: boolean,
    label?: string,
    manualLinkId?: string,
    explicitRel?: SemanticRelationship
  ) => {
    if (source === target) return;
    if (!nodeById.has(source) || !nodeById.has(target)) return;

    const matchedRel = explicitRel ?? findMatchingSemanticRel(source, target, kind, manualLinkId);
    // Honor human REJECTED relationships by suppressing them from canvas edges
    if (matchedRel && matchedRel.state === 'REJECTED') return;

    const pairKey =
      kind === 'manual'
        ? `m:${source}->${target}:${label}`
        : `${kind}:${source < target ? `${source}|${target}` : `${target}|${source}`}`;
    if (edgeKeys.has(pairKey)) return;
    edgeKeys.add(pairKey);
    edges.push({
      id: pairKey,
      source,
      target,
      kind,
      hard,
      label,
      manualLinkId,
      ...(matchedRel
        ? {
            relationshipId: matchedRel.id,
            semanticType: matchedRel.type,
            state: matchedRel.state,
            confidence: matchedRel.confidence,
            evidence: matchedRel.evidence,
          }
        : {}),
    });
  };

  // 1. Manual user links (highest priority, solid)
  for (const ml of manualLinks) {
    addEdge(ml.sourceId, ml.targetId, 'manual', true, ml.relation, ml.id);
  }

  // 2. Markdown [[wikilinks]] (solid)
  for (const n of nodes) {
    for (const wl of n.wikilinks) {
      const clean = wl.toLowerCase().trim();
      const target =
        nodeById.get(wl) ||
        nodeByNameLower.get(clean) ||
        nodeByBareNameLower.get(clean) ||
        nodes.find((candidate) => candidate.relativePath.toLowerCase().endsWith(`/${clean}`) || candidate.relativePath.toLowerCase().endsWith(`/${clean}.md`));
      if (target) {
        addEdge(n.id, target.id, 'wikilink', true, 'wikilink');
      }
    }
  }

  // 3. Shared Project Stem (Star-Hub topology, no all-to-all K_n cliques) (solid)
  const stemGroups = new Map<string, FileNode[]>();
  for (const n of nodes) {
    const stem = getBaseStem(n.name);
    if (stem.length >= 4 && !GENERIC_SINGLE_WORD_STEMS.has(stem)) {
      const arr = stemGroups.get(stem) || [];
      arr.push(n);
      stemGroups.set(stem, arr);
    } else if (stem.length >= 4 && GENERIC_SINGLE_WORD_STEMS.has(stem)) {
      // Still allow generic stems strictly inside the same non-dump folder or matching JD
      const arr = stemGroups.get(stem) || [];
      arr.push(n);
      stemGroups.set(stem, arr);
    }
  }

  const masterHubScore = (n: FileNode): number => {
    let score = 0;
    const isRecovered = /\[recovered\]/i.test(n.name);
    if (!isRecovered) score += 20;
    if (['.psd', '.psb', '.ai', '.indd', '.idml', '.afdesign'].includes(n.ext)) score += 12;
    else if (n.ext === '.md') score += 10;
    else if (n.ext === '.pdf') score += 5;
    return score;
  };

  for (const [stem, group] of stemGroups) {
    if (group.length < 2) continue;
    const isDistinctMultiWord =
      /[-_\s]/.test(stem) && !GENERIC_SINGLE_WORD_STEMS.has(stem);

    // Partition into valid locality clusters (same non-dump folder, same JD, or distinct multi-word stem)
    const buckets = new Map<string, FileNode[]>();
    if (isDistinctMultiWord && group.length <= 16) {
      buckets.set('multiword', group);
    } else {
      for (const n of group) {
        if (n.johnnyDecimal) {
          const key = `jd:${n.johnnyDecimal}`;
          const arr = buckets.get(key) || [];
          arr.push(n);
          buckets.set(key, arr);
        } else if (n.folderPath && !DUMP_FOLDER_RX.test(n.folderPath)) {
          const key = `dir:${n.folderPath}`;
          const arr = buckets.get(key) || [];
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
      const masterHub = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        addEdge(masterHub.id, sorted[i].id, 'stem', true, `stem:${stem}`);
      }
    }
  }

  // 4. Shared Johnny Decimal AC.ID (solid — connect as clean hub/chain to avoid dense cliques)
  const jdGroups = new Map<string, FileNode[]>();
  for (const n of nodes) {
    if (n.johnnyDecimal) {
      const arr = jdGroups.get(n.johnnyDecimal) || [];
      arr.push(n);
      jdGroups.set(n.johnnyDecimal, arr);
    }
  }
  for (const [jd, group] of jdGroups) {
    if (group.length > 1) {
      const sorted = [...group].sort((a, b) => {
        const score = (x: FileNode) =>
          (x.domainLayer === 'TASKS_PROJECTS' ? 3 : x.ext === '.md' ? 2 : x.ext === '.psd' ? 1 : 0);
        return score(b) - score(a);
      });
      const hub = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        addEdge(hub.id, sorted[i].id, 'johnny_decimal', true, `JD ${jd}`);
      }
    }
  }

  // 5. Scalable Locality-Aware Top-2 Tag Links (IDF-weighted, no 12-file cliff, O(N) edges)
  if (includeTagEdges && nodes.length > 1) {
    const tagFreq = new Map<string, number>();
    const tagToNodes = new Map<string, FileNode[]>();

    for (const n of nodes) {
      for (const tag of n.tags) {
        tagFreq.set(tag, (tagFreq.get(tag) || 0) + 1);
      }
    }

    const maxAllowedFreq = nodes.length <= 10 ? nodes.length : Math.floor(nodes.length * 0.65);

    for (const n of nodes) {
      for (const tag of n.tags) {
        const freq = tagFreq.get(tag) || 0;
        if (freq >= 2 && freq <= maxAllowedFreq) {
          const list = tagToNodes.get(tag) || [];
          list.push(n);
          tagToNodes.set(tag, list);
        }
      }
    }

    for (const a of nodes) {
      const validTags = a.tags.filter((t) => {
        const f = tagFreq.get(t) || 0;
        return f >= 2 && f <= maxAllowedFreq;
      });
      if (validTags.length === 0) continue;

      const peerScores = new Map<string, { score: number; bestTag: string; bestTagWeight: number }>();

      for (const tag of validTags) {
        const freq = tagFreq.get(tag) || 2;
        const idfWeight = 1 / Math.log2(freq + 2);
        const peers = tagToNodes.get(tag);
        if (!peers) continue;

        for (const b of peers) {
          if (b.id === a.id) continue;
          let entry = peerScores.get(b.id);
          if (!entry) {
            let bonus = 0;
            if (a.folderPath && a.folderPath === b.folderPath) bonus += 0.45;
            if (a.paraStatus === b.paraStatus) bonus += 0.35;
            entry = { score: bonus, bestTag: tag, bestTagWeight: 0 };
            peerScores.set(b.id, entry);
          }
          entry.score += idfWeight;
          if (idfWeight > entry.bestTagWeight) {
            entry.bestTagWeight = idfWeight;
            entry.bestTag = tag;
          }
        }
      }

      if (peerScores.size === 0) continue;

      const topPeers = Array.from(peerScores.entries())
        .sort((x, y) => y[1].score - x[1].score || x[0].localeCompare(y[0]))
        .slice(0, 2);

      for (const [peerId, info] of topPeers) {
        addEdge(a.id, peerId, 'tag', false, `#${info.bestTag}`);
      }
    }
  }

  // 6. Project high-signal semantic-only relationships (DUPLICATE_OF, DEPENDS_ON, shared projectRef)
  // that do not already have an edge connecting the same pair.
  const coveredPairs = new Set<string>(
    edges.map((e) => (e.source < e.target ? `${e.source}|${e.target}` : `${e.target}|${e.source}`))
  );
  for (const rel of discovered.relationships) {
    if (rel.state === 'REJECTED') continue;
    if (rel.type !== 'DUPLICATE_OF' && rel.type !== 'DEPENDS_ON' && rel.type !== 'SAME_PROJECT') {
      continue;
    }
    const uKey =
      rel.sourceId < rel.targetId
        ? `${rel.sourceId}|${rel.targetId}`
        : `${rel.targetId}|${rel.sourceId}`;
    if (coveredPairs.has(uKey)) continue;
    const projected = mapSemanticTypeToLegacyEdgeKind(rel);
    addEdge(rel.sourceId, rel.targetId, projected.kind, projected.hard, projected.label, rel.manualLinkId, rel);
    coveredPairs.add(uKey);
  }

  return edges;
}

function getJdDecade(domain: DomainLayer, para: ParaStatus): number {
  if (para === 'ARCHIVE' || domain === 'ARCHIVE_BACKUP') return 90;
  if (domain === 'TOOLS_SYSTEMS') return 40;
  if (para === 'PROJECT' || domain === 'TASKS_PROJECTS') return 10;
  if (para === 'AREA') return 20;
  return 30;
}

export function assignDynamicSuggestedJd(nodes: FileNode[]): FileNode[] {
  // 1. Collect existing folder-level extracted JD codes
  const folderJdMap = new Map<string, string>();
  const decadeMaxMap = new Map<number, { ac: number; id: number }>();

  for (const n of nodes) {
    if (!n.johnnyDecimal) continue;
    const match = n.johnnyDecimal.match(/^(\d{2})\.(\d{2})$/);
    if (!match) continue;
    const ac = parseInt(match[1], 10);
    const id = parseInt(match[2], 10);
    const decade = Math.floor(ac / 10) * 10;

    if (n.folderPath && !folderJdMap.has(n.folderPath)) {
      folderJdMap.set(n.folderPath, n.johnnyDecimal);
    }

    const cur = decadeMaxMap.get(decade);
    if (!cur || ac > cur.ac || (ac === cur.ac && id > cur.id)) {
      decadeMaxMap.set(decade, { ac, id });
    }
  }

  // Track next available sequential code per decade
  const nextByDecade = new Map<number, { ac: number; id: number }>();
  const allocateNext = (decade: number): string => {
    let cursor = nextByDecade.get(decade);
    if (!cursor) {
      const existingMax = decadeMaxMap.get(decade);
      if (existingMax) {
        cursor = { ac: existingMax.ac, id: existingMax.id };
      } else {
        cursor = { ac: decade, id: 0 };
      }
    }
    let nextAc = cursor.ac;
    let nextId = cursor.id + 1;
    if (nextId > 99) {
      nextAc = Math.min(decade + 9, nextAc + 1);
      nextId = 1;
    }
    nextByDecade.set(decade, { ac: nextAc, id: nextId });
    return `${String(nextAc).padStart(2, '0')}.${String(nextId).padStart(2, '0')}`;
  };

  // Assign consistent sequential codes per folder+decade
  const allocatedFolderJd = new Map<string, string>();

  return nodes.map((n) => {
    if (n.johnnyDecimal) {
      return n.suggestedJd === n.johnnyDecimal ? n : { ...n, suggestedJd: n.johnnyDecimal };
    }
    if (n.folderPath && folderJdMap.has(n.folderPath)) {
      const inherited = folderJdMap.get(n.folderPath)!;
      return n.suggestedJd === inherited ? n : { ...n, suggestedJd: inherited };
    }
    const decade = getJdDecade(n.domainLayer, n.paraStatus);
    const allocKey = `${decade}::${n.folderPath || n.id}`;
    let suggested = allocatedFolderJd.get(allocKey);
    if (!suggested) {
      suggested = allocateNext(decade);
      allocatedFolderJd.set(allocKey, suggested);
    }
    return n.suggestedJd === suggested ? n : { ...n, suggestedJd: suggested };
  });
}

export function buildClarificationQuestion(node: FileNode): ClarificationQuestion {
  const isDam = DAM_EXTENSIONS.has(node.ext);
  const isText = node.ext === '.md' || node.ext === '.txt';
  const isConfig = node.ext === '.json' || node.ext === '.yaml' || node.ext === '.yml';

  if (isDam) {
    return {
      prompt: `What is '${node.name}'?`,
      extGroup: node.ext || 'media',
      suggestedTags: ['branding', 'master-file', 'deliverable', '3d-asset', 'work-project'],
      options: [
        {
          key: '1',
          label: 'Client Branding Project',
          description: 'Active project asset in DAM',
          domainLayer: 'FILES_ASSETS',
          paraStatus: 'PROJECT',
          gtdState: 'NEXT_ACTION',
          assetRole: ['.psd', '.ai'].includes(node.ext) ? 'Master Source' : 'Export Deliverable',
          defaultTags: ['branding', 'work-project'],
        },
        {
          key: '2',
          label: 'Studio Design Asset',
          description: 'Reusable Area brand/design library',
          domainLayer: 'FILES_ASSETS',
          paraStatus: 'AREA',
          gtdState: 'REFERENCE',
          assetRole: ['.psd', '.ai'].includes(node.ext) ? 'Master Source' : 'Reference',
          defaultTags: ['design-system', 'master-file'],
        },
        {
          key: '3',
          label: 'Personal Practice / Reference',
          description: 'Resource moodboard or study',
          domainLayer: 'FILES_ASSETS',
          paraStatus: 'RESOURCE',
          gtdState: 'REFERENCE',
          assetRole: 'Reference',
          defaultTags: ['self-authored'],
        },
        {
          key: '4',
          label: 'Archive / Superseded',
          description: 'Completed or old version',
          domainLayer: 'ARCHIVE_BACKUP',
          paraStatus: 'ARCHIVE',
          gtdState: 'DONE',
          assetRole: 'Reference',
          defaultTags: ['archive-2025'],
        },
      ],
    };
  }

  if (isText) {
    return {
      prompt: `How does '${node.name}' fit your system?`,
      extGroup: 'markdown',
      suggestedTags: ['self-authored', 'knowledge-base', 'podcast-article', 'client-brief', 'work-project'],
      options: [
        {
          key: '1',
          label: 'Self-Authored Knowledge Note',
          description: 'Evergreen personal reference',
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'RESOURCE',
          gtdState: 'REFERENCE',
          defaultTags: ['self-authored', 'knowledge-base'],
        },
        {
          key: '2',
          label: 'Podcast Script / Article',
          description: 'Editorial writing in Areas',
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'AREA',
          gtdState: 'NEXT_ACTION',
          defaultTags: ['podcast-article', 'self-authored'],
        },
        {
          key: '3',
          label: 'Project Task / Brief',
          description: 'Actionable project deliverable',
          domainLayer: 'TASKS_PROJECTS',
          paraStatus: 'PROJECT',
          gtdState: 'NEXT_ACTION',
          defaultTags: ['work-project', 'client-brief'],
        },
        {
          key: '4',
          label: 'Archive Old Draft',
          description: 'Move out of active graph spine',
          domainLayer: 'ARCHIVE_BACKUP',
          paraStatus: 'ARCHIVE',
          gtdState: 'DONE',
          defaultTags: ['archive-2025'],
        },
      ],
    };
  }

  if (isConfig) {
    return {
      prompt: `What role does '${node.name}' play?`,
      extGroup: 'config',
      suggestedTags: ['ai-system', 'design-system', 'work-project'],
      options: [
        {
          key: '1',
          label: 'AI Workflow / Automation',
          description: 'Active tool or agent pipeline',
          domainLayer: 'TOOLS_SYSTEMS',
          paraStatus: 'AREA',
          gtdState: 'REFERENCE',
          defaultTags: ['ai-system'],
        },
        {
          key: '2',
          label: 'Project Build / App Config',
          description: 'Tied to an active deliverable',
          domainLayer: 'TOOLS_SYSTEMS',
          paraStatus: 'PROJECT',
          gtdState: 'NEXT_ACTION',
          defaultTags: ['work-project'],
        },
        {
          key: '3',
          label: 'Reference Schema / Preset',
          description: 'Reusable system template',
          domainLayer: 'KNOWLEDGE',
          paraStatus: 'RESOURCE',
          gtdState: 'REFERENCE',
          defaultTags: ['design-system'],
        },
        {
          key: '4',
          label: 'Legacy Backup Config',
          description: 'Historical archive',
          domainLayer: 'ARCHIVE_BACKUP',
          paraStatus: 'ARCHIVE',
          gtdState: 'DONE',
          defaultTags: ['archive-2025'],
        },
      ],
    };
  }

  return {
    prompt: `Classify '${node.name}' in your workspace:`,
    extGroup: node.ext || '*',
    suggestedTags: ['work-project', 'knowledge-base', 'ai-system', 'branding'],
    options: [
      {
        key: '1',
        label: 'Active Project File',
        description: 'Part of a current deadline',
        domainLayer: 'TASKS_PROJECTS',
        paraStatus: 'PROJECT',
        gtdState: 'NEXT_ACTION',
        defaultTags: ['work-project'],
      },
      {
        key: '2',
        label: 'Knowledge / Reference',
        description: 'Ongoing research & library',
        domainLayer: 'KNOWLEDGE',
        paraStatus: 'RESOURCE',
        gtdState: 'REFERENCE',
        defaultTags: ['knowledge-base'],
      },
      {
        key: '3',
        label: 'System / Utility Tool',
        description: 'Software, script, or workflow',
        domainLayer: 'TOOLS_SYSTEMS',
        paraStatus: 'AREA',
        gtdState: 'REFERENCE',
        defaultTags: ['ai-system'],
      },
      {
        key: '4',
        label: 'Archive & Backup',
        description: 'Cold storage',
        domainLayer: 'ARCHIVE_BACKUP',
        paraStatus: 'ARCHIVE',
        gtdState: 'DONE',
        defaultTags: ['archive-2025'],
      },
    ],
  };
}

export async function classifyNodeWithOllama(
  node: FileNode,
  config: OllamaConfig
): Promise<{
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  gtdState: GtdState;
  tags: string[];
  reason?: string;
  confidence?: number;
}> {
  const proposal = await proposeClassificationWithOllama(node, config);
  return {
    domainLayer: proposal.domainLayer,
    paraStatus: proposal.paraStatus,
    gtdState: proposal.gtdState,
    tags: proposal.tags,
    reason: proposal.reason,
    confidence: proposal.confidence,
  };
}
