import {
  destroyerNukeCooldownTicks,
  Difficulty,
  PlayerInfo,
  PlayerType,
  UnitType,
  WarshipState,
} from "@openfront/engine-api/game/GameTypes";
import { DestroyerNukeExecution } from "@openfront/engine/execution/DestroyerNukeExecution";
import { PlantMineExecution } from "@openfront/engine/execution/PlantMineExecution";
import { isSeaTile } from "@openfront/engine/execution/SeaNavigation";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  DestroyerExecution,
  NavalMineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { destroyerNukeButtonState } from "../src/client/controllers/SpecialUnitCommands";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12d — feedback do Matheus jogando:
 * 1. Destroyer atom-bomb reload was far too long at 4 min: now 60s
 *    at naval level 1, shrinking with the home-port level
 *    (60/50/40/30/20s for levels 1/2/3/4/5+).
 * 2. Mines planted near enemy destroyers were erased instantly
 *    (sonar 75, clear from 50 every 3s) and never worked. Now:
 *    auto-sweep starts at 40, clears from 25, one mine per 10s
 *    per destroyer, and a freshly planted mine settles for 10s —
 *    armed and detonating, but not sweepable yet. The destroyer
 *    stays the counter; it just has to work exposed.
 *
 * Map half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
 * The world-map test uses open Atlantic tiles.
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

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function spawnMine(
  owner: Player,
  x: number,
  y: number,
  sweepableInTicks = 0,
): Unit {
  const mine = owner.buildUnit(UnitType.NavalMine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  if (sweepableInTicks > 0) {
    mine.updateWarshipState({
      mineSweepableTick: game.ticks() + sweepableInTicks,
    });
  }
  game.addExecution(new NavalMineExecution(mine));
  return mine;
}

describe("rodada 29/12d: destroyer nuke reload ladder", () => {
  test("60/50/40/30/20s for naval levels 1-5+, clamped", () => {
    expect(destroyerNukeCooldownTicks(1)).toBe(600);
    expect(destroyerNukeCooldownTicks(2)).toBe(500);
    expect(destroyerNukeCooldownTicks(3)).toBe(400);
    expect(destroyerNukeCooldownTicks(4)).toBe(300);
    expect(destroyerNukeCooldownTicks(5)).toBe(200);
    expect(destroyerNukeCooldownTicks(9)).toBe(200);
    expect(destroyerNukeCooldownTicks(0)).toBe(600);
  });

  test("button shows the reload of the destroyer's current level", () => {
    const lvl1 = destroyerNukeButtonState(
      { navalLevel: 1 } as WarshipState,
      10_000_000n,
      0,
    );
    expect(lvl1.reloadSeconds).toBe(60);
    const lvl3 = destroyerNukeButtonState(
      { navalLevel: 3 } as WarshipState,
      10_000_000n,
      0,
    );
    expect(lvl3.reloadSeconds).toBe(40);
    expect(
      destroyerNukeButtonState(undefined, 10_000_000n, 0).reloadSeconds,
    ).toBe(60);
  });

  test("a level-3 destroyer stamps a 40s reload on launch", async () => {
    game = await setup("big_plains", { instantBuild: true }, [
      new PlayerInfo("alice", PlayerType.Human, "alice", "alice"),
      playerInfo("bob", PlayerType.Human),
    ]);
    alice = game.player("alice");
    bob = game.player("bob");
    for (let x = 95; x < 106; x++) {
      for (let y = 5; y < 16; y++) bob.conquer(game.ref(x, y));
    }
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(10, 10), {
      patrolTile: game.ref(10, 10),
    });
    destroyer.updateWarshipState({ navalLevel: 3 });
    alice.setGold(10_000_000n);
    game.addExecution(
      new DestroyerNukeExecution(alice, destroyer.id(), game.ref(100, 10)),
    );
    executeTicks(game, 3);
    expect(alice.units(UnitType.AtomBomb)).toHaveLength(1);
    const ready = destroyer.warshipState().nukeLaunchReadyTick!;
    expect(ready - game.ticks()).toBeGreaterThan(400 - 10);
    expect(ready - game.ticks()).toBeLessThanOrEqual(400);
  });
});

