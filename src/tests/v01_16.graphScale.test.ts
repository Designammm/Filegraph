import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  computeFiveLayerBasins,
  ForceGraphSimulation,
  MAX_WORLD_EXTENT,
} from '../engine/forcePhysics';
import {
  clampCamera,
  computeFitCamera,
  computeWheelZoom,
  getVisibleWorldRect,
  isCircleInWorldRect,
  MAX_ZOOM,
  MIN_ZOOM,
  screenToWorld,
  worldToScreen,
} from '../engine/viewportMath';
import { DomainLayer, FileNode, GraphEdge } from '../types/graph';

const FIVE_DOMAINS: DomainLayer[] = [
  'FILES_ASSETS',
  'KNOWLEDGE',
  'TASKS_PROJECTS',
  'TOOLS_SYSTEMS',
  'ARCHIVE_BACKUP',
];

function buildScaleGraph(nodeCount: number): { nodes: FileNode[]; edges: GraphEdge[] } {
  const nodes: FileNode[] = new Array(nodeCount);
  const edges: GraphEdge[] = [];
  for (let i = 0; i < nodeCount; i++) {
    const domain = FIVE_DOMAINS[i % FIVE_DOMAINS.length];
    nodes[i] = {
      id: `n-${i}`,
      name: `file_${i}.md`,
      relativePath: `dir_${i % 20}/file_${i}.md`,
      folderPath: `dir_${i % 20}`,
      rootName: 'ScaleTest',
      ext: '.md',
      sizeBytes: 1024 + (i % 50) * 512,
      lastModified: 1700000000000 + i * 10,
      domainLayer: domain,
      paraStatus: 'RESOURCE',
      johnnyDecimal: null,
      suggestedJd: '',
      gtdState: 'REFERENCE',
      tags: [`t-${i % 12}`],
      wikilinks: [],
      confidence: 0.9,
      confidenceReason: 'scale fixture',
      verified: true,
      locked: false,
    };
    if (i > 0 && i % 3 === 0) {
      edges.push({
        id: `e-${i}`,
        source: `n-${i}`,
        target: `n-${i - 1}`,
        kind: 'stem',
        hard: true,
      });
    }
  }
  return { nodes, edges };
}

