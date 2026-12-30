import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { BreakAllianceExecution } from "@openfront/engine/execution/alliance/BreakAllianceExecution";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import {
  isRiverTile,
  isSeaTile,
  nearestSeaTile,
} from "@openfront/engine/execution/SeaNavigation";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12 (Matheus), itens 3, 4 e 6:
 *
 * 3. One special stuck in a river: a wide pocket inside a narrow
 *    channel classified as "sea" (1-tile sea component, 0 sea
 *    neighbours) stopped the river escape and sea-only navigation
 *    had no legal step out. Sea now means a real wide-water
 *    component (size + open water), so the escape sails through
 *    the pocket to the ocean.
 * 4. Specials doubled in price (destroyer 300k->1.2M, submarine
 *    600k->2.4M, carrier 2.5M->7.5M, planted mine 50k->300k).
 * 6. Betrayal without waiting: breaking an alliance/treaty gives
 *    the victim total just cause — declare/attack back with no
 *    warning. The betrayer still pays reputation and still waits
 *    the normal warning. (Third parties: see exposure, same day.)
 */

describe("item 3: wide pocket inside a river is not sea", () => {
  test("pocket tile is not sea, escape sails through it to the ocean", async () => {
    // half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
    // Carve a channel junction into the land: horizontal channel
    // to the ocean, vertical channel, and both diagonals through
    // (4,8). Every axis run through (4,8) is long, so the old
    // axis rule called it sea while every neighbour is a river
    // tile — the exact 1-tile pocket that trapped ships on the
    // South America map (Orinoco mouth, Patagonia).
    const game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true },
      [playerInfo("alice", PlayerType.Human)],
    );
    const alice = game.player("alice");
    const carve = (x: number, y: number) => {
      if (x >= 0 && x < 16 && y >= 0 && y < 16) {
        game.map().setWater(game.ref(x, y));
      }
    };
    for (let x = 4; x < 8; x++) carve(x, 8);
    for (let y = 0; y < 16; y++) carve(4, y);
    for (let k = 1; k <= 4; k++) {
      carve(4 + k, 8 + k);
      carve(4 - k, 8 - k);
      carve(4 + k, 8 - k);
      carve(4 - k, 8 + k);
    }
    const pocket = game.ref(4, 8);
    // The pocket itself is wide (not a narrow river tile)...
    expect(isRiverTile(game, pocket)).toBe(false);
    // ...but it is not sea, and its river mouth is the real ocean.
    expect(isSeaTile(game, pocket)).toBe(false);
    const mouth = nearestSeaTile(game, pocket);
    expect(mouth).toBeDefined();
    expect(game.x(mouth!)).toBeGreaterThanOrEqual(8);
    // Channel tiles stay river, ocean tiles stay sea.
    expect(isRiverTile(game, game.ref(6, 8))).toBe(true);
    expect(isSeaTile(game, game.ref(6, 8))).toBe(false);
    expect(isSeaTile(game, game.ref(12, 8))).toBe(true);

    // A destroyer that finds itself in the pocket sails out to
    // the sea instead of sitting there forever.
    for (let x = 0; x < 7; x++) {
      if (!game.isWater(game.ref(x, 2))) alice.conquer(game.ref(x, 2));
    }
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const destroyer = alice.buildUnit(UnitType.Destroyer, pocket, {
      patrolTile: game.ref(12, 8),
    });
    game.addExecution(new DestroyerExecution(destroyer));
    executeTicks(game, 60);
    expect(isSeaTile(game, destroyer.tile())).toBe(true);
  });
});

describe("item 4: special naval costs doubled", () => {
  test("first hull and cap for destroyer/submarine/carrier/mine", async () => {
    const game = await setup("half_land_half_ocean", {}, [
      playerInfo("alice", PlayerType.Human),
    ]);
    const alice = game.player("alice");
    const cost = (type: UnitType, extraUnits = 0) =>
      game.unitInfo(type).cost(game, alice, extraUnits);
    // Before: 150k->600k, 300k->1.2M, 1.25M->3.75M, 25k->150k.
    expect(cost(UnitType.Destroyer)).toBe(300_000n);
    expect(cost(UnitType.Destroyer, 10)).toBe(1_200_000n);
    expect(cost(UnitType.Submarine)).toBe(600_000n);
    expect(cost(UnitType.Submarine, 10)).toBe(2_400_000n);
    expect(cost(UnitType.AircraftCarrier)).toBe(2_500_000n);
    expect(cost(UnitType.AircraftCarrier, 10)).toBe(7_500_000n);
    expect(cost(UnitType.NavalMine)).toBe(50_000n);
    expect(cost(UnitType.NavalMine, 10)).toBe(300_000n);
  });
});