describe("rodada 29/12d: mines that survive being planted", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("numbers: detect 40, clear 25, 10s per mine, 10s settle", () => {
    const config = game.config();
    expect(config.destroyerSonarRange()).toBe(95);
    expect(config.destroyerMineDetectRange()).toBe(40);
    expect(config.destroyerMineClearRange()).toBe(25);
    expect(config.destroyerMineClearCooldown()).toBe(100);
    expect(config.navalMineSettleTicks()).toBe(100);
  });

  test("planting stamps the settle window on the mine", () => {
    const destroyer = spawnDestroyer(alice, 9, 2);
    executeTicks(game, 2);
    game.addExecution(
      new PlantMineExecution(alice, destroyer.id(), game.ref(14, 2)),
    );
    for (
      let i = 0;
      i < 30 && alice.units(UnitType.NavalMine).length === 0;
      i++
    ) {
      executeTicks(game, 1);
    }
    const mines = alice.units(UnitType.NavalMine);
    expect(mines).toHaveLength(1);
    const sweepable = mines[0].warshipState().mineSweepableTick!;
    expect(sweepable - game.ticks()).toBeGreaterThan(100 - 5);
    expect(sweepable - game.ticks()).toBeLessThanOrEqual(100);
  });

  test("enemy destroyer alongside cannot sweep a settling mine, then can", () => {
    const mine = spawnMine(alice, 11, 7, 100);
    spawnDestroyer(bob, 10, 7);
    executeTicks(game, 50);
    expect(mine.isActive()).toBe(true);
    // Settle ends at +100; the destroyer is right there and sweeps.
    executeTicks(game, 80);
    expect(mine.isActive()).toBe(false);
  });

  test("a settling mine already detonates on a passing warship", () => {
    const mine = spawnMine(alice, 11, 7, 100);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 2);
    expect(warship.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
  });

  test("ordered clear holds exposed during settle, sweeps after", () => {
    const mine = spawnMine(bob, 11, 7, 100);
    const destroyer = spawnDestroyer(alice, 10, 7);
    game.addExecution(
      new SpecialAttackExecution(alice, destroyer.id(), mine.id()),
    );
    executeTicks(game, 50);
    expect(mine.isActive()).toBe(true);
    executeTicks(game, 80);
    expect(mine.isActive()).toBe(false);
  });

  test("one mine per 10s: a field holds a lone sweeper", () => {
    const first = spawnMine(bob, 11, 7);
    const second = spawnMine(bob, 12, 7);
    spawnDestroyer(alice, 10, 7);
    executeTicks(game, 10);
    // Exactly one swept so far; the second waits out the 10s rate.
    expect([first, second].filter((m) => m.isActive())).toHaveLength(1);
    executeTicks(game, 60);
    expect([first, second].filter((m) => m.isActive())).toHaveLength(1);
    executeTicks(game, 80);
    expect(first.isActive()).toBe(false);
    expect(second.isActive()).toBe(false);
  });

  test("world map: no auto-chase from 60, chase and sweep from 30", async () => {
    game = await setup("world", { infiniteGold: true, instantBuild: true }, [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ]);
    alice = game.player("alice");
    bob = game.player("bob");
    expect(isSeaTile(game, game.ref(510, 350))).toBe(true);
    expect(isSeaTile(game, game.ref(570, 350))).toBe(true);
    expect(isSeaTile(game, game.ref(540, 350))).toBe(true);

    // 60 tiles away: inside the old 75 sonar, outside the new 40
    // mine-detect range — the destroyer does not come running.
    const farMine = bob.buildUnit(UnitType.NavalMine, game.ref(570, 350), {
      patrolTile: game.ref(570, 350),
    });
    game.addExecution(new NavalMineExecution(farMine));
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(510, 350), {
      patrolTile: game.ref(510, 350),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    executeTicks(game, 10);
    expect(farMine.isActive()).toBe(true);

    // 30 tiles away: detected, destroyer closes to clear range 25
    // and sweeps — the counter still works, just up close.
    const nearMine = bob.buildUnit(UnitType.NavalMine, game.ref(540, 350), {
      patrolTile: game.ref(540, 350),
    });
    game.addExecution(new NavalMineExecution(nearMine));
    executeTicks(game, 60);
    expect(nearMine.isActive()).toBe(false);
  }, 60_000);
});
