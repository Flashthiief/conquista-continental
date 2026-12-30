import { readFileSync } from "fs";
import { join } from "path";
import { UnitType } from "../../packages/engine-api/src/game/GameTypes";
import { selectionRangeSpecs } from "../../src/client/controllers/SpecialUnitCommands";
import { FOG_DARKEN_ALPHA } from "../../src/client/render/gl/passes/FogPass";
import {
  clientVisionRadius,
  territoryVisionRadius,
  VisionTracker,
} from "../../src/client/render/gl/passes/VisionState";
import type { UnitState } from "../../src/client/render/types";
import {
  UT_DESTROYER,
  UT_DRONE,
  UT_NAVAL_MINE,
  UT_SATELLITE,
  UT_SUBMARINE,
  UT_WARSHIP,
} from "../../src/client/render/types";

/**
 * Slice A (2026-12-30): (2) fog more open/legible — territory
 * halo, scaled unit bubbles, light darkening, drone/satellite in
 * the bottom build bar; (7) enemy sub visible inside destroyer
 * sonar, hidden when it leaves; (8) selected-unit radius rings
 * show the real sonar/AA/torpedo/missile radius per type.
 */

const W = 2000;
const H = 1000;

function fakeUnit(
  id: number,
  unitType: string,
  ownerID: number,
  x: number,
  y: number,
  extra: Partial<UnitState> = {},
): UnitState {
  return {
    id,
    unitType,
    ownerID,
    lastOwnerID: null,
    pos: y * W + x,
    lastPos: y * W + x,
    isActive: true,
    reachedTarget: false,
    retreating: false,
    targetable: true,
    waitTicks: 0,
    markedForDeletion: false,
    health: 100,
    underConstruction: false,
    targetUnitId: null,
    targetTile: null,
    troops: 0,
    missileTimerQueue: [],
    lastDeparture: 0,
    level: 1,
    veterancy: 0,
    hasTrainStation: false,
    trainType: null,
    ...extra,
  } as UnitState;
}

function tracker(): VisionTracker {
  const t = new VisionTracker(W, H, {
    sonarRange: 95,
    destroyerAaRange: 40,
    samRange: (level) => 150 - 480 / (level + 5),
  });
  t.setEnabled(true);
  t.setLocalPlayer(1);
  t.setFriendlyOwners(new Set([1, 2]));
  t.setTileOwnerLookup(() => 0);
  return t;
}

describe("slice A item 2: open fog", () => {
  it("territory halo radius scales with the map, clamped", () => {
    expect(territoryVisionRadius(2000, 1000)).toBe(380);
    expect(territoryVisionRadius(400, 400)).toBe(280); // floor
    expect(territoryVisionRadius(10000, 5000)).toBe(560); // cap
  });

  it("neighbours visible through the halo, far side dark", () => {
    const t = tracker();
    // Own territory: a block around (200, 500).
    t.setTileOwnerLookup((pos) => {
      const x = pos % W;
      const y = (pos - x) / W;
      return x >= 150 && x <= 250 && y >= 450 && y <= 550 ? 1 : 0;
    });
    const neighbour = fakeUnit(11, UT_WARSHIP, 3, 500, 500); // 250 past border
    const farSide = fakeUnit(12, UT_WARSHIP, 3, 1800, 500);
    t.update(
      new Map([
        [11, neighbour],
        [12, farSide],
      ]),
      10,
    );
    expect(t.haloRadius).toBe(380);
    expect(t.isUnitVisible(neighbour)).toBe(true);
    expect(t.isUnitVisible(farSide)).toBe(false);
    // Gradient: vision value fades with distance from territory.
    const cell = (x: number, y: number) =>
      t.visionGrid[Math.floor(y / 4) * t.gridW + Math.floor(x / 4)]!;
    expect(cell(260, 500)).toBeGreaterThan(cell(500, 500));
    expect(cell(500, 500)).toBeGreaterThan(0);
    expect(cell(1800, 500)).toBe(0);
  });

  it("halo never reveals a submarine (stealth stays stealth)", () => {
    const t = tracker();
    t.setTileOwnerLookup((pos) => {
      const x = pos % W;
      const y = (pos - x) / W;
      return x >= 150 && x <= 250 && y >= 450 && y <= 550 ? 1 : 0;
    });
    const sub = fakeUnit(11, UT_SUBMARINE, 3, 300, 500);
    const mine = fakeUnit(12, UT_NAVAL_MINE, 3, 300, 520);
    t.update(
      new Map([
        [11, sub],
        [12, mine],
      ]),
      10,
    );
    expect(t.isUnitVisible(sub)).toBe(false);
    expect(t.isUnitVisible(mine)).toBe(false);
  });

  it("unit bubbles scaled up; drone less; satellite real", () => {
    expect(clientVisionRadius(UT_WARSHIP, 1)).toBe(96); // 40 * 2.4
    expect(clientVisionRadius(UT_DESTROYER, 1)).toBe(132); // 55 * 2.4
    expect(clientVisionRadius(UT_DRONE, 1)).toBe(112); // 70 * 1.6
    expect(clientVisionRadius(UT_DRONE, 5)).toBe(144); // 90 * 1.6
    expect(clientVisionRadius(UT_SATELLITE, 1)).toBe(140);
    expect(clientVisionRadius(UT_SATELLITE, 5)).toBe(220);
    expect(clientVisionRadius(UT_NAVAL_MINE, 1)).toBe(0);
  });

  it("darkening is light", () => {
    expect(FOG_DARKEN_ALPHA).toBeLessThanOrEqual(0.35);
    expect(FOG_DARKEN_ALPHA).toBeGreaterThan(0.2);
  });

  it("drone and satellite are in the bottom build bar, row wraps", () => {
    const src = readFileSync(
      join(__dirname, "../../src/client/hud/layers/BuildMenu.ts"),
      "utf8",
    );
    expect(src).toContain("unitType: UnitType.Drone");
    expect(src).toContain("unitType: UnitType.Satellite");
    // No horizontal-scroll row hiding them off-screen.
    expect(src).toContain("flex-wrap: wrap");
    expect(src).not.toContain("flex-wrap: nowrap");
  });
});

