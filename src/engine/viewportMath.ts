/**
 * BRAUN // GRAPH-01 — Pure Viewport & Camera Math (V01.16)
 *
 * All coordinate conversions, cursor-anchored zooming, bounds fitting,
 * and frustum culling live here as deterministic, NaN/Infinity-safe pure functions.
 */

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 5.0;
export const DEFAULT_ZOOM = 0.85;

export interface CameraState {
  x: number;
  y: number;
  scale: number;
}

export interface WorldRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export function sanitizeFinite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function clampCamera(cam: Partial<CameraState>): CameraState {
  const scale = clampNumber(sanitizeFinite(cam.scale ?? DEFAULT_ZOOM, DEFAULT_ZOOM), MIN_ZOOM, MAX_ZOOM);
  const x = clampNumber(sanitizeFinite(cam.x ?? 0, 0), -500_000, 500_000);
  const y = clampNumber(sanitizeFinite(cam.y ?? 0, 0), -500_000, 500_000);
  return { x, y, scale };
}

export function screenToWorld(
  sx: number,
  sy: number,
  viewportWidth: number,
  viewportHeight: number,
  cam: CameraState
): { x: number; y: number } {
  const safeCam = clampCamera(cam);
  const vw = Math.max(1, sanitizeFinite(viewportWidth, 1));
  const vh = Math.max(1, sanitizeFinite(viewportHeight, 1));
  return {
    x: (sanitizeFinite(sx, vw / 2) - vw / 2) / safeCam.scale + safeCam.x,
    y: (sanitizeFinite(sy, vh / 2) - vh / 2) / safeCam.scale + safeCam.y,
  };
}

export function worldToScreen(
  wx: number,
  wy: number,
  viewportWidth: number,
  viewportHeight: number,
  cam: CameraState
): { x: number; y: number } {
  const safeCam = clampCamera(cam);
  const vw = Math.max(1, sanitizeFinite(viewportWidth, 1));
  const vh = Math.max(1, sanitizeFinite(viewportHeight, 1));
  return {
    x: (sanitizeFinite(wx, 0) - safeCam.x) * safeCam.scale + vw / 2,
    y: (sanitizeFinite(wy, 0) - safeCam.y) * safeCam.scale + vh / 2,
  };
}

/**
 * Computes a new camera state after zooming around screen point `(sx, sy)`
 * such that the world point directly beneath the cursor stays anchored.
 */
export function computeWheelZoom(
  cam: CameraState,
  sx: number,
  sy: number,
  viewportWidth: number,
  viewportHeight: number,
  deltaY: number
): CameraState {
  const safeCam = clampCamera(cam);
  const vw = Math.max(1, sanitizeFinite(viewportWidth, 1));
  const vh = Math.max(1, sanitizeFinite(viewportHeight, 1));
  const clampedDelta = clampNumber(sanitizeFinite(deltaY, 0), -400, 400);
  const factor = Math.exp(-clampedDelta * 0.0014);
  const nextScale = clampNumber(safeCam.scale * factor, MIN_ZOOM, MAX_ZOOM);

  const worldBefore = screenToWorld(sx, sy, vw, vh, safeCam);
  const nextX = worldBefore.x - (sanitizeFinite(sx, vw / 2) - vw / 2) / nextScale;
  const nextY = worldBefore.y - (sanitizeFinite(sy, vh / 2) - vh / 2) / nextScale;

  return clampCamera({ x: nextX, y: nextY, scale: nextScale });
}

/**
 * Computes a camera that centers and fits the given world bounding box inside
 * the unobstructed canvas area (accounting for left/right inspector drawers).
 */
export function computeFitCamera(
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width?: number; height?: number },
  viewportWidth: number,
  viewportHeight: number,
  options?: {
    leftInset?: number;
    rightInset?: number;
    topInset?: number;
    bottomInset?: number;
    paddingPx?: number;
    maxFitScale?: number;
  }
): CameraState {
  const vw = Math.max(120, sanitizeFinite(viewportWidth, 1280));
  const vh = Math.max(120, sanitizeFinite(viewportHeight, 800));
  const leftInset = Math.max(0, sanitizeFinite(options?.leftInset ?? 0, 0));
  const rightInset = Math.max(0, sanitizeFinite(options?.rightInset ?? 0, 0));
  const topInset = Math.max(0, sanitizeFinite(options?.topInset ?? 0, 0));
  const bottomInset = Math.max(0, sanitizeFinite(options?.bottomInset ?? 0, 0));
  const paddingPx = Math.max(16, sanitizeFinite(options?.paddingPx ?? 56, 56));
  const maxFitScale = clampNumber(options?.maxFitScale ?? 1.4, MIN_ZOOM, MAX_ZOOM);

  const minX = sanitizeFinite(bounds.minX, -400);
  const maxX = sanitizeFinite(bounds.maxX, 400);
  const minY = sanitizeFinite(bounds.minY, -300);
  const maxY = sanitizeFinite(bounds.maxY, 300);

  const worldW = Math.max(120, maxX - minX);
  const worldH = Math.max(120, maxY - minY);

  const availW = Math.max(140, vw - leftInset - rightInset - paddingPx * 2);
  const availH = Math.max(140, vh - topInset - bottomInset - paddingPx * 2);

  const scale = clampNumber(Math.min(availW / worldW, availH / worldH, maxFitScale), MIN_ZOOM, MAX_ZOOM);

  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const offsetX = ((rightInset - leftInset) * 0.5) / scale;
  const offsetY = ((bottomInset - topInset) * 0.5) / scale;

  return clampCamera({
    x: cx + offsetX,
    y: cy + offsetY,
    scale,
  });
}

/**
 * Returns the world-space visible rectangle expanded by `marginWorldPx` for frustum culling.
 */
export function getVisibleWorldRect(
  cam: CameraState,
  viewportWidth: number,
  viewportHeight: number,
  marginWorld = 120
): WorldRect {
  const safeCam = clampCamera(cam);
  const vw = Math.max(1, sanitizeFinite(viewportWidth, 1));
  const vh = Math.max(1, sanitizeFinite(viewportHeight, 1));
  const halfW = (vw / 2) / safeCam.scale + Math.max(0, sanitizeFinite(marginWorld, 0));
  const halfH = (vh / 2) / safeCam.scale + Math.max(0, sanitizeFinite(marginWorld, 0));
  return {
    minX: safeCam.x - halfW,
    maxX: safeCam.x + halfW,
    minY: safeCam.y - halfH,
    maxY: safeCam.y + halfH,
  };
}

export function isCircleInWorldRect(x: number, y: number, radius: number, rect: WorldRect): boolean {
  return (
    x + radius >= rect.minX &&
    x - radius <= rect.maxX &&
    y + radius >= rect.minY &&
    y - radius <= rect.maxY
  );
}

export function isSegmentIntersectingRect(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  rect: WorldRect
): boolean {
  const segMinX = x1 < x2 ? x1 : x2;
  const segMaxX = x1 > x2 ? x1 : x2;
  const segMinY = y1 < y2 ? y1 : y2;
  const segMaxY = y1 > y2 ? y1 : y2;
  return !(
    segMaxX < rect.minX ||
    segMinX > rect.maxX ||
    segMaxY < rect.minY ||
    segMinY > rect.maxY
  );
}
