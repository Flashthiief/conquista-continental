import { TileRef } from "@openfront/engine-api/game/GameMap";
import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  zInt,
  zPlayerRef,
  zRandom,
  zRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { fighterDamageTaken } from "../game/AirLevel";
import { Execution, Game, Player, Unit } from "../game/Game";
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

export class ShellExecution implements Execution {
  private active = true;
  private pathFinder: SteppingPathFinder<TileRef>;
  private shell: Unit | undefined;
  private mg: Game;
  private destroyAtTick: number = -1;
  private random: PseudoRandom;

  constructor(
    private spawn: TileRef,
    private _owner: Player,
    private ownerUnit: Unit,
    private target: Unit,
  ) {}

  init(mg: Game, ticks: number): void {
    this.pathFinder = PathFinding.Air(mg);
    this.mg = mg;
    this.random = new PseudoRandom(mg.ticks());
  }

  tick(ticks: number): void {
    this.shell ??= this._owner.buildUnit(UnitType.Shell, this.spawn, {});
    if (!this.shell.isActive()) {
      this.active = false;
      return;
    }
    if (
      !this.target.isActive() ||
      this.target.owner() === this.shell.owner() ||
      (this.destroyAtTick !== -1 && this.mg.ticks() >= this.destroyAtTick)
    ) {
      this.shell.delete(false);
      this.active = false;
      return;
    }

    if (this.destroyAtTick === -1 && !this.ownerUnit.isActive()) {
      this.destroyAtTick = this.mg.ticks() + this.mg.config().shellLifetime();
    }

    for (let i = 0; i < 3; i++) {
      // AA proximity fuse vs carrier planes: a plane flies 4 tiles a
      // tick, faster than the shell's 3, and crosses it head-on
      // without ever sharing its exact tile, so warship retaliation
      // against planes could never land (the plane either vanished
      // untouched or, at the old 100 HP, read as a kamikaze). A shell
      // passing within 2 tiles of the plane detonates on it.
      if (
        (this.target.type() === UnitType.CarrierPlane ||
          this.target.type() === UnitType.Fighter ||
          this.target.type() === UnitType.Bomber) &&
        this.mg.manhattanDist(this.shell.tile(), this.target.tile()) <= 2
      ) {
        this.hitTarget();
        return;
      }
      const result = this.pathFinder.next(
        this.shell.tile(),
        this.target.tile(),
      );
      if (result.status === PathStatus.COMPLETE) {
        this.hitTarget();
        return;
      } else if (result.status === PathStatus.NEXT) {
        this.shell.move(result.node);
      }
    }
  }

  private hitTarget(): void {
    this.active = false;
    const targetType = this.target.type();
    const targetWasActive = this.target.isActive();
    // Submarine immunity (rodada 29/12): only a destroyer torpedo
    // or another submarine can damage a submarine — a warship or
    // coastal-defence shell that somehow reaches one does nothing.
    // Missiles in flight are likewise never shell targets (SAMs and
    // destroyer AA vs AtomBomb own interception).
    if (
      // Docked planes take no direct damage; kill the base (29/12k).
      !(
        (targetType === UnitType.Fighter ||
          targetType === UnitType.Bomber ||
          targetType === UnitType.CarrierPlane) &&
        this.target.warshipState().state === "docked"
      ) &&
      targetType !== UnitType.Submarine &&
      targetType !== UnitType.AtomBomb &&
      targetType !== UnitType.HydrogenBomb &&
      targetType !== UnitType.MIRV &&
      targetType !== UnitType.MIRVWarhead
    ) {
      this.target.modifyHealth(-this.effectOnTarget(), this._owner);
      // Revide (Matheus 2026-12-29): a fighter answers the ship
      // that shot it, so record the firing unit on the fighter.
      if (this.target.type() === UnitType.Fighter && this.target.isActive()) {
        this.target.updateWarshipState({
          lastAttackerUnitId: this.ownerUnit.id(),
          lastAttackerTick: this.mg.ticks(),
        });
      }
    }
    // Award veterancy to the firing warship when this shell lands the
    // killing blow on an enemy warship or transport ship.
    if (
      targetWasActive &&
      !this.target.isActive() &&
      this.ownerUnit.isActive() &&
      this.ownerUnit.type() === UnitType.Warship
    ) {
      this.ownerUnit.recordKill(targetType);
    }
    this.shell!.setReachedTarget();
    this.shell!.delete(false);
  }

