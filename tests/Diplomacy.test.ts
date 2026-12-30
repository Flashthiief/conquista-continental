import {
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  DisplayMessageUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import { IntentSchema } from "@openfront/engine-api/Schemas";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { BreakAllianceExecution } from "@openfront/engine/execution/alliance/BreakAllianceExecution";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { DiplomacyExecution } from "@openfront/engine/execution/diplomacy/DiplomacyExecution";
import { NationAllianceBehavior } from "@openfront/engine/execution/nation/NationAllianceBehavior";
import { NationAttackBehavior } from "@openfront/engine/execution/nation/NationAttackBehavior";
import { NationDiplomacyBehavior } from "@openfront/engine/execution/nation/NationDiplomacyBehavior";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import { NationWarshipBehavior } from "@openfront/engine/execution/nation/NationWarshipBehavior";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { constructionExecution, executeTicks } from "./util/utils";

/**
 * Strong diplomacy (MVP fatia 1): birth shield, war declaration with a
 * warning window, and public reputation. TestConfig keeps the rules off
 * by default; these tests opt in with short windows.
 */

let game: Game;
let attacker: Player;
let defender: Player;

function conquerRow(player: Player, y: number, width = 10): void {
  for (let x = 0; x < width; x++) {
    player.conquer(game.ref(x, y));
  }
}

async function setupDiplomacy(
  opts: { warningTicks?: number; shieldTicks?: number } = {},
): Promise<void> {
  game = await setup(
    "plains",
    { infiniteGold: true, instantBuild: true, infiniteTroops: true },
    [
      playerInfo("attacker", PlayerType.Human),
      playerInfo("defender", PlayerType.Human),
    ],
  );
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(opts.warningTicks ?? 10);
  config.setBirthShieldTicks(opts.shieldTicks ?? 0);

  attacker = game.player("attacker");
  defender = game.player("defender");
  conquerRow(attacker, 0);
  conquerRow(defender, 1);
  attacker.addTroops(100_000);
  defender.addTroops(100_000);
}

function attack(from: Player, to: Player): void {
  game.addExecution(new AttackExecution(1000, from, to.id()));
  executeTicks(game, 2);
}

describe("strong diplomacy: war declaration", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("attack without declaration is blocked and declares war", () => {
    const defenderTiles = defender.numTilesOwned();
    game.addExecution(new AttackExecution(1000, attacker, defender.id()));
    const updates = game.executeNextTick();
    game.executeNextTick();

    expect(attacker.outgoingAttacks()).toHaveLength(0);
    expect(defender.numTilesOwned()).toBe(defenderTiles);

    const war = game.warState(attacker, defender);
    expect(war).not.toBeNull();
    expect(war!.declarerSmallID).toBe(attacker.smallID());
    expect(war!.active).toBe(false);
    expect(game.isWarActive(attacker, defender)).toBe(false);

    const messages = updates[GameUpdateType.DisplayEvent] as
      | DisplayMessageUpdate[]
      | undefined;
    expect(
      messages?.some(
        (m) => m.message === "events_display.war_declared_incoming",
      ),
    ).toBe(true);
  });

  test("attacks stay blocked during the warning, then unlock", () => {
    attack(attacker, defender); // declares
    attack(defender, attacker); // retaliation also blocked in the window
    expect(attacker.outgoingAttacks()).toHaveLength(0);
    expect(defender.outgoingAttacks()).toHaveLength(0);

    executeTicks(game, 12); // warning window (10 ticks) passes
    expect(game.isWarActive(attacker, defender)).toBe(true);

    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(1);
  });

  test("forming an alliance cancels a declared war", () => {
    attack(attacker, defender);
    expect(game.warState(attacker, defender)).not.toBeNull();

    attacker.createAllianceRequest(defender)?.accept();
    expect(game.warState(attacker, defender)).toBeNull();
  });

  test("neutral land and tribes need no declaration", () => {
    const tribeInfo = new PlayerInfo("tribe", PlayerType.Bot, null, "tribe");
    game.addPlayer(tribeInfo);
    const tribe = game.player("tribe");
    conquerRow(tribe, 2);
    // Defender borders the tribe (row 1 vs row 2).
    attack(defender, tribe);
    expect(defender.outgoingAttacks()).toHaveLength(1);
    expect(game.warState(defender, tribe)).toBeNull();

    game.addExecution(
      new AttackExecution(1000, attacker, game.terraNullius().id()),
    );
    executeTicks(game, 2);
    expect(attacker.outgoingAttacks()).toHaveLength(1);
  });

  test("nation AI declares through its attack and waits out the window", () => {
    const nationInfo = new PlayerInfo(
      "nation",
      PlayerType.Nation,
      null,
      "nation",
    );
    game.addPlayer(nationInfo);
    const nation = game.player("nation");
    conquerRow(nation, 2);
    nation.addTroops(100_000);

    const random = new PseudoRandom(42);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const behavior = new NationAttackBehavior(
      random,
      game,
      nation,
      0.5,
      0.5,
      0.2,
      new NationAllianceBehavior(random, game, nation, emoji),
      emoji,
      new NationWarshipBehavior(random, game, nation, emoji),
    );

    // Nation borders the defender (row 2 vs row 1): first attack declares.
    attack(nation, defender);
    expect(nation.outgoingAttacks()).toHaveLength(0);
    expect(game.warState(nation, defender)?.declarerSmallID).toBe(
      nation.smallID(),
    );
    // The AI does not waste attacks during the warning window.
    expect(behavior.shouldAttack(defender)).toBe(false);

    executeTicks(game, 12);
    expect(behavior.shouldAttack(defender)).toBe(true);
    attack(nation, defender);
    expect(nation.outgoingAttacks()).toHaveLength(1);
  });
});

