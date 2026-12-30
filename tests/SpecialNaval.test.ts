import {
  Difficulty,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { ConstructionExecution } from "@openfront/engine/execution/ConstructionExecution";
import { MoveWarshipExecution } from "@openfront/engine/execution/MoveWarshipExecution";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import { NationWarshipBehavior } from "@openfront/engine/execution/nation/NationWarshipBehavior";
import {
  isRiverTile,
  isSeaPort,
  isSeaTile,
  nearestSeaTile,
} from "@openfront/engine/execution/SeaNavigation";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  AircraftCarrierExecution,
  DestroyerExecution,
  NavalMineExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Special naval units (fatia 6): submarine / destroyer / aircraft
 * carrier + plane / naval mine, their counter cycle, and the
 * strong-diplomacy gate on every shot.
 *
 * Map half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupNaval(
  opts: { diplomacy?: boolean; shieldTicks?: number } = {},
): Promise<void> {
  game = await setup(
    "half_land_half_ocean",
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  if (opts.diplomacy) {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10);
    config.setBirthShieldTicks(opts.shieldTicks ?? 0);
  }
  alice = game.player("alice");
  bob = game.player("bob");
  for (let x = 0; x < 7; x++) {
    alice.conquer(game.ref(x, 2));
    bob.conquer(game.ref(x, 12));
  }
  alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
  bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
}

function declareActiveWar(a: Player, b: Player): void {
  expect(game.declareWar(a, b)).toBe(true);
  executeTicks(game, 11);
  expect(game.isWarActive(a, b)).toBe(true);
}

function spawnSub(owner: Player, x: number, y: number): Unit {
  const sub = owner.buildUnit(UnitType.Submarine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new SubmarineExecution(sub));
  return sub;
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function spawnMine(owner: Player, x: number, y: number): Unit {
  const mine = owner.buildUnit(UnitType.NavalMine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new NavalMineExecution(mine));
  return mine;
}

function spawnCarrier(owner: Player, x: number, y: number): Unit {
  const carrier = owner.buildUnit(UnitType.AircraftCarrier, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new AircraftCarrierExecution(carrier));
  return carrier;
}

function spawnWarship(owner: Player, x: number, y: number): Unit {
  const warship = owner.buildUnit(UnitType.Warship, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new WarshipExecution(warship));
  return warship;
}

describe("special naval: construction and cost", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("builds from a port through ConstructionExecution, paying the curve", async () => {
    game = await setup("half_land_half_ocean", { instantBuild: true }, [
      playerInfo("alice", PlayerType.Human),
    ]);
    alice = game.player("alice");
    for (let x = 0; x < 7; x++) alice.conquer(game.ref(x, 2));
    // No port yet: nothing naval can be built.
    expect(alice.canBuild(UnitType.Destroyer, game.ref(10, 2))).toBe(false);
    expect(alice.canBuild(UnitType.NavalMine, game.ref(10, 2))).toBe(false);

    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    alice.addGold(20_000_000n);
    const goldBefore = alice.gold();

    const costs: [UnitType, bigint][] = [
      [UnitType.Destroyer, 750_000n],
      [UnitType.Submarine, 1_500_000n],
      [UnitType.AircraftCarrier, 10_000_000n],
    ];
    for (const [type, cost] of costs) {
      expect(game.unitInfo(type).cost(game, alice)).toBe(cost);
      game.addExecution(
        new ConstructionExecution(alice, type, game.ref(11, 2)),
      );
      executeTicks(game, 3);
      expect(alice.units(type)).toHaveLength(1);
    }
    const spent = costs.reduce((acc, [, c]) => acc + c, 0n);
    expect(goldBefore - alice.gold()).toBe(spent);
    // Mines are NOT built at a port (rodada 28/12): canBuild refuses
    // and a construction order charges nothing and lays nothing.
    // Only a destroyer plants mines (plant_mine order).
    expect(alice.canBuild(UnitType.NavalMine, game.ref(11, 2))).toBe(false);
    const goldBeforeMine = alice.gold();
    game.addExecution(
      new ConstructionExecution(alice, UnitType.NavalMine, game.ref(11, 2)),
    );
    executeTicks(game, 3);
    expect(alice.units(UnitType.NavalMine)).toHaveLength(0);
    expect(alice.gold()).toBe(goldBeforeMine);
    // Second destroyer costs more (escalating curve).
    expect(game.unitInfo(UnitType.Destroyer).cost(game, alice)).toBe(
      1_500_000n,
    );
  });

  test("mine is never buildable at a port, whoever asks", () => {
    // Rodada 28/12: only destroyers plant mines. Port construction
    // refuses everywhere — near your own port, on land, for a
    // player with no port at all.
    expect(alice.canBuild(UnitType.NavalMine, game.ref(10, 2))).toBe(false);
    expect(alice.canBuild(UnitType.NavalMine, game.ref(3, 2))).toBe(false);
    const carol = game.addPlayer(playerInfo("carol", PlayerType.Human));
    for (let x = 0; x < 7; x++) carol.conquer(game.ref(x, 7));
    expect(carol.canBuild(UnitType.NavalMine, game.ref(10, 7))).toBe(false);
  });

  test("build time at the port when not instantBuild", async () => {
    game = await setup("half_land_half_ocean", { infiniteGold: true }, [
      playerInfo("alice", PlayerType.Human),
    ]);
    alice = game.player("alice");
    for (let x = 0; x < 7; x++) alice.conquer(game.ref(x, 2));
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Destroyer, game.ref(11, 2)),
    );
    executeTicks(game, 3);
    const destroyer = alice.units(UnitType.Destroyer)[0];
    expect(destroyer).toBeDefined();
    expect(destroyer.isUnderConstruction()).toBe(true);
    executeTicks(game, 120); // 10s build time
    expect(destroyer.isUnderConstruction()).toBe(false);
  });
});

