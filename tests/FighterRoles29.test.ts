import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AirfieldExecution,
  BomberExecution,
  EscortToggleExecution,
  FighterExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { ShellExecution } from "@openfront/engine/execution/ShellExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12k (Matheus): caça com função — escolta de
 * bombardeiro, scramble contra bomba atômica sem SAM, revide ao
 * navio que atirou e ronda em ciclo com reabastecimento.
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

function spawnAirfield(owner: Player, x: number, y: number, level = 1): Unit {
  const field = owner.buildUnit(UnitType.Airfield, game.ref(x, y), {});
  for (let i = 1; i < level; i++) field.increaseLevel();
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

describe("fighter roles (29/12k)", () => {
  test("fighter starts docked on the ground, then flies a ronda and returns", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    executeTicks(game, 50);
    expect(fighter.warshipState().state).toBe("docked");
    expect(fighter.tile()).toBe(game.ref(20, 50));
    // Standby ends: ronda airborne.
    executeTicks(game, 250);
    expect(fighter.warshipState().state).toBe("patrolling");
    // Ronda ends: back home docked to refuel.
    executeTicks(game, 350);
    expect(fighter.tile()).toBe(game.ref(20, 50));
    expect(fighter.warshipState().state).toBe("docked");
  });

  test("scramble: docked fighter intercepts an atom bomb with no SAM cover", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const bomb = bob.buildUnit(UnitType.AtomBomb, game.ref(60, 50), {
      targetTile: game.ref(20, 50),
      trajectory: [],
    });
    executeTicks(game, 100);
    expect(bomb.isActive()).toBe(false);
    expect(fighter.isActive()).toBe(true);
  });

  test("no scramble when a SAM covers the bomb", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const sam = alice.buildUnit(UnitType.SAMLauncher, game.ref(45, 50), {});
    sam.setUnderConstruction(false);
    executeTicks(game, 190); // fighter on standby
    sam.setUnderConstruction(false);
    const bomb = bob.buildUnit(UnitType.AtomBomb, game.ref(60, 50), {
      targetTile: game.ref(20, 50),
      trajectory: [],
    });
    executeTicks(game, 5);
    // SAM owns this intercept; the fighter stays on the ground.
    expect(fighter.warshipState().state).toBe("docked");
    expect(fighter.tile()).toBe(game.ref(20, 50));
  });

  test("escort: free fighter launches with the bomber sortie", () => {
    spawnAirfield(alice, 20, 50, 3);
    const fighter = spawnFighter(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(90, 50), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 30);
    expect(fighter.warshipState().escortBomberId).toBe(bomber.id());
    expect(fighter.tile()).not.toBe(game.ref(20, 50));
    executeTicks(game, 200);
    expect(city.structureDamage()).toBeGreaterThan(0);
  });

  test("escort toggled off: bomber flies alone", () => {
    spawnAirfield(alice, 20, 50, 3);
    const fighter = spawnFighter(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    game.addExecution(new EscortToggleExecution(alice, bomber.id()));
    executeTicks(game, 2);
    expect(bomber.warshipState().escortEnabled).toBe(false);
    const city = bob.buildUnit(UnitType.City, game.ref(90, 50), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 30);
    expect(fighter.warshipState().escortBomberId).toBeUndefined();
  });

  test("revide: fighter answers only the ship that shot it", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(45, 50), {
      patrolTile: game.ref(45, 50),
    });
    const bystander = bob.buildUnit(UnitType.Warship, game.ref(48, 55), {
      patrolTile: game.ref(48, 55),
    });
    // Ronda airborne first, then the warship shells the fighter.
    executeTicks(game, 260);
    game.addExecution(
      new ShellExecution(warship.tile(), bob, warship, fighter),
    );
    executeTicks(game, 200);
    expect(fighter.health()).toBeLessThan(fighter.maxHealth());
    expect(warship.health()).toBeLessThan(warship.maxHealth());
    expect(bystander.health()).toBe(bystander.maxHealth());
  });
});

describe("docked aircraft (29/12k)", () => {
  test("docked bomber takes no direct shell damage and dies with its base", () => {
    const field = spawnAirfield(alice, 20, 50, 3);
    const bomber = spawnFighter(alice, 20, 50);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(45, 50), {
      patrolTile: game.ref(45, 50),
    });
    executeTicks(game, 5);
    expect(bomber.warshipState().state).toBe("docked");
    game.addExecution(
      new ShellExecution(warship.tile(), bob, warship, bomber),
    );
    executeTicks(game, 60);
    expect(bomber.health()).toBe(bomber.maxHealth());
    // Kill the base: the parked bomber dies with it, no rebase.
    spawnAirfield(alice, 30, 50, 3);
    field.delete(false);
    executeTicks(game, 10);
    expect(bomber.isActive()).toBe(false);
  });

  test("airborne bomber rebases when its base falls", () => {
    const field = spawnAirfield(alice, 20, 50, 3);
    spawnAirfield(alice, 30, 50, 3);
    const bomber = spawnBomber(alice, 20, 50);
    const city = bob.buildUnit(UnitType.City, game.ref(90, 50), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );
    executeTicks(game, 20);
    field.delete(false);
    executeTicks(game, 300);
    expect(bomber.isActive()).toBe(true);
  });
});
