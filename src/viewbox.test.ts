import { describe, expect, it } from "vitest";
import { MAX_SCALE, MIN_READABLE_SCALE, clampPan, fitView, zoomAt } from "./viewbox";

describe("viewbox pan/zoom", () => {
  it("never zooms below the readable scale or above the max", () => {
    let v = { x: 0, y: 0, scale: 1 };
    for (let i = 0; i < 20; i++) v = zoomAt(v, 0.5, 100, 100);
    expect(v.scale).toBe(MIN_READABLE_SCALE);
    for (let i = 0; i < 20; i++) v = zoomAt(v, 2, 100, 100);
    expect(v.scale).toBe(MAX_SCALE);
  });

  it("keeps the content point under the cursor fixed", () => {
    const v = { x: 40, y: 10, scale: 1 };
    const z = zoomAt(v, 1.5, 200, 120);
    expect(z.x + 200 / z.scale).toBeCloseTo(v.x + 200 / v.scale);
    expect(z.y + 120 / z.scale).toBeCloseTo(v.y + 120 / v.scale);
  });

  it("fits large content only down to the readable scale; small content is not enlarged", () => {
    expect(fitView({ w: 400, h: 300 }, { w: 4000, h: 300 }).scale).toBe(MIN_READABLE_SCALE);
    expect(fitView({ w: 1000, h: 600 }, { w: 300, h: 100 }).scale).toBe(1);
  });

  it("keeps a margin of content on screen when panning far away", () => {
    const p = clampPan({ x: 99999, y: -99999, scale: 1 }, { w: 400, h: 300 }, { w: 800, h: 200 });
    expect(p.x).toBe(800 - 48);
    expect(p.y).toBe(48 - 300);
  });
});