describe("special naval: counter cycle", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("submarine torpedoes only on order, 800 a salvo, on cooldown", () => {
    const sub = spawnSub(alice, 10, 7);
    // Carrier target: a coast guard now dies to one torpedo
    // (slice B hitkill), so the 800-damage/cooldown checks use
    // the 900 HP hull that still takes two salvos.
    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    // Stealth rule: no order, no torpedo — even point-blank.
    executeTicks(game, 10);
    expect(carrier.health()).toBe(900);
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), carrier.id()),
    );
    // Torpedo flight (slice B): damage lands a few ticks after launch.
    executeTicks(game, 5);
    expect(carrier.health()).toBe(900 - 800);
    expect(sub.health()).toBe(500);
    // Cooldown (120 ticks): no second salvo yet.
    executeTicks(game, 60);
    expect(carrier.health()).toBe(900 - 800);
    // Second ordered salvo sinks the carrier (2 salvos at level 1).
    executeTicks(game, 70);
    expect(carrier.isActive()).toBe(false);
  });

  test("warship execution never targets a stealth submarine", () => {
    const sub = alice.buildUnit(UnitType.Submarine, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    const warship = spawnWarship(bob, 12, 7);
    executeTicks(game, 10);
    expect(sub.health()).toBe(500);
    expect(warship.targetUnit()).not.toBe(sub);
  });

  test("destroyer sonar finds the submarine and torpedoes it", () => {
    const sub = spawnSub(bob, 12, 7);
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 5); // torpedo flight (slice B)
    // Destroyer torpedo: 450. The sub does NOT torpedo back on its own
    // (stealth units only attack on their owner's order).
    expect(sub.health()).toBe(500 - 450);
    expect(destroyer.health()).toBe(750);
    // Torpedo cooldown is 60 ticks (2 hits sink the sub): destroyer wins.
    executeTicks(game, 65);
    expect(sub.isActive()).toBe(false);
    expect(destroyer.isActive()).toBe(true);
  });

  test("destroyer detects and clears a mine; mine spares allies", () => {
    const mine = spawnMine(bob, 11, 7);
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 3);
    expect(mine.isActive()).toBe(false);
    expect(destroyer.health()).toBe(750);
  });

  test("mine hitkills an enemy ship that sails over it, once (29/12)", () => {
    const mine = spawnMine(alice, 11, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 2);
    expect(warship.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
  });

  test("mine spares an allied ship", () => {
    alice.createAllianceRequest(bob)?.accept();
    const mine = spawnMine(alice, 11, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 5);
    expect(warship.health()).toBe(1000);
    expect(mine.isActive()).toBe(true);
  });

  test("carrier plane strikes at range, returns, and rearms on cooldown", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    executeTicks(game, 3);
    const planes = alice.units(UnitType.CarrierPlane);
    expect(planes).toHaveLength(1);
    // Plane flies (4 tiles/tick) and strikes for 300, then returns.
    executeTicks(game, 10);
    expect(warship.health()).toBe(1000 - 450);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    expect(carrier.isActive()).toBe(true);
    // Rearm cooldown (150 ticks from landing): no second plane yet.
    executeTicks(game, 60);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    expect(warship.health()).toBe(1000 - 450);
    executeTicks(game, 120);
    expect(warship.health()).toBe(1000 - 900);
  });

  test("submarine is the carrier predator; torpedo damages coastal structures by level", () => {
    const carrier = spawnCarrier(bob, 13, 7);
    const sub = spawnSub(alice, 11, 7);
    // No order yet: the carrier is untouched.
    executeTicks(game, 2);
    expect(carrier.health()).toBe(900); // 29/12f: fragile without escort
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), carrier.id()),
    );
    executeTicks(game, 5); // torpedo flight (slice B)
    expect(carrier.health()).toBe(900 - 800);

    // Coastal strike: bob's port accumulates structure damage and
    // loses a level per 1000 points instead of dying to one torpedo.
    const port = bob.units(UnitType.Port)[0];
    port.increaseLevel();
    expect(port.level()).toBe(2);
    port.damageStructure(500, alice);
    expect(port.level()).toBe(2);
    expect(port.structureDamage()).toBe(500);
    port.damageStructure(600, alice);
    expect(port.level()).toBe(1);
    expect(port.isActive()).toBe(true);
  });
});