describe("item 6: betrayal gives the victim total just cause", () => {
  let game: Game;
  let betrayer: Player;
  let victim: Player;
  let third: Player;

  beforeEach(async () => {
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
    config.setBirthShieldTicks(0);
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
  });

  function attack(from: Player, to: Player): void {
    game.addExecution(new AttackExecution(1000, from, to.id()));
    executeTicks(game, 2);
  }

  function breakAlliance(): void {
    betrayer.createAllianceRequest(victim)?.accept();
    game.addExecution(new BreakAllianceExecution(betrayer, victim.id()));
    executeTicks(game, 2);
  }

  test("broken alliance: victim attacks back immediately, betrayer pays -25", () => {
    breakAlliance();
    expect(betrayer.reputation()).toBe(75);
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(true);
    expect(game.hasBetrayalRetaliation(betrayer, victim)).toBe(false);

    // No declaration wait: the attack lands and the war is active.
    attack(victim, betrayer);
    expect(victim.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(victim, betrayer)).toBe(true);
    // Just cause is consumed by using it.
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(false);
  });

  test("broken alliance: victim declares war with zero warning", () => {
    breakAlliance();
    expect(game.declareWar(victim, betrayer)).toBe(true);
    expect(game.isWarActive(victim, betrayer)).toBe(true);
    expect(game.warState(victim, betrayer)!.activeAt).toBe(
      game.warState(victim, betrayer)!.declaredAt,
    );
  });

  test("broken treaty: warning restrains only the breaker", () => {
    expect(game.proposeTreaty(betrayer, victim)).toBe(true);
    expect(game.acceptTreaty(victim, betrayer)).toBe(true);

    // Betrayer attacks: treaty breaks (-30), attack blocked, war
    // declared with the warning window.
    attack(betrayer, victim);
    expect(betrayer.reputation()).toBe(70);
    expect(betrayer.outgoingAttacks()).toHaveLength(0);
    expect(game.warState(betrayer, victim)).not.toBeNull();
    expect(game.isWarActive(betrayer, victim)).toBe(false);
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(true);

    // Betrayer attacking again gains nothing from the betrayal.
    attack(betrayer, victim);
    expect(betrayer.outgoingAttacks()).toHaveLength(0);
    expect(game.isWarActive(betrayer, victim)).toBe(false);

    // Victim retaliates inside the window: immediate war.
    attack(victim, betrayer);
    expect(victim.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(victim, betrayer)).toBe(true);
  });

  test("betrayer attacking first after breaking an alliance waits normally", () => {
    breakAlliance();
    attack(betrayer, victim);
    expect(betrayer.outgoingAttacks()).toHaveLength(0);
    expect(game.warState(betrayer, victim)).not.toBeNull();
    expect(game.isWarActive(betrayer, victim)).toBe(false);
    // ...and the victim can still end that wait by retaliating.
    attack(victim, betrayer);
    expect(victim.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(victim, betrayer)).toBe(true);
  });

  test("third party punishes the exposed betrayer, waits against anyone else", () => {
    // Superseded later on 29/12: "o escudo de 60 segundos cai para
    // todos" — see tests/BetrayalExposure29.test.ts.
    breakAlliance();
    for (let y = 0; y < 3; y++) third.conquer(game.ref(10, y));
    attack(third, betrayer);
    expect(third.outgoingAttacks()).toHaveLength(1);
    expect(game.isWarActive(third, betrayer)).toBe(true);
    expect(game.declareWar(third, victim)).toBe(true);
    expect(game.isWarActive(third, victim)).toBe(false);
  });

  test("reconciliation (new treaty) ends just cause", () => {
    breakAlliance();
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(true);
    expect(game.proposeTreaty(victim, betrayer)).toBe(true);
    expect(game.acceptTreaty(betrayer, victim)).toBe(true);
    expect(game.hasBetrayalRetaliation(victim, betrayer)).toBe(false);
    // Attacking now is the victim breaking the treaty: blocked,
    // reputation cost, normal warning.
    attack(victim, betrayer);
    expect(victim.outgoingAttacks()).toHaveLength(0);
    expect(victim.reputation()).toBe(70);
    expect(game.isWarActive(victim, betrayer)).toBe(false);
  });
});
