import {
  AirLevelAircraft,
  CommandableUnits,
  OrderedAttackBlock,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { zInt, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { nearestSeaTile } from "./SeaNavigation";

/**
 * Player order: a special naval unit (submarine / destroyer /
 * aircraft carrier) hunts a specific enemy unit or coastal structure
 * and fires its main weapon at it (torpedo / depth charge / mine
 * sweep / carrier plane). The unit's own execution does the sailing
 * and shooting, through the diplomacy gate; this just records the
 * order on the unit. A move order clears it.
 */
export class SpecialAttackExecution implements Execution {
  constructor(
    private owner: Player,
    private unitId: number,
    private targetUnitId: number,
  ) {}

  init(mg: Game, _ticks: number): void {
    const unit = mg.unit(this.unitId);
    const target = mg.unit(this.targetUnitId);
    if (
      unit === undefined ||
      target === undefined ||
      unit.owner() !== this.owner ||
      !unit.isActive() ||
      !target.isActive() ||
      !CommandableUnits.has(unit.type()) ||
      target.owner() === this.owner ||
      this.owner.isFriendly(target.owner())
    ) {
      console.warn(
        `SpecialAttackExecution: invalid order unit=${this.unitId} target=${this.targetUnitId}`,
      );
      // Feedback (29/12n): stamp the refusal on the unit so the
      // command bar says "alvo invalido/aliado" instead of the
      // order vanishing in silence (ally clicks reached here
      // because findSpecialTarget did not filter friendly units).
      if (
        unit !== undefined &&
        unit.owner() === this.owner &&
        unit.isActive() &&
        CommandableUnits.has(unit.type())
      ) {
        unit.updateWarshipState({
          orderedTargetId: undefined,
          orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
        });
        unit.setTargetUnit(undefined);
      }
      return;
    }
    unit.updateWarshipState({
      orderedTargetId: target.id(),
      orderedAttackBlock: undefined,
      orderedMoveTile: undefined,
      orderedPlantTile: undefined,
      orderedStrikeTile: undefined,
      // Patrol where the ship can actually sail afterwards: the sea
      // off the target (river mouth for a target up a river), never
      // the river/land tile itself.
      patrolTile: AirLevelAircraft.has(unit.type())
        ? target.tile()
        : (nearestSeaTile(mg, target.tile()) ?? unit.warshipState().patrolTile),
    });
    unit.setTargetUnit(target);
  }

  tick(_ticks: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return SpecialAttackExecutionSnapshot.write({
      owner: w.player(this.owner),
      unitId: this.unitId,
      targetUnitId: this.targetUnitId,
    });
  }

  restoreSnapshot(s: SpecialAttackState, r: SnapshotReader): void {
    this.owner = r.player(s.owner);
    this.unitId = s.unitId;
    this.targetUnitId = s.targetUnitId;
  }
}

const SpecialAttackStateSchema = z.object({
  owner: zPlayerRef(),
  unitId: zInt(),
  targetUnitId: zInt(),
});
type SpecialAttackState = z.infer<typeof SpecialAttackStateSchema>;

export const SpecialAttackExecutionSnapshot = execSnapshotType({
  name: "SpecialAttack",
  version: 1,
  schema: SpecialAttackStateSchema,
  cls: () => SpecialAttackExecution,
});
