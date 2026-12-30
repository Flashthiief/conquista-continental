import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12g (Matheus: "Destroyers tem torpedos tambem" + "o dano
 * do torpedo aumente"): destroyer torpedoes ANY ship — ordered by
 * the player against any hull, automatic in an active war against
 * military ships (carrier first, never a trade ship on its own).
 * Damage: destroyer 200 -> 300 (6s reload), submarine 500 -> 650
 * (the stealth specialist stays stronger).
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
  alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
  bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
});

function spawnDestroyer(owner: Player, x: number, y: number) {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function enableDiplomacy(): void {
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(10);
  config.setBirthShieldTicks(0);
}

describe("destroyer torpedo vs any ship (29/12g)", () => {
  const shipTypes = [
    UnitType.Warship,
    UnitType.AircraftCarrier,
    UnitType.Destroyer,
    UnitType.Submarine,
    UnitType.TradeShip,
    UnitType.TransportShip,
  ];
  for (const type of shipTypes) {
    test(`ordered torpedo hits ${type} for 450`, () => {
      const destroyer = spawnDestroyer(alice, 9, 7);
      const target = bob.buildUnit(type, game.ref(12, 7), {
        patrolTile: game.ref(12, 7),
      });
      const hpBefore = target.health();
      game.addExecution(
        new SpecialAttackExecution(alice, destroyer.id(), target.id()),
      );
      executeTicks(game, 5);
      // Sunk outright (trade/transport) or took the full 450 torpedo.
      expect(!target.isActive() || hpBefore - target.health() >= 450).toBe(
        true,
      );
      // Reload is visible to the client (barra "Recarregando arma").
      expect(destroyer.warshipState().weaponReadyTick).toBeGreaterThan(
        game.ticks(),
      );
    });
  }

  test("no automatic torpedo in peacetime", () => {
    enableDiplomacy();
    spawnDestroyer(alice, 9, 7);
    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 10);
    expect(carrier.health()).toBe(900);
  });

  test("automatic torpedo in active war, carrier first, no order needed", () => {
    enableDiplomacy();
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    expect(game.isWarActive(alice, bob)).toBe(true);
    const destroyer = spawnDestroyer(alice, 9, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(11, 7), {
      patrolTile: game.ref(11, 7),
    });
    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(13, 7), {
      patrolTile: game.ref(13, 7),
    });
    executeTicks(game, 5);
    expect(carrier.health()).toBe(900 - 450);
    expect(warship.health()).toBe(1000 - 60); // fast cannon only (pack 30/12); torpedo went to the carrier
    expect(destroyer.isActive()).toBe(true);
  });

  test("automatic torpedo never wastes itself on a trade ship", () => {
    enableDiplomacy();
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    spawnDestroyer(alice, 9, 7);
    const trade = bob.buildUnit(UnitType.TradeShip, game.ref(11, 7), {
      targetUnit: bob.units(UnitType.Port)[0],
    });
    executeTicks(game, 10);
    expect(trade.isActive()).toBe(true);
    expect(trade.health()).toBe(trade.maxHealth());
  });

  test("breakpoints: sub 800 specialist, destroyer 450 (29/12j)", () => {
    const config = game.config();
    expect(config.submarineTorpedoDamage()).toBe(800);
    expect(config.destroyerTorpedoDamage()).toBe(450);
    expect(config.destroyerTorpedoCooldown()).toBe(50);
    // Slice B damage table: warship/trade/transport hitkill,
    // submarine capped at 450, carrier/destroyer base damage.
    const shots = (base: number, type: UnitType, hp: number) =>
      Math.ceil(hp / config.torpedoDamage(base, type, hp));
    const hulls: [UnitType, number][] = [
      [UnitType.Warship, 1000],
      [UnitType.AircraftCarrier, 900],
      [UnitType.Destroyer, 750],
      [UnitType.Submarine, 500],
    ];
    // Submarine torpedo: warship 1, carrier 2, destroyer 1, submarine 2.
    expect(hulls.map(([t, hp]) => shots(800, t, hp))).toEqual([1, 2, 1, 2]);
    // Destroyer torpedo: warship 1, carrier 2, destroyer 2, submarine 2.
    expect(hulls.map(([t, hp]) => shots(450, t, hp))).toEqual([1, 2, 2, 2]);
  });
});
