import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { DefensiveLineExecution } from "@openfront/engine/execution/DefensiveLineExecution";
import { DestroyerExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { TradeShipExecution } from "@openfront/engine/execution/TradeShipExecution";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12l (Matheus): clicking defensive line early froze the
 * game, unfroze, froze again. Causes: (1) first isSeaTile built the
 * whole-map sea cache inside a tick (~1.4s on world); now warmed at
 * createGame and the build itself is inlined. (2) Every merchant on
 * the blocked route recomputed its detour A* in the same tick, with
 * a quadratic open-list scan, and again in sync every 100 ticks;
 * now heap A*, per-tick budget, stagger, blocker-signature cache.
 * (3) Unreachable anchor re-ran full A* every tick (NOT_FOUND was
 * uncached); now retried at most every 100 ticks.
 */
describe("defensive line activation does not freeze (29/12l)", () => {
  test("world map, convoy on route, line forms: no tick over 250ms", async () => {
    const game = await setup(
      "world",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Medium },
      [
        playerInfo("alice", PlayerType.Human),
        playerInfo("bob", PlayerType.Human),
      ],
    );
    const alice = game.player("alice");
    const bob = game.player("bob");
    const findPort = (cx: number, cy: number) => {
      for (let r = 0; r < 200; r++)
        for (let y = cy - r; y <= cy + r; y++)
          for (let x = cx - r; x <= cx + r; x++) {
            if (!game.isValidCoord(x, y)) continue;
            const t = game.ref(x, y);
            if (!game.isWater(t) && game.isShoreline(t)) return t;
          }
      throw new Error("no port");
    };
    const srcTile = findPort(600, 300);
    const dstTile = findPort(900, 300);
    bob.conquer(srcTile);
    alice.conquer(dstTile);
    const src = bob.buildUnit(UnitType.Port, srcTile, {});
    const dst = alice.buildUnit(UnitType.Port, dstTile, {});
    for (let i = 0; i < 30; i++) {
      game.addExecution(new TradeShipExecution(bob, src, dst));
    }
    executeTicks(game, 30);
    let anchorTile = bob.units(UnitType.TradeShip)[0].tile();
    for (let dx = 80; dx > 0; dx--) {
      const t = game.ref(game.x(anchorTile) + dx, game.y(anchorTile));
      if (game.isWater(t)) {
        anchorTile = t;
        break;
      }
    }
    const destroyer = alice.buildUnit(UnitType.Destroyer, anchorTile, {
      patrolTile: anchorTile,
    });
    game.addExecution(new DestroyerExecution(destroyer));
    game.addExecution(new DefensiveLineExecution(alice, destroyer.id()));
    let worst = 0;
    for (let tick = 0; tick < 300; tick++) {
      const start = performance.now();
      executeTicks(game, 1);
      worst = Math.max(worst, performance.now() - start);
    }
    expect(destroyer.warshipState().defensiveLineAnchor).toBeDefined();
    // Was ~1,580ms on the activation tick before the fix.
    expect(worst).toBeLessThan(250);
  }, 60_000);

  test("destination port inside blockade: merchant returns, no A* burn (29/12 noite)", async () => {
    const game = await setup(
      "world",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Medium },
      [
        playerInfo("alice", PlayerType.Human),
        playerInfo("bob", PlayerType.Human),
      ],
    );
    const alice = game.player("alice");
    const bob = game.player("bob");
    const findPort = (cx: number, cy: number) => {
      for (let r = 0; r < 200; r++)
        for (let y = cy - r; y <= cy + r; y++)
          for (let x = cx - r; x <= cx + r; x++) {
            if (!game.isValidCoord(x, y)) continue;
            const t = game.ref(x, y);
            if (!game.isWater(t) && game.isShoreline(t)) return t;
          }
      throw new Error("no port");
    };
    const srcTile = findPort(600, 300);
    const dstTile = findPort(900, 300);
    bob.conquer(srcTile);
    alice.conquer(dstTile);
    const src = bob.buildUnit(UnitType.Port, srcTile, {});
    const dst = alice.buildUnit(UnitType.Port, dstTile, {});
    // Line anchored on water near the destination port: the port
    // sits deep inside the 75-tile blockade disc, so no avoiding
    // route can enter. Before the enclosed-endpoint pre-check the
    // detour A* burned its full 40k-expansion cap discovering
    // that (334 such searches = 83% of expansions in profile).
    let anchorTile = dstTile;
    outer: for (let r = 5; r < 60; r++) {
      for (let y = game.y(dstTile) - r; y <= game.y(dstTile) + r; y++) {
        for (let x = game.x(dstTile) - r; x <= game.x(dstTile) + r; x++) {
          if (!game.isValidCoord(x, y)) continue;
          const t = game.ref(x, y);
          if (game.isWater(t)) {
            anchorTile = t;
            break outer;
          }
        }
      }
    }
    const destroyer = alice.buildUnit(UnitType.Destroyer, anchorTile, {
      patrolTile: anchorTile,
    });
    game.addExecution(new DestroyerExecution(destroyer));
    game.addExecution(new DefensiveLineExecution(alice, destroyer.id()));
    executeTicks(game, 5);
    expect(destroyer.warshipState().defensiveLineAnchor).toBeDefined();
    game.addExecution(new TradeShipExecution(bob, src, dst));
    executeTicks(game, 2);
    const merchant = bob.units(UnitType.TradeShip)[0];
    expect(merchant).toBeDefined();
    let worst = 0;
    for (let tick = 0; tick < 900 && merchant.isActive(); tick++) {
      const start = performance.now();
      executeTicks(game, 1);
      worst = Math.max(worst, performance.now() - start);
    }
    // Blocked voyage returned home unpaid and despawned instead of
    // sailing into the blockade or freezing ticks on detour A*.
    expect(merchant.isActive()).toBe(false);
    expect(worst).toBeLessThan(250);
  }, 60_000);
});
