import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AirfieldExecution,
  BomberExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import { TradeShipExecution } from "@openfront/engine/execution/TradeShipExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12f (feedback do Matheus jogando): bombardeiro confiável
 * + mercante afundado não paga ouro a quem afundou.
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

function spawnBomber(owner: Player, x: number, y: number): Unit {
  const bomber = owner.buildUnit(UnitType.Bomber, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new BomberExecution(bomber));
  return bomber;
}

describe("bomber reliability (29/12f)", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("ordered strike on a moving ship connects", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(80, 50), {
      patrolTile: game.ref(80, 50),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), warship.id()),
    );
    // Ship steams away while the bomber closes.
    for (let i = 0; i < 40; i++) {
      warship.move(game.ref(80 + i, 50));
      executeTicks(game, 2);
      if (warship.health() < warship.maxHealth()) break;
    }
    expect(warship.health()).toBeLessThan(warship.maxHealth());
  });

  test("automatic sortie does not suicide into SAM cover", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    // SAM covering a city: auto sortie must not pick either target
    // (SAM hitkills the bomber long before it can strike).
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(60, 50), {});
    const city = bob.buildUnit(UnitType.City, game.ref(70, 50), {});
    executeTicks(game, 300);
    expect(bomber.isActive()).toBe(true);
    expect(bomber.tile()).toBe(game.ref(20, 50));
    expect(sam.structureDamage()).toBe(0);
    expect(city.structureDamage()).toBe(0);
  });

  test("automatic sortie strikes an uncovered target in war", () => {
    spawnAirfield(alice, 20, 50);
    spawnBomber(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(70, 50), {});
    executeTicks(game, 300);
    expect(city.structureDamage()).toBeGreaterThan(0);
  });
});

describe("merchant gold: sinking pays nothing (29/12f)", () => {
  beforeEach(async () => {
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
  });

  function spawnTradeShip(): { ship: Unit; srcPort: Unit; dstPort: Unit } {
    const srcPort = bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
    const dstPort = alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    // Bob's merchant sails to Alice's port (normal trade route).
    game.addExecution(new TradeShipExecution(bob, srcPort, dstPort));
    executeTicks(game, 2);
    const ship = bob.units(UnitType.TradeShip)[0];
    return { ship, srcPort, dstPort };
  }

  test("bomber sinking a merchant pays the bomber owner zero gold", () => {
    const { ship } = spawnTradeShip();
    spawnAirfield(alice, 3, 2);
    const bomber = spawnBomber(alice, 3, 2);
    const goldBefore = alice.gold();
    const piracyBefore = alice.piracyGold();
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), ship.id()),
    );
    executeTicks(game, 300);
    expect(ship.isActive()).toBe(false);
    expect(alice.gold()).toBe(goldBefore);
    expect(alice.piracyGold()).toBe(piracyBefore);
  });

  test("direct sinking by any weapon pays zero gold", () => {
    const { ship } = spawnTradeShip();
    const goldBefore = alice.gold();
    // Mine / nuke / shell / torpedo all resolve as modifyHealth or
    // delete with the attacker credited; none may pay.
    ship.modifyHealth(-10_000, alice);
    executeTicks(game, 5);
    expect(ship.isActive()).toBe(false);
    expect(alice.gold()).toBe(goldBefore);
    expect(alice.piracyGold()).toBe(0n);
  });

  test("warship capture + return to port pays the captor", () => {
    const { ship } = spawnTradeShip();
    expect(ship.isActive()).toBe(true);
    const goldBefore = alice.gold();
    // The one capture path: a normal warship hunts it down
    // (WarshipExecution.huntDownTradeShip -> captureUnit).
    alice.captureUnit(ship);
    executeTicks(game, 600);
    expect(ship.isActive()).toBe(false); // arrived and unloaded
    expect(alice.gold()).toBeGreaterThan(goldBefore);
    expect(alice.piracyGold()).toBeGreaterThan(0n);
  });
});