describe("strong diplomacy: birth shield", () => {
  beforeEach(async () => {
    await setupDiplomacy({ shieldTicks: 1000 });
  });

  test("shield blocks land attacks without declaring war", () => {
    expect(game.isBirthShieldProtected(defender)).toBe(true);
    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(0);
    expect(game.warState(attacker, defender)).toBeNull();
  });

  test("shield blocks nukes", () => {
    constructionExecution(game, attacker, 0, 0, UnitType.MissileSilo);
    expect(attacker.units(UnitType.MissileSilo)).toHaveLength(1);
    // Target a defender tile (row 1).
    constructionExecution(game, attacker, 5, 1, UnitType.AtomBomb, 6);
    expect(attacker.units(UnitType.AtomBomb)).toHaveLength(0);
    expect(game.warState(attacker, defender)).toBeNull();
  });
});

describe("strong diplomacy: reputation", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("breaking an alliance drops public reputation", () => {
    expect(attacker.reputation()).toBe(100);
    attacker.createAllianceRequest(defender)?.accept();
    expect(attacker.isAlliedWith(defender)).toBe(true);

    game.addExecution(new BreakAllianceExecution(attacker, defender.id()));
    const updates = [game.executeNextTick(), game.executeNextTick()];

    expect(attacker.isAlliedWith(defender)).toBe(false);
    expect(attacker.betrayals()).toBe(1);
    expect(attacker.reputation()).toBe(75);
    // Reputation travels on the PlayerUpdate diff when it changes.
    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    expect(
      playerUpdates.some((u) => u.id === attacker.id() && u.reputation === 75),
    ).toBe(true);
    expect(defender.reputation()).toBe(100);
  });

  test("nuke without war declares instead of launching", () => {
    constructionExecution(game, attacker, 0, 0, UnitType.MissileSilo);
    constructionExecution(game, attacker, 5, 1, UnitType.AtomBomb, 6);
    expect(attacker.units(UnitType.AtomBomb)).toHaveLength(0);
    expect(game.warState(attacker, defender)).not.toBeNull();
  });
});

/**
 * Fatia 2: explicit declaration, peace offers, nation answers by
 * interest, and wars/proposals/reputation exposed to the client.
 */
