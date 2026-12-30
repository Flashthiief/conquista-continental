import {
  CAMOUFLAGED_SUBMARINE_OPACITY,
  friendlySonarPositions,
  isOwnSubmarineCamouflaged,
  isStealthHidden,
} from "../../src/client/render/gl/passes/StealthVisibility";
import type { UnitState } from "../../src/client/render/types";

/**
 * Stealth visibility (fatia 6): an enemy submarine/mine is hidden
 * unless a friendly destroyer's sonar covers it or it fired recently.
 */

const MAP_W = 1000;
const SONAR = 75;

function unit(partial: Partial<UnitState>): UnitState {
  return {
    id: 1,
    unitType: "Submarine",
    ownerID: 2,
    lastOwnerID: null,
    pos: 500 * MAP_W + 500,
    lastPos: 500 * MAP_W + 500,
    isActive: true,
    reachedTarget: false,
    retreating: false,
    targetable: true,
    waitTicks: 0,
    markedForDeletion: false,
    health: 500,
    underConstruction: false,
    targetUnitId: null,
    targetTile: null,
    troops: 0,
    missileTimerQueue: [],
    lastDeparture: 0,
    level: 1,
    veterancy: 0,
    lastCombatTick: -10000,
    hasTrainStation: false,
    trainType: null,
    loaded: null,
    constructionStartTick: null,
    samUpgradeStartTick: null,
    samUpgradeStartRange: null,
    samUpgradeTargetLevel: null,
    samUpgradeDuration: null,
    ...partial,
  };
}

describe("stealth visibility", () => {
  const me = 1;
  const friendly = new Set<number>([3]);

  test("enemy submarine hidden without sonar, revealed by destroyer", () => {
    const sub = unit({});
    expect(isStealthHidden(sub, [], SONAR, me, friendly, MAP_W, 1000)).toBe(
      true,
    );
    // Destroyer 50 tiles away: inside sonar range.
    expect(
      isStealthHidden(
        sub,
        [{ x: 550, y: 500 }],
        SONAR,
        me,
        friendly,
        MAP_W,
        1000,
      ),
    ).toBe(false);
    // Destroyer 100 tiles away: outside sonar range.
    expect(
      isStealthHidden(
        sub,
        [{ x: 600, y: 500 }],
        SONAR,
        me,
        friendly,
        MAP_W,
        1000,
      ),
    ).toBe(true);
  });

  test("own and allied stealth units always visible; mine is stealth too", () => {
    expect(
      isStealthHidden(
        unit({ ownerID: me }),
        [],
        SONAR,
        me,
        friendly,
        MAP_W,
        1000,
      ),
    ).toBe(false);
    expect(
      isStealthHidden(
        unit({ ownerID: 3, unitType: "Naval Mine" }),
        [],
        SONAR,
        me,
        friendly,
        MAP_W,
        1000,
      ),
    ).toBe(false);
    expect(
      isStealthHidden(
        unit({ unitType: "Naval Mine" }),
        [],
        SONAR,
        me,
        friendly,
        MAP_W,
        1000,
      ),
    ).toBe(true);
  });

  test("recently fired submarine is revealed; spectator sees all", () => {
    const sub = unit({ lastCombatTick: 950 });
    expect(isStealthHidden(sub, [], SONAR, me, friendly, MAP_W, 1000)).toBe(
      false,
    );
    expect(isStealthHidden(sub, [], SONAR, me, friendly, MAP_W, 1200)).toBe(
      true,
    );
    expect(isStealthHidden(unit({}), [], SONAR, 0, friendly, MAP_W, 1000)).toBe(
      false,
    );
  });

  test("own/allied camouflaged submarine renders slightly transparent", () => {
    // Slight only: owner still sees it clearly (Matheus, 2026-12-29).
    expect(CAMOUFLAGED_SUBMARINE_OPACITY).toBeGreaterThanOrEqual(0.65);
    expect(CAMOUFLAGED_SUBMARINE_OPACITY).toBeLessThanOrEqual(0.75);
    // Own, never fired: camouflaged.
    expect(
      isOwnSubmarineCamouflaged(unit({ ownerID: me }), me, friendly, 1000),
    ).toBe(true);
    // Allied: camouflaged too.
    expect(
      isOwnSubmarineCamouflaged(unit({ ownerID: 3 }), me, friendly, 1000),
    ).toBe(true);
    // Own, fired 50 ticks ago: revealed window, full opacity.
    expect(
      isOwnSubmarineCamouflaged(
        unit({ ownerID: me, lastCombatTick: 950 }),
        me,
        friendly,
        1000,
      ),
    ).toBe(false);
    // Reveal window over: back to slightly transparent.
    expect(
      isOwnSubmarineCamouflaged(
        unit({ ownerID: me, lastCombatTick: 950 }),
        me,
        friendly,
        1200,
      ),
    ).toBe(true);
    // Enemy and spectator: never dimmed by this rule.
    expect(isOwnSubmarineCamouflaged(unit({}), me, friendly, 1000)).toBe(false);
    expect(
      isOwnSubmarineCamouflaged(unit({ ownerID: me }), 0, friendly, 1000),
    ).toBe(false);
    // Mine is not dimmed (submarine only).
    expect(
      isOwnSubmarineCamouflaged(
        unit({ ownerID: me, unitType: "Naval Mine" }),
        me,
        friendly,
        1000,
      ),
    ).toBe(false);
  });

  test("sonar positions only from own/allied destroyers", () => {
    const units = new Map<number, UnitState>([
      [1, unit({ id: 1, unitType: "Destroyer", ownerID: me })],
      [2, unit({ id: 2, unitType: "Destroyer", ownerID: 3 })],
      [3, unit({ id: 3, unitType: "Destroyer", ownerID: 2 })],
      [4, unit({ id: 4, unitType: "Warship", ownerID: me })],
    ]);
    expect(friendlySonarPositions(units, me, friendly, MAP_W)).toHaveLength(2);
  });
});