describe("slice A item 7: submarine in destroyer sonar", () => {
  it("visible inside sonar, hidden again when it leaves", () => {
    const t = tracker();
    const destroyer = fakeUnit(10, UT_DESTROYER, 1, 1000, 500);
    const subIn = fakeUnit(11, UT_SUBMARINE, 3, 1090, 500); // 90 < 95
    t.update(
      new Map([
        [10, destroyer],
        [11, subIn],
      ]),
      100,
    );
    expect(t.sonarCovers(subIn)).toBe(true);
    expect(t.isUnitVisible(subIn)).toBe(true);
    // Fog is cleared over the sonar disc, so the sprite is not
    // drawn under dark fog.
    const cell = t.visionGrid[125 * t.gridW + 272]!; // ~(1090, 500)
    expect(cell).toBe(255);

    const subOut = fakeUnit(11, UT_SUBMARINE, 3, 1200, 500); // 200 > 95
    t.update(
      new Map([
        [10, destroyer],
        [11, subOut],
      ]),
      102,
    );
    expect(t.sonarCovers(subOut)).toBe(false);
    expect(t.isUnitVisible(subOut)).toBe(false);
  });

  it("a warship bubble or the halo does not reveal a sub; a drone does", () => {
    const t = tracker();
    const warship = fakeUnit(10, UT_WARSHIP, 1, 1000, 500);
    const sub = fakeUnit(11, UT_SUBMARINE, 3, 1050, 500);
    t.update(
      new Map([
        [10, warship],
        [11, sub],
      ]),
      100,
    );
    expect(t.isUnitVisible(sub)).toBe(false);

    const drone = fakeUnit(12, UT_DRONE, 1, 1050, 460);
    t.update(
      new Map([
        [10, warship],
        [11, sub],
        [12, drone],
      ]),
      102,
    );
    expect(t.isUnitVisible(sub)).toBe(true);
  });
});

describe("slice A item 8: selection radius rings", () => {
  const config = {
    destroyerSonarRange: () => 95,
    destroyerTorpedoRange: () => 75,
    destroyerAaRange: () => 40,
    submarineTorpedoRange: () => 75,
    samRange: (level: number) => 150 - 480 / (level + 5),
    carrierPlaneRange: () => 220,
    fighterPatrolRange: () => 120,
    bomberRange: () => 175,
  };

  it("destroyer: sonar + torpedo + AA, missile only while aiming", () => {
    expect(
      selectionRangeSpecs(UnitType.Destroyer, config).map(
        (s) => `${s.kind}:${s.radius}`,
      ),
    ).toEqual(["sonar:95", "torpedo:75", "aa:40"]);
    expect(
      selectionRangeSpecs(UnitType.Destroyer, config, {
        destroyerNukeAim: true,
      }).map((s) => `${s.kind}:${s.radius}`),
    ).toEqual(["missile:200", "sonar:95", "torpedo:75", "aa:40"]);
  });

  it("submarine torpedo, SAM missile by level", () => {
    expect(selectionRangeSpecs(UnitType.Submarine, config)).toEqual([
      expect.objectContaining({ kind: "torpedo", radius: 75 }),
    ]);
    expect(
      selectionRangeSpecs(UnitType.SAMLauncher, config, { level: 1 })[0]!
        .radius,
    ).toBeCloseTo(70);
    expect(
      selectionRangeSpecs(UnitType.SAMLauncher, config, { level: 5 })[0]!
        .radius,
    ).toBeCloseTo(102);
  });

  it("carrier/fighter/bomber/drone radii; warship none", () => {
    expect(
      selectionRangeSpecs(UnitType.AircraftCarrier, config)[0]!.radius,
    ).toBe(220);
    expect(selectionRangeSpecs(UnitType.Fighter, config)[0]!.radius).toBe(120);
    expect(selectionRangeSpecs(UnitType.Bomber, config)[0]!.radius).toBe(175);
    expect(
      selectionRangeSpecs(UnitType.Drone, config, {
        droneVisionRadius: clientVisionRadius(UT_DRONE, 1),
      })[0]!,
    ).toEqual(expect.objectContaining({ kind: "vision", radius: 112 }));
    expect(selectionRangeSpecs(UnitType.Warship, config)).toEqual([]);
  });
});
