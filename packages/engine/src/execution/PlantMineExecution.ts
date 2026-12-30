import { TileRef } from "@openfront/engine-api/game/GameMap";
import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { zInt, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/**
 * Player order: a destroyer plants a naval mine (rodada 28/12 —
 * mines are no longer built at a port; only destroyers plant them,
 * in water near themselves). With a tile, the order is recorded as
 * warshipState.orderedPlantTile and the destroyer's own execution
 * sails there and plants within navalMinePlantRange, paying the
 * NavalMine cost curve under its plant cooldown. Without a tile,
 * the ordered tile is the destroyer's current tile (plant beside
 * itself). A move/attack order clears the plant order, and vice
 * versa.
 */
export class PlantMineExecution implements Execution {
  constructor(
    private owner: Player,
    private unitId: number,
    private tile?: TileRef,
  ) {}

  init(mg: Game, _ticks: number): void {
    const unit = mg.unit(this.unitId);
    if (
      unit === undefined ||
      unit.owner() !== this.owner ||
      !unit.isActive() ||
      unit.type() !== UnitType.Destroyer ||
      (this.tile !== undefined && !mg.isValidRef(this.tile))
    ) {
      console.warn(
        `PlantMineExecution: invalid order unit=${this.unitId} tile=${this.tile}`,
      );
      return;
    }
    unit.updateWarshipState({
      orderedPlantTile: this.tile ?? unit.tile(),
      orderedTargetId: undefined,
      orderedMoveTile: undefined,
    });
  }

  tick(_ticks: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return PlantMineExecutionSnapshot.write({
      owner: w.player(this.owner),
      unitId: this.unitId,
      tile: this.tile,
    });
  }

  restoreSnapshot(s: PlantMineState, r: SnapshotReader): void {
    this.owner = r.player(s.owner);
    this.unitId = s.unitId;
    this.tile = s.tile;
  }
}

const PlantMineStateSchema = z.object({
  owner: zPlayerRef(),
  unitId: zInt(),
  tile: zInt().optional(),
});
type PlantMineState = z.infer<typeof PlantMineStateSchema>;

export const PlantMineExecutionSnapshot = execSnapshotType({
  name: "PlantMine",
  version: 1,
  schema: PlantMineStateSchema,
  cls: () => PlantMineExecution,
});
