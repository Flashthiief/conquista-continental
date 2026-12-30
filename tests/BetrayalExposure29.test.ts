import {
  PlayerInfo,
  PlayerType,
} from "@openfront/engine-api/game/GameTypes";
import { personalityFor } from "@openfront/engine-lib/Personality";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { BreakAllianceExecution } from "@openfront/engine/execution/alliance/BreakAllianceExecution";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import {
  betrayalExposureLimit,
  betrayalExposureRisk,
  warTargetScore,
} from "@openfront/engine/execution/nation/DiplomacyStrategy";
import { NationAllianceBehavior } from "@openfront/engine/execution/nation/NationAllianceBehavior";
import { NationAttackBehavior } from "@openfront/engine/execution/nation/NationAttackBehavior";
import { NationDiplomacyBehavior } from "@openfront/engine/execution/nation/NationDiplomacyBehavior";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import { NationWarshipBehavior } from "@openfront/engine/execution/nation/NationWarshipBehavior";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12 (Matheus): "quando alguem trai o escudo de 60
 * segundos cai para todos, entao se eu trair todos podem me atacar
 * sem precisar declarar guerra ou seja isso deixa as aliancas mais
 * fortes" + "deixa isso explicado para os bots tambem".
 *
 * Breaking an alliance/treaty exposes the betrayer for 5 min:
 * ANY real player may attack/declare on them with no warning and
 * no reputation cost. The betrayer still waits the normal warning
 * attacking others; the birth shield still protects a newborn;
 * reconciliation clears the victim's own just cause but not the
 * public exposure window — only time does. Bots understand both
 * sides: they punish an exposed traitor together, and they price
 * the exposure risk before betraying.
 */

let game: Game;
let betrayer: Player;
let victim: Player;
let third: Player;

async function setupExposure(
  opts: { exposureTicks?: number; shieldTicks?: number } = {},
): Promise<void> {
  game = await setup(
    "plains",
    { infiniteGold: true, instantBuild: true, infiniteTroops: true },
    [
      playerInfo("betrayer", PlayerType.Human),
      playerInfo("victim", PlayerType.Human),
      playerInfo("third", PlayerType.Human),
    ],
  );
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(100);
  config.setBirthShieldTicks(opts.shieldTicks ?? 0);
  config.setBetrayalExposureTicks(opts.exposureTicks ?? 1000);
  betrayer = game.player("betrayer");
  victim = game.player("victim");
  third = game.player("third");
  for (const [player, y] of [
    [betrayer, 0],
    [victim, 1],
    [third, 2],
  ] as const) {
    for (let x = 0; x < 10; x++) player.conquer(game.ref(x, y));
    player.addTroops(100_000);
  }
  // Bridge so `third` also borders the betrayer (attacks need a
  // shared border), not only the victim.
  for (let y = 0; y < 3; y++) third.conquer(game.ref(10, y));
}

function attack(from: Player, to: Player): void {
  game.addExecution(new AttackExecution(1000, from, to.id()));
  executeTicks(game, 2);
}

function breakAlliance(): void {
  betrayer.createAllianceRequest(victim)?.accept();
  game.addExecution(new BreakAllianceExecution(betrayer, victim.id()));
  executeTicks(game, 2);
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
  for (let x = 0; x < 10; x++) nation.conquer(game.ref(x, row));
  nation.addTroops(troops);
  return nation;
}

describe("betrayal exposure: the shield falls for everyone", () => {
  beforeEach(async () => {
    await setupExposure();
  });

  test("third party attacks the exposed betrayer with no wait, no reputation cost", () => {
    breakAlliance();
    expect(game.isBetrayalExposed(betrayer)).toBe(true);
    expect(game.isBetrayalExposed(victim)).toBe(false);
    expect(betrayer.reputation()).toBe(75);

    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(third, betrayer)).toBe(true);
    // Punishing a traitor is free.
    expect(third.reputation()).toBe(100);
  });

  test("third party declares war on the exposed betrayer with zero warning", () => {
    breakAlliance();
    expect(game.declareWar(third, betrayer)).toBe(true);
    expect(game.isWarActive(third, betrayer)).toBe(true);
    expect(game.warState(third, betrayer)!.activeAt).toBe(
      game.warState(third, betrayer)!.declaredAt,
    );
    expect(third.reputation()).toBe(100);
  });

  test("broken treaty also exposes the breaker to everyone", () => {
    expect(game.proposeTreaty(betrayer, victim)).toBe(true);
    expect(game.acceptTreaty(victim, betrayer)).toBe(true);
    attack(betrayer, victim); // breaks the treaty, attack blocked
    expect(betrayer.outgoingAttacks()).toHaveLength(0);
    expect(game.isBetrayalExposed(betrayer)).toBe(true);

    // A third party who was already inside a warning window
    // against the betrayer is released by the exposure too.
    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(third, betrayer)).toBe(true);
  });

  test("betrayer attacking a third party still waits the normal warning", () => {
    breakAlliance();
    attack(betrayer, third);
    expect(betrayer.outgoingAttacks()).toHaveLength(0);
    expect(game.warState(betrayer, third)).not.toBeNull();
    expect(game.isWarActive(betrayer, third)).toBe(false);
    // And the third party may end that wait by striking the
    // exposed betrayer back immediately.
    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(third, betrayer)).toBe(true);
  });

  test("exposure expires: third parties wait again afterwards", async () => {
    await setupExposure({ exposureTicks: 20 });
    breakAlliance();
    expect(game.isBetrayalExposed(betrayer)).toBe(true);
    executeTicks(game, 30);
    expect(game.isBetrayalExposed(betrayer)).toBe(false);
    expect(game.betrayalExposedUntil(betrayer)).toBe(0);

    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(0);
    expect(game.isWarActive(third, betrayer)).toBe(false);
    // The victim's own just cause does not expire with the window.
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(true);
  });

  test("reconciliation clears the victim's just cause, not the public exposure", () => {
    breakAlliance();
    expect(game.proposeTreaty(victim, betrayer)).toBe(true);
    expect(game.acceptTreaty(betrayer, victim)).toBe(true);
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(false);
    // The map still remembers for the rest of the window.
    expect(game.isBetrayalExposed(betrayer)).toBe(true);
    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(1);
  });

  test("an ally of the betrayer cannot use the window for free", () => {
    breakAlliance();
    third.createAllianceRequest(betrayer)?.accept();
    expect(third.isAlliedWith(betrayer)).toBe(true);
    // Declaring on an ally is not a thing; attacking one is the
    // ally's own betrayal (surprise path), never a free strike.
    expect(game.declareWar(third, betrayer)).toBe(false);
  });

  test("birth shield still protects an exposed newborn", async () => {
    await setupExposure({ shieldTicks: 100_000 });
    breakAlliance();
    expect(game.isBetrayalExposed(betrayer)).toBe(true);
    expect(game.isBirthShieldProtected(betrayer)).toBe(true);
    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(0);
    expect(game.declareWar(third, betrayer)).toBe(false);
  });
});

