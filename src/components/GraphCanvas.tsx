import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Crosshair, Maximize2, Minus, PinOff, Plus, Radar, RefreshCw } from 'lucide-react';
import { isRtlText } from '../engine/classifier';
import {
  ForceGraphSimulation,
  PARA_ANCHORS,
  SimNode,
} from '../engine/forcePhysics';
import {
  CameraState,
  clampCamera,
  computeFitCamera,
  computeWheelZoom,
  getVisibleWorldRect,
  isCircleInWorldRect,
  isSegmentIntersectingRect,
  MAX_ZOOM,
  MIN_ZOOM,
  screenToWorld as viewportScreenToWorld,
} from '../engine/viewportMath';
import {
  DOMAIN_META,
  DomainLayer,
  FileNode,
  GraphEdge,
  LayoutMode,
  ThemeMode,
} from '../types/graph';

interface GraphCanvasProps {
  nodes: FileNode[];
  edges: GraphEdge[];
  layoutMode: LayoutMode;
  theme: ThemeMode;
  selectedNodeId: string | null;
  focusRequestId: { id: string; nonce: number } | null;
  searchMatchedIds: Set<string> | null;
  leftInset: number;
  rightInset: number;
  hasPinnedNodes: boolean;
  arcadeMode: boolean;
  onSelectNode: (id: string | null) => void;
  onPinNode: (id: string, pinned: boolean, fx?: number, fy?: number) => void;
  onUnpinAll: () => void;
  onLayoutModeChange: (mode: LayoutMode) => void;
  onToggleArcadeMode: () => void;
}

type Camera = CameraState;

function formatCanvasLabel(name: string, expanded: boolean): string {
  if (expanded || name.length <= 32) return name;
  return `${name.slice(0, 17).trimEnd()}…${name.slice(-13)}`;
}

function drawHaloText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  fillStyle: string,
  haloColor: string,
  haloWidth: number
): void {
  ctx.lineJoin = 'round';
  ctx.miterLimit = 2;
  ctx.lineWidth = haloWidth;
  ctx.strokeStyle = haloColor;
  ctx.strokeText(text, x, y);
  ctx.fillStyle = fillStyle;
  ctx.fillText(text, x, y);
}

