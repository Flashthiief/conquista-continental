import { TileRef } from "@openfront/engine-api/game/GameMap";
import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { zInt, zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player, Unit } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { isSeaTile } from "./SeaNavigation";

/**
 * Defensive line (Matheus 2026-12-29, naval blockade reference):
 * a destroyer anchors on a station and holds a light AA/sonar
 * screen before the coast, protecting valuable ports. Toggle
 * order: enabling anchors the destroyer where it floats, spaced
 * DEFENSIVE_LINE_SPACING from any own destroyer already anchored
 * nearby (so activating several hulls in a row forms a line, no
 * multi-selection needed); enabling again (or any move/attack
 * order) leaves the mode. While anchored the destroyer patrols
 * around its anchor, chases submarines/mines only near the line,
 * and returns to station after a short pursuit — it never wanders
 * off. AA/sonar/torpedo rules are unchanged.
 */
// 55 -> 70 (rodada 29/12n): torpedo/blockade radius rose
// 60 -> 75, so anchors space wider and still overlap coverage.
export const DEFENSIVE_LINE_SPACING = 70;

export function spacedAnchor(mg: Game, unit: Unit): TileRef {
  const anchors = unit
    .owner()
    .units(UnitType.Destroyer)
    .filter((d) => d !== unit && d.isActive())
    .map((d) => d.warshipState().defensiveLineAnchor)
    .filter((a): a is TileRef => a !== undefined);
  const clear = (tile: TileRef) =>
    anchors.every(
      (a) =>
        mg.euclideanDistSquared(tile, a) >=
        DEFENSIVE_LINE_SPACING * DEFENSIVE_LINE_SPACING,
    );
  if (clear(unit.tile())) return unit.tile();
  // Search a ring around the hull for the nearest sea tile that
  // keeps the spacing from every anchored neighbour.
  const cx = mg.x(unit.tile());
  const cy = mg.y(unit.tile());
  let best: TileRef | undefined;
  let bestDist = Infinity;
  for (let dy = -70; dy <= 70; dy += 5) {
    for (let dx = -70; dx <= 70; dx += 5) {
      if (!mg.isValidCoord(cx + dx, cy + dy)) continue;
      const tile = mg.ref(cx + dx, cy + dy);
      if (!isSeaTile(mg, tile) || !clear(tile)) continue;
      const d = dx * dx + dy * dy;
      if (d < bestDist) {
        bestDist = d;
        best = tile;
      }
    }
  }
  return best ?? unit.tile();
}

export class DefensiveLineExecution implements Execution {
  private mg: Game;
  private active = true;

  constructor(
    private player: Player,
    private unitId: number,
  ) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
  }

  tick(_ticks: number): void {
    this.active = false;
    const unit = this.mg.unit(this.unitId);
    if (
      unit === undefined ||
      !unit.isActive() ||
      unit.owner() !== this.player ||
      unit.type() !== UnitType.Destroyer ||
      unit.isUnderConstruction()
    ) {
      return;
    }
    if (unit.warshipState().defensiveLineAnchor !== undefined) {
      unit.updateWarshipState({ defensiveLineAnchor: undefined });
      return;
    }
    const anchor = spacedAnchor(this.mg, unit);
    unit.updateWarshipState({
      defensiveLineAnchor: anchor,
      patrolTile: anchor,
      orderedMoveTile: undefined,
      orderedTargetId: undefined,
      orderedAttackBlock: undefined,
      orderedPlantTile: undefined,
    });
    unit.setTargetUnit(undefined);
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return DefensiveLineExecutionSnapshot.write({
      player: w.player(this.player),
      unitId: this.unitId,
    });
  }

  restoreSnapshot(s: DefensiveLineState, r: SnapshotReader): void {
    this.player = r.player(s.player);
    this.unitId = s.unitId;
  }
}

const DefensiveLineStateSchema = z.object({
  player: zPlayerRef(),
  unitId: zInt(),
});
type DefensiveLineState = z.infer<typeof DefensiveLineStateSchema>;

export const DefensiveLineExecutionSnapshot = execSnapshotType({
  name: "DefensiveLine",
  version: 1,
  schema: DefensiveLineStateSchema,
  cls: () => DefensiveLineExecution,
});
