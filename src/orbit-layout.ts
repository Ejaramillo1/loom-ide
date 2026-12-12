// Overview orbit: one tilted ring around the sphere, with every shortcut
// anchored on that ring. Pure geometry so it can be tested without a DOM.

export interface Size { w: number; h: number }
export interface Point { x: number; y: number }
export interface OrbitLayout {
  cx: number;
  cy: number;
  a: number;
  b: number;
  tiltDeg: number;
  anchors: Point[];
  /** False when no ring size avoided every collision; anchors were clamped. */
  fits: boolean;
}

export const ORBIT_TILT_DEG = -12;
// The sphere radius bench.ts renders: 0.3 × the shorter side of the frame.
export const sphereRadius = (frame: Size) => 0.3 * Math.min(frame.w, frame.h);
// Saturn-like ring proportions relative to the sphere radius.
const RING_A = 1.65;
const RING_B = 0.58;
const MARGIN = 8;
const GAP = 10;

function ellipsePoint(cx: number, cy: number, a: number, b: number, t: number, tilt: number): Point {
  const lx = a * Math.cos(t);
  const ly = -b * Math.sin(t);
  return { x: cx + lx * Math.cos(tilt) - ly * Math.sin(tilt), y: cy + lx * Math.sin(tilt) + ly * Math.cos(tilt) };
}

/// Parametric angles for `count` points evenly spaced by arc length, starting
/// at the top of the ring and running clockwise on screen.
export function orbitAngles(a: number, b: number, count: number): number[] {
  const steps = 720;
  const cumulative = [0];
  const at = (i: number) => Math.PI / 2 - (2 * Math.PI * i) / steps;
  for (let i = 1; i <= steps; i++) {
    const t0 = at(i - 1), t1 = at(i);
    cumulative.push(cumulative[i - 1] + Math.hypot(a * (Math.cos(t1) - Math.cos(t0)), b * (Math.sin(t1) - Math.sin(t0))));
  }
  const total = cumulative[steps];
  const angles: number[] = [];
  let i = 0;
  for (let k = 0; k < count; k++) {
    const target = (total * k) / count;
    while (i < steps && cumulative[i + 1] < target) i++;
    const span = cumulative[i + 1] - cumulative[i] || 1;
    angles.push(at(i) - ((target - cumulative[i]) / span) * (2 * Math.PI / steps));
  }
  return angles;
}

function place(center: Point, a: number, b: number, labels: Size[]): Point[] {
  const tilt = (ORBIT_TILT_DEG * Math.PI) / 180;
  return orbitAngles(a, b, labels.length).map((t) => ellipsePoint(center.x, center.y, a, b, t, tilt));
}

function inside(stage: Size, p: Point, s: Size) {
  return p.x - s.w / 2 >= MARGIN && p.y - s.h / 2 >= MARGIN && p.x + s.w / 2 <= stage.w - MARGIN && p.y + s.h / 2 <= stage.h - MARGIN;
}

function collides(points: Point[], labels: Size[]) {
  for (let i = 0; i < points.length; i++) {
    for (let j = i + 1; j < points.length; j++) {
      if (Math.abs(points[i].x - points[j].x) * 2 < labels[i].w + labels[j].w + 2 * GAP
        && Math.abs(points[i].y - points[j].y) * 2 < labels[i].h + labels[j].h + 2 * GAP) return true;
    }
  }
  return false;
}

/// Fit the ring to the stage: keep the sphere-relative proportions when they
/// fit, otherwise shrink the ring's width and open it vertically until every
/// label is inside the stage and clear of its neighbours.
export function layoutOrbit(stage: Size, center: Point, frame: Size, labels: Size[]): OrbitLayout {
  const r = Math.max(1, sphereRadius(frame));
  const a0 = RING_A * r;
  const b0 = RING_B * r;
  const result = (a: number, b: number, anchors: Point[], fits: boolean): OrbitLayout =>
    ({ cx: center.x, cy: center.y, a, b, tiltDeg: ORBIT_TILT_DEG, anchors, fits });
  for (let bi = 0; bi <= 24; bi++) {
    for (let ai = 0; ai <= 24; ai++) {
      const a = a0 * (1 - ai * 0.03);
      const b = Math.min(a, b0 + (a0 - b0) * (bi / 24) * 1.2);
      const anchors = place(center, a, b, labels);
      if (anchors.every((p, i) => inside(stage, p, labels[i])) && !collides(anchors, labels)) return result(a, b, anchors, true);
    }
  }
  // Nothing fit (a very small stage): keep the proportions and clamp labels in.
  const a = Math.max(r, Math.min(a0, stage.w / 2 - MARGIN));
  const b = Math.min(a, b0);
  const anchors = place(center, a, b, labels).map((p, i) => ({
    x: Math.min(Math.max(p.x, MARGIN + labels[i].w / 2), stage.w - MARGIN - labels[i].w / 2),
    y: Math.min(Math.max(p.y, MARGIN + labels[i].h / 2), stage.h - MARGIN - labels[i].h / 2),
  }));
  return result(a, b, anchors, false);
}