describe("strong diplomacy: declare war intent", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("intent schemas parse", () => {
    for (const type of [
      "declareWar",
      "proposePeace",
      "acceptPeace",
      "rejectPeace",
    ]) {
      const field =
        type === "acceptPeace" || type === "rejectPeace"
          ? "proposer"
          : "recipient";
      expect(IntentSchema.parse({ type, [field]: "defender" }).type).toBe(type);
    }
  });

  test("declaring by intent opens the window without attacking", () => {
    game.addExecution(
      new DiplomacyExecution("declareWar", attacker, defender.id()),
    );
    const updates = game.executeNextTick();
    game.executeNextTick();

    const war = game.warState(attacker, defender);
    expect(war).not.toBeNull();
    expect(war!.declarerSmallID).toBe(attacker.smallID());
    expect(war!.active).toBe(false);
    expect(attacker.outgoingAttacks()).toHaveLength(0);

    const messages = updates[GameUpdateType.DisplayEvent] as
      | DisplayMessageUpdate[]
      | undefined;
    expect(
      messages?.some(
        (m) => m.message === "events_display.war_declared_incoming",
      ),
    ).toBe(true);

    // Attacks stay blocked during the warning, then unlock.
    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(0);
    executeTicks(game, 12);
    expect(game.isWarActive(attacker, defender)).toBe(true);
    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(1);
  });

  test("cannot declare twice, on an ally, or under the birth shield", async () => {
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(game.declareWar(defender, attacker)).toBe(false);

    await setupDiplomacy({ shieldTicks: 1000 });
    expect(game.declareWar(attacker, defender)).toBe(false);
    expect(game.warState(attacker, defender)).toBeNull();

    await setupDiplomacy();
    attacker.createAllianceRequest(defender)?.accept();
    expect(game.declareWar(attacker, defender)).toBe(false);
  });
});

describe("strong diplomacy: peace", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("proposing and accepting peace ends an active war", () => {
    // Extra territory so the marching attack cannot wipe the defender
    // out before the peace offer lands.
    for (let y = 5; y < 25; y++) conquerRow(defender, y, 10);
    game.declareWar(attacker, defender);
    executeTicks(game, 12);
    expect(game.isWarActive(attacker, defender)).toBe(true);
    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(1);

    game.addExecution(
      new DiplomacyExecution("proposePeace", attacker, defender.id()),
    );
    const proposed = game.executeNextTick();
    game.executeNextTick();
    expect(game.peaceProposal(attacker, defender)?.proposerSmallID).toBe(
      attacker.smallID(),
    );
    const messages = proposed[GameUpdateType.DisplayEvent] as
      | DisplayMessageUpdate[]
      | undefined;
    expect(
      messages?.some(
        (m) => m.message === "events_display.peace_proposed_incoming",
      ),
    ).toBe(true);

    game.addExecution(
      new DiplomacyExecution("acceptPeace", defender, attacker.id()),
    );
    game.executeNextTick();
    game.executeNextTick();

    expect(game.warState(attacker, defender)).toBeNull();
    expect(game.peaceProposal(attacker, defender)).toBeNull();
    // The marching attack stood down.
    expect(attacker.outgoingAttacks().every((a) => a.retreating())).toBe(true);

    // A fresh attack must declare all over again.
    attack(attacker, defender);
    expect(game.warState(attacker, defender)?.active).toBe(false);
  });

  test("peace also cancels a war still in its warning window", () => {
    game.declareWar(attacker, defender);
    expect(game.proposePeace(defender, attacker)).toBe(true);
    expect(game.acceptPeace(attacker, defender)).toBe(true);
    expect(game.warState(attacker, defender)).toBeNull();
  });

  test("rejecting peace keeps the war; proposing back accepts", () => {
    game.declareWar(attacker, defender);
    expect(game.proposePeace(attacker, defender)).toBe(true);
    expect(game.rejectPeace(defender, attacker)).toBe(true);
    expect(game.warState(attacker, defender)).not.toBeNull();
    expect(game.peaceProposal(attacker, defender)).toBeNull();

    expect(game.proposePeace(attacker, defender)).toBe(true);
    // Mutual offer = acceptance, like alliance requests.
    expect(game.proposePeace(defender, attacker)).toBe(true);
    expect(game.warState(attacker, defender)).toBeNull();
  });

  test("no peace without a war, no duplicate offers, offers expire", () => {
    expect(game.proposePeace(attacker, defender)).toBe(false);

    const config = game.config() as TestConfig;
    config.setPeaceProposalDurationTicks(5);
    game.declareWar(attacker, defender);
    expect(game.proposePeace(attacker, defender)).toBe(true);
    expect(game.proposePeace(attacker, defender)).toBe(false);
    executeTicks(game, 8);
    expect(game.peaceProposal(attacker, defender)).toBeNull();
    expect(game.acceptPeace(defender, attacker)).toBe(false);
    expect(game.warState(attacker, defender)).not.toBeNull();
  });

  test("wars, proposals and reputation travel on PlayerUpdate", () => {
    game.declareWar(attacker, defender);
    game.proposePeace(attacker, defender);
    const updates = [game.executeNextTick(), game.executeNextTick()];
    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    const mine = playerUpdates.filter((u) => u.id === attacker.id());
    const theirs = playerUpdates.filter((u) => u.id === defender.id());
    expect(
      mine.some(
        (u) =>
          u.wars?.some((w) => w.other === defender.smallID()) &&
          u.peaceProposals?.some(
            (p) => p.other === defender.smallID() && p.outgoing,
          ) &&
          // Deliberate declaration cost 5 reputation (slice C).
          u.reputation === 95,
      ),
    ).toBe(true);
    expect(
      theirs.some((u) =>
        u.peaceProposals?.some(
          (p) => p.other === attacker.smallID() && !p.outgoing,
        ),
      ),
    ).toBe(true);
  });
});

