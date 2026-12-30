import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Aircraft,
  isDockedAircraft,
  MessageType,
  OrderedAttackBlock,
  PlayerType,
  Structures,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  zInt,
  zPlayerRef,
  zRandom,
  zRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import {
  airfieldHasSlot,
  aircraftAssignedCount,
  airLevelOf,
  fighterDamageDealt,
  fighterDamageTaken,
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
 * Land air force (2026-12-29, approved by Matheus): airfield +
 * fighter + bomber, mirroring the special-naval pattern.
 *
 * - Airfield: upgradable land structure. Capacity min(level, 3)
 *   aircraft based at once (carrier-wing mirror); aircraft level =
 *   home-airfield level (game/AirLevel.ts, frozen/rebase rule).
 * - Fighter: pure interceptor. Patrols airborne around its base
 *   (or the ordered patrol tile), automatically engages enemy
 *   aircraft (carrier plane / fighter / bomber) and AtomBombs in
 *   fighterPatrolRange of the base, and on attack order. It NEVER
 *   damages ground/naval units and NEVER touches HydrogenBomb,
 *   MIRV or warheads (same rule as destroyer AA — SAMs keep
 *   those). Intercepting an AtomBomb is defensive (no diplomacy
 *   gate, like SAM/destroyer AA); shooting an aircraft passes the
 *   strong-diplomacy gate. Badly damaged fighters return, dock,
 *   repair and relaunch.
 * - Bomber: docked at its base until a sortie. Automatically (in
 *   war) or on attack order it strikes ONE target — structure,
 *   ship or transport/trade — inside bomberRange of the BASE,
 *   flies home, lands, rearms + repairs for bomberRearmTicks.
 *   Never a submarine (only destroyer/submarine torpedoes hurt
 *   one), never a missile in flight. SAM hitkill inside its
 *   radius, destroyer AA and enemy fighters are its counters.
 * - Airfield inside enemy SAM range (slice B): docked planes do
 *   not auto-launch to attack (bomber auto sortie/front scramble,
 *   fighter ronda/intruder intercept) — they wait on the ground,
 *   where SAMs cannot target them. Ordered sorties, bomber escort
 *   and the fighter AtomBomb scramble still launch.
 * - Every shot at a real player goes through the diplomacy gate
 *   (birth shield, declaration + 60s warning, betrayal exposure),
 *   exactly like the special naval weapons. Allies/teammates are
 *   never fired on.
 * - Base loss (Matheus 2026-12-29): if the home airfield is
 *   destroyed or captured — aircraft airborne, docked, rearming
 *   or still under construction — the aircraft rebases at once to
 *   the nearest own airfield with a free slot (slot reserved
 *   immediately) and flies there. No free slot anywhere: the
 *   aircraft crashes, nowhere to land. A bomber already outbound
 *   finishes its strike first (carrier-plane mirror), then
 *   returns to the NEW base; the slot is reserved either way.
 */

const GATE_RETRY_TICKS = 50;
const PATROL_WANDER_RADIUS = 45;
/** How often a docked plane re-checks enemy SAM cover over home. */
const SAM_HOLD_RESCAN_TICKS = 10;
/** Fighter returns to repair at or below this health. */
const FIGHTER_REPAIR_HEALTH = 150;
const FIGHTER_REPAIR_TICKS = 100; // 10s docked
/**
 * Automatic target scans sweep a 120/175-tile radius; doing that
 * every tick for every aircraft is the kind of quadratic cost that
 * melts a full bot match. Scans are staggered by unit id (fighter
 * every 3 ticks, docked bomber every 10) — ordered targets are
 * never throttled, and interception still reacts within 0.3s.
 */
const FIGHTER_SCAN_PERIOD = 3;
/** Fighter ronda (Matheus 2026-12-29): standby docked, patrol
 * cycle, return to refuel, out again — not an eternal wanderer. */
const FIGHTER_STANDBY_TICKS = 200; // 20s on the ground between rondas
const FIGHTER_RONDA_TICKS = 400; // 40s airborne per ronda
/** Revide window: a fighter answers the ship that shot it. */
const FIGHTER_REVIDE_TICKS = 300;
const BOMBER_SCAN_PERIOD = 10;
/**
 * Escort formation (rodada 29/12n, feedback do Matheus: "caca de
 * escolta sai grudado no bombardeiro, os dois sobrepostos"). The
 * old slot was a fixed (+6,+6) diagonal: ~8 tiles from the bomber,
 * inside its sprite at normal zoom, and on a south-east heading
 * the fighter's path to the slot ran through the bomber. Now the
 * fighter flies a wing slot PERPENDICULAR to the bomber's flight
 * axis, 18 tiles abeam and 6 astern (echelon), so the sprites
 * never overlap in cruise, takeoff or return. Two escorts take
 * opposite wings. The perpendicular axis is canonicalised (sign
 * fixed in world space), so on the return leg the wingman stays
 * on the same world side instead of crossing over the bomber.
 */
export const ESCORT_WING_OFFSET = 18;
export const ESCORT_TRAIL_OFFSET = 6;
export const ESCORT_MIN_SEPARATION = 14;

/** Wing-slot offset from the bomber for a heading and side (+1/-1). */
export function escortWingOffset(
  headingX: number,
  headingY: number,
  side: number,
): { x: number; y: number } {
  const len = Math.hypot(headingX, headingY);
  const hx = len === 0 ? 1 : headingX / len;
  const hy = len === 0 ? 0 : headingY / len;
  let px = -hy;
  let py = hx;
  // Canonical axis sign: same world side outbound and returning.
  if (px < 0 || (px === 0 && py < 0)) {
    px = -px;
    py = -py;
  }
  return {
    x: Math.round(px * side * ESCORT_WING_OFFSET - hx * ESCORT_TRAIL_OFFSET),
    y: Math.round(py * side * ESCORT_WING_OFFSET - hy * ESCORT_TRAIL_OFFSET),
  };
}

/**
 * Wing-slot tile for an escort of `bomber` on `side`, heading
 * toward the bomber's current destination (its target outbound,
 * its home airfield returning). Clamped to the map.
 */
export function escortWingSlotTile(
  mg: Game,
  bomber: Unit,
  side: number,
): TileRef {
  // At escort assignment the bomber's planeState has not refreshed
  // to "outbound" yet, but its target is already set.
  const dest =
    bomber.warshipState().planeState === "returning"
      ? homeAirfield(mg, bomber)?.tile()
      : (bomber.targetUnit()?.tile() ?? homeAirfield(mg, bomber)?.tile());
  const bx = mg.x(bomber.tile());
  const by = mg.y(bomber.tile());
  const offset = escortWingOffset(
    dest === undefined ? 1 : mg.x(dest) - bx,
    dest === undefined ? 0 : mg.y(dest) - by,
    side,
  );
  const x = Math.min(mg.width() - 1, Math.max(0, bx + offset.x));
  const y = Math.min(mg.height() - 1, Math.max(0, by + offset.y));
  return mg.ref(x, y);
}

/** Side (+1/-1) for a fighter among the bomber's escorts, by id. */
export function escortSide(mg: Game, fighter: Unit, bomber: Unit): number {
  const escorts = bomber
    .owner()
    .units(UnitType.Fighter)
    .filter(
      (f) => f.isActive() && f.warshipState().escortBomberId === bomber.id(),
    )
    .sort((a, b) => a.id() - b.id());
  const index = escorts.findIndex((f) => f.id() === fighter.id());
  return index % 2 === 1 ? -1 : 1;
}

type AircraftType = UnitType.Fighter | UnitType.Bomber;
type Phase = "patrol" | "outbound" | "returning" | "docked";

abstract class AircraftExecution implements Execution {
  protected mg: Game;
  protected unit: Unit;
  protected random: PseudoRandom;
  protected pathFinder: SteppingPathFinder<TileRef>;
  protected buildTicksLeft = 0;
  protected lastShotTick = -10_000;
  protected phase: Phase = "patrol";
  /** Tick the aircraft may fly/strike again (rearm/repair end). */
  protected readyTick = 0;
  private gateAttempts = new Map<number, number>();
  private wanderTile: TileRef | undefined;
  /** Fighter ronda end tick / scramble target / escort warning. */
  protected patrolUntilTick = 0;
  protected scrambleTargetId: number | undefined;
  protected lastEscortWarnTick = -10_000;
  /** Cached enemy-SAM-over-home check (slice B), re-scanned every
   *  SAM_HOLD_RESCAN_TICKS so docked planes do not sweep a
   *  150-tile radius every tick. Snapshotted with the aircraft. */
  private samHoldCheckTick = -10_000;
  private samHoldHomeId: number | undefined;
  private samHold = false;

  constructor(
    protected readonly unitType: AircraftType,
    private input: (UnitParams<AircraftType> & OwnerComp) | Unit,
  ) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    this.pathFinder = PathFinding.Air(mg);
    this.random = new PseudoRandom(mg.ticks() * 31 + 11);
    if (isUnit(this.input)) {
      this.unit = this.input;
      syncAirLevel(mg, this.unit);
      // Replacement cooldown (pack 30/12, item 8): bomber 20s /
      // fighter 10s at airfield level 1, shrinking with level.
      this.buildTicksLeft =
        this.unit.isUnderConstruction() && !mg.config().instantBuild()
          ? mg
              .config()
              .aircraftReplacementCooldownTicks(
                this.unitType,
                airLevelOf(this.unit),
              )
          : 0;
      this.phase = "docked"; // fighter starts on the ground (scramble/ronda)
      this.readyTick =
        this.unitType === UnitType.Fighter
          ? mg.ticks() + FIGHTER_STANDBY_TICKS
          : 0;
      this.refreshState();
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
    assignHomeAirfield(mg, this.unit, spawn);
    this.phase = "docked"; // fighter starts on the ground (scramble/ronda)
    this.readyTick =
      this.unitType === UnitType.Fighter
        ? mg.ticks() + FIGHTER_STANDBY_TICKS
        : 0;
    this.buildTicksLeft = mg.config().instantBuild()
      ? 0
      : mg
          .config()
          .aircraftReplacementCooldownTicks(
            this.unitType,
            airLevelOf(this.unit),
          );
    if (this.buildTicksLeft > 0) {
      this.unit.setUnderConstruction(true);
    }
    this.refreshState();
  }

  protected refreshState(): void {
    this.unit.updateWarshipState({
      planeState:
        this.phase === "outbound"
          ? "outbound"
          : this.phase === "returning"
            ? "returning"
            : undefined,
      state:
        this.phase === "docked"
          ? "docked"
          : this.phase === "returning"
            ? "retreating"
            : "patrolling",
      weaponReadyTick: this.readyTick,
    });
  }

  tick(_ticks: number): void {
    if (this.unit === undefined || !this.unit.isActive()) return;
    if (this.unit.health() <= 0) {
      this.unit.delete();
      return;
    }
    if (!this.ensureHome()) return; // Crashed: nowhere to land.
    syncAirLevel(this.mg, this.unit);
    if (this.buildTicksLeft > 0) {
      this.buildTicksLeft--;
      if (this.buildTicksLeft === 0) {
        this.unit.setUnderConstruction(false);
      }
      this.refreshState();
      return;
    }
    this.tickAircraft();
    this.refreshState();
  }

  /**
   * Base-loss rule (Matheus 2026-12-29). False when the aircraft
   * crashed: its home airfield fell and no own airfield had a
   * free slot. Aircraft that never had a home recorded
   * (scenario/adopted) are exempt — syncAirLevel adopts a base
   * for them when one exists.
   */
  private ensureHome(): boolean {
    const state = this.unit.warshipState();
    if (state.homeAirfieldId === undefined) return true;
    if (homeAirfield(this.mg, this.unit) !== undefined) return true;
    if (this.phase === "docked") {
      // Parked planes die with their airfield (Matheus 2026-12-29):
      // no rebase for an aircraft on the ground. Airborne ones
      // divert below, as before.
      this.unit.delete(false);
      return false;
    }
    const divert = nearestAirfieldWithSlot(this.mg, this.unit);
    if (divert === undefined) {
      this.mg.displayMessage(
        "events_display.aircraft_lost_no_airfield",
        MessageType.UNIT_DESTROYED,
        this.unit.owner().id(),
        undefined,
        {
          unit:
            this.unitType === UnitType.Fighter
              ? "unit_type.fighter"
              : "unit_type.bomber",
        },
        this.unit.id(),
      );
      this.unit.delete(false);
      return false;
    }
    // Reserve the slot NOW (recording the new home is what counts
    // against capacity), adopt its level, and divert. A bomber
    // already outbound finishes its strike, then returns here;
    // everything else heads for the new base immediately.
    this.unit.updateWarshipState({
      homeAirfieldId: divert.id(),
      airLevel: divert.level(),
      patrolTile: divert.tile(),
    });
    if (!(this.unitType === UnitType.Bomber && this.phase === "outbound")) {
      this.clearOrder();
      this.unit.setTargetUnit(undefined);
      this.phase = "returning";
    }
    return true;
  }

  protected abstract tickAircraft(): void;
  protected abstract speed(): number;

  /** Diplomacy gate for one shot (mirror of SpecialNavalExecution). */
  protected gateAllows(targetOwner: Player): boolean {
    const owner = this.unit.owner();
    // Command-bar feedback (29/12n), mirror of the naval gate:
    // only an ordered attack stamps its block reason.
    const ordered = this.unit.warshipState().orderedTargetId !== undefined;
    const stamp = (code: number | undefined) => {
      if (ordered) {
        this.unit.updateWarshipState({ orderedAttackBlock: code });
      }
    };
    if (targetOwner === owner || owner.isFriendly(targetOwner)) {
      stamp(OrderedAttackBlock.InvalidTarget);
      return false;
    }
    if (
      !this.mg.config().strongDiplomacy() ||
      targetOwner.type() === PlayerType.Bot ||
      this.mg.isWarActive(owner, targetOwner)
    ) {
      stamp(undefined);
      return true;
    }
    const last = this.gateAttempts.get(targetOwner.smallID());
    if (last !== undefined && this.mg.ticks() - last < GATE_RETRY_TICKS) {
      if (this.unit.warshipState().orderedAttackBlock === undefined) {
        stamp(OrderedAttackBlock.WaitingWar);
      }
      return false;
    }
    this.gateAttempts.set(targetOwner.smallID(), this.mg.ticks());
    const attempt = this.mg.attemptDiplomaticAttack(owner, targetOwner);
    if (attempt === "allowed" || attempt === "betrayal") {
      stamp(undefined);
      return true;
    }
    stamp(
      attempt === "shield"
        ? OrderedAttackBlock.BirthShield
        : attempt === "treatyBroken"
          ? OrderedAttackBlock.TreatyBroken
          : OrderedAttackBlock.WaitingWar,
    );
    return false;
  }

  /** Staggered automatic-scan schedule (deterministic by unit id). */
  protected scanDue(period: number): boolean {
    return (this.mg.ticks() + this.unit.id()) % period === 0;
  }

  /**
   * True when an enemy SAM's radius covers the home airfield
   * (pack 30/12, slice B). Docked planes are safe on the ground
   * but a SAM hitkills anything airborne inside its radius, so
   * taking off from a covered airfield on an AUTOMATIC sortie is
   * suicide: docked planes hold and wait instead. Ordered
   * sorties still obey the player, escort still follows an
   * ordered bomber, and a fighter's AtomBomb scramble still
   * launches (defence of the base itself). Enemy = not own and
   * not friendly (ally/teammate SAMs never hold our planes);
   * range is the SAM's live dynamicSamRange, the same radius its
   * anti-plane missiles use.
   */
  protected homeUnderEnemySam(home: Unit | undefined): boolean {
    if (home === undefined) return false;
    if (
      this.samHoldHomeId === home.id() &&
      this.mg.ticks() - this.samHoldCheckTick < SAM_HOLD_RESCAN_TICKS
    ) {
      return this.samHold;
    }
    const owner = this.unit.owner();
    const config = this.mg.config();
    let covered = false;
    for (const { unit: sam, distSquared } of this.mg.nearbyUnits(
      home.tile(),
      config.maxSamRange(),
      [UnitType.SAMLauncher],
    )) {
      if (
        !sam.isActive() ||
        sam.isUnderConstruction() ||
        sam.owner() === owner ||
        owner.isFriendly(sam.owner())
      ) {
        continue;
      }
      const range = config.dynamicSamRange(sam, this.mg.ticks());
      if (distSquared <= range * range) {
        covered = true;
        break;
      }
    }
    this.samHoldCheckTick = this.mg.ticks();
    this.samHoldHomeId = home.id();
    this.samHold = covered;
    return covered;
  }

  /** Nearest hostile unit of the given types around a center tile. */
  protected findTargetAround(
    center: TileRef,
    types: readonly UnitType[],
    range: number,
    accept?: (unit: Unit) => boolean,
  ): Unit | undefined {
    const owner = this.unit.owner();
    let best: Unit | undefined;
    let bestPriority = 0;
    let bestDist = 0;
    for (const { unit, distSquared } of this.mg.nearbyUnits(
      center,
      range,
      types,
    )) {
      if (
        unit === this.unit ||
        !unit.isActive() ||
        unit.owner() === owner ||
        !owner.canAttackPlayer(unit.owner(), true) ||
        (accept !== undefined && !accept(unit))
      ) {
        continue;
      }
      const priority = types.indexOf(unit.type());
      if (
        best === undefined ||
        priority < bestPriority ||
        (priority === bestPriority && distSquared < bestDist)
      ) {
        best = unit;
        bestPriority = priority;
        bestDist = distSquared;
      }
    }
    return best;
  }

  /** Fly toward a tile at aircraft speed. True when arrived. */
  protected flyToward(destination: TileRef): boolean {
    for (let step = 0; step < this.speed(); step++) {
      if (this.unit.tile() === destination) return true;
      const result = this.pathFinder.next(this.unit.tile(), destination);
      if (result.status === PathStatus.COMPLETE) return true;
      if (result.status === PathStatus.NEXT) {
        this.unit.move(result.node);
      }
    }
    return this.unit.tile() === destination;
  }

  /** Wander around a patrol tile (fighter combat air patrol). */
  protected patrolAround(center: TileRef): void {
    const distSq = this.mg.euclideanDistSquared(this.unit.tile(), center);
    if (distSq > PATROL_WANDER_RADIUS * PATROL_WANDER_RADIUS) {
      this.wanderTile = undefined;
      this.flyToward(center);
      return;
    }
    if (this.wanderTile === undefined || this.unit.tile() === this.wanderTile) {
      const x =
        this.mg.x(center) +
        this.random.nextInt(-PATROL_WANDER_RADIUS, PATROL_WANDER_RADIUS);
      const y =
        this.mg.y(center) +
        this.random.nextInt(-PATROL_WANDER_RADIUS, PATROL_WANDER_RADIUS);
      if (!this.mg.isValidCoord(x, y)) return;
      this.wanderTile = this.mg.ref(x, y);
    }
    if (this.flyToward(this.wanderTile)) {
      this.wanderTile = undefined;
    }
  }

  /** The player's ordered target, if still valid and hostile. */
  protected orderedTarget(): Unit | undefined {
    const id = this.unit.warshipState().orderedTargetId;
    if (id === undefined) return undefined;
    const target = this.mg.unit(id);
    if (
      target === undefined ||
      !target.isActive() ||
      target.owner() === this.unit.owner() ||
      this.unit.owner().isFriendly(target.owner())
    ) {
      this.unit.updateWarshipState({
        orderedTargetId: undefined,
        orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
      });
      this.unit.setTargetUnit(undefined);
      return undefined;
    }
    return target;
  }

  protected clearOrder(): void {
    this.unit.updateWarshipState({ orderedTargetId: undefined });
    this.unit.setTargetUnit(undefined);
  }

  isActive(): boolean {
    return this.unit?.isActive() ?? false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  protected snapshotState(w: SnapshotWriter) {
    return {
      input: isUnit(this.input)
        ? { unit: w.unit(this.input) }
        : {
            owner: w.player(this.input.owner),
            patrolTile: this.input.patrolTile,
          },
      initialized: this.mg !== undefined,
      random: this.random === undefined ? null : w.random(this.random),
      unit: this.unit === undefined ? null : w.unit(this.unit),
      pathFinder:
        this.pathFinder === undefined
          ? null
          : airPathFinderState(this.pathFinder),
      buildTicksLeft: this.buildTicksLeft,
      lastShotTick: this.lastShotTick,
      phase: this.phase,
      readyTick: this.readyTick,
      gateAttempts: [...this.gateAttempts.entries()].map(([smallID, tick]) => ({
        smallID,
        tick,
      })),
      wanderTile: this.wanderTile ?? null,
      patrolUntilTick: this.patrolUntilTick,
      scrambleTargetId: this.scrambleTargetId ?? null,
      lastEscortWarnTick: this.lastEscortWarnTick,
      samHoldCheckTick: this.samHoldCheckTick,
      samHoldHomeId: this.samHoldHomeId ?? null,
      samHold: this.samHold,
    };
  }

  protected restoreState(s: AircraftState, r: SnapshotReader): void {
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
    if (s.random !== null) this.random = r.random(s.random);
    if (s.unit !== null) this.unit = r.unit(s.unit);
    this.buildTicksLeft = s.buildTicksLeft;
    this.lastShotTick = s.lastShotTick;
    this.phase = s.phase;
    this.readyTick = s.readyTick;
    this.gateAttempts = new Map(
      s.gateAttempts.map(({ smallID, tick }) => [smallID, tick]),
    );
    this.wanderTile = s.wanderTile ?? undefined;
    this.patrolUntilTick = s.patrolUntilTick;
    this.scrambleTargetId = s.scrambleTargetId ?? undefined;
    this.lastEscortWarnTick = s.lastEscortWarnTick;
    this.samHoldCheckTick = s.samHoldCheckTick ?? -10_000;
    this.samHoldHomeId = s.samHoldHomeId ?? undefined;
    this.samHold = s.samHold ?? false;
  }

  abstract snapshot(w: SnapshotWriter): ExecRecord;
}

const AircraftStateSchema = z.object({
  input: z.union([
    z.object({ unit: zRef() }),
    z.object({ owner: zPlayerRef(), patrolTile: zTile() }),
  ]),
  initialized: z.boolean(),
  random: zRandom().nullable(),
  unit: zRef().nullable(),
  pathFinder: AirPathFinderSchema.nullable(),
  buildTicksLeft: zInt(),
  lastShotTick: zInt(),
  phase: z.enum(["patrol", "outbound", "returning", "docked"]),
  readyTick: zInt(),
  gateAttempts: z.array(z.object({ smallID: zInt(), tick: zInt() })),
  wanderTile: zTile().nullable(),
  patrolUntilTick: zInt().default(0),
  scrambleTargetId: zInt().nullable().default(null),
  lastEscortWarnTick: zInt().default(-10_000),
  // Optional so snapshots from before the SAM hold (slice B) restore.
  samHoldCheckTick: zInt().optional(),
  samHoldHomeId: zInt().nullable().optional(),
  samHold: z.boolean().optional(),
});
type AircraftState = z.infer<typeof AircraftStateSchema>;

/** Pure interceptor: aircraft + AtomBomb only, no ground damage. */
export class FighterExecution extends AircraftExecution {
  constructor(input: (UnitParams<UnitType.Fighter> & OwnerComp) | Unit) {
    super(UnitType.Fighter, input);
  }

  protected speed(): number {
    return this.mg.config().fighterSpeed();
  }

  private isValidTarget(target: Unit): boolean {
    return (
      (Aircraft.has(target.type()) &&
        !isDockedAircraft(target.type(), target.warshipState())) ||
      target.type() === UnitType.AtomBomb
    );
  }

  /** SAM of mine covering a tile (scramble only without SAM cover). */
  private samCovers(tile: TileRef): boolean {
    const config = this.mg.config();
    for (const sam of this.unit.owner().units(UnitType.SAMLauncher)) {
      if (!sam.isActive() || sam.isUnderConstruction()) continue;
      const range = config.samRange(sam.level());
      if (this.mg.euclideanDistSquared(sam.tile(), tile) <= range * range) {
        return true;
      }
    }
    return false;
  }

  /** Escorted bomber, while it is still flying its sortie. */
  private escortBomber(): Unit | undefined {
    const id = this.unit.warshipState().escortBomberId;
    if (id === undefined) return undefined;
    const bomber = this.mg.unit(id);
    if (
      bomber === undefined ||
      !bomber.isActive() ||
      bomber.owner() !== this.unit.owner() ||
      bomber.warshipState().state === "docked"
    ) {
      this.unit.updateWarshipState({ escortBomberId: undefined });
      return undefined;
    }
    return bomber;
  }

  /** Shoot one burst at an aircraft/AtomBomb target in range. */
  private engage(target: Unit): boolean {
    const config = this.mg.config();
    this.unit.setTargetUnit(target);
    const range = config.fighterWeaponRange();
    if (
      this.mg.euclideanDistSquared(this.unit.tile(), target.tile()) >
      range * range
    ) {
      this.flyToward(target.tile());
      return true;
    }
    if (this.mg.ticks() - this.lastShotTick < config.fighterCooldown()) {
      this.flyToward(target.tile());
      return true;
    }
    if (
      target.type() !== UnitType.AtomBomb &&
      !this.gateAllows(target.owner())
    ) {
      return false;
    }
    this.lastShotTick = this.mg.ticks();
    this.unit.updateWarshipState({ isInCombat: true });
    if (target.type() === UnitType.AtomBomb) {
      target.delete(true, this.unit.owner());
      this.scrambleTargetId = undefined;
    } else {
      // Home-territory advantage (item 9): +50% dealt over own
      // territory, -50% taken by a fighter over ITS own; outside
      // home territory both are even (50/50).
      let points = fighterDamageDealt(
        this.mg,
        this.unit,
        config.fighterDamage(airLevelOf(this.unit)),
      );
      if (target.type() === UnitType.Fighter) {
        points = fighterDamageTaken(this.mg, target, points);
      }
      target.modifyHealth(-points, this.unit.owner());
    }
    return true;
  }

  protected tickAircraft(): void {
    const config = this.mg.config();
    const home = homeAirfield(this.mg, this.unit);
    const state = this.unit.warshipState();

    if (state.orderedMoveTile !== undefined) {
      this.unit.updateWarshipState({
        patrolTile: state.orderedMoveTile,
        orderedMoveTile: undefined,
      });
    }

    // Returning: land, refuel/repair, standby for the next ronda.
    if (this.phase === "returning") {
      if (home === undefined || this.flyToward(home.tile())) {
        this.phase = "docked";
        // Replacement/refuel cooldown (item 8): 10s at airfield
        // level 1, shrinking with level.
        this.readyTick =
          this.mg.ticks() +
          config.aircraftReplacementCooldownTicks(
            UnitType.Fighter,
            airLevelOf(this.unit),
          );
        this.unit.updateWarshipState({ escortBomberId: undefined });
        this.scrambleTargetId = undefined;
      }
      return;
    }

    // Docked on the ground, occupying its slot: scramble on an
    // incoming AtomBomb without SAM cover, launch for escort or
    // an ordered/auto intercept, otherwise wait for the ronda.
    if (this.phase === "docked") {
      if (home !== undefined) this.flyToward(home.tile());
      if (this.unit.health() < this.unit.maxHealth()) {
        this.unit.modifyHealth(this.unit.maxHealth());
      }
      // Refuelling/rearming (item 8): no launch — scramble,
      // escort or ronda — until the cooldown ends. A freshly
      // built fighter's initial standby is readyTick too, but
      // scramble/escort still launch it (standby only paces the
      // ronda): that window is marked by patrolUntilTick === 0
      // and full health; a landed fighter has flown a ronda.
      if (this.mg.ticks() < this.readyTick && this.patrolUntilTick !== 0) {
        return;
      }
      if (this.escortBomber() !== undefined) {
        this.phase = "patrol";
        this.patrolUntilTick = this.mg.ticks() + FIGHTER_RONDA_TICKS;
        return;
      }
      if (home !== undefined && this.scanDue(FIGHTER_SCAN_PERIOD)) {
        const bomb = this.findTargetAround(
          home.tile(),
          [UnitType.AtomBomb],
          config.fighterPatrolRange(),
          (candidate) => !this.samCovers(candidate.tile()),
        );
        if (bomb !== undefined) {
          this.scrambleTargetId = bomb.id();
          this.phase = "patrol";
          this.patrolUntilTick = this.mg.ticks() + FIGHTER_RONDA_TICKS;
          return;
        }
        const intruder = this.findTargetAround(
          home.tile(),
          [...Aircraft.types],
          config.fighterPatrolRange(),
        );
        // Slice B: under enemy SAM cover the fighter does not
        // auto-launch to attack (intruder intercept / ronda below)
        // — it waits on the ground. The AtomBomb scramble above,
        // escort and an ordered target still launch.
        if (
          this.orderedTarget() !== undefined ||
          (intruder !== undefined && !this.homeUnderEnemySam(home))
        ) {
          this.phase = "patrol";
          this.patrolUntilTick = this.mg.ticks() + FIGHTER_RONDA_TICKS;
          return;
        }
      }
      if (
        this.mg.ticks() >= this.readyTick &&
        home !== undefined &&
        !this.homeUnderEnemySam(home)
      ) {
        // Ronda: out on patrol, back to refuel, out again.
        this.phase = "patrol";
        this.patrolUntilTick = this.mg.ticks() + FIGHTER_RONDA_TICKS;
      }
      return;
    }

    // Airborne. Badly damaged: break off and repair (escort or not,
    // a dead escort helps nobody).
    if (this.unit.health() <= FIGHTER_REPAIR_HEALTH && home !== undefined) {
      this.phase = "returning";
      return;
    }

    // 1) Escort: intercept threats near the bomber, else formation.
    const bomber = this.escortBomber();
    if (bomber !== undefined) {
      this.patrolUntilTick = Math.max(
        this.patrolUntilTick,
        this.mg.ticks() + 50,
      );
      if (this.scanDue(FIGHTER_SCAN_PERIOD)) {
        const threat = this.findTargetAround(
          bomber.tile(),
          [UnitType.AtomBomb, ...Aircraft.types],
          config.fighterPatrolRange(),
        );
        if (threat !== undefined) {
          this.scrambleTargetId = threat.id();
        }
      }
      const threat =
        this.scrambleTargetId !== undefined
          ? this.mg.unit(this.scrambleTargetId)
          : undefined;
      if (
        threat !== undefined &&
        threat.isActive() &&
        threat.owner() !== this.unit.owner() &&
        this.engage(threat)
      ) {
        return;
      }
      this.scrambleTargetId = undefined;
      // Wing formation (29/12n): perpendicular slot abeam the
      // bomber, opposite wings for two escorts, never the old
      // (+6,+6) diagonal that overlapped the bomber sprite. The
      // slot itself is >ESCORT_MIN_SEPARATION away, so steering
      // to it also restores separation after an intercept break.
      this.flyToward(
        escortWingSlotTile(
          this.mg,
          bomber,
          escortSide(this.mg, this.unit, bomber),
        ),
      );
      return;
    }

    // 2) Scramble target (AtomBomb without SAM cover).
    if (this.scrambleTargetId !== undefined) {
      const bomb = this.mg.unit(this.scrambleTargetId);
      if (bomb !== undefined && bomb.isActive()) {
        this.engage(bomb);
        return;
      }
      this.scrambleTargetId = undefined;
      this.phase = "returning";
      return;
    }

    // 3) Ordered target; invalid orders refused, never chased.
    let target = this.orderedTarget();
    if (target !== undefined && !this.isValidTarget(target)) {
      this.clearOrder();
      this.unit.updateWarshipState({
        orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
      });
      target = undefined;
    }
    if (target !== undefined) {
      this.patrolUntilTick = Math.max(
        this.patrolUntilTick,
        this.mg.ticks() + 50,
      );
      if (!this.engage(target)) {
        this.patrolAround(
          this.unit.warshipState().patrolTile ??
            home?.tile() ??
            this.unit.tile(),
        );
      }
      return;
    }

    // 4) Revide: answer ONLY the ship that shot this fighter,
    // with defensive damage below a bomber strike. Never a free
    // offensive unit.
    const attackerId = state.lastAttackerUnitId;
    if (
      attackerId !== undefined &&
      state.lastAttackerTick !== undefined &&
      this.mg.ticks() - state.lastAttackerTick <= FIGHTER_REVIDE_TICKS
    ) {
      const attacker = this.mg.unit(attackerId);
      if (
        attacker !== undefined &&
        attacker.isActive() &&
        attacker.owner() !== this.unit.owner() &&
        !this.unit.owner().isFriendly(attacker.owner()) &&
        this.mg.euclideanDistSquared(this.unit.tile(), attacker.tile()) <=
          (config.fighterPatrolRange() + 30) *
            (config.fighterPatrolRange() + 30)
      ) {
        this.unit.setTargetUnit(attacker);
        const range = config.fighterWeaponRange();
        if (
          this.mg.euclideanDistSquared(this.unit.tile(), attacker.tile()) >
          range * range
        ) {
          this.flyToward(attacker.tile());
          return;
        }
        if (
          this.mg.ticks() - this.lastShotTick >= config.fighterCooldown() &&
          this.gateAllows(attacker.owner())
        ) {
          this.lastShotTick = this.mg.ticks();
          this.unit.updateWarshipState({ isInCombat: true });
          attacker.modifyHealth(
            -fighterDamageDealt(
              this.mg,
              this.unit,
              Math.floor(config.fighterDamage(airLevelOf(this.unit)) / 2),
            ),
            this.unit.owner(),
          );
        }
        return;
      }
    }

    // 5) Automatic intercept around base/patrol tile.
    if (this.scanDue(FIGHTER_SCAN_PERIOD)) {
      const center =
        this.unit.warshipState().patrolTile ?? home?.tile() ?? this.unit.tile();
      target = this.findTargetAround(
        center,
        [UnitType.AtomBomb, ...Aircraft.types],
        config.fighterPatrolRange(),
      );
      if (target !== undefined && this.engage(target)) {
        this.patrolUntilTick = Math.max(
          this.patrolUntilTick,
          this.mg.ticks() + 50,
        );
        return;
      }
    }

    // 6) Ronda over: home to refuel.
    if (this.mg.ticks() >= this.patrolUntilTick && home !== undefined) {
      this.phase = "returning";
      return;
    }
    this.patrolAround(
      this.unit.warshipState().patrolTile ?? home?.tile() ?? this.unit.tile(),
    );
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return FighterExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: AircraftState, r: SnapshotReader): void {
    (this as unknown as { unitType: AircraftType }).unitType = UnitType.Fighter;
    this.restoreState(s, r);
  }
}

export const FighterExecutionSnapshot = execSnapshotType({
  name: "Fighter",
  version: 1,
  schema: AircraftStateSchema,
  cls: () => FighterExecution,
});

/** Heavy strike aircraft: one strike per sortie, rearm at base. */
export class BomberExecution extends AircraftExecution {
  constructor(input: (UnitParams<UnitType.Bomber> & OwnerComp) | Unit) {
    super(UnitType.Bomber, input);
  }

  protected speed(): number {
    return this.mg.config().bomberSpeed();
  }

  /** True when an enemy SAM's radius covers the candidate target. */
  private coveredBySam(candidate: Unit): boolean {
    const config = this.mg.config();
    for (const sam of candidate.owner().units(UnitType.SAMLauncher)) {
      if (!sam.isActive() || sam.isUnderConstruction()) continue;
      const range = config.samRange(sam.level());
      if (
        this.mg.euclideanDistSquared(sam.tile(), candidate.tile()) <=
        range * range
      ) {
        return true;
      }
    }
    return false;
  }

  private isValidTarget(target: Unit): boolean {
    // Any structure or unit (Matheus 29/12k) EXCEPT a SAM launcher:
    // the SAM is the bomber's counter, never its direct target —
    // it still shoots the bomber down if the sortie crosses its
    // radius. Never a submarine (torpedo-only rule), never a
    // missile in flight, never another aircraft (fighter's job).
    // The strike is precise: damage lands on the target only, no
    // irradiated area like a missile leaves.
    return (
      target.type() !== UnitType.SAMLauncher &&
      target.type() !== UnitType.Submarine &&
      target.type() !== UnitType.AtomBomb &&
      target.type() !== UnitType.HydrogenBomb &&
      target.type() !== UnitType.MIRV &&
      target.type() !== UnitType.MIRVWarhead &&
      !Aircraft.has(target.type()) &&
      target.type() !== UnitType.NavalMine &&
      target.type() !== UnitType.Shell &&
      target.type() !== UnitType.SAMMissile &&
      target.type() !== UnitType.Train
    );
  }

  /**
   * Front suppression (pack 30/12, item 10): the player aims the
   * bomber at a land front (orderedStrikeTile, or a move order
   * onto land) and the strike suppresses the advance there for
   * 30s instead of damaging a structure; zones from several
   * bombers stack (AttackExecution applies speed/loss factors).
   * In an active war a docked bomber also auto-scrambles against
   * an incoming land advance on its owner/ally within range of
   * the base — bots get this for free, same execution.
   */
  private frontGatePlayer(tile: TileRef): Player | undefined {
    const owner = this.unit.owner();
    const tileOwner = this.mg.owner(tile);
    if (
      tileOwner.isPlayer() &&
      tileOwner !== owner &&
      !owner.isFriendly(tileOwner)
    ) {
      return tileOwner;
    }
    // Own/ally front: the gate is against the advancing attacker.
    const radius = this.mg.config().bomberSuppressionRadius();
    for (const defender of [owner, ...owner.allies()]) {
      for (const attack of defender.incomingAttacks()) {
        if (!attack.isActive() || attack.retreating()) continue;
        const attacker = attack.attacker();
        if (attacker === owner || owner.isFriendly(attacker)) continue;
        for (const border of attack.borderTiles()) {
          if (this.mg.euclideanDistSquared(border, tile) <= radius * radius) {
            return attacker;
          }
        }
      }
    }
    return undefined;
  }

  /** Nearest incoming land-advance front tile in range of base. */
  private incomingFrontTile(home: Unit): TileRef | undefined {
    const owner = this.unit.owner();
    const range = this.mg.config().bomberRange();
    let best: TileRef | undefined;
    let bestDist = Infinity;
    for (const defender of [owner, ...owner.allies()]) {
      for (const attack of defender.incomingAttacks()) {
        if (!attack.isActive() || attack.retreating()) continue;
        const attacker = attack.attacker();
        if (attacker === owner || owner.isFriendly(attacker)) continue;
        // Automatic sorties only in active war / vs tribes /
        // classic rules, like automatic structure strikes.
        if (
          this.mg.config().strongDiplomacy() &&
          attacker.type() !== PlayerType.Bot &&
          !this.mg.isWarActive(owner, attacker)
        ) {
          continue;
        }
        for (const border of attack.borderTiles()) {
          const d = this.mg.euclideanDistSquared(home.tile(), border);
          if (d <= range * range && d < bestDist) {
            bestDist = d;
            best = border;
          }
        }
      }
    }
    return best;
  }

  /** Fly the front sortie; true when this tick was consumed. */
  private tickFrontStrike(): boolean {
    const tile = this.unit.warshipState().orderedStrikeTile;
    if (tile === undefined) return false;
    if (!this.mg.isValidRef(tile) || !this.mg.isLand(tile)) {
      this.unit.updateWarshipState({ orderedStrikeTile: undefined });
      this.phase = "returning";
      return true;
    }
    const strikeRange = this.mg.config().bomberStrikeRange();
    const inRange =
      this.mg.euclideanDistSquared(this.unit.tile(), tile) <=
      strikeRange * strikeRange;
    if (inRange || this.flyToward(tile)) {
      const gate = this.frontGatePlayer(tile);
      if (gate === undefined || this.gateAllows(gate)) {
        this.unit.updateWarshipState({
          isInCombat: true,
          orderedStrikeTile: undefined,
          suppressionTile: tile,
          suppressionUntilTick:
            this.mg.ticks() + this.mg.config().bomberSuppressionTicks(),
        });
      } else {
        this.unit.updateWarshipState({ orderedStrikeTile: undefined });
      }
      this.phase = "returning";
    }
    return true;
  }

  protected tickAircraft(): void {
    const config = this.mg.config();
    const home = homeAirfield(this.mg, this.unit);

    if (this.phase === "returning") {
      if (home === undefined) {
        // Base gone: divert to any own airfield with a slot; with
        // none, the bomber is lost (carrier-plane divert mirror).
        const divert = this.unit
          .owner()
          .units(UnitType.Airfield)
          .filter(
            (field) =>
              field.isActive() &&
              !field.isUnderConstruction() &&
              airfieldHasSlot(this.mg, field),
          )
          .sort(
            (a, b) =>
              this.mg.euclideanDistSquared(this.unit.tile(), a.tile()) -
              this.mg.euclideanDistSquared(this.unit.tile(), b.tile()),
          )[0];
        if (divert === undefined) {
          this.unit.delete(false);
          return;
        }
        if (this.flyToward(divert.tile())) {
          this.unit.updateWarshipState({
            homeAirfieldId: divert.id(),
            airLevel: divert.level(),
          });
          this.land();
        }
        return;
      }
      if (this.flyToward(home.tile())) {
        this.land();
      }
      return;
    }

    if (this.phase === "outbound") {
      if (this.tickFrontStrike()) return;
      const target = this.orderedTarget() ?? this.unit.targetUnit();
      if (
        target === undefined ||
        !target.isActive() ||
        target.owner() === this.unit.owner() ||
        this.unit.owner().isFriendly(target.owner()) ||
        !this.isValidTarget(target)
      ) {
        this.phase = "returning";
        return;
      }
      // Bomb release at bomberStrikeRange, not on the exact tile
      // (29/12f): a moving ship could be overflown forever.
      const strikeRange = config.bomberStrikeRange();
      const inReleaseRange =
        this.mg.euclideanDistSquared(this.unit.tile(), target.tile()) <=
        strikeRange * strikeRange;
      if (inReleaseRange || this.flyToward(target.tile())) {
        // Strike once, through the gate re-checked on arrival: a
        // peace/treaty signed mid-flight stops the bombs.
        if (this.gateAllows(target.owner())) {
          const points = config.bomberDamage(airLevelOf(this.unit));
          this.unit.updateWarshipState({ isInCombat: true });
          if (Structures.has(target.type())) {
            // Triple vs structures (29/12h): 1000 points/level made
            // a raw 450-650 strike invisible; now one bomber strike
            // drops a structure level.
            target.damageStructure(points * 3, this.unit.owner());
          } else {
            target.modifyHealth(-points, this.unit.owner());
          }
        }
        this.clearOrder();
        this.phase = "returning";
      }
      return;
    }

    // Docked: sit on the base, rearm/repair, then pick a sortie.
    this.phase = "docked";
    if (home !== undefined && this.unit.tile() !== home.tile()) {
      this.flyToward(home.tile());
      return;
    }
    if (this.mg.ticks() < this.readyTick) {
      return;
    }
    if (home === undefined) {
      return; // Homeless bomber cannot rearm or launch.
    }
    // Full repair while rearming at base.
    if (this.unit.health() < this.unit.maxHealth()) {
      this.unit.modifyHealth(this.unit.maxHealth());
    }

    // A move order onto land is a front-strike order for a bomber
    // (item 10); onto water/own rear it is just cleared (bombers
    // always rearm at base, they do not patrol).
    const moveTile = this.unit.warshipState().orderedMoveTile;
    if (moveTile !== undefined) {
      this.unit.updateWarshipState({
        orderedMoveTile: undefined,
        ...(this.mg.isValidRef(moveTile) && this.mg.isLand(moveTile)
          ? { orderedStrikeTile: moveTile }
          : {}),
      });
    }
    // Front strike first: ordered tile, else auto-scramble
    // against an incoming land advance (defence before offence).
    let strikeTile = this.unit.warshipState().orderedStrikeTile;
    if (
      strikeTile === undefined &&
      this.orderedTarget() === undefined &&
      // Slice B: no automatic launch from an airfield inside
      // enemy SAM range — the bomber waits on the ground. An
      // ordered strike tile / target below still launches.
      !this.homeUnderEnemySam(home) &&
      this.scanDue(BOMBER_SCAN_PERIOD)
    ) {
      strikeTile = this.incomingFrontTile(home);
      if (strikeTile !== undefined) {
        this.unit.updateWarshipState({ orderedStrikeTile: strikeTile });
      }
    }
    if (strikeTile !== undefined) {
      if (
        !this.mg.isValidRef(strikeTile) ||
        !this.mg.isLand(strikeTile) ||
        this.mg.euclideanDistSquared(home.tile(), strikeTile) >
          config.bomberRange() * config.bomberRange()
      ) {
        // Out of reach/invalid: order held only if valid land;
        // the bomber stays docked either way.
        if (!this.mg.isValidRef(strikeTile) || !this.mg.isLand(strikeTile)) {
          this.unit.updateWarshipState({ orderedStrikeTile: undefined });
        }
        return;
      }
      const gate = this.frontGatePlayer(strikeTile);
      if (gate !== undefined && !this.gateAllows(gate)) {
        return; // Declaration warning running: wait on the ground.
      }
      this.phase = "outbound";
      this.assignEscort(home);
      return;
    }

    let target = this.orderedTarget();
    if (target !== undefined && !this.isValidTarget(target)) {
      this.clearOrder();
      target = undefined;
    }
    if (
      target === undefined &&
      !this.homeUnderEnemySam(home) &&
      this.scanDue(BOMBER_SCAN_PERIOD)
    ) {
      target = this.findTargetAround(
        home.tile(),
        [
          // Every structure/ship except SAM (never a direct target,
          // 29/12k) and TradeShip (sinking pays zero, 29/12f).
          UnitType.Airfield,
          UnitType.Port,
          UnitType.AircraftCarrier,
          UnitType.MissileSilo,
          UnitType.Warship,
          UnitType.Destroyer,
          UnitType.City,
          UnitType.Factory,
          UnitType.DefensePost,
          UnitType.TransportShip,
          // No TradeShip (29/12f): a bomber never hunts merchants on
          // its own — sinking one pays zero gold (only a warship
          // capture that reaches port pays), so the sortie is wasted.
          // An explicit player order can still sink one.
        ],
        config.bomberRange(),
        // Never suicide into SAM cover on an automatic sortie
        // (29/12f): SAM hitkills the bomber inside its radius long
        // before release range, and SAM was the top auto priority,
        // so automatic bombers mostly flew out and died. Ordered
        // strikes still obey the player.
        (candidate) => !this.coveredBySam(candidate),
      );
      // Automatic sorties only in active war / vs tribes / classic
      // rules: the gate attempt (declaring war) is the player's or
      // the bot diplomacy layer's call, not a parked bomber's.
      if (
        target !== undefined &&
        this.mg.config().strongDiplomacy() &&
        target.owner().type() !== PlayerType.Bot &&
        !this.mg.isWarActive(this.unit.owner(), target.owner())
      ) {
        target = undefined;
      }
    }
    if (target === undefined) return;
    // Action radius is measured from the BASE, ordered or not.
    if (
      this.mg.euclideanDistSquared(home.tile(), target.tile()) >
      config.bomberRange() * config.bomberRange()
    ) {
      return; // Out of reach: order held, bomber stays docked.
    }
    if (!this.gateAllows(target.owner())) {
      return; // Declaration warning running: wait on the ground.
    }
    this.unit.setTargetUnit(target);
    this.phase = "outbound";
    this.assignEscort(home);
  }

  /**
   * Fighter escort (Matheus 2026-12-29): with the toggle on
   * (default), up to TWO free fighters — same airfield first, then
   * the nearest own — launch with the sortie, fly wing formation
   * (one each side, rodada 29/12n) and intercept aircraft/
   * AtomBombs on the way. No fighter free: the bomber goes alone,
   * with a warning to its owner.
   */
  private assignEscort(home: Unit): void {
    if (this.unit.warshipState().escortEnabled === false) return;
    const owner = this.unit.owner();
    const free = owner
      .units(UnitType.Fighter)
      .filter(
        (f) =>
          f.isActive() &&
          !f.isUnderConstruction() &&
          f.warshipState().escortBomberId === undefined &&
          f.warshipState().orderedTargetId === undefined,
      )
      .sort((a, b) => {
        const sameA = a.warshipState().homeAirfieldId === home.id() ? 0 : 1;
        const sameB = b.warshipState().homeAirfieldId === home.id() ? 0 : 1;
        if (sameA !== sameB) return sameA - sameB;
        return (
          this.mg.euclideanDistSquared(this.unit.tile(), a.tile()) -
          this.mg.euclideanDistSquared(this.unit.tile(), b.tile())
        );
      })
      .slice(0, 2);
    if (free.length > 0) {
      // Side by unit id, matching escortSide() in cruise, so the
      // takeoff slot is the same wing the fighter keeps all flight.
      [...free]
        .sort((a, b) => a.id() - b.id())
        .forEach((fighter, index) => {
          fighter.updateWarshipState({ escortBomberId: this.unit.id() });
          // Takeoff separation (29/12n): a fighter docked on the
          // bomber's own tile starts its takeoff roll already at
          // its wing slot (it was hidden/docked there), so the pair
          // never leaves the airfield overlapped. An airborne
          // fighter from elsewhere simply flies to its slot.
          if (
            fighter.warshipState().state === "docked" &&
            fighter.tile() === this.unit.tile()
          ) {
            fighter.move(
              escortWingSlotTile(this.mg, this.unit, index % 2 === 1 ? -1 : 1),
            );
          }
        });
      return;
    }
    if (this.mg.ticks() - this.lastEscortWarnTick >= 600) {
      this.lastEscortWarnTick = this.mg.ticks();
      this.mg.displayMessage(
        "events_display.escort_unavailable",
        MessageType.UNIT_DESTROYED,
        owner.id(),
        undefined,
        undefined,
        this.unit.id(),
      );
    }
  }

  private land(): void {
    this.phase = "docked";
    // Replacement/rearm cooldown (item 8): 20s at airfield level
    // 1, shrinking with level. Price stays fixed (2M).
    this.readyTick =
      this.mg.ticks() +
      this.mg
        .config()
        .aircraftReplacementCooldownTicks(
          UnitType.Bomber,
          airLevelOf(this.unit),
        );
    this.unit.setTargetUnit(undefined);
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return BomberExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: AircraftState, r: SnapshotReader): void {
    (this as unknown as { unitType: AircraftType }).unitType = UnitType.Bomber;
    this.restoreState(s, r);
  }
}

export const BomberExecutionSnapshot = execSnapshotType({
  name: "Bomber",
  version: 1,
  schema: AircraftStateSchema,
  cls: () => BomberExecution,
});

/**
 * Airfield structure: publishes assigned/capacity for the client
 * (build-menu disabled reason, command bar) and otherwise just
 * stands there — aircraft executions do the flying.
 */
export class AirfieldExecution implements Execution {
  private mg: Game;
  private active = true;

  constructor(private field: Unit) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    this.refresh();
  }

  private refresh(): void {
    if (!this.field.isActive()) return;
    this.field.updateWarshipState({
      aircraftAssigned: aircraftAssignedCount(this.mg, this.field),
      aircraftCapacity: this.mg.config().airfieldCapacity(this.field.level()),
    });
  }

  tick(_ticks: number): void {
    if (!this.field.isActive()) {
      this.active = false;
      return;
    }
    this.refresh();
  }

  isActive(): boolean {
    return this.active && this.field.isActive();
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return AirfieldExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      field: w.unit(this.field),
    });
  }

  restoreSnapshot(s: AirfieldState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.field = r.unit(s.field);
  }
}

const AirfieldStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  field: zRef(),
});
type AirfieldState = z.infer<typeof AirfieldStateSchema>;

export const AirfieldExecutionSnapshot = execSnapshotType({
  name: "Airfield",
  version: 1,
  schema: AirfieldStateSchema,
  cls: () => AirfieldExecution,
});

/** Player order: toggle fighter escort on a bomber. */
export class EscortToggleExecution implements Execution {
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
      unit.type() !== UnitType.Bomber
    ) {
      return;
    }
    unit.updateWarshipState({
      escortEnabled: unit.warshipState().escortEnabled === false,
    });
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return EscortToggleExecutionSnapshot.write({
      player: w.player(this.player),
      unitId: this.unitId,
    });
  }

  restoreSnapshot(s: EscortToggleState, r: SnapshotReader): void {
    this.player = r.player(s.player);
    this.unitId = s.unitId;
  }
}

const EscortToggleStateSchema = z.object({
  player: zPlayerRef(),
  unitId: zInt(),
});
type EscortToggleState = z.infer<typeof EscortToggleStateSchema>;

export const EscortToggleExecutionSnapshot = execSnapshotType({
  name: "EscortToggle",
  version: 1,
  schema: EscortToggleStateSchema,
  cls: () => EscortToggleExecution,
});
