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
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Pack 30/12, slice B (item 4): an airfield inside enemy SAM
 * range — planes do not auto-launch to attack, they wait on the
 * ground (where SAMs cannot target them). Ordered sorties still
 * launch, and a fighter's AtomBomb interception from the covered
 * airfield keeps working. big_plains is 200x200 all land; SAM
 * level-1 range is 70, so bob's SAM at (80,50) covers alice's
 * airfield at (20,50).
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

/** Enemy SAM covering alice's airfield at (20,50). No execution:
 *  the hold is about the radius, not about being shot at. */
function enemySamCoveringAirfield(): Unit {
  const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(35, 50), {});
  sam.setUnderConstruction(false);
  return sam;
}

describe("airfield under enemy SAM: no auto-launch (slice B)", () => {
  test("bomber waits instead of an automatic sortie, launches when SAM is gone", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    const sam = enemySamCoveringAirfield();
    // Factory inside bomber range of the base but outside the
    // SAM's own cover, so only the airfield hold can stop it.
    const factory = bob.buildUnit(UnitType.Factory, game.ref(20, 120), {});
    executeTicks(game, 100);
    expect(bomber.warshipState().state).toBe("docked");
    expect(bomber.tile()).toBe(game.ref(20, 50));
    expect(factory.structureDamage()).toBe(0);

    // SAM destroyed: the automatic sortie resumes on its own.
    sam.delete(false);
    executeTicks(game, 200);
    expect(factory.structureDamage()).toBeGreaterThan(0);
  });

  test("ordered bomber sortie still launches under enemy SAM cover", () => {
    spawnAirfield(alice, 20, 50);
    const bomber = spawnBomber(alice, 20, 50);
    enemySamCoveringAirfield();
    const factory = bob.buildUnit(UnitType.Factory, game.ref(20, 120), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), factory.id()),
    );
    executeTicks(game, 200);
    expect(factory.structureDamage()).toBeGreaterThan(0);
  });

  test("fighter ronda waits under enemy SAM cover, resumes when SAM is gone", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const sam = enemySamCoveringAirfield();
    // Well past the 200-tick standby: no ronda while covered.
    executeTicks(game, 300);
    expect(fighter.warshipState().state).toBe("docked");
    expect(fighter.tile()).toBe(game.ref(20, 50));

    sam.delete(false);
    executeTicks(game, 60);
    expect(fighter.warshipState().state).toBe("patrolling");
  });

  test("fighter AtomBomb scramble still launches from a covered airfield", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    enemySamCoveringAirfield();
    const bomb = bob.buildUnit(UnitType.AtomBomb, game.ref(60, 50), {
      targetTile: game.ref(20, 50),
      trajectory: [],
    });
    executeTicks(game, 100);
    expect(bomb.isActive()).toBe(false);
    expect(fighter.isActive()).toBe(true);
  });

  test("own SAM covering the airfield does not hold planes", () => {
    spawnAirfield(alice, 20, 50);
    const fighter = spawnFighter(alice, 20, 50);
    const sam = alice.buildUnit(UnitType.SAMLauncher, game.ref(35, 50), {});
    sam.setUnderConstruction(false);
    executeTicks(game, 300);
    expect(fighter.warshipState().state).toBe("patrolling");
  });
});
