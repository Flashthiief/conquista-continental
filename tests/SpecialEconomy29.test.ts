import {
  airfieldUpgradeCost,
  CARRIER_PLANE_COST,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { setup } from "./util/Setup";

/**
 * Specials economy (Matheus 2026-12-29): specials expensive like
 * real life, real-world proportions compressed to game scale,
 * economy first with the originals, MIRV/nuclear the ceiling.
 * Carrier 10M: dearest hull, not endgame.
 */
describe("specials price table (29/12)", () => {
  test("first prices follow real-world proportions, MIRV on top", async () => {
    const g = await setup("big_plains", {}, [
      new PlayerInfo("alice", PlayerType.Human, null, "alice"),
    ]);
    const a = g.player("alice");
    const cost = (t: UnitType, extra = 0) => g.unitInfo(t).cost(g, a, extra);
    // Originals stay the cheap early game.
    expect(cost(UnitType.City)).toBe(125_000n);
    expect(cost(UnitType.Port)).toBe(150_000n); // slight rise only
    expect(cost(UnitType.Warship)).toBe(250_000n);
    expect(cost(UnitType.MissileSilo)).toBe(1_000_000n);
    expect(cost(UnitType.SAMLauncher)).toBe(1_500_000n);
    // Specials, real-world order: mine < carrier plane < fighter
    // < destroyer < submarine < bomber < carrier < MIRV.
    expect(cost(UnitType.NavalMine)).toBe(75_000n);
    expect(BigInt(CARRIER_PLANE_COST)).toBe(500_000n);
    expect(cost(UnitType.Fighter)).toBe(600_000n);
    expect(cost(UnitType.Destroyer)).toBe(750_000n);
    expect(cost(UnitType.Submarine)).toBe(1_500_000n);
    expect(cost(UnitType.Bomber)).toBe(2_000_000n);
    expect(cost(UnitType.AircraftCarrier)).toBe(10_000_000n);
    expect(cost(UnitType.MIRV)).toBe(25_000_000n);
    expect(cost(UnitType.AircraftCarrier)).toBeLessThan(cost(UnitType.MIRV));
    // Steps/caps keep fleets finite (no spam).
    expect(cost(UnitType.Destroyer, 1)).toBe(1_500_000n);
    expect(cost(UnitType.Destroyer, 10)).toBe(3_000_000n);
    expect(cost(UnitType.Submarine, 10)).toBe(6_000_000n);
    expect(cost(UnitType.AircraftCarrier, 1)).toBe(15_000_000n);
    expect(cost(UnitType.AircraftCarrier, 10)).toBe(20_000_000n);
    expect(cost(UnitType.Fighter, 10)).toBe(600_000n); // fixed price (pack 30/12, item 8)
    expect(cost(UnitType.Bomber, 10)).toBe(2_000_000n); // fixed price (pack 30/12, item 8)
    expect(cost(UnitType.NavalMine, 10)).toBe(450_000n);
    expect(cost(UnitType.Port, 10)).toBe(1_200_000n);
  });

  test("airfield: cheaper to build, upgrade dearer every level", async () => {
    const g = await setup("big_plains", {}, [
      new PlayerInfo("alice", PlayerType.Human, null, "alice"),
    ]);
    const a = g.player("alice");
    for (let x = 18; x <= 22; x++) {
      for (let y = 48; y <= 52; y++) a.conquer(g.ref(x, y));
    }
    expect(g.unitInfo(UnitType.Airfield).cost(g, a)).toBe(200_000n);
    expect(airfieldUpgradeCost(1)).toBe(400_000n);
    expect(airfieldUpgradeCost(2)).toBe(800_000n);
    expect(airfieldUpgradeCost(3)).toBe(1_600_000n);
    expect(airfieldUpgradeCost(4)).toBe(3_200_000n);
    expect(airfieldUpgradeCost(9)).toBe(6_400_000n);
    const field = a.buildUnit(UnitType.Airfield, g.ref(20, 50), {});
    a.addGold(10_000_000n);
    // Displayed upgrade costs match the level curve.
    const buildable = a
      .buildableUnits(g.ref(20, 50))
      .find((b) => b.type === UnitType.Airfield);
    expect(buildable?.upgradeCosts?.[0]).toBe(400_000n);
    expect(buildable?.upgradeCosts?.[1]).toBe(1_200_000n);
    // Charged cost matches too, level by level.
    const before = a.gold();
    a.upgradeUnit(field);
    expect(before - a.gold()).toBe(400_000n);
    expect(field.level()).toBe(2);
    const before2 = a.gold();
    a.upgradeUnit(field);
    expect(before2 - a.gold()).toBe(800_000n);
    expect(field.level()).toBe(3);
  });
});
