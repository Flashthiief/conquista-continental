import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12j (Matheus testando): "destroyers estão tomando pau
 * de navio normal" + "torpedos não estão chegando até o alvo".
 * Destroyer torpedo 300 -> 450 (5s reload), submarine 650 -> 800,
 * destroyer HP 650 -> 750, and the destroyer now closes to
 * torpedo range in war instead of patrol-wandering under shell
 * fire from 130 tiles. The torpedo FX lead is covered in
 * tests/client/CombatFx.test.ts.
 */

let game: Game;
let alice: Player;
let bob: Player;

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

describe("destroyer vs warship duel (29/12j)", () => {
  test("numbers: destroyer 450/5s HP 750, submarine 800 specialist", () => {
    const config = game.config();
    expect(config.destroyerTorpedoDamage()).toBe(450);
    expect(config.destroyerTorpedoCooldown()).toBe(50);
    expect(config.submarineTorpedoDamage()).toBe(800);
    expect(game.unitInfo(UnitType.Destroyer).maxHealth).toBe(750);
    // Slice B damage table (hitkill vs coast guard, cap vs sub).
    const shots = (base: number, type: UnitType, hp: number) =>
      Math.ceil(hp / config.torpedoDamage(base, type, hp));
    const hulls: [UnitType, number][] = [
      [UnitType.Warship, 1000],
      [UnitType.AircraftCarrier, 900],
      [UnitType.Destroyer, 750],
      [UnitType.Submarine, 500],
    ];
    // Destroyer torpedoes: warship 1, carrier 2, destroyer 2, sub 2.
    expect(hulls.map(([t, hp]) => shots(450, t, hp))).toEqual([1, 2, 2, 2]);
    // Submarine torpedoes: warship 1, carrier 2, destroyer 1, sub 2.
    expect(hulls.map(([t, hp]) => shots(800, t, hp))).toEqual([1, 2, 1, 2]);
  });

  test("straight duel at close range: the expensive destroyer wins", () => {
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(9, 7), {
      patrolTile: game.ref(9, 7),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    const warship = bob.buildUnit(UnitType.Warship, game.ref(13, 7), {
      patrolTile: game.ref(13, 7),
    });
    game.addExecution(new WarshipExecution(warship));

    let ticks = 0;
    while (warship.isActive() && destroyer.isActive() && ticks < 600) {
      executeTicks(game, 10);
      ticks += 10;
    }
    expect(warship.isActive()).toBe(false);
    expect(destroyer.isActive()).toBe(true);
  });
});

describe("naval blockade capture (29/12j)", () => {
  async function anchoredDestroyer() {
    const { DefensiveLineExecution } =
      await import("@openfront/engine/execution/DefensiveLineExecution");
    const config = game.config() as import("./util/TestConfig").TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10);
    config.setBirthShieldTicks(0);
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    game.addExecution(new DefensiveLineExecution(alice, destroyer.id()));
    executeTicks(game, 2);
    expect(destroyer.warshipState().defensiveLineAnchor).toBeDefined();
    return destroyer;
  }

  function merchant(owner: Player, x: number) {
    const port = owner.buildUnit(UnitType.Port, game.ref(7, 12), {});
    return owner.buildUnit(UnitType.TradeShip, game.ref(x, 7), {
      targetUnit: port,
    });
  }

  test("enemy merchant crossing the line in war is captured", async () => {
    await anchoredDestroyer();
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    expect(game.isWarActive(alice, bob)).toBe(true);
    const ship = merchant(bob, 12);
    executeTicks(game, 5);
    expect(ship.owner()).toBe(alice);
  });

  test("neutral merchant in peacetime passes, never captured", async () => {
    await anchoredDestroyer();
    const ship = merchant(bob, 12);
    executeTicks(game, 30);
    expect(ship.owner()).toBe(bob);
    expect(ship.health()).toBe(ship.maxHealth());
  });

  test("one capture per destroyer per 20s (no money machine)", async () => {
    await anchoredDestroyer();
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    const first = merchant(bob, 12);
    executeTicks(game, 5);
    expect(first.owner()).toBe(alice);
    const second = merchant(bob, 13);
    executeTicks(game, 30);
    expect(second.owner()).toBe(bob); // cooldown still running
  });
});

describe("blockade passage: peace routes around or returns unpaid (29/12j)", () => {
  async function blockade(radius: number) {
    const { DefensiveLineExecution } =
      await import("@openfront/engine/execution/DefensiveLineExecution");
    const { TradeShipExecution } =
      await import("@openfront/engine/execution/TradeShipExecution");
    const config = game.config() as import("./util/TestConfig").TestConfig;
    config.setStrongDiplomacy(true);
    config.setBirthShieldTicks(0);
    config.setTorpedoRange(radius);
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    game.addExecution(new DefensiveLineExecution(alice, destroyer.id()));
    const src = bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
    const dst = alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    executeTicks(game, 2);
    return { TradeShipExecution, src, dst };
  }

  test("peace merchant detours around the line and still arrives", async () => {
    const { TradeShipExecution, src, dst } = await blockade(2);
    const goldBefore = bob.gold();
    game.addExecution(new TradeShipExecution(bob, src, dst));
    executeTicks(game, 2);
    expect(bob.units(UnitType.TradeShip)).toHaveLength(1);
    let ticks = 0;
    while (bob.units(UnitType.TradeShip).length > 0 && ticks < 400) {
      executeTicks(game, 10);
      ticks += 10;
    }
    // Arrived (paid) and was never captured: peace blockade is
    // passage denial, not piracy.
    expect(bob.units(UnitType.TradeShip)).toHaveLength(0);
    expect(alice.units(UnitType.TradeShip)).toHaveLength(0);
    expect(bob.gold()).toBeGreaterThan(goldBefore);
  });

  test("closed mouth: merchant returns to origin, zero gold", async () => {
    const { TradeShipExecution, src, dst } = await blockade(60);
    const bobGold = bob.gold();
    const aliceGold = alice.gold();
    game.addExecution(new TradeShipExecution(bob, src, dst));
    executeTicks(game, 100);
    expect(bob.units(UnitType.TradeShip)).toHaveLength(0);
    expect(alice.units(UnitType.TradeShip)).toHaveLength(0);
    expect(bob.gold()).toBe(bobGold);
    expect(alice.gold()).toBe(aliceGold);
  });
});
