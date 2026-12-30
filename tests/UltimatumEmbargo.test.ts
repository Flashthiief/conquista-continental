import {
  PlayerInfo,
  PlayerType,
  Relation,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  DisplayMessageUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import { IntentSchema } from "@openfront/engine-api/Schemas";
import { personalityFor } from "@openfront/engine-lib/Personality";
import { DiplomacyExecution } from "@openfront/engine/execution/diplomacy/DiplomacyExecution";
import { EmbargoExecution } from "@openfront/engine/execution/EmbargoExecution";
import { NationDiplomacyBehavior } from "@openfront/engine/execution/nation/NationDiplomacyBehavior";
import { TradeShipExecution } from "@openfront/engine/execution/TradeShipExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { roundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Ultimatum + diplomatic embargo (strong diplomacy, fechamento):
 * pay an indemnity in gold within the deadline (war avoided, a
 * non-aggression treaty starts) or refuse / let it expire and the
 * issuer holds just cause (reduced war warning). Embargo cuts
 * trade publicly, drops relations, and is lifted by peace, treaty
 * or alliance. Bots answer by interest/strength/reputation/
 * personality, embargo betrayers and the leader, and lift when
 * trade is worth resuming.
 */

let game: Game;
let issuer: Player;
let target: Player;

function conquerRow(player: Player, y: number, width = 10): void {
  for (let x = 0; x < width; x++) {
    player.conquer(game.ref(x, y));
  }
}

async function setupUltimatum(
  opts: { shieldTicks?: number; ultimatumTicks?: number } = {},
): Promise<void> {
  game = await setup("plains", { instantBuild: true }, [
    playerInfo("issuer", PlayerType.Human),
    playerInfo("target", PlayerType.Human),
  ]);
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(100);
  config.setUltimatumReducedWarningTicks(15);
  config.setBirthShieldTicks(opts.shieldTicks ?? 0);
  config.setUltimatumDurationTicks(opts.ultimatumTicks ?? 50);
  config.setUltimatumCooldownTicks(200);
  config.setEmbargoToggleCooldownTicks(30);

  issuer = game.player("issuer");
  target = game.player("target");
  conquerRow(issuer, 0);
  conquerRow(target, 1);
  issuer.addTroops(100_000);
  target.addTroops(100_000);
  issuer.setGold(100_000n);
  target.setGold(1_000_000n);
}

function nationNameWith(personality: string): string {
  for (let i = 0; i < 200; i++) {
    const name = `nation-${i}`;
    if (personalityFor(name, name) === personality) return name;
  }
  throw new Error(`no nation name with personality ${personality}`);
}

function addNation(name: string, row: number, troops = 100_000): Player {
  game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
  const nation = game.player(name);
  conquerRow(nation, row);
  nation.addTroops(troops);
  return nation;
}

describe("ultimatum: demand and issuing", () => {
  beforeEach(async () => {
    await setupUltimatum();
  });

  test("intent schemas parse", () => {
    expect(
      IntentSchema.parse({ type: "issueUltimatum", recipient: "target12" })
        .type,
    ).toBe("issueUltimatum");
    expect(
      IntentSchema.parse({ type: "acceptUltimatum", issuer: "issuer12" }).type,
    ).toBe("acceptUltimatum");
    expect(
      IntentSchema.parse({ type: "rejectUltimatum", issuer: "issuer12" }).type,
    ).toBe("rejectUltimatum");
  });

  test("demand is 10% of target gold, clamped", () => {
    target.setGold(1_000_000n);
    expect(game.ultimatumDemandGold(target)).toBe(100_000n);
    target.setGold(100_000_000n);
    expect(game.ultimatumDemandGold(target)).toBe(500_000n);
    target.setGold(300_000n);
    expect(game.ultimatumDemandGold(target)).toBe(30_000n);
    target.setGold(10_000n);
    expect(game.ultimatumDemandGold(target)).toBe(10_000n);
    target.setGold(500n);
    expect(game.ultimatumDemandGold(target)).toBe(0n);
  });

  test("issuing by intent notifies both sides and travels on PlayerUpdate", () => {
    game.addExecution(
      new DiplomacyExecution("issueUltimatum", issuer, target.id()),
    );
    const updates = [game.executeNextTick(), game.executeNextTick()];

    const ultimatum = game.ultimatumState(issuer, target);
    expect(ultimatum).not.toBeNull();
    expect(ultimatum!.issuerSmallID).toBe(issuer.smallID());
    expect(ultimatum!.demandGold).toBe(100_000n);
    expect(game.incomingUltimatums(target)).toHaveLength(1);
    // Being threatened is resented.
    expect(target.relation(issuer)).toBe(Relation.Distrustful);

    const messages = updates.flatMap(
      (u) => u[GameUpdateType.DisplayEvent] ?? [],
    ) as DisplayMessageUpdate[];
    expect(
      messages.some(
        (m) => m.message === "events_display.ultimatum_issued_incoming",
      ),
    ).toBe(true);

    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    expect(
      playerUpdates.some((u) =>
        u.ultimatums?.some((x) => x.other === issuer.smallID() && !x.outgoing),
      ),
    ).toBe(true);
  });

  test("no ultimatum at war, under treaty, on an ally, shielded, or broke", async () => {
    game.declareWar(issuer, target);
    expect(game.issueUltimatum(issuer, target)).toBe(false);

    await setupUltimatum();
    expect(game.proposeTreaty(issuer, target)).toBe(true);
    expect(game.acceptTreaty(target, issuer)).toBe(true);
    expect(game.issueUltimatum(issuer, target)).toBe(false);

    await setupUltimatum();
    issuer.createAllianceRequest(target)?.accept();
    expect(game.issueUltimatum(issuer, target)).toBe(false);

    await setupUltimatum({ shieldTicks: 1000 });
    expect(game.issueUltimatum(issuer, target)).toBe(false);

    await setupUltimatum();
    target.setGold(0n);
    expect(game.issueUltimatum(issuer, target)).toBe(false);
  });

  test("one pending per pair and anti-spam cooldown after refusal", () => {
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    expect(game.issueUltimatum(issuer, target)).toBe(false);
    expect(game.issueUltimatum(target, issuer)).toBe(false);
    expect(game.rejectUltimatum(target, issuer)).toBe(true);
    // Cooldown (200 ticks from issuing) blocks an immediate re-issue.
    expect(game.issueUltimatum(issuer, target)).toBe(false);
    executeTicks(game, 210);
    expect(game.issueUltimatum(issuer, target)).toBe(true);
  });
});

describe("ultimatum: paying, refusing, expiring", () => {
  beforeEach(async () => {
    await setupUltimatum();
  });

  test("paying transfers gold, starts a treaty, lifts embargo, war avoided", () => {
    expect(game.setDiplomaticEmbargo(issuer, target, true)).toBe(true);
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    const issuerGold = issuer.gold();
    const targetGold = target.gold();

    game.addExecution(
      new DiplomacyExecution("acceptUltimatum", target, issuer.id()),
    );
    game.executeNextTick();
    game.executeNextTick();

    expect(target.gold()).toBe(targetGold - 100_000n);
    expect(issuer.gold()).toBe(issuerGold + 100_000n);
    expect(game.ultimatumState(issuer, target)).toBeNull();
    expect(game.treatyState(issuer, target)).not.toBeNull();
    expect(game.warState(issuer, target)).toBeNull();
    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(false);
    expect(issuer.canTrade(target)).toBe(true);
    // Relations recover from the threat.
    expect(target.relation(issuer)).toBe(Relation.Neutral);
  });

  test("cannot pay more gold than the target has", () => {
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    target.setGold(50_000n); // demand was 100k, treasury emptied since
    expect(game.acceptUltimatum(target, issuer)).toBe(false);
    expect(game.ultimatumState(issuer, target)).not.toBeNull();
  });

  test("refusing drops relations, costs no reputation, gives just cause", () => {
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    expect(game.rejectUltimatum(target, issuer)).toBe(true);
    expect(game.ultimatumState(issuer, target)).toBeNull();
    expect(target.reputation()).toBe(100);
    expect(issuer.relation(target)).toBe(Relation.Distrustful);
    expect(game.hasUltimatumJustCause(issuer, target)).toBe(true);
    expect(game.hasUltimatumJustCause(target, issuer)).toBe(false);

    // Declaring with just cause warns 15 ticks, not the usual 100.
    const declaredAt = game.ticks();
    expect(game.declareWar(issuer, target)).toBe(true);
    const war = game.warState(issuer, target);
    expect(war!.activeAt - declaredAt).toBe(15);
    // Just cause is consumed by the declaration.
    expect(game.hasUltimatumJustCause(issuer, target)).toBe(false);
  });

  test("expiring unpaid also gives just cause", async () => {
    await setupUltimatum({ ultimatumTicks: 10 });
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    executeTicks(game, 15);
    expect(game.ultimatumState(issuer, target)).toBeNull();
    expect(game.hasUltimatumJustCause(issuer, target)).toBe(true);
    expect(issuer.relation(target)).toBe(Relation.Distrustful);
  });

  test("just cause expires if the issuer does not declare", () => {
    const config = game.config() as TestConfig;
    config.setUltimatumJustCauseTicks(20);
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    expect(game.rejectUltimatum(target, issuer)).toBe(true);
    executeTicks(game, 25);
    expect(game.hasUltimatumJustCause(issuer, target)).toBe(false);
    const declaredAt = game.ticks();
    expect(game.declareWar(issuer, target)).toBe(true);
    expect(game.warState(issuer, target)!.activeAt - declaredAt).toBe(100);
  });
});

describe("diplomatic embargo", () => {
  beforeEach(async () => {
    await setupUltimatum();
  });

  test("start cuts trade, drops relations, is public; lift partly recovers", () => {
    expect(issuer.canTrade(target)).toBe(true);
    game.addExecution(new EmbargoExecution(issuer, target.id(), "start"));
    const updates = [game.executeNextTick(), game.executeNextTick()];

    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(true);
    expect(issuer.hasEmbargoAgainst(target)).toBe(true);
    expect(issuer.canTrade(target)).toBe(false);
    expect(target.canTrade(issuer)).toBe(false);
    expect(target.relation(issuer)).toBe(Relation.Distrustful);

    const messages = updates.flatMap(
      (u) => u[GameUpdateType.DisplayEvent] ?? [],
    ) as DisplayMessageUpdate[];
    expect(
      messages.some(
        (m) => m.message === "events_display.embargo_started_incoming",
      ),
    ).toBe(true);
    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    expect(
      playerUpdates.some((u) =>
        u.diplomaticEmbargoes?.includes(target.smallID()),
      ),
    ).toBe(true);

    // Toggle anti-spam: lifting inside 30 ticks is refused.
    expect(game.setDiplomaticEmbargo(issuer, target, false)).toBe(false);
    executeTicks(game, 35);
    expect(game.setDiplomaticEmbargo(issuer, target, false)).toBe(true);
    expect(issuer.canTrade(target)).toBe(true);
    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(false);
  });

  test("sailing trade ships between the pair stop under embargo", async () => {
    game = await setup("half_land_half_ocean", { instantBuild: true }, [
      playerInfo("issuer", PlayerType.Human),
      playerInfo("target", PlayerType.Human),
    ]);
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setBirthShieldTicks(0);
    issuer = game.player("issuer");
    target = game.player("target");
    for (let x = 0; x < 7; x++) {
      issuer.conquer(game.ref(x, 2));
      target.conquer(game.ref(x, 12));
    }
    const srcPort = issuer.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const dstPort = target.buildUnit(UnitType.Port, game.ref(7, 12), {});
    game.addExecution(new TradeShipExecution(issuer, srcPort, dstPort));
    executeTicks(game, 3);
    expect(issuer.units(UnitType.TradeShip).length).toBe(1);

    expect(game.setDiplomaticEmbargo(issuer, target, true)).toBe(true);
    executeTicks(game, 3);
    expect(issuer.units(UnitType.TradeShip).length).toBe(0);
  });

  test("peace, treaty and alliance lift diplomatic embargoes", async () => {
    // Peace.
    expect(game.setDiplomaticEmbargo(issuer, target, true)).toBe(true);
    expect(game.declareWar(issuer, target)).toBe(true);
    expect(game.proposePeace(issuer, target)).toBe(true);
    expect(game.acceptPeace(target, issuer)).toBe(true);
    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(false);
    expect(issuer.canTrade(target)).toBe(true);

    // Treaty.
    await setupUltimatum();
    expect(game.setDiplomaticEmbargo(target, issuer, true)).toBe(true);
    expect(game.proposeTreaty(issuer, target)).toBe(true);
    expect(game.acceptTreaty(target, issuer)).toBe(true);
    expect(game.hasDiplomaticEmbargo(target, issuer)).toBe(false);

    // Alliance.
    await setupUltimatum();
    expect(game.setDiplomaticEmbargo(issuer, target, true)).toBe(true);
    issuer.createAllianceRequest(target)?.accept();
    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(false);
    expect(issuer.canTrade(target)).toBe(true);
  });

  test("no diplomatic embargo on an ally; classic mode stays classic", async () => {
    issuer.createAllianceRequest(target)?.accept();
    expect(game.setDiplomaticEmbargo(issuer, target, true)).toBe(false);

    await setupUltimatum();
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(false);
    game.addExecution(new EmbargoExecution(issuer, target.id(), "start"));
    game.executeNextTick();
    game.executeNextTick();
    // Batalha Rapida: plain embargo, no diplomatic layer.
    expect(issuer.hasEmbargoAgainst(target)).toBe(true);
    expect(game.hasDiplomaticEmbargo(issuer, target)).toBe(false);
  });
});

describe("bots: ultimatum answers by interest", () => {
  beforeEach(async () => {
    await setupUltimatum();
  });

  test("weak merchant nation pays a strong issuer", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 20_000);
    nation.setGold(1_000_000n);
    issuer.setTroops(300_000);
    expect(game.issueUltimatum(issuer, nation)).toBe(true);
    new NationDiplomacyBehavior(game, nation).handleUltimatums();
    expect(game.ultimatumState(issuer, nation)).toBeNull();
    expect(game.treatyState(issuer, nation)).not.toBeNull();
    expect(nation.gold()).toBeLessThan(1_000_000n);
  });

  test("strong expansionist nation refuses a weak issuer", () => {
    const nation = addNation(nationNameWith("expansionist"), 2, 300_000);
    nation.setGold(1_000_000n);
    issuer.setTroops(20_000);
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptUltimatum(issuer, 100_000n)).toBe(false);
    expect(game.issueUltimatum(issuer, nation)).toBe(true);
    behavior.handleUltimatums();
    expect(game.ultimatumState(issuer, nation)).toBeNull();
    expect(game.treatyState(issuer, nation)).toBeNull();
    expect(game.hasUltimatumJustCause(issuer, nation)).toBe(true);
  });

  test("low reputation makes the same ultimatum unpayable", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 50_000);
    nation.setGold(1_000_000n);
    issuer.setTroops(100_000);
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptUltimatum(issuer, 100_000n)).toBe(true);
    issuer.addReputationPenalty(60);
    expect(issuer.reputation()).toBe(40);
    expect(behavior.wouldAcceptUltimatum(issuer, 100_000n)).toBe(false);
  });

  test("expansionist bot issues an ultimatum to a weaker rich neighbor", () => {
    const nation = addNation(nationNameWith("expansionist"), 2, 300_000);
    target.setTroops(50_000);
    target.setGold(1_000_000n);
    const behavior = new NationDiplomacyBehavior(game, nation);
    behavior.maybeIssueUltimatum();
    const ultimatum = game.ultimatumState(nation, target);
    expect(ultimatum).not.toBeNull();
    expect(ultimatum!.issuerSmallID).toBe(nation.smallID());
    // Cooldown: no second ultimatum right away.
    behavior.maybeIssueUltimatum();
    expect(game.ultimatumsOf(nation)).toHaveLength(1);
  });

  test("merchant bot never extorts", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 300_000);
    target.setTroops(50_000);
    target.setGold(1_000_000n);
    new NationDiplomacyBehavior(game, nation).maybeIssueUltimatum();
    expect(game.ultimatumsOf(nation)).toHaveLength(0);
  });
});