describe("special naval: diplomacy gate", () => {
  beforeEach(async () => {
    await setupNaval({ diplomacy: true });
  });

  test("ordered torpedo in peacetime declares war and is blocked during the warning", () => {
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    // Without an order the stealth submarine declares nothing.
    executeTicks(game, 3);
    expect(game.warState(alice, bob)).toBeNull();
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 3);
    expect(warship.health()).toBe(1000);
    expect(game.warState(alice, bob)?.declarerSmallID).toBe(alice.smallID());
    expect(game.isWarActive(alice, bob)).toBe(false);
    // After the warning window the ordered torpedo flies and
    // sinks the coast guard in one hit (slice B hitkill).
    executeTicks(game, 15);
    expect(game.isWarActive(alice, bob)).toBe(true);
    expect(warship.isActive()).toBe(false);
  });

  test("ordered torpedo against a treaty partner breaks the treaty (-30) and is blocked", () => {
    expect(game.proposeTreaty(alice, bob)).toBe(true);
    expect(game.acceptTreaty(bob, alice)).toBe(true);
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 3);
    // No order: treaty intact, no reflex betrayal by stealth unit.
    expect(game.treatyState(alice, bob)).not.toBeNull();
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 3);
    expect(warship.health()).toBe(1000);
    expect(game.treatyState(alice, bob)).toBeNull();
    expect(alice.reputation()).toBe(70);
    expect(game.warState(alice, bob)).not.toBeNull();
  });

  test("birth shield: no torpedo, no declaration", async () => {
    await setupNaval({ diplomacy: true, shieldTicks: 1000 });
    spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 5);
    expect(warship.health()).toBe(1000);
    expect(game.warState(alice, bob)).toBeNull();
  });

  test("carrier plane in peacetime declares instead of launching", () => {
    spawnCarrier(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(14, 7), {
      patrolTile: game.ref(14, 7),
    });
    executeTicks(game, 3);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    expect(warship.health()).toBe(1000);
    expect(game.warState(alice, bob)?.declarerSmallID).toBe(alice.smallID());
    executeTicks(game, 20);
    expect(game.isWarActive(alice, bob)).toBe(true);
    expect(warship.health()).toBeLessThan(1000);
  });

  test("mine in peacetime declares and stays armed; explodes once war is active", () => {
    const mine = spawnMine(alice, 11, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 3);
    expect(warship.health()).toBe(1000);
    expect(mine.isActive()).toBe(true);
    expect(game.warState(alice, bob)?.declarerSmallID).toBe(alice.smallID());
    executeTicks(game, 15);
    expect(game.isWarActive(alice, bob)).toBe(true);
    // Rodada 29/12: mine hitkill once the gate opens.
    expect(warship.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
  });

  test("mine against a treaty partner breaks the treaty without exploding", () => {
    expect(game.proposeTreaty(alice, bob)).toBe(true);
    expect(game.acceptTreaty(bob, alice)).toBe(true);
    const mine = spawnMine(alice, 11, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 3);
    expect(warship.health()).toBe(1000);
    expect(mine.isActive()).toBe(true);
    expect(alice.reputation()).toBe(70);
    expect(game.treatyState(alice, bob)).toBeNull();
  });

  test("destroyer torpedo also passes the gate", () => {
    const sub = spawnSub(bob, 12, 7);
    spawnDestroyer(alice, 10, 7);
    executeTicks(game, 3);
    // Both sides are blocked in peacetime; whoever attempted first
    // declared. No damage either way during the warning.
    expect(sub.health()).toBe(500);
    expect(game.warState(alice, bob)).not.toBeNull();
    executeTicks(game, 60);
    expect(game.isWarActive(alice, bob)).toBe(true);
    expect(sub.health()).toBeLessThan(500);
  });

  test("active war: ordered weapons fire immediately, stealth still waits for the order", () => {
    declareActiveWar(alice, bob);
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 5);
    expect(warship.health()).toBe(1000);
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 5); // torpedo flight (slice B hitkill)
    expect(warship.isActive()).toBe(false);
  });
});

