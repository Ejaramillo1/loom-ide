import { expect, it } from "vitest";
import { layoutOrbit, orbitAngles, sphereRadius } from "./orbit-layout";

const labels = [52, 93, 76, 62, 50, 84, 52].map((w) => ({ w, h: 30 }));

function onRing(o: ReturnType<typeof layoutOrbit>, p: { x: number; y: number }) {
  const t = (-o.tiltDeg * Math.PI) / 180;
  const dx = p.x - o.cx, dy = p.y - o.cy;
  const lx = dx * Math.cos(t) - dy * Math.sin(t), ly = dx * Math.sin(t) + dy * Math.cos(t);
  return (lx / o.a) ** 2 + (ly / o.b) ** 2;
}

function check(stage: { w: number; h: number }) {
  const center = { x: stage.w / 2, y: stage.h / 2 };
  const o = layoutOrbit(stage, center, stage, labels);
  expect(o.fits).toBe(true);
  expect([o.cx, o.cy]).toEqual([center.x, center.y]);
  expect(o.anchors).toHaveLength(7);
  o.anchors.forEach((p, i) => {
    expect(onRing(o, p)).toBeCloseTo(1, 6);
    expect(p.x - labels[i].w / 2).toBeGreaterThanOrEqual(0);
    expect(p.x + labels[i].w / 2).toBeLessThanOrEqual(stage.w);
    expect(p.y - 15).toBeGreaterThanOrEqual(0);
    expect(p.y + 15).toBeLessThanOrEqual(stage.h);
    for (let j = i + 1; j < 7; j++) {
      const q = o.anchors[j];
      const apart = Math.abs(p.x - q.x) * 2 >= labels[i].w + labels[j].w || Math.abs(p.y - q.y) >= 30;
      expect(apart).toBe(true);
    }
  });
  expect(o.a).toBeGreaterThan(sphereRadius(stage));
  return o;
}

it("anchors all seven shortcuts on one ring centred on the sphere at desktop, pane-open and narrow sizes", () => {
  const desktop = check({ w: 1536, h: 774 });
  expect(desktop.a).toBeCloseTo(1.65 * sphereRadius({ w: 1536, h: 774 }));
  check({ w: 1064, h: 774 });
  check({ w: 704, h: 554 });
  check({ w: 388, h: 668 });
});

it("spaces anchors evenly along the ring, starting at the top and moving clockwise", () => {
  const [first, second] = orbitAngles(300, 100, 7);
  expect(first).toBeCloseTo(Math.PI / 2);
  expect(second).toBeLessThan(first);
  const angles = orbitAngles(300, 100, 7);
  const arc = (t0: number, t1: number) => {
    let s = 0;
    for (let k = 0; k < 400; k++) {
      const u = t0 + ((t1 - t0) * k) / 400, v = t0 + ((t1 - t0) * (k + 1)) / 400;
      s += Math.hypot(300 * (Math.cos(v) - Math.cos(u)), 100 * (Math.sin(v) - Math.sin(u)));
    }
    return s;
  };
  const gaps = angles.map((t, i) => arc(t, i === 6 ? angles[0] - 2 * Math.PI : angles[i + 1]));
  expect(Math.max(...gaps) / Math.min(...gaps)).toBeLessThan(1.02);
});

it("clamps labels inside a stage too small for any ring", () => {
  const stage = { w: 200, h: 120 };
  const o = layoutOrbit(stage, { x: 100, y: 60 }, stage, labels);
  expect(o.fits).toBe(false);
  o.anchors.forEach((p, i) => {
    expect(p.x - labels[i].w / 2).toBeGreaterThanOrEqual(0);
    expect(p.x + labels[i].w / 2).toBeLessThanOrEqual(stage.w);
  });
});
