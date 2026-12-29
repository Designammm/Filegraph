import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Download,
  Keyboard,
  Plus,
  RotateCcw,
  SkipForward,
  Trash2,
  Undo2,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { isRtlText } from '../engine/classifier';
import { marbleAudio } from '../engine/marbleAudio';
import {
  DOMAIN_META,
  DomainLayer,
  FileNode,
  PARA_META,
  ParaStatus,
  ThemeMode,
} from '../types/graph';

export type ArcadeQueueSource = 'needs_input' | 'untagged' | 'orphans' | 'all';
export type ArcadeDeck = 'FIVE_LAYERS' | 'TAG_FOLDERS' | 'PARA_FOLDERS';
export type ArcadeKeymap = 'WD' | 'WASD';

interface HandOrganizeArenaProps {
  workspaceName: string;
  scopedNodes: FileNode[];
  trashedNodes: FileNode[];
  orphanIds: Set<string>;
  globalTags: string[];
  topTags: Array<{ tag: string; count: number }>;
  theme: ThemeMode;
  leftInset: number;
  rightInset: number;
  onClose: () => void;
  onSelectNode: (id: string | null) => void;
  onApplyNodePatch: (id: string, patch: Partial<FileNode>, exactSnapshot?: boolean) => void;
  onAddGlobalTag: (tag: string) => void;
  onRestoreNode: (id: string) => void;
  onRestoreAllTrashed: () => void;
}

interface TargetSlot {
  id: string;
  kind: 'trash' | 'folder' | 'skip';
  label: string;
  shortCode: string;
  colorRams: string;
  colorCrt: string;
  domainLayer?: DomainLayer;
  paraStatus?: ParaStatus;
  tagValue?: string;
  x: number;
  y: number;
}

interface Projectile {
  id: string;
  color: string;
  p0: { x: number; y: number };
  p1: { x: number; y: number };
  p2: { x: number; y: number };
  startTime: number;
  duration: number;
  x: number;
  y: number;
  targetId: string;
  targetKind: TargetSlot['kind'];
  pan: number;
  sizeBytes: number;
  comboStep: number;
  wasMultiTag: boolean;
  remainingAfterFire: number;
  badgeText: string;
}

interface NodeUndoSnapshot {
  domainLayer: DomainLayer;
  paraStatus: ParaStatus;
  gtdState: FileNode['gtdState'];
  tags: string[];
  confidence: number;
  confidenceReason: string;
  locked: boolean;
  userModified?: boolean;
  trashed?: boolean;
}

interface UndoEntry {
  nodeId: string;
  snapshot: NodeUndoSnapshot;
  targetId: string;
  wasSkip: boolean;
  wasMultiTag: boolean;
}

const FIVE_LAYER_ORDER: DomainLayer[] = [
  'TOOLS_SYSTEMS',
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'ARCHIVE_BACKUP',
];

const PARA_ORDER: ParaStatus[] = ['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'];

const PARA_COLORS: Record<ParaStatus, { rams: string; crt: string }> = {
  PROJECT: { rams: '#D95326', crt: '#FFB000' },
  AREA: { rams: '#3E6B48', crt: '#7BFF65' },
  RESOURCE: { rams: '#2B5B84', crt: '#5CFF8D' },
  ARCHIVE: { rams: '#8E8B82', crt: '#4F7848' },
};

const SEEDED_TAG_FOLDERS = [
  'branding',
  'typography',
  'master-file',
  'deliverable',
  'client-brief',
  'knowledge-base',
];

const TAG_PALETTE_RAMS = [
  '#D95326',
  '#2B5B84',
  '#3E6B48',
  '#2B2B29',
  '#D48817',
  '#6B5B95',
  '#8E8B82',
];

const TAG_PALETTE_CRT = [
  '#7BFF65',
  '#FFB000',
  '#5CFF8D',
  '#B8FF42',
  '#D4E6C3',
  '#FF8C00',
  '#4F7848',
];

function formatChamberName(name: string): string {
  if (name.length <= 36) return name;
  return `${name.slice(0, 19).trimEnd()}…${name.slice(-14)}`;
}

function stripControlAndNewlines(value: string): string {
  return value.replace(/[\r\n\0]/g, '');
}