describe("special naval: nation AI and snapshot", () => {
  test("coastal nation builds a special unit with spare gold (no cheating)", async () => {
    game = await setup(
      "half_land_half_ocean",
      { instantBuild: true, difficulty: Difficulty.Hard },
      [],
    );
    const nationInfo = new PlayerInfo(
      "nation",
      PlayerType.Nation,
      null,
      "nation",
    );
    game.addPlayer(nationInfo);
    const nation = game.player("nation");
    for (let x = 0; x < 7; x++) {
      for (let y = 0; y < 8; y++) nation.conquer(game.ref(x, y));
    }
    nation.buildUnit(UnitType.Port, game.ref(7, 4), {});
    nation.addGold(20_000_000n);
    const goldBefore = nation.gold();

    const random = new PseudoRandom(1234);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const behavior = new NationWarshipBehavior(random, game, nation, emoji);
    for (let i = 0; i < 200; i++) {
      behavior.maybeSpawnSpecialUnits();
      executeTicks(game, 2);
      const specials =
        nation.units(UnitType.Destroyer).length +
        nation.units(UnitType.Submarine).length +
        nation.units(UnitType.AircraftCarrier).length +
        nation.units(UnitType.NavalMine).length;
      if (specials > 0) break;
    }
    const specials =
      nation.units(UnitType.Destroyer).length +
      nation.units(UnitType.Submarine).length +
      nation.units(UnitType.AircraftCarrier).length +
      nation.units(UnitType.NavalMine).length;
    expect(specials).toBeGreaterThan(0);
    // It paid for what it built.
    expect(nation.gold()).toBeLessThan(goldBefore);
  });

  test("snapshot round-trip with special units in play", async () => {
    await setupNaval();
    spawnSub(alice, 10, 7);
    spawnDestroyer(bob, 13, 9);
    spawnMine(alice, 11, 4);
    spawnCarrier(alice, 9, 10);
    bob.buildUnit(UnitType.Warship, game.ref(14, 10), {
      patrolTile: game.ref(14, 10),
    });
    executeTicks(game, 5);
    await expectSnapshotRoundTrip(game, "half_land_half_ocean", 30);
  });
});

describe("special naval: player orders", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("move order: submarine sails straight to the ordered tile", () => {
    const sub = spawnSub(alice, 9, 7);
    const start = sub.tile();
    game.addExecution(
      new MoveWarshipExecution(alice, [sub.id()], game.ref(15, 7)),
    );
    executeTicks(game, 6);
    expect(sub.tile()).not.toBe(start);
    expect(game.x(sub.tile())).toBeGreaterThan(9);
    // Track arrival: after reaching the tile it resumes patrolling
    // around it (no ambush hold — stealth never fires unprompted).
    let arrived = false;
    for (let tick = 0; tick < 20 && !arrived; tick++) {
      executeTicks(game, 1);
      arrived = sub.tile() === game.ref(15, 7);
    }
    expect(arrived).toBe(true);
    expect(sub.warshipState().orderedMoveTile).toBeUndefined();
  });

  test("move order: destroyer and carrier also navigate", () => {
    const destroyer = spawnDestroyer(alice, 9, 4);
    const carrier = spawnCarrier(alice, 9, 10);
    game.addExecution(
      new MoveWarshipExecution(
        alice,
        [destroyer.id(), carrier.id()],
        game.ref(14, 7),
      ),
    );
    // Both sail east to the ordered tile (then resume patrolling
    // around it, so track arrival instead of position at a fixed tick).
    let destroyerArrived = false;
    let carrierMovedEast = false;
    for (let tick = 0; tick < 30; tick++) {
      executeTicks(game, 1);
      destroyerArrived ||= destroyer.tile() === game.ref(14, 7);
      carrierMovedEast ||= game.x(carrier.tile()) > 9;
    }
    expect(destroyerArrived).toBe(true);
    expect(carrierMovedEast).toBe(true);
  });

  test("attack order: submarine torpedoes the ordered ship, not just any", () => {
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(13, 7), {
      patrolTile: game.ref(13, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 5); // torpedo flight (slice B hitkill)
    expect(warship.isActive()).toBe(false);
    expect(sub.warshipState().weaponReadyTick).toBeGreaterThan(game.ticks());
  });

  test("attack order: submarine torpedoes an ordered coastal port", () => {
    const sub = spawnSub(alice, 10, 12);
    const port = bob.units(UnitType.Port)[0];
    port.increaseLevel();
    game.addExecution(new SpecialAttackExecution(alice, sub.id(), port.id()));
    executeTicks(game, 3);
    expect(port.structureDamage()).toBe(800);
  });

  test("attack order: carrier launches its plane at the ordered target", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, carrier.id(), warship.id()),
    );
    executeTicks(game, 3);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(1);
    executeTicks(game, 10);
    expect(warship.health()).toBe(1000 - 450);
    expect(carrier.warshipState().weaponReadyTick).toBeGreaterThan(
      game.ticks(),
    );
  });

  test("attack order: destroyer hunts and sweeps the ordered mine", () => {
    const mine = spawnMine(bob, 13, 7);
    const destroyer = spawnDestroyer(alice, 10, 7);
    game.addExecution(
      new SpecialAttackExecution(alice, destroyer.id(), mine.id()),
    );
    executeTicks(game, 5);
    expect(mine.isActive()).toBe(false);
  });

  test("ordered attack in peacetime declares war and is blocked by the gate", async () => {
    await setupNaval({ diplomacy: true });
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(13, 7), {
      patrolTile: game.ref(13, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 3);
    expect(warship.health()).toBe(1000);
    expect(game.warState(alice, bob)?.declarerSmallID).toBe(alice.smallID());
    executeTicks(game, 20);
    expect(game.isWarActive(alice, bob)).toBe(true);
    expect(warship.isActive()).toBe(false); // slice B hitkill
  });

  test("submarine does not freeze in peacetime next to an enemy coast", async () => {
    await setupNaval({ diplomacy: true });
    const sub = spawnSub(alice, 10, 12);
    const start = sub.tile();
    executeTicks(game, 30);
    // Gate blocked the torpedo; the sub kept patrolling instead of
    // holding position forever (the "stuck submarine" bug).
    expect(sub.tile()).not.toBe(start);
  });
});

