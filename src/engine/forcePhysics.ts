import { DomainLayer, FileNode, GraphEdge, LayoutMode, ParaStatus } from '../types/graph';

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

  // EXPLODE_RADIAL computed targets, spanning-tree edges & guide geometry
  public treeEdgeIds = new Set<string>();
  public explodeTargets = new Map<string, { x: number; y: number }>();
  public explodeMeta: ExplodeMeta = { ringRadii: [], orphanTray: null };

  private draggedNodeId: string | null = null;
  private lastGraphSignature = '';

  public syncData(files: FileNode[], edges: GraphEdge[], layoutMode: LayoutMode): void {
    const prevPositions = new Map<string, { x: number; y: number; vx: number; vy: number; pinned: boolean }>();
    for (const n of this.nodes) {
      prevPositions.set(n.id, { x: n.x, y: n.y, vx: n.vx, vy: n.vy, pinned: n.pinned });
    }

    const prevNodeCount = this.nodes.length;
    const degreeMap = new Map<string, number>();
    for (const e of edges) {
      degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
      degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
    }

    const layoutChanged = this.layoutMode !== layoutMode;
    this.layoutMode = layoutMode;
    this.edges = edges;

    let addedCount = 0;
    const nextNodes: SimNode[] = files.map((file, idx) => {
      const prev = prevPositions.get(file.id);
      const degree = degreeMap.get(file.id) || 0;
      const radius = Math.min(18, Math.max(7, 7 + Math.sqrt(degree) * 2.5));
      const isPinned = Boolean(file.pinned ?? prev?.pinned);

      if (prev) {
        return {
          id: file.id,
          x: isPinned && layoutMode === 'FREE_FORCE' && typeof file.fx === 'number' ? file.fx : prev.x,
          y: isPinned && layoutMode === 'FREE_FORCE' && typeof file.fy === 'number' ? file.fy : prev.y,
          vx: prev.vx,
          vy: prev.vy,
          radius,
          degree,
          pinned: isPinned,
          file,
        };
      }

      addedCount++;
      if (isPinned && typeof file.fx === 'number' && typeof file.fy === 'number') {
        return {
          id: file.id,
          x: file.fx,
          y: file.fy,
          vx: 0,
          vy: 0,
          radius,
          degree,
          pinned: true,
          file,
        };
      }

      const angle = hashSeed(file.id) * Math.PI * 2 + idx * 0.37;
      const spread = 85 + hashSeed(file.id + ':r') * 250;
      const anchor = this.getAnchorForFile(file, layoutMode);
      return {
        id: file.id,
        x: anchor.x + Math.cos(angle) * spread,
        y: anchor.y + Math.sin(angle) * spread,
        vx: 0,
        vy: 0,
        radius,
        degree,
        pinned: isPinned,
        file,
      };
    });

    const removedNodes = nextNodes.length < prevNodeCount;

    let edgeHash = edges.length;
    for (let i = 0; i < edges.length; i++) {
      const eid = edges[i].id;
      edgeHash = (Math.imul(edgeHash, 31) + eid.length + eid.charCodeAt(0) + eid.charCodeAt(eid.length - 1)) | 0;
    }
    const nextSignature = `${edges.length}:${edgeHash}|${nextNodes
      .map((n) => `${n.id}:${n.file.domainLayer}:${n.file.paraStatus}:${n.pinned ? 1 : 0}`)
      .join(';')}`;
    const metadataOrEdgesChanged =
      this.lastGraphSignature !== '' && nextSignature !== this.lastGraphSignature;
    this.lastGraphSignature = nextSignature;

    this.nodes = nextNodes;
    this.nodeMap.clear();
    for (const n of nextNodes) {
      this.nodeMap.set(n.id, n);
    }

    if (layoutMode === 'EXPLODE_RADIAL') {
      this.computeExplodeLayout();
      this.reheat(0.95);
    } else if (layoutChanged) {
      this.treeEdgeIds.clear();
      this.explodeTargets.clear();
      this.explodeMeta = { ringRadii: [], orphanTray: null };
      this.reheat(0.9);
    } else if (addedCount > 0) {
      this.reheat(0.7);
    } else if (removedNodes || metadataOrEdgesChanged) {
      this.reheat(0.65);
    }
  }

  private getAnchorForFile(file: FileNode, mode: LayoutMode): { x: number; y: number } {
    if (mode === 'PARA_QUADRANTS') {
      const a = PARA_ANCHORS[file.paraStatus];
      return { x: a.x, y: a.y };
    }
    if (mode === 'FIVE_LAYERS') {
      const a = LAYER_ANCHORS[file.domainLayer];
      return { x: a.x, y: a.y };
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

      // BFS Spanning Tree (hard edges prioritized before tag edges)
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

      // Compute leafWeight recursively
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

      // Initial deterministic ordering: root children by (domainLayer, folderPath), deeper by (domainLayer, id)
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

      // Count nodes per depth for ring radius calculation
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
        const baseR = Math.max(
          d * 235,
          prevR + 195,
          (countAtDepth * 96) / (2 * Math.PI)
        );
        ringRadiiByDepth.set(d, baseR);
        this.explodeMeta.ringRadii.push(baseR);
      }

      // Compute coordinates for current sibling ordering using strictly disjoint angular wedges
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
              x: Math.cos(midAngle) * r,
              y: Math.sin(midAngle) * r,
              angle: midAngle,
            });

            assignWedge(k, cursor, cursor + span);
            cursor += span;
          }
        };

        assignWedge(root.id, -Math.PI, Math.PI);
        return coords;
      };

      // Barycenter initial ordering for deeper children based on first coordinate pass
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

      // 2-Opt Sibling Crossing-Minimization Pass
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
                // Revert swap
                kids[i + 1] = kids[i];
                kids[i] = tmp;
              }
            }
          }
        }
      }

      maxMainRadius = 0;
      for (const [id, pt] of coords) {
        this.explodeTargets.set(id, { x: pt.x, y: pt.y });
        const dist = Math.hypot(pt.x, pt.y);
        if (dist > maxMainRadius) maxMainRadius = dist;
      }
      maxMainRadius = Math.max(220, maxMainRadius);
    }

    // 3. Secondary Disconnected Components in clean non-overlapping outer satellite sectors
    let outerRadius = maxMainRadius;
    if (components.length > 1) {
      const satRingBase = maxMainRadius + 245;
      const islands = components.slice(1);
      // Place islands along the left/bottom/lower-right arc to leave top-right clear for Orphan Tray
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
        const cx = Math.cos(theta) * ringDist;
        const cy = Math.sin(theta) * ringDist;

        this.explodeTargets.set(localHub.id, { x: cx, y: cy });

        // Local BFS tree edges for secondary island
        const others = comp.filter((n) => n.id !== localHub.id);
        others.forEach((n, i) => {
          const a = (Math.PI * 2 * i) / Math.max(1, others.length);
          const nx = cx + Math.cos(a) * localR;
          const ny = cy + Math.sin(a) * localR;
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
      const cols = Math.min(5, Math.max(2, Math.ceil(Math.sqrt(sortedOrphans.length))));
      const colStep = 156;
      const rowStep = 66;
      const startX = outerRadius + 175;
      const startY = -Math.max(260, outerRadius * 0.85);

      sortedOrphans.forEach((n, idx) => {
        const col = idx % cols;
        const row = Math.floor(idx / cols);
        this.explodeTargets.set(n.id, {
          x: startX + col * colStep,
          y: startY + row * rowStep,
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
    this.alpha = Math.max(this.alpha, amount);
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
    node.x = x;
    node.y = y;
    node.vx = 0;
    node.vy = 0;
    if (pin) node.pinned = true;
    if (this.layoutMode === 'EXPLODE_RADIAL') {
      this.explodeTargets.set(id, { x, y });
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

    if (distSq < 0.01) {
      dx = (Math.random() - 0.5) * 2;
      dy = (Math.random() - 0.5) * 2;
      distSq = dx * dx + dy * dy;
    }

    if (distSq > 480_000) return;

    const dist = Math.sqrt(distSq);
    const ux = dx / dist;
    const uy = dy / dist;

    const force = (repulsion * alpha) / Math.max(distSq, 380);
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

    // Collision avoidance
    const minDist = a.radius + b.radius + 22;
    if (dist < minDist) {
      const overlap = (minDist - dist) * 0.45;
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

    // Sleep smoothly once settled unless dragging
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
          n.x += dx * 0.18;
          n.y += dy * 0.18;
        }
        n.vx = 0;
        n.vy = 0;
      }
      if (maxDelta < 0.35 && !this.draggedNodeId) {
        this.alpha = 0;
      } else {
        this.alpha = Math.max(0.05, this.alpha * 0.96);
      }
      return;
    }

    const alpha = Math.max(this.alpha, this.draggedNodeId ? 0.08 : 0.004);
    const repulsion = count > 180 ? 3200 : 4800;

    // 1. Node Repulsion & Collision Avoidance
    if (count <= 80) {
      for (let i = 0; i < count; i++) {
        const a = nodes[i];
        for (let j = i + 1; j < count; j++) {
          this.applyPairRepulsion(a, nodes[j], repulsion, alpha);
        }
      }
    } else {
      // 2D Spatial Hash Grid (cellSize = 200) for O(N) large-vault scaling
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

      // Exact repulsion within 3x3 neighboring cells + coarse center-of-mass repulsion from distant cells
      for (let cIdx = 0; cIdx < cellList.length; cIdx++) {
        const cell = cellList[cIdx];
        const cellNodes = cell.nodes;

        // Intra-cell exact pairs
        for (let i = 0; i < cellNodes.length; i++) {
          for (let j = i + 1; j < cellNodes.length; j++) {
            this.applyPairRepulsion(cellNodes[i], cellNodes[j], repulsion, alpha);
          }
        }

        // Adjacent 4 forward neighbors (avoids double-counting across the 3x3 neighborhood)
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

        // Coarse cell-level center-of-mass repulsion from non-adjacent occupied cells within distSq <= 480_000
        for (let oIdx = 0; oIdx < cellList.length; oIdx++) {
          const other = cellList[oIdx];
          if (Math.abs(other.gx - cell.gx) <= 1 && Math.abs(other.gy - cell.gy) <= 1) {
            continue;
          }
          const cdx = other.cx - cell.cx;
          const cdy = other.cy - cell.cy;
          const cDistSq = cdx * cdx + cdy * cdy;
          if (cDistSq > 480_000 || cDistSq < 1) continue;

          const cDist = Math.sqrt(cDistSq);
          const ux = cdx / cDist;
          const uy = cdy / cDist;
          const force = (repulsion * other.mass * alpha) / Math.max(cDistSq, 1200);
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

    // 2. Typed Spring Edges (boosted breathing room: 125 / 155 / 220)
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
      const pull = displacement * stiffness * alpha;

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

    // 3. Spatial Gravity / Layout Anchors
    const gravityStrength = this.layoutMode === 'FREE_FORCE' ? 0.016 : 0.072;

    for (const n of nodes) {
      if (this.isNodeLocked(n)) {
        n.vx = 0;
        n.vy = 0;
        continue;
      }

      const anchor = this.getAnchorForFile(n.file, this.layoutMode);
      n.vx += (anchor.x - n.x) * gravityStrength * alpha;
      n.vy += (anchor.y - n.y) * gravityStrength * alpha;

      n.vx *= 0.82;
      n.vy *= 0.82;
      const maxSpeed = 28;
      const speedSq = n.vx * n.vx + n.vy * n.vy;
      if (speedSq > maxSpeed * maxSpeed) {
        const s = maxSpeed / Math.sqrt(speedSq);
        n.vx *= s;
        n.vy *= s;
      }

      n.x += n.vx;
      n.y += n.vy;
    }

    this.alpha *= 0.986;
  }

  public getBounds(): { minX: number; maxX: number; minY: number; maxY: number } {
    if (this.nodes.length === 0) {
      return { minX: -300, maxX: 300, minY: -200, maxY: 200 };
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    // In EXPLODE_RADIAL, use final target coordinates so immediate fitToView frames perfectly
    const useTargets = this.layoutMode === 'EXPLODE_RADIAL' && this.explodeTargets.size > 0;
    for (const n of this.nodes) {
      const pt = useTargets ? this.explodeTargets.get(n.id) : null;
      const x = pt ? pt.x : n.x;
      const y = pt ? pt.y : n.y;
      if (x - n.radius < minX) minX = x - n.radius;
      if (x + n.radius > maxX) maxX = x + n.radius;
      if (y - n.radius < minY) minY = y - n.radius;
      if (y + n.radius > maxY) maxY = y + n.radius;
    }
    return { minX, maxX, minY, maxY };
  }
}