function escapePsSingleQuote(value: string): string {
  return stripControlAndNewlines(value).replace(/'/g, "''");
}

function downloadRecycleBinPs1(workspaceName: string, trashedNodes: FileNode[]): void {
  const safeRootName =
    stripControlAndNewlines(workspaceName).replace(/[<>:"/\\|?*]+/g, '_').trim() || 'MyVault';
  const relLines = trashedNodes.map((n) => {
    const winRel = stripControlAndNewlines(n.relativePath).replace(/\//g, '\\');
    return `  '${escapePsSingleQuote(winRel)}'`;
  });

  const script = [
    '# BRAUN // GRAPH-01 — Safe Windows Recycle Bin Quarantine Script',
    '# Generated offline. Moves quarantined files to the native Windows Recycle Bin (fully restorable).',
    '',
    `$VaultRoot = '${escapePsSingleQuote(`C:\\Path\\To\\${safeRootName}`)}'`,
    '',
    '$QuarantinedRelativePaths = @(',
    relLines.join(',\r\n'),
    ')',
    '',
    'if (-not (Test-Path -LiteralPath $VaultRoot)) {',
    '  Write-Host "Vault root folder not found: $VaultRoot" -ForegroundColor Yellow',
    '  $VaultRoot = Read-Host "Enter the full Windows path to your scanned folder"',
    '}',
    '',
    'if (-not (Test-Path -LiteralPath $VaultRoot)) {',
    '  Write-Error "Folder does not exist. Aborting safely."',
    '  exit 1',
    '}',
    '',
    "$resolvedRoot = [System.IO.Path]::GetFullPath($VaultRoot).TrimEnd('\\') + '\\'",
    '$existing = @()',
    'Write-Host "`n--- QUARANTINED FILES PREVIEW ($($QuarantinedRelativePaths.Count) listed) ---" -ForegroundColor Cyan',
    'foreach ($rel in $QuarantinedRelativePaths) {',
    '  $fullPath = Join-Path -Path $VaultRoot -ChildPath $rel',
    '  $resolvedTarget = [System.IO.Path]::GetFullPath($fullPath)',
    '  if (-not $resolvedTarget.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {',
    '    Write-Warning "  [BLOCKED] Path escapes vault root: $rel"',
    '    continue',
    '  }',
    '  if (Test-Path -LiteralPath $resolvedTarget) {',
    '    $item = Get-Item -LiteralPath $resolvedTarget -Force',
    '    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {',
    '      Write-Warning "  [BLOCKED] Skipping symlink or reparse point: $rel"',
    '      continue',
    '    }',
    '    Write-Host "  [FOUND]   $rel" -ForegroundColor White',
    '    $existing += $resolvedTarget',
    '  } else {',
    '    Write-Host "  [MISSING] $rel" -ForegroundColor DarkGray',
    '  }',
    '}',
    '',
    'if ($existing.Count -eq 0) {',
    '  Write-Host "`nNo matching files found on disk. Nothing to move." -ForegroundColor Yellow',
    '  exit 0',
    '}',
    '',
    '$confirm = Read-Host "`nMove $($existing.Count) file(s) to the Windows Recycle Bin? [Y/N]"',
    'if ($confirm -notin @("Y", "y", "YES", "yes")) {',
    '  Write-Host "Cancelled. Zero files were touched." -ForegroundColor Yellow',
    '  exit 0',
    '}',
    '',
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '$moved = 0',
    'foreach ($fullPath in $existing) {',
    '  try {',
    "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($fullPath, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '    Write-Host "  [RECYCLED] $fullPath" -ForegroundColor Green',
    '    $moved++',
    '  } catch {',
    '    Write-Warning "Failed to recycle: $fullPath ($($_.Exception.Message))"',
    '  }',
    '}',
    '',
    'Write-Host "`nDone: Moved $moved of $($existing.Count) file(s) to the Windows Recycle Bin." -ForegroundColor Cyan',
    '',
  ].join('\r\n');

  // UTF-8 with BOM so Windows PowerShell 5.1 reads Persian/Unicode paths accurately
  const blob = new Blob(['\uFEFF', script], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `braun-recycle-${safeRootName.toLowerCase()}.ps1`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function computeTrajectory(
  chamber: { x: number; y: number },
  target: TargetSlot
): { p0: { x: number; y: number }; p1: { x: number; y: number }; p2: { x: number; y: number } } {
  const p0 = { x: chamber.x, y: chamber.y };
  const dx = target.x - chamber.x;
  const dy = target.y - chamber.y;

  let p1: { x: number; y: number };
  if (target.kind === 'folder') {
    p1 = {
      x: chamber.x + dx * 0.34,
      y: chamber.y - Math.max(85, Math.abs(dy) * 0.62),
    };
  } else {
    p1 = {
      x: (chamber.x + target.x) * 0.5,
      y: Math.min(chamber.y, target.y) - 78,
    };
  }

  // Stop the arrow tip cleanly at the outer edge of the target icon (~36px before center)
  const endDx = target.x - p1.x;
  const endDy = target.y - p1.y;
  const endLen = Math.hypot(endDx, endDy) || 1;
  const pullBack = target.kind === 'folder' ? 36 : 34;
  const p2 = {
    x: target.x - (endDx / endLen) * pullBack,
    y: target.y - (endDy / endLen) * pullBack,
  };

  return { p0, p1, p2 };
}

function evalQuadBezier(
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  p2: { x: number; y: number },
  t: number
): { x: number; y: number } {
  const mt = 1 - t;
  return {
    x: mt * mt * p0.x + 2 * mt * t * p1.x + t * t * p2.x,
    y: mt * mt * p0.y + 2 * mt * t * p1.y + t * t * p2.y,
  };
}

export const HandOrganizeArena: React.FC<HandOrganizeArenaProps> = ({
  workspaceName,
  scopedNodes,
  trashedNodes,
  orphanIds,
  globalTags,
  topTags,
  theme,
  leftInset,
  rightInset,
  onClose,
  onSelectNode,
  onApplyNodePatch,
  onAddGlobalTag,
  onRestoreNode,
  onRestoreAllTrashed,
}) => {
  const isCrt = theme === 'crt80';

  // HUD & Deck state
  const [queueSource, setQueueSource] = useState<ArcadeQueueSource>('needs_input');
  const [deck, setDeck] = useState<ArcadeDeck>('FIVE_LAYERS');
  const [keymap, setKeymap] = useState<ArcadeKeymap>('WD');
  const [audioMuted, setAudioMuted] = useState<boolean>(() => marbleAudio.isMuted());
  const [aimIndex, setAimIndex] = useState<number>(3); // Middle arch slot in 5-Layer deck
  const [trashDrawerOpen, setTrashDrawerOpen] = useState(false);

  // Customizable Tag Folder Deck (5 to 7 tag slots)
  const [tagSlots, setTagSlots] = useState<string[]>(() => {
    const initial = new Set<string>(SEEDED_TAG_FOLDERS);
    for (const item of topTags) {
      if (initial.size >= 6) break;
      initial.add(item.tag);
    }
    return Array.from(initial).slice(0, 6);
  });
  const [addingTag, setAddingTag] = useState(false);
  const [newTagDraft, setNewTagDraft] = useState('');
  const newTagInputRef = useRef<HTMLInputElement | null>(null);

  // Queue tracking, skips, undo stack, hit counters, and visual animations
  const [sessionClearedIds, setSessionClearedIds] = useState<Set<string>>(() => new Set());
  const [skippedIds, setSkippedIds] = useState<string[]>([]);
  const [pinnedChamberId, setPinnedChamberId] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [hitCounts, setHitCounts] = useState<Record<string, number>>({});
  const [impactFlash, setImpactFlash] = useState<Record<string, { badge: string; nonce: number }>>(
    {}
  );
  const [magSnapKey, setMagSnapKey] = useState(0);
  const [projectiles, setProjectiles] = useState<Projectile[]>([]);
  const projectilesRef = useRef<Projectile[]>([]);
  const multiTagComboRef = useRef<number>(0);

  // Unlock Web Audio lazily on first user pointerdown or keydown gesture
  useEffect(() => {
    const unlockOnce = () => {
      marbleAudio.unlock();
    };
    window.addEventListener('pointerdown', unlockOnce, { passive: true });
    window.addEventListener('keydown', unlockOnce, { passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlockOnce);
      window.removeEventListener('keydown', unlockOnce);
    };
  }, []);

  const handleToggleMute = useCallback(() => {
    marbleAudio.unlock();
    const nextMuted = marbleAudio.toggleMuted();
    setAudioMuted(nextMuted);
  }, []);

  // Measured stage dimensions
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState({ w: 720, h: 560 });

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ w: rect.width, h: rect.height });
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset session-cleared list when switching queue source
  const handleQueueSourceChange = (src: ArcadeQueueSource) => {
    setQueueSource(src);
    setSessionClearedIds(new Set());
    setSkippedIds([]);
    setPinnedChamberId(null);
  };

  // Compute counts for each queue source pill
  const queueCounts = useMemo(() => {
    let needs = 0;
    let untagged = 0;
    let orphans = 0;
    let all = 0;
    for (const n of scopedNodes) {
      if (n.trashed) continue;
      all++;
      if (!n.locked && n.confidence < 0.65) needs++;
      if (n.tags.length === 0) untagged++;
      if (orphanIds.has(n.id)) orphans++;
    }
    return { needs_input: needs, untagged, orphans, all };
  }, [scopedNodes, orphanIds]);

  // Build ordered active magazine queue
  const queue = useMemo(() => {
    const base = scopedNodes.filter((n) => {
      if (n.trashed) return false;
      if (n.id === pinnedChamberId) return true;
      if (sessionClearedIds.has(n.id)) return false;
      if (queueSource === 'needs_input') return !n.locked && n.confidence < 0.65;
      if (queueSource === 'untagged') return n.tags.length === 0;
      if (queueSource === 'orphans') return orphanIds.has(n.id);
      return true;
    });

    const skippedRank = new Map<string, number>();
    skippedIds.forEach((id, idx) => skippedRank.set(id, idx + 1));

    base.sort((a, b) => {
      if (a.id === pinnedChamberId) return -1;
      if (b.id === pinnedChamberId) return 1;
      const ra = skippedRank.get(a.id) || 0;
      const rb = skippedRank.get(b.id) || 0;
      if (ra !== rb) return ra - rb;
      return a.confidence - b.confidence || a.name.localeCompare(b.name);
    });

    return base;
  }, [scopedNodes, queueSource, orphanIds, sessionClearedIds, skippedIds, pinnedChamberId]);

  const chamberNode = queue[0] || null;
  const magazinePreview = queue.slice(1, 6);

  // Live Auto-Inspector Preview Sync whenever chambered node changes + reset multi-tag combo
  useEffect(() => {
    multiTagComboRef.current = 0;
    if (chamberNode) {
      onSelectNode(chamberNode.id);
    }
  }, [chamberNode?.id, onSelectNode]);

  // Compute responsive geometry for chamber, parabolic arch folders, trash, and skip
  const { chamberPos, targets, archGuidePath } = useMemo(() => {
    const w = Math.max(360, stageSize.w);
    const h = Math.max(340, stageSize.h);
    const cx = w * 0.5;
    const cy = Math.max(210, h - 146);

    const rawFolders: Array<{
      id: string;
      label: string;
      shortCode: string;
      colorRams: string;
      colorCrt: string;
      domainLayer?: DomainLayer;
      paraStatus?: ParaStatus;
      tagValue?: string;
    }> =
      deck === 'FIVE_LAYERS'
        ? FIVE_LAYER_ORDER.map((layer) => ({
            id: `domain:${layer}`,
            label: DOMAIN_META[layer].label,
            shortCode: DOMAIN_META[layer].shortLabel.toUpperCase(),
            colorRams: DOMAIN_META[layer].ramsHex,
            colorCrt: DOMAIN_META[layer].crtHex,
            domainLayer: layer,
          }))
        : deck === 'PARA_FOLDERS'
          ? PARA_ORDER.map((p) => ({
              id: `para:${p}`,
              label: PARA_META[p].shortLabel,
              shortCode: `P${PARA_META[p].index}`,
              colorRams: PARA_COLORS[p].rams,
              colorCrt: PARA_COLORS[p].crt,
              paraStatus: p,
            }))
          : tagSlots.map((tag, idx) => ({
              id: `tag:${tag}`,
              label: `#${tag}`,
              shortCode: `T${idx + 1}`,
              colorRams: TAG_PALETTE_RAMS[idx % TAG_PALETTE_RAMS.length],
              colorCrt: TAG_PALETTE_CRT[idx % TAG_PALETTE_CRT.length],
              tagValue: tag,
            }));

    const k = rawFolders.length;
    const sidePad = Math.max(66, Math.min(115, w * 0.12));
    const arcLeft = sidePad;
    const arcRight = w - sidePad;
    const topY = Math.max(62, Math.min(92, h * 0.16));
    const archDrop = Math.min(82, Math.max(36, h * 0.14));

    const folderTargets: TargetSlot[] = rawFolders.map((f, i) => {
      const u = k <= 1 ? 0 : (i / (k - 1)) * 2 - 1;
      const x = k <= 1 ? cx : arcLeft + (i / (k - 1)) * (arcRight - arcLeft);
      const y = topY + archDrop * (u * u);
      return {
        ...f,
        kind: 'folder',
        x,
        y,
      };
    });

    const trashTarget: TargetSlot = {
      id: '__TRASH__',
      kind: 'trash',
      label: 'Trash Bin',
      shortCode: 'DEL',
      colorRams: '#D95326',
      colorCrt: '#FF6B00',
      x: Math.max(66, Math.min(112, w * 0.13)),
      y: Math.min(h - 70, cy + 32),
    };

    const skipTarget: TargetSlot = {
      id: '__SKIP__',
      kind: 'skip',
      label: 'Skip Chute',
      shortCode: 'SKIP',
      colorRams: '#8E8B82',
      colorCrt: '#4C8C42',
      x: Math.min(w - 66, Math.max(w - 112, w * 0.87)),
      y: Math.min(h - 70, cy + 32),
    };

    // Subtle decorative parabolic arch rail connecting folder centers
    const archMidCtrlY = topY - archDrop * 0.88;
    const archPath =
      folderTargets.length >= 2
        ? `M ${folderTargets[0].x} ${folderTargets[0].y} Q ${cx} ${archMidCtrlY} ${folderTargets[folderTargets.length - 1].x} ${folderTargets[folderTargets.length - 1].y}`
        : '';

    return {
      chamberPos: { x: cx, y: cy },
      targets: [trashTarget, ...folderTargets, skipTarget],
      archGuidePath: archPath,
    };
  }, [stageSize, deck, tagSlots]);

  // Keep aimIndex in valid bounds when switching decks or changing tag count
  useEffect(() => {
    const folderCount = targets.length - 2;
    setAimIndex((prev) => {
      if (prev >= 0 && prev < targets.length) return prev;
      return Math.max(1, Math.ceil(folderCount / 2));
    });
  }, [targets.length]);

  const aimedTarget = targets[Math.min(targets.length - 1, Math.max(0, aimIndex))] || targets[1];

  const computeTargetPan = useCallback(
    (target: TargetSlot) => {
      const norm = (target.x / Math.max(1, stageSize.w)) * 2 - 1;
      return Math.max(-0.75, Math.min(0.75, norm * 0.75));
    },
    [stageSize.w]
  );

  const aimToIndex = useCallback(
    (nextIdx: number) => {
      const clamped = Math.max(0, Math.min(targets.length - 1, nextIdx));
      if (clamped !== aimIndex) {
        setAimIndex(clamped);
        const target = targets[clamped];
        if (target) {
          marbleAudio.playAimRoll(computeTargetPan(target));
        }
      }
    },
    [aimIndex, targets, computeTargetPan]
  );

  // Animate flying projectiles along exact Quadratic Bezier curves (190ms) + trigger impact & cascade acoustics
  useEffect(() => {
    if (projectiles.length === 0) return;
    let rafId = 0;

    const tick = (now: number) => {
      const current = projectilesRef.current;
      const next: Projectile[] = [];
      const landed: Projectile[] = [];

      for (const p of current) {
        const rawT = (now - p.startTime) / p.duration;
        if (rawT >= 1) {
          landed.push(p);
        } else {
          // Crisp ease-out ballistic curve
          const eased = 1 - Math.pow(1 - rawT, 2);
          const pt = evalQuadBezier(p.p0, p.p1, p.p2, eased);
          next.push({ ...p, x: pt.x, y: pt.y });
        }
      }

      projectilesRef.current = next;
      setProjectiles(next);

      if (landed.length > 0) {
        setImpactFlash((prev) => {
          const updated = { ...prev };
          for (const p of landed) {
            updated[p.targetId] = { badge: p.badgeText, nonce: now + Math.random() };
          }
          return updated;
        });

        // Fire spatialized impact + magazine cascade / completion acoustics outside state updater
        for (const p of landed) {
          if (p.targetKind === 'trash') {
            marbleAudio.playTrashClunk();
          } else {
            marbleAudio.playTargetPocket(p.pan, p.sizeBytes, p.comboStep);
          }

          if (!p.wasMultiTag) {
            if (p.remainingAfterFire > 0) {
              marbleAudio.playMagazineCascade(p.remainingAfterFire);
            } else if (p.targetKind !== 'skip') {
              window.setTimeout(() => marbleAudio.playQueueComplete(), 120);
            }
          }
        }
      }

      if (next.length > 0) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [projectiles.length > 0]);

  const fireAtTarget = useCallback(
    (target: TargetSlot, shiftHeld: boolean) => {
      if (!chamberNode) return;

      const snapshot: NodeUndoSnapshot = {
        domainLayer: chamberNode.domainLayer,
        paraStatus: chamberNode.paraStatus,
        gtdState: chamberNode.gtdState,
        tags: [...chamberNode.tags],
        confidence: chamberNode.confidence,
        confidenceReason: chamberNode.confidenceReason,
        locked: chamberNode.locked,
        userModified: chamberNode.userModified,
        trashed: chamberNode.trashed,
      };

      const domainInfo = DOMAIN_META[chamberNode.domainLayer];
      const ballColor = isCrt ? domainInfo.crtHex : domainInfo.ramsHex;
      const { p0, p1, p2 } = computeTrajectory(chamberPos, target);

      const isMultiTag = target.kind === 'folder' && deck === 'TAG_FOLDERS' && shiftHeld;
      let badgeText = '+1';

      if (target.kind === 'skip') {
        badgeText = 'SKIP';
        setSkippedIds((prev) => [...prev.filter((id) => id !== chamberNode.id), chamberNode.id]);
        if (pinnedChamberId === chamberNode.id) setPinnedChamberId(null);
      } else if (target.kind === 'trash') {
        badgeText = 'TRASH';
        onApplyNodePatch(chamberNode.id, {
          trashed: true,
          userModified: true,
        });
        setSessionClearedIds((prev) => new Set(prev).add(chamberNode.id));
        if (pinnedChamberId === chamberNode.id) setPinnedChamberId(null);
      } else if (target.domainLayer) {
        onApplyNodePatch(chamberNode.id, {
          domainLayer: target.domainLayer,
          confidence: 1.0,
          confidenceReason: 'Triaged in Hand Organize Arcade',
          locked: true,
          userModified: true,
        });
        setSessionClearedIds((prev) => new Set(prev).add(chamberNode.id));
        if (pinnedChamberId === chamberNode.id) setPinnedChamberId(null);
      } else if (target.paraStatus) {
        onApplyNodePatch(chamberNode.id, {
          paraStatus: target.paraStatus,
          confidence: 1.0,
          confidenceReason: 'PARA triaged in Hand Organize Arcade',
          locked: true,
          userModified: true,
        });
        setSessionClearedIds((prev) => new Set(prev).add(chamberNode.id));
        if (pinnedChamberId === chamberNode.id) setPinnedChamberId(null);
      } else if (target.tagValue) {
        const tag = target.tagValue;
        badgeText = `+#${tag}`;
        const nextTags = chamberNode.tags.includes(tag)
          ? chamberNode.tags
          : [...chamberNode.tags, tag];
        onApplyNodePatch(chamberNode.id, {
          tags: nextTags,
          confidence: chamberNode.confidence,
          userModified: true,
        });
        onAddGlobalTag(tag);
        if (!isMultiTag) {
          setSessionClearedIds((prev) => new Set(prev).add(chamberNode.id));
          if (pinnedChamberId === chamberNode.id) setPinnedChamberId(null);
        }
      }

      // Push Undo entry (cap at 30)
      setUndoStack((prev) => [
        ...prev.slice(-29),
        {
          nodeId: chamberNode.id,
          snapshot,
          targetId: target.id,
          wasSkip: target.kind === 'skip',
          wasMultiTag: isMultiTag,
        },
      ]);

      // Increment session hit counter for folders & trash
      if (target.kind !== 'skip') {
        setHitCounts((prev) => ({
          ...prev,
          [target.id]: (prev[target.id] || 0) + 1,
        }));
      }

      // Immediate plunger launch sound
      const pan = computeTargetPan(target);
      marbleAudio.playPlungerLaunch(pan, chamberNode.sizeBytes);

      const comboStep = isMultiTag ? multiTagComboRef.current : 0;
      if (isMultiTag) {
        multiTagComboRef.current += 1;
      }

      const remainingAfterFire = isMultiTag
        ? queue.length
        : target.kind === 'skip'
          ? queue.length
          : Math.max(0, queue.length - 1);

      // Trigger spring snap on vertical magazine when ball advances
      if (!isMultiTag) {
        setMagSnapKey((k) => k + 1);
      }

      // Spawn 190ms Bezier projectile
      const proj: Projectile = {
        id: `proj-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        color: ballColor,
        p0,
        p1,
        p2,
        startTime: performance.now(),
        duration: 190,
        x: p0.x,
        y: p0.y,
        targetId: target.id,
        targetKind: target.kind,
        pan,
        sizeBytes: chamberNode.sizeBytes,
        comboStep,
        wasMultiTag: isMultiTag,
        remainingAfterFire,
        badgeText,
      };
      projectilesRef.current = [...projectilesRef.current, proj];
      setProjectiles(projectilesRef.current);
    },
    [
      chamberNode,
      chamberPos,
      computeTargetPan,
      deck,
      isCrt,
      onAddGlobalTag,
      onApplyNodePatch,
      pinnedChamberId,
      queue.length,
    ]
  );

  const handleUndo = useCallback(() => {
    if (undoStack.length === 0) return;
    const last = undoStack[undoStack.length - 1];
    marbleAudio.playUndoChime();

    if (!last.wasSkip) {
      onApplyNodePatch(last.nodeId, last.snapshot, true);
      setHitCounts((counts) => ({
        ...counts,
        [last.targetId]: Math.max(0, (counts[last.targetId] || 0) - 1),
      }));
    }

    setSessionClearedIds((cleared) => {
      const next = new Set(cleared);
      next.delete(last.nodeId);
      return next;
    });
    setSkippedIds((skips) => skips.filter((id) => id !== last.nodeId));
    setPinnedChamberId(last.nodeId);
    onSelectNode(last.nodeId);
    setUndoStack((prev) => prev.slice(0, -1));
  }, [undoStack, onApplyNodePatch, onSelectNode]);

  const cycleDeck = useCallback(() => {
    setDeck((prev) =>
      prev === 'FIVE_LAYERS'
        ? 'TAG_FOLDERS'
        : prev === 'TAG_FOLDERS'
          ? 'PARA_FOLDERS'
          : 'FIVE_LAYERS'
    );
  }, []);

  const handleAddCustomTagSlot = () => {
    const clean = newTagDraft.trim().replace(/^#/, '').toLowerCase();
    if (!clean) {
      setAddingTag(false);
      return;
    }
    onAddGlobalTag(clean);
    setTagSlots((prev) => {
      if (prev.includes(clean)) return prev;
      if (prev.length >= 7) {
        return [...prev.slice(1), clean];
      }
      return [...prev, clean];
    });
    setNewTagDraft('');
    setAddingTag(false);
  };

  const handleRemoveTagSlot = (tag: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setTagSlots((prev) => (prev.length > 5 ? prev.filter((t) => t !== tag) : prev));
  };

  // Global keyboard controls for arcade gameplay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const inField =
        el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT');

      if (inField) {
        if (e.key === 'Escape' && addingTag) {
          e.preventDefault();
          setAddingTag(false);
        }
        return;
      }

      if (trashDrawerOpen) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          setTrashDrawerOpen(false);
        }
        return;
      }

      const key = e.key;
      const lower = key.toLowerCase();

      // Mute Toggle: M
      if (lower === 'm' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        handleToggleMute();
        return;
      }

      // Undo: Z or Ctrl/Cmd+Z
      if (lower === 'z') {
        e.preventDefault();
        handleUndo();
        return;
      }

      // Cycle Target Deck: Tab
      if (key === 'Tab') {
        e.preventDefault();
        cycleDeck();
        return;
      }

      // Aim Left: ArrowLeft, A, or W (in W/D keymap)
      if (key === 'ArrowLeft' || lower === 'a' || (keymap === 'WD' && lower === 'w')) {
        e.preventDefault();
        aimToIndex(aimIndex - 1);
        return;
      }

      // Aim Right: ArrowRight, D
      if (key === 'ArrowRight' || lower === 'd') {
        e.preventDefault();
        aimToIndex(aimIndex + 1);
        return;
      }

      // Quick Trash: Delete, Backspace, X
      if (key === 'Delete' || key === 'Backspace' || lower === 'x') {
        e.preventDefault();
        const trashTarget = targets[0];
        if (trashTarget) {
          setAimIndex(0);
          fireAtTarget(trashTarget, false);
        }
        return;
      }

      // Quick Skip: S or ArrowDown
      if (lower === 's' || key === 'ArrowDown') {
        e.preventDefault();
        const skipTarget = targets[targets.length - 1];
        if (skipTarget) {
          setAimIndex(targets.length - 1);
          fireAtTarget(skipTarget, false);
        }
        return;
      }

      // Fire: Space, Enter, ArrowUp, or W (in WASD keymap)
      if (
        key === ' ' ||
        key === 'Enter' ||
        key === 'ArrowUp' ||
        (keymap === 'WASD' && lower === 'w')
      ) {
        e.preventDefault();
        if (aimedTarget) {
          fireAtTarget(aimedTarget, e.shiftKey);
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [
    addingTag,
    trashDrawerOpen,
    keymap,
    aimIndex,
    aimToIndex,
    targets,
    aimedTarget,
    fireAtTarget,
    handleUndo,
    handleToggleMute,
    cycleDeck,
  ]);

  // Trajectory geometry for current aimed target
  const aimTrajectory = useMemo(() => {
    if (!aimedTarget || !chamberNode) return null;
    const { p0, p1, p2 } = computeTrajectory(chamberPos, aimedTarget);
    const angle = Math.atan2(p2.y - p1.y, p2.x - p1.x);
    const headLen = 10;
    const ax1 = p2.x - Math.cos(angle - 0.48) * headLen;
    const ay1 = p2.y - Math.sin(angle - 0.48) * headLen;
    const ax2 = p2.x - Math.cos(angle + 0.48) * headLen;
    const ay2 = p2.y - Math.sin(angle + 0.48) * headLen;
    return {
      pathD: `M ${p0.x} ${p0.y} Q ${p1.x} ${p1.y} ${p2.x} ${p2.y}`,
      arrowPoints: `${p2.x},${p2.y} ${ax1},${ay1} ${ax2},${ay2}`,
      color:
        aimedTarget.kind === 'trash'
          ? isCrt
            ? '#FF6B00'
            : '#D95326'
          : isCrt
            ? '#FFB000'
            : '#D95326',
    };
  }, [aimedTarget, chamberNode, chamberPos, isCrt]);

  const chamberBallColor = chamberNode
    ? isCrt
      ? DOMAIN_META[chamberNode.domainLayer].crtHex
      : DOMAIN_META[chamberNode.domainLayer].ramsHex
    : 'var(--text-muted)';

  const haloStyle: React.CSSProperties = {
    textShadow: isCrt
      ? '-1px -1px 0 #090C08, 1px -1px 0 #090C08, -1px 1px 0 #090C08, 1px 1px 0 #090C08, 0 0 3px #090C08'
      : '-1px -1px 0 #F2F0EA, 1px -1px 0 #F2F0EA, -1px 1px 0 #F2F0EA, 1px 1px 0 #F2F0EA',
  };

  return (
    <section
      style={{
        left: `${leftInset}px`,
        right: `${rightInset}px`,
        top: '16px',
        bottom: '64px',
      }}
      className="fixed z-[25] braun-panel rounded-[4px] flex flex-col overflow-hidden transition-[left,right] duration-200"
      aria-label="Hand Organize Pinball Triage Arena"
    >
      {/* Inline animation keyframes for vertical magazine spring snap & +1 pop */}
      <style>{`
        @keyframes braunMagSnap {
          0% { transform: translateY(18px); }
          65% { transform: translateY(-2.5px); }
          100% { transform: translateY(0px); }
        }
        @keyframes braunHitPop {
          0% { opacity: 1; transform: translate(-50%, 0px) scale(0.9); }
          35% { opacity: 1; transform: translate(-50%, -14px) scale(1.08); }
          100% { opacity: 0; transform: translate(-50%, -26px) scale(1); }
        }
      `}</style>

      {/* Top Compact HUD Strip */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--bg-panel)] px-3 py-2 space-y-2">
        {/* Row 1: Title + Queue Source Switcher + Undo + Trash Bin + Close */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="font-mono-tabular text-[11px] font-bold tracking-[0.06em] text-[var(--text-primary)] whitespace-nowrap">
              HAND ORGANIZE
            </span>

            {/* Queue Source Selector */}
            <div
              className="braun-well rounded-[3px] p-[2px] flex items-center gap-0.5"
              role="group"
              aria-label="Queue source selector"
            >
              {(
                [
                  { id: 'needs_input', label: 'Needs Input', count: queueCounts.needs_input },
                  { id: 'untagged', label: 'Untagged', count: queueCounts.untagged },
                  { id: 'orphans', label: 'Orphans', count: queueCounts.orphans },
                  { id: 'all', label: 'All in Scope', count: queueCounts.all },
                ] as const
              ).map((src) => (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => handleQueueSourceChange(src.id)}
                  className={`px-2 h-6 rounded-[2px] text-[10px] font-medium whitespace-nowrap flex items-center gap-1 cursor-pointer transition-colors ${
                    queueSource === src.id
                      ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  <span>{src.label}</span>
                  <span className="font-mono-tabular opacity-75">{src.count}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={handleUndo}
              disabled={undoStack.length === 0}
              className="braun-btn h-7 px-2 text-[10px] font-mono-tabular"
              title="Undo last triage shot (Z / Ctrl+Z)"
            >
              <Undo2 className="w-3 h-3" />
              <span>UNDO (Z){undoStack.length > 0 ? ` [${undoStack.length}]` : ''}</span>
            </button>

            <button
              type="button"
              onClick={() => setTrashDrawerOpen((o) => !o)}
              className={`braun-btn h-7 px-2 text-[10px] font-mono-tabular ${
                trashDrawerOpen || trashedNodes.length > 0 ? 'braun-btn-primary' : ''
              }`}
              title="Open Quarantine Trash Drawer & Windows Recycle Bin script exporter"
            >
              <Trash2 className="w-3 h-3" />
              <span>TRASH BIN ({trashedNodes.length})</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              className="braun-btn w-7 h-7 p-0"
              title="Exit Hand Organize Arena (Esc / G)"
              aria-label="Exit Hand Organize Arena"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Row 2: 3-Deck Target Switcher ([ TAB ]) + Inline [+ TAG] + Keymap Toggle */}
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="font-mono-tabular text-[10px] text-[var(--text-muted)]">[ TAB ]</span>
            <div
              className="braun-well rounded-[3px] p-[2px] flex items-center gap-0.5"
              role="group"
              aria-label="Target folder deck switcher"
            >
              {(
                [
                  { id: 'FIVE_LAYERS', label: '1. 5-LAYER FOLDERS' },
                  { id: 'TAG_FOLDERS', label: '2. TAG FOLDERS' },
                  { id: 'PARA_FOLDERS', label: '3. PARA FOLDERS' },
                ] as const
              ).map((d) => (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => setDeck(d.id)}
                  className={`px-2 h-6 rounded-[2px] text-[10px] font-mono-tabular font-semibold whitespace-nowrap cursor-pointer transition-colors ${
                    deck === d.id
                      ? 'bg-[var(--switch-active-bg)] text-[var(--switch-active-fg)]'
                      : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                  }`}
                >
                  {d.label}
                </button>
              ))}
            </div>

            {deck === 'TAG_FOLDERS' && (
              <div className="flex items-center gap-1">
                {addingTag ? (
                  <div className="flex items-center gap-1">
                    <input
                      ref={newTagInputRef}
                      type="text"
                      value={newTagDraft}
                      onChange={(e) => setNewTagDraft(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          handleAddCustomTagSlot();
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setAddingTag(false);
                        }
                      }}
                      list="arcade-global-tags"
                      placeholder="custom-tag..."
                      dir="auto"
                      className="braun-input h-6 w-28 px-1.5 text-[10px] font-mono-tabular"
                    />
                    <datalist id="arcade-global-tags">
                      {globalTags.map((gt) => (
                        <option key={gt} value={gt} />
                      ))}
                    </datalist>
                    <button
                      type="button"
                      onClick={handleAddCustomTagSlot}
                      className="braun-btn braun-btn-primary h-6 px-1.5 text-[10px]"
                    >
                      PIN
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setAddingTag(true);
                      window.setTimeout(() => newTagInputRef.current?.focus(), 20);
                    }}
                    className="braun-btn h-6 px-2 text-[10px] font-mono-tabular"
                    title="Pin a custom tag folder onto the arch (max 7)"
                  >
                    <Plus className="w-3 h-3" />
                    <span>+ TAG</span>
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {deck === 'TAG_FOLDERS' && (
              <span className="font-mono-tabular text-[10px] text-[var(--text-muted)] hidden xl:inline">
                SHIFT+FIRE: MULTI-TAG
              </span>
            )}
            <button
              type="button"
              onClick={handleToggleMute}
              className={`braun-btn h-6 px-2 text-[10px] font-mono-tabular ${
                audioMuted ? 'opacity-70' : ''
              }`}
              title="Toggle physical glass marble sound effects (M)"
            >
              {audioMuted ? <VolumeX className="w-3 h-3" /> : <Volume2 className="w-3 h-3" />}
              <span>SFX: {audioMuted ? 'MUTE' : 'ON'}</span>
            </button>
            <button
              type="button"
              onClick={() => setKeymap((k) => (k === 'WD' ? 'WASD' : 'WD'))}
              className="braun-btn h-6 px-2 text-[10px] font-mono-tabular"
              title={
                keymap === 'WD'
                  ? 'W / A / Left aim left, D / Right aim right, Space / Enter / Up fire'
                  : 'A / Left aim left, D / Right aim right, W / Space / Enter / Up fire'
              }
            >
              <Keyboard className="w-3 h-3" />
              <span>KEYS: {keymap === 'WD' ? 'W/D' : 'WASD'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Main Interactive Pinball Arena Stage */}
      <div
        ref={stageRef}
        className="relative flex-1 min-h-0 overflow-hidden select-none"
        style={{
          backgroundColor: isCrt ? '#090C08' : '#F2F0EA',
          backgroundImage: `radial-gradient(${isCrt ? '#1E331A' : '#D9D6CC'} 1.1px, transparent 1.1px)`,
          backgroundSize: '28px 28px',
        }}
      >
        {/* SVG Layer: Parabolic Arch Rail, Turret Rings, Quadratic Bezier Trajectory, Flying Projectiles */}
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none"
          width={stageSize.w}
          height={stageSize.h}
        >
          {/* Parabolic Arch Subtle Guide Rail */}
          {archGuidePath && (
            <path
              d={archGuidePath}
              fill="none"
              stroke={isCrt ? '#223B1E' : '#D4D1C7'}
              strokeWidth="1"
              strokeDasharray="4 6"
            />
          )}

          {/* Curved Dashed Quadratic Bezier Aim Trajectory + Arrowhead */}
          {aimTrajectory && (
            <g>
              <path
                d={aimTrajectory.pathD}
                fill="none"
                stroke={aimTrajectory.color}
                strokeWidth="2"
                strokeDasharray="6 5"
                strokeLinecap="round"
                opacity={isCrt ? 0.92 : 0.85}
              />
              <polygon points={aimTrajectory.arrowPoints} fill={aimTrajectory.color} />
            </g>
          )}

          {/* Bottom-Center Dashed Concentric Aiming Turret Ring (r = 46px) */}
          <g>
            <circle
              cx={chamberPos.x}
              cy={chamberPos.y}
              r={46}
              fill="none"
              stroke={isCrt ? '#44853B' : '#B9B5AA'}
              strokeWidth="1.4"
              strokeDasharray="5 5"
            />
            <circle
              cx={chamberPos.x}
              cy={chamberPos.y}
              r={26}
              fill="none"
              stroke={isCrt ? '#223B1E' : '#D4D1C7'}
              strokeWidth="1"
            />
            {/* Turret Cardinal Ticks */}
            <line
              x1={chamberPos.x - 52}
              y1={chamberPos.y}
              x2={chamberPos.x - 42}
              y2={chamberPos.y}
              stroke={isCrt ? '#4C8C42' : '#8E8B82'}
              strokeWidth="1.2"
            />
            <line
              x1={chamberPos.x + 42}
              y1={chamberPos.y}
              x2={chamberPos.x + 52}
              y2={chamberPos.y}
              stroke={isCrt ? '#4C8C42' : '#8E8B82'}
              strokeWidth="1.2"
            />
            <line
              x1={chamberPos.x}
              y1={chamberPos.y - 52}
              x2={chamberPos.x}
              y2={chamberPos.y - 42}
              stroke={isCrt ? '#4C8C42' : '#8E8B82'}
              strokeWidth="1.2"
            />
          </g>

          {/* In-Flight Ballistic Projectiles (190ms Bezier launch) */}
          {projectiles.map((p) => (
            <g key={p.id}>
              <circle
                cx={p.x}
                cy={p.y}
                r={10}
                fill={p.color}
                stroke={isCrt ? '#090C08' : '#FAF9F5'}
                strokeWidth="1.8"
              />
            </g>
          ))}
        </svg>

        {/* Interactive Target Nodes: Trash Bin (0), Parabolic Arch Folders (1..K), Skip Chute (K+1) */}
        {targets.map((target, idx) => {
          const isAimed = idx === aimIndex;
          const hits = hitCounts[target.id] || 0;
          const flash = impactFlash[target.id];
          const dotColor = isCrt ? target.colorCrt : target.colorRams;

          if (target.kind === 'folder') {
            const folderFill = isAimed
              ? isCrt
                ? '#7BFF65'
                : '#FFFFFF'
              : isCrt
                ? '#111810'
                : '#FAF9F5';
            const folderStroke = isAimed
              ? isCrt
                ? '#FFB000'
                : '#D95326'
              : isCrt
                ? '#366830'
                : '#C4C0B5';
            const folderStrokeWidth = isAimed ? 2.2 : 1.3;
            const iconTextColor = isAimed
              ? isCrt
                ? '#090C08'
                : '#1D1D1B'
              : isCrt
                ? '#7BFF65'
                : '#52504A';

            return (
              <div
                key={target.id}
                style={{
                  left: `${target.x}px`,
                  top: `${target.y}px`,
                  transform: `translate(-50%, -50%) scale(${isAimed ? 1.22 : 1})`,
                  filter:
                    isAimed && isCrt
                      ? 'drop-shadow(0 0 9px rgba(255, 176, 0, 0.85))'
                      : 'none',
                }}
                onPointerEnter={() => aimToIndex(idx)}
                onClick={(e) => {
                  setAimIndex(idx);
                  fireAtTarget(target, e.shiftKey);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    fireAtTarget(target, e.shiftKey);
                  }
                }}
                className="absolute flex flex-col items-center cursor-pointer transition-transform duration-150 ease-out group"
              >
                {/* Impact +1 / +#tag Pop Badge */}
                {flash && (
                  <span
                    key={flash.nonce}
                    style={{ animation: 'braunHitPop 480ms ease-out forwards' }}
                    className="pointer-events-none absolute -top-5 left-1/2 font-mono-tabular text-[11px] font-bold whitespace-nowrap text-[var(--accent-primary)]"
                  >
                    {flash.badge}
                  </span>
                )}

                {/* Crisp 64x52px Hardware / Terminal Folder SVG */}
                <div className="relative w-[64px] h-[52px]">
                  <svg width="64" height="52" viewBox="0 0 64 52" className="block overflow-visible">
                    <path
                      d="M3 10 C3 6.5 5.5 4 9 4 L24 4 L29 10 L55 10 C58.5 10 61 12.5 61 16 L61 44 C61 47.5 58.5 50 55 50 L9 50 C5.5 50 3 47.5 3 44 Z"
                      fill={folderFill}
                      stroke={folderStroke}
                      strokeWidth={folderStrokeWidth}
                    />
                    {/* Recessed Folder Lip */}
                    <line
                      x1="8"
                      y1="18"
                      x2="56"
                      y2="18"
                      stroke={folderStroke}
                      strokeWidth="1"
                      opacity="0.55"
                    />
                    {/* Domain / Tag Semantic Indicator Dot */}
                    <circle cx="14" cy="34" r="5" fill={dotColor} />
                    {/* Short Technical Code */}
                    <text
                      x="54"
                      y="37"
                      textAnchor="end"
                      fill={iconTextColor}
                      fontSize="9"
                      fontFamily='"JetBrains Mono", Consolas, monospace'
                      fontWeight="600"
                    >
                      {target.shortCode.slice(0, 7)}
                    </text>
                  </svg>

                  {/* Optional unpin button on Tag Folder slots when > 5 slots */}
                  {deck === 'TAG_FOLDERS' && tagSlots.length > 5 && target.tagValue && (
                    <button
                      type="button"
                      onClick={(e) => handleRemoveTagSlot(target.tagValue!, e)}
                      title="Remove tag slot"
                      className="opacity-0 group-hover:opacity-100 absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-[var(--bg-panel)] border border-[var(--border-strong)] flex items-center justify-center text-[var(--text-muted)] hover:text-[var(--accent-primary)] cursor-pointer transition-opacity"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  )}
                </div>

                {/* Target Label + Live Session Hit Counter */}
                <span
                  dir={isRtlText(target.label) ? 'rtl' : 'ltr'}
                  style={haloStyle}
                  className={`mt-1.5 text-[11px] font-semibold text-center max-w-[116px] leading-tight truncate ${
                    isAimed ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]'
                  }`}
                >
                  {target.label}
                </span>
                <span
                  style={haloStyle}
                  className="font-mono-tabular text-[10px] text-[var(--text-muted)]"
                >
                  {hits > 0 ? `+${hits} hit${hits === 1 ? '' : 's'}` : '0'}
                </span>
              </div>
            );
          }

          if (target.kind === 'trash') {
            return (
              <button
                key={target.id}
                type="button"
                style={{
                  left: `${target.x}px`,
                  top: `${target.y}px`,
                  transform: `translate(-50%, -50%) scale(${isAimed ? 1.18 : 1})`,
                  filter:
                    isAimed && isCrt
                      ? 'drop-shadow(0 0 8px rgba(255, 107, 0, 0.85))'
                      : 'none',
                }}
                onPointerEnter={() => aimToIndex(idx)}
                onClick={() => {
                  setAimIndex(idx);
                  fireAtTarget(target, false);
                }}
                className={`absolute w-[92px] py-2.5 px-2 rounded-[4px] border flex flex-col items-center gap-1 cursor-pointer transition-transform duration-150 ${
                  isAimed
                    ? isCrt
                      ? 'bg-[#2B1608] border-[#FF6B00] text-[#FFB000]'
                      : 'bg-[#FFFFFF] border-2 border-[#D95326] text-[#D95326]'
                    : 'bg-[var(--bg-panel)] border-[var(--border-hairline)] text-[var(--text-secondary)]'
                }`}
                title="Quarantine file to Trash Bin (Delete / Backspace / X)"
              >
                {flash && (
                  <span
                    key={flash.nonce}
                    style={{ animation: 'braunHitPop 480ms ease-out forwards' }}
                    className="pointer-events-none absolute -top-5 left-1/2 font-mono-tabular text-[10px] font-bold text-[var(--accent-primary)]"
                  >
                    {flash.badge}
                  </span>
                )}
                <Trash2 className="w-5 h-5" />
                <span className="font-mono-tabular text-[10px] font-bold tracking-[0.04em]">
                  TRASH BIN
                </span>
                <span className="font-mono-tabular text-[9px] opacity-75">
                  DEL · [{trashedNodes.length}]
                </span>
              </button>
            );
          }

          // Bottom-Right Skip / Re-Queue Chute
          return (
            <button
              key={target.id}
              type="button"
              style={{
                left: `${target.x}px`,
                top: `${target.y}px`,
                transform: `translate(-50%, -50%) scale(${isAimed ? 1.18 : 1})`,
                filter:
                  isAimed && isCrt
                    ? 'drop-shadow(0 0 8px rgba(255, 176, 0, 0.75))'
                    : 'none',
              }}
              onPointerEnter={() => aimToIndex(idx)}
              onClick={() => {
                setAimIndex(idx);
                fireAtTarget(target, false);
              }}
              className={`absolute w-[92px] py-2.5 px-2 rounded-[4px] border flex flex-col items-center gap-1 cursor-pointer transition-transform duration-150 ${
                isAimed
                  ? isCrt
                    ? 'bg-[#172814] border-[#FFB000] text-[#7BFF65]'
                    : 'bg-[#FFFFFF] border-2 border-[#D95326] text-[#1D1D1B]'
                  : 'bg-[var(--bg-panel)] border-[var(--border-hairline)] text-[var(--text-secondary)]'
              }`}
              title="Skip & cycle current file to back of magazine (S / Down Arrow)"
            >
              {flash && (
                <span
                  key={flash.nonce}
                  style={{ animation: 'braunHitPop 480ms ease-out forwards' }}
                  className="pointer-events-none absolute -top-5 left-1/2 font-mono-tabular text-[10px] font-bold text-[var(--text-secondary)]"
                >
                  {flash.badge}
                </span>
              )}
              <SkipForward className="w-5 h-5" />
              <span className="font-mono-tabular text-[10px] font-bold tracking-[0.04em]">
                SKIP CHUTE
              </span>
              <span className="font-mono-tabular text-[9px] opacity-75">S / ↓</span>
            </button>
          );
        })}

        {/* Active Chambered Ball + Pure Floating Filename Label (Zero Label Box) */}
        {chamberNode ? (
          <div
            style={{
              left: `${chamberPos.x}px`,
              top: `${chamberPos.y}px`,
            }}
            className="absolute -translate-x-1/2 -translate-y-1/2 flex flex-col items-center pointer-events-none"
          >
            {/* Active 22px (r=11px) Chambered Ball */}
            <div
              className="w-[22px] h-[22px] rounded-full border-2"
              style={{
                backgroundColor: chamberBallColor,
                borderColor: isCrt ? '#090C08' : '#FAF9F5',
              }}
            />

            {/* Pure Floating Label Above Turret (Zero Background Box) */}
            <div
              dir={isRtlText(chamberNode.name) ? 'rtl' : 'ltr'}
              style={haloStyle}
              className="absolute -top-[58px] whitespace-nowrap text-[12px] font-semibold text-[var(--text-primary)] tracking-tight"
            >
              {formatChamberName(chamberNode.name)}
            </div>
            <div
              style={haloStyle}
              className="absolute -top-[42px] whitespace-nowrap font-mono-tabular text-[10px] text-[var(--text-muted)]"
            >
              {chamberNode.folderPath ? `/${chamberNode.folderPath}` : '/root'} ·{' '}
              {Math.round(chamberNode.confidence * 100)}%
            </div>
          </div>
        ) : (
          <div
            style={{
              left: `${chamberPos.x}px`,
              top: `${chamberPos.y - 8}px`,
            }}
            className="absolute -translate-x-1/2 -translate-y-1/2 text-center space-y-2"
          >
            <div className="font-mono-tabular text-[12px] font-bold text-[var(--text-primary)]">
              MAGAZINE EMPTY [0]
            </div>
            <p className="text-[11px] text-[var(--text-muted)] max-w-[240px]">
              All files in this queue are organized. Switch queue source above or exit to inspect
              the graph.
            </p>
            <div className="flex items-center justify-center gap-2 pt-1">
              {queueSource !== 'all' && (
                <button
                  type="button"
                  onClick={() => handleQueueSourceChange('all')}
                  className="braun-btn h-7 px-2.5 text-[10px] font-mono-tabular"
                >
                  LOAD ALL IN SCOPE
                </button>
              )}
              <button
                type="button"
                onClick={onClose}
                className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] font-mono-tabular"
              >
                RETURN TO GRAPH
              </button>
            </div>
          </div>
        )}

        {/* Vertical Pinball Magazine Chute (خشاب پینبال) Holding Next 5 Queued Balls */}
        <div
          style={{
            left: `${chamberPos.x}px`,
            top: `${chamberPos.y + 50}px`,
          }}
          className="absolute -translate-x-1/2 flex flex-col items-center gap-1"
        >
          <div
            className="braun-well w-[34px] h-[88px] rounded-[3px] border border-[var(--border-hairline)] py-1.5 flex flex-col items-center justify-start gap-1.5 overflow-hidden"
            title="Pinball magazine: next 5 queued files"
          >
            <div
              key={magSnapKey}
              style={{ animation: 'braunMagSnap 210ms cubic-bezier(0.22, 1.35, 0.36, 1)' }}
              className="flex flex-col items-center gap-1.5"
            >
              {magazinePreview.map((queued, i) => {
                const qColor = isCrt
                  ? DOMAIN_META[queued.domainLayer].crtHex
                  : DOMAIN_META[queued.domainLayer].ramsHex;
                return (
                  <div
                    key={queued.id}
                    title={queued.name}
                    className="w-[12px] h-[12px] rounded-full border shrink-0"
                    style={{
                      backgroundColor: qColor,
                      borderColor: isCrt ? '#090C08' : '#FAF9F5',
                      opacity: Math.max(0.45, 1 - i * 0.12),
                    }}
                  />
                );
              })}
              {magazinePreview.length === 0 && (
                <span className="font-mono-tabular text-[9px] text-[var(--text-muted)] mt-5">
                  —
                </span>
              )}
            </div>
          </div>
          <span
            style={haloStyle}
            className="font-mono-tabular text-[10px] font-semibold text-[var(--text-secondary)]"
          >
            MAG [{queue.length}]
          </span>
        </div>

        {/* Bottom Subtle Hardware Key Legend */}
        <div className="absolute bottom-2 left-3 right-3 flex items-center justify-between text-[10px] font-mono-tabular text-[var(--text-muted)] pointer-events-none">
          <span style={haloStyle}>
            AIM: {keymap === 'WD' ? 'W/A/← · D/→' : 'A/← · D/→'} · FIRE:{' '}
            {keymap === 'WD' ? 'SPACE/ENTER/↑' : 'W/SPACE/ENTER'}
          </span>
          <span style={haloStyle} className="hidden md:inline">
            TAB: DECK · S/↓: SKIP · DEL/X: TRASH · Z: UNDO · M: SFX
          </span>
        </div>

        {/* Quarantine Trash Drawer Overlay */}
        {trashDrawerOpen && (
          <div className="absolute inset-0 z-30 bg-[var(--bg-panel)]/95 flex flex-col overflow-hidden border-t border-[var(--border-hairline)]">
            <div className="px-4 py-3 border-b border-[var(--border-hairline)] flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2">
                <Trash2 className="w-4 h-4 text-[var(--accent-primary)]" />
                <span className="font-mono-tabular text-[12px] font-bold text-[var(--text-primary)]">
                  QUARANTINE TRASH BIN [{trashedNodes.length}]
                </span>
                <span className="text-[11px] text-[var(--text-muted)] hidden sm:inline">
                  Safe non-destructive staging — no disk files deleted yet
                </span>
              </div>

              <div className="flex items-center gap-1.5">
                {trashedNodes.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={onRestoreAllTrashed}
                      className="braun-btn h-7 px-2.5 text-[10px] font-mono-tabular"
                    >
                      <RotateCcw className="w-3 h-3" />
                      <span>RESTORE ALL</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => downloadRecycleBinPs1(workspaceName, trashedNodes)}
                      className="braun-btn braun-btn-primary h-7 px-2.5 text-[10px] font-mono-tabular"
                    >
                      <Download className="w-3 h-3" />
                      <span>EXPORT RECYCLE-BIN SCRIPT (.ps1)</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setTrashDrawerOpen(false)}
                  className="braun-btn w-7 h-7 p-0"
                  aria-label="Close quarantine trash drawer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto braun-scroll p-4">
              {trashedNodes.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center gap-2 text-[var(--text-muted)]">
                  <Trash2 className="w-6 h-6 opacity-50" />
                  <p className="text-[12px]">Quarantine Trash Bin is empty.</p>
                  <p className="text-[11px] max-w-[320px]">
                    Shoot unwanted files left into the Trash Bin (or press Delete / X) to stage
                    them for safe Windows Recycle Bin cleanup.
                  </p>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {trashedNodes.map((item) => (
                    <div
                      key={item.id}
                      className="braun-well rounded-[3px] px-3 py-2 border border-[var(--border-hairline)] flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 flex-1">
                        <div
                          dir={isRtlText(item.name) ? 'rtl' : 'ltr'}
                          className="text-[12px] font-semibold text-[var(--text-primary)] truncate"
                        >
                          {item.name}
                        </div>
                        <div
                          dir="auto"
                          className="font-mono-tabular text-[10px] text-[var(--text-muted)] truncate"
                        >
                          {item.relativePath}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => onRestoreNode(item.id)}
                        className="braun-btn h-7 px-2.5 text-[10px] font-mono-tabular shrink-0"
                      >
                        <RotateCcw className="w-3 h-3" />
                        <span>RESTORE</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
};