describe("special naval: leaving port and sea-only navigation", () => {
  test("freshly built specials leave port and patrol with no enemy (world map)", async () => {
    // Regression (2026-12-28): specials spawn on the port's land tile
    // and the upscaled minimap path's next node is often land too.
    // Rejecting that node after the stepper consumed it recomputed the
    // identical path forever, so the ship sat in port until an enemy
    // appeared. These ports all reproduced it (4 of 6 sampled stuck);
    // 435,225 is an enclosed lake, which must sail its lake instead.
    game = await setup("world", { infiniteGold: true, instantBuild: true }, [
      playerInfo("alice", PlayerType.Human),
    ]);
    alice = game.player("alice");
    const cases: [UnitType, number, number, number, number][] = [
      // type, port x/y, clicked patrol x/y
      [UnitType.Submarine, 274, 50, 274, 51],
      [UnitType.Destroyer, 1002, 547, 982, 547],
      [UnitType.AircraftCarrier, 435, 225, 435, 224],
    ];
    const units: Unit[] = [];
    for (const [type, px, py, cx, cy] of cases) {
      alice.conquer(game.ref(px, py));
      alice.buildUnit(UnitType.Port, game.ref(px, py), {});
      game.addExecution(
        new ConstructionExecution(alice, type, game.ref(cx, cy)),
      );
      executeTicks(game, 3);
      const unit = alice.units(type)[0];
      expect(unit).toBeDefined();
      units.push(unit);
    }
    const visitedLandAfterLeaving = units.map(() => false);
    // Spawned on the port's land tile; may already be sailing out.
    const leftPort = units.map((unit) => game.isWater(unit.tile()));
    for (let tick = 0; tick < 150; tick++) {
      executeTicks(game, 1);
      units.forEach((unit, i) => {
        if (game.isWater(unit.tile())) leftPort[i] = true;
        else if (leftPort[i]) visitedLandAfterLeaving[i] = true;
      });
    }
    units.forEach((unit, i) => {
      expect(leftPort[i]).toBe(true);
      expect(game.isWater(unit.tile())).toBe(true);
      expect(unit.tile()).not.toBe(game.ref(cases[i][1], cases[i][2]));
      // Never crosses land once out of port.
      expect(visitedLandAfterLeaving[i]).toBe(false);
    });
  }, 30_000);

  test("move order given while still building is kept and obeyed, no enemy", async () => {
    game = await setup("half_land_half_ocean", { infiniteGold: true }, [
      playerInfo("alice", PlayerType.Human),
    ]);
    alice = game.player("alice");
    for (let x = 0; x < 7; x++) alice.conquer(game.ref(x, 2));
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Destroyer, game.ref(11, 2)),
    );
    executeTicks(game, 3);
    const destroyer = alice.units(UnitType.Destroyer)[0];
    expect(destroyer.isUnderConstruction()).toBe(true);
    expect(game.isWater(destroyer.tile())).toBe(false); // still in port
    game.addExecution(
      new MoveWarshipExecution(alice, [destroyer.id()], game.ref(15, 7)),
    );
    executeTicks(game, 1);
    // The order is recorded, not dropped for being in port/building.
    expect(destroyer.warshipState().orderedMoveTile).toBe(game.ref(15, 7));
    let arrived = false;
    for (let tick = 0; tick < 300 && !arrived; tick++) {
      executeTicks(game, 1);
      arrived = destroyer.tile() === game.ref(15, 7);
    }
    expect(arrived).toBe(true);
    expect(destroyer.warshipState().orderedMoveTile).toBeUndefined();
  });

  test("order into a river redirects to the mouth; ship never enters it", async () => {
    await setupNaval();
    // Carve a 1-tile river from the ocean (x>=8) into the land at y=8.
    const channel: number[] = [];
    for (let x = 0; x < 8; x++) channel.push(game.ref(x, 8));
    game.setTerrain(
      channel,
      channel.map(() => 0),
    );
    game.endTerrainEdit();
    game.rebuildWaterGraph();

    // Narrow channel with land on both sides is river; the open coast
    // (even shoreline water) is sea.
    expect(isRiverTile(game, game.ref(2, 8))).toBe(true);
    expect(isSeaTile(game, game.ref(2, 8))).toBe(false);
    expect(isSeaTile(game, game.ref(8, 2))).toBe(true);
    expect(isSeaTile(game, game.ref(12, 8))).toBe(true);
    const mouth = nearestSeaTile(game, game.ref(2, 8));
    expect(mouth).toBeDefined();
    expect(game.x(mouth!)).toBeGreaterThanOrEqual(8);

    for (const spawn of [spawnSub, spawnCarrier]) {
      const unit = spawn(alice, 12, 8);
      game.addExecution(
        new MoveWarshipExecution(alice, [unit.id()], game.ref(2, 8)),
      );
      executeTicks(game, 1);
      // Redirected in the visible state: mouth, not the river tile.
      const ordered = unit.warshipState().orderedMoveTile;
      expect(ordered).toBeDefined();
      expect(ordered).not.toBe(game.ref(2, 8));
      expect(isSeaTile(game, ordered!)).toBe(true);
      let minX = game.x(unit.tile());
      let onLand = false;
      for (
        let tick = 0;
        tick < 120 && unit.warshipState().orderedMoveTile !== undefined;
        tick++
      ) {
        executeTicks(game, 1);
        minX = Math.min(minX, game.x(unit.tile()));
        if (!game.isWater(unit.tile())) onLand = true;
      }
      // Arrived at the mouth (order cleared), never in the river
      // (x<8 at y=8 is the channel; the ship stays in the ocean half)
      // and never on land, and not frozen trying to enter.
      expect(unit.warshipState().orderedMoveTile).toBeUndefined();
      expect(minX).toBeGreaterThanOrEqual(8);
      expect(onLand).toBe(false);
      expect(isSeaTile(game, unit.tile())).toBe(true);
      unit.delete();
    }

    // The restriction is only for the big specials: a regular warship
    // keeps the raw river destination.
    const warship = spawnWarship(alice, 12, 8);
    game.addExecution(
      new MoveWarshipExecution(alice, [warship.id()], game.ref(2, 8)),
    );
    executeTicks(game, 1);
    expect(warship.warshipState().orderedMoveTile).toBe(game.ref(2, 8));
  });
});