describe("betrayal exposure: bots understand both sides", () => {
  beforeEach(async () => {
    await setupExposure();
  });

  test("warTargetScore marks an exposed traitor as a coalition target", () => {
    const nation = addNation(nationNameWith("expansionist"), 3);
    const before = warTargetScore(game, nation, betrayer);
    breakAlliance();
    const after = warTargetScore(game, nation, betrayer);
    // +4 exposure, +1 reputation drop below 75.
    expect(after - before).toBeGreaterThanOrEqual(4);
    expect(after).toBeGreaterThanOrEqual(4);
  });

  test("bot declares war on a bordering exposed traitor immediately", () => {
    // Nation on row 3 borders `third` (row 2), who will betray.
    const nation = addNation(nationNameWith("merchant"), 3, 100_000);
    third.createAllianceRequest(victim)?.accept();
    game.addExecution(new BreakAllianceExecution(third, victim.id()));
    executeTicks(game, 2);
    expect(game.isBetrayalExposed(third)).toBe(true);
    expect(nation.sharesBorderWith(third)).toBe(true);
    nation.setTroops(100_000);
    third.setTroops(100_000);

    new NationDiplomacyBehavior(game, nation).maybeDeclareWar();
    expect(game.warState(nation, third)).not.toBeNull();
    expect(game.isWarActive(nation, third)).toBe(true);
    expect(nation.reputation()).toBe(100);
  });

  test("bot attack brain does not hold back against an exposed human", () => {
    const nation = addNation(nationNameWith("merchant"), 3);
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
    breakAlliance();
    expect(behavior.shouldAttack(betrayer)).toBe(true);
  });

  test("bot prices exposure before betraying: strong map, no betrayal", () => {
    // Expansionist nation allied with a very weak victim; strong
    // neighbors surround it, so betraying would expose it to a
    // punishment it cannot absorb.
    const nation = addNation(nationNameWith("expansionist"), 3, 100_000);
    victim.setTroops(1_000); // 100x weaker: inherited brain betrays
    betrayer.setTroops(500_000);
    third.setTroops(500_000);
    nation.createAllianceRequest(victim)?.accept();
    expect(nation.isAlliedWith(victim)).toBe(true);
    expect(betrayalExposureRisk(game, nation)).toBeGreaterThan(
      betrayalExposureLimit(nation, false),
    );

    const random = new PseudoRandom(7);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const alliance = new NationAllianceBehavior(random, game, nation, emoji);
    const result = alliance.maybeBetray(victim, null, [victim], []);
    expect(result).toBe(false);
    expect(nation.isAlliedWith(victim)).toBe(true);
    expect(game.isBetrayalExposed(nation)).toBe(false);
  });

  test("bot still betrays when nobody around can punish it", () => {
    const nation = addNation(nationNameWith("expansionist"), 3, 1_000_000);
    victim.setTroops(1_000);
    betrayer.setTroops(1_000);
    third.setTroops(1_000);
    nation.createAllianceRequest(victim)?.accept();
    expect(betrayalExposureRisk(game, nation)).toBeLessThanOrEqual(
      betrayalExposureLimit(nation, false),
    );

    const random = new PseudoRandom(7);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const alliance = new NationAllianceBehavior(random, game, nation, emoji);
    const result = alliance.maybeBetray(victim, null, [victim], []);
    expect(result).toBe(true);
    expect(nation.isAlliedWith(victim)).toBe(false);
    // And now the bot itself is exposed to everyone.
    expect(game.isBetrayalExposed(nation)).toBe(true);
  });
});
