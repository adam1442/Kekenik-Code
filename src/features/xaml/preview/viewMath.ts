/** Pure geometry of the design surface (zoom/pan helpers shared by the canvas, the breadcrumb and the tests). */
export const MARGIN = 12;
export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 16;
export const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Largest zoom ≤ 1 at which the whole picture (CSS px `baseW × baseH` at zoom 1) fits the stage. */
export function fitZoom(boxW: number, boxH: number, baseW: number, baseH: number): number {
  return baseW && boxW ? Math.min(1, (boxW - MARGIN * 2) / baseW, (boxH - MARGIN * 2) / baseH) : 1;
}

export interface Rect { x: number; y: number; w: number; h: number }

/**
 * Zoom + pan that centres an element (DIP rectangle) in the stage, filling at most 80 % of it.
 * `cssPerDip1` = CSS pixels per DIP at zoom 1 (`image.scale / devicePixelRatio`).
 */
export function zoomToRect(el: Rect, cssPerDip1: number, box: { w: number; h: number }, maxZoom = MAX_ZOOM): { zoom: number; panX: number; panY: number } {
  const w = Math.max(1, el.w);
  const h = Math.max(1, el.h);
  const k = Math.min((box.w * 0.8) / w, (box.h * 0.8) / h);
  const zoom = clamp(k / cssPerDip1, MIN_ZOOM, maxZoom);
  const kk = cssPerDip1 * zoom;
  return { zoom, panX: box.w / 2 - (el.x + el.w / 2) * kk, panY: box.h / 2 - (el.y + el.h / 2) * kk };
}

/** Stage sizes registered by mounted canvases (so non-canvas UI can compute zoom-to-element). */
export const stageSizes = new Map<string, { w: number; h: number }>();

export function stepZoom(z: number, dir: 1 | -1): number {
  return clamp(dir > 0 ? z * 1.25 : z / 1.25, MIN_ZOOM, MAX_ZOOM);
}

export interface PictureMeta { pixelWidth: number; pixelHeight: number; scale: number; layoutWidth?: number; layoutHeight?: number; cssScale?: number }

/** CSS size of the picture at 100 % zoom, independent of how many pixels it was rendered with. */
export function baseSize(image: PictureMeta | null | undefined): { w: number; h: number; cssPerDip: number } {
  if (!image) return { w: 0, h: 0, cssPerDip: 1 };
  const cssPerDip = image.cssScale ?? image.scale;
  const k = cssPerDip / image.scale;
  return { w: image.pixelWidth * k, h: image.pixelHeight * k, cssPerDip };
}

export interface ViewState { zoomMode: 'fit' | '100' | '200' | 'custom'; zoom: number; panX: number; panY: number }

/** Where the picture is on the stage: effective zoom (also in Fit mode) and top-left corner. */
export function viewGeometry(box: { w: number; h: number }, base: { w: number; h: number }, v: ViewState): { x: number; y: number; z: number; w: number; h: number } {
  const z = v.zoomMode === 'fit' ? Math.max(MIN_ZOOM, fitZoom(box.w, box.h, base.w, base.h)) : v.zoomMode === '100' ? 1 : v.zoomMode === '200' ? 2 : v.zoom;
  const w = base.w * z;
  const h = base.h * z;
  const place = (pan: number, boxLen: number, len: number): number => (len + MARGIN * 2 <= boxLen || v.zoomMode === 'fit' ? (boxLen - len) / 2 : clamp(pan, boxLen - len - MARGIN, MARGIN));
  return { x: place(v.panX, box.w, w), y: place(v.panY, box.h, h), z, w, h };
}

/** Pan that keeps the stage centre where it is when the zoom changes from `g.z` to `zoom`. */
export function zoomAroundCentre(g: { x: number; y: number; z: number }, box: { w: number; h: number }, zoom: number): { panX: number; panY: number } {
  const cx = box.w / 2;
  const cy = box.h / 2;
  return { panX: cx - ((cx - g.x) / g.z) * zoom, panY: cy - ((cy - g.y) / g.z) * zoom };
}

/** Size of the exported PNG when the picture holds extra pixels for a scaled screen; null = export it as it is. */
export function exportSize(image: PictureMeta): { width: number; height: number } | null {
  const k = (image.cssScale ?? image.scale) / image.scale;
  if (!(k < 0.999)) return null;
  const side = (layout: number | undefined, pixels: number): number => Math.max(1, Math.ceil((layout ? layout * (image.cssScale ?? 1) : pixels * k) - 1e-6));
  return { width: side(image.layoutWidth, image.pixelWidth), height: side(image.layoutHeight, image.pixelHeight) };
}