describe("special naval: river ports cannot build capital ships", () => {
  /** Carve a 1-tile river from the ocean (x>=8) into the land at y=8. */
  function carveRiver(): void {
    const channel: number[] = [];
    for (let x = 0; x < 8; x++) channel.push(game.ref(x, 8));
    game.setTerrain(
      channel,
      channel.map(() => 0),
    );
    game.endTerrainEdit();
    game.rebuildWaterGraph();
  }

  test("lake-only port refuses sub/destroyer/carrier; warship still builds, mine never does", async () => {
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true },
      [playerInfo("alice", PlayerType.Human)],
    );
    alice = game.player("alice");
    // Enclosed pond in the land half: no sea reachable at all, so it
    // is not a sea port and capital ships refuse to be born trapped
    // in it. (The deep-river case on a real map is the South America
    // test below; this 16x16 map has no river longer than the
    // sea-port sail limit.)
    const pond: number[] = [];
    for (let y = 1; y <= 3; y++)
      for (let x = 1; x <= 3; x++) pond.push(game.ref(x, y));
    game.setTerrain(
      pond,
      pond.map(() => 0),
    );
    game.endTerrainEdit();
    game.rebuildWaterGraph();
    alice.conquer(game.ref(0, 2));
    alice.buildUnit(UnitType.Port, game.ref(0, 2), {});
    expect(isSeaPort(game, game.ref(0, 2))).toBe(false);
    for (const type of [
      UnitType.Submarine,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
    ]) {
      // Refused wherever the player clicks: pond or open sea.
      expect(alice.canBuild(type, game.ref(2, 2))).toBe(false);
      expect(alice.canBuild(type, game.ref(12, 8))).toBe(false);
      game.addExecution(
        new ConstructionExecution(alice, type, game.ref(12, 8)),
      );
    }
    executeTicks(game, 5);
    expect(alice.units(UnitType.Submarine)).toHaveLength(0);
    expect(alice.units(UnitType.Destroyer)).toHaveLength(0);
    expect(alice.units(UnitType.AircraftCarrier)).toHaveLength(0);
    // The restriction is only for the big specials: a regular warship
    // still launches from the lake port.
    expect(alice.canBuild(UnitType.Warship, game.ref(2, 2))).not.toBe(false);
    // Mines are planted by destroyers, never built at any port.
    expect(alice.canBuild(UnitType.NavalMine, game.ref(2, 2))).toBe(false);
  });

  test("bay/estuary port a short channel from the sea still builds, and the ship exits", async () => {
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true },
      [playerInfo("alice", PlayerType.Human)],
    );
    alice = game.player("alice");
    carveRiver();
    // Port up a short channel (7 sailing tiles to the sea, within
    // MAX_SEA_PORT_SAIL): an estuary port, allowed to build.
    alice.conquer(game.ref(1, 7));
    alice.buildUnit(UnitType.Port, game.ref(1, 7), {});
    expect(isSeaPort(game, game.ref(1, 7))).toBe(true);
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Submarine, game.ref(12, 8)),
    );
    executeTicks(game, 2);
    const sub = alice.units(UnitType.Submarine)[0];
    expect(sub).toBeDefined();
    let reachedSea = false;
    for (let tick = 0; tick < 60; tick++) {
      executeTicks(game, 1);
      if (isSeaTile(game, sub.tile())) reachedSea = true;
      if (reachedSea) expect(isRiverTile(game, sub.tile())).toBe(false);
    }
    expect(reachedSea).toBe(true);
  });

  test("legacy special stuck in a winding river sails out to the sea", async () => {
    await setupNaval();
    // L-shaped river: east-west channel at y=8 plus a north-south leg
    // at x=0. Greedy steering toward the mouth wedges in the bend;
    // the emergency-exit route must sail the whole channel.
    const channel: number[] = [];
    for (let x = 0; x < 8; x++) channel.push(game.ref(x, 8));
    for (let y = 8; y < 15; y++) channel.push(game.ref(0, y));
    game.setTerrain(
      channel,
      channel.map(() => 0),
    );
    game.endTerrainEdit();
    game.rebuildWaterGraph();
    expect(isRiverTile(game, game.ref(0, 14))).toBe(true);

    const sub = spawnSub(alice, 0, 14);
    let reachedSea = false;
    for (let tick = 0; tick < 80 && !reachedSea; tick++) {
      executeTicks(game, 1);
      expect(game.isWater(sub.tile())).toBe(true);
      reachedSea = isSeaTile(game, sub.tile());
    }
    expect(reachedSea).toBe(true);
    // And it does not go back in: patrol anchor was the river tile,
    // resolved to the mouth.
    for (let tick = 0; tick < 40; tick++) {
      executeTicks(game, 1);
      expect(isRiverTile(game, sub.tile())).toBe(false);
    }
  });

  test("South America map: Amazon river port cannot build, Para coast port can", async () => {
    // Real map, real geography: (751,698) is land on an Amazon-basin
    // river ~628 sailing tiles from the mouth; (1280,650) is land on
    // the Para coast with sea alongside.
    const fs = await import("fs");
    const { GameMapSize, GameMapType, GameMode, GameType } =
      await import("@openfront/engine-api/game/GameTypes");
    const { genTerrainFromBin } =
      await import("@openfront/engine-lib/game/TerrainMapLoader");
    const { createGame } = await import("@openfront/engine/game/GameImpl");
    const dir = "resources/maps/southamerica";
    const manifest = JSON.parse(
      fs.readFileSync(`${dir}/manifest.json`, "utf8"),
    );
    const gameMap = await genTerrainFromBin(
      manifest.map,
      fs.readFileSync(`${dir}/map.bin`),
    );
    const mini = await genTerrainFromBin(
      manifest.map4x,
      fs.readFileSync(`${dir}/map4x.bin`),
    );
    const config = new TestConfig(
      {
        gameMap: GameMapType.SouthAmerica,
        gameMapSize: GameMapSize.Normal,
        gameMode: GameMode.FFA,
        gameType: GameType.Singleplayer,
        difficulty: Difficulty.Medium,
        nations: "default",
        donateGold: false,
        donateTroops: false,
        bots: 0,
        infiniteGold: true,
        infiniteTroops: false,
        instantBuild: true,
        randomSpawn: false,
      } as never,
      false,
    );
    game = createGame(
      [new PlayerInfo("alice", PlayerType.Human, null, "alice")],
      [],
      gameMap,
      mini,
      config,
    );
    game.endSpawnPhase();
    alice = game.player("alice");

    const riverPortTile = game.ref(751, 698);
    expect(game.isWater(riverPortTile)).toBe(false);
    expect(isRiverTile(game, game.ref(751, 697))).toBe(true);
    expect(isSeaPort(game, riverPortTile)).toBe(false);
    alice.conquer(riverPortTile);
    alice.buildUnit(UnitType.Port, riverPortTile, {});
    for (const type of [
      UnitType.Submarine,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
    ]) {
      expect(alice.canBuild(type, game.ref(751, 697))).toBe(false);
    }
    // A mine is never port-built, river or sea: destroyers plant them.
    expect(alice.canBuild(UnitType.NavalMine, game.ref(751, 697))).toBe(false);

    const seaPortTile = game.ref(1280, 650);
    expect(isSeaPort(game, seaPortTile)).toBe(true);
    alice.conquer(seaPortTile);
    alice.buildUnit(UnitType.Port, seaPortTile, {});
    // Now the submarine builds — from the sea port, not the river one.
    const spawn = alice.canBuild(UnitType.Submarine, game.ref(751, 697));
    expect(spawn).toBe(seaPortTile);
  }, 60_000);
});