describe("strong diplomacy: nation answers peace by interest", () => {
  async function setupNation(): Promise<Player> {
    await setupDiplomacy();
    const nationInfo = new PlayerInfo(
      "nation",
      PlayerType.Nation,
      null,
      "nation",
    );
    game.addPlayer(nationInfo);
    const nation = game.player("nation");
    conquerRow(nation, 2);
    nation.addTroops(100_000);
    return nation;
  }

  test("a much weaker nation accepts peace", async () => {
    const nation = await setupNation();
    // Attacker dwarfs the nation in territory and troops.
    for (let y = 3; y < 13; y++) conquerRow(attacker, y, 10);
    attacker.addTroops(900_000);

    game.declareWar(attacker, nation);
    executeTicks(game, 12);
    expect(game.proposePeace(attacker, nation)).toBe(true);
    new NationDiplomacyBehavior(game, nation).handlePeaceProposals();
    expect(game.warState(attacker, nation)).toBeNull();
  });

  test("a much stronger nation refuses a fresh war's peace", async () => {
    const nation = await setupNation();
    for (let y = 3; y < 13; y++) conquerRow(nation, y, 10);
    nation.addTroops(900_000);
    attacker.setTroops(10_000);

    game.declareWar(attacker, nation);
    expect(game.proposePeace(attacker, nation)).toBe(true);
    new NationDiplomacyBehavior(game, nation).handlePeaceProposals();
    expect(game.warState(attacker, nation)).not.toBeNull();
    expect(game.peaceProposal(attacker, nation)).toBeNull();
  });

  test("low reputation makes the same offer untrustworthy", async () => {
    const nation = await setupNation();
    // Equals, war still in the warning window: clean proposer is
    // accepted, a known traitor is not.
    attacker.setTroops(100_000);
    nation.setTroops(100_000);
    game.declareWar(attacker, nation);
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptPeace(attacker)).toBe(true);

    attacker.addReputationPenalty(60);
    // 100 - 5 (deliberate declaration) - 60 = 35.
    expect(attacker.reputation()).toBe(35);
    expect(behavior.wouldAcceptPeace(attacker)).toBe(false);
  });
});

/**
 * Fatia 3: nation personality, non-aggression treaties, reputation in
 * AI decisions, betrayal memory, anti-leader coalition bias, and bots
 * proposing peace/treaties on their own initiative.
 */
import {
  allianceInterestScore,
  coalitionBias,
  coalitionLeader,
  personalityFor,
  warTargetScore,
} from "@openfront/engine/execution/nation/DiplomacyStrategy";

/** A nation name (id = name in tests) with the wanted personality. */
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

describe("strong diplomacy: nation personality", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("personality is deterministic from name/id and public", () => {
    expect(personalityFor("Brasil", "br-1")).toBe(
      personalityFor("Brasil", "br-1"),
    );
    const seen = new Set(
      Array.from({ length: 60 }, (_, i) =>
        personalityFor(`nation-${i}`, `nation-${i}`),
      ),
    );
    expect(seen.size).toBeGreaterThanOrEqual(3);

    const name = nationNameWith("merchant");
    const nation = addNation(name, 2);
    expect(nation.personality()).toBe("merchant");
    expect(attacker.personality()).toBeNull();

    const updates = [game.executeNextTick(), game.executeNextTick()];
    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    expect(
      playerUpdates.some(
        (u) => u.id === nation.id() && u.personality === "merchant",
      ),
    ).toBe(true);
  });
});

