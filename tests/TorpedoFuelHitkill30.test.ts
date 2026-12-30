import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  DestroyerExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { executeTicks } from "./util/utils";

/**
 * Pack 30/12, slice B (item 3): torpedo hit-kill vs smaller hulls
 * + limited fuel. One destroyer/submarine torpedo sinks a coast
 * guard (Warship), trade ship or transport; destroyer vs
 * destroyer and sub vs sub are NOT one hit; the cannon is normal.
 * The torpedo is a real homing projectile (speed 10/3 tiles/tick,
 * fuel 1.2x launch range = 90 tiles): a ship fleeing from the
 * 75-tile range limit outruns it and escapes, a stationary ship
 * at the limit is hit, and one fleeing from closer is caught.
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupOcean(map = "half_land_half_ocean"): Promise<void> {
  game = await setup(
    map,
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function spawnSub(owner: Player, x: number, y: number): Unit {
  const sub = owner.buildUnit(UnitType.Submarine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new SubmarineExecution(sub));
  return sub;
}

function order(attacker: Unit, target: Unit): void {
  game.addExecution(
    new SpecialAttackExecution(attacker.owner(), attacker.id(), target.id()),
  );
}

describe("torpedo hit-kill vs smaller hulls (slice B)", () => {
  beforeEach(async () => {
    await setupOcean();
    for (let x = 0; x < 7; x++) {
      alice.conquer(game.ref(x, 2));
      bob.conquer(game.ref(x, 12));
    }
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
  });

  test("numbers: speed/fuel and the damage table", () => {
    const config = game.config();
    expect(config.torpedoSpeed()).toBeCloseTo(10 / 3);
    expect(config.destroyerTorpedoRange()).toBe(75);
    expect(config.torpedoMaxTravelDistance(75)).toBe(90);
    // Hitkill hulls: floored at remaining health (veterans too).
    expect(config.torpedoDamage(450, UnitType.Warship, 1000)).toBe(1000);
    expect(config.torpedoDamage(800, UnitType.Warship, 1400)).toBe(1400);
    expect(config.torpedoDamage(450, UnitType.TradeShip, 1)).toBe(450);
    expect(config.torpedoDamage(450, UnitType.TransportShip, 1)).toBe(450);
    // Special hulls: destroyer base damage, submarine capped.
    expect(config.torpedoDamage(450, UnitType.Destroyer, 750)).toBe(450);
    expect(config.torpedoDamage(800, UnitType.Destroyer, 750)).toBe(800);
    expect(config.torpedoDamage(800, UnitType.Submarine, 500)).toBe(450);
    expect(config.torpedoDamage(562, UnitType.Submarine, 500)).toBe(450);
    expect(config.torpedoDamage(800, UnitType.AircraftCarrier, 900)).toBe(800);
    // Cannon unchanged.
    expect(config.destroyerGunDamage()).toBe(60);
    expect(config.destroyerGunCooldown()).toBe(10);
  });

  for (const type of [
    UnitType.Warship,
    UnitType.TradeShip,
    UnitType.TransportShip,
  ]) {
    test(`one destroyer torpedo sinks a ${type}`, () => {
      const destroyer = spawnDestroyer(alice, 9, 7);
      const target = bob.buildUnit(type, game.ref(12, 7), {
        patrolTile: game.ref(12, 7),
        targetUnit: bob.units(UnitType.Port)[0],
      });
      order(destroyer, target);
      executeTicks(game, 10);
      expect(target.isActive()).toBe(false);
    });

    test(`one submarine torpedo sinks a ${type}`, () => {
      const sub = spawnSub(alice, 9, 7);
      const target = bob.buildUnit(type, game.ref(12, 7), {
        patrolTile: game.ref(12, 7),
        targetUnit: bob.units(UnitType.Port)[0],
      });
      order(sub, target);
      executeTicks(game, 10);
      expect(target.isActive()).toBe(false);
    });
  }

  test("destroyer vs destroyer is not a one-hit kill", () => {
    const destroyer = spawnDestroyer(alice, 9, 7);
    const target = bob.buildUnit(UnitType.Destroyer, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    order(destroyer, target);
    // Torpedo (450) lands after its flight; one cannon shell (60)
    // may join it, but the hull survives the first torpedo.
    executeTicks(game, 10);
    expect(target.isActive()).toBe(true);
    expect(target.health()).toBeLessThanOrEqual(750 - 450);
    expect(target.health()).toBeGreaterThan(0);
  });

  test("sub vs sub is not a one-hit kill (capped at 450)", () => {
    const sub = spawnSub(alice, 9, 7);
    const target = spawnSub(bob, 12, 7);
    order(sub, target);
    executeTicks(game, 10);
    expect(target.isActive()).toBe(true);
    expect(target.health()).toBe(500 - 450);
  });

  test("snapshot round-trip with a torpedo in flight", async () => {
    const sub = spawnSub(alice, 9, 7);
    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    order(sub, carrier);
    executeTicks(game, 3); // launched, still flying (6 tiles)
    expect(carrier.health()).toBe(900);
    await expectSnapshotRoundTrip(game, "half_land_half_ocean", 30);
  });

  test("destroyer torpedo vs submarine still needs two hits", () => {
    const destroyer = spawnDestroyer(alice, 9, 7);
    const target = spawnSub(bob, 12, 7);
    order(destroyer, target);
    executeTicks(game, 10);
    expect(target.isActive()).toBe(true);
    expect(target.health()).toBe(500 - 450);
  });
});

describe("torpedo fuel: fleeing from the range limit escapes (slice B)", () => {
  // World map open ocean row (see AttackRange29): x 510..610, y 350.
  beforeEach(async () => {
    await setupOcean("world");
  });

  function fleeingWarship(startX: number, ticks: number): Unit {
    const sub = spawnSub(alice, 510, 350);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(startX, 350), {
      patrolTile: game.ref(startX, 350),
    });
    order(sub, warship);
    let x = startX;
    for (let i = 0; i < ticks; i++) {
      executeTicks(game, 1);
      if (warship.isActive()) {
        x++;
        warship.move(game.ref(x, 350)); // full-speed flight, 1 tile/tick
      }
    }
    return warship;
  }

  test("stationary coast guard at the 75-tile limit is hit and sunk", () => {
    const sub = spawnSub(alice, 510, 350);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(585, 350), {
      patrolTile: game.ref(585, 350),
    });
    order(sub, warship);
    // Flight is ~23 ticks at 10/3 tiles/tick; no instant damage.
    executeTicks(game, 5);
    expect(warship.health()).toBe(1000);
    executeTicks(game, 40);
    expect(warship.isActive()).toBe(false);
  });

  test("coast guard fleeing from the 75-tile limit: shot held, pursuit closes and sinks it", () => {
    // Fire control holds the torpedo while the intercept needs
    // more travel than the fuel allows (107 > 90 tiles) and the
    // ordered pursuit keeps closing; once inside intercept reach
    // (~63 tiles) it fires and the hitkill lands.
    const warship = fleeingWarship(585, 120);
    expect(warship.isActive()).toBe(false);
  });

  test("coast guard that starts fleeing after launch outruns the fuel", () => {
    const sub = spawnSub(alice, 510, 350);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(585, 350), {
      patrolTile: game.ref(585, 350),
    });
    order(sub, warship);
    // Stationary at the limit: fire control confirms the hull's
    // motion for a tick, then launches.
    executeTicks(game, 4);
    expect(warship.health()).toBe(1000);
    // Now it flees at full speed: intercept would need ~107
    // tiles of travel, fuel is 90 — the torpedo dies short.
    let x = 585;
    for (let i = 0; i < 45; i++) {
      executeTicks(game, 1);
      if (warship.isActive()) {
        x++;
        warship.move(game.ref(x, 350));
      }
    }
    expect(warship.isActive()).toBe(true);
    expect(warship.health()).toBe(1000);
  });

  test("coast guard fleeing from 50 tiles is still caught", () => {
    const warship = fleeingWarship(560, 45);
    expect(warship.isActive()).toBe(false);
  });
});