describe('V01.16 — Bounded Five-Layer Graph Scale & Viewport Math', () => {
  for (const count of [500, 2500, 10000, 25000]) {
    it(`maintains finite, bounded, non-overlapping 5-layer geometry at ${count.toLocaleString()} nodes`, () => {
      const { nodes, edges } = buildScaleGraph(count);
      const sim = new ForceGraphSimulation();
      const t0 = performance.now();
      sim.syncData(nodes, edges, 'FIVE_LAYERS');
      for (let step = 0; step < 8; step++) {
        sim.step();
      }
      const elapsedMs = performance.now() - t0;

      const basins = sim.getLayerBasins();
      assert.equal(basins.length, 5);

      // Verify all 5 basins are strictly pairwise non-overlapping
      for (let i = 0; i < basins.length; i++) {
        for (let j = i + 1; j < basins.length; j++) {
          const a = basins[i];
          const b = basins[j];
          const dist = Math.hypot(a.cx - b.cx, a.cy - b.cy);
          assert.ok(
            dist >= a.radius + b.radius - 0.5,
            `Layer basins ${a.layer} and ${b.layer} overlap (dist=${dist.toFixed(1)}, sumR=${(a.radius + b.radius).toFixed(1)})`
          );
        }
      }

      const basinMap = new Map(basins.map((b) => [b.layer, b]));
      const simNodes = sim.nodes;
      assert.equal(simNodes.length, count);

      for (const sn of simNodes) {
        assert.ok(Number.isFinite(sn.x) && Number.isFinite(sn.y), `Non-finite position on ${sn.id}`);
        assert.ok(
          Math.abs(sn.x) <= MAX_WORLD_EXTENT && Math.abs(sn.y) <= MAX_WORLD_EXTENT,
          `Position out of MAX_WORLD_EXTENT on ${sn.id}: (${sn.x}, ${sn.y})`
        );

        const basin = basinMap.get(sn.file.domainLayer)!;
        const distFromBasin = Math.hypot(sn.x - basin.cx, sn.y - basin.cy);
        assert.ok(
          distFromBasin <= basin.radius + 1,
          `Node ${sn.id} escaped ${basin.layer} basin (dist=${distFromBasin.toFixed(2)} > radius=${basin.radius.toFixed(2)})`
        );
      }

      // Fit camera must remain finite and well inside zoom bounds for every scale tier
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const sn of simNodes) {
        if (sn.x < minX) minX = sn.x;
        if (sn.x > maxX) maxX = sn.x;
        if (sn.y < minY) minY = sn.y;
        if (sn.y > maxY) maxY = sn.y;
      }
      const fit = computeFitCamera({ minX, minY, maxX, maxY }, 1440, 900, {
        leftInset: 348,
        rightInset: 0,
      });
      assert.ok(Number.isFinite(fit.x) && Number.isFinite(fit.y) && Number.isFinite(fit.scale));
      assert.ok(fit.scale >= MIN_ZOOM && fit.scale <= MAX_ZOOM);

      assert.ok(
        elapsedMs < 5000,
        `Layout + 8 steps for ${count} nodes took ${elapsedMs.toFixed(1)}ms (> 5000ms budget)`
      );
    });
  }

  it('keeps FREE_FORCE layout bounded and NaN-free at 10,000 nodes', () => {
    const { nodes, edges } = buildScaleGraph(10000);
    const sim = new ForceGraphSimulation();
    sim.syncData(nodes, edges, 'FREE_FORCE');
    for (let i = 0; i < 6; i++) {
      sim.step();
    }
    for (const sn of sim.nodes) {
      assert.ok(Number.isFinite(sn.x) && Number.isFinite(sn.y));
      assert.ok(Math.abs(sn.x) <= MAX_WORLD_EXTENT && Math.abs(sn.y) <= MAX_WORLD_EXTENT);
    }
  });

  it('enforces exact cursor-anchored zoom, zoom clamping, NaN recovery, and frustum culling', () => {
    // NaN / Infinity recovery
    const recovered = clampCamera({ x: Number.NaN, y: Number.POSITIVE_INFINITY, scale: -10 });
    assert.equal(recovered.x, 0);
    assert.equal(recovered.y, 0);
    assert.equal(recovered.scale, MIN_ZOOM);

    // Cursor-anchored wheel zoom invariance
    const startCam = { x: 120, y: -80, scale: 0.9 };
    const anchorScreen = { x: 640, y: 380 };
    const worldBefore = screenToWorld(anchorScreen.x, anchorScreen.y, 1280, 720, startCam);
    const zoomedIn = computeWheelZoom(startCam, anchorScreen.x, anchorScreen.y, 1280, 720, -240);
    assert.ok(zoomedIn.scale > startCam.scale && zoomedIn.scale <= MAX_ZOOM);
    const worldAfter = screenToWorld(anchorScreen.x, anchorScreen.y, 1280, 720, zoomedIn);
    assert.ok(Math.abs(worldAfter.x - worldBefore.x) < 1e-6);
    assert.ok(Math.abs(worldAfter.y - worldBefore.y) < 1e-6);

    // Extreme zoom-out clamps at MIN_ZOOM without collapsing or inverting
    let cam = startCam;
    for (let i = 0; i < 60; i++) {
      cam = computeWheelZoom(cam, 640, 360, 1280, 720, 800);
    }
    assert.equal(cam.scale, MIN_ZOOM);

    // Extreme zoom-in clamps at MAX_ZOOM
    for (let i = 0; i < 120; i++) {
      cam = computeWheelZoom(cam, 640, 360, 1280, 720, -800);
    }
    assert.equal(cam.scale, MAX_ZOOM);

    // Roundtrip screen <-> world
    const scr = worldToScreen(314.5, -271.25, 1280, 720, startCam);
    const back = screenToWorld(scr.x, scr.y, 1280, 720, startCam);
    assert.ok(Math.abs(back.x - 314.5) < 1e-6 && Math.abs(back.y - -271.25) < 1e-6);

    // Frustum culling accurately includes visible circles and rejects distant circles
    const rect = getVisibleWorldRect(startCam, 1280, 720, 40);
    assert.equal(isCircleInWorldRect(0, 0, 10, rect), true);
    assert.equal(isCircleInWorldRect(99999, 99999, 10, rect), false);

    // Dynamic 5-layer basins expand proportionally for skewed distributions
    const skewed = computeFiveLayerBasins({
      FILES_ASSETS: 8000,
      KNOWLEDGE: 50,
      TASKS_PROJECTS: 50,
      TOOLS_SYSTEMS: 50,
      ARCHIVE_BACKUP: 50,
    });
    assert.ok(skewed.FILES_ASSETS.radius > skewed.KNOWLEDGE.radius);
  });
});
