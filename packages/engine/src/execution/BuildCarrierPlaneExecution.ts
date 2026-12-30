import {
  CARRIER_PLANE_BUILD_TICKS,
  CARRIER_PLANE_COST,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { zInt, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { navalLevelOf } from "../game/NavalLevel";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/**
 * Player/bot order: build a replacement plane on a carrier's deck
 * (Matheus 2026-12-29, finite wing). A destroyed carrier plane
 * never regenerates for free; this pays CARRIER_PLANE_COST, the
 * plane joins the wing at once (planesInWing+1, reserving the
 * slot) and is ready to launch after CARRIER_PLANE_BUILD_TICKS
 * via the same rearm-tick list a landed plane uses. Refused when
 * the wing is already at capacity or gold is short — the client
 * button mirrors both reasons.
 */
export class BuildCarrierPlaneExecution implements Execution {
  constructor(
    private owner: Player,
    private unitId: number,
  ) {}

  init(mg: Game, _ticks: number): void {
    const carrier = mg.unit(this.unitId);
    if (
      carrier === undefined ||
      carrier.owner() !== this.owner ||
      !carrier.isActive() ||
      carrier.type() !== UnitType.AircraftCarrier ||
      carrier.isUnderConstruction()
    ) {
      return;
    }
    const state = carrier.warshipState();
    const capacity = mg.config().carrierMaxPlanes(navalLevelOf(carrier));
    const inWing = state.planesInWing ?? capacity;
    if (inWing >= capacity) return;
    if (this.owner.gold() < BigInt(CARRIER_PLANE_COST)) return;
    this.owner.removeGold(BigInt(CARRIER_PLANE_COST));
    carrier.updateWarshipState({
      planesInWing: inWing + 1,
      maxPlanes: capacity,
      planeRearmReadyTicks: [
        ...(state.planeRearmReadyTicks ?? []).filter(
          (tick) => tick > mg.ticks(),
        ),
        mg.ticks() + CARRIER_PLANE_BUILD_TICKS,
      ],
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
    return BuildCarrierPlaneExecutionSnapshot.write({
      owner: w.player(this.owner),
      unitId: this.unitId,
    });
  }

  restoreSnapshot(s: BuildCarrierPlaneState, r: SnapshotReader): void {
    this.owner = r.player(s.owner);
    this.unitId = s.unitId;
  }
}

const BuildCarrierPlaneStateSchema = z.object({
  owner: zPlayerRef(),
  unitId: zInt(),
});
type BuildCarrierPlaneState = z.infer<typeof BuildCarrierPlaneStateSchema>;

export const BuildCarrierPlaneExecutionSnapshot = execSnapshotType({
  name: "BuildCarrierPlane",
  version: 1,
  schema: BuildCarrierPlaneStateSchema,
  cls: () => BuildCarrierPlaneExecution,
});
