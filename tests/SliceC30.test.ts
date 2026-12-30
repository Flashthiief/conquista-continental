import {
  GameMapSize,
  GameMapType,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  allianceInterestScore,
  personalityFor,
  reputationThreatMultiplier,
  reputationTrustScore,
  warTargetScore,
} from "@openfront/engine/execution/nation/DiplomacyStrategy";
import { NationAllianceBehavior } from "@openfront/engine/execution/nation/NationAllianceBehavior";
import { NationDiplomacyBehavior } from "@openfront/engine/execution/nation/NationDiplomacyBehavior";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import {
  chainJoiners,
  chainStrength,
} from "@openfront/engine/game/DiplomacyRules";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Slice C (30/12): (1) airfield/carrier caps proportional to map
 * scope + territory with a spawn minimum, replacing fixed 30/20;
 * (5) chain war: a bot ally only auto-joins if strong enough to
 * fight (no suicide), humans decide; (6) living reputation:
 * deliberate wars / broken treaties cost, kept word earns trust
 * credit, bots refuse alliances with known aggressors and are
 * more aggressive/armed toward them.
 */

let game: Game;

function conquerRow(player: Player, y: number, width = 10): void {
  for (let x = 0; x < width; x++) player.conquer(game.ref(x, y));
}

function enableDiplomacy(): TestConfig {
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(10);
  config.setBirthShieldTicks(0);
  return config;
}

function nationNameWith(personality: string): string {
  for (let i = 0; i < 200; i++) {
    const name = `nation-${i}`;
    if (personalityFor(name, name) === personality) return name;
  }
  throw new Error(`no nation name with personality ${personality}`);
}

describe("slice C item 1: proportional airfield/carrier caps", () => {
  async function capFor(
    map: GameMapType,
    share: number,
    size: GameMapSize = GameMapSize.Normal,
  ): Promise<{ airfield: number; carrier: number }> {
    game = await setup("plains", { gameMap: map, gameMapSize: size }, [
      playerInfo("alice", PlayerType.Human),
    ]);
    const stub = { numTilesOwned: () => share * 10_000 } as never;
    const config = game.config();
    return {
      airfield: config.maxUnitsPerPlayer(UnitType.Airfield, stub, 10_000),
      carrier: config.maxUnitsPerPlayer(UnitType.AircraftCarrier, stub, 10_000),
    };
  }

  test("minimum at start on every map", async () => {
    for (const map of [
      GameMapType.World,
      GameMapType.SouthAmerica,
      GameMapType.France,
    ]) {
      expect(await capFor(map, 0)).toEqual({ airfield: 4, carrier: 3 });
    }
  });

  test("world allows more than South America at the same territory", async () => {
    expect(await capFor(GameMapType.World, 0.1)).toEqual({
      airfield: 13,
      carrier: 9,
    });
    expect(await capFor(GameMapType.SouthAmerica, 0.1)).toEqual({
      airfield: 8,
      carrier: 6,
    });
    expect(await capFor(GameMapType.World, 0.25)).toEqual({
      airfield: 28,
      carrier: 19,
    });
    expect(await capFor(GameMapType.SouthAmerica, 0.25)).toEqual({
      airfield: 16,
      carrier: 11,
    });
  });

  test("ceilings at half the land; regional and compact are lower", async () => {
    expect(await capFor(GameMapType.World, 0.5)).toEqual({
      airfield: 48,
      carrier: 32,
    });
    expect(await capFor(GameMapType.SouthAmerica, 0.9)).toEqual({
      airfield: 24,
      carrier: 16,
    });
    expect(await capFor(GameMapType.France, 0.5)).toEqual({
      airfield: 16,
      carrier: 10,
    });
    expect(await capFor(GameMapType.World, 0.5, GameMapSize.Compact)).toEqual({
      airfield: 24,
      carrier: 16,
    });
    // Other unit types stay uncapped.
    expect(game.config().maxUnitsPerPlayer(UnitType.City)).toBe(
      Number.POSITIVE_INFINITY,
    );
  });
});

