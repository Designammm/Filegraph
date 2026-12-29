import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Eye,
  FileSearch,
  FolderOutput,
  Link2,
  Lock,
  Pin,
  PinOff,
  Plus,
  Sparkles,
  Trash2,
  Unlock,
  Unlink,
  X,
} from 'lucide-react';
import {
  AssetPreviewResult,
  extractAssetPreview,
  isPreviewableExtension,
} from '../engine/adobePreview';
import { isRtlText } from '../engine/classifier';
import {
  computeIntendedLayerDestination,
  evaluateFileOrganizationStatus,
} from '../engine/filesystemOps';
import {
  AssetRole,
  DEFAULT_ORGANIZATION_CONFIG,
  DOMAIN_META,
  DomainLayer,
  FileNode,
  GraphEdge,
  GTD_META,
  GtdState,
  ManualLink,
  ManualLinkType,
  OperationPlan,
  OrganizationConfig,
  PARA_META,
  ParaStatus,
  SemanticRelationship,
  ThemeMode,
} from '../types/graph';

interface NodeInspectorProps {
  node: FileNode;
  allNodes: FileNode[];
  edges: GraphEdge[];
  manualLinks: ManualLink[];
  relationships?: SemanticRelationship[];
  globalTags: string[];
  theme: ThemeMode;
  getSessionFile?: (relativePath: string) => Promise<File> | null;
  onClose: () => void;
  onUpdateNode: (id: string, patch: Partial<FileNode>) => void;
  onAddGlobalTag: (tag: string) => void;
  onAddManualLink: (sourceId: string, targetId: string, relation: ManualLinkType) => void;
  onDeleteManualLink: (linkId: string) => void;
  onAcceptRelationship?: (relationshipId: string) => void;
  onRejectRelationship?: (relationshipId: string) => void;
  onFocusNode: (id: string) => void;
  organizationConfig?: OrganizationConfig;
  operationPlans?: OperationPlan[];
  hasLiveWriteHandle?: boolean;
  onOrganizeNodeToLayer?: (nodeId: string) => void;
  onRemoveFromGraphOnly?: (nodeId: string) => void;
  onMoveToVaultTrash?: (nodeId: string) => void;
  onPermanentDeleteNode?: (nodeId: string, confirmedIrreversible: boolean) => void;
}

const DOMAIN_LIST: DomainLayer[] = [
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];

const PARA_LIST: ParaStatus[] = ['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'];

const GTD_LIST: GtdState[] = [
  'INBOX_CLARIFY',
  'NEXT_ACTION',
  'WAITING',
  'REFERENCE',
  'DONE',
];

const ASSET_ROLES: AssetRole[] = [
  'Master Source',
  'Export Deliverable',
  'Reference',
  'Font/3D',
];