describe("bots: embargo betrayers/leader, lift by interest", () => {
  beforeEach(async () => {
    await setupUltimatum();
  });

  test("nation embargoes a remembered betrayer it trades with", () => {
    const nation = addNation(nationNameWith("vengeful"), 2);
    // Issuer signs then breaks a treaty with the nation: betrayal.
    expect(game.proposeTreaty(issuer, nation)).toBe(true);
    expect(game.acceptTreaty(nation, issuer)).toBe(true);
    expect(game.declareWar(issuer, nation)).toBe(true);
    expect(game.betrayalsAgainst(nation, issuer)).toBe(1);
    // Peace first, then the embargo decision is about trade, not war.
    expect(game.proposePeace(issuer, nation)).toBe(true);
    expect(game.acceptPeace(nation, issuer)).toBe(true);

    issuer.buildUnit(UnitType.Port, game.ref(0, 0), {});
    nation.buildUnit(UnitType.Port, game.ref(0, 2), {});
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.embargoInterest(issuer)).toBeGreaterThanOrEqual(3);
    behavior.maybeEmbargo();
    expect(game.hasDiplomaticEmbargo(nation, issuer)).toBe(true);
    expect(nation.canTrade(issuer)).toBe(false);
  });

  test("no embargo without trade to cut", () => {
    const nation = addNation(nationNameWith("vengeful"), 2);
    issuer.addReputationPenalty(60);
    const behavior = new NationDiplomacyBehavior(game, nation);
    // No ports: embargoInterest is -99 however bad the reputation.
    expect(behavior.embargoInterest(issuer)).toBe(-99);
    behavior.maybeEmbargo();
    expect(game.hasDiplomaticEmbargo(nation, issuer)).toBe(false);
  });

  test("merchant lifts an embargo when trade is worth resuming", () => {
    const nation = addNation(nationNameWith("merchant"), 2);
    issuer.buildUnit(UnitType.Port, game.ref(0, 0), {});
    nation.buildUnit(UnitType.Port, game.ref(0, 2), {});
    expect(game.setDiplomaticEmbargo(nation, issuer, true)).toBe(true);
    const behavior = new NationDiplomacyBehavior(game, nation);
    // Too soon: behavior cooldown is fresh, relations still cold.
    behavior.maybeLiftEmbargo();
    expect(game.hasDiplomaticEmbargo(nation, issuer)).toBe(true);
    // Relations thaw and time passes: merchant resumes trade.
    nation.updateRelation(issuer, 60);
    executeTicks(game, 1300); // past behavior + engine cooldowns
    behavior.maybeLiftEmbargo();
    expect(game.hasDiplomaticEmbargo(nation, issuer)).toBe(false);
    expect(nation.canTrade(issuer)).toBe(true);
  });

  test("betrayer embargo is not lifted by merchant interest alone", () => {
    const nation = addNation(nationNameWith("merchant"), 2);
    expect(game.proposeTreaty(issuer, nation)).toBe(true);
    expect(game.acceptTreaty(nation, issuer)).toBe(true);
    expect(game.declareWar(issuer, nation)).toBe(true);
    expect(game.proposePeace(issuer, nation)).toBe(true);
    expect(game.acceptPeace(nation, issuer)).toBe(true);
    issuer.buildUnit(UnitType.Port, game.ref(0, 0), {});
    nation.buildUnit(UnitType.Port, game.ref(0, 2), {});
    expect(game.setDiplomaticEmbargo(nation, issuer, true)).toBe(true);
    executeTicks(game, 1300);
    new NationDiplomacyBehavior(game, nation).maybeLiftEmbargo();
    expect(game.hasDiplomaticEmbargo(nation, issuer)).toBe(true);
  });
});