describe("strong diplomacy: non-aggression treaty", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("intent schemas parse", () => {
    for (const type of ["proposeTreaty", "acceptTreaty", "rejectTreaty"]) {
      const field = type === "proposeTreaty" ? "recipient" : "proposer";
      expect(IntentSchema.parse({ type, [field]: "defender" }).type).toBe(type);
    }
  });

  test("proposing and accepting starts a treaty; attacking breaks it at heavy cost", () => {
    game.addExecution(
      new DiplomacyExecution("proposeTreaty", attacker, defender.id()),
    );
    game.executeNextTick();
    game.executeNextTick();
    expect(game.treatyProposal(attacker, defender)?.proposerSmallID).toBe(
      attacker.smallID(),
    );

    game.addExecution(
      new DiplomacyExecution("acceptTreaty", defender, attacker.id()),
    );
    const updates = [game.executeNextTick(), game.executeNextTick()];
    const treaty = game.treatyState(attacker, defender);
    expect(treaty).not.toBeNull();
    expect(treaty!.expiresAt).toBeGreaterThan(game.ticks());
    const playerUpdates = updates.flatMap(
      (u) => u[GameUpdateType.Player] ?? [],
    );
    expect(
      playerUpdates.some((u) =>
        u.treaties?.some((t) => t.other === defender.smallID()),
      ),
    ).toBe(true);

    // The attack is blocked (no damage, warning window) but breaking
    // the treaty costs 30 reputation and is remembered.
    const defenderTiles = defender.numTilesOwned();
    attack(attacker, defender);
    expect(attacker.outgoingAttacks()).toHaveLength(0);
    expect(defender.numTilesOwned()).toBe(defenderTiles);
    expect(game.treatyState(attacker, defender)).toBeNull();
    expect(attacker.reputation()).toBe(70);
    expect(game.betrayalsAgainst(defender, attacker)).toBe(1);
    expect(game.warState(attacker, defender)?.active).toBe(false);
  });

  test("declaring war during a treaty also breaks it", () => {
    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.acceptTreaty(defender, attacker)).toBe(true);
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(game.treatyState(attacker, defender)).toBeNull();
    expect(attacker.reputation()).toBe(70);
    expect(game.warState(attacker, defender)).not.toBeNull();
  });

  test("treaty expires cleanly and can be renewed near expiry", () => {
    const config = game.config() as TestConfig;
    config.setNonAggressionTreatyDurationTicks(700);
    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.acceptTreaty(defender, attacker)).toBe(true);
    // Too early to renew.
    expect(game.proposeTreaty(attacker, defender)).toBe(false);

    executeTicks(game, 150); // 550 left, inside the 600-tick renew window
    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.acceptTreaty(defender, attacker)).toBe(true);
    const renewed = game.treatyState(attacker, defender);
    expect(renewed!.expiresAt - game.ticks()).toBeGreaterThan(650);

    executeTicks(game, 750);
    expect(game.treatyState(attacker, defender)).toBeNull();
    expect(attacker.reputation()).toBe(100);
    expect(defender.reputation()).toBe(100);
    // Living reputation: the honored treaty banked trust credit.
    expect(attacker.reputationCredit()).toBe(5);
    expect(defender.reputationCredit()).toBe(5);
    // Free again legally, but a deliberate declaration costs 5
    // reputation — here fully cushioned by the banked credit.
    expect(game.declareWar(attacker, defender)).toBe(true);
    expect(attacker.reputation()).toBe(100);
    expect(attacker.reputationCredit()).toBe(0);
  });

  test("no treaty at war or with an ally; reject and mutual offer", () => {
    game.declareWar(attacker, defender);
    expect(game.proposeTreaty(attacker, defender)).toBe(false);
    expect(game.proposePeace(attacker, defender)).toBe(true);
    expect(game.acceptPeace(defender, attacker)).toBe(true);

    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    expect(game.proposeTreaty(attacker, defender)).toBe(false);
    expect(game.rejectTreaty(defender, attacker)).toBe(true);
    expect(game.treatyState(attacker, defender)).toBeNull();

    expect(game.proposeTreaty(attacker, defender)).toBe(true);
    // Mutual offer = acceptance.
    expect(game.proposeTreaty(defender, attacker)).toBe(true);
    expect(game.treatyState(attacker, defender)).not.toBeNull();

    attacker.createAllianceRequest(defender)?.accept();
    // Alliance supersedes the treaty.
    expect(game.treatyState(attacker, defender)).toBeNull();
    expect(game.proposeTreaty(attacker, defender)).toBe(false);
  });

  test("nation AI never routine-attacks a treaty partner", () => {
    const nation = addNation(nationNameWith("expansionist"), 2);
    expect(game.proposeTreaty(defender, nation)).toBe(true);
    expect(game.acceptTreaty(nation, defender)).toBe(true);

    const random = new PseudoRandom(42);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const behavior = new NationAttackBehavior(
      random,
      game,
      nation,
      0.5,
      0.5,
      0.2,
      new NationAllianceBehavior(random, game, nation, emoji),
      emoji,
      new NationWarshipBehavior(random, game, nation, emoji),
    );
    expect(behavior.shouldAttack(defender)).toBe(false);
  });
});