  private effectOnTarget(): number {
    const { damage } = this.mg.config().unitInfo(UnitType.Shell);
    const baseDamage = damage ?? 250;

    const roll = this.random.nextInt(1, 6);
    let damageMultiplier = (roll - 1) * 25 + 200;

    // Veteran warships hit harder — scale the (integer) multiplier by the firing
    // unit's veterancy. Integer percent math keeps the engine float-free.
    const veterancy = this.ownerUnit.veterancy();
    if (veterancy > 0) {
      const bonusPercent = this.mg.config().warshipVeterancyShellDamageBonus();
      damageMultiplier = Math.floor(
        (damageMultiplier * (100 + veterancy * bonusPercent)) / 100,
      );
    }

    let shellDamage = Math.round((baseDamage / 250) * damageMultiplier);

    // Coast Guard balance (Matheus 2026-12-30): the small patrol
    // ship's gun should not chew through a real warship. Against a
    // destroyer it deals 40% damage (80-120 per shell, was
    // 200-300) and against a carrier 50% (100-150); numbers still
    // threaten, one hull does not. Defense-post shells and every
    // other target (merchant, transport, land, aircraft) are
    // unchanged.
    if (this.ownerUnit.type() === UnitType.Warship) {
      if (this.target.type() === UnitType.Destroyer) {
        shellDamage = Math.round((shellDamage * 40) / 100);
      } else if (this.target.type() === UnitType.AircraftCarrier) {
        shellDamage = Math.round((shellDamage * 50) / 100);
      }
    }

    // Fighter over its own territory takes half (pack 30/12,
    // item 9); outside its territory the shell lands in full.
    if (this.target.type() === UnitType.Fighter) {
      shellDamage = fighterDamageTaken(this.mg, this.target, shellDamage);
    }

    return shellDamage;
  }

  public getEffectOnTargetForTesting(): number {
    return this.effectOnTarget();
  }

  isActive(): boolean {
    return this.active;
  }
  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return ShellExecutionSnapshot.write({
      active: this.active,
      // mg, the pathfinder and the PRNG are all set by init.
      init:
        this.mg === undefined
          ? null
          : {
              pathFinder: airPathFinderState(this.pathFinder),
              random: w.random(this.random),
            },
      shell: this.shell === undefined ? null : w.unit(this.shell),
      destroyAtTick: this.destroyAtTick,
      spawn: this.spawn,
      owner: w.player(this._owner),
      ownerUnit: w.unit(this.ownerUnit),
      target: w.unit(this.target),
    });
  }

  restoreSnapshot(s: ShellState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.init !== null) {
      this.mg = r.game;
      this.pathFinder = restoreAirPathFinder(r.game, s.init.pathFinder);
      this.random = r.random(s.init.random);
    }
    if (s.shell !== null) this.shell = r.unit(s.shell);
    this.destroyAtTick = s.destroyAtTick;
    this.spawn = s.spawn;
    this._owner = r.player(s.owner);
    this.ownerUnit = r.unit(s.ownerUnit);
    this.target = r.unit(s.target);
  }
}

const ShellStateSchema = z.object({
  active: z.boolean(),
  init: z
    .object({ pathFinder: AirPathFinderSchema, random: zRandom() })
    .nullable(),
  shell: zRef().nullable(),
  destroyAtTick: zInt(),
  spawn: zTile(),
  owner: zPlayerRef(),
  ownerUnit: zRef(),
  target: zRef(),
});
type ShellState = z.infer<typeof ShellStateSchema>;

export const ShellExecutionSnapshot = execSnapshotType({
  name: "Shell",
  version: 1,
  schema: ShellStateSchema,
  cls: () => ShellExecution,
});