describe("slice C item 5: chain war strength gate", () => {
  let aggressor: Player;
  let victim: Player;
  let ally: Player;
  let ally2: Player;
  let humanAlly: Player;

  async function setupChain(troops: Record<string, number>): Promise<void> {
    game = await setup("plains", { infiniteGold: true, instantBuild: true }, [
      playerInfo("aggressor", PlayerType.Human),
      playerInfo("victim", PlayerType.Nation),
      playerInfo("ally", PlayerType.Nation),
      playerInfo("ally2", PlayerType.Nation),
      playerInfo("humanAlly", PlayerType.Human),
    ]);
    enableDiplomacy();
    const players = [
      (aggressor = game.player("aggressor")),
      (victim = game.player("victim")),
      (ally = game.player("ally")),
      (ally2 = game.player("ally2")),
      (humanAlly = game.player("humanAlly")),
    ];
    players.forEach((player, y) => {
      conquerRow(player, y);
      player.setTroops(troops[player.name()] ?? 100_000);
    });
  }

  function allyWith(a: Player, b: Player): void {
    a.createAllianceRequest(b)?.accept();
  }

  test("1% troops ally does not suicide-join; human ally decides", async () => {
    await setupChain({ aggressor: 100_000, victim: 100_000, ally: 1_000 });
    allyWith(victim, ally);
    allyWith(victim, humanAlly);
    expect(game.declareWar(aggressor, victim)).toBe(true);
    expect(game.warState(ally, aggressor)).toBeNull();
    expect(game.warState(humanAlly, aggressor)).toBeNull();
  });

  test("ally with 30% of the aggressor joins even if the victim is weak", async () => {
    await setupChain({ aggressor: 100_000, victim: 10_000, ally: 30_000 });
    allyWith(victim, ally);
    game.declareWar(aggressor, victim);
    expect(game.warState(ally, aggressor)?.declarerSmallID).toBe(
      ally.smallID(),
    );
    // Defending an ally costs no reputation.
    expect(ally.reputation()).toBe(100);
  });

  test("modest ally joins a bloc that can fight, stays out of a lost one", async () => {
    await setupChain({ aggressor: 100_000, victim: 100_000, ally: 15_000 });
    allyWith(victim, ally);
    game.declareWar(aggressor, victim);
    expect(game.warState(ally, aggressor)).not.toBeNull();

    await setupChain({ aggressor: 100_000, victim: 10_000, ally: 15_000 });
    allyWith(victim, ally);
    game.declareWar(aggressor, victim);
    expect(game.warState(ally, aggressor)).toBeNull();
  });

  test("two modest allies join together when the bloc matches", async () => {
    await setupChain({
      aggressor: 100_000,
      victim: 80_000,
      ally: 15_000,
      ally2: 15_000,
    });
    allyWith(victim, ally);
    allyWith(victim, ally2);
    game.declareWar(aggressor, victim);
    expect(game.warState(ally, aggressor)).not.toBeNull();
    expect(game.warState(ally2, aggressor)).not.toBeNull();
  });

  test("strength discounts other active wars", () => {
    expect(chainStrength(100_000, 0)).toBe(100_000);
    expect(chainStrength(100_000, 2)).toBe(50_000);
    // 30k alone would join (25% solo); busy on two fronts it is
    // effectively 15k and the bloc cannot match the aggressor.
    const joiners = chainJoiners(100_000, 10_000, [
      { ally: "busy", strength: chainStrength(30_000, 2) },
    ]);
    expect(joiners.size).toBe(0);
  });

  test("bots price only the allies that would actually join", async () => {
    await setupChain({ aggressor: 100_000, victim: 10_000, ally: 1_000 });
    const alone = warTargetScore(game, aggressor, victim);
    allyWith(victim, ally);
    // Weak ally stays out of the chain: no bloc cost.
    expect(warTargetScore(game, aggressor, victim)).toBe(alone);
    ally.setTroops(30_000);
    expect(warTargetScore(game, aggressor, victim)).toBe(alone - 2);
  });
});