describe("strong diplomacy: bots decide treaties by interest", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("merchant nation accepts a treaty with a strong neighbor", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 50_000);
    defender.setTroops(100_000);
    expect(game.proposeTreaty(defender, nation)).toBe(true);
    new NationDiplomacyBehavior(game, nation).handleTreatyProposals();
    expect(game.treatyState(defender, nation)).not.toBeNull();
  });

  test("expansionist nation refuses a treaty with a weak neighbor", () => {
    const nation = addNation(nationNameWith("expansionist"), 2, 300_000);
    defender.setTroops(100_000);
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptTreaty(defender)).toBe(false);
    expect(game.proposeTreaty(defender, nation)).toBe(true);
    behavior.handleTreatyProposals();
    expect(game.treatyState(defender, nation)).toBeNull();
    expect(game.treatyProposal(defender, nation)).toBeNull();
  });

  test("low reputation makes the same treaty offer untrustworthy", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 50_000);
    defender.setTroops(100_000);
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptTreaty(defender)).toBe(true);

    defender.addReputationPenalty(60);
    expect(defender.reputation()).toBe(40);
    expect(behavior.wouldAcceptTreaty(defender)).toBe(false);
  });

  test("bot proposes a treaty on its own initiative, with cooldown", () => {
    const nation = addNation(nationNameWith("merchant"), 2, 50_000);
    defender.setTroops(100_000);
    const behavior = new NationDiplomacyBehavior(game, nation);
    behavior.maybeProposeTreaty();
    expect(game.treatyProposal(nation, defender)?.proposerSmallID).toBe(
      nation.smallID(),
    );

    // Refused: the cooldown stops an immediate re-proposal.
    expect(game.rejectTreaty(defender, nation)).toBe(true);
    behavior.maybeProposeTreaty();
    expect(game.treatyProposal(nation, defender)).toBeNull();
  });
});

describe("strong diplomacy: reputation and memory in AI decisions", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("low reputation avoids alliance", async () => {
    const nation = addNation(nationNameWith("merchant"), 2);
    nation.updateRelation(attacker, 60); // friendly: inherited brain accepts
    const random = new PseudoRandom(7);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const alliance = new NationAllianceBehavior(random, game, nation, emoji);

    executeTicks(game, 105); // past the spawn-phase request rejection
    attacker.createAllianceRequest(nation);
    alliance.handleAllianceRequests();
    expect(nation.isAlliedWith(attacker)).toBe(true);

    await setupDiplomacy();
    const nation2 = addNation(nationNameWith("merchant"), 2);
    nation2.updateRelation(attacker, 60);
    attacker.addReputationPenalty(60);
    expect(allianceInterestScore(game, nation2, attacker)).toBeLessThanOrEqual(
      -2,
    );
    const emoji2 = new NationEmojiBehavior(random, game, nation2);
    executeTicks(game, 105);
    attacker.createAllianceRequest(nation2);
    new NationAllianceBehavior(
      random,
      game,
      nation2,
      emoji2,
    ).handleAllianceRequests();
    expect(nation2.isAlliedWith(attacker)).toBe(false);
  });

  test("betrayal is remembered: vengeful nation prices it in", () => {
    const nation = addNation(nationNameWith("vengeful"), 2);
    attacker.createAllianceRequest(nation)?.accept();
    expect(nation.isAlliedWith(attacker)).toBe(true);
    const alliance = attacker.allianceWith(nation);
    expect(alliance).not.toBeNull();
    attacker.breakAlliance(alliance!);

    expect(attacker.reputation()).toBe(75);
    expect(game.betrayalsAgainst(nation, attacker)).toBe(1);

    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptTreaty(attacker)).toBe(false);
    expect(warTargetScore(game, nation, attacker)).toBeGreaterThanOrEqual(4);
    expect(allianceInterestScore(game, nation, attacker)).toBeLessThanOrEqual(
      -2,
    );
  });
});

