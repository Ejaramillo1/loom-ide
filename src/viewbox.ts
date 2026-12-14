// Hand-written viewBox pan/zoom for SVG graphs. Zoom never goes below a
// readable scale: Canvas zoom was removed (e58ce07) because shrunken text
// became unreadable, so instead of zooming further out the user pans.

export interface PanZoom { x: number; y: number; scale: number }

/** 12px labels stay at least ~10px on screen. */
export const MIN_READABLE_SCALE = 0.85;
export const MAX_SCALE = 2.5;

export const clampScale = (s: number) => Math.min(MAX_SCALE, Math.max(MIN_READABLE_SCALE, s));

/** Keep at least a margin of content in view so the graph can't be lost off-screen. */
export function clampPan(v: PanZoom, view: { w: number; h: number }, content: { w: number; h: number }, margin = 48): PanZoom {
  const vw = view.w / v.scale, vh = view.h / v.scale;
  const clamp = (n: number, lo: number, hi: number) => Math.min(Math.max(n, lo), Math.max(lo, hi));
  return { scale: v.scale, x: clamp(v.x, margin - vw, content.w - margin), y: clamp(v.y, margin - vh, content.h - margin) };
}

/** Zoom by `factor` keeping the content point under screen point (px, py) fixed. */
export function zoomAt(v: PanZoom, factor: number, px: number, py: number): PanZoom {
  const scale = clampScale(v.scale * factor);
  return { scale, x: v.x + px / v.scale - px / scale, y: v.y + py / v.scale - py / scale };
}

export const panBy = (v: PanZoom, dx: number, dy: number): PanZoom => ({ ...v, x: v.x - dx / v.scale, y: v.y - dy / v.scale });

/** Fit content into the view, never shrinking past the readable scale. */
export function fitView(view: { w: number; h: number }, content: { w: number; h: number }): PanZoom {
  const scale = clampScale(Math.min(1, view.w / Math.max(content.w, 1), view.h / Math.max(content.h, 1)));
  return { scale, x: 0, y: 0 };
}

/** Centre a content rectangle at the current scale. */
export function centreOn(v: PanZoom, view: { w: number; h: number }, r: { x: number; y: number; w: number; h: number }): PanZoom {
  return { scale: v.scale, x: r.x + r.w / 2 - view.w / v.scale / 2, y: r.y + r.h / 2 - view.h / v.scale / 2 };
}

export const viewBoxOf = (v: PanZoom, view: { w: number; h: number }) =>
  `${v.x} ${v.y} ${view.w / v.scale} ${view.h / v.scale}`;

/** Drag threshold shared with Canvas: below 4px a press is a click. */
export const DRAG_THRESHOLD = 4;