export const GraphCanvas: React.FC<GraphCanvasProps> = ({
  nodes,
  edges,
  layoutMode,
  theme,
  selectedNodeId,
  focusRequestId,
  searchMatchedIds,
  leftInset,
  rightInset,
  hasPinnedNodes,
  arcadeMode,
  onSelectNode,
  onPinNode,
  onUnpinAll,
  onLayoutModeChange,
  onToggleArcadeMode,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simRef = useRef<ForceGraphSimulation>(new ForceGraphSimulation());
  const cameraRef = useRef<Camera>({ x: 0, y: 0, scale: 0.92 });
  const targetCameraRef = useRef<Camera | null>(null);

  const hoveredNodeIdRef = useRef<string | null>(null);
  const selectedNodeIdRef = useRef<string | null>(selectedNodeId);
  const searchMatchedIdsRef = useRef<Set<string> | null>(searchMatchedIds);
  const themeRef = useRef<ThemeMode>(theme);
  const layoutModeRef = useRef<LayoutMode>(layoutMode);
  const leftInsetRef = useRef<number>(leftInset);
  const rightInsetRef = useRef<number>(rightInset);
  const dirtyRef = useRef<boolean>(true);
  const hasUncertainVisibleRef = useRef<boolean>(false);

  const [zoomPercent, setZoomPercent] = useState(92);
  const [cursorStyle, setCursorStyle] = useState<'grab' | 'grabbing' | 'pointer'>('grab');

  // Pointer interaction state
  const pointerStateRef = useRef<{
    down: boolean;
    panning: boolean;
    dragNodeId: string | null;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    moved: boolean;
  }>({
    down: false,
    panning: false,
    dragNodeId: null,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
    moved: false,
  });

  // Adjacency lookup for O(1) focus isolation
  const adjacencyRef = useRef<Map<string, Set<string>>>(new Map());

  useEffect(() => {
    selectedNodeIdRef.current = selectedNodeId;
    dirtyRef.current = true;
  }, [selectedNodeId]);

  useEffect(() => {
    searchMatchedIdsRef.current = searchMatchedIds;
    dirtyRef.current = true;
  }, [searchMatchedIds]);

  useEffect(() => {
    themeRef.current = theme;
    dirtyRef.current = true;
  }, [theme]);

  useEffect(() => {
    layoutModeRef.current = layoutMode;
    dirtyRef.current = true;
  }, [layoutMode]);

  useEffect(() => {
    leftInsetRef.current = leftInset;
    rightInsetRef.current = rightInset;
    dirtyRef.current = true;
  }, [leftInset, rightInset]);

  useEffect(() => {
    const adj = new Map<string, Set<string>>();
    for (const e of edges) {
      if (!adj.has(e.source)) adj.set(e.source, new Set());
      if (!adj.has(e.target)) adj.set(e.target, new Set());
      adj.get(e.source)!.add(e.target);
      adj.get(e.target)!.add(e.source);
    }
    adjacencyRef.current = adj;
    hasUncertainVisibleRef.current = nodes.some((n) => n.confidence < 0.65);
    simRef.current.syncData(nodes, edges, layoutMode);
    dirtyRef.current = true;
  }, [nodes, edges, layoutMode]);

  const screenToWorld = useCallback((sx: number, sy: number) => {
    const canvas = canvasRef.current;
    const width = canvas ? canvas.clientWidth : window.innerWidth;
    const height = canvas ? canvas.clientHeight : window.innerHeight;
    return viewportScreenToWorld(sx, sy, width, height, cameraRef.current);
  }, []);

  const hitTestNode = useCallback(
    (sx: number, sy: number): SimNode | null => {
      const world = screenToWorld(sx, sy);
      const simNodes = simRef.current.nodes;
      const pad = Math.max(4, 6 / Math.max(MIN_ZOOM, cameraRef.current.scale));
      for (let i = simNodes.length - 1; i >= 0; i--) {
        const n = simNodes[i];
        const dx = world.x - n.x;
        const dy = world.y - n.y;
        const r = n.radius + pad;
        if (dx * dx + dy * dy <= r * r) {
          return n;
        }
      }
      return null;
    },
    [screenToWorld]
  );

  // Panel-aware centering: places (wx, wy) at the horizontal center of the unobstructed viewport
  const computePanelAwareCamX = (worldX: number, scale: number, vw: number): number => {
    const li = leftInsetRef.current;
    const ri = rightInsetRef.current;
    const usableW = Math.max(240, vw - li - ri);
    const screenCenterX = li + usableW / 2;
    return worldX - (screenCenterX - vw / 2) / Math.max(MIN_ZOOM, scale);
  };

  const centerOnNode = useCallback((id: string, targetScale?: number) => {
    const n = simRef.current.nodeMap.get(id);
    if (!n) return;
    const vw = canvasRef.current?.clientWidth || window.innerWidth;
    const nextScale = Math.min(
      MAX_ZOOM,
      Math.max(MIN_ZOOM, targetScale ?? Math.max(cameraRef.current.scale, 1.35))
    );
    targetCameraRef.current = clampCamera({
      x: computePanelAwareCamX(n.x, nextScale, vw),
      y: n.y,
      scale: nextScale,
    });
    dirtyRef.current = true;
  }, []);

  const fitToView = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const bounds = simRef.current.getBounds();
    const vw = canvas.clientWidth || window.innerWidth;
    const vh = canvas.clientHeight || window.innerHeight;
    targetCameraRef.current = computeFitCamera(bounds, vw, vh, {
      leftInset: leftInsetRef.current,
      rightInset: rightInsetRef.current,
      topInset: 28,
      bottomInset: 56,
      paddingPx: 56,
      maxFitScale: 1.45,
    });
    dirtyRef.current = true;
  }, []);

  // Respond to external focus requests (e.g., clicking a node from Q&A or Inspector neighbor list)
  useEffect(() => {
    if (focusRequestId?.id) {
      centerOnNode(focusRequestId.id, 1.42);
    }
  }, [focusRequestId, centerOnNode]);

  // Fit smoothly on initial mount or when a new vault mounts from empty zero-state
  const hasInitialFitRef = useRef(false);
  useEffect(() => {
    if (nodes.length === 0) {
      hasInitialFitRef.current = false;
      return;
    }
    if (!hasInitialFitRef.current && nodes.length > 0) {
      hasInitialFitRef.current = true;
      const timer = window.setTimeout(() => fitToView(), 420);
      return () => window.clearTimeout(timer);
    }
  }, [nodes.length, fitToView]);

  // Auto-fit when switching layoutMode (e.g., Free Force <-> Explode <-> PARA <-> 5-Layer)
  const prevLayoutRef = useRef<LayoutMode>(layoutMode);
  useEffect(() => {
    if (prevLayoutRef.current !== layoutMode) {
      prevLayoutRef.current = layoutMode;
      const delay = layoutMode === 'EXPLODE_RADIAL' ? 40 : 280;
      const timer = window.setTimeout(() => fitToView(), delay);
      return () => window.clearTimeout(timer);
    }
  }, [layoutMode, fitToView]);

  // Smooth cursor-centered wheel zoom
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      targetCameraRef.current = null;
      const rect = canvas.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;

      const nextCam = computeWheelZoom(
        cameraRef.current,
        sx,
        sy,
        canvas.clientWidth || rect.width || window.innerWidth,
        canvas.clientHeight || rect.height || window.innerHeight,
        e.deltaY
      );
      cameraRef.current = nextCam;
      dirtyRef.current = true;
      setZoomPercent(Math.round(nextCam.scale * 100));
    };

    canvas.addEventListener('wheel', handleWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', handleWheel);
  }, []);

  // Main animation & rendering loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let lastInteractionTime = performance.now();
    const IDLE_PULSE_TIMEOUT_MS = 4000;

    // Offscreen cached dot-grid pattern state
    let cachedDotPattern: CanvasPattern | null = null;
    let cachedDotKey = '';
    const dotTileCanvas = document.createElement('canvas');
    const dotTileCtx = dotTileCanvas.getContext('2d');

    const getDotGridPattern = (
      gridDotColor: string,
      stepPx: number,
      dotSize: number
    ): CanvasPattern | null => {
      const tilePx = Math.max(10, Math.round(stepPx));
      const key = `${gridDotColor}|${tilePx}|${dotSize}`;
      if (key === cachedDotKey && cachedDotPattern) {
        return cachedDotPattern;
      }
      if (!dotTileCtx) return null;
      dotTileCanvas.width = tilePx;
      dotTileCanvas.height = tilePx;
      dotTileCtx.clearRect(0, 0, tilePx, tilePx);
      dotTileCtx.fillStyle = gridDotColor;
      const half = Math.floor(tilePx / 2);
      dotTileCtx.fillRect(half - dotSize * 0.5, half - dotSize * 0.5, dotSize, dotSize);
      cachedDotPattern = ctx.createPattern(dotTileCanvas, 'repeat');
      cachedDotKey = key;
      return cachedDotPattern;
    };

    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const w = window.innerWidth;
      const h = window.innerHeight;
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      dirtyRef.current = true;
      lastInteractionTime = performance.now();
    };

    const markUserActivity = () => {
      lastInteractionTime = performance.now();
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else {
        lastInteractionTime = performance.now();
        dirtyRef.current = true;
        if (!rafId) {
          rafId = requestAnimationFrame(draw);
        }
      }
    };

    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', markUserActivity, { passive: true });
    window.addEventListener('pointerdown', markUserActivity, { passive: true });
    window.addEventListener('wheel', markUserActivity, { passive: true });
    window.addEventListener('keydown', markUserActivity);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    const readThemePalette = () => {
      const isCrt = themeRef.current === 'crt80';
      return {
        isCrt,
        bg: isCrt ? '#090C08' : '#F2F0EA',
        gridDot: isCrt ? '#1E331A' : '#D9D6CC',
        zoneStroke: isCrt ? '#223B1E' : '#D4D1C7',
        zoneLabel: isCrt ? '#4C8C42' : '#76736B',
        edgeHard: isCrt ? '#44853B' : '#7B7870',
        edgeSoft: isCrt ? '#244520' : '#B9B5AA',
        edgeActive: isCrt ? '#FFB000' : '#1D1D1B',
        nodeStroke: isCrt ? '#090C08' : '#FAF9F5',
        selectedRing: isCrt ? '#FFB000' : '#1D1D1B',
        searchRing: isCrt ? '#FFB000' : '#D95326',
        uncertain: isCrt ? '#FF6B00' : '#D48817',
        labelText: isCrt ? '#7BFF65' : '#1D1D1B',
        labelMuted: isCrt ? '#4C8C42' : '#52504A',
      };
    };

    const draw = (time: number) => {
      if (document.hidden) {
        rafId = 0;
        return;
      }

      if (dirtyRef.current) {
        lastInteractionTime = performance.now();
      }

      const simActive = simRef.current.alpha >= 0.004 || Boolean(pointerStateRef.current.dragNodeId);
      const cameraAnimating = targetCameraRef.current !== null;
      const pointerActive = pointerStateRef.current.down;
      const needsPulse =
        hasUncertainVisibleRef.current &&
        performance.now() - lastInteractionTime < IDLE_PULSE_TIMEOUT_MS;

      // Skip redundant redraws when physics settled, camera idle, pointer idle, and pulse window elapsed
      if (!dirtyRef.current && !simActive && !cameraAnimating && !pointerActive && !needsPulse) {
        rafId = requestAnimationFrame(draw);
        return;
      }

      if (simActive) {
        simRef.current.step();
      }

      // Smooth camera interpolation for Fit / Double-Click focus
      if (targetCameraRef.current) {
        const cam = cameraRef.current;
        const tgt = targetCameraRef.current;
        cam.x += (tgt.x - cam.x) * 0.14;
        cam.y += (tgt.y - cam.y) * 0.14;
        cam.scale += (tgt.scale - cam.scale) * 0.14;
        setZoomPercent(Math.round(cam.scale * 100));
        if (
          Math.abs(tgt.x - cam.x) < 0.5 &&
          Math.abs(tgt.y - cam.y) < 0.5 &&
          Math.abs(tgt.scale - cam.scale) < 0.005
        ) {
          cam.x = tgt.x;
          cam.y = tgt.y;
          cam.scale = tgt.scale;
          targetCameraRef.current = null;
        }
      }

      dirtyRef.current = false;

      const dpr = window.devicePixelRatio || 1;
      const vw = canvas.width / dpr;
      const vh = canvas.height / dpr;
      const cam = cameraRef.current;
      const pal = readThemePalette();

      ctx.save();
      ctx.scale(dpr, dpr);

      // 1. Background fill
      ctx.fillStyle = pal.bg;
      ctx.fillRect(0, 0, vw, vh);

      // 2. Architectural coordinate dot grid via cached offscreen CanvasPattern
      const baseSpacing = 36;
      let worldStep = baseSpacing;
      if (cam.scale < 0.45) worldStep = baseSpacing * 2;
      const screenStep = worldStep * cam.scale;

      if (screenStep >= 10) {
        const dotSize = cam.scale > 1.4 ? 1.6 : 1.25;
        const tilePx = Math.max(10, Math.round(screenStep));
        const pattern = getDotGridPattern(pal.gridDot, tilePx, dotSize);
        if (pattern) {
          const offsetX = (((vw / 2 - cam.x * cam.scale) % tilePx) + tilePx) % tilePx;
          const offsetY = (((vh / 2 - cam.y * cam.scale) % tilePx) + tilePx) % tilePx;
          ctx.save();
          ctx.translate(offsetX - tilePx, offsetY - tilePx);
          ctx.fillStyle = pattern;
          ctx.fillRect(0, 0, vw + tilePx * 2, vh + tilePx * 2);
          ctx.restore();
        }
      }

      // World transform
      ctx.save();
      ctx.translate(vw / 2, vh / 2);
      ctx.scale(cam.scale, cam.scale);
      ctx.translate(-cam.x, -cam.y);

      // 3. Spatial Zone Guides for PARA, 5-Layer, and Explode Radial Tree
      const activeLayout = layoutModeRef.current;
      const visibleRect = getVisibleWorldRect(cam, vw, vh, 140 / Math.max(MIN_ZOOM, cam.scale));

      if (activeLayout === 'PARA_QUADRANTS') {
        const span = simRef.current.paraSpan;
        const axisW = span.x + span.halfW + 120;
        const axisH = span.y + span.halfH + 120;
        ctx.save();
        ctx.strokeStyle = pal.zoneStroke;
        ctx.lineWidth = 1 / cam.scale;
        ctx.setLineDash([6 / cam.scale, 6 / cam.scale]);
        ctx.beginPath();
        ctx.moveTo(-axisW, 0);
        ctx.lineTo(axisW, 0);
        ctx.moveTo(0, -axisH);
        ctx.lineTo(0, axisH);
        ctx.stroke();
        ctx.setLineDash([]);

        ctx.font = `600 ${Math.max(10, 12 / Math.sqrt(cam.scale))}px "JetBrains Mono", monospace`;
        ctx.fillStyle = pal.zoneLabel;
        ctx.textAlign = 'center';
        const quadLabels: Array<[string, number, number]> = [
          [PARA_ANCHORS.PROJECT.label, -span.x, -span.y - span.halfH * 0.72],
          [PARA_ANCHORS.AREA.label, span.x, -span.y - span.halfH * 0.72],
          [PARA_ANCHORS.RESOURCE.label, -span.x, span.y - span.halfH * 0.72],
          [PARA_ANCHORS.ARCHIVE.label, span.x, span.y - span.halfH * 0.72],
        ];
        for (const [label, lx, ly] of quadLabels) {
          ctx.fillText(label, lx, ly);
        }
        ctx.restore();
      } else if (activeLayout === 'FIVE_LAYERS') {
        const basins = simRef.current.getLayerBasins();
        ctx.save();
        ctx.strokeStyle = pal.zoneStroke;
        ctx.lineWidth = 1.2 / cam.scale;
        ctx.setLineDash([5 / cam.scale, 5 / cam.scale]);
        for (const basin of basins) {
          ctx.beginPath();
          ctx.arc(basin.cx, basin.cy, basin.radius, 0, Math.PI * 2);
          ctx.stroke();

          ctx.fillStyle = pal.zoneLabel;
          ctx.font = `600 ${Math.max(10, 11.5 / Math.sqrt(cam.scale))}px "JetBrains Mono", monospace`;
          ctx.textAlign = 'center';
          ctx.fillText(
            `${basin.label} [${basin.count}]`,
            basin.cx,
            basin.cy - basin.radius - 12 / Math.sqrt(cam.scale)
          );
        }
        ctx.setLineDash([]);
        ctx.restore();
      } else if (activeLayout === 'EXPLODE_RADIAL') {
        const meta = simRef.current.explodeMeta;
        ctx.save();
        ctx.strokeStyle = pal.zoneStroke;
        ctx.lineWidth = 1 / cam.scale;
        ctx.setLineDash([4 / cam.scale, 6 / cam.scale]);
        for (const radius of meta.ringRadii) {
          ctx.beginPath();
          ctx.arc(0, 0, radius, 0, Math.PI * 2);
          ctx.stroke();
        }

        if (meta.orphanTray) {
          const tray = meta.orphanTray;
          ctx.strokeRect(tray.x, tray.y, tray.width, tray.height);
          ctx.setLineDash([]);
          ctx.fillStyle = pal.zoneLabel;
          ctx.font = `600 ${Math.max(9.5, 11 / Math.sqrt(cam.scale))}px "JetBrains Mono", monospace`;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'bottom';
          ctx.fillText(`ORPHANS [${tray.count}]`, tray.x + 2, tray.y - 6 / Math.sqrt(cam.scale));
        }
        ctx.setLineDash([]);
        ctx.restore();
      }

      // Focus Isolation & 1-Hop Search Spotlight state
      const activeFocusId = hoveredNodeIdRef.current || selectedNodeIdRef.current;
      const focusNeighbors = activeFocusId ? adjacencyRef.current.get(activeFocusId) : null;
      const searchMatched = searchMatchedIdsRef.current;
      const isNodeFocused = (id: string) =>
        !activeFocusId || id === activeFocusId || Boolean(focusNeighbors?.has(id));

      // 4. Render Edges (with Frustum Culling + Edge Budgeting / Layer Aggregation for Large Graphs)
      const simEdges = simRef.current.edges;
      const simNodes = simRef.current.nodes;
      const nodeMap = simRef.current.nodeMap;
      const treeEdgeIds = simRef.current.treeEdgeIds;
      const haloWidth = 3 / Math.max(0.75, Math.sqrt(cam.scale));

      const isLargeGraph = simNodes.length > 1200 || simEdges.length > 800;
      const EDGE_BUDGET = activeFocusId ? 4000 : 950;
      let drawnEdges = 0;

      // In large FIVE_LAYERS graphs with no active focus, draw clean aggregated layer-to-layer bundles
      if (isLargeGraph && !activeFocusId && activeLayout === 'FIVE_LAYERS' && simEdges.length > 800) {
        const layerPairCounts = new Map<string, number>();
        for (const edge of simEdges) {
          const s = nodeMap.get(edge.source);
          const t = nodeMap.get(edge.target);
          if (!s || !t || s.file.domainLayer === t.file.domainLayer) continue;
          const a = s.file.domainLayer < t.file.domainLayer ? s.file.domainLayer : t.file.domainLayer;
          const b = s.file.domainLayer < t.file.domainLayer ? t.file.domainLayer : s.file.domainLayer;
          const k = `${a}|${b}`;
          layerPairCounts.set(k, (layerPairCounts.get(k) || 0) + 1);
        }
        ctx.save();
        ctx.strokeStyle = pal.edgeHard;
        ctx.globalAlpha = 0.28;
        for (const [pairKey, cnt] of layerPairCounts.entries()) {
          const [la, lb] = pairKey.split('|') as [DomainLayer, DomainLayer];
          const ba = simRef.current.layerBasins[la];
          const bb = simRef.current.layerBasins[lb];
          if (!ba || !bb) continue;
          ctx.lineWidth = Math.min(8, 1.2 + Math.log2(cnt + 1) * 1.1) / Math.max(0.25, Math.sqrt(cam.scale));
          ctx.beginPath();
          ctx.moveTo(ba.cx, ba.cy);
          ctx.lineTo(bb.cx, bb.cy);
          ctx.stroke();
        }
        ctx.restore();
      }

      for (const edge of simEdges) {
        const s = nodeMap.get(edge.source);
        const t = nodeMap.get(edge.target);
        if (!s || !t) continue;

        const connectedToFocus =
          !activeFocusId || edge.source === activeFocusId || edge.target === activeFocusId;

        // Edge budget skip for non-focused soft background edges in very large graphs
        if (isLargeGraph && !(activeFocusId && connectedToFocus)) {
          if (!edge.hard && cam.scale < 0.5) continue;
          if (drawnEdges >= EDGE_BUDGET) continue;
        }

        // Frustum culling: skip edges whose bounding box does not intersect visible world rect
        if (!isSegmentIntersectingRect(s.x, s.y, t.x, t.y, visibleRect)) {
          continue;
        }
        drawnEdges++;

        const isExplode = activeLayout === 'EXPLODE_RADIAL';
        const isTreeEdge = !isExplode || treeEdgeIds.has(edge.id);

        let opacity: number;
        if (activeFocusId) {
          opacity = connectedToFocus ? 0.95 : 0.12;
        } else if (searchMatched) {
          const touchesMatch = searchMatched.has(edge.source) || searchMatched.has(edge.target);
          opacity = touchesMatch ? (isTreeEdge ? 0.85 : 0.32) : 0.14;
        } else if (isExplode && !isTreeEdge) {
          opacity = 0.16;
        } else {
          opacity = edge.hard ? 0.74 : 0.44;
        }

        ctx.save();
        ctx.globalAlpha = opacity;
        ctx.strokeStyle =
          activeFocusId && connectedToFocus
            ? pal.edgeActive
            : edge.hard
              ? pal.edgeHard
              : pal.edgeSoft;

        ctx.lineWidth =
          (edge.hard ? (activeFocusId && connectedToFocus ? 1.7 : 1.15) : 0.9) /
          Math.max(0.45, Math.sqrt(cam.scale));

        if (!edge.hard && cam.scale >= 0.35) {
          ctx.setLineDash([4 / cam.scale, 4 / cam.scale]);
        }

        let ctrlX = (s.x + t.x) / 2;
        let ctrlY = (s.y + t.y) / 2;
        const drawCurved = isExplode && !isTreeEdge;

        if (drawCurved) {
          const dx = t.x - s.x;
          const dy = t.y - s.y;
          const dist = Math.hypot(dx, dy) || 1;
          const bend = Math.min(54, dist * 0.16);
          let nx = -dy / dist;
          let ny = dx / dist;
          if (ctrlX * nx + ctrlY * ny < 0) {
            nx = -nx;
            ny = -ny;
          }
          ctrlX += nx * bend;
          ctrlY += ny * bend;

          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.quadraticCurveTo(ctrlX, ctrlY, t.x, t.y);
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.moveTo(s.x, s.y);
          ctx.lineTo(t.x, t.y);
          ctx.stroke();
        }

        // Crisp directional tick for manual user links
        if (edge.kind === 'manual' && cam.scale >= 0.3) {
          const refX = drawCurved ? ctrlX : s.x;
          const refY = drawCurved ? ctrlY : s.y;
          const angle = Math.atan2(t.y - refY, t.x - refX);
          const arrowDist = t.radius + 5;
          const ax = t.x - Math.cos(angle) * arrowDist;
          const ay = t.y - Math.sin(angle) * arrowDist;
          const head = 5.5 / Math.max(0.7, Math.sqrt(cam.scale));
          ctx.setLineDash([]);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.moveTo(ax, ay);
          ctx.lineTo(ax - Math.cos(angle - 0.45) * head, ay - Math.sin(angle - 0.45) * head);
          ctx.lineTo(ax - Math.cos(angle + 0.45) * head, ay - Math.sin(angle + 0.45) * head);
          ctx.closePath();
          ctx.fill();
        }

        if (activeFocusId && connectedToFocus && edge.label && cam.scale >= 0.85 && edge.kind === 'manual') {
          const mx = drawCurved ? 0.25 * s.x + 0.5 * ctrlX + 0.25 * t.x : (s.x + t.x) / 2;
          const my = drawCurved ? 0.25 * s.y + 0.5 * ctrlY + 0.25 * t.y : (s.y + t.y) / 2;
          ctx.setLineDash([]);
          ctx.font = `500 ${9.5 / Math.max(0.8, Math.sqrt(cam.scale))}px "JetBrains Mono", monospace`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          drawHaloText(ctx, edge.label, mx, my, pal.labelMuted, pal.bg, haloWidth);
        }

        ctx.restore();
      }

      // 5. Render Nodes (Frustum Culled + LOD Fast Path for 2,500–25,000 Nodes)
      const pulsePhase = needsPulse ? (Math.sin(time * 0.0045) + 1) * 0.5 : 0.35;
      const visibleNodes: SimNode[] = [];
      for (let i = 0; i < simNodes.length; i++) {
        const n = simNodes[i];
        if (isCircleInWorldRect(n.x, n.y, n.radius + 14, visibleRect)) {
          visibleNodes.push(n);
        }
      }

      const useFastLod = visibleNodes.length > 1200 || cam.scale < 0.3;

      for (let i = 0; i < visibleNodes.length; i++) {
        const n = visibleNodes[i];
        const focused = isNodeFocused(n.id);
        const isSelected = n.id === selectedNodeIdRef.current;
        const isHovered = n.id === hoveredNodeIdRef.current;
        const isUncertain = n.file.confidence < 0.65;
        const isDirectSearchMatch = Boolean(searchMatched && searchMatched.has(n.id));
        const isNextAction = n.file.gtdState === 'NEXT_ACTION';
        const domainInfo = DOMAIN_META[n.file.domainLayer];
        const fillColor = pal.isCrt ? domainInfo.crtHex : domainInfo.ramsHex;

        let nodeAlpha = 1.0;
        if (activeFocusId) {
          nodeAlpha = focused ? 1.0 : 0.12;
        } else if (searchMatched) {
          nodeAlpha = isDirectSearchMatch ? 1.0 : 0.55;
        }

        // High-density LOD fast pass for unselected background nodes
        if (useFastLod && !isSelected && !isHovered && !isDirectSearchMatch) {
          ctx.globalAlpha = nodeAlpha;
          ctx.fillStyle = fillColor;
          const sz = Math.max(n.radius * 1.8, 2.2 / cam.scale);
          ctx.fillRect(n.x - sz * 0.5, n.y - sz * 0.5, sz, sz);
          continue;
        }

        ctx.save();
        ctx.globalAlpha = nodeAlpha;

        if (isUncertain && !useFastLod) {
          const ringRadius = n.radius + 4 + pulsePhase * 4.5;
          ctx.beginPath();
          ctx.arc(n.x, n.y, ringRadius, 0, Math.PI * 2);
          ctx.strokeStyle = pal.uncertain;
          ctx.lineWidth = (1.6 + (1 - pulsePhase) * 0.8) / Math.max(0.7, Math.sqrt(cam.scale));
          ctx.globalAlpha = nodeAlpha * 0.85 * (0.45 + (1 - pulsePhase) * 0.55);
          ctx.stroke();
          ctx.globalAlpha = nodeAlpha;
        }

        if (isNextAction && !useFastLod) {
          const innerR = n.radius + 3.0;
          const outerR = n.radius + 6.2;
          ctx.strokeStyle = pal.isCrt ? pal.edgeActive : fillColor;
          ctx.lineWidth = 1.4 / Math.max(0.7, Math.sqrt(cam.scale));
          ctx.beginPath();
          ctx.moveTo(n.x, n.y - innerR);
          ctx.lineTo(n.x, n.y - outerR);
          ctx.moveTo(n.x, n.y + innerR);
          ctx.lineTo(n.x, n.y + outerR);
          ctx.moveTo(n.x - innerR, n.y);
          ctx.lineTo(n.x - outerR, n.y);
          ctx.moveTo(n.x + innerR, n.y);
          ctx.lineTo(n.x + outerR, n.y);
          ctx.stroke();
        }

        if (isDirectSearchMatch && !activeFocusId) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 4.4, 0, Math.PI * 2);
          ctx.strokeStyle = pal.searchRing;
          ctx.lineWidth = 1.6 / Math.max(0.5, Math.sqrt(cam.scale));
          ctx.stroke();
        }

        if (isSelected || isHovered) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, n.radius + 3.5, 0, Math.PI * 2);
          ctx.strokeStyle = pal.selectedRing;
          ctx.lineWidth = 1.6 / Math.max(0.5, Math.sqrt(cam.scale));
          ctx.stroke();
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, n.radius, 0, Math.PI * 2);
        ctx.fillStyle = fillColor;
        ctx.fill();
        ctx.lineWidth = 1.5 / Math.max(0.7, Math.sqrt(cam.scale));
        ctx.strokeStyle = pal.nodeStroke;
        ctx.stroke();

        if (n.pinned || n.file.locked) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, Math.max(2, n.radius * 0.28), 0, Math.PI * 2);
          ctx.fillStyle = pal.nodeStroke;
          ctx.fill();
        }

        if (isUncertain && !useFastLod) {
          const bx = n.x + n.radius * 0.78;
          const by = n.y - n.radius * 0.78;
          const br = 6.2;
          ctx.beginPath();
          ctx.arc(bx, by, br, 0, Math.PI * 2);
          ctx.fillStyle = pal.uncertain;
          ctx.fill();
          ctx.strokeStyle = pal.nodeStroke;
          ctx.lineWidth = 1.2;
          ctx.stroke();

          ctx.fillStyle = '#FFFFFF';
          ctx.font = '700 8.5px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText('?', bx, by + 0.4);
        }

        ctx.restore();
      }
      ctx.globalAlpha = 1.0;

      // 6. Anti-Clutter Floating Label LOD (Frustum-Culled + Budgeted for Large Graphs)
      const isExplode = activeLayout === 'EXPLODE_RADIAL';
      let uncertainCount = 0;
      const degrees = new Array<number>(visibleNodes.length);
      for (let i = 0; i < visibleNodes.length; i++) {
        degrees[i] = visibleNodes[i].degree;
        if (visibleNodes[i].file.confidence < 0.65) uncertainCount++;
      }
      degrees.sort((a, b) => a - b);
      const p85Degree =
        degrees.length > 0 ? degrees[Math.floor((degrees.length - 1) * 0.85)] : 0;
      const hubThreshold = Math.max(6, p85Degree);

      const zoomRevealAlpha = isExplode && visibleNodes.length <= 400
        ? 0.94
        : cam.scale >= 1.25
          ? Math.min(1, (cam.scale - 1.25) / 0.25 + 0.4)
          : 0;

      let renderedLabels = 0;
      const MAX_LABELS = 140;

      for (const n of visibleNodes) {
        const focused = isNodeFocused(n.id);
        const isSelected = n.id === selectedNodeIdRef.current;
        const isHovered = n.id === hoveredNodeIdRef.current;
        const isHub = !useFastLod && n.degree >= hubThreshold;
        const isUncertain = n.file.confidence < 0.65;
        const showUncertainLabel = !useFastLod && isUncertain && uncertainCount <= 8;
        const isDirectSearchMatch = Boolean(searchMatched && searchMatched.has(n.id));
        const inActiveNeighborhood = Boolean(activeFocusId && focused);

        const alwaysShow =
          isSelected ||
          isHovered ||
          inActiveNeighborhood ||
          isHub ||
          showUncertainLabel ||
          isDirectSearchMatch;

        if (!alwaysShow && zoomRevealAlpha <= 0) continue;
        if (!isSelected && !isHovered && renderedLabels >= MAX_LABELS) continue;

        let alpha: number;
        if (activeFocusId) {
          alpha = alwaysShow ? (focused ? 1.0 : 0.12) : zoomRevealAlpha * (focused ? 0.94 : 0.12);
        } else if (searchMatched) {
          alpha = isDirectSearchMatch ? 1.0 : Math.max(0.55, zoomRevealAlpha * 0.55);
        } else {
          alpha = alwaysShow ? 0.96 : zoomRevealAlpha;
        }
        if (alpha <= 0.05) continue;
        renderedLabels++;

        const label = formatCanvasLabel(n.file.name, isHovered || isSelected);
        const rtl = isRtlText(label);
        const fontSize = Math.max(
          9.5,
          (isSelected || isHovered ? 12 : 10.5) / Math.max(0.75, Math.pow(cam.scale, 0.35))
        );
        const fontFamily = rtl
          ? '"Yekan Bakh", "Vazirmatn", "Tahoma", sans-serif'
          : pal.isCrt
            ? '"JetBrains Mono", "Consolas", monospace'
            : '"Satoshi", "DM Sans", "Helvetica Neue", sans-serif';

        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.font = `${isSelected || isHovered || isHub || isDirectSearchMatch ? '600' : '500'} ${fontSize}px ${fontFamily}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        const ly = n.y + n.radius + 5;
        const textColor =
          isSelected || isHovered || isDirectSearchMatch ? pal.labelText : pal.labelMuted;
        drawHaloText(ctx, label, n.x, ly, textColor, pal.bg, haloWidth);

        if (n.file.johnnyDecimal && (isSelected || isHovered || cam.scale > 1.75)) {
          const jdFont = Math.max(8, fontSize * 0.8);
          ctx.font = `500 ${jdFont}px "JetBrains Mono", monospace`;
          drawHaloText(ctx, n.file.johnnyDecimal, n.x, ly + fontSize + 2, pal.zoneLabel, pal.bg, haloWidth * 0.85);
        }

        ctx.restore();
      }

      ctx.restore();
      ctx.restore();

      rafId = requestAnimationFrame(draw);
    };

    if (!document.hidden) {
      rafId = requestAnimationFrame(draw);
    }

    return () => {
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', markUserActivity);
      window.removeEventListener('pointerdown', markUserActivity);
      window.removeEventListener('wheel', markUserActivity);
      window.removeEventListener('keydown', markUserActivity);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, []);

  // Pointer event handlers
  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    targetCameraRef.current = null;

    const hit = hitTestNode(sx, sy);
    pointerStateRef.current = {
      down: true,
      panning: !hit,
      dragNodeId: hit ? hit.id : null,
      startX: sx,
      startY: sy,
      lastX: sx,
      lastY: sy,
      moved: false,
    };

    if (hit) {
      simRef.current.setDraggedNode(hit.id);
      setCursorStyle('grabbing');
    } else {
      setCursorStyle('grabbing');
    }

    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const ps = pointerStateRef.current;

    if (!ps.down) {
      const hit = hitTestNode(sx, sy);
      const nextHoverId = hit ? hit.id : null;
      if (hoveredNodeIdRef.current !== nextHoverId) {
        hoveredNodeIdRef.current = nextHoverId;
        dirtyRef.current = true;
      }
      setCursorStyle(hit ? 'pointer' : 'grab');
      return;
    }

    const dx = sx - ps.lastX;
    const dy = sy - ps.lastY;
    const totalMove = Math.hypot(sx - ps.startX, sy - ps.startY);
    if (totalMove > 4) {
      ps.moved = true;
    }

    if (ps.dragNodeId && ps.moved) {
      const world = screenToWorld(sx, sy);
      simRef.current.moveNode(ps.dragNodeId, world.x, world.y, true);
      dirtyRef.current = true;
    } else if (ps.panning) {
      cameraRef.current.x -= dx / cameraRef.current.scale;
      cameraRef.current.y -= dy / cameraRef.current.scale;
      dirtyRef.current = true;
    }

    ps.lastX = sx;
    ps.lastY = sy;
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const ps = pointerStateRef.current;
    if (ps.dragNodeId) {
      if (ps.moved) {
        const dragged = simRef.current.nodeMap.get(ps.dragNodeId);
        onPinNode(ps.dragNodeId, true, dragged?.x, dragged?.y);
      } else {
        onSelectNode(ps.dragNodeId);
      }
      simRef.current.setDraggedNode(null);
    } else if (!ps.moved) {
      onSelectNode(null);
    }

    ps.down = false;
    ps.panning = false;
    ps.dragNodeId = null;
    dirtyRef.current = true;
    setCursorStyle(hoveredNodeIdRef.current ? 'pointer' : 'grab');
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const hit = hitTestNode(e.clientX - rect.left, e.clientY - rect.top);
    if (hit) {
      onSelectNode(hit.id);
      centerOnNode(hit.id, 1.55);
    } else {
      fitToView();
    }
    dirtyRef.current = true;
  };

  const stepZoom = (delta: number) => {
    const cam = cameraRef.current;
    const next = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, cam.scale * delta));
    targetCameraRef.current = { x: cam.x, y: cam.y, scale: next };
    dirtyRef.current = true;
  };

  const handleToggleExplode = () => {
    const nextMode: LayoutMode =
      layoutMode === 'EXPLODE_RADIAL' ? 'FREE_FORCE' : 'EXPLODE_RADIAL';
    onLayoutModeChange(nextMode);
  };

  return (
    <div className="fixed inset-0 w-screen h-screen overflow-hidden select-none">
      <canvas
        ref={canvasRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        style={{ cursor: cursorStyle, touchAction: 'none' }}
        className="block w-full h-full"
        aria-label="Interactive file knowledge graph canvas"
      />

      {/* Bottom-Right Precision Viewport Strip */}
      <div
        className="fixed bottom-4 right-4 z-20 braun-panel rounded-[4px] flex items-center gap-1 p-1"
        role="toolbar"
        aria-label="Graph viewport controls"
      >
        <button
          type="button"
          onClick={() => stepZoom(0.8)}
          className="braun-btn w-7 h-7 p-0"
          title="Zoom out"
          aria-label="Zoom out"
        >
          <Minus className="w-3.5 h-3.5" />
        </button>
        <span className="font-mono-tabular text-[11px] font-medium px-2 min-w-[46px] text-center text-[var(--text-secondary)]">
          {zoomPercent}%
        </span>
        <button
          type="button"
          onClick={() => stepZoom(1.25)}
          className="braun-btn w-7 h-7 p-0"
          title="Zoom in"
          aria-label="Zoom in"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
        <div className="w-px h-4 bg-[var(--border-hairline)] mx-0.5" />
        <button
          type="button"
          onClick={handleToggleExplode}
          className={`braun-btn h-7 px-2 text-[11px] ${
            layoutMode === 'EXPLODE_RADIAL' ? 'braun-btn-primary' : ''
          }`}
          title="Explode radial tree layout (E)"
        >
          <Radar className="w-3 h-3" />
          <span>EXPLODE</span>
        </button>
        <button
          type="button"
          onClick={onToggleArcadeMode}
          className={`braun-btn h-7 px-2 text-[11px] ${
            arcadeMode ? 'braun-btn-primary' : ''
          }`}
          title="Pinball Hand Organize Triage Arena (G)"
        >
          <Crosshair className="w-3 h-3" />
          <span>PINBALL SORT</span>
        </button>
        <button
          type="button"
          onClick={fitToView}
          className="braun-btn h-7 px-2 text-[11px]"
          title="Fit graph to screen"
        >
          <Maximize2 className="w-3 h-3" />
          <span>FIT</span>
        </button>
        {hasPinnedNodes && (
          <button
            type="button"
            onClick={onUnpinAll}
            className="braun-btn h-7 px-2 text-[11px]"
            title="Release all pinned nodes"
          >
            <PinOff className="w-3 h-3" />
            <span>UNPIN</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            simRef.current.reheat(1.0);
            dirtyRef.current = true;
          }}
          className="braun-btn h-7 px-2 text-[11px]"
          title="Reheat physics layout"
          aria-label="Reheat physics layout"
        >
          <RefreshCw className="w-3 h-3" />
        </button>
      </div>
    </div>
  );
};
