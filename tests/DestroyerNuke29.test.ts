import {
  DESTROYER_NUKE_COOLDOWN_TICKS,
  DESTROYER_NUKE_COST,
  DESTROYER_NUKE_RANGE,
  PlayerInfo,
  PlayerType,
  UnitType,
  WarshipState,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { IntentSchema } from "@openfront/engine-api/Schemas";
import { DestroyerNukeExecution } from "@openfront/engine/execution/DestroyerNukeExecution";
import { Executor } from "@openfront/engine/execution/ExecutionManager";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { readFileSync } from "fs";
import { join } from "path";
import {
  destroyerNukeButtonState,
  destroyerNukeTargetCheck,
  resolveSpecialClick,
} from "../src/client/controllers/SpecialUnitCommands";
import { playerInfo, setup } from "./util/Setup";
import { roundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12 (Matheus): "destroyers podem lancar bombas atomicas
 * porem com raio limitado".
 *   range 200 tiles (carrier plane 180, SAM max 150, silo global)
 *   cost 1.5M = 2x the silo atom bomb (750k)
 *   cooldown 60s at level 1, faster at higher naval level
 *   (rodada 29/12d; warshipState.nukeLaunchReadyTick)
 * Map big_plains is 200x200 all land; the destroyer unit is placed
 * directly (no DestroyerExecution, so it holds position).
 */

let game: Game;
let alice: Player;
let bob: Player;
let carol: Player;
let destroyer: Unit;

async function setupNuke(
  opts: { diplomacy?: boolean; shieldTicks?: number } = {},
): Promise<void> {
  game = await setup("big_plains", { instantBuild: true }, [
    new PlayerInfo("alice", PlayerType.Human, "alice", "alice"),
    playerInfo("bob", PlayerType.Human),
    playerInfo("carol", PlayerType.Human),
  ]);
  if (opts.diplomacy) {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10); // 1s in tests, 60s real
    config.setBirthShieldTicks(opts.shieldTicks ?? 0);
  }
  alice = game.player("alice");
  bob = game.player("bob");
  carol = game.player("carol");
  for (let x = 5; x < 16; x++) {
    for (let y = 5; y < 16; y++) alice.conquer(game.ref(x, y));
  }
  // Bob holds the target area around (100, 10) and a far corner.
  for (let x = 95; x < 106; x++) {
    for (let y = 5; y < 16; y++) bob.conquer(game.ref(x, y));
  }
  for (let x = 185; x < 196; x++) {
    for (let y = 185; y < 196; y++) bob.conquer(game.ref(x, y));
  }
  for (let x = 45; x < 56; x++) {
    for (let y = 5; y < 16; y++) carol.conquer(game.ref(x, y));
  }
  destroyer = alice.buildUnit(UnitType.Destroyer, game.ref(10, 10), {
    patrolTile: game.ref(10, 10),
  });
  alice.setGold(10_000_000n);
}

function launch(tile = game.ref(100, 10)): void {
  game.addExecution(new DestroyerNukeExecution(alice, destroyer.id(), tile));
  executeTicks(game, 3);
}

function bombs(): Unit[] {
  return alice.units(UnitType.AtomBomb).filter((b) => b.isActive());
}

describe("destroyer nuke 29/12: numbers", () => {
  test("range 200, cost 1.5M (2x silo atom), cooldown 60s at level 1", () => {
    expect(DESTROYER_NUKE_RANGE).toBe(200);
    expect(DESTROYER_NUKE_COST).toBe(1_500_000);
    expect(DESTROYER_NUKE_COOLDOWN_TICKS).toBe(600);
  });

  test("intent schema accepts destroyer_nuke", () => {
    const parsed = IntentSchema.parse({
      type: "destroyer_nuke",
      unitId: 7,
      tile: 1234,
    });
    expect(parsed.type).toBe("destroyer_nuke");
  });
});

describe("destroyer nuke 29/12: launch path", () => {
  beforeEach(async () => {
    await setupNuke();
  });

  test("launches a real AtomBomb in range, charges 1.5M, stamps cooldown", () => {
    const goldBefore = alice.gold();
    launch();
    const inFlight = bombs();
    expect(inFlight).toHaveLength(1);
    expect(inFlight[0].type()).toBe(UnitType.AtomBomb);
    expect(inFlight[0].targetTile()).toBe(game.ref(100, 10));
    expect(alice.gold()).toBe(goldBefore - 1_500_000n);
    const ready = destroyer.warshipState().nukeLaunchReadyTick!;
    expect(ready - game.ticks()).toBeGreaterThan(
      DESTROYER_NUKE_COOLDOWN_TICKS - 10,
    );
    expect(ready - game.ticks()).toBeLessThanOrEqual(
      DESTROYER_NUKE_COOLDOWN_TICKS,
    );
    // No silo was needed or used.
    expect(alice.units(UnitType.MissileSilo)).toHaveLength(0);
  });

  test("the bomb flies and detonates on the target", () => {
    launch();
    expect(bombs()).toHaveLength(1);
    executeTicks(game, 300);
    expect(bombs()).toHaveLength(0);
    expect(game.owner(game.ref(100, 10))).not.toBe(bob);
  });

  test("refuses out of range with a reason, no charge, no cooldown", () => {
    const goldBefore = alice.gold();
    // (190,190) is ~254 tiles from the destroyer at (10,10).
    game.addExecution(
      new DestroyerNukeExecution(alice, destroyer.id(), game.ref(190, 190)),
    );
    const updates = game.executeNextTick();
    executeTicks(game, 2);
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
    expect(destroyer.warshipState().nukeLaunchReadyTick).toBeUndefined();
    const blocked = updates[GameUpdateType.NukeLaunchBlocked] ?? [];
    expect(blocked.length).toBeGreaterThan(0);
    const messages = updates[GameUpdateType.DisplayEvent] ?? [];
    expect(
      messages.some(
        (m) => m.message === "events_display.destroyer_nuke_out_of_range",
      ),
    ).toBe(true);
  });

  test("cooldown blocks a second launch from the same destroyer", () => {
    launch();
    expect(bombs()).toHaveLength(1);
    const goldBefore = alice.gold();
    launch(game.ref(101, 10));
    expect(bombs()).toHaveLength(1);
    expect(alice.gold()).toBe(goldBefore);
  });

  test("insufficient gold refuses without cooldown", () => {
    alice.setGold(1_499_999n);
    launch();
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(1_499_999n);
    expect(destroyer.warshipState().nukeLaunchReadyTick).toBeUndefined();
  });

  test("own territory is refused", () => {
    const goldBefore = alice.gold();
    launch(game.ref(12, 12));
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
  });

  test("allied target is refused outright (no betrayal, alliance intact)", () => {
    alice.createAllianceRequest(carol)?.accept();
    expect(alice.isAlliedWith(carol)).toBe(true);
    const goldBefore = alice.gold();
    launch(game.ref(50, 10)); // carol's tile, in range
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
    expect(alice.isAlliedWith(carol)).toBe(true);
    expect(alice.betrayals()).toBe(0);
  });

  test("blast that would hit an ally is refused, not a betrayal", () => {
    alice.createAllianceRequest(carol)?.accept();
    // Carol's city sits inside the blast of a strike on bob's tile.
    carol.buildUnit(UnitType.City, game.ref(99, 10), {});
    const goldBefore = alice.gold();
    launch(game.ref(100, 10));
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
    expect(alice.isAlliedWith(carol)).toBe(true);
    expect(alice.betrayals()).toBe(0);
  });

  test("intent dispatch builds the execution", () => {
    const exec = new Executor(game, "test-game", undefined).createExec({
      type: "destroyer_nuke",
      unitId: destroyer.id(),
      tile: game.ref(100, 10),
      clientID: "alice",
    });
    expect(exec).toBeInstanceOf(DestroyerNukeExecution);
  });

  test("snapshot round-trip keeps the cooldown on the destroyer", async () => {
    launch();
    expect(bombs()).toHaveLength(1);
    const ready = destroyer.warshipState().nukeLaunchReadyTick;
    const { restored } = await roundTrip(game, "big_plains");
    const restoredDestroyer = restored
      .player("alice")
      .units(UnitType.Destroyer)[0];
    expect(restoredDestroyer.warshipState().nukeLaunchReadyTick).toBe(ready);
  });
});

describe("destroyer nuke 29/12: diplomacy gate", () => {
  test("in peace it declares war and does not launch; after the warning it launches", async () => {
    await setupNuke({ diplomacy: true });
    const goldBefore = alice.gold();
    launch();
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
    expect(destroyer.warshipState().nukeLaunchReadyTick).toBeUndefined();
    const war = game.warState(alice, bob);
    expect(war).not.toBeNull();
    expect(war!.active).toBe(false);

    executeTicks(game, 12); // warning window passes
    expect(game.isWarActive(alice, bob)).toBe(true);
    launch();
    expect(bombs()).toHaveLength(1);
    expect(alice.gold()).toBe(goldBefore - 1_500_000n);
  });

  test("birth shield blocks without declaring war or charging", async () => {
    await setupNuke({ diplomacy: true, shieldTicks: 100_000 });
    expect(game.isBirthShieldProtected(bob)).toBe(true);
    const goldBefore = alice.gold();
    launch();
    expect(bombs()).toHaveLength(0);
    expect(alice.gold()).toBe(goldBefore);
    expect(game.warState(alice, bob)).toBeNull();
  });
});

describe("destroyer nuke 29/12: client command logic", () => {
  test("aim mode resolves any click to the nuke aim outcome", () => {
    expect(
      resolveSpecialClick("destroyer_nuke", {
        hasEnemyTarget: false,
        isWater: false,
      }),
    ).toBe("destroyer_nuke");
    expect(
      resolveSpecialClick("destroyer_nuke", {
        hasEnemyTarget: true,
        isWater: true,
      }),
    ).toBe("destroyer_nuke");
  });

  test("target check: range edge, ally, own, impassable", () => {
    const edge = DESTROYER_NUKE_RANGE * DESTROYER_NUKE_RANGE;
    expect(
      destroyerNukeTargetCheck({
        distSquared: edge,
        targetOwner: "enemy",
        impassable: false,
      }),
    ).toBe("ok");
    expect(
      destroyerNukeTargetCheck({
        distSquared: edge + 1,
        targetOwner: "enemy",
        impassable: false,
      }),
    ).toBe("out_of_range");
    for (const targetOwner of ["self", "friendly"] as const) {
      expect(
        destroyerNukeTargetCheck({
          distSquared: 100,
          targetOwner,
          impassable: false,
        }),
      ).toBe("ally");
    }
    expect(
      destroyerNukeTargetCheck({
        distSquared: 100,
        targetOwner: "neutral",
        impassable: true,
      }),
    ).toBe("impassable");
  });

  test("button state: cost/range shown, gold and cooldown disable", () => {
    const ready = destroyerNukeButtonState(undefined, 10_000_000n, 0);
    expect(ready).toMatchObject({
      disabled: false,
      block: null,
      cost: 1_500_000,
      range: 200,
      cooldownSeconds: 0,
    });
    expect(destroyerNukeButtonState(undefined, 1_000_000n, 0).block).toBe(
      "gold",
    );
    const state = { nukeLaunchReadyTick: 2400 } as WarshipState;
    const cooling = destroyerNukeButtonState(state, 10_000_000n, 0);
    expect(cooling.block).toBe("cooldown");
    expect(cooling.cooldownSeconds).toBe(240);
    // Locally confirmed ready tick counts until the field is packed.
    expect(
      destroyerNukeButtonState(undefined, 10_000_000n, 0, 600).cooldownSeconds,
    ).toBe(60);
  });

  test("PT-BR/EN labels, hints, refusals and tooltip mention the limited range", () => {
    const root = join(__dirname, "..");
    const lang = (name: string) =>
      JSON.parse(readFileSync(join(root, "resources/lang", name), "utf8"));
    for (const name of ["pt-BR.json", "en.json"]) {
      const l = lang(name);
      for (const key of [
        "destroyer_nuke",
        "choose_destroyer_nuke",
        "destroyer_nuke_hint",
        "destroyer_nuke_cooldown",
        "destroyer_nuke_out_of_range",
        "destroyer_nuke_ally_target",
      ]) {
        expect(l.special_commands[key], `${name} ${key}`).toBeTruthy();
      }
      for (const key of [
        "destroyer_nuke_out_of_range",
        "destroyer_nuke_cooldown",
        "destroyer_nuke_ally_target",
        "destroyer_nuke_ally_in_blast",
        "destroyer_nuke_not_enough_gold",
      ]) {
        expect(l.events_display[key], `${name} ${key}`).toBeTruthy();
      }
      expect(l.build_menu.desc.destroyer).toContain("200");
    }
    // Compact button: name + cost only, range lives in the tooltip.
    expect(lang("pt-BR.json").special_commands.destroyer_nuke).toBe(
      "Bomba atômica · {cost}",
    );
    expect(lang("pt-BR.json").build_menu.desc.destroyer).toContain(
      "raio limitado de 200 tiles",
    );
    expect(lang("en.json").build_menu.desc.destroyer).toContain(
      "limited 200-tile range",
    );
  });
});