describe("strong diplomacy: anti-leader coalition bias", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  async function setupLeader(): Promise<{
    nation: Player;
    fellow: Player;
  }> {
    // Attacker runs away: 100 tiles vs 10 each for the rest.
    for (let y = 3; y < 13; y++) conquerRow(attacker, y, 10);
    const nation = addNation(nationNameWith("expansionist"), 13, 100_000);
    const fellow = addNation(nationNameWith("merchant"), 14, 100_000);
    attacker.setTroops(100_000);
    return { nation, fellow };
  }

  test("bias is measurable: warm to fellow, cold to leader", async () => {
    const { nation, fellow } = await setupLeader();
    expect(coalitionLeader(game)).toBe(attacker);
    expect(coalitionBias(game, nation, fellow)).toBe(2);
    expect(coalitionBias(game, nation, attacker)).toBe(-3);
    expect(warTargetScore(game, nation, attacker)).toBeGreaterThan(
      warTargetScore(game, nation, fellow) + 4,
    );
    expect(allianceInterestScore(game, nation, fellow)).toBeGreaterThan(
      allianceInterestScore(game, nation, attacker),
    );
    // No treaty with the leader from an expansionist neighbor.
    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.wouldAcceptTreaty(attacker)).toBe(false);
  });

  test("bot offers coalition alliance to a fellow non-leader", async () => {
    const { nation, fellow } = await setupLeader();
    new NationDiplomacyBehavior(game, nation).maybeFormCoalitionAlliance();
    executeTicks(game, 2);
    expect(
      fellow.incomingAllianceRequests().some((r) => r.requestor() === nation),
    ).toBe(true);
  });

  test("expansionist bot declares war on a bordering runaway leader", async () => {
    const { nation } = await setupLeader();
    expect(nation.sharesBorderWith(attacker)).toBe(true);
    new NationDiplomacyBehavior(game, nation).maybeDeclareWar();
    expect(game.warState(nation, attacker)?.declarerSmallID).toBe(
      nation.smallID(),
    );
  });
});

describe("strong diplomacy: bot proposes peace when losing", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("losing nation proposes peace on its own initiative", () => {
    const nation = addNation(nationNameWith("isolationist"), 2, 10_000);
    for (let y = 3; y < 13; y++) conquerRow(attacker, y, 10);
    attacker.setTroops(1_000_000);

    game.declareWar(attacker, nation);
    executeTicks(game, 12);
    expect(game.isWarActive(attacker, nation)).toBe(true);

    const behavior = new NationDiplomacyBehavior(game, nation);
    expect(behavior.peaceInterest(attacker)).toBeGreaterThanOrEqual(2);
    behavior.maybeProposePeace();
    expect(game.peaceProposal(nation, attacker)?.proposerSmallID).toBe(
      nation.smallID(),
    );
  });
});

describe("diplomacy list cache (29/12 noite perf)", () => {
  beforeEach(async () => {
    await setupDiplomacy();
  });

  test("war declared after warsOf in the same tick is not served stale", () => {
    // Prime the per-tick index before the declaration.
    expect(game.warsOf(attacker)).toEqual([]);
    expect(game.treatiesOf(attacker)).toEqual([]);
    expect(game.declareWar(attacker, defender)).toBe(true);
    // Same tick, no executeTicks: the version bump must rebuild.
    expect(game.warsOf(attacker).map((w) => w.other)).toEqual([defender]);
    expect(game.warsOf(defender).map((w) => w.other)).toEqual([attacker]);
    // Peace in the same tick also reflects immediately.
    expect(game.proposePeace(attacker, defender)).toBe(true);
    expect(game.acceptPeace(defender, attacker)).toBe(true);
    expect(game.warsOf(attacker)).toEqual([]);
  });
});
