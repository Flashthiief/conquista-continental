import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  AirLevelAircraft,
  PatrolShips,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { zNum, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { isSeaTile, nearestSeaTile, nearestWaterTile } from "./SeaNavigation";

export class MoveWarshipExecution implements Execution {
  constructor(
    private owner: Player,
    private unitIds: number[],
    private position: TileRef,
  ) {}

  init(mg: Game, _ticks: number): void {
    if (!mg.isValidRef(this.position)) {
      console.warn(`MoveWarshipExecution: position ${this.position} not valid`);
      return;
    }
    // Special ships (submarine/destroyer/carrier) are too big for
    // rivers: an order into a river (or onto land) is redirected to
    // the river mouth / coast, so the state the player sees is where
    // the ship will actually go. Regular warships keep the raw tile.
    // Enclosed lake water has no sea tile: fall back to the water
    // itself (the component check below still keeps a sea ship out).
    const seaPosition = isSeaTile(mg, this.position)
      ? this.position
      : (nearestSeaTile(mg, this.position) ??
        nearestWaterTile(mg, this.position));
    // Get water component of new TargetTile for connectivity check
    const newPatrolTileWaterComponent = mg.getWaterComponent(this.position);
    const seaWaterComponent =
      seaPosition === undefined ? null : mg.getWaterComponent(seaPosition);
    // Cache warship list and build a lookup map — avoids repeated iteration
    // Warships and the special patrol ships (submarine/destroyer/carrier)
    // share the move order; mines are static and planes are not ordered.
    const warshipMap = new Map(
      this.owner
        .units([...PatrolShips.types, ...AirLevelAircraft.types])
        .map((u) => [u.id(), u]),
    );
    // Deduplicate ids so each warship is only moved once
    for (const unitId of new Set(this.unitIds)) {
      const warship = warshipMap.get(unitId);
      if (!warship) {
        console.warn(`MoveWarshipExecution: warship ${unitId} not found`);
        continue;
      }
      if (!warship.isActive()) {
        console.warn(`MoveWarshipExecution: warship ${unitId} is not active`);
        continue;
      }
      if (AirLevelAircraft.has(warship.type())) {
        // Aircraft patrol anywhere: the tile is the new patrol
        // centre. For a bomber, a move order onto LAND is a
        // front-strike order (pack 30/12, item 10): suppress the
        // advance there. Onto water it is a plain move (clears
        // any strike order).
        const bomberFrontStrike =
          warship.type() === UnitType.Bomber && mg.isLand(this.position);
        warship.updateWarshipState({
          patrolTile: this.position,
          orderedMoveTile: bomberFrontStrike ? undefined : this.position,
          orderedStrikeTile: bomberFrontStrike ? this.position : undefined,
          orderedTargetId: undefined,
          orderedAttackBlock: undefined,
          orderedPlantTile: undefined,
        });
        warship.setTargetTile(undefined);
        continue;
      }
      const isSpecial = warship.type() !== UnitType.Warship;
      let destination = isSpecial ? seaPosition : this.position;
      if (destination === undefined) {
        // No sea reachable from the ordered tile: refuse the order for
        // this ship instead of sending it into a river it cannot enter.
        continue;
      }
      // Water-component check. A special still in port sits on the
      // port's land tile, where the minimap component lookup can miss
      // its own sea; it sails out first, so accept the order from land.
      // On a real mismatch (clicked water the ship cannot reach —
      // river pocket, enclosed lake), do NOT silently drop the order
      // (regression 29/12: "clico e não obedece"): redirect to the
      // nearest water near the click that the ship CAN reach.
      const component = isSpecial
        ? seaWaterComponent
        : newPatrolTileWaterComponent;
      const mismatch = isSpecial
        ? component !== null &&
          mg.isWater(warship.tile()) &&
          !mg.hasWaterComponent(warship.tile(), component)
        : component === null ||
          !mg.hasWaterComponent(warship.tile(), component);
      if (mismatch && mg.isWater(warship.tile())) {
        const shipComponent = mg.getWaterComponent(warship.tile());
        let redirected: TileRef | undefined;
        if (shipComponent !== null) {
          const cx = mg.x(this.position);
          const cy = mg.y(this.position);
          outer: for (let r = 1; r <= 48; r++) {
            for (let dy = -r; dy <= r; dy++) {
              for (let dx = -r; dx <= r; dx++) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
                if (!mg.isValidCoord(cx + dx, cy + dy)) continue;
                const t = mg.ref(cx + dx, cy + dy);
                if (
                  mg.isWater(t) &&
                  mg.hasWaterComponent(t, shipComponent) &&
                  (!isSpecial || isSeaTile(mg, t))
                ) {
                  redirected = t;
                  break outer;
                }
              }
            }
          }
        }
        if (redirected === undefined) continue;
        destination = redirected;
      }
      warship.updateWarshipState({
        patrolTile: destination,
        orderedMoveTile: destination,
        orderedTargetId: undefined,
        orderedAttackBlock: undefined,
        orderedPlantTile: undefined,
      });
      warship.setTargetTile(undefined);
    }
  }

  tick(_ticks: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return MoveWarshipExecutionSnapshot.write({
      owner: w.player(this.owner),
      unitIds: [...this.unitIds],
      position: this.position,
    });
  }

  restoreSnapshot(s: MoveWarshipState, r: SnapshotReader): void {
    this.owner = r.player(s.owner);
    this.unitIds = s.unitIds;
    this.position = s.position;
  }
}

// position is untrusted intent data (validated in init), so any number.
const MoveWarshipStateSchema = z.object({
  owner: zPlayerRef(),
  unitIds: z.array(zNum()),
  position: zNum(),
});
type MoveWarshipState = z.infer<typeof MoveWarshipStateSchema>;

export const MoveWarshipExecutionSnapshot = execSnapshotType({
  name: "MoveWarship",
  version: 1,
  schema: MoveWarshipStateSchema,
  cls: () => MoveWarshipExecution,
});
