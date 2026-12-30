import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AircraftCarrierExecution,
  DestroyerExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12h (Matheus testando):
 * - avião do porta-aviões atacava cidade/unidade costeira sem dano;
 * - toda unidade ofensiva pode destruir navio de transporte
 *   (camuflada só com ordem — submarino já era assim).
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupNaval(): Promise<void> {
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
}

function spawnCarrier(owner: Player, x: number, y: number): Unit {
  const carrier = owner.buildUnit(UnitType.AircraftCarrier, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new AircraftCarrierExecution(carrier));
  return carrier;
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

describe("carrier plane strike damage (29/12h)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("strike on a coastal port deals visible structure damage; city ignored", () => {
    const city = bob.buildUnit(UnitType.City, game.ref(5, 12), {});
    const port = bob.units(UnitType.Port)[0];
    port.increaseLevel();
    spawnCarrier(alice, 9, 7);
    executeTicks(game, 30);
    // 300 strike x3 vs structures = 900 of 1000 points on the PORT.
    expect(port.structureDamage()).toBe(900);
    // Ground attack is the bomber's job: city never targeted.
    expect(city.structureDamage()).toBe(0);
  });

  test("strike on a moving coastal unit connects at release range", () => {
    const warship = bob.buildUnit(UnitType.Warship, game.ref(14, 7), {
      patrolTile: game.ref(14, 7),
    });
    spawnCarrier(alice, 9, 7);
    for (let i = 0; i < 20 && warship.health() === warship.maxHealth(); i++) {
      warship.move(game.ref(14, 7 + (i % 5)));
      executeTicks(game, 1);
    }
    expect(warship.health()).toBe(warship.maxHealth() - 450);
  });
});

describe("transport ship is a valid target (29/12h)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("destroyer torpedoes a transport automatically in active war", () => {
    // Test config runs classic rules (strong diplomacy off), which
    // the automatic torpedo treats like active war.
    const transport = bob.buildUnit(
      UnitType.TransportShip,
      game.ref(12, 7),
      { troops: 100 },
    );
    spawnDestroyer(alice, 10, 7);
    // In war the destroyer engages the transport on its own.
    for (let i = 0; i < 30 && transport.isActive(); i++) {
      executeTicks(game, 10);
    }
    expect(transport.isActive()).toBe(false);
  });
});