describe("ultimatum/embargo snapshot", () => {
  test("pending ultimatum, just cause and embargo survive a round trip", async () => {
    await setupUltimatum();
    const third = addNation(nationNameWith("merchant"), 2);
    third.setGold(1_000_000n);
    expect(game.issueUltimatum(issuer, target)).toBe(true);
    expect(game.issueUltimatum(third, issuer)).toBe(true);
    expect(game.rejectUltimatum(issuer, third)).toBe(true);
    expect(game.setDiplomaticEmbargo(target, issuer, true)).toBe(true);
    executeTicks(game, 3);

    const { restored, bytes, again } = await roundTrip(game, "plains");
    expect(again).toEqual(bytes);
    const rIssuer = restored.player("issuer");
    const rTarget = restored.player("target");
    const rThird = restored.player(third.id());
    const ultimatum = restored.ultimatumState(rIssuer, rTarget);
    expect(ultimatum).not.toBeNull();
    expect(ultimatum!.demandGold).toBe(100_000n);
    expect(restored.hasUltimatumJustCause(rThird, rIssuer)).toBe(true);
    expect(restored.hasDiplomaticEmbargo(rTarget, rIssuer)).toBe(true);
    expect(rTarget.canTrade(rIssuer)).toBe(false);
    // Anti-spam cooldown survived too.
    expect(restored.issueUltimatum(rIssuer, rTarget)).toBe(false);
  });
});