describe("slice C item 6: living reputation", () => {
  let attacker: Player;
  let defender: Player;
  let third: Player;

  async function setupRep(): Promise<void> {
    game = await setup("plains", { infiniteGold: true, instantBuild: true }, [
      playerInfo("attacker", PlayerType.Human),
      playerInfo("defender", PlayerType.Human),
      playerInfo("third", PlayerType.Human),
    ]);
    enableDiplomacy();
    attacker = game.player("attacker");
    defender = game.player("defender");
    third = game.player("third");
    [attacker, defender, third].forEach((player, y) => {
      conquerRow(player, y);
      player.setTroops(100_000);
      player.setGold(1_000_000n);
    });
  }

  beforeEach(setupRep);

  test("deliberate declarations cost 5 each; attacking deliberately too", () => {
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(attacker.reputation()).toBe(95);
    expect(defender.reputation()).toBe(100);
    expect(game.attemptDiplomaticAttack(attacker, third)).toBe("declared");
    expect(attacker.reputation()).toBe(90);
  });

  test("just cause and punishing a known aggressor are free", () => {
    // Ultimatum refused: warned in writing, declaration is free.
    expect(game.issueUltimatum(attacker, defender)).toBe(true);
    expect(game.rejectUltimatum(defender, attacker)).toBe(true);
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(attacker.reputation()).toBe(100);

    // Known aggressor (reputation < 50): declaring costs nothing.
    third.addReputationPenalty(60);
    expect(third.reputation()).toBe(40);
    expect(game.declareWar(defender, third)).toBe(true);
    expect(defender.reputation()).toBe(100);
  });

  test("breaking a treaty still costs 30 total, not 30 + 5", () => {
    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.acceptTreaty(defender, attacker)).toBe(true);
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(attacker.reputation()).toBe(70);
  });

  test("agreed peace after real fighting earns trust credit", () => {
    game.declareWar(attacker, defender);
    expect(attacker.reputation()).toBe(95);
    executeTicks(game, 12); // war goes active
    expect(game.proposePeace(attacker, defender)).toBe(true);
    expect(game.acceptPeace(defender, attacker)).toBe(true);
    // Attacker: 5 penalty - 4 credit = 99. Defender banks 4.
    expect(attacker.reputation()).toBe(99);
    expect(defender.reputation()).toBe(100);
    expect(defender.reputationCredit()).toBe(4);
    // Banked credit makes the defender trusted more than clean.
    expect(reputationTrustScore(defender)).toBe(3);
    expect(reputationTrustScore(third)).toBe(2);
  });

  test("treaty and alliance kept to expiry earn trust credit", () => {
    const config = game.config() as TestConfig;
    config.setNonAggressionTreatyDurationTicks(50);
    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.acceptTreaty(defender, attacker)).toBe(true);
    executeTicks(game, 60);
    expect(game.treatyState(attacker, defender)).toBeNull();
    expect(attacker.reputationCredit()).toBe(5);
    expect(defender.reputationCredit()).toBe(5);

    attacker.createAllianceRequest(third)?.accept();
    game.expireAlliance(attacker.alliances()[0]);
    expect(attacker.reputationCredit()).toBe(10); // bank capped at 10
    expect(third.reputationCredit()).toBe(5);
  });

  test("bots refuse alliance with a known aggressor, trust a diplomat", async () => {
    const name = nationNameWith("merchant");
    game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
    const nation = game.player(name);
    conquerRow(nation, 3);
    nation.setTroops(100_000);
    nation.updateRelation(attacker, 60); // friendly: would accept clean

    // Diplomatic record (banked credit) scores warmer than clean.
    defender.addReputationCredit(5);
    expect(allianceInterestScore(game, nation, defender)).toBe(
      allianceInterestScore(game, nation, third) + 1,
    );

    attacker.addReputationPenalty(60);
    expect(attacker.reputation()).toBe(40);
    expect(reputationTrustScore(attacker)).toBe(-4);
    executeTicks(game, 105);
    attacker.createAllianceRequest(nation);
    const random = new PseudoRandom(7);
    const emoji = new NationEmojiBehavior(random, game, nation);
    new NationAllianceBehavior(
      random,
      game,
      nation,
      emoji,
    ).handleAllianceRequests();
    expect(nation.isAlliedWith(attacker)).toBe(false);
  });

  test("expansionist bot declares on a bordering known aggressor for free; merchant does not", async () => {
    attacker.addReputationPenalty(60); // reputation 40
    const expName = nationNameWith("expansionist");
    game.addPlayer(new PlayerInfo(expName, PlayerType.Nation, null, expName));
    const expansionist = game.player(expName);
    conquerRow(expansionist, 3);
    expansionist.setTroops(100_000);
    // Row 3 borders defender (row 1)? No: rows are attacker 0,
    // defender 1, third 2 — move the aggressor next to the bot
    // by giving the bot a row-2 tile instead.
    expansionist.conquer(game.ref(0, 2));
    expect(expansionist.sharesBorderWith(third)).toBe(true);
    third.addReputationPenalty(60);
    new NationDiplomacyBehavior(game, expansionist).maybeDeclareWar();
    expect(game.warState(expansionist, third)).not.toBeNull();
    expect(expansionist.reputation()).toBe(100);

    await setupRep();
    third.addReputationPenalty(60);
    const merName = nationNameWith("merchant");
    game.addPlayer(new PlayerInfo(merName, PlayerType.Nation, null, merName));
    const merchant = game.player(merName);
    conquerRow(merchant, 3);
    merchant.conquer(game.ref(0, 2));
    merchant.setTroops(100_000);
    new NationDiplomacyBehavior(game, merchant).maybeDeclareWar();
    expect(game.warState(merchant, third)).toBeNull();
  });

  test("armed posture: aggressor troops weigh heavier as a threat", () => {
    expect(reputationThreatMultiplier(attacker)).toBe(1);
    attacker.addReputationPenalty(30); // 70
    expect(reputationThreatMultiplier(attacker)).toBe(1.25);
    attacker.addReputationPenalty(30); // 40
    expect(reputationThreatMultiplier(attacker)).toBe(1.5);
    // And they are a more attractive war target than a diplomat.
    const name = nationNameWith("expansionist");
    game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
    const nation = game.player(name);
    conquerRow(nation, 3);
    expect(warTargetScore(game, nation, attacker)).toBeGreaterThan(
      warTargetScore(game, nation, defender) + 3,
    );
  });
});
