import { DomainLayer, FileNode, GraphEdge, LayoutMode, ParaStatus } from '../types/graph';
import { sanitizeFinite } from './viewportMath';

export interface SimNode {
  id: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  degree: number;
  pinned: boolean;
  file: FileNode;
}

export interface ZoneAnchor {
  key: string;
  label: string;
  x: number;
  y: number;
  colorKey?: DomainLayer;
}

export interface LayerBasin {
  layer: DomainLayer;
  label: string;
  cx: number;
  cy: number;
  radius: number;
  count: number;
}

export interface ExplodeMeta {
  ringRadii: number[];
  orphanTray: {
    x: number;
    y: number;
    width: number;
    height: number;
    count: number;
  } | null;
}

export const MAX_WORLD_EXTENT = 30_000;
const LARGE_GRAPH_FORCE_THRESHOLD = 600;
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

const ALL_DOMAIN_LAYERS: DomainLayer[] = [
  'FILES_ASSETS',
  'TASKS_PROJECTS',
  'KNOWLEDGE',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];

export const PARA_ANCHORS: Record<ParaStatus, ZoneAnchor> = {
  PROJECT: { key: 'PROJECT', label: '1. PROJECTS', x: -320, y: -215 },
  AREA: { key: 'AREA', label: '2. AREAS', x: 320, y: -215 },
  RESOURCE: { key: 'RESOURCE', label: '3. RESOURCES', x: -320, y: 215 },
  ARCHIVE: { key: 'ARCHIVE', label: '4. ARCHIVES', x: 320, y: 215 },
};

export const LAYER_ANCHORS: Record<DomainLayer, ZoneAnchor> = {
  FILES_ASSETS: {
    key: 'FILES_ASSETS',
    label: 'FILES & ASSETS',
    x: -370,
    y: -175,
    colorKey: 'FILES_ASSETS',
  },
  TASKS_PROJECTS: {
    key: 'TASKS_PROJECTS',
    label: 'TASKS & PROJECTS',
    x: 0,
    y: -260,
    colorKey: 'TASKS_PROJECTS',
  },
  KNOWLEDGE: {
    key: 'KNOWLEDGE',
    label: 'KNOWLEDGE',
    x: 370,
    y: -175,
    colorKey: 'KNOWLEDGE',
  },
  TOOLS_SYSTEMS: {
    key: 'TOOLS_SYSTEMS',
    label: 'TOOLS & SYSTEMS',
    x: -235,
    y: 225,
    colorKey: 'TOOLS_SYSTEMS',
  },
  ARCHIVE_BACKUP: {
    key: 'ARCHIVE_BACKUP',
    label: 'ARCHIVE & BACKUP',
    x: 235,
    y: 225,
    colorKey: 'ARCHIVE_BACKUP',
  },
};

function clampCoord(val: number): number {
  const safe = sanitizeFinite(val, 0);
  if (safe > MAX_WORLD_EXTENT) return MAX_WORLD_EXTENT;
  if (safe < -MAX_WORLD_EXTENT) return -MAX_WORLD_EXTENT;
  return safe;
}

function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967295;
}

