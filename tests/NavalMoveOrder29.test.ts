import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { MoveWarshipExecution } from "@openfront/engine/execution/MoveWarshipExecution";
import {
  AircraftCarrierExecution,
  DestroyerExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Regressão 29/12 (Matheus, testando o patch): "não consigo mais
 * mover as unidades navais, clico nelas e clico pra onde quero e
 * não obedece, nem o botão Mover". Ordem de mover tem que levar
 * CADA tipo naval até o destino ordenado.
 */
describe("naval move order reaches destination (29/12 regression)", () => {
  const cases: Array<{
    type: UnitType;
    make: (unit: never) => never;
  }> = [
    { type: UnitType.Warship, make: (u) => new WarshipExecution(u) as never },
    {
      type: UnitType.Destroyer,
      make: (u) => new DestroyerExecution(u) as never,
    },
    {
      type: UnitType.Submarine,
      make: (u) => new SubmarineExecution(u) as never,
    },
    {
      type: UnitType.AircraftCarrier,
      make: (u) => new AircraftCarrierExecution(u) as never,
    },
  ];

  for (const { type, make } of cases) {
    test(`${type} sails to the ordered tile`, async () => {
      const game = await setup(
        "half_land_half_ocean",
        { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
        [playerInfo("alice", PlayerType.Human)],
      );
      const alice = game.player("alice");
      const start = game.ref(10, 7);
      const dest = game.ref(14, 12);
      const ship = alice.buildUnit(type, start, { patrolTile: start });
      game.addExecution(make(ship as never));
      executeTicks(game, 3);
      game.addExecution(new MoveWarshipExecution(alice, [ship.id()], dest));
      // Distance is ~9 tiles; carrier sails every other tick. Track
      // the closest approach: after arriving it resumes patrolling
      // around the destination, so final position may drift away.
      let minDist = Infinity;
      for (let i = 0; i < 60; i++) {
        executeTicks(game, 1);
        minDist = Math.min(minDist, game.manhattanDist(ship.tile(), dest));
      }
      expect(minDist).toBeLessThanOrEqual(1);
    });
  }
});