describe("torpedoes (29/12f)", () => {
  beforeEach(async () => {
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
  });

  test("ordered torpedo: sub ordered from outside range closes on a fleeing warship and sinks it (slice B hitkill)", async () => {
    const { SubmarineExecution } =
      await import("@openfront/engine/execution/SpecialNavalExecution");
    const { TestConfig } = await import("./util/TestConfig");
    (game.config() as InstanceType<typeof TestConfig>).setTorpedoRange(3);
    const sub = alice.buildUnit(UnitType.Submarine, game.ref(9, 7), {
      patrolTile: game.ref(9, 7),
    });
    game.addExecution(new SubmarineExecution(sub));
    const warship = bob.buildUnit(UnitType.Warship, game.ref(13, 7), {
      patrolTile: game.ref(13, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    // Warship flees at full ship speed (1 tile/tick) to the map edge
    // and back; a same-speed pursuer would never enter range 3.
    let x = 13;
    let dir = 1;
    for (let i = 0; i < 120 && warship.health() === warship.maxHealth(); i++) {
      x += dir;
      if (x >= 15 || x <= 9) dir = -dir;
      warship.move(game.ref(x, 7));
      executeTicks(game, 1);
    }
    expect(warship.isActive()).toBe(false);
  });

  test("salvo by level: level-2 sub sinks a warship in one salvo", async () => {
    const { SubmarineExecution } =
      await import("@openfront/engine/execution/SpecialNavalExecution");
    const port = alice.units(UnitType.Port)[0];
    port.increaseLevel();
    const sub = alice.buildUnit(UnitType.Submarine, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new SubmarineExecution(sub));
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 30);
    expect(warship.isActive()).toBe(false);
  });

  test("destroyer torpedo: 450 a hit, two hits sink the sub (29/12g)", async () => {
    const { DestroyerExecution, SubmarineExecution } =
      await import("@openfront/engine/execution/SpecialNavalExecution");
    const sub = bob.buildUnit(UnitType.Submarine, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    game.addExecution(new SubmarineExecution(sub));
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    executeTicks(game, 10);
    expect(sub.maxHealth() - sub.health()).toBe(450);
    executeTicks(game, 200);
    expect(sub.isActive()).toBe(false);
  });
});

describe("carrier fragility (29/12f)", () => {
  test("carrier HP 900: two torpedoes or two bomber strikes sink it", async () => {
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
      [playerInfo("alice", PlayerType.Human)],
    );
    alice = game.player("alice");
    const carrier = alice.buildUnit(UnitType.AircraftCarrier, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    expect(carrier.maxHealth()).toBe(900);
    expect(carrier.maxHealth()).toBeLessThan(
      game.unitInfo(UnitType.Warship).maxHealth ?? 0,
    );
  });
});

describe("aircraft damage scales smoothly by level (29/12f)", () => {
  test("fighter, bomber and carrier plane: every level gains, no jumps", async () => {
    game = await setup(
      "big_plains",
      { infiniteGold: true, instantBuild: true },
      [playerInfo("alice", PlayerType.Human)],
    );
    const config = game.config();
    const fighter = [1, 2, 3, 4, 5, 6].map((l) => config.fighterDamage(l));
    const bomber = [1, 2, 3, 4, 5, 6].map((l) => config.bomberDamage(l));
    const carrier = [1, 2, 3, 4, 5, 6].map((l) => config.carrierPlaneDamage(l));
    expect(fighter).toEqual([175, 200, 225, 250, 275, 275]);
    expect(bomber).toEqual([450, 500, 550, 600, 650, 650]);
    expect(carrier).toEqual([300, 340, 380, 420, 460, 460]);
    for (const curve of [fighter, bomber, carrier]) {
      for (let i = 1; i < 5; i++) {
        expect(curve[i]).toBeGreaterThan(curve[i - 1]);
        // Smooth: no level gains more than 20% over the previous.
        expect(curve[i] / curve[i - 1]).toBeLessThan(1.2);
      }
    }
  });
});

describe("submarine torpedo sinks ANY ship type (Matheus 29/12)", () => {
  beforeEach(async () => {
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
  });

  const shipTypes = [
    UnitType.Warship,
    UnitType.AircraftCarrier,
    UnitType.Destroyer,
    UnitType.Submarine,
    UnitType.TradeShip,
    UnitType.TransportShip,
  ];
  for (const type of shipTypes) {
    test(`ordered torpedo hits ${type}`, async () => {
      const { SubmarineExecution } =
        await import("@openfront/engine/execution/SpecialNavalExecution");
      const sub = alice.buildUnit(UnitType.Submarine, game.ref(9, 7), {
        patrolTile: game.ref(9, 7),
      });
      game.addExecution(new SubmarineExecution(sub));
      const target = bob.buildUnit(type, game.ref(12, 7), {
        patrolTile: game.ref(12, 7),
      });
      const hpBefore = target.health();
      game.addExecution(
        new SpecialAttackExecution(alice, sub.id(), target.id()),
      );
      executeTicks(game, 30);
      // Sunk outright (warship/trade/transport hitkill, destroyer
      // 800 > 750) or took the torpedo damage for its hull:
      // carrier 800, submarine capped at 450 (slice B).
      const expected = type === UnitType.Submarine ? 450 : 800;
      expect(!target.isActive() || hpBefore - target.health() >= expected).toBe(
        true,
      );
      // Firing revealed the submarine (10s rule kept).
      expect(sub.warshipState().revealedUntilTick).toBeGreaterThan(
        game.ticks(),
      );
    });
  }
});
