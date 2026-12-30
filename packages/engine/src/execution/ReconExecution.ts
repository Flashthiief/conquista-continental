import { TileRef } from "@openfront/engine-api/game/GameMap";
import { MessageType, UnitType } from "@openfront/engine-api/game/GameTypes";
import {
  DRONE_PATROL_WANDER,
  DRONE_RANGE_FROM_BASE,
  DRONE_SPEED,
  SATELLITE_TICKS_PER_TILE,
  satelliteSweepHalfWidth,
} from "@openfront/engine-lib/Recon";
import {
  zInt,
  zPlayerRef,
  zRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import {
  assignHomeAirfield,
  homeAirfield,
  nearestAirfieldWithSlot,
  syncAirLevel,
} from "../game/AirLevel";
import {
  Execution,
  Game,
  isUnit,
  OwnerComp,
  Player,
  Unit,
  UnitParams,
} from "../game/Game";
import { PathFinding } from "../pathfinding/PathFinder";
import { PathStatus, SteppingPathFinder } from "../pathfinding/types";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import {
  AirPathFinderSchema,
  airPathFinderState,
  restoreAirPathFinder,
} from "../snapshot/PathfinderSnapshots";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

/**
 * Recon units (fatia FOG/DRONE/SATÉLITE). Vision rules/radii live
 * in engine-lib Recon.ts and are consumed by the client fog; this
 * file owns only the units' behaviour:
 *
 * - DroneExecution: camouflaged surveillance drone based at an
 *   airfield (slot + air level, like fighter/bomber). It flies to
 *   the ordered patrol centre (clamped to DRONE_RANGE_FROM_BASE of
 *   its home airfield) and orbits it on an integer octagon — live
 *   vision, reveals submarines under it with no delay (client).
 *   Counters: SAM launchers engage it like any aircraft
 *   (SAMLauncherExecution), enemy fighters intercept it (it is in
 *   the Aircraft group), and a hostile destroyer's AA bubble
 *   damages it here — the destroyer's own AA target list lives in
 *   SpecialNavalExecution (another front this round), so the drone
 *   takes the same AA damage/cooldown from the nearest hostile
 *   destroyer in range instead of editing that file. Limitation:
 *   that self-AA does not spend the destroyer's magazine.
 *   Shooting a drone down never declares war: it is an intruding
 *   recon platform, engaged in peace or war by any non-friendly
 *   SAM/AA it overflies (canAttackPlayer: not ally/teammate, not
 *   birth-shielded).
 *
 * - SatelliteExecution: launched from a missile silo after the
 *   long launch preparation (constructionDuration), level = the
 *   silo's level at launch. Nobody can shoot it down (it is in no
 *   target list and not an Aircraft). It sweeps slowly east-west
 *   over the ordered scan centre; the client renders its vision
 *   delayed by satelliteDelayTicks(level), so it never tracks a
 *   moving enemy live and never reveals a submarine.
 */

type ReconInput<T extends UnitType.Drone | UnitType.Satellite> =
  | (UnitParams<T> & OwnerComp)
  | Unit;

abstract class ReconExecution<
  T extends UnitType.Drone | UnitType.Satellite,
> implements Execution {
  protected mg: Game;
  protected unit: Unit | undefined;
  protected buildTicksLeft = 0;
  protected pathFinder: SteppingPathFinder<TileRef>;

  // Getter in each subclass, not a field: snapshot restore creates
  // the execution without running its constructor.
  protected abstract readonly unitType: T;

  constructor(protected input: ReconInput<T>) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    this.pathFinder = PathFinding.Air(mg);
    if (isUnit(this.input)) {
      this.unit = this.input;
      this.buildTicksLeft = this.unit.isUnderConstruction()
        ? (mg.unitInfo(this.unitType).constructionDuration ?? 0)
        : 0;
      this.onAdopt();
      return;
    }
    const spawn = this.input.owner.canBuild(
      this.unitType,
      this.input.patrolTile,
    );
    if (spawn === false) {
      console.warn(
        `Failed to spawn ${this.unitType} for ${this.input.owner.name()} at ${this.input.patrolTile}`,
      );
      return;
    }
    this.unit = this.input.owner.buildUnit(this.unitType, spawn, this.input);
    this.buildTicksLeft = mg.unitInfo(this.unitType).constructionDuration ?? 0;
    if (this.buildTicksLeft > 0) {
      this.unit.setUnderConstruction(true);
    }
    this.onBuilt(spawn);
  }

  protected onAdopt(): void {}
  protected onBuilt(_spawn: TileRef): void {}
  protected abstract tickRecon(): void;

  tick(_ticks: number): void {
    if (this.unit === undefined || !this.unit.isActive()) return;
    if (this.unit.health() <= 0) {
      this.unit.delete();
      return;
    }
    if (this.buildTicksLeft > 0) {
      this.buildTicksLeft--;
      if (this.buildTicksLeft === 0) {
        this.unit.setUnderConstruction(false);
        this.onLaunchReady();
      }
      return;
    }
    this.tickRecon();
  }

  protected onLaunchReady(): void {}

  /** Fly toward a tile at `speed` air steps. True when arrived. */
  protected flyToward(destination: TileRef, speed: number): boolean {
    const unit = this.unit!;
    for (let step = 0; step < speed; step++) {
      if (unit.tile() === destination) return true;
      const result = this.pathFinder.next(unit.tile(), destination);
      if (result.status === PathStatus.COMPLETE) return true;
      if (result.status === PathStatus.NEXT) {
        unit.move(result.node);
      }
    }
    return unit.tile() === destination;
  }

  isActive(): boolean {
    return this.unit?.isActive() ?? false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  abstract snapshot(w: SnapshotWriter): ExecRecord;

  protected baseState(w: SnapshotWriter) {
    return {
      input: isUnit(this.input)
        ? { unit: w.unit(this.input) }
        : {
            owner: w.player(this.input.owner),
            patrolTile: this.input.patrolTile,
          },
      initialized: this.mg !== undefined,
      unit: w.unitOrNull(this.unit ?? null),
      buildTicksLeft: this.buildTicksLeft,
      pathFinder:
        this.mg === undefined ? null : airPathFinderState(this.pathFinder),
    };
  }

  protected restoreBase(
    s: z.infer<typeof ReconStateSchema>,
    r: SnapshotReader,
  ): void {
    this.input =
      "unit" in s.input
        ? r.unit(s.input.unit)
        : { owner: r.player(s.input.owner), patrolTile: s.input.patrolTile };
    if (s.initialized) {
      this.mg = r.game;
      this.pathFinder =
        s.pathFinder === null
          ? PathFinding.Air(r.game)
          : restoreAirPathFinder(r.game, s.pathFinder);
    }
    this.unit = r.unitOrNull(s.unit) ?? undefined;
    this.buildTicksLeft = s.buildTicksLeft;
  }
}

const ReconStateSchema = z.object({
  input: z.union([
    z.object({ unit: zRef() }),
    z.object({ owner: zPlayerRef(), patrolTile: zTile() }),
  ]),
  initialized: z.boolean(),
  unit: zRef().nullable(),
  buildTicksLeft: zInt(),
  pathFinder: AirPathFinderSchema.nullable(),
});

/** Octagon orbit offsets (x, y) at DRONE_PATROL_WANDER radius. */
const ORBIT: readonly (readonly [number, number])[] = [
  [DRONE_PATROL_WANDER, 0],
  [13, 13],
  [0, DRONE_PATROL_WANDER],
  [-13, 13],
  [-DRONE_PATROL_WANDER, 0],
  [-13, -13],
  [0, -DRONE_PATROL_WANDER],
  [13, -13],
];

export class DroneExecution extends ReconExecution<UnitType.Drone> {
  private waypointIdx = 0;
  private lastAaTick = -10_000;

  protected override get unitType(): UnitType.Drone {
    return UnitType.Drone;
  }

  constructor(input: ReconInput<UnitType.Drone>) {
    super(input);
  }

  protected override onBuilt(spawn: TileRef): void {
    assignHomeAirfield(this.mg, this.unit!, spawn);
    this.clampPatrolToBaseRange();
    this.unit!.updateWarshipState({ state: "patrolling" });
  }

  protected override onAdopt(): void {
    syncAirLevel(this.mg, this.unit!);
  }

  /**
   * Patrol centre clamped to DRONE_RANGE_FROM_BASE of the home
   * airfield (regional eye, like the fighter's leash): an order
   * across the map moves the centre as far toward the click as the
   * drone can actually patrol, instead of being silently ignored.
   */
  private clampPatrolToBaseRange(): void {
    const unit = this.unit!;
    const home = homeAirfield(this.mg, unit);
    const centre = unit.warshipState().patrolTile;
    if (home === undefined || centre === undefined) return;
    const hx = this.mg.x(home.tile());
    const hy = this.mg.y(home.tile());
    const cx = this.mg.x(centre);
    const cy = this.mg.y(centre);
    const dx = cx - hx;
    const dy = cy - hy;
    const distSq = dx * dx + dy * dy;
    const range = DRONE_RANGE_FROM_BASE;
    if (distSq <= range * range) return;
    const dist = Math.sqrt(distSq);
    const nx = hx + Math.round((dx / dist) * range);
    const ny = hy + Math.round((dy / dist) * range);
    if (!this.mg.isValidCoord(nx, ny)) return;
    unit.updateWarshipState({ patrolTile: this.mg.ref(nx, ny) });
  }

  /** False when the drone crashed: home fell and no slot anywhere. */
  private ensureHome(): boolean {
    const unit = this.unit!;
    syncAirLevel(this.mg, unit);
    if (unit.warshipState().homeAirfieldId === undefined) return true;
    if (homeAirfield(this.mg, unit) !== undefined) return true;
    const divert = nearestAirfieldWithSlot(this.mg, unit);
    if (divert === undefined) {
      this.mg.displayMessage(
        "events_display.aircraft_lost_no_airfield",
        MessageType.UNIT_DESTROYED,
        unit.owner().id(),
        undefined,
        { unit: "unit_type.drone" },
        unit.id(),
      );
      unit.delete(false);
      return false;
    }
    unit.updateWarshipState({
      homeAirfieldId: divert.id(),
      airLevel: divert.level(),
    });
    return true;
  }

  protected tickRecon(): void {
    const unit = this.unit!;
    if (!this.ensureHome()) return;
    this.clampPatrolToBaseRange();
    this.takeDestroyerAa();
    if (!unit.isActive() || unit.health() <= 0) return;

    const centre = unit.warshipState().patrolTile ?? unit.tile();
    const cx = this.mg.x(centre);
    const cy = this.mg.y(centre);
    // Advance the orbit waypoint when close to it (or when the
    // centre moved under us by a fresh move order).
    for (let i = 0; i < ORBIT.length; i++) {
      const [ox, oy] = ORBIT[this.waypointIdx]!;
      const wx = cx + ox;
      const wy = cy + oy;
      const dx = this.mg.x(unit.tile()) - wx;
      const dy = this.mg.y(unit.tile()) - wy;
      if (dx * dx + dy * dy > 36) break;
      this.waypointIdx = (this.waypointIdx + 1) % ORBIT.length;
    }
    const [ox, oy] = ORBIT[this.waypointIdx]!;
    const wx = Math.min(Math.max(cx + ox, 0), this.mg.width() - 1);
    const wy = Math.min(Math.max(cy + oy, 0), this.mg.height() - 1);
    this.flyToward(this.mg.ref(wx, wy), DRONE_SPEED);
    if (unit.warshipState().state !== "patrolling") {
      unit.updateWarshipState({ state: "patrolling" });
    }
  }

  /**
   * Destroyer AA counter (see file header): staggered check, one
   * AA shell's damage per destroyerAaCooldown from the nearest
   * hostile destroyer inside its AA bubble. Peace or war — an
   * intruding drone over a destroyer gets shot at; allies,
   * teammates and birth-shielded owners are spared.
   */
  private takeDestroyerAa(): void {
    const unit = this.unit!;
    const config = this.mg.config();
    if (this.mg.ticks() - this.lastAaTick < config.destroyerAaCooldown()) {
      return;
    }
    // Stagger the nearby-units scan by unit id (perf: drones are
    // few, but the scan still should not land on one tick).
    if ((this.mg.ticks() + unit.id()) % 3 !== 0) return;
    let shooter: Unit | undefined;
    let bestDistSq = Infinity;
    for (const { unit: other, distSquared } of this.mg.nearbyUnits(
      unit.tile(),
      config.destroyerAaRange(),
      [UnitType.Destroyer],
    )) {
      if (
        !other.isActive() ||
        other.isUnderConstruction() ||
        other.owner() === unit.owner() ||
        !other.owner().canAttackPlayer(unit.owner(), true)
      ) {
        continue;
      }
      if (distSquared < bestDistSq) {
        bestDistSq = distSquared;
        shooter = other;
      }
    }
    if (shooter === undefined) return;
    this.lastAaTick = this.mg.ticks();
    unit.modifyHealth(-config.destroyerAaDamage(), shooter.owner());
    unit.updateWarshipState({ lastCombatTick: this.mg.ticks() });
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return DroneExecutionSnapshot.write({
      ...this.baseState(w),
      waypointIdx: this.waypointIdx,
      lastAaTick: this.lastAaTick,
    });
  }

  restoreSnapshot(s: DroneState, r: SnapshotReader): void {
    this.restoreBase(s, r);
    this.waypointIdx = s.waypointIdx;
    this.lastAaTick = s.lastAaTick;
  }
}

const DroneStateSchema = ReconStateSchema.extend({
  waypointIdx: zInt(),
  lastAaTick: zInt(),
});
type DroneState = z.infer<typeof DroneStateSchema>;

export const DroneExecutionSnapshot = execSnapshotType({
  name: "Drone",
  version: 1,
  schema: DroneStateSchema,
  cls: () => DroneExecution,
});

export class SatelliteExecution extends ReconExecution<UnitType.Satellite> {
  private sweepOffset = 0;
  private sweepDir = 1;
  private stepCounter = 0;

  protected override get unitType(): UnitType.Satellite {
    return UnitType.Satellite;
  }

  constructor(input: ReconInput<UnitType.Satellite>) {
    super(input);
  }

  protected override onBuilt(spawn: TileRef): void {
    // Level = the launching silo's level (the silo on the spawn
    // tile). Baked at launch: levelling the silo later does not
    // upgrade a satellite already in orbit.
    const silo = this.unit!.owner()
      .units(UnitType.MissileSilo)
      .find((u) => u.tile() === spawn && u.isActive());
    const level = silo?.level() ?? 1;
    while (this.unit!.level() < level) this.unit!.increaseLevel();
    this.unit!.updateWarshipState({ state: "patrolling" });
  }

  protected override onLaunchReady(): void {
    // Launch preparation done: the satellite is over its scan
    // centre and the slow sweep begins.
    const centre = this.unit!.warshipState().patrolTile;
    if (centre !== undefined) this.unit!.move(centre);
    this.sweepOffset = 0;
    this.sweepDir = 1;
    this.stepCounter = 0;
  }

  protected tickRecon(): void {
    const unit = this.unit!;
    // Slow varredura: one tile every SATELLITE_TICKS_PER_TILE,
    // back and forth across the scan centre. The client delays
    // this footprint by satelliteDelayTicks(level).
    this.stepCounter++;
    if (this.stepCounter < SATELLITE_TICKS_PER_TILE) return;
    this.stepCounter = 0;
    const half = satelliteSweepHalfWidth(unit.level());
    this.sweepOffset += this.sweepDir;
    if (this.sweepOffset >= half) {
      this.sweepOffset = half;
      this.sweepDir = -1;
    } else if (this.sweepOffset <= -half) {
      this.sweepOffset = -half;
      this.sweepDir = 1;
    }
    const centre = unit.warshipState().patrolTile ?? unit.tile();
    const x = Math.min(
      Math.max(this.mg.x(centre) + this.sweepOffset, 0),
      this.mg.width() - 1,
    );
    const y = this.mg.y(centre);
    const tile = this.mg.ref(x, y);
    if (tile !== unit.tile()) unit.move(tile);
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return SatelliteExecutionSnapshot.write({
      ...this.baseState(w),
      sweepOffset: this.sweepOffset,
      sweepDir: this.sweepDir,
      stepCounter: this.stepCounter,
    });
  }

  restoreSnapshot(s: SatelliteState, r: SnapshotReader): void {
    this.restoreBase(s, r);
    this.sweepOffset = s.sweepOffset;
    this.sweepDir = s.sweepDir;
    this.stepCounter = s.stepCounter;
  }
}

const SatelliteStateSchema = ReconStateSchema.extend({
  sweepOffset: zInt(),
  sweepDir: zInt(),
  stepCounter: zInt(),
});
type SatelliteState = z.infer<typeof SatelliteStateSchema>;

export const SatelliteExecutionSnapshot = execSnapshotType({
  name: "Satellite",
  version: 1,
  schema: SatelliteStateSchema,
  cls: () => SatelliteExecution,
});
