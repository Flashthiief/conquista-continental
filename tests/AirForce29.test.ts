import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AirfieldExecution,
  BomberExecution,
  FighterExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { ConstructionExecution } from "@openfront/engine/execution/ConstructionExecution";
import { SAMLauncherExecution } from "@openfront/engine/execution/SAMLauncherExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Land air force (2026-12-29): airfield + fighter + bomber.
 * big_plains is 200x200 all land. TestConfig keeps strong
 * diplomacy off unless a test opts in (gate test at the end).
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupPlains(): Promise<void> {
  game = await setup(
    "big_plains",
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
  for (let x = 5; x < 60; x++) {
    alice.conquer(game.ref(x, 50));
    bob.conquer(game.ref(x, 120));
  }
}

function spawnAirfield(owner: Player, x: number, y: number): Unit {
  const field = owner.buildUnit(UnitType.Airfield, game.ref(x, y), {});
  game.addExecution(new AirfieldExecution(field));
  return field;
}

function spawnFighter(owner: Player, x: number, y: number): Unit {
  const fighter = owner.buildUnit(UnitType.Fighter, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new FighterExecution(fighter));
  return fighter;
}

function spawnBomber(owner: Player, x: number, y: number): Unit {
  const bomber = owner.buildUnit(UnitType.Bomber, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new BomberExecution(bomber));
  return bomber;
}

function spawnCarrierPlane(owner: Player, x: number, y: number): Unit {
  return owner.buildUnit(UnitType.CarrierPlane, game.ref(x, y), {
    targetUnit: undefined as never,
    patrolTile: game.ref(x, y),
  });
}

describe("air force: build rules, capacity and level", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("costs sit with the special curves", async () => {
    const g = await setup("big_plains", {}, [
      playerInfo("alice", PlayerType.Human),
    ]);
    const a = g.player("alice");
    const cost = (t: UnitType, extra = 0) => g.unitInfo(t).cost(g, a, extra);
    expect(cost(UnitType.Airfield)).toBe(200_000n);
    expect(cost(UnitType.Airfield, 10)).toBe(3_200_000n);
    expect(cost(UnitType.Fighter)).toBe(600_000n);
    expect(cost(UnitType.Fighter, 10)).toBe(600_000n); // fixed price (pack 30/12, item 8)
    expect(cost(UnitType.Bomber)).toBe(2_000_000n);
    expect(cost(UnitType.Bomber, 10)).toBe(2_000_000n); // fixed price (pack 30/12, item 8)
  });

  test("no airfield = cannot build aircraft; capacity min(level,3) gates the next", () => {
    expect(alice.canBuild(UnitType.Fighter, game.ref(20, 50))).toBe(false);
    const field = spawnAirfield(alice, 20, 50);
    expect(alice.canBuild(UnitType.Fighter, game.ref(20, 50))).toBe(
      field.tile(),
    );
    // Level 1 = 1 aircraft based.
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Fighter, game.ref(20, 50)),
    );
    executeTicks(game, 3);
    expect(alice.units(UnitType.Fighter)).toHaveLength(1);
    expect(alice.canBuild(UnitType.Bomber, game.ref(20, 50))).toBe(false);
    // Upgrade the airfield: capacity 2, aircraft level follows.
    field.increaseLevel();
    executeTicks(game, 2);
    expect(alice.canBuild(UnitType.Bomber, game.ref(20, 50))).toBe(
      field.tile(),
    );
    const fighter = alice.units(UnitType.Fighter)[0];
    expect(fighter.warshipState().airLevel).toBe(2);
    expect(fighter.toUpdate().level).toBe(2);
    expect(field.warshipState().aircraftCapacity).toBe(2);
    expect(field.warshipState().aircraftAssigned).toBe(1);
  });

  test("airfield falls: rebase at a free slot, crash with none (29/12)", () => {
    const field = spawnAirfield(alice, 20, 50);
    field.increaseLevel();
    field.increaseLevel(); // level 3
    const field2 = spawnAirfield(alice, 24, 50);
    const fighter = spawnFighter(alice, 20, 50);
    executeTicks(game, 300); // airborne on ronda (docked would die with base)
    expect(fighter.warshipState().airLevel).toBe(3);
    field.delete(false);
    executeTicks(game, 5);
    // Immediately rebased to the free slot, adopting its level,
    // and diverted there instead of patrolling homeless forever.
    expect(fighter.isActive()).toBe(true);
    expect(fighter.warshipState().homeAirfieldId).toBe(field2.id());
    expect(fighter.warshipState().airLevel).toBe(1);
    // Now the last airfield falls with no slot anywhere: crash.
    field2.delete(false);
    executeTicks(game, 3);
    expect(fighter.isActive()).toBe(false);
  });
});

