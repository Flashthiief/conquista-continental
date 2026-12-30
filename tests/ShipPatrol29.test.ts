import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  fartherEndpoint,
  patrolEndpoints,
} from "@openfront/engine/execution/SeaNavigation";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12k (Matheus): navio em patrulha parecia à deriva,
 * girando bugado. Agora é vai-e-volta direcional em eixo fixo.
 */
describe("directional ship patrol (29/12k)", () => {
  test("endpoints sit on opposite sides of the patrol tile", async () => {
    const game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
      [playerInfo("alice", PlayerType.Human)],
    );
    const center = game.ref(12, 7);
    const ends = patrolEndpoints(game, center, 6, 1, () => true);
    expect(ends).toBeDefined();
    const [a, b] = ends!;
    // Opposite rays: center roughly between the endpoints.
    expect((game.x(a) - 12) * (game.x(b) - 12) + (game.y(a) - 7) * (game.y(b) - 7)).toBeLessThan(0);
    expect(fartherEndpoint(game, a, ends!)).toBe(b);
    expect(fartherEndpoint(game, b, ends!)).toBe(a);
  });

  test("warship trajectory stays on its axis, reversing at the ends", async () => {
    const game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
      [playerInfo("alice", PlayerType.Human)],
    );
    const alice = game.player("alice");
    const ship = alice.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    game.addExecution(new WarshipExecution(ship));
    const points: Array<[number, number]> = [];
    for (let i = 0; i < 200; i++) {
      executeTicks(game, 1);
      points.push([game.x(ship.tile()), game.y(ship.tile())]);
    }
    // Ship actually sailed (not parked) ...
    const xs = points.map((p) => p[0]);
    const ys = points.map((p) => p[1]);
    const span = Math.max(
      Math.max(...xs) - Math.min(...xs),
      Math.max(...ys) - Math.min(...ys),
    );
    expect(span).toBeGreaterThan(4);
    // ... and stayed near one axis through the patrol tile: lateral
    // deviation from the best-fit line through (12,7) is small.
    const [ex, ey] = points[points.length - 1];
    let dx = ex - 12;
    let dy = ey - 7;
    if (dx === 0 && dy === 0) {
      dx = 1;
      dy = 0;
    }
    const len = Math.hypot(dx, dy);
    dx /= len;
    dy /= len;
    let maxLateral = 0;
    for (const [x, y] of points) {
      const lateral = Math.abs((x - 12) * dy - (y - 7) * dx);
      maxLateral = Math.max(maxLateral, lateral);
    }
    expect(maxLateral).toBeLessThanOrEqual(3);
    // Few course reversals: back-and-forth, not random wandering.
    let reversals = 0;
    let lastDir = 0;
    for (let i = 10; i < points.length; i += 10) {
      const vx = points[i][0] - points[i - 10][0];
      const vy = points[i][1] - points[i - 10][1];
      const dir = Math.sign(vx * dx + vy * dy);
      if (dir !== 0 && lastDir !== 0 && dir !== lastDir) reversals++;
      if (dir !== 0) lastDir = dir;
    }
    expect(reversals).toBeLessThanOrEqual(16);
  });
});
