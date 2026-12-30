import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import {
  DisplayMessageUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import { DiplomacyExecution } from "@openfront/engine/execution/diplomacy/DiplomacyExecution";
import { warTargetScore } from "@openfront/engine/execution/nation/DiplomacyStrategy";
import { Game, Player } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12 (Matheus): declarar guerra contra bot aliado de
 * outros bots faz os aliados BOT declararem guerra automaticamente
 * contra o agressor (só quem tem aliança direta com a vítima).
 * Jogador real aliado decide por si, nunca automático. Aviso na
 * tela (banner + bordas roxas) quando envolve o jogador.
 */

let game: Game;
let aggressor: Player;
let victim: Player;
let botAlly: Player;
let botAlly2: Player;
let humanAlly: Player;
let distant: Player;

async function setupChain(): Promise<void> {
  game = await setup(
    "plains",
    { infiniteGold: true, instantBuild: true, infiniteTroops: true },
    [
      playerInfo("aggressor", PlayerType.Human),
      playerInfo("victim", PlayerType.Nation),
      playerInfo("botAlly", PlayerType.Nation),
      playerInfo("botAlly2", PlayerType.Nation),
      playerInfo("humanAlly", PlayerType.Human),
      playerInfo("distant", PlayerType.Nation),
    ],
  );
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(100);
  config.setBirthShieldTicks(0);
  const players = [
    (aggressor = game.player("aggressor")),
    (victim = game.player("victim")),
    (botAlly = game.player("botAlly")),
    (botAlly2 = game.player("botAlly2")),
    (humanAlly = game.player("humanAlly")),
    (distant = game.player("distant")),
  ];
  players.forEach((player, y) => {
    for (let x = 0; x < 10; x++) player.conquer(game.ref(x, y));
    // Equal strength: bot allies pass the chain strength gate
    // (slice C, item 5). setTroops, not addTroops: infiniteTroops
    // spawns the human with 1M, which would make every ally a
    // suicide joiner and correctly keep them out.
    player.setTroops(100_000);
  });
}

function ally(a: Player, b: Player): void {
  a.createAllianceRequest(b)?.accept();
}

describe("war chain: bot allies join, humans decide", () => {
  beforeEach(async () => {
    await setupChain();
  });

  test("declaring on a bot pulls its bot allies in, with the warning window", () => {
    ally(victim, botAlly);
    ally(victim, botAlly2);
    expect(game.declareWar(aggressor, victim)).toBe(true);
    for (const joined of [botAlly, botAlly2]) {
      const war = game.warState(joined, aggressor);
      expect(war).not.toBeNull();
      expect(war!.declarerSmallID).toBe(joined.smallID());
      expect(war!.active).toBe(false); // same 60s-style warning
    }
    executeTicks(game, 101);
    expect(game.isWarActive(botAlly, aggressor)).toBe(true);
    // No reputation cost for defending an ally.
    expect(botAlly.reputation()).toBe(100);
  });

  test("human ally is notified but never auto-joins", () => {
    ally(victim, humanAlly);
    ally(victim, botAlly);
    game.addExecution(
      new DiplomacyExecution("declareWar", aggressor, victim.id()),
    );
    const messages: DisplayMessageUpdate[] = [];
    for (let i = 0; i < 3; i++) {
      const updates = game.executeNextTick();
      messages.push(
        ...((updates[GameUpdateType.DisplayEvent] ??
          []) as DisplayMessageUpdate[]),
      );
    }
    expect(game.warState(humanAlly, aggressor)).toBeNull();
    expect(game.warState(botAlly, aggressor)).not.toBeNull();
    // The ally warning was queued for the human ally on declaration.
    expect(
      messages.some(
        (m) =>
          m.message === "events_display.war_declared_ally" &&
          m.playerID === humanAlly.smallID(),
      ),
    ).toBe(true);
  });

  test("no cascade: ally of an ally does not join", () => {
    ally(victim, botAlly);
    ally(botAlly, distant); // distant is NOT allied with the victim
    game.declareWar(aggressor, victim);
    expect(game.warState(botAlly, aggressor)).not.toBeNull();
    expect(game.warState(distant, aggressor)).toBeNull();
  });

  test("ally allied to the aggressor too, or bound by treaty, stays out", () => {
    ally(victim, botAlly);
    ally(botAlly, aggressor);
    ally(victim, botAlly2);
    // Treaty between botAlly2 and the aggressor is honored.
    expect(game.proposeTreaty(botAlly2, aggressor)).toBe(true);
    expect(game.acceptTreaty(aggressor, botAlly2)).toBe(true);
    game.declareWar(aggressor, victim);
    expect(game.warState(botAlly, aggressor)).toBeNull();
    expect(game.warState(botAlly2, aggressor)).toBeNull();
  });

  test("bots price the allied bloc before declaring", () => {
    const alone = warTargetScore(game, distant, victim);
    ally(victim, botAlly);
    ally(victim, botAlly2);
    const bloc = warTargetScore(game, distant, victim);
    expect(bloc).toBeLessThan(alone);
    expect(alone - bloc).toBe(4); // -2 per bot ally
  });
});
