import { describe, expect, it } from "vitest";
import { activeIntentHeading, intentRelation } from "./intent-relation";

describe("intentRelation", () => {
  const known = ["a", "b"];

  it("matches only when the work's goal ID is the active intent ID", () => {
    expect(intentRelation({ intent_id: "a" }, "a", known)).toBe("matched");
    expect(intentRelation({ intent_id: "a" }, "b", known)).toBe("different");
  });

  it("keeps missing, unlinked and unselected states distinct", () => {
    expect(intentRelation({ intent_id: "gone" }, "gone", known)).toBe("goal-missing");
    expect(intentRelation({ intent_id: null }, "a", known)).toBe("unlinked");
    expect(intentRelation({}, null, known)).toBe("unlinked");
    expect(intentRelation(null, "a", known)).toBe("no-work");
  });

  it("labels the active intent whenever it is not the work's own goal", () => {
    expect(activeIntentHeading("matched")).toBe("");
    for (const relation of ["different", "goal-missing", "unlinked", "no-work"] as const) {
      expect(activeIntentHeading(relation)).toMatch(/^Active intent/);
    }
  });
});
