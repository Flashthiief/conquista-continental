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
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12k (Matheus): bombardeiro bombardeia qualquer
 * estrutura/unidade, menos SAM (o counter dele). Golpe preciso:
 * dano só no alvo, sem área irradiada como míssil.
 */

let game: Game;
let alice: Player;
let bob: Player;

beforeEach(async () => {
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
});

function spawnBomber(): Unit {
  const field = alice.buildUnit(UnitType.Airfield, game.ref(20, 50), {});
  game.addExecution(new AirfieldExecution(field));
  const bomber = alice.buildUnit(UnitType.Bomber, game.ref(20, 50), {
    patrolTile: game.ref(20, 50),
  });
  game.addExecution(new BomberExecution(bomber));
  return bomber;
}

function orderStrike(bomber: Unit, target: Unit): void {
  game.addExecution(
    new SpecialAttackExecution(alice, bomber.id(), target.id()),
  );
}

const structureTargets = [
  UnitType.City,
  UnitType.Port,
  UnitType.Factory,
  UnitType.Airfield,
  UnitType.MissileSilo,
  UnitType.DefensePost,
] as const;

describe("bomber targets anything except SAM (29/12k)", () => {
  test.each(structureTargets)(
    "ordered strike damages a %s, neighbour untouched, no fallout",
    (type) => {
      const bomber = spawnBomber();
      const target = bob.buildUnit(type, game.ref(70, 50), {});
      const neighbour = bob.buildUnit(UnitType.Factory, game.ref(72, 50), {});
      const falloutBefore = game.numTilesWithFallout();
      orderStrike(bomber, target);
      executeTicks(game, 100);
      expect(target.structureDamage()).toBeGreaterThan(0);
      expect(neighbour.structureDamage()).toBe(0);
      expect(game.numTilesWithFallout()).toBe(falloutBefore);
    },
  );

  test.each([
    UnitType.Warship,
    UnitType.Destroyer,
    UnitType.AircraftCarrier,
    UnitType.TransportShip,
  ] as const)("ordered strike damages a %s", (type) => {
    const bomber = spawnBomber();
    const target = bob.buildUnit(type, game.ref(70, 50), {
      patrolTile: game.ref(70, 50),
    });
    orderStrike(bomber, target);
    executeTicks(game, 100);
    expect(
      !target.isActive() || target.health() < target.maxHealth(),
    ).toBe(true);
  });

  test("ordered strike on a SAM launcher is refused", () => {
    const bomber = spawnBomber();
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(70, 50), {});
    orderStrike(bomber, sam);
    executeTicks(game, 100);
    expect(sam.structureDamage()).toBe(0);
    expect(bomber.isActive()).toBe(true);
    expect(bomber.tile()).toBe(game.ref(20, 50));
  });

  test("automatic sortie picks a factory, never the SAM beside it", () => {
    spawnBomber();
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(120, 50), {});
    const factory = bob.buildUnit(UnitType.Factory, game.ref(70, 50), {});
    executeTicks(game, 100);
    expect(factory.structureDamage()).toBeGreaterThan(0);
    expect(sam.structureDamage()).toBe(0);
  });
});