const LINK_RELATIONS: ManualLinkType[] = [
  'belongs-to-project',
  'derived-from',
  'references',
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDate(ts: number): string {
  try {
    return new Date(ts).toISOString().slice(0, 10);
  } catch {
    return '—';
  }
}

export const NodeInspector: React.FC<NodeInspectorProps> = ({
  node,
  allNodes,
  edges,
  manualLinks,
  relationships = [],
  globalTags,
  theme,
  getSessionFile,
  onClose,
  onUpdateNode,
  onAddGlobalTag,
  onAddManualLink,
  onDeleteManualLink,
  onAcceptRelationship,
  onRejectRelationship,
  onFocusNode,
  organizationConfig = DEFAULT_ORGANIZATION_CONFIG,
  operationPlans = [],
  hasLiveWriteHandle = false,
  onOrganizeNodeToLayer,
  onRemoveFromGraphOnly,
  onMoveToVaultTrash,
  onPermanentDeleteNode,
}) => {
  const [confirmPermanentDelete, setConfirmPermanentDelete] = useState(false);
  const [acknowledgedIrreversible, setAcknowledgedIrreversible] = useState(false);

  useEffect(() => {
    setConfirmPermanentDelete(false);
    setAcknowledgedIrreversible(false);
  }, [node.id]);

  const orgEvaluation = useMemo(
    () => evaluateFileOrganizationStatus(node, organizationConfig, operationPlans),
    [node, organizationConfig, operationPlans]
  );
  const orgStatus = orgEvaluation.status;
  const intendedDestination = orgEvaluation.intendedDestinationPath;

  const [tagInput, setTagInput] = useState('');
  const [jdDraft, setJdDraft] = useState(node.johnnyDecimal || '');
  const [linkTargetQuery, setLinkTargetQuery] = useState('');
  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [linkRelation, setLinkRelation] = useState<ManualLinkType>('belongs-to-project');
  const [copiedPath, setCopiedPath] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);

  // Offline Adobe & Studio Binary Preview state
  const [preview, setPreview] = useState<AssetPreviewResult | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [hasSessionAccessor, setHasSessionAccessor] = useState(false);
  const [showVectorPdfInline, setShowVectorPdfInline] = useState(false);
  const [imgDimensions, setImgDimensions] = useState<{ w: number; h: number } | null>(null);

  const previewable = isPreviewableExtension(node.ext);

  // Keep drafts synced when switching inspected nodes
  useEffect(() => {
    setJdDraft(node.johnnyDecimal || '');
    setTagInput('');
    setLinkTargetQuery('');
    setSelectedTargetId('');
    setEvidenceOpen(false);
    setCopiedPath(false);
    setShowVectorPdfInline(false);
  }, [node.id, node.johnnyDecimal]);

  // Lazily parse binary studio / media / font asset via session handle with strict blob URL cleanup
  useEffect(() => {
    let cancelled = false;
    let activeResult: AssetPreviewResult | null = null;

    setPreview(null);
    setImgDimensions(null);
    setShowVectorPdfInline(false);

    if (!previewable || !getSessionFile) {
      setHasSessionAccessor(false);
      setLoadingPreview(false);
      return;
    }

    const filePromise = getSessionFile(node.relativePath);
    if (!filePromise) {
      setHasSessionAccessor(false);
      setLoadingPreview(false);
      return;
    }

    setHasSessionAccessor(true);
    setLoadingPreview(true);

    filePromise
      .then((file) => {
        if (cancelled) return null;
        return extractAssetPreview(file, node.ext);
      })
      .then((res) => {
        if (!res) return;
        if (cancelled) {
          res.dispose();
          return;
        }
        activeResult = res;
        setPreview(res);
      })
      .catch(() => {
        if (!cancelled) {
          setPreview(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingPreview(false);
        }
      });

    return () => {
      cancelled = true;
      if (activeResult) {
        activeResult.dispose();
        activeResult = null;
      }
    };
  }, [node.id, node.relativePath, node.ext, previewable, getSessionFile]);

  const newXmpTags = useMemo(() => {
    if (!preview || preview.xmpTags.length === 0) return [];
    const existing = new Set(node.tags.map((t) => t.toLowerCase()));
    return preview.xmpTags.filter((t) => !existing.has(t.toLowerCase()));
  }, [preview, node.tags]);

  const handleImportXmpTags = () => {
    if (newXmpTags.length === 0) return;
    const merged = Array.from(new Set([...node.tags, ...newXmpTags]));
    onUpdateNode(node.id, {
      tags: merged,
      confidence: Math.max(node.confidence, 0.9),
    });
    newXmpTags.forEach((t) => onAddGlobalTag(t));
  };

  const handleCopyPath = async () => {
    try {
      await navigator.clipboard.writeText(node.relativePath);
      setCopiedPath(true);
      window.setTimeout(() => setCopiedPath(false), 1500);
    } catch {
      // Clipboard API unavailable in restricted context
    }
  };

  const domainInfo = DOMAIN_META[node.domainLayer];
  const domainHex = theme === 'crt80' ? domainInfo.crtHex : domainInfo.ramsHex;
  const rtlName = isRtlText(node.name);

  const tagSuggestions = useMemo(() => {
    const q = tagInput.trim().toLowerCase();
    return globalTags
      .filter((t) => !node.tags.includes(t))
      .filter((t) => (!q ? true : t.toLowerCase().includes(q)))
      .slice(0, 8);
  }, [globalTags, node.tags, tagInput]);

  const neighborEdges = useMemo(() => {
    const nodeById = new Map(allNodes.map((n) => [n.id, n]));
    return edges
      .filter((e) => e.source === node.id || e.target === node.id)
      .map((e) => {
        const otherId = e.source === node.id ? e.target : e.source;
        return {
          edge: e,
          other: nodeById.get(otherId),
        };
      })
      .filter((x): x is { edge: GraphEdge; other: FileNode } => Boolean(x.other));
  }, [edges, allNodes, node.id]);

  const linkCandidates = useMemo(() => {
    const q = linkTargetQuery.trim().toLowerCase();
    return allNodes
      .filter((n) => n.id !== node.id)
      .filter(
        (n) =>
          !q ||
          n.name.toLowerCase().includes(q) ||
          n.relativePath.toLowerCase().includes(q)
      )
      .slice(0, 12);
  }, [allNodes, node.id, linkTargetQuery]);

  const attachTag = (raw: string) => {
    const clean = raw.trim().replace(/^#/, '').toLowerCase();
    if (!clean) return;
    if (!node.tags.includes(clean)) {
      onUpdateNode(node.id, { tags: [...node.tags, clean], confidence: Math.max(node.confidence, 0.9) });
    }
    onAddGlobalTag(clean);
    setTagInput('');
  };

  const removeTag = (tag: string) => {
    onUpdateNode(node.id, { tags: node.tags.filter((t) => t !== tag) });
  };

  const commitJd = () => {
    const trimmed = jdDraft.trim();
    if (!trimmed) {
      onUpdateNode(node.id, { johnnyDecimal: null });
      return;
    }
    onUpdateNode(node.id, {
      johnnyDecimal: trimmed,
      suggestedJd: trimmed,
      confidence: Math.max(node.confidence, 0.92),
    });
  };

  const handleCreateLink = () => {
    const target = selectedTargetId || linkCandidates[0]?.id;
    if (!target) return;
    onAddManualLink(node.id, target, linkRelation);
    setSelectedTargetId('');
    setLinkTargetQuery('');
  };

  const nodeManualLinks = useMemo(
    () => manualLinks.filter((ml) => ml.sourceId === node.id || ml.targetId === node.id),
    [manualLinks, node.id]
  );

  return (
    <aside
      className="fixed top-4 right-4 bottom-16 z-30 w-[356px] max-w-[calc(100vw-2rem)] braun-panel rounded-[4px] flex flex-col overflow-hidden"
      aria-label="Selected file inspector"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-[var(--border-hairline)] flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span
              className="w-2.5 h-2.5 rounded-full shrink-0"
              style={{ backgroundColor: domainHex }}
              aria-hidden="true"
            />
            <h2
              dir={rtlName ? 'rtl' : 'ltr'}
              className="text-[14px] font-semibold text-[var(--text-primary)] truncate"
              title={node.name}
            >
              {node.name}
            </h2>
          </div>
          <div className="mt-1 flex items-start justify-between gap-2">
            <p
              dir="auto"
              className="text-[11px] font-mono-tabular text-[var(--text-muted)] break-all leading-snug"
            >
              {node.relativePath}
            </p>
            <button
              type="button"
              onClick={handleCopyPath}
              className="braun-btn h-5 px-1.5 text-[9px] font-mono-tabular shrink-0"
              title="Copy relative file path"
            >
              {copiedPath ? (
                <>
                  <Check className="w-2.5 h-2.5" />
                  <span>COPIED</span>
                </>
              ) : (
                <>
                  <Copy className="w-2.5 h-2.5" />
                  <span>COPY PATH</span>
                </>
              )}
            </button>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="braun-btn w-7 h-7 p-0 shrink-0"
          aria-label="Close inspector"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Scrollable Inspector Body */}
      <div className="flex-1 overflow-y-auto braun-scroll p-4 space-y-4">
        {/* Recessed Hardware ASSET VIEWPORT (PSD/PSB, AI/INDD/EPS/PDF, Images, Audio/Video, Fonts) */}
        {previewable && (
          <div className="braun-well rounded-[3px] p-2.5 space-y-2 border border-[var(--border-hairline)]">
            <div className="flex items-center justify-between gap-2 text-[10px] font-mono-tabular text-[var(--text-muted)]">
              <span className="font-semibold tracking-[0.04em]">ASSET VIEWPORT</span>
              {loadingPreview ? (
                <span>PARSING BINARY...</span>
              ) : imgDimensions && preview?.kind === 'image' && !preview.specs.includes('×') ? (
                <span>
                  {imgDimensions.w}×{imgDimensions.h} PX
                </span>
              ) : (
                <span>{node.ext.replace('.', '').toUpperCase()}</span>
              )}
            </div>

            {!hasSessionAccessor ? (
              <p className="text-[11px] leading-snug text-[var(--text-muted)] py-2 px-1">
                Re-scan folder in this session to mount live binary preview.
              </p>
            ) : loadingPreview ? (
              <div className="h-24 rounded-[2px] bg-[var(--bg-canvas)] border border-[var(--border-hairline)] flex items-center justify-center text-[10px] font-mono-tabular text-[var(--text-muted)]">
                SLICE-READING HEADER & RESOURCES...
              </div>
            ) : preview ? (
              <>
                {/* Visual / Media / Font Preview Area */}
                {preview.kind === 'vector_layout' && showVectorPdfInline && preview.pdfUrl ? (
                  <embed
                    src={preview.pdfUrl}
                    type="application/pdf"
                    className="w-full h-56 rounded-[2px] border border-[var(--border-hairline)] bg-white"
                  />
                ) : preview.imageUrl ? (
                  <img
                    src={preview.imageUrl}
                    alt={node.name}
                    onLoad={(e) =>
                      setImgDimensions({
                        w: e.currentTarget.naturalWidth,
                        h: e.currentTarget.naturalHeight,
                      })
                    }
                    className="max-h-48 w-full object-contain rounded-[2px] bg-[var(--bg-canvas)] border border-[var(--border-hairline)]"
                  />
                ) : preview.kind === 'audio' && preview.mediaUrl ? (
                  <audio controls src={preview.mediaUrl} className="w-full h-8" />
                ) : preview.kind === 'video' && preview.mediaUrl ? (
                  <video
                    controls
                    src={preview.mediaUrl}
                    className="max-h-48 w-full rounded-[2px] bg-black"
                  />
                ) : preview.kind === 'font' && preview.fontFamily ? (
                  <div
                    className="p-3 rounded-[2px] bg-[var(--bg-canvas)] border border-[var(--border-hairline)] space-y-1.5 text-[var(--text-primary)]"
                    style={{ fontFamily: `"${preview.fontFamily}", sans-serif` }}
                  >
                    <div className="text-[19px] leading-tight tracking-tight">
                      Aa Bb 0123
                    </div>
                    <div dir="rtl" className="text-[16px] leading-snug">
                      طراحی و هویت بصری
                    </div>
                    <div className="text-[11px] text-[var(--text-secondary)] truncate">
                      Aa Bb 0123 — طراحی و هویت بصری
                    </div>
                  </div>
                ) : null}

                {preview.notice && (
                  <p className="text-[10px] leading-snug text-[var(--text-muted)]">
                    {preview.notice}
                  </p>
                )}

                {/* Technical Spec Bar */}
                <div className="pt-1 border-t border-[var(--border-hairline)] flex items-center justify-between gap-2 text-[10px] font-mono-tabular text-[var(--text-secondary)]">
                  <span className="truncate" title={preview.specs}>
                    {preview.specs}
                  </span>
                </div>

                {/* Vector / PDF Controls for PDF-compatible .ai and .pdf */}
                {preview.pdfUrl && (
                  <div className="grid grid-cols-2 gap-1.5 pt-0.5">
                    <button
                      type="button"
                      onClick={() => setShowVectorPdfInline((v) => !v)}
                      className={`braun-btn h-7 px-2 text-[10px] ${
                        showVectorPdfInline ? 'braun-btn-primary' : ''
                      }`}
                    >
                      <Eye className="w-3 h-3 shrink-0" />
                      <span>{showVectorPdfInline ? 'THUMBNAIL VIEW' : 'VECTOR / PDF VIEW'}</span>
                    </button>
                    <a
                      href={preview.pdfUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="braun-btn braun-btn-primary h-7 px-2 text-[10px]"
                    >
                      <ExternalLink className="w-3 h-3 shrink-0" />
                      <span>OPEN VECTOR PREVIEW</span>
                    </a>
                  </div>
                )}

                {/* Embedded XMP <dc:subject> Tag Importer */}
                {newXmpTags.length > 0 && (
                  <button
                    type="button"
                    onClick={handleImportXmpTags}
                    className="braun-btn w-full h-7 px-2 text-[10px] font-mono-tabular justify-between"
                    title={newXmpTags.map((t) => `#${t}`).join(', ')}
                  >
                    <span className="flex items-center gap-1.5">
                      <Sparkles className="w-3 h-3 shrink-0 text-[var(--accent-primary)]" />
                      <span>+ IMPORT XMP TAGS ({newXmpTags.length})</span>
                    </span>
                    <span className="truncate max-w-[110px] text-[var(--text-muted)]">
                      #{newXmpTags[0]}
                    </span>
                  </button>
                )}
              </>
            ) : null}
          </div>
        )}

        {/* File Specs + Lock & Pin Switches */}
        <div className="space-y-2.5">
          <div className="flex items-center flex-wrap gap-x-2 gap-y-1 text-[11px] font-mono-tabular text-[var(--text-secondary)]">
            <span>{formatBytes(node.sizeBytes)}</span>
            <span aria-hidden="true">·</span>
            <span>Mod {formatDate(node.lastModified)}</span>
            <span aria-hidden="true">·</span>
            <span
              style={{
                color: node.confidence < 0.65 ? 'var(--signal-uncertain)' : 'var(--text-secondary)',
              }}
            >
              Confidence {Math.round(node.confidence * 100)}%
            </span>
            {node.processingState && (
              <>
                <span aria-hidden="true">·</span>
                <span
                  style={{
                    color:
                      node.processingState === 'FAILED'
                        ? 'var(--accent-signal)'
                        : node.processingState === 'NEEDS_REVIEW'
                          ? 'var(--signal-uncertain)'
                          : 'var(--text-muted)',
                  }}
                >
                  {node.processingState}
                </span>
              </>
            )}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() =>
                onUpdateNode(node.id, {
                  locked: !node.locked,
                  confidence: !node.locked ? 1.0 : node.confidence,
                })
              }
              className={`braun-btn h-8 px-2.5 text-[11px] ${
                node.locked ? 'braun-btn-primary' : ''
              }`}
            >
              {node.locked ? <Lock className="w-3.5 h-3.5" /> : <Unlock className="w-3.5 h-3.5" />}
              <span>{node.locked ? 'LOCKED & VERIFIED' : 'LOCK / VERIFY'}</span>
            </button>

            <button
              type="button"
              onClick={() =>
                onUpdateNode(
                  node.id,
                  node.pinned
                    ? { pinned: false, fx: undefined, fy: undefined }
                    : { pinned: true }
                )
              }
              className="braun-btn h-8 px-2.5 text-[11px]"
            >
              {node.pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
              <span>{node.pinned ? 'UNPIN NODE' : 'PIN POSITION'}</span>
            </button>
          </div>
        </div>

        <hr className="border-[var(--border-hairline)]" />

        {/* 5-Layer Domain Switcher */}
        <div className="space-y-1.5">
          <label className="block text-[11px] font-medium text-[var(--text-muted)]">
            Domain Layer (What it is)
          </label>
          <div className="grid grid-cols-1 gap-1">
            {DOMAIN_LIST.map((layer) => {
              const info = DOMAIN_META[layer];
              const active = node.domainLayer === layer;
              const hex = theme === 'crt80' ? info.crtHex : info.ramsHex;
              return (
                <button
                  key={layer}
                  type="button"
                  onClick={() =>
                    onUpdateNode(node.id, {
                      domainLayer: layer,
                      confidence: Math.max(node.confidence, 0.95),
                    })
                  }
                  className={`h-7 px-2.5 rounded-[3px] border text-[11px] font-medium flex items-center justify-between transition-colors cursor-pointer ${
                    active
                      ? 'bg-[var(--switch-active-bg)] border-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'bg-[var(--bg-panel-elevated)] border-[var(--border-hairline)] text-[var(--text-primary)] hover:bg-[var(--bg-well)]'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <span
                      className="w-2.5 h-2.5 rounded-full shrink-0"
                      style={{ backgroundColor: hex }}
                    />
                    <span>{info.label}</span>
                  </span>
                  {active && <span className="font-mono-tabular text-[10px]">ACTIVE</span>}
                </button>
              );
            })}
          </div>
        </div>

        {/* PARA Status Spine Switcher */}
        <div className="space-y-1.5">
          <label className="block text-[11px] font-medium text-[var(--text-muted)]">
            PARA Lifecycle Spine
          </label>
          <div className="braun-well p-[2px] rounded-[3px] grid grid-cols-4 gap-1">
            {PARA_LIST.map((status) => (
              <button
                key={status}
                type="button"
                onClick={() =>
                  onUpdateNode(node.id, {
                    paraStatus: status,
                    confidence: Math.max(node.confidence, 0.95),
                  })
                }
                className={`h-7 text-[11px] font-medium rounded-[2px] whitespace-nowrap transition-colors cursor-pointer ${
                  node.paraStatus === status
                    ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                }`}
              >
                {PARA_META[status].shortLabel}
              </button>
            ))}
          </div>
        </div>

        {/* Johnny Decimal + GTD State */}
        <div className="grid grid-cols-2 gap-2.5">
          <div className="space-y-1">
            <label
              htmlFor="inspector-jd"
              className="block text-[11px] font-medium text-[var(--text-muted)]"
            >
              Johnny Decimal
            </label>
            <div className="flex gap-1">
              <input
                id="inspector-jd"
                type="text"
                value={jdDraft}
                onChange={(e) => setJdDraft(e.target.value)}
                onBlur={commitJd}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitJd();
                }}
                placeholder={node.suggestedJd}
                className="braun-input w-full h-8 px-2 font-mono-tabular text-[12px]"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label
              htmlFor="inspector-gtd"
              className="block text-[11px] font-medium text-[var(--text-muted)]"
            >
              GTD Action State
            </label>
            <select
              id="inspector-gtd"
              value={node.gtdState}
              onChange={(e) =>
                onUpdateNode(node.id, {
                  gtdState: e.target.value as GtdState,
                  confidence: Math.max(node.confidence, 0.92),
                })
              }
              className="braun-input w-full h-8 px-2 text-[11px] cursor-pointer"
            >
              {GTD_LIST.map((g) => (
                <option key={g} value={g}>
                  {GTD_META[g]}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* DAM Metadata (shown for media / design / 3D / font assets) */}
        {node.damMeta && (
          <div className="space-y-2 p-2.5 braun-well rounded-[3px]">
            <div className="text-[11px] font-semibold text-[var(--text-primary)]">
              DAM Asset Profile
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="space-y-1">
                <label className="block text-[10px] text-[var(--text-muted)]">Asset Role</label>
                <select
                  value={node.damMeta.assetRole}
                  onChange={(e) =>
                    onUpdateNode(node.id, {
                      damMeta: {
                        ...node.damMeta!,
                        assetRole: e.target.value as AssetRole,
                      },
                    })
                  }
                  className="braun-input w-full h-7 px-1.5 text-[11px] cursor-pointer"
                >
                  {ASSET_ROLES.map((role) => (
                    <option key={role} value={role}>
                      {role}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-1">
                <label className="block text-[10px] text-[var(--text-muted)]">Brand Context</label>
                <input
                  type="text"
                  value={node.damMeta.brandContext}
                  onChange={(e) =>
                    onUpdateNode(node.id, {
                      damMeta: {
                        ...node.damMeta!,
                        brandContext: e.target.value,
                      },
                    })
                  }
                  dir="auto"
                  className="braun-input w-full h-7 px-2 text-[11px]"
                />
              </div>
            </div>
          </div>
        )}

        <hr className="border-[var(--border-hairline)]" />

        {/* Tag Manager with Autocomplete & Custom Tag Creation */}
        <div className="space-y-2">
          <span className="block text-[11px] font-medium text-[var(--text-muted)]">
            Taxonomy Tags
          </span>

          {node.tags.length > 0 ? (
            <div className="flex flex-wrap gap-1.5">
              {node.tags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => removeTag(tag)}
                  dir={isRtlText(tag) ? 'rtl' : 'ltr'}
                  title="Click to remove tag"
                  className="braun-btn h-6 px-2 text-[11px] font-mono-tabular gap-1 hover:border-[var(--accent-primary)]"
                >
                  <span>#{tag}</span>
                  <X className="w-2.5 h-2.5 text-[var(--text-muted)]" />
                </button>
              ))}
            </div>
          ) : (
            <p className="text-[11px] text-[var(--text-muted)]">No tags attached yet.</p>
          )}

          <div className="flex gap-1.5">
            <input
              type="text"
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  attachTag(tagInput);
                }
              }}
              placeholder="Attach or create tag..."
              dir="auto"
              className="braun-input flex-1 h-8 px-2 text-[12px]"
            />
            <button
              type="button"
              onClick={() => attachTag(tagInput)}
              disabled={!tagInput.trim()}
              className="braun-btn h-8 px-2.5 text-[11px]"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Tag</span>
            </button>
          </div>

          {tagSuggestions.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {tagSuggestions.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  onClick={() => attachTag(tag)}
                  dir={isRtlText(tag) ? 'rtl' : 'ltr'}
                  className="text-[10px] font-mono-tabular text-[var(--text-secondary)] hover:text-[var(--text-primary)] px-1.5 py-0.5 braun-well rounded-[2px] cursor-pointer"
                >
                  + #{tag}
                </button>
              ))}
            </div>
          )}
        </div>

        <hr className="border-[var(--border-hairline)]" />

        {/* Manual Link Builder */}
        <div className="space-y-2">
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
            <Link2 className="w-3.5 h-3.5" />
            Manual Link Builder
          </span>

          <input
            type="text"
            value={linkTargetQuery}
            onChange={(e) => setLinkTargetQuery(e.target.value)}
            placeholder="Filter target file..."
            dir="auto"
            className="braun-input w-full h-8 px-2 text-[12px]"
          />

          <select
            value={selectedTargetId}
            onChange={(e) => setSelectedTargetId(e.target.value)}
            aria-label="Target file to link"
            className="braun-input w-full h-8 px-2 text-[11px] cursor-pointer"
          >
            <option value="">Select target file ({linkCandidates.length})...</option>
            {linkCandidates.map((cand) => (
              <option key={cand.id} value={cand.id}>
                {cand.name} — {cand.folderPath || 'root'}
              </option>
            ))}
          </select>

          <div className="flex gap-1.5">
            <select
              value={linkRelation}
              onChange={(e) => setLinkRelation(e.target.value as ManualLinkType)}
              aria-label="Link relationship type"
              className="braun-input flex-1 h-8 px-2 font-mono-tabular text-[11px] cursor-pointer"
            >
              {LINK_RELATIONS.map((rel) => (
                <option key={rel} value={rel}>
                  {rel}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={handleCreateLink}
              disabled={!selectedTargetId && linkCandidates.length === 0}
              className="braun-btn braun-btn-primary h-8 px-3 text-[11px]"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Link</span>
            </button>
          </div>

          {/* Connected Nodes, Semantic Evidence & Review Controls */}
          <div className="space-y-1 pt-1">
            <div className="text-[11px] text-[var(--text-muted)] font-mono-tabular">
              Connected ({neighborEdges.length})
            </div>
            {neighborEdges.length === 0 ? (
              <p className="text-[11px] text-[var(--text-muted)]">
                No active links. Add a manual link or shared tag above.
              </p>
            ) : (
              <div className="space-y-1">
                {neighborEdges.map(({ edge, other }) => {
                  const ml = edge.manualLinkId
                    ? nodeManualLinks.find((m) => m.id === edge.manualLinkId)
                    : undefined;
                  const semRel = edge.relationshipId
                    ? relationships.find((r) => r.id === edge.relationshipId)
                    : undefined;
                  const primaryEvidence =
                    semRel?.evidence?.[0]?.summary || edge.evidence?.[0]?.summary || null;
                  const canReviewSemRel = Boolean(
                    semRel &&
                      !ml &&
                      !semRel.locked &&
                      semRel.state !== 'MANUAL' &&
                      (onAcceptRelationship || onRejectRelationship)
                  );
                  return (
                    <div
                      key={edge.id}
                      className="px-2 py-1.5 braun-well rounded-[3px] text-[11px] space-y-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <button
                          type="button"
                          onClick={() => onFocusNode(other.id)}
                          className="flex items-center gap-1.5 min-w-0 text-left hover:text-[var(--accent-primary)] cursor-pointer"
                        >
                          <ArrowRight className="w-3 h-3 shrink-0 text-[var(--text-muted)]" />
                          <span dir="auto" className="truncate font-medium">
                            {other.name}
                          </span>
                        </button>
                        <div className="flex items-center gap-1 shrink-0">
                          <span className="font-mono-tabular text-[10px] text-[var(--text-muted)]">
                            {edge.semanticType || edge.label || edge.kind}
                            {typeof edge.confidence === 'number'
                              ? ` · ${Math.round(edge.confidence * 100)}%`
                              : ''}
                          </span>
                          {canReviewSemRel && semRel && (
                            <>
                              {semRel.state !== 'ACCEPTED' && onAcceptRelationship && (
                                <button
                                  type="button"
                                  onClick={() => onAcceptRelationship(semRel.id)}
                                  className="p-0.5 text-[var(--text-muted)] hover:text-[var(--accent-primary)] cursor-pointer"
                                  title="Accept semantic relationship"
                                  aria-label={`Accept relationship with ${other.name}`}
                                >
                                  <Check className="w-3 h-3" />
                                </button>
                              )}
                              {onRejectRelationship && (
                                <button
                                  type="button"
                                  onClick={() => onRejectRelationship(semRel.id)}
                                  className="p-0.5 text-[var(--text-muted)] hover:text-[var(--accent-signal)] cursor-pointer"
                                  title="Reject semantic relationship"
                                  aria-label={`Reject relationship with ${other.name}`}
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              )}
                            </>
                          )}
                          {ml && (
                            <button
                              type="button"
                              onClick={() => onDeleteManualLink(ml.id)}
                              className="p-0.5 text-[var(--text-muted)] hover:text-[var(--accent-primary)] cursor-pointer"
                              title="Remove manual link"
                              aria-label="Remove manual link"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          )}
                        </div>
                      </div>
                      {primaryEvidence && (
                        <div className="text-[10px] font-mono-tabular text-[var(--text-muted)] truncate pl-4">
                          {semRel?.state === 'ACCEPTED' ? 'VERIFIED · ' : ''}
                          {primaryEvidence}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Collapsible Evidence, Classification Provenance & Extraction Status */}
        {(() => {
          const reps = node.representations ?? [];
          const facts = node.facts ?? [];
          const history = node.classificationHistory ?? [];
          const hasConflict = history.some(
            (d) => d.conflictingWithIds && d.conflictingWithIds.length > 0
          );
          const hasSignal = Boolean(node.lastError || hasConflict);
          if (reps.length === 0 && facts.length === 0 && history.length === 0 && !node.lastError) {
            return null;
          }
          const isExpanded = evidenceOpen || hasSignal;
          return (
            <>
              <hr className="border-[var(--border-hairline)]" />
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => setEvidenceOpen((prev) => !prev)}
                  className="w-full flex items-center justify-between gap-2 text-left cursor-pointer group"
                >
                  <span className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)] group-hover:text-[var(--text-primary)]">
                    <FileSearch className="w-3.5 h-3.5" />
                    <span>Evidence &amp; Provenance</span>
                  </span>
                  <span className="flex items-center gap-1.5 text-[10px] font-mono-tabular text-[var(--text-muted)]">
                    <span>
                      {facts.length} facts · {history.length} decisions
                    </span>
                    {isExpanded ? (
                      <ChevronDown className="w-3 h-3" />
                    ) : (
                      <ChevronRight className="w-3 h-3" />
                    )}
                  </span>
                </button>

                {node.lastError && (
                  <div className="flex items-start gap-1.5 p-2 rounded-[3px] border border-[var(--accent-signal)] bg-[var(--bg-well)] text-[10px] font-mono-tabular text-[var(--accent-signal)]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{node.lastError}</span>
                  </div>
                )}

                {hasConflict && (
                  <div className="flex items-start gap-1.5 p-2 rounded-[3px] border border-[var(--signal-uncertain)] bg-[var(--bg-well)] text-[10px] font-mono-tabular text-[var(--text-secondary)]">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[var(--signal-uncertain)]" />
                    <span>
                      Cross-source classification conflict detected. Lock or edit the domain above to
                      resolve with human precedence.
                    </span>
                  </div>
                )}

                {isExpanded && (
                  <div className="space-y-2.5">
                    {history.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-mono-tabular uppercase tracking-[0.04em] text-[var(--text-muted)]">
                          Classification History ({history.length})
                        </div>
                        <div className="space-y-1">
                          {history
                            .slice(-4)
                            .reverse()
                            .map((decision) => (
                              <div
                                key={decision.id}
                                className="p-2 braun-well rounded-[3px] space-y-0.5 text-[10px] font-mono-tabular"
                              >
                                <div className="flex items-center justify-between gap-2 text-[var(--text-primary)]">
                                  <span className="font-semibold">
                                    {decision.source}
                                    {decision.source === 'AI_SUGGESTION' ? ' (PROPOSAL)' : ''}
                                  </span>
                                  <span className="text-[var(--text-muted)]">
                                    {Math.round(decision.confidence * 100)}%
                                  </span>
                                </div>
                                <div className="text-[var(--text-secondary)]">
                                  {decision.dimension} · {decision.proposedValue}
                                  {decision.verified ? ' · VERIFIED' : ''}
                                </div>
                                {decision.reason && (
                                  <div className="text-[var(--text-muted)] leading-snug">
                                    {decision.reason}
                                  </div>
                                )}
                              </div>
                            ))}
                        </div>
                      </div>
                    )}

                    {reps.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-mono-tabular uppercase tracking-[0.04em] text-[var(--text-muted)]">
                          Representations ({reps.length})
                        </div>
                        <div className="space-y-1">
                          {reps.map((rep) => (
                            <div
                              key={rep.id}
                              className="flex items-center justify-between gap-2 px-2 py-1 braun-well rounded-[3px] text-[10px] font-mono-tabular"
                            >
                              <span className="text-[var(--text-secondary)] truncate">
                                {rep.kind}
                              </span>
                              <span
                                className="shrink-0"
                                style={{
                                  color:
                                    rep.status === 'FAILED'
                                      ? 'var(--accent-signal)'
                                      : 'var(--text-muted)',
                                }}
                              >
                                {rep.status}
                                {typeof rep.byteLength === 'number'
                                  ? ` · ${formatBytes(rep.byteLength)}`
                                  : ''}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {facts.length > 0 && (
                      <div className="space-y-1">
                        <div className="text-[10px] font-mono-tabular uppercase tracking-[0.04em] text-[var(--text-muted)]">
                          Extracted Facts ({facts.length})
                        </div>
                        <div className="space-y-1 max-h-[168px] overflow-y-auto braun-scroll">
                          {facts.slice(0, 12).map((fact) => (
                            <div
                              key={fact.id}
                              className="px-2 py-1 braun-well rounded-[3px] text-[10px] font-mono-tabular"
                            >
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[var(--text-muted)]">{fact.key}</span>
                                <span className="text-[var(--text-muted)]">
                                  {typeof fact.confidence === 'number'
                                    ? `${Math.round(fact.confidence * 100)}%`
                                    : fact.source}
                                </span>
                              </div>
                              <div dir="auto" className="text-[var(--text-primary)] truncate">
                                {fact.value}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          );
        })()}

        {/* Offline Text Excerpt Preview */}
        {node.excerpt && (
          <>
            <hr className="border-[var(--border-hairline)]" />
            <div className="space-y-1">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                Offline Excerpt (First 8KB)
              </span>
              <p
                dir="auto"
                className="text-[11px] leading-relaxed text-[var(--text-secondary)] p-2.5 braun-well rounded-[3px]"
              >
                {node.excerpt}
              </p>
            </div>
          </>
        )}

        {/* V01.16 Physical Five-Layer Organization Status & Action */}
        <hr className="border-[var(--border-hairline)]" />
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-[var(--text-muted)] flex items-center gap-1.5">
              <FolderOutput className="w-3.5 h-3.5" />
              Physical Layer Organization
            </span>
            <span
              className="text-[10px] font-mono-tabular font-semibold"
              style={{
                color:
                  orgStatus === 'ORGANIZED'
                    ? 'var(--accent-primary)'
                    : orgStatus === 'CONFLICT' || orgStatus === 'FAILED'
                      ? 'var(--accent-signal)'
                      : 'var(--text-secondary)',
              }}
            >
              {orgStatus}
            </span>
          </div>

          <div className="p-2 braun-well rounded-[3px] space-y-1 text-[10px] font-mono-tabular">
            <div className="text-[var(--text-muted)]">Target Folder Path (Layer: {DOMAIN_META[node.domainLayer].label})</div>
            <div className="text-[var(--text-primary)] break-all">{intendedDestination}</div>
            <div className="text-[var(--text-muted)] font-sans leading-snug pt-0.5">
              Classification assigns metadata only. Moving files on disk requires a validated, human-approved operation plan.
            </div>
          </div>

          {onOrganizeNodeToLayer && orgStatus !== 'ORGANIZED' && (
            <button
              type="button"
              onClick={() => onOrganizeNodeToLayer(node.id)}
              className="braun-btn w-full h-8 px-2.5 text-[11px] font-mono-tabular"
            >
              <FolderOutput className="w-3.5 h-3.5 shrink-0" />
              <span>PLAN MOVE TO LAYER FOLDER</span>
            </button>
          )}
        </div>

        {/* V01.16 Explicit 3-Way File Lifecycle Actions */}
        {(onRemoveFromGraphOnly || onMoveToVaultTrash || onPermanentDeleteNode) && (
          <>
            <hr className="border-[var(--border-hairline)]" />
            <div className="space-y-2 pb-2">
              <span className="block text-[11px] font-medium text-[var(--text-muted)]">
                File Lifecycle Actions
              </span>

              {onRemoveFromGraphOnly && (
                <button
                  type="button"
                  onClick={() => onRemoveFromGraphOnly(node.id)}
                  className="braun-btn w-full h-8 px-2.5 text-[11px] justify-between"
                  title="Removes this file from the workspace graph only. Physical file stays untouched on disk."
                >
                  <span className="flex items-center gap-1.5">
                    <Unlink className="w-3.5 h-3.5 shrink-0" />
                    <span>Remove from Graph</span>
                  </span>
                  <span className="text-[10px] font-mono-tabular text-[var(--text-muted)]">
                    DISK UNTOUCHED
                  </span>
                </button>
              )}

              {onMoveToVaultTrash && (
                <div className="space-y-1">
                  <button
                    type="button"
                    onClick={() => onMoveToVaultTrash(node.id)}
                    disabled={!hasLiveWriteHandle}
                    className="braun-btn w-full h-8 px-2.5 text-[11px] justify-between disabled:opacity-45"
                    title="Physically moves the file into Workspace Vault Trash (.braun-trash). Reversible from Settings -> Plans."
                  >
                    <span className="flex items-center gap-1.5">
                      <ArchiveRestore className="w-3.5 h-3.5 shrink-0" />
                      <span>Move to Vault Trash</span>
                    </span>
                    <span className="text-[10px] font-mono-tabular text-[var(--text-muted)]">
                      {organizationConfig.trashFolder}
                    </span>
                  </button>
                  <p className="text-[10px] text-[var(--text-muted)] leading-snug">
                    {hasLiveWriteHandle
                      ? `Reversible physical move to ${organizationConfig.trashFolder}/ inside this workspace. Browser API cannot access OS Recycle Bin.`
                      : 'Requires live mounted local directory handle with read/write permission.'}
                  </p>
                </div>
              )}

              {onPermanentDeleteNode && (
                <div className="pt-1 space-y-1.5">
                  {!confirmPermanentDelete ? (
                    <button
                      type="button"
                      onClick={() => setConfirmPermanentDelete(true)}
                      disabled={!hasLiveWriteHandle}
                      className="braun-btn w-full h-8 px-2.5 text-[11px] justify-between disabled:opacity-45"
                      style={{ color: 'var(--accent-signal)' }}
                    >
                      <span className="flex items-center gap-1.5">
                        <Trash2 className="w-3.5 h-3.5 shrink-0" />
                        <span>Delete Permanently</span>
                      </span>
                      <span className="text-[10px] font-mono-tabular">IRREVERSIBLE</span>
                    </button>
                  ) : (
                    <div className="p-2.5 braun-well rounded-[3px] border border-[var(--accent-signal)] space-y-2">
                      <div className="flex items-start gap-1.5 text-[11px] text-[var(--accent-signal)] font-medium leading-snug">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          Permanently delete <span className="font-mono-tabular break-all">{node.relativePath}</span> from disk? Recovery may be impossible.
                        </span>
                      </div>

                      <label className="flex items-start gap-2 text-[10px] text-[var(--text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={acknowledgedIrreversible}
                          onChange={(e) => setAcknowledgedIrreversible(e.target.checked)}
                          className="mt-0.5"
                        />
                        <span>I understand this permanently deletes the file from disk and cannot be rolled back.</span>
                      </label>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={!acknowledgedIrreversible}
                          onClick={() => {
                            onPermanentDeleteNode(node.id, true);
                            setConfirmPermanentDelete(false);
                            setAcknowledgedIrreversible(false);
                          }}
                          className="braun-btn flex-1 h-7 px-2 text-[10px] font-mono-tabular font-semibold disabled:opacity-40"
                          style={{
                            borderColor: 'var(--accent-signal)',
                            color: 'var(--accent-signal)',
                          }}
                        >
                          CONFIRM PERMANENT DELETE
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setConfirmPermanentDelete(false);
                            setAcknowledgedIrreversible(false);
                          }}
                          className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
                        >
                          CANCEL
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
};
