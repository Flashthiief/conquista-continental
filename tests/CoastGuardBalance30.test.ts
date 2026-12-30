import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { ShellExecution } from "@openfront/engine/execution/ShellExecution";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Balanceamento 30/12 (Matheus): a guarda costeira (warship
 * normal) causava dano demais no destroyer. Canhão dela agora
 * vale 40% contra destroyer (80-120, era 200-300) e 50% contra
 * carrier (100-150); resto intacto. Uma perde feio, três ainda
 * ameaçam.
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
});

function shellDamage(targetType: UnitType): number[] {
  const target = bob.buildUnit(targetType, game.ref(12, 7), {
    patrolTile: game.ref(12, 7),
  } as never);
  const shooter = alice.buildUnit(UnitType.Warship, game.ref(9, 7), {
    patrolTile: game.ref(9, 7),
  });
  const damages: number[] = [];
  for (let i = 0; i < 60; i++) {
    const shell = new ShellExecution(game.ref(9, 7), alice, shooter, target);
    shell.init(game, game.ticks() + i);
    damages.push(shell.getEffectOnTargetForTesting());
  }
  return damages;
}

describe("coast guard shell balance (30/12)", () => {
  test("shell vs destroyer 80-120, vs carrier 100-150, vs warship unchanged", () => {
    for (const d of shellDamage(UnitType.Destroyer)) {
      expect(d).toBeGreaterThanOrEqual(80);
      expect(d).toBeLessThanOrEqual(120);
    }
    for (const d of shellDamage(UnitType.AircraftCarrier)) {
      expect(d).toBeGreaterThanOrEqual(100);
      expect(d).toBeLessThanOrEqual(150);
    }
    for (const d of shellDamage(UnitType.Warship)) {
      expect(d).toBeGreaterThanOrEqual(200);
      expect(d).toBeLessThanOrEqual(300);
    }
  });

  test("1 coast guard loses badly to a destroyer", () => {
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
    // Loses badly: destroyer keeps at least a third of its hull.
    expect(destroyer.health()).toBeGreaterThanOrEqual(250);
  });

  test("3 coast guards no longer threaten a destroyer (slice B torpedo hitkill)", () => {
    const destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(9, 7), {
      patrolTile: game.ref(9, 7),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    const warships = [11, 13, 15].map((x) => {
      const w = bob.buildUnit(UnitType.Warship, game.ref(x, 7), {
        patrolTile: game.ref(x, 7),
      });
      game.addExecution(new WarshipExecution(w));
      return w;
    });
    let ticks = 0;
    while (
      destroyer.isActive() &&
      warships.some((w) => w.isActive()) &&
      ticks < 600
    ) {
      executeTicks(game, 10);
      ticks += 10;
    }
    // Slice B supersedes the pack-30 balance: one torpedo sinks
    // each coast guard, so three of them die to three torpedoes
    // (~10s) before their reduced shells can sink the destroyer.
    expect(destroyer.isActive()).toBe(true);
    expect(warships.every((w) => !w.isActive())).toBe(true);
  });
});