function ccw(ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

function segmentsIntersect(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
  dx: number,
  dy: number
): boolean {
  const d1 = ccw(ax, ay, bx, by, cx, cy);
  const d2 = ccw(ax, ay, bx, by, dx, dy);
  const d3 = ccw(cx, cy, dx, dy, ax, ay);
  const d4 = ccw(cx, cy, dx, dy, bx, by);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function masterRoleBonus(file: FileNode): number {
  if (file.ext === '.md') return 3;
  if (['.psd', '.psb', '.ai', '.indd'].includes(file.ext)) return 2;
  return 0;
}

/**
 * Computes non-overlapping, bounded spatial basins for the five DomainLayers.
 * Basin radii grow sublinearly as O(sqrt(count)) and are arranged on a guaranteed
 * non-overlapping pentagon so even 25,000+ nodes stay cleanly partitioned and bounded.
 */
export function computeFiveLayerBasins(
  layerCounts: Partial<Record<DomainLayer, number>>
): Record<DomainLayer, LayerBasin> {
  const radii: Record<DomainLayer, number> = {
    FILES_ASSETS: 140,
    TASKS_PROJECTS: 140,
    KNOWLEDGE: 140,
    TOOLS_SYSTEMS: 140,
    ARCHIVE_BACKUP: 140,
  };

  let maxRadius = 140;
  for (const layer of ALL_DOMAIN_LAYERS) {
    const cnt = Math.max(0, layerCounts[layer] ?? 0);
    // Spacing scales smoothly with sqrt(cnt); capped cleanly within world bounds
    const r = Math.min(4800, Math.max(140, 92 + Math.sqrt(cnt) * 18.5));
    radii[layer] = r;
    if (r > maxRadius) maxRadius = r;
  }

  // Pentagon chord between adjacent vertices = 2 * R * sin(pi/5) ~= 1.17557 * R
  // Guarantee chord >= 2 * maxRadius + gap so no two basins ever touch or overlap
  const gap = Math.max(110, maxRadius * 0.22);
  const ringRadius = Math.min(
    MAX_WORLD_EXTENT - maxRadius - 200,
    Math.max(330, (2 * maxRadius + gap) / (2 * Math.sin(Math.PI / 5)))
  );

  // Place TASKS_PROJECTS at top (-pi/2), KNOWLEDGE upper-right, ARCHIVE_BACKUP lower-right,
  // TOOLS_SYSTEMS lower-left, FILES_ASSETS upper-left (preserving original visual orientation)
  const orderedAngles: Array<[DomainLayer, number]> = [
    ['TASKS_PROJECTS', -Math.PI / 2],
    ['KNOWLEDGE', -Math.PI / 2 + (2 * Math.PI) / 5],
    ['ARCHIVE_BACKUP', -Math.PI / 2 + (4 * Math.PI) / 5],
    ['TOOLS_SYSTEMS', -Math.PI / 2 + (6 * Math.PI) / 5],
    ['FILES_ASSETS', -Math.PI / 2 + (8 * Math.PI) / 5],
  ];

  const basins = {} as Record<DomainLayer, LayerBasin>;
  for (const [layer, angle] of orderedAngles) {
    basins[layer] = {
      layer,
      label: LAYER_ANCHORS[layer].label,
      cx: Math.cos(angle) * ringRadius,
      cy: Math.sin(angle) * ringRadius,
      radius: radii[layer],
      count: Math.max(0, layerCounts[layer] ?? 0),
    };
  }
  return basins;
}

interface GridCell {
  gx: number;
  gy: number;
  nodes: SimNode[];
  cx: number;
  cy: number;
  mass: number;
}

export class ForceGraphSimulation {
  public nodes: SimNode[] = [];
  public edges: GraphEdge[] = [];
  public nodeMap = new Map<string, SimNode>();
  public layoutMode: LayoutMode = 'FREE_FORCE';
  public alpha = 1.0;

  // Dynamic bounded 5-layer basins & target coordinates
  public layerBasins: Record<DomainLayer, LayerBasin> = computeFiveLayerBasins({});
  public paraSpan = { x: 320, y: 215, halfW: 260, halfH: 185 };

  // EXPLODE_RADIAL computed targets, spanning-tree edges & guide geometry
  public treeEdgeIds = new Set<string>();
  public explodeTargets = new Map<string, { x: number; y: number }>();
  public explodeMeta: ExplodeMeta = { ringRadii: [], orphanTray: null };

  // Deterministic packing targets for FIVE_LAYERS / PARA_QUADRANTS / large FREE_FORCE
  private structuredTargets = new Map<string, { x: number; y: number }>();

  private draggedNodeId: string | null = null;
  private lastGraphSignature = '';

  public getLayerBasins(): LayerBasin[] {
    return ALL_DOMAIN_LAYERS.map((l) => this.layerBasins[l]);
  }

  public getLayerBounds(layer: DomainLayer): {
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  } {
    const basin = this.layerBasins[layer];
    return {
      minX: basin.cx - basin.radius,
      maxX: basin.cx + basin.radius,
      minY: basin.cy - basin.radius,
      maxY: basin.cy + basin.radius,
    };
  }

  public syncData(files: FileNode[], edges: GraphEdge[], layoutMode: LayoutMode): void {
    const prevPositions = new Map<
      string,
      { x: number; y: number; vx: number; vy: number; pinned: boolean }
    >();
    for (const n of this.nodes) {
      prevPositions.set(n.id, {
        x: clampCoord(n.x),
        y: clampCoord(n.y),
        vx: sanitizeFinite(n.vx, 0),
        vy: sanitizeFinite(n.vy, 0),
        pinned: n.pinned,
      });
    }

    const prevNodeCount = this.nodes.length;
    const degreeMap = new Map<string, number>();
    for (const e of edges) {
      degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
    }

    // Recompute dynamic 5-layer basins & PARA quadrant spans based on current counts
    const layerCounts: Partial<Record<DomainLayer, number>> = {};
    const paraCounts: Record<ParaStatus, number> = {
      PROJECT: 0,
      AREA: 0,
      RESOURCE: 0,
      ARCHIVE: 0,
    };
    for (const f of files) {
      layerCounts[f.domainLayer] = (layerCounts[f.domainLayer] ?? 0) + 1;
      if (paraCounts[f.paraStatus] !== undefined) {
        paraCounts[f.paraStatus]++;
      }
    }
    this.layerBasins = computeFiveLayerBasins(layerCounts);
    const maxPara = Math.max(1, paraCounts.PROJECT, paraCounts.AREA, paraCounts.RESOURCE, paraCounts.ARCHIVE);
    const quadHalf = Math.min(4800, Math.max(240, 140 + Math.sqrt(maxPara) * 20));
    this.paraSpan = {
      x: quadHalf + 80,
      y: quadHalf * 0.72 + 70,
      halfW: quadHalf,
      halfH: quadHalf * 0.72,
    };

    const layoutChanged = this.layoutMode !== layoutMode;
    this.layoutMode = layoutMode;
    this.edges = edges;

    let addedCount = 0;
    const nextNodes: SimNode[] = files.map((file, idx) => {
      const prev = prevPositions.get(file.id);
      const degree = degreeMap.get(file.id) || 0;
      const radius = files.length > 3000
        ? Math.min(11, Math.max(4, 4.5 + Math.sqrt(degree) * 1.4))
        : Math.min(18, Math.max(7, 7 + Math.sqrt(degree) * 2.5));
      const isPinned = Boolean(file.pinned ?? prev?.pinned);

      if (prev) {
        const useFx =
          isPinned &&
          layoutMode === 'FREE_FORCE' &&
          typeof file.fx === 'number' &&
          Number.isFinite(file.fx);
        const useFy =
          isPinned &&
          layoutMode === 'FREE_FORCE' &&
          typeof file.fy === 'number' &&
          Number.isFinite(file.fy);
        return {
          id: file.id,
          x: clampCoord(useFx ? file.fx! : prev.x),
          y: clampCoord(useFy ? file.fy! : prev.y),
          vx: sanitizeFinite(prev.vx, 0),
          vy: sanitizeFinite(prev.vy, 0),
          radius,
          degree,
          pinned: isPinned,
          file,
        };
      }

      addedCount++;
      if (
        isPinned &&
        typeof file.fx === 'number' &&
        typeof file.fy === 'number' &&
        Number.isFinite(file.fx) &&
        Number.isFinite(file.fy)
      ) {
        return {
          id: file.id,
          x: clampCoord(file.fx),
          y: clampCoord(file.fy),
          vx: 0,
          vy: 0,
          radius,
          degree,
          pinned: true,
          file,
        };
      }

      const angle = hashSeed(file.id) * Math.PI * 2 + idx * 0.37;
      const anchor = this.getAnchorForFile(file, layoutMode);
      const maxSpread =
        layoutMode === 'FIVE_LAYERS'
          ? Math.max(24, this.layerBasins[file.domainLayer].radius - radius - 14)
          : Math.min(900, 90 + Math.sqrt(files.length) * 16);
      const spread = Math.sqrt(hashSeed(file.id + ':r')) * maxSpread;
      return {
        id: file.id,
        x: clampCoord(anchor.x + Math.cos(angle) * spread),
        y: clampCoord(anchor.y + Math.sin(angle) * spread),
        vx: 0,
        vy: 0,
        radius,
        degree,
        pinned: isPinned,
        file,
      };
    });

    const removedNodes = nextNodes.length < prevNodeCount;

    // Lightweight O(N) structural signature avoiding giant string allocations for 25k nodes
    let sigHash = edges.length * 31 + nextNodes.length;
    for (let i = 0; i < edges.length; i++) {
      const eid = edges[i].id;
      sigHash =
        (Math.imul(sigHash, 31) + eid.length + eid.charCodeAt(0) + eid.charCodeAt(eid.length - 1)) | 0;
    }
    for (let i = 0; i < nextNodes.length; i++) {
      const n = nextNodes[i];
      sigHash =
        (Math.imul(sigHash, 31) +
          n.id.length +
          n.file.domainLayer.charCodeAt(0) +
          n.file.paraStatus.charCodeAt(0) +
          (n.pinned ? 1 : 0)) |
        0;
    }
    const nextSignature = `${layoutMode}:${nextNodes.length}:${edges.length}:${sigHash}`;
    const metadataOrEdgesChanged =
      this.lastGraphSignature !== '' && nextSignature !== this.lastGraphSignature;
    this.lastGraphSignature = nextSignature;

    this.nodes = nextNodes;
    this.nodeMap.clear();
    for (const n of nextNodes) {
      this.nodeMap.set(n.id, n);
    }

    this.structuredTargets.clear();

    if (layoutMode === 'EXPLODE_RADIAL') {
      this.computeExplodeLayout();
      this.reheat(0.95);
    } else if (layoutMode === 'FIVE_LAYERS') {
      this.treeEdgeIds.clear();
      this.explodeTargets.clear();
      this.explodeMeta = { ringRadii: [], orphanTray: null };
      this.computeFiveLayersPacking(layoutChanged || nextNodes.length > LARGE_GRAPH_FORCE_THRESHOLD);
      this.reheat(nextNodes.length > LARGE_GRAPH_FORCE_THRESHOLD ? 0.45 : 0.85);
    } else if (layoutMode === 'PARA_QUADRANTS') {
      this.treeEdgeIds.clear();
      this.explodeTargets.clear();
      this.explodeMeta = { ringRadii: [], orphanTray: null };
      this.computeParaPacking(layoutChanged || nextNodes.length > LARGE_GRAPH_FORCE_THRESHOLD);
      this.reheat(nextNodes.length > LARGE_GRAPH_FORCE_THRESHOLD ? 0.45 : 0.85);
    } else {
      this.treeEdgeIds.clear();
      this.explodeTargets.clear();
      this.explodeMeta = { ringRadii: [], orphanTray: null };
      if (nextNodes.length > LARGE_GRAPH_FORCE_THRESHOLD) {
        this.computeLargeFreeForcePacking(layoutChanged || addedCount > 0);
        this.reheat(0.35);
      } else if (layoutChanged) {
        this.reheat(0.9);
      } else if (addedCount > 0) {
        this.reheat(0.7);
      } else if (removedNodes || metadataOrEdgesChanged) {
        this.reheat(0.65);
      }
    }

    this.enforceAllBoundaries();
  }

  /**
   * Deterministically packs every node inside its assigned DomainLayer basin using
   * a golden-angle sunflower spiral (O(N), zero overlap, guaranteed containment).
   */
  private computeFiveLayersPacking(snapImmediately: boolean): void {
    const groups: Record<DomainLayer, SimNode[]> = {
      FILES_ASSETS: [],
      TASKS_PROJECTS: [],
      KNOWLEDGE: [],
      TOOLS_SYSTEMS: [],
      ARCHIVE_BACKUP: [],
    };

    for (const n of this.nodes) {
      const bucket = groups[n.file.domainLayer] ?? groups.FILES_ASSETS;
      bucket.push(n);
    }

    for (const layer of ALL_DOMAIN_LAYERS) {
      const list = groups[layer];
      if (list.length === 0) continue;
      // Sort hubs toward center, leaves toward outer rim, deterministic tie-break by id
      list.sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));

      const basin = this.layerBasins[layer];
      const maxInnerR = Math.max(24, basin.radius - 20);
      const total = list.length;

      for (let i = 0; i < total; i++) {
        const n = list[i];
        const frac = total === 1 ? 0 : Math.sqrt((i + 0.5) / total);
        const r = frac * Math.max(12, maxInnerR - n.radius);
        const theta = i * GOLDEN_ANGLE;
        const tx = clampCoord(basin.cx + Math.cos(theta) * r);
        const ty = clampCoord(basin.cy + Math.sin(theta) * r);
        this.structuredTargets.set(n.id, { x: tx, y: ty });
        if (snapImmediately && n.id !== this.draggedNodeId) {
          n.x = tx;
          n.y = ty;
          n.vx = 0;
          n.vy = 0;
        }
      }
    }
  }

  private computeParaPacking(snapImmediately: boolean): void {
    const groups: Record<ParaStatus, SimNode[]> = {
      PROJECT: [],
      AREA: [],
      RESOURCE: [],
      ARCHIVE: [],
    };
    for (const n of this.nodes) {
      const bucket = groups[n.file.paraStatus] ?? groups.RESOURCE;
      bucket.push(n);
    }

    const centers: Record<ParaStatus, { cx: number; cy: number }> = {
      PROJECT: { cx: -this.paraSpan.x, cy: -this.paraSpan.y },
      AREA: { cx: this.paraSpan.x, cy: -this.paraSpan.y },
      RESOURCE: { cx: -this.paraSpan.x, cy: this.paraSpan.y },
      ARCHIVE: { cx: this.paraSpan.x, cy: this.paraSpan.y },
    };

    const maxR = Math.max(40, Math.min(this.paraSpan.halfW, this.paraSpan.halfH) - 24);

    (['PROJECT', 'AREA', 'RESOURCE', 'ARCHIVE'] as ParaStatus[]).forEach((status) => {
      const list = groups[status];
      list.sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
      const { cx, cy } = centers[status];
      const total = list.length;
      for (let i = 0; i < total; i++) {
        const n = list[i];
        const frac = total === 1 ? 0 : Math.sqrt((i + 0.5) / total);
        const r = frac * Math.max(12, maxR - n.radius);
        const theta = i * GOLDEN_ANGLE;
        const tx = clampCoord(cx + Math.cos(theta) * r);
        const ty = clampCoord(cy + Math.sin(theta) * r);
        this.structuredTargets.set(n.id, { x: tx, y: ty });
        if (snapImmediately && n.id !== this.draggedNodeId) {
          n.x = tx;
          n.y = ty;
          n.vx = 0;
          n.vy = 0;
        }
      }
    });
  }

  /**
   * Fast O(N) bounded layout for large FREE_FORCE graphs (> 600 nodes) so 2,500–25,000
   * node vaults render immediately with finite coordinates and zero repulsion explosion.
   */
  private computeLargeFreeForcePacking(snapUnpinned: boolean): void {
    const sorted = [...this.nodes].sort(
      (a, b) =>
        b.degree - a.degree ||
        a.file.domainLayer.localeCompare(b.file.domainLayer) ||
        a.id.localeCompare(b.id)
    );
    const total = sorted.length;
    const maxR = Math.min(MAX_WORLD_EXTENT * 0.45, Math.max(360, 120 + Math.sqrt(total) * 22));

    for (let i = 0; i < total; i++) {
      const n = sorted[i];
      if (n.pinned && typeof n.file.fx === 'number' && typeof n.file.fy === 'number') {
        const tx = clampCoord(n.file.fx);
        const ty = clampCoord(n.file.fy);
        this.structuredTargets.set(n.id, { x: tx, y: ty });
        continue;
      }
      const frac = total === 1 ? 0 : Math.sqrt((i + 0.5) / total);
      const r = frac * maxR;
      const theta = i * GOLDEN_ANGLE;
      const tx = clampCoord(Math.cos(theta) * r);
      const ty = clampCoord(Math.sin(theta) * r);
      this.structuredTargets.set(n.id, { x: tx, y: ty });
      if (snapUnpinned && !n.pinned && n.id !== this.draggedNodeId) {
        n.x = tx;
        n.y = ty;
        n.vx = 0;
        n.vy = 0;
      }
    }
  }

  private clampNodeToActiveDomain(n: SimNode): void {
    n.x = clampCoord(n.x);
    n.y = clampCoord(n.y);
    n.vx = sanitizeFinite(n.vx, 0);
    n.vy = sanitizeFinite(n.vy, 0);

    if (this.layoutMode === 'FIVE_LAYERS' && n.id !== this.draggedNodeId) {
      const basin = this.layerBasins[n.file.domainLayer] ?? this.layerBasins.FILES_ASSETS;
      const dx = n.x - basin.cx;
      const dy = n.y - basin.cy;
      const maxR = Math.max(12, basin.radius - n.radius - 6);
      const distSq = dx * dx + dy * dy;
      if (distSq > maxR * maxR) {
        const dist = Math.sqrt(distSq) || 1;
        n.x = basin.cx + (dx / dist) * maxR;
        n.y = basin.cy + (dy / dist) * maxR;
        n.vx *= 0.25;
        n.vy *= 0.25;
      }
    }
  }

  private enforceAllBoundaries(): void {
    for (const n of this.nodes) {
      this.clampNodeToActiveDomain(n);
    }
  }

  private getAnchorForFile(file: FileNode, mode: LayoutMode): { x: number; y: number } {
    if (mode === 'PARA_QUADRANTS') {
      const signX = file.paraStatus === 'PROJECT' || file.paraStatus === 'RESOURCE' ? -1 : 1;
      const signY = file.paraStatus === 'PROJECT' || file.paraStatus === 'AREA' ? -1 : 1;
      return { x: signX * this.paraSpan.x, y: signY * this.paraSpan.y };
    }
    if (mode === 'FIVE_LAYERS') {
      const b = this.layerBasins[file.domainLayer] ?? this.layerBasins.FILES_ASSETS;
      return { x: b.cx, y: b.cy };
    }
    return { x: 0, y: 0 };
  }

  private isNodeLocked(n: SimNode): boolean {
    if (n.id === this.draggedNodeId) return true;
    // Only lock pinned nodes in FREE_FORCE; structured layouts reposition smoothly
    return this.layoutMode === 'FREE_FORCE' && n.pinned;
  }

  // Planar Disjoint-Wedge Tree + 2-Opt Crossing-Minimization Layout + Top-Right Orphan Tray
  private computeExplodeLayout(): void {
    this.treeEdgeIds.clear();
    this.explodeTargets.clear();
    this.explodeMeta = { ringRadii: [], orphanTray: null };

    if (this.nodes.length === 0) return;

    // Fast bounded concentric fallback for very large vaults (> 1,500 nodes)
    if (this.nodes.length > 1500) {
      const sorted = [...this.nodes].sort((a, b) => b.degree - a.degree || a.id.localeCompare(b.id));
      const maxR = Math.min(MAX_WORLD_EXTENT * 0.45, Math.max(480, Math.sqrt(sorted.length) * 24));
      const rings = 4;
      for (let r = 1; r <= rings; r++) {
        this.explodeMeta.ringRadii.push((maxR * r) / rings);
      }
      for (let i = 0; i < sorted.length; i++) {
        const n = sorted[i];
        const frac = Math.sqrt((i + 0.5) / sorted.length);
        const r = frac * maxR;
        const theta = i * GOLDEN_ANGLE;
        this.explodeTargets.set(n.id, {
          x: clampCoord(Math.cos(theta) * r),
          y: clampCoord(Math.sin(theta) * r),
        });
      }
      return;
    }

    const adj = new Map<string, Array<{ neighbor: string; edge: GraphEdge }>>();
    const hardDeg = new Map<string, number>();
    const softDeg = new Map<string, number>();

    for (const n of this.nodes) {
      adj.set(n.id, []);
      hardDeg.set(n.id, 0);
      softDeg.set(n.id, 0);
    }

    for (const e of this.edges) {
      if (!adj.has(e.source) || !adj.has(e.target)) continue;
      adj.get(e.source)!.push({ neighbor: e.target, edge: e });
      adj.get(e.target)!.push({ neighbor: e.source, edge: e });
      if (e.hard) {
        hardDeg.set(e.source, (hardDeg.get(e.source) || 0) + 1);
        hardDeg.set(e.target, (hardDeg.get(e.target) || 0) + 1);
      } else {
        softDeg.set(e.source, (softDeg.get(e.source) || 0) + 1);
        softDeg.set(e.target, (softDeg.get(e.target) || 0) + 1);
      }
    }

    // 1. Split Orphans vs Connected Components via BFS
    const orphans: SimNode[] = [];
    const components: SimNode[][] = [];
    const visited = new Set<string>();

    for (const n of this.nodes) {
      if ((adj.get(n.id)?.length || 0) === 0) {
        orphans.push(n);
        visited.add(n.id);
      }
    }

    for (const n of this.nodes) {
      if (visited.has(n.id)) continue;
      const comp: SimNode[] = [];
      const q: SimNode[] = [n];
      visited.add(n.id);
      let head = 0;
      while (head < q.length) {
        const cur = q[head++];
        comp.push(cur);
        for (const link of adj.get(cur.id) || []) {
          if (!visited.has(link.neighbor)) {
            visited.add(link.neighbor);
            const nb = this.nodeMap.get(link.neighbor);
            if (nb) q.push(nb);
          }
        }
      }
      components.push(comp);
    }

    components.sort((a, b) => b.length - a.length);

    const hubScore = (n: SimNode): number =>
      (hardDeg.get(n.id) || 0) * 2.5 + (softDeg.get(n.id) || 0);

    const electHub = (comp: SimNode[]): SimNode =>
      [...comp].sort((a, b) => {
        const diff = hubScore(b) - hubScore(a);
        if (diff !== 0) return diff;
        const roleDiff = masterRoleBonus(b.file) - masterRoleBonus(a.file);
        if (roleDiff !== 0) return roleDiff;
        return a.id.localeCompare(b.id);
      })[0];

    let maxMainRadius = 240;

    // 2. Primary Component centered at (0, 0)
    if (components.length > 0) {
      const primary = components[0];
      const primarySet = new Set(primary.map((n) => n.id));
      const root = electHub(primary);

      const depthMap = new Map<string, number>([[root.id, 0]]);
      const parentMap = new Map<string, string | null>([[root.id, null]]);
      const childrenMap = new Map<string, string[]>();
      for (const n of primary) childrenMap.set(n.id, []);

      const bfsQueue: string[] = [root.id];
      let head = 0;
      while (head < bfsQueue.length) {
        const u = bfsQueue[head++];
        const d = depthMap.get(u)!;
        const neighbors = [...(adj.get(u) || [])].sort((a, b) => {
          if (a.edge.hard !== b.edge.hard) return a.edge.hard ? -1 : 1;
          const na = this.nodeMap.get(a.neighbor)!;
          const nb = this.nodeMap.get(b.neighbor)!;
          return hubScore(nb) - hubScore(na) || a.neighbor.localeCompare(b.neighbor);
        });

        for (const { neighbor: v, edge } of neighbors) {
          if (!depthMap.has(v)) {
            depthMap.set(v, d + 1);
            parentMap.set(v, u);
            childrenMap.get(u)!.push(v);
            this.treeEdgeIds.add(edge.id);
            bfsQueue.push(v);
          }
        }
      }

      const leafWeight = new Map<string, number>();
      const calcWeight = (u: string): number => {
        const kids = childrenMap.get(u) || [];
        if (kids.length === 0) {
          leafWeight.set(u, 1);
          return 1;
        }
        let sum = 0;
        for (const k of kids) sum += calcWeight(k);
        leafWeight.set(u, sum);
        return sum;
      };
      calcWeight(root.id);

      const rootKids = childrenMap.get(root.id) || [];
      rootKids.sort((aId, bId) => {
        const a = this.nodeMap.get(aId)!.file;
        const b = this.nodeMap.get(bId)!.file;
        return (
          a.domainLayer.localeCompare(b.domainLayer) ||
          a.folderPath.localeCompare(b.folderPath) ||
          a.id.localeCompare(b.id)
        );
      });

      const depthCounts = new Map<number, number>();
      let maxDepth = 0;
      for (const [, d] of depthMap) {
        if (d > maxDepth) maxDepth = d;
        depthCounts.set(d, (depthCounts.get(d) || 0) + 1);
      }

      const ringRadiiByDepth = new Map<number, number>();
      for (let d = 1; d <= maxDepth; d++) {
        const countAtDepth = depthCounts.get(d) || 1;
        const prevR = ringRadiiByDepth.get(d - 1) || 0;
        const baseR = Math.min(
          MAX_WORLD_EXTENT * 0.4,
          Math.max(d * 235, prevR + 195, (countAtDepth * 96) / (2 * Math.PI))
        );
        ringRadiiByDepth.set(d, baseR);
        this.explodeMeta.ringRadii.push(baseR);
      }

      const computeCoords = (): Map<string, { x: number; y: number; angle: number }> => {
        const coords = new Map<string, { x: number; y: number; angle: number }>();
        const ringIndexCounter = new Map<number, number>();
        coords.set(root.id, { x: 0, y: 0, angle: 0 });

        const assignWedge = (u: string, startAngle: number, endAngle: number) => {
          const kids = childrenMap.get(u) || [];
          if (kids.length === 0) return;

          const totalW = kids.reduce((acc, k) => acc + (leafWeight.get(k) || 1), 0);
          let cursor = startAngle;

          for (const k of kids) {
            const w = leafWeight.get(k) || 1;
            const span = ((endAngle - startAngle) * w) / Math.max(1, totalW);
            const midAngle = cursor + span / 2;
            const d = depthMap.get(k) || 1;
            const countAtDepth = depthCounts.get(d) || 1;
            const idxOnRing = ringIndexCounter.get(d) || 0;
            ringIndexCounter.set(d, idxOnRing + 1);

            const baseR = ringRadiiByDepth.get(d) || d * 235;
            const stagger = countAtDepth >= 5 ? (idxOnRing % 2 === 0 ? -24 : 24) : 0;
            const r = baseR + stagger;

            coords.set(k, {
              x: clampCoord(Math.cos(midAngle) * r),
              y: clampCoord(Math.sin(midAngle) * r),
              angle: midAngle,
            });

            assignWedge(k, cursor, cursor + span);
            cursor += span;
          }
        };

        assignWedge(root.id, -Math.PI, Math.PI);
        return coords;
      };

      let coords = computeCoords();
      for (let d = 1; d < maxDepth; d++) {
        for (const [u, ud] of depthMap) {
          if (ud !== d) continue;
          const kids = childrenMap.get(u) || [];
          if (kids.length < 2) continue;
          kids.sort((aId, bId) => {
            const bary = (nodeId: string): number => {
              const links = adj.get(nodeId) || [];
              let sum = 0;
              let cnt = 0;
              for (const l of links) {
                const c = coords.get(l.neighbor);
                if (c) {
                  sum += c.angle;
                  cnt++;
                }
              }
              return cnt > 0 ? sum / cnt : 0;
            };
            return bary(aId) - bary(bId);
          });
        }
        coords = computeCoords();
      }

      const primaryEdges = this.edges.filter(
        (e) => primarySet.has(e.source) && primarySet.has(e.target)
      );

      if (primaryEdges.length > 2 && primaryEdges.length <= 260) {
        const countCrossings = (pos: Map<string, { x: number; y: number; angle: number }>): number => {
          let crossings = 0;
          const len = primaryEdges.length;
          for (let i = 0; i < len; i++) {
            const e1 = primaryEdges[i];
            const a = pos.get(e1.source);
            const b = pos.get(e1.target);
            if (!a || !b) continue;
            for (let j = i + 1; j < len; j++) {
              const e2 = primaryEdges[j];
              if (
                e1.source === e2.source ||
                e1.source === e2.target ||
                e1.target === e2.source ||
                e1.target === e2.target
              ) {
                continue;
              }
              const c = pos.get(e2.source);
              const d = pos.get(e2.target);
              if (!c || !d) continue;
              if (segmentsIntersect(a.x, a.y, b.x, b.y, c.x, c.y, d.x, d.y)) {
                crossings++;
              }
            }
          }
          return crossings;
        };

        let bestCrossings = countCrossings(coords);
        let improved = true;
        let passes = 0;

        while (improved && bestCrossings > 0 && passes < 6) {
          improved = false;
          passes++;
          for (const [, kids] of childrenMap) {
            if (kids.length < 2) continue;
            for (let i = 0; i < kids.length - 1; i++) {
              const tmp = kids[i];
              kids[i] = kids[i + 1];
              kids[i + 1] = tmp;

              const candidateCoords = computeCoords();
              const candidateCrossings = countCrossings(candidateCoords);
              if (candidateCrossings < bestCrossings) {
                bestCrossings = candidateCrossings;
                coords = candidateCoords;
                improved = true;
              } else {
                kids[i + 1] = kids[i];
                kids[i] = tmp;
              }
            }
          }
        }
      }

      maxMainRadius = 0;
      for (const [id, pt] of coords) {
        this.explodeTargets.set(id, { x: clampCoord(pt.x), y: clampCoord(pt.y) });
        const dist = Math.hypot(pt.x, pt.y);
        if (dist > maxMainRadius) maxMainRadius = dist;
      }
      maxMainRadius = Math.max(220, maxMainRadius);
    }

    // 3. Secondary Disconnected Components
    let outerRadius = maxMainRadius;
    if (components.length > 1) {
      const satRingBase = maxMainRadius + 245;
      const islands = components.slice(1);
      const startAngle = Math.PI * 0.42;
      const arcSpan = Math.PI * 1.48;

      islands.forEach((comp, idx) => {
        const localHub = electHub(comp);
        const spokeCount = comp.length - 1;
        const localR = spokeCount > 0 ? Math.max(76, (spokeCount * 68) / (2 * Math.PI)) : 0;
        const theta =
          islands.length === 1
            ? Math.PI * 0.85
            : startAngle + (arcSpan * idx) / Math.max(1, islands.length - 1);
        const ringDist = satRingBase + localR;
        const cx = clampCoord(Math.cos(theta) * ringDist);
        const cy = clampCoord(Math.sin(theta) * ringDist);

        this.explodeTargets.set(localHub.id, { x: cx, y: cy });

        const others = comp.filter((n) => n.id !== localHub.id);
        others.forEach((n, i) => {
          const a = (Math.PI * 2 * i) / Math.max(1, others.length);
          const nx = clampCoord(cx + Math.cos(a) * localR);
          const ny = clampCoord(cy + Math.sin(a) * localR);
          this.explodeTargets.set(n.id, { x: nx, y: ny });
          const edgeToHub = (adj.get(localHub.id) || []).find((l) => l.neighbor === n.id);
          if (edgeToHub) this.treeEdgeIds.add(edgeToHub.edge.id);
        });

        outerRadius = Math.max(outerRadius, ringDist + localR + 30);
      });
    }

    // 4. Top-Right Orphan Tray (degree === 0)
    if (orphans.length > 0) {
      const sortedOrphans = [...orphans].sort(
        (a, b) =>
          a.file.domainLayer.localeCompare(b.file.domainLayer) ||
          a.file.name.localeCompare(b.file.name)
      );
      const cols = Math.min(8, Math.max(2, Math.ceil(Math.sqrt(sortedOrphans.length))));
      const colStep = 156;
      const rowStep = 66;
      const startX = clampCoord(outerRadius + 175);
      const startY = clampCoord(-Math.max(260, outerRadius * 0.85));

      sortedOrphans.forEach((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        this.explodeTargets.set(n.id, {
          x: clampCoord(startX + col * colStep),
          y: clampCoord(startY + row * rowStep),
        });
      });

      const rows = Math.ceil(sortedOrphans.length / cols);
      this.explodeMeta.orphanTray = {
        x: startX - 58,
        y: startY - 46,
        width: (cols - 1) * colStep + 136,
        height: (rows - 1) * rowStep + 96,
        count: sortedOrphans.length,
      };
    }
  }

  public reheat(amount = 0.85): void {
    this.alpha = Math.max(this.alpha, sanitizeFinite(amount, 0.85));
  }

  public setDraggedNode(id: string | null): void {
    this.draggedNodeId = id;
    if (id) {
      this.reheat(0.35);
    }
  }

  public moveNode(id: string, x: number, y: number, pin = true): void {
    const node = this.nodeMap.get(id);
    if (!node) return;
    const safeX = clampCoord(x);
    const safeY = clampCoord(y);
    node.x = safeX;
    node.y = safeY;
    node.vx = 0;
    node.vy = 0;
    if (pin) node.pinned = true;
    if (this.layoutMode === 'EXPLODE_RADIAL') {
      this.explodeTargets.set(id, { x: safeX, y: safeY });
    } else if (this.structuredTargets.has(id)) {
      this.structuredTargets.set(id, { x: safeX, y: safeY });
    }
    this.reheat(0.28);
  }

  public unpinNode(id: string): void {
    const node = this.nodeMap.get(id);
    if (!node) return;
    node.pinned = false;
    this.reheat(0.65);
  }

  private applyPairRepulsion(a: SimNode, b: SimNode, repulsion: number, alpha: number): void {
    let dx = b.x - a.x;
    let dy = b.y - a.y;
    let distSq = dx * dx + dy * dy;

    if (!Number.isFinite(distSq) || distSq < 0.01) {
      dx = (hashSeed(a.id + b.id) - 0.5) * 2 || 1;
      dy = (hashSeed(b.id + a.id) - 0.5) * 2 || -1;
      distSq = dx * dx + dy * dy;
    }

    if (distSq > 360_000) return;

    const dist = Math.sqrt(distSq);
    const ux = dx / dist;
    const uy = dy / dist;

    // Clamped force prevents sudden velocity explosions when nodes start near each other
    const force = Math.min(18, (repulsion * alpha) / Math.max(distSq, 480));
    const fx = ux * force;
    const fy = uy * force;

    const lockA = this.isNodeLocked(a);
    const lockB = this.isNodeLocked(b);

    if (!lockA) {
      a.vx -= fx;
      a.vy -= fy;
    }
    if (!lockB) {
      b.vx += fx;
      b.vy += fy;
    }

    const minDist = a.radius + b.radius + 18;
    if (dist < minDist) {
      const overlap = Math.min(16, (minDist - dist) * 0.4);
      const cx = ux * overlap;
      const cy = uy * overlap;
      if (!lockA) {
        a.x -= cx;
        a.y -= cy;
      }
      if (!lockB) {
        b.x += cx;
        b.y += cy;
      }
    }
  }

  public step(): void {
    const nodes = this.nodes;
    const count = nodes.length;
    if (count === 0) return;

    if (this.alpha < 0.004 && !this.draggedNodeId) {
      return;
    }

    // Smooth easing toward deterministic crossing-minimized coordinates in EXPLODE_RADIAL
    if (this.layoutMode === 'EXPLODE_RADIAL') {
      let maxDelta = 0;
      for (const n of nodes) {
        if (n.id === this.draggedNodeId) continue;
        const tgt = this.explodeTargets.get(n.id);
        if (!tgt) continue;
        const dx = tgt.x - n.x;
        const dy = tgt.y - n.y;
        const dist = Math.hypot(dx, dy);
        if (dist > maxDelta) maxDelta = dist;
        if (dist < 0.35) {
          n.x = tgt.x;
          n.y = tgt.y;
        } else {
          n.x = clampCoord(n.x + dx * 0.22);
          n.y = clampCoord(n.y + dy * 0.22);
        }
        n.vx = 0;
        n.vy = 0;
      }
      if (maxDelta < 0.35 && !this.draggedNodeId) {
        this.alpha = 0;
      } else {
        this.alpha = Math.max(0.04, this.alpha * 0.94);
      }
      return;
    }

    // Fast bounded O(N) structured relaxation for FIVE_LAYERS, PARA_QUADRANTS, or large FREE_FORCE (>600 nodes)
    if (
      this.layoutMode === 'FIVE_LAYERS' ||
      this.layoutMode === 'PARA_QUADRANTS' ||
      count > LARGE_GRAPH_FORCE_THRESHOLD
    ) {
      let maxDelta = 0;
      const ease = count > 2500 ? 0.35 : 0.22;
      for (let i = 0; i < count; i++) {
        const n = nodes[i];
        if (this.isNodeLocked(n)) {
          n.vx = 0;
          n.vy = 0;
          continue;
        }
        const tgt = this.structuredTargets.get(n.id);
        if (!tgt) {
          this.clampNodeToActiveDomain(n);
          continue;
        }
        const dx = tgt.x - n.x;
        const dy = tgt.y - n.y;
        const dist = Math.hypot(dx, dy);
        if (dist > maxDelta) maxDelta = dist;
        if (dist < 0.35) {
          n.x = tgt.x;
          n.y = tgt.y;
        } else {
          n.x += dx * ease;
          n.y += dy * ease;
        }
        n.vx = 0;
        n.vy = 0;
        this.clampNodeToActiveDomain(n);
      }

      if (maxDelta < 0.35 && !this.draggedNodeId) {
        this.alpha = 0;
      } else {
        this.alpha = Math.max(0.02, this.alpha * 0.9);
      }
      return;
    }

    // Interactive FREE_FORCE physics for <= 600 nodes with density-normalized repulsion (no explosion)
    const alpha = Math.max(this.alpha, this.draggedNodeId ? 0.08 : 0.004);
    const repulsion = count > 180 ? 2800 : 4200;

    if (count <= 80) {
      for (let i = 0; i < count; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < count; j++) {
          this.applyPairRepulsion(a, nodes[j], repulsion, alpha);
        }
      }
    } else {
      const CELL_SIZE = 200;
      const grid = new Map<string, GridCell>();
      const cellList: GridCell[] = [];

      for (const n of nodes) {
        const gx = Math.floor(n.x / CELL_SIZE);
        const gy = Math.floor(n.y / CELL_SIZE);
        const key = `${gx},${gy}`;
        let cell = grid.get(key);
        if (!cell) {
          cell = { gx, gy, nodes: [], cx: 0, cy: 0, mass: 0 };
          grid.set(key, cell);
          cellList.push(cell);
        }
        cell.nodes.push(n);
        cell.cx += n.x;
        cell.cy += n.y;
        cell.mass += 1;
      }

      for (const cell of cellList) {
        cell.cx /= cell.mass;
        cell.cy /= cell.mass;
      }

      for (let cIdx = 0; cIdx < cellList.length; cIdx++) {
        const cell = cellList[cIdx];
        const cellNodes = cell.nodes;

        for (let i = 0; i < cellNodes.length; i++) {
          for (let j = i + 1; j < cellNodes.length; j++) {
            this.applyPairRepulsion(cellNodes[i], cellNodes[j], repulsion, alpha);
          }
        }

        const forwardOffsets: Array<[number, number]> = [
          [1, 0],
          [-1, 1],
          [0, 1],
          [1, 1],
        ];
        for (const [ox, oy] of forwardOffsets) {
          const nb = grid.get(`${cell.gx + ox},${cell.gy + oy}`);
          if (!nb) continue;
          for (let i = 0; i < cellNodes.length; i++) {
            for (let j = 0; j < nb.nodes.length; j++) {
              this.applyPairRepulsion(cellNodes[i], nb.nodes[j], repulsion, alpha);
            }
          }
        }

        // Density-normalized coarse cell repulsion (sqrt(mass) cap prevents O(N) outward explosion)
        for (let oIdx = 0; oIdx < cellList.length; oIdx++) {
          const other = cellList[oIdx];
          if (Math.abs(other.gx - cell.gx) <= 1 && Math.abs(other.gy - cell.gy) <= 1) {
            continue;
          }
          const cdx = other.cx - cell.cx;
          const cdy = other.cy - cell.cy;
          const cDistSq = cdx * cdx + cdy * cdy;
          if (cDistSq > 360_000 || cDistSq < 1) continue;

          const cDist = Math.sqrt(cDistSq);
          const ux = cdx / cDist;
          const uy = cdy / cDist;
          const effMass = Math.min(8, Math.sqrt(other.mass) * 1.6);
          const force = Math.min(12, (repulsion * effMass * alpha) / Math.max(cDistSq, 1600));
          const fx = ux * force;
          const fy = uy * force;

          for (let i = 0; i < cellNodes.length; i++) {
            const n = cellNodes[i];
            if (!this.isNodeLocked(n)) {
              n.vx -= fx;
              n.vy -= fy;
            }
          }
        }
      }
    }

    // 2. Typed Spring Edges
    for (const edge of this.edges) {
      const source = this.nodeMap.get(edge.source);
      const target = this.nodeMap.get(edge.target);
      if (!source || !target) continue;

      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;

      const restLen = edge.hard ? (edge.kind === 'stem' ? 125 : 155) : 220;
      const stiffness = edge.hard ? (edge.kind === 'manual' ? 0.085 : 0.062) : 0.016;
      const displacement = dist - restLen;
      const pull = Math.max(-20, Math.min(20, displacement * stiffness * alpha));

      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;

      if (!this.isNodeLocked(source)) {
        source.vx += fx;
        source.vy += fy;
      }
      if (!this.isNodeLocked(target)) {
        target.vx -= fx;
        target.vy -= fy;
      }
    }

    // 3. Spatial Gravity & Velocity Clamping
    const gravityStrength = 0.022;
    const maxFreeRadius = Math.min(MAX_WORLD_EXTENT * 0.45, Math.max(680, Math.sqrt(count) * 75));

    for (const n of nodes) {
      if (this.isNodeLocked(n)) {
        n.vx = 0;
        n.vy = 0;
        this.clampNodeToActiveDomain(n);
        continue;
      }

      n.vx += -n.x * gravityStrength * alpha;
      n.vy += -n.y * gravityStrength * alpha;

      n.vx *= 0.82;
      n.vy *= 0.82;
      const maxSpeed = 24;
      const speedSq = n.vx * n.vx + n.vy * n.vy;
      if (speedSq > maxSpeed * maxSpeed) {
        const s = maxSpeed / Math.sqrt(speedSq);
        n.vx *= s;
        n.vy *= s;
      }

      n.x += n.vx;
      n.y += n.vy;

      // Soft circular containment so FREE_FORCE never drifts to infinity
      const distSq = n.x * n.x + n.y * n.y;
      if (distSq > maxFreeRadius * maxFreeRadius) {
        const dist = Math.sqrt(distSq) || 1;
        n.x = (n.x / dist) * maxFreeRadius;
        n.y = (n.y / dist) * maxFreeRadius;
      }

      this.clampNodeToActiveDomain(n);
    }

    this.alpha *= 0.985;
  }

  public getBounds(): { minX: number; maxX: number; minY: number; maxY: number } {
    if (this.nodes.length === 0) {
      return { minX: -300, maxX: 300, minY: -200, maxY: 200 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    if (this.layoutMode === 'FIVE_LAYERS') {
      for (const basin of this.getLayerBasins()) {
        if (basin.count === 0 && this.nodes.length > 0) continue;
        if (basin.cx - basin.radius < minX) minX = basin.cx - basin.radius;
        if (basin.cx + basin.radius > maxX) maxX = basin.cx + basin.radius;
        if (basin.cy - basin.radius < minY) minY = basin.cy - basin.radius;
        if (basin.cy + basin.radius > maxY) maxY = basin.cy + basin.radius;
      }
      if (Number.isFinite(minX)) {
        return { minX, maxX, minY, maxY };
      }
    }

    const useExplode = this.layoutMode === 'EXPLODE_RADIAL' && this.explodeTargets.size > 0;
    const useStructured = !useExplode && this.structuredTargets.size > 0;
    for (const n of this.nodes) {
      const pt = useExplode
        ? this.explodeTargets.get(n.id)
        : useStructured
          ? this.structuredTargets.get(n.id)
          : null;
      const x = clampCoord(pt ? pt.x : n.x);
      const y = clampCoord(pt ? pt.y : n.y);
      if (x - n.radius < minX) minX = x - n.radius;
      if (x + n.radius > maxX) maxX = x + n.radius;
      if (y - n.radius < minY) minY = y - n.radius;
      if (y + n.radius > maxY) maxY = y + n.radius;
    }

    if (!Number.isFinite(minX) || !Number.isFinite(maxX)) {
      return { minX: -300, maxX: 300, minY: -200, maxY: 200 };
    }
    return { minX, maxX, minY, maxY };
  }
}
