import {
  PlayerInfo,
  PlayerType,
  TerrainType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  DisplayMessageUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import { IntentSchema } from "@openfront/engine-api/Schemas";
import {
  GENERAL_AUTO_PICK_TICKS,
  GENERAL_XP_AWARDS,
  generalBranchForBehavior,
  generalClassForBehavior,
  generalEffects,
  generalTalentForBehavior,
  talentOffersForLevel,
} from "@openfront/engine-lib/General";
import { ConstructionExecution } from "@openfront/engine/execution/ConstructionExecution";
import { GeneralExecution } from "@openfront/engine/execution/general/GeneralExecution";
import { allianceInterestScore } from "@openfront/engine/execution/nation/DiplomacyStrategy";
import { PlayerExecution } from "@openfront/engine/execution/PlayerExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { roundTrip } from "./util/Snapshot";
import { TestConfig, UseRealAttackLogic } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * General (fatia 4): class/level/XP/talents for real players.
 * TestConfig keeps the general off by default; these tests opt in.
 */

let game: Game;
let human: Player;
let rival: Player;

function conquerBox(
  player: Player,
  x0: number,
  y0: number,
  w: number,
  h: number,
) {
  for (let x = x0; x < x0 + w; x++) {
    for (let y = y0; y < y0 + h; y++) player.conquer(game.ref(x, y));
  }
}

async function setupGeneral(
  opts: { general?: boolean; strongDiplomacy?: boolean } = {},
): Promise<void> {
  game = await setup(
    "plains",
    { infiniteGold: true, instantBuild: true, infiniteTroops: true },
    [
      playerInfo("human", PlayerType.Human),
      playerInfo("rival", PlayerType.Human),
    ],
    undefined,
    UseRealAttackLogic,
  );
  const config = game.config() as TestConfig;
  config.setGeneral(opts.general ?? true);
  config.setStrongDiplomacy(opts.strongDiplomacy ?? true);
  config.setWarDeclarationWarningTicks(10);
  config.setBirthShieldTicks(0);
  human = game.player("human");
  rival = game.player("rival");
}

describe("general: class", () => {
  beforeEach(async () => {
    await setupGeneral();
  });

  test("human picks a class once, with bonus and drawback", () => {
    expect(human.general()?.generalClass).toBeNull();
    expect(human.generalEffects().diplomacy).toBe(0);

    expect(human.chooseGeneralClass("diplomat")).toBe(true);
    expect(human.general()?.generalClass).toBe("diplomat");
    expect(human.generalEffects().diplomacy).toBe(2);
    expect(human.generalEffects().attackPercent).toBe(-2);

    // Once only.
    expect(human.chooseGeneralClass("strategist")).toBe(false);
    expect(human.general()?.generalClass).toBe("diplomat");
  });

  test("nation derives its class from personality; tribe has none", () => {
    game.addPlayer(new PlayerInfo("nation", PlayerType.Nation, null, "nation"));
    const nation = game.player("nation");
    expect(nation.personality()).not.toBeNull();
    expect(nation.general()?.generalClass).not.toBeNull();
    expect(nation.chooseGeneralClass("diplomat")).toBe(false);

    game.addPlayer(new PlayerInfo("tribe", PlayerType.Bot, null, "tribe"));
    const tribe = game.player("tribe");
    expect(tribe.general()).toBeNull();
    tribe.awardGeneralXp(1000, "war");
    expect(tribe.general()).toBeNull();
    expect(tribe.generalEffects().attackPercent).toBe(0);
  });

  test("general off (Batalha Rapida): no view, no XP, no effects", async () => {
    await setupGeneral({ general: false, strongDiplomacy: false });
    expect(human.general()).toBeNull();
    expect(human.chooseGeneralClass("diplomat")).toBe(false);
    human.awardGeneralXp(1000, "war");
    expect(human.general()).toBeNull();
    expect(human.generalEffects()).toEqual(generalEffects(null, []));
  });
});

describe("general: XP from real actions", () => {
  beforeEach(async () => {
    await setupGeneral();
  });

  test("expansion, construction and upgrade earn XP", () => {
    conquerBox(human, 0, 0, 50, 10); // 500 tiles = 1 expansion XP
    expect(human.general()?.xp).toBe(1);

    human.buildUnit(UnitType.City, game.ref(5, 5), {});
    expect(human.general()?.xp).toBe(1 + GENERAL_XP_AWARDS.structureBuilt);

    const city = human.units(UnitType.City)[0];
    human.upgradeUnit(city);
    expect(human.general()?.xp).toBe(
      1 +
        GENERAL_XP_AWARDS.structureBuilt +
        GENERAL_XP_AWARDS.structureUpgraded,
    );
  });

  test("per-source caps stop single-loop farming", () => {
    human.awardGeneralXp(100_000, "expansion");
    expect(human.general()?.xp).toBe(600);
    expect(human.general()?.level).toBe(4);
    human.awardGeneralXp(100_000, "expansion");
    expect(human.general()?.xp).toBe(600);
  });

  test("elimination, kept alliance and peace earn XP", () => {
    conquerBox(human, 0, 0, 10, 2);
    conquerBox(rival, 0, 5, 10, 2);

    game.addPlayer(new PlayerInfo("tribe", PlayerType.Bot, null, "tribe"));
    game.conquerPlayer(human, game.player("tribe"));
    expect(human.general()?.xp).toBe(GENERAL_XP_AWARDS.tribeEliminated);

    human.createAllianceRequest(rival)?.accept();
    game.expireAlliance(human.alliances()[0]);
    expect(human.general()?.xp).toBe(
      GENERAL_XP_AWARDS.tribeEliminated + GENERAL_XP_AWARDS.allianceKept,
    );
    expect(rival.general()?.xp).toBe(GENERAL_XP_AWARDS.allianceKept);

    // Peace after an active war pays both sides; peace in the warning
    // window does not (declare/peace cycling cannot farm).
    expect(game.declareWar(human, rival)).toBe(true);
    executeTicks(game, 12); // warning passes, war active
    expect(game.proposePeace(human, rival)).toBe(true);
    expect(game.acceptPeace(rival, human)).toBe(true);
    expect(rival.general()?.xp).toBe(
      GENERAL_XP_AWARDS.allianceKept + GENERAL_XP_AWARDS.peaceMade,
    );
  });
});

describe("general: levels and talents", () => {
  beforeEach(async () => {
    await setupGeneral();
    conquerBox(human, 0, 0, 10, 2);
    conquerBox(rival, 0, 5, 10, 2);
  });

  test("level up offers one talent per branch; pick applies its effect", () => {
    human.chooseGeneralClass("diplomat");
    human.awardGeneralXp(100, "war");
    const view = human.general()!;
    expect(view.level).toBe(2);
    expect(view.pendingTalentChoices).toBe(1);
    expect(view.talentOffers).toEqual(talentOffersForLevel(2));
    expect(view.talentOffers).toEqual([
      "mediator",
      "trade_routes",
      "border_guard",
    ]);

    // Not on offer at this level.
    expect(human.chooseGeneralTalent("treasury")).toBe(false);
    expect(human.chooseGeneralTalent("mediator")).toBe(true);
    expect(human.general()?.pendingTalentChoices).toBe(0);
    // Diplomat +2, mediator +1.
    expect(human.generalEffects().diplomacy).toBe(3);
  });

  test("level-up message reaches the human", () => {
    // Award inside a tick (as real actions do): 95 + 5 construction XP
    // crosses into level 2 while the city builds.
    human.awardGeneralXp(95, "war");
    game.addExecution(
      new ConstructionExecution(human, UnitType.City, game.ref(5, 0)),
    );
    const messages: DisplayMessageUpdate[] = [];
    for (let i = 0; i < 4; i++) {
      const updates = game.executeNextTick();
      messages.push(
        ...((updates[GameUpdateType.DisplayEvent] as
          | DisplayMessageUpdate[]
          | undefined) ?? []),
      );
    }
    expect(human.general()?.level).toBe(2);
    expect(
      messages.some((m) => m.message === "events_display.general_level_up"),
    ).toBe(true);
  });

  test("nation AI auto-picks talents by personality", () => {
    game.addPlayer(new PlayerInfo("nation", PlayerType.Nation, null, "nation"));
    const nation = game.player("nation");
    nation.awardGeneralXp(250, "war"); // level 3, two picks
    const view = nation.general()!;
    expect(view.level).toBe(3);
    expect(view.pendingTalentChoices).toBe(0);
    expect(view.talents).toHaveLength(2);
    expect(talentOffersForLevel(2)).toContain(view.talents[0]);
    expect(talentOffersForLevel(3)).toContain(view.talents[1]);
  });

  test("diplomacy effect moves nation alliance interest", () => {
    game.addPlayer(new PlayerInfo("nation", PlayerType.Nation, null, "nation"));
    const nation = game.player("nation");
    const before = allianceInterestScore(game, nation, human);
    human.chooseGeneralClass("diplomat");
    expect(allianceInterestScore(game, nation, human)).toBe(before + 2);
  });

  test("attack/defense percents move real attackLogic losses", () => {
    const config = game.config();
    const input = (attackPct: number, defensePct: number) => ({
      terrain: TerrainType.Plains,
      attackTroops: 50_000,
      attacker: {
        type: PlayerType.Human,
        numTiles: 1000,
        generalAttackPercent: attackPct,
      },
      defender: {
        type: PlayerType.Human,
        numTiles: 1000,
        troops: 50_000,
        isTraitor: false,
        isDisconnectedTeammate: false,
        generalDefensePercent: defensePct,
      },
      defenderHasDefensePost: false,
      falloutRatio: null,
      borderSize: 10,
    });
    const base = config.attackLogic(input(0, 0));
    const attacking = config.attackLogic(input(10, 0));
    const defending = config.attackLogic(input(0, 12));
    expect(attacking.attackerTroopLoss).toBeCloseTo(
      base.attackerTroopLoss / 1.1,
      6,
    );
    expect(defending.attackerTroopLoss).toBeCloseTo(
      base.attackerTroopLoss * 1.12,
      6,
    );
    expect(attacking.tickFraction).toBeLessThan(base.tickFraction);
    expect(defending.tickFraction).toBeGreaterThan(base.tickFraction);
  });

  test("treasury talent raises worker gold in PlayerExecution", () => {
    human.awardGeneralXp(250, "war"); // levels 2+3
    expect(human.chooseGeneralTalent("trade_routes")).toBe(true);
    expect(human.chooseGeneralTalent("treasury")).toBe(true);
    expect(human.generalEffects().workerGoldPercent).toBe(8);
    expect(human.generalEffects().tradePercent).toBe(4);

    human.setGold(0n);
    game.addExecution(new PlayerExecution(human));
    executeTicks(game, 2);
    // 100 worker gold/tick * 1.08, at least one tick landed.
    expect(human.gold()).toBeGreaterThanOrEqual(108n);
    expect(human.gold() % 108n).toBe(0n);
  });

  test("firm_word extends treaties; kept treaty earns XP", () => {
    const config = game.config() as TestConfig;
    config.setNonAggressionTreatyDurationTicks(10);
    human.awardGeneralXp(250, "war");
    expect(human.chooseGeneralTalent("mediator")).toBe(true);
    expect(human.chooseGeneralTalent("firm_word")).toBe(true);
    expect(human.generalEffects().treatyDurationBonusSeconds).toBe(60);

    expect(game.proposeTreaty(human, rival)).toBe(true);
    expect(game.acceptTreaty(rival, human)).toBe(true);
    const treaty = game.treatyState(human, rival)!;
    // 10 base ticks + 60s at 100ms/tick.
    expect(treaty.expiresAt - treaty.startedAt).toBe(610);

    const xpBefore = human.general()!.xp;
    executeTicks(game, 615);
    expect(game.treatyState(human, rival)).toBeNull();
    expect(human.general()!.xp).toBe(xpBefore + GENERAL_XP_AWARDS.treatyKept);
    expect(rival.general()!.xp).toBe(GENERAL_XP_AWARDS.treatyKept);
  });

  test("effect caps hold under stacked talents", () => {
    const effects = generalEffects("administrator", [
      "trade_routes",
      "trade_routes",
      "trade_routes",
      "trade_routes",
      "embassy_network",
      "embassy_network",
    ]);
    expect(effects.tradePercent).toBe(15); // capped, raw would be 25
  });
});

describe("general: intent and snapshot", () => {
  beforeEach(async () => {
    await setupGeneral();
    conquerBox(human, 0, 0, 10, 2);
  });

  test("intents parse and execute", () => {
    expect(
      IntentSchema.parse({
        type: "chooseGeneralClass",
        generalClass: "commander",
      }),
    ).toEqual({ type: "chooseGeneralClass", generalClass: "commander" });
    expect(
      IntentSchema.parse({ type: "chooseGeneralTalent", talent: "mediator" }),
    ).toEqual({ type: "chooseGeneralTalent", talent: "mediator" });

    game.addExecution(new GeneralExecution(human, "commander", null));
    executeTicks(game, 2);
    expect(human.general()?.generalClass).toBe("commander");
    expect(human.generalEffects().defensePercent).toBe(4);
  });

  test("general state survives a snapshot round trip", async () => {
    human.chooseGeneralClass("strategist");
    human.awardGeneralXp(250, "war");
    expect(human.chooseGeneralTalent("border_guard")).toBe(true);
    // One pending pick (level 3) and a queued talent execution.
    game.addExecution(new GeneralExecution(human, null, "offensive_doctrine"));

    const { restored } = await roundTrip(game, "plains");
    (restored.config() as TestConfig).setGeneral(true);
    const restoredHuman = restored.player("human");
    const view = restoredHuman.general()!;
    expect(view.generalClass).toBe("strategist");
    expect(view.level).toBe(3);
    expect(view.xp).toBeGreaterThanOrEqual(250);
    expect(view.talents).toEqual(["border_guard"]);
    expect(view.pendingTalentChoices).toBe(1);
    expect(restoredHuman.generalEffects().attackPercent).toBe(3);
    expect(restoredHuman.generalEffects().defensePercent).toBe(3);

    // The queued execution restored too: it applies the pending pick.
    executeTicks(restored, 2);
    expect(restoredHuman.general()?.talents).toEqual([
      "border_guard",
      "offensive_doctrine",
    ]);
  });
});

describe("general: auto-pick by play style (29/12)", () => {
  const zero = {
    expansion: 0,
    war: 0,
    trade: 0,
    construction: 0,
    diplomacy: 0,
  };

  test("three profiles map to military/economy/diplomacy", () => {
    // Expansionist: territory + war.
    expect(generalBranchForBehavior({ ...zero, expansion: 120, war: 80 })).toBe(
      "military",
    );
    expect(generalClassForBehavior({ ...zero, expansion: 120, war: 80 })).toBe(
      "strategist",
    );
    expect(
      generalTalentForBehavior(
        { ...zero, expansion: 120, war: 80 },
        talentOffersForLevel(2),
      ),
    ).toBe("border_guard");
    // Economic: trade + construction.
    expect(
      generalBranchForBehavior({ ...zero, trade: 90, construction: 60 }),
    ).toBe("economy");
    expect(
      generalClassForBehavior({ ...zero, trade: 90, construction: 60 }),
    ).toBe("administrator");
    expect(
      generalTalentForBehavior(
        { ...zero, trade: 90, construction: 60 },
        talentOffersForLevel(2),
      ),
    ).toBe("trade_routes");
    // Diplomatic: diplomacy XP / bonds, and quiet by default.
    expect(generalBranchForBehavior({ ...zero, diplomacy: 75 })).toBe(
      "diplomacy",
    );
    expect(generalBranchForBehavior({ ...zero, diplomaticBonds: 2 })).toBe(
      "diplomacy",
    );
    expect(generalBranchForBehavior(zero)).toBe("diplomacy");
    expect(generalClassForBehavior(zero)).toBe("diplomat");
    expect(generalTalentForBehavior(zero, talentOffersForLevel(2))).toBe(
      "mediator",
    );
  });

  test("timer: no click for 60s auto-picks class, then talent", async () => {
    await setupGeneral();
    conquerBox(human, 0, 0, 10, 2);
    human.setSpawnTile(game.ref(0, 0));
    game.addExecution(new PlayerExecution(human));
    // Expansionist behaviour before the deadline.
    human.awardGeneralXp(150, "expansion");
    executeTicks(game, 2);
    const deadline = human.general()?.autoPickAtTick;
    expect(deadline).not.toBeNull();
    expect(deadline!).toBeGreaterThan(game.ticks());
    // Still unchosen just before the deadline…
    executeTicks(game, GENERAL_AUTO_PICK_TICKS - 5);
    expect(human.general()?.generalClass).toBeNull();
    // …auto-picked right after, matching the expansionist style.
    executeTicks(game, 10);
    expect(human.general()?.generalClass).toBe("strategist");
    // Level 2 talent pending (150 XP): fresh 60s, then military pick.
    expect(human.general()?.pendingTalentChoices).toBe(1);
    executeTicks(game, GENERAL_AUTO_PICK_TICKS + 10);
    expect(human.general()?.talents).toEqual(["border_guard"]);
    expect(human.general()?.pendingTalentChoices).toBe(0);
    expect(human.general()?.autoPickAtTick).toBeNull();
  });

  test("clicking before the deadline always wins", async () => {
    await setupGeneral();
    conquerBox(human, 0, 0, 10, 2);
    human.setSpawnTile(game.ref(0, 0));
    game.addExecution(new PlayerExecution(human));
    human.awardGeneralXp(150, "expansion");
    executeTicks(game, 5);
    expect(human.chooseGeneralClass("diplomat")).toBe(true);
    executeTicks(game, GENERAL_AUTO_PICK_TICKS + 10);
    // Class stays the clicked one; the pending talent auto-picks
    // by behaviour (expansionist -> military) on its own timer.
    expect(human.general()?.generalClass).toBe("diplomat");
    expect(human.general()?.talents).toEqual(["border_guard"]);
  });
});
