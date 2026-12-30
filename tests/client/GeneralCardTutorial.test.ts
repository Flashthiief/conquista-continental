import { describe, expect, it } from "vitest";
import { GeneralCard } from "../../src/client/hud/layers/GeneralCard";

// First-match regression: the general card used to sit fixed over the
// tutorial panel (bottom-left, higher z), so Skip/close were unreachable.
// The card now lifts itself directly above the tutorial while it is up.
describe("GeneralCard lift above tutorial", () => {
  it("rests at the bottom when no tutorial is showing", () => {
    expect(GeneralCard.liftAboveTutorial(null, 900)).toBe(0);
  });

  it("sits 12px above the tutorial panel's top edge", () => {
    // Tutorial occupying the bottom 160px of a 900px viewport.
    expect(GeneralCard.liftAboveTutorial(740, 900)).toBe(172);
  });

  it("never goes negative on a short viewport", () => {
    expect(GeneralCard.liftAboveTutorial(950, 900)).toBe(0);
  });
});