describe("carrier plane: full sortie cycle", () => {
  test("outbound, strike under AA retaliation, return to the moved carrier, land, rearm, relaunch", async () => {
    game = await setup("world", { infiniteGold: true, instantBuild: true }, [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ]);
    alice = game.player("alice");
    bob = game.player("bob");
    // Atlantic: carrier 160 tiles west of the warship (inside plane
    // range 180, outside warship targeting range 130, so the warship
    // retaliates against the plane, not the carrier).
    expect(isSeaTile(game, game.ref(510, 350))).toBe(true);
    expect(isSeaTile(game, game.ref(670, 350))).toBe(true);
    const carrier = alice.buildUnit(
      UnitType.AircraftCarrier,
      game.ref(510, 350),
      { patrolTile: game.ref(510, 350) },
    );
    game.addExecution(new AircraftCarrierExecution(carrier));
    const warship = bob.buildUnit(UnitType.Warship, game.ref(670, 350), {
      patrolTile: game.ref(670, 350),
    });
    game.addExecution(new WarshipExecution(warship));

    const phases = new Set<string>();
    let planeHealthMin = Infinity;
    let struckTick = -1;
    let landedTick = -1;
    let carrierMoved = false;
    for (let tick = 0; tick < 400; tick++) {
      executeTicks(game, 1);
      const plane = alice.units(UnitType.CarrierPlane)[0];
      if (plane !== undefined) {
        phases.add(plane.warshipState().planeState ?? "?");
        planeHealthMin = Math.min(planeHealthMin, plane.health());
        if (!carrierMoved) {
          carrierMoved = true;
          // Carrier sails south while the plane is out: the return
          // leg must track it, not the launch tile.
          game.addExecution(
            new MoveWarshipExecution(alice, [carrier.id()], game.ref(510, 400)),
          );
        }
      }
      if (struckTick === -1 && warship.health() < 1000) {
        struckTick = game.ticks();
        expect(warship.health()).toBe(1000 - 450);
      }
      if (struckTick !== -1 && landedTick === -1 && plane === undefined) {
        landedTick = game.ticks();
        break;
      }
    }
    expect(phases.has("outbound")).toBe(true);
    expect(phases.has("returning")).toBe(true);
    expect(struckTick).toBeGreaterThan(0);
    expect(landedTick).toBeGreaterThan(struckTick);
    // AA retaliation landed (plane hurt) but one warship does not
    // down the squadron: no kamikaze.
    expect(planeHealthMin).toBeLessThan(700);
    expect(carrier.isActive()).toBe(true);
    expect(game.y(carrier.tile())).toBeGreaterThan(350);
    // Rearm runs from landing: no new plane during the cooldown.
    // nextPlaneReadyTick is the exposed slot-ready tick.
    const readyTick = carrier.warshipState().nextPlaneReadyTick!;
    expect(readyTick).toBeGreaterThan(landedTick);
    while (game.ticks() < readyTick - 1) {
      executeTicks(game, 1);
      expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    }
    // After rearm it launches again and strikes a second time
    // (ordered, so the test does not depend on patrol wander keeping
    // the warship inside plane range).
    game.addExecution(
      new SpecialAttackExecution(alice, carrier.id(), warship.id()),
    );
    let secondStrike = false;
    for (let tick = 0; tick < 200 && !secondStrike; tick++) {
      executeTicks(game, 1);
      secondStrike = warship.health() <= 1000 - 900;
    }
    expect(secondStrike).toBe(true);
  }, 60_000);

  test("carrier sunk mid-sortie: a friendly port does NOT save the plane (29/12)", async () => {
    await setupNaval();
    const carrier = spawnCarrier(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    executeTicks(game, 2);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(1);
    carrier.delete(true, bob);
    executeTicks(game, 60);
    // Matheus 2026-12-29: carrier planes never land at a port.
    // Alice has a port but no other carrier/airfield, so the plane
    // strikes and then crashes — nowhere to land.
    expect(alice.units(UnitType.Port)).toHaveLength(1);
    expect(warship.health()).toBe(1000 - 450);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
  });

  test("carrier sunk, no carrier/airfield slot: plane is lost after striking, not stuck", async () => {
    await setupNaval();
    const carrier = spawnCarrier(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    executeTicks(game, 2);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(1);
    carrier.delete(true, bob);
    for (const port of alice.units(UnitType.Port)) port.delete(true, bob);
    executeTicks(game, 30);
    expect(warship.health()).toBe(1000 - 450);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
  });
});