describe("fighter: interceptor only", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("automatically engages an enemy carrier plane near its base", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const plane = spawnCarrierPlane(bob, 40, 50);
    executeTicks(game, 200);
    expect(plane.isActive()).toBe(false);
    expect(fighter.isActive()).toBe(true);
  });

  test("shoots down an AtomBomb, never touches HydrogenBomb/MIRV", () => {
    spawnAirfield(alice, 20, 50);
    spawnFighter(alice, 20, 50);
    const atom = bob.buildUnit(UnitType.AtomBomb, game.ref(35, 50), {
      trajectory: [],
    });
    executeTicks(game, 60);
    expect(atom.isActive()).toBe(false);

    const hydra = bob.buildUnit(UnitType.HydrogenBomb, game.ref(35, 50), {
      trajectory: [],
    });
    const mirv = bob.buildUnit(UnitType.MIRV, game.ref(38, 50), {});
    executeTicks(game, 60);
    expect(hydra.isActive()).toBe(true);
    expect(mirv.isActive()).toBe(true);
  });

  test("no ground damage: ordered onto a structure, order is refused", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(40, 120), {});
    game.addExecution(
      new SpecialAttackExecution(alice, fighter.id(), city.id()),
    );
    executeTicks(game, 30);
    expect(city.level()).toBe(1);
    expect(fighter.warshipState().orderedTargetId).toBeUndefined();
  });

  test("damaged fighter returns, repairs and relaunches", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 30, 50);
    fighter.modifyHealth(-400); // 100 HP left
    executeTicks(game, 300);
    expect(fighter.health()).toBe(500);
  });
});

describe("bomber: sortie cycle and counters", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("ordered strike: flies out, hits structure, returns, rearms", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    // SAM is never a direct bomber target (29/12k); strike a city.
    const city = bob.buildUnit(UnitType.City, game.ref(60, 120), {});
    city.increaseLevel();
    city.increaseLevel(); // level 3, so one strike knocks a level off
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    // Outbound + strike (450 dmg < 1000/level: damage accumulates).
    executeTicks(game, 120);
    expect(city.structureDamage()).toBeGreaterThan(0);
    // Back home and docked, rearming (next auto sortie only after
    // the 20s rearm; classic rules here, so it will go again).
    executeTicks(game, 60);
    expect(bomber.tile()).toBe(game.ref(20, 50));
    expect(bomber.warshipState().state).toBe("docked");
  });

  test("out of action radius from base: order held, bomber stays docked", () => {
    // Base at x=20; target 230 tiles away in y is impossible on this
    // map, so shrink via distance: bob structure at (190,190) is
    // ~222 from (20,50) — just outside bomberRange 220.
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(190, 190), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 60);
    expect(bomber.tile()).toBe(game.ref(20, 50));
    expect(city.structureDamage()).toBe(0);
  });

  test("never strikes a submarine", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const sub = bob.buildUnit(UnitType.Submarine, game.ref(40, 50), {
      patrolTile: game.ref(40, 50),
    });
    game.addExecution(new SpecialAttackExecution(alice, bomber.id(), sub.id()));
    executeTicks(game, 60);
    expect(sub.health()).toBe(500);
    expect(bomber.tile()).toBe(game.ref(20, 50));
  });

  test("SAM hitkills a bomber inside its radius", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(30, 50), {});
    game.addExecution(new SAMLauncherExecution(bob, null, sam));
    // Docked bomber is not a target; send it out through the SAM
    // radius (TestConfig samRange = 20) at a city beyond it.
    const city = bob.buildUnit(UnitType.City, game.ref(45, 50), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 60);
    expect(bomber.isActive()).toBe(false);
  });

  test("destroyer AA engages a bomber in its short reach", async () => {
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
      [
        playerInfo("alice", PlayerType.Human),
        playerInfo("bob", PlayerType.Human),
      ],
    );
    alice = game.player("alice");
    bob = game.player("bob");
    for (let x = 0; x < 7; x++) {
      alice.conquer(game.ref(x, 2));
      bob.conquer(game.ref(x, 12));
    }
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
    spawnAirfield(alice, 3, 2);
    const bomber = spawnBomber(alice, 3, 2);
    const destroyer = bob.buildUnit(UnitType.Destroyer, game.ref(10, 2), {
      patrolTile: game.ref(10, 2),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    executeTicks(game, 120);
    expect(bomber.health()).toBeLessThan(800);
  });
});

describe("air force: diplomacy gate and snapshot", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("ordered bomber strike in peace declares war and waits; flies after warning", () => {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(30);
    config.setBirthShieldTicks(0);
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(40, 120), {});
    city.increaseLevel();
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 20);
    // Declaration made, warning running: bomber still on the ground.
    expect(game.warState(alice, bob)).not.toBeNull();
    expect(bomber.tile()).toBe(game.ref(20, 50));
    expect(city.structureDamage()).toBe(0);
    // Warning over: sortie flies and strikes.
    executeTicks(game, 300);
    expect(city.structureDamage()).toBeGreaterThan(0);
  });

  test("snapshot round-trip with airfield, fighter and bomber", async () => {
    spawnAirfield(alice, 20, 50);
    spawnFighter(alice, 20, 50);
    spawnAirfield(bob, 20, 120);
    spawnBomber(bob, 20, 120);
    executeTicks(game, 20);
    await expectSnapshotRoundTrip(game, "big_plains", 20);
  });
});
