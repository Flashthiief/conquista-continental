import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Aircraft,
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
  fighterDamageTaken,
  homeAirfield,
  nearestAirfieldWithSlot,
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
import {
  assignHomePort,
  navalLevelOf,
  syncNavalLevel,
} from "../game/NavalLevel";
import { PathFinding, WaterPathFinder } from "../pathfinding/PathFinder";
import { PathStatus, SteppingPathFinder } from "../pathfinding/types";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import {
  AirPathFinderSchema,
  airPathFinderState,
  restoreAirPathFinder,
  restoreWaterPathFinder,
  WaterPathFinderSchema,
  waterPathFinderState,
} from "../snapshot/PathfinderSnapshots";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import {
  escapePathToSea,
  fartherEndpoint,
  isRiverTile,
  isSeaTile,
  nearestSeaTile,
  nearestWaterTile,
  patrolEndpoints,
} from "./SeaNavigation";
import {
  chooseRepairPort,
  currentRepairPort,
  endRepair,
  healDockedTick,
  isRepairing,
  needsRepair,
  repairPortBlock,
  repairPortFull,
  repairQuiet,
  startRepair,
} from "./ShipRepair";

/**
 * Special naval units (fatia 6; rodada 28/12 regras do Matheus) and
 * their counter cycle:
 *
 * - Submarine: stealth (hidden from enemies with no destroyer sonar
 *   nearby). STEALTH UNITS ONLY ATTACK ON THE OWNER'S ORDER: a
 *   submarine never fires automatically — it torpedoes only the
 *   target its owner ordered (attack order; for a nation bot, an
 *   explicit AI decision sets the same order). Salvo size grows
 *   with naval level (home-port level). Firing reveals it to
 *   enemies for stealthRevealTicks (10s), then it hides again once
 *   out of enemy sonar.
 * - Destroyer: NOT stealth, fires automatically: sonar reveals
 *   submarines/mines, torpedoes ANY ship (rodada 29/12g — ordered
 *   by the player against any hull, automatic in an active war
 *   against military ships, carrier first, never wasted on a trade
 *   ship on its own), sweeps detected mines, weak surface gun (a
 *   warship/carrier beats it), and LIMITED anti-aircraft fire
 *   against carrier planes and AtomBombs only (finite magazine,
 *   reloads over time, short 40-tile reach; never HydrogenBomb,
 *   MIRV or warheads — SAMs keep those). Destroyers are also the
 *   only minelayers: the plant_mine order sails to the ordered
 *   water and plants a mine near itself for gold, on a cooldown.
 * - Naval mine: stealth, planted by a destroyer (never built at a
 *   port). Planting is its "order"; it detonates by proximity on
 *   the first hostile ship that sails over it, revealing itself as
 *   it explodes, and ONE hit kills any ship that sets it off
 *   (rodada 29/12). Allies/teammates are spared. A destroyer never
 *   sets one off — detection, not immunity: its sonar sees the
 *   mine and it clears it instead. A submarine never sets one off
 *   either (see below).
 * - Aircraft carrier: slow capital ship, NOT stealth, launches
 *   planes automatically (and on attack order): naval level 1 =
 *   one plane at a time, higher level = more planes airborne at
 *   once (cap 3), each flying the full launch-strike-return-rearm
 *   cycle. No direct weapon of its own; a submarine is its natural
 *   predator.
 *
 * Submarine immunity (rodada 29/12, absolute): ONLY a destroyer
 * (torpedo) and another submarine (torpedo, on its owner's order)
 * can damage a submarine. Warship shells, carrier planes, SAMs,
 * mines, nukes/MIRVs and coastal defence never hurt one, revealed
 * or not. The guards live at each damage path (damage() below,
 * CarrierPlaneExecution, NavalMineExecution, ShellExecution,
 * WarshipExecution targeting, SAMLauncherExecution targeting and
 * the nuke detonation sweep).
 *
 * Naval level = home-port level for every ship here and the
 * warship (see game/NavalLevel.ts for the frozen/rebase rule).
 *
 * Torpedoes (slice B): real fuel-limited homing projectiles
 * (PendingTorpedo below) — one hit sinks a coast guard / trade /
 * transport hull, never a destroyer or submarine outright, and a
 * ship fleeing from the range limit outruns the fuel and escapes.
 *
 * Every shot at a real player goes through the strong-diplomacy gate
 * (birth shield, war declaration + 60s warning, treaty break -30
 * reputation) exactly like land/boat/nuke attacks. Tribes/neutral and
 * Batalha Rapida (strongDiplomacy off) use the classic rules. Allies
 * and teammates are never fired on (no passive betrayal by torpedo,
 * plane or mine).
 */

/** Ticks between gate re-attempts against the same player (anti-spam). */
const GATE_RETRY_TICKS = 50;

/**
 * A torpedo in the water (pack 30/12, slice B). Real homing
 * projectile with limited fuel: it steers at the target's current
 * tile every tick at config.torpedoSpeed() and dies when its
 * travel budget (config.torpedoMaxTravelDistance, 1.2x launch
 * range) runs out — a ship fleeing from the range limit escapes,
 * there is no infinite homing. Position is float tiles (tile
 * centres are x+0.5); damage is the base points, resolved through
 * config.torpedoDamage (hitkill vs smaller hulls) on impact.
 * Owned by the shooter's execution, so it keeps flying while the
 * shooter manoeuvres/repairs; if the shooter dies the execution
 * is pruned and its torpedoes die with it.
 */
interface PendingTorpedo {
  targetId: number;
  x: number;
  y: number;
  fuelLeft: number;
  damage: number;
}
/** How far from its patrol tile a special ship wanders. */
const PATROL_RADIUS = 45;

type SpecialType =
  | UnitType.Submarine
  | UnitType.Destroyer
  | UnitType.AircraftCarrier
  | UnitType.NavalMine;

abstract class SpecialNavalExecution implements Execution {
  protected mg: Game;
  protected unit: Unit;
  protected random: PseudoRandom;
  private pathfinder: WaterPathFinder;
  /** Ticks left building at the port (unit under construction). */
  private buildTicksLeft = 0;
  /** Last tick each weapon fired (destroyer uses all of them). */
  protected lastShotTick = -10_000;
  /** Submarine salvo in progress (30/12): torpedoes still to fire,
   *  next shot tick. Salvo fires one torpedo every
   *  submarineSalvoIntervalTicks instead of all damage at once. */
  protected salvoRemaining = 0;
  protected salvoNextTick = 0;
  protected lastGunTick = -10_000;
  /** Torpedoes this ship has in the water (slice B). */
  protected torpedoes: PendingTorpedo[] = [];
  /** Last observed tile/tick per torpedo target, for the fuel
   *  fire-control prediction (target velocity estimate). */
  protected targetMotion = new Map<
    number,
    { x: number; y: number; tick: number }
  >();
  protected lastClearTick = -10_000;
  protected lastAaTick = -10_000;
  /** Last blockade capture tick (destroyer defensive line). */
  protected lastBlockadeCaptureTick = -10_000;
  /** Last diplomacy-gate attempt per target smallID. */
  private gateAttempts = new Map<number, number>();
  private wanderTile: TileRef | undefined;
  /** Tile the ship came from, so a fallback step never just reverses. */
  private lastTile: TileRef | undefined;
  /**
   * Cache of river/land destination -> river mouth (see SeaNavigation).
   * A pure function of the terrain, so it is not snapshotted; the water
   * version in the key drops it when nukes redraw the coast.
   */
  private resolvedDest:
    | { tile: TileRef; sea: TileRef | undefined; waterVersion: number }
    | undefined;
  /**
   * Cached emergency-exit route (river -> sea), consumed step by step.
   * Pure terrain function, not snapshotted: after a restore it is
   * recomputed from wherever the ship floats.
   */
  private escapePath: TileRef[] | undefined;
  /** Destination the water pathfinder last failed on, and when.
   *  NOT_FOUND is not cached by the stepper, so an unreachable
   *  destination (e.g. a defensive-line anchor across land)
   *  re-ran a full-map A* every tick — freeze (29/12l). Retry at
   *  most every 100 ticks; fallback steps meanwhile. */
  private failedDest: { dest: TileRef; tick: number } | undefined;

  constructor(
    protected readonly unitType: SpecialType,
    private input: (UnitParams<SpecialType> & OwnerComp) | Unit,
  ) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    this.pathfinder = new WaterPathFinder(mg);
    this.random = new PseudoRandom(mg.ticks() * 31 + 7);
    if (isUnit(this.input)) {
      this.unit = this.input;
      // Adopted unit (tests / scenario / planted mine): no build
      // time unless the unit was already marked under construction
      // by its builder.
      this.buildTicksLeft = this.unit.isUnderConstruction()
        ? (mg.unitInfo(this.unitType).constructionDuration ?? 0)
        : 0;
      syncNavalLevel(mg, this.unit);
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
    // The building port is the home port: its level is the ship's
    // naval level from the first update on.
    assignHomePort(mg, this.unit, spawn);
    this.refreshState();
    this.buildTicksLeft = mg.unitInfo(this.unitType).constructionDuration ?? 0;
    if (this.buildTicksLeft > 0) {
      this.unit.setUnderConstruction(true);
    }
  }

  /**
   * Refresh the client-exposed derived state (naval-level scaling,
   * AA magazine, mine cost/cooldown, carrier plane counts). Called
   * on init and every tick after the naval-level sync; subclasses
   * override. updateWarshipState suppresses no-change updates.
   */
  protected refreshState(): void {}

  /** Stealth unit attacking: visible to enemies for the reveal window. */
  protected reveal(): void {
    this.unit.updateWarshipState({
      revealedUntilTick:
        this.mg.ticks() + this.mg.config().stealthRevealTicks(),
    });
  }

  tick(_ticks: number): void {
    if (this.unit === undefined) return;
    // Torpedoes already in the water keep running whatever the
    // shooter does this tick (repair retreat, river escape, even
    // sinking — until the execution is pruned with the hull).
    this.tickTorpedoes();
    if (!this.unit.isActive()) return;
    if (this.unit.health() <= 0) {
      this.unit.delete();
      return;
    }
    // Naval level tracks the home port (upgrade/damage/fall/rebase).
    syncNavalLevel(this.mg, this.unit);
    this.refreshState();
    if (this.buildTicksLeft > 0) {
      this.buildTicksLeft--;
      if (this.buildTicksLeft === 0) {
        this.unit.setUnderConstruction(false);
      }
      return;
    }
    if (this.escapeRiver()) {
      return;
    }
    // Repair cycle (pack 30/12, itens 3/4): under 30% HP the ship
    // leaves formation and repairs at an own/ally port. A manual
    // order always wins — handleRepair cancels the cycle and
    // steps aside when one stands.
    if (this.handleRepair()) {
      return;
    }
    if (!this.handlePlayerOrder()) {
      this.tickUnit();
    }
  }

  /**
   * Repair cycle for special ships. True when it consumed the
   * tick (sailing to / waiting off / docked at the repair port).
   * Mines never repair. See execution/ShipRepair.ts for rules.
   */
  private handleRepair(): boolean {
    if (this.unitType === UnitType.NavalMine) return false;
    const state = this.unit.warshipState();
    const manualOrder =
      state.orderedMoveTile !== undefined ||
      state.orderedTargetId !== undefined ||
      state.orderedPlantTile !== undefined ||
      // An anchor appearing mid-repair is a new line order (the
      // cycle cleared the old anchor when it started).
      (isRepairing(this.unit) && state.defensiveLineAnchor !== undefined);
    if (manualOrder) {
      if (isRepairing(this.unit)) endRepair(this.unit, false);
      return false;
    }
    if (this.unit.owner().inDoomsdayClock()) {
      if (isRepairing(this.unit)) endRepair(this.unit, true);
      return false;
    }
    if (!isRepairing(this.unit)) {
      if (!needsRepair(this.mg, this.unit)) return false;
      const port = chooseRepairPort(this.mg, this.unit);
      if (port === undefined) return false;
      startRepair(this.mg, this.unit, port);
    }
    if (this.unit.health() >= this.unit.maxHealth()) {
      endRepair(this.unit, true);
      return false;
    }
    let port = currentRepairPort(this.mg, this.unit);
    const block =
      port === undefined ? null : repairPortBlock(this.mg, this.unit, port);
    if (port === undefined || (block !== null && block !== "blockade")) {
      const alternative = chooseRepairPort(this.mg, this.unit);
      if (alternative === undefined) {
        if (port === undefined) {
          endRepair(this.unit, true);
          return false;
        }
        // Only blocked ports exist: keep heading/waiting at the
        // current one; healing stays paused while blocked.
      } else if (alternative !== port) {
        port = alternative;
        this.unit.updateWarshipState({
          repairPortId: port.id(),
          retreatPort: port.tile(),
          state: "retreating",
        });
      }
    }
    if (port === undefined) return false;
    const range = this.mg.config().shipRepairDockingRange();
    const distSq = this.mg.euclideanDistSquared(this.unit.tile(), port.tile());
    if (distSq > range * range) {
      this.unit.updateWarshipState({ state: "retreating" });
      this.defensiveFireWhileRetreating();
      const every = this.unitType === UnitType.AircraftCarrier ? 2 : 1;
      if (every === 1 || this.mg.ticks() % every === 0) {
        this.moveToward(port.tile());
      }
      return true;
    }
    if (repairPortFull(this.mg, port, this.unit)) {
      // Capacity full: wait stopped off the port, no healing.
      this.unit.updateWarshipState({ state: "retreating" });
      this.defensiveFireWhileRetreating();
      return true;
    }
    this.unit.updateWarshipState({ state: "docked" });
    this.unit.setTargetUnit(undefined);
    // Stopped, slow, only out of combat with no pursuer and no
    // blockade: anything else pauses healing in place.
    if (block === null && repairQuiet(this.mg, this.unit)) {
      healDockedTick(this.mg, this.unit, port);
      if (this.unit.health() >= this.unit.maxHealth()) {
        endRepair(this.unit, true);
      }
    }
    return true;
  }

  /** Destroyer covering its own retreat; other specials hold fire. */
  protected defensiveFireWhileRetreating(): void {}

  /**
   * Emergency exit: a special ship on a river tile (built before the
   * sea-port rule, placed by a scenario, coast redrawn) sails straight
   * out to the sea before anything else — no holding an ambush, no
   * patrol wandering, no plane launch from inside the channel. New
   * construction cannot spawn there (PlayerImpl.specialShipSpawn), so
   * this only rescues ships already in a river. Enclosed lake water
   * has no sea to escape to and keeps sailing its lake. Returns true
   * when the escape consumed the tick.
   */
  private escapeRiver(): boolean {
    if (this.unitType === UnitType.NavalMine) return false;
    const tile = this.unit.tile();
    // Any non-sea water (river, pocket, lake with a sea route) escapes:
    // a wide pocket inside a narrow channel is not sea (29/12) and a
    // ship holding an ordered target there would otherwise stay put.
    if (isSeaTile(this.mg, tile) || !this.mg.isWater(tile)) return false;
    if (!this.hasSea(tile)) return false;
    const every = this.unitType === UnitType.AircraftCarrier ? 2 : 1;
    if (every === 1 || this.mg.ticks() % every === 0) {
      // Sail OUT along the escape route. This used to moveToward the
      // ship's own tile, consuming every tick forever and swallowing
      // player move orders (regression 29/12).
      this.escapeStep();
    }
    return true;
  }

  /** One step along the cached river->sea route. False: no route. */
  private escapeStep(): boolean {
    const from = this.unit.tile();
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.escapePath === undefined) {
        this.escapePath = escapePathToSea(this.mg, from);
      }
      const path = this.escapePath;
      if (path === undefined) return false;
      while (path.length > 0 && path[0] === from) path.shift();
      const next = path[0];
      if (next === undefined) {
        this.escapePath = undefined;
        return false;
      }
      const dx = Math.abs(this.mg.x(next) - this.mg.x(from));
      const dy = Math.abs(this.mg.y(next) - this.mg.y(from));
      if (dx > 1 || dy > 1 || !this.mg.isWater(next)) {
        // Stale route (terrain changed / ship moved): recompute once.
        this.escapePath = undefined;
        continue;
      }
      this.lastTile = from;
      this.unit.move(next);
      path.shift();
      if (isSeaTile(this.mg, next)) this.escapePath = undefined;
      return true;
    }
    return false;
  }

  /**
   * Player orders (human command): orderedMoveTile = sail straight
   * there; orderedTargetId = hunt that unit/structure and fire the
   * main weapon at it. Returns true when an order consumed the tick.
   * Without this, specials only patrolled/wandered and a submarine
   * holding position near a coast looked stuck (bug 2026-12-28).
   */
  private handlePlayerOrder(): boolean {
    if (this.unitType === UnitType.NavalMine) return false;
    const state = this.unit.warshipState();
    // Any move/attack order leaves defensive-line mode (29/12).
    if (
      state.defensiveLineAnchor !== undefined &&
      (state.orderedMoveTile !== undefined ||
        state.orderedTargetId !== undefined)
    ) {
      this.unit.updateWarshipState({ defensiveLineAnchor: undefined });
    }
    if (state.orderedTargetId !== undefined) {
      const target = this.mg.unit(state.orderedTargetId);
      if (
        target === undefined ||
        !target.isActive() ||
        target.owner() === this.unit.owner() ||
        this.unit.owner().isFriendly(target.owner())
      ) {
        // Feedback (29/12n): an ally/dead target used to cancel
        // the order in silence and the bar vanished with it.
        this.unit.updateWarshipState({
          orderedTargetId: undefined,
          orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
        });
        this.unit.setTargetUnit(undefined);
        return false;
      }
      this.unit.setTargetUnit(target);
      const range = this.orderedWeaponRange(target);
      const distSq = this.mg.euclideanDistSquared(
        this.unit.tile(),
        target.tile(),
      );
      if (distSq > range * range) {
        this.unit.updateWarshipState({
          orderedAttackBlock: OrderedAttackBlock.Pursuing,
        });
        // Close to weapon range; structures are on land, so sail to
        // the water nearest the target tile.
        const dest = this.mg.isWater(target.tile())
          ? target.tile()
          : this.nearestWaterTo(target.tile());
        if (dest !== undefined) {
          this.moveToward(dest);
          // Pursuit headway (29/12f, "os torpedos não tão bem
          // funcionais"): every ship sails 1 tile/tick, so a
          // submarine/destroyer ordered onto a fleeing target from
          // outside torpedo range chased at the same speed and
          // NEVER fired. On an explicit attack order they close at
          // 1.5x (extra step every other tick) — enough to enter
          // range, not a teleporting homing weapon.
          if (
            (this.unitType === UnitType.Submarine ||
              this.unitType === UnitType.Destroyer) &&
            this.mg.ticks() % 2 === 0
          ) {
            this.moveToward(dest);
          }
        }
        return true;
      }
      // In range: fireOrdered/gateAllows stamps the current block
      // (waiting war/shield) or clears it when the shot is allowed.
      // A cooldown-only wait shows via weaponReadyTick
      // ("Recarregando arma"), so a stale pursuing/waiting stamp
      // is cleared while the weapon reloads.
      if ((state.weaponReadyTick ?? 0) > this.mg.ticks()) {
        this.unit.updateWarshipState({ orderedAttackBlock: undefined });
      }
      this.fireOrdered(target);
      // Torpedo ships keep closing inside the outer fifth of
      // torpedo range (slice B): a fleeing hull there is beyond
      // the fuel's intercept reach and the shot is held, so
      // stopping at the range limit would oscillate forever
      // without ever firing. Closing at pursuit headway brings
      // the intercept inside the fuel budget.
      if (
        (this.unitType === UnitType.Submarine ||
          this.unitType === UnitType.Destroyer) &&
        target.isActive() &&
        distSq > range * 0.8 * (range * 0.8)
      ) {
        const dest = this.mg.isWater(target.tile())
          ? target.tile()
          : this.nearestWaterTo(target.tile());
        if (dest !== undefined) {
          this.moveToward(dest);
          if (this.mg.ticks() % 2 === 0) this.moveToward(dest);
        }
      }
      return true;
    }
    if (state.orderedMoveTile !== undefined) {
      // Too big for rivers (and land is land): an order into a river is
      // redirected to its mouth, visibly in the unit state, instead of
      // the ship entering the channel or freezing against its banks.
      // MoveWarshipExecution already redirects; this covers orders set
      // any other way. No reachable sea: the order is refused.
      let dest = state.orderedMoveTile;
      if (!isSeaTile(this.mg, dest)) {
        const sea = this.seaDestination(dest);
        if (sea === undefined) {
          this.unit.updateWarshipState({ orderedMoveTile: undefined });
          return false;
        }
        dest = sea;
        this.unit.updateWarshipState({
          orderedMoveTile: sea,
          patrolTile: sea,
        });
      }
      if (this.unit.tile() === dest) {
        this.unit.updateWarshipState({ orderedMoveTile: undefined });
        return false;
      }
      const every = this.unitType === UnitType.AircraftCarrier ? 2 : 1;
      if (every === 1 || this.mg.ticks() % every === 0) {
        if (this.moveToward(dest)) {
          this.unit.updateWarshipState({ orderedMoveTile: undefined });
        }
      }
      return true;
    }
    return false;
  }

  protected nearestWaterTo(tile: TileRef): TileRef | undefined {
    let best: TileRef | undefined;
    let bestDist = Infinity;
    const cx = this.mg.x(tile);
    const cy = this.mg.y(tile);
    for (let dy = -8; dy <= 8; dy++) {
      for (let dx = -8; dx <= 8; dx++) {
        if (!this.mg.isValidCoord(cx + dx, cy + dy)) continue;
        const t = this.mg.ref(cx + dx, cy + dy);
        if (!this.mg.isWater(t)) continue;
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          best = t;
        }
      }
    }
    return best;
  }

  /** Weapon range used when hunting a player-ordered target. */
  protected orderedWeaponRange(_target: Unit): number {
    return 60;
  }

  /** Fire the main weapon at an ordered target in range. */
  protected fireOrdered(_target: Unit): void {}

  /**
   * Record weapon cooldown end for the client display. Never
   * shortens a longer reload already showing: the destroyer's
   * fast cannon (1s) must not hide its torpedo reload (5s).
   */
  protected markWeaponFired(cooldown: number): void {
    const ready = this.mg.ticks() + cooldown;
    const current = this.unit.warshipState().weaponReadyTick ?? 0;
    if (ready > current || current <= this.mg.ticks()) {
      this.unit.updateWarshipState({ weaponReadyTick: ready });
    }
  }

  protected abstract tickUnit(): void;

  isActive(): boolean {
    return this.unit?.isActive() ?? false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  /**
   * The diplomacy gate for one shot at `targetOwner`. Friendly players
   * (ally/teammate) are never fired on. In an active war, against a
   * tribe, or with strong diplomacy off, the shot is allowed. Otherwise
   * this attempts the gate (declaring war / breaking a treaty / hitting
   * the birth shield) and the shot is blocked; re-attempts against the
   * same player are throttled so a patrolling ship cannot spam
   * declaration messages every tick.
   */
  protected gateAllows(targetOwner: Player): boolean {
    const owner = this.unit.owner();
    // Command-bar feedback (29/12n): only an ORDERED attack stamps
    // its block reason; automatic fire never writes the bar state.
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
      // Between gate re-attempts the previous reason still holds;
      // stamp the generic waiting reason only if none is showing
      // (first tick after entering range in peacetime).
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

  /**
   * Nearest hostile unit of the given types in range, by type priority
   * (lower index first) then distance. Friendly, shielded/spawn-immune
   * and under-construction units are not targeted.
   */
  protected findTarget(
    types: readonly UnitType[],
    range: number,
    accept?: (unit: Unit) => boolean,
  ): Unit | undefined {
    const owner = this.unit.owner();
    let best: Unit | undefined;
    let bestPriority = 0;
    let bestDist = 0;
    for (const { unit, distSquared } of this.mg.nearbyUnits(
      this.unit.tile(),
      range,
      types,
    )) {
      if (
        unit === this.unit ||
        !unit.isActive() ||
        unit.owner() === owner ||
        !owner.canAttackPlayer(unit.owner(), true) ||
        // Docked planes are not targets; kill the base (29/12k).
        (Aircraft.has(unit.type()) && unit.warshipState().state === "docked") ||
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

  /**
   * Damage a ship (health) or a structure (level points).
   * Submarine immunity (rodada 29/12): only a destroyer's torpedo
   * and another submarine's torpedo may damage a submarine; every
   * other special weapon (carrier plane via its own path, surface
   * gun, AA) is stopped here as a backstop.
   */
  protected damage(target: Unit, points: number): void {
    if (
      target.type() === UnitType.Submarine &&
      this.unitType !== UnitType.Destroyer &&
      this.unitType !== UnitType.Submarine
    ) {
      return;
    }
    // Missile defence (rodada 29/12): destroyer AA vs AtomBomb;
    // anchored in a defensive line it may also touch a
    // HydrogenBomb (chance-gated in tickAntiAir). MIRV/warheads
    // never, free-sailing hydra never.
    const anchoredDestroyer =
      this.unitType === UnitType.Destroyer &&
      this.unit.warshipState().defensiveLineAnchor !== undefined;
    if (
      ((target.type() === UnitType.HydrogenBomb && !anchoredDestroyer) ||
        target.type() === UnitType.MIRV ||
        target.type() === UnitType.MIRVWarhead ||
        (target.type() === UnitType.AtomBomb &&
          this.unitType !== UnitType.Destroyer)) &&
      target.type() !== UnitType.Submarine
    ) {
      return;
    }
    const owner = this.unit.owner();
    this.unit.setTargetUnit(target);
    this.unit.updateWarshipState({ isInCombat: true });
    if (Structures.has(target.type())) {
      target.damageStructure(points, owner);
    } else {
      // Fighter over its own territory takes half (item 9): AA
      // shells included. Outside its territory, full damage.
      const dealt =
        target.type() === UnitType.Fighter
          ? fighterDamageTaken(this.mg, target, points)
          : points;
      target.modifyHealth(-dealt, owner);
    }
  }

  /**
   * Torpedo fire control (slice B): true when the predicted
   * intercept travel fits the fuel budget. A ship fleeing at full
   * speed from the 75-tile range limit needs ~107 tiles of travel
   * against 90 of fuel, so the shot is HELD (no cooldown spent)
   * and the shooter keeps closing instead of wasting torpedoes
   * that die short — an anchored line destroyer, which cannot
   * close, simply never torpedoes that fleeing hull (its cannon
   * still fires). A stationary/approaching hull at the limit is
   * fired on at once. Velocity is estimated from the target's
   * observed tile movement; on first sight the target is assumed
   * to be fleeing directly away at full ship speed, so a
   * max-range shot waits one tick to confirm the hull's motion.
   * A target that only starts fleeing after launch can still
   * outrun the fuel and escape — that is the fuel rule working.
   */
  protected torpedoFuelAllows(target: Unit, range: number): boolean {
    const config = this.mg.config();
    const tx = this.mg.x(target.tile()) + 0.5;
    const ty = this.mg.y(target.tile()) + 0.5;
    const prev = this.targetMotion.get(target.id());
    const dt = prev === undefined ? 0 : this.mg.ticks() - prev.tick;
    let velX: number;
    let velY: number;
    if (prev !== undefined && dt > 0 && dt <= 10) {
      velX = (tx - prev.x) / dt;
      velY = (ty - prev.y) / dt;
    } else {
      // First sight (or stale): assume fleeing directly away.
      const dx = tx - (this.mg.x(this.unit.tile()) + 0.5);
      const dy = ty - (this.mg.y(this.unit.tile()) + 0.5);
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      velX = dx / dist;
      velY = dy / dist;
    }
    if (dt !== 0 || prev === undefined) {
      this.targetMotion.set(target.id(), {
        x: tx,
        y: ty,
        tick: this.mg.ticks(),
      });
    }
    const rx = tx - (this.mg.x(this.unit.tile()) + 0.5);
    const ry = ty - (this.mg.y(this.unit.tile()) + 0.5);
    const speed = config.torpedoSpeed();
    const qa = velX * velX + velY * velY - speed * speed;
    const qb = 2 * (rx * velX + ry * velY);
    const qc = rx * rx + ry * ry;
    const disc = qb * qb - 4 * qa * qc;
    if (disc < 0 || qa === 0) return false;
    let interceptTicks = Infinity;
    for (const t of [
      (-qb - Math.sqrt(disc)) / (2 * qa),
      (-qb + Math.sqrt(disc)) / (2 * qa),
    ]) {
      if (t >= 0 && t < interceptTicks) interceptTicks = t;
    }
    return interceptTicks * speed <= config.torpedoMaxTravelDistance(range);
  }

  /**
   * Launch a torpedo at `target` (slice B): the diplomacy gate was
   * already passed by the caller at launch; damage lands only if
   * the torpedo reaches the hull before its fuel runs out. The
   * client sees the launch through weaponReadyTick (the caller
   * marks the reload) + targetUnitId, which is what CombatFx
   * draws the wake from, with the same speed/fuel numbers.
   */
  protected launchTorpedo(
    target: Unit,
    baseDamage: number,
    range: number,
  ): void {
    this.unit.setTargetUnit(target);
    this.unit.updateWarshipState({ isInCombat: true });
    this.torpedoes.push({
      targetId: target.id(),
      x: this.mg.x(this.unit.tile()) + 0.5,
      y: this.mg.y(this.unit.tile()) + 0.5,
      fuelLeft: this.mg.config().torpedoMaxTravelDistance(range),
      damage: baseDamage,
    });
  }

  /** Steer every torpedo in the water one tick; impact or fizzle. */
  private tickTorpedoes(): void {
    if (this.torpedoes.length === 0) return;
    const config = this.mg.config();
    const speed = config.torpedoSpeed();
    const remaining: PendingTorpedo[] = [];
    for (const torpedo of this.torpedoes) {
      const target = this.mg.unit(torpedo.targetId);
      // Target gone, captured to our side, or peace/alliance signed
      // mid-flight: the torpedo self-destructs (no passive betrayal
      // by a weapon already in the water).
      if (
        target === undefined ||
        !target.isActive() ||
        target.owner() === this.unit.owner() ||
        this.unit.owner().isFriendly(target.owner())
      ) {
        continue;
      }
      const tx = this.mg.x(target.tile()) + 0.5;
      const ty = this.mg.y(target.tile()) + 0.5;
      const dx = tx - torpedo.x;
      const dy = ty - torpedo.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      const step = Math.min(speed, torpedo.fuelLeft);
      if (dist <= step) {
        // Impact: hitkill vs smaller hulls, capped vs a submarine,
        // base damage otherwise (config.torpedoDamage).
        this.damage(
          target,
          config.torpedoDamage(torpedo.damage, target.type(), target.health()),
        );
        continue;
      }
      torpedo.x += (dx / dist) * step;
      torpedo.y += (dy / dist) * step;
      torpedo.fuelLeft -= step;
      // Fuel out short of the hull: it dies in the water. A ship
      // fleeing from the range limit escapes exactly here.
      if (torpedo.fuelLeft > 0) remaining.push(torpedo);
    }
    this.torpedoes = remaining;
  }

  /**
   * The sea tile to head for when `tile` is river/land (its mouth).
   * Enclosed water with no sea at all (a lake port) falls back to the
   * water itself: the ship sails its lake instead of freezing in port.
   */
  private seaDestination(tile: TileRef): TileRef | undefined {
    if (isSeaTile(this.mg, tile)) return tile;
    const sea = this.nearestSea(tile);
    return sea ?? nearestWaterTile(this.mg, tile);
  }

  /** True when a sea tile is reachable by water from `tile`. */
  private hasSea(tile: TileRef): boolean {
    return isSeaTile(this.mg, tile) || this.nearestSea(tile) !== undefined;
  }

  private nearestSea(tile: TileRef): TileRef | undefined {
    const waterVersion = this.mg.waterVersion();
    if (
      this.resolvedDest?.tile === tile &&
      this.resolvedDest.waterVersion === waterVersion
    ) {
      return this.resolvedDest.sea;
    }
    const sea = nearestSeaTile(this.mg, tile);
    this.resolvedDest = { tile, sea, waterVersion };
    return sea;
  }

  /**
   * Sail toward a tile (one step). Returns true when arrived.
   *
   * Sea-only: a river/land destination resolves to its river mouth /
   * coast, and the ship never steps onto land or into a river channel.
   * The one exception is escaping: a ship that starts off the sea (it
   * spawns on the port's land tile, or was placed in a bay/river) may
   * step on any water until it reaches the sea.
   *
   * The fallback step matters: on large maps the water path is built
   * on the 2x minimap and upscaled, so its next node is sometimes a
   * land tile (port spawn especially). The old code rejected that node
   * after the stepper had already consumed it, recomputed the identical
   * path next tick and rejected the same node forever — the ship sat in
   * port until a combat destination happened to path differently
   * (bug 2026-12-28). Now a blocked node invalidates the path and the
   * ship takes the best adjacent sea step toward the destination, then
   * repaths from there.
   */
  protected moveToward(tile: TileRef): boolean {
    const dest = this.seaDestination(tile);
    if (dest === undefined) return false;
    const from = this.unit.tile();
    if (from === dest) return true;
    const escaping = !isSeaTile(this.mg, from);
    if (escaping && isSeaTile(this.mg, dest) && this.escapeStep()) {
      // River/port exit along the BFS route to the sea; once on a sea
      // tile the normal water pathfinder takes over toward `dest`.
      // (No route = enclosed lake: fall through and sail the lake.)
      return this.unit.tile() === dest;
    }
    if (
      this.failedDest?.dest === dest &&
      this.mg.ticks() - this.failedDest.tick < 100
    ) {
      const step = this.bestAdjacentStep(dest, escaping);
      if (
        step !== undefined &&
        (escaping ||
          this.mg.euclideanDistSquared(step, dest) <
            this.mg.euclideanDistSquared(from, dest))
      ) {
        this.lastTile = from;
        this.unit.move(step);
        return step === dest;
      }
      return false;
    }
    const result = this.pathfinder.next(from, dest);
    if (result.status === PathStatus.NOT_FOUND) {
      this.failedDest = { dest, tick: this.mg.ticks() };
    } else if (this.failedDest?.dest === dest) {
      this.failedDest = undefined;
    }
    if (
      result.status === PathStatus.COMPLETE ||
      result.status === PathStatus.NEXT
    ) {
      const node = result.node;
      if (isSeaTile(this.mg, node) || (escaping && this.mg.isWater(node))) {
        this.lastTile = from;
        this.unit.move(node);
        return node === dest;
      }
      // Land/river node from the upscaled minimap path: never step on
      // it, and never retry the same path — step aside and repath.
      this.pathfinder.invalidate();
      const step = this.bestAdjacentStep(dest, escaping);
      if (step !== undefined) {
        this.lastTile = from;
        this.unit.move(step);
        return step === dest;
      }
      return false;
    }
    // No path (e.g. minimap component mismatch at a port): at least
    // leave the port / close on the destination instead of freezing.
    const step = this.bestAdjacentStep(dest, escaping);
    if (
      step !== undefined &&
      (escaping ||
        this.mg.euclideanDistSquared(step, dest) <
          this.mg.euclideanDistSquared(from, dest))
    ) {
      this.lastTile = from;
      this.unit.move(step);
      return step === dest;
    }
    return false;
  }

  /**
   * Best adjacent tile to step on when the path's next node is blocked:
   * sea first (any water while escaping the port/river), then closest
   * to the destination, then best-connected water. Never reverses the
   * previous step when another candidate exists.
   */
  private bestAdjacentStep(
    dest: TileRef,
    escaping: boolean,
  ): TileRef | undefined {
    const candidates: TileRef[] = [];
    const out: TileRef[] = [0, 0, 0, 0, 0, 0, 0, 0];
    const count = this.mg.neighbors8(this.unit.tile(), out);
    for (let i = 0; i < count; i++) {
      const t = out[i];
      if (!this.mg.isWater(t)) continue;
      if (!escaping && !isSeaTile(this.mg, t)) continue;
      candidates.push(t);
    }
    if (candidates.length === 0) return undefined;
    const waterNeighbors = (t: TileRef): number => {
      let n = 0;
      this.mg.forEachNeighbor(t, (neighbor) => {
        if (this.mg.isWater(neighbor)) n++;
      });
      return n;
    };
    candidates.sort((a, b) => {
      const seaA = isSeaTile(this.mg, a) ? 0 : 1;
      const seaB = isSeaTile(this.mg, b) ? 0 : 1;
      if (seaA !== seaB) return seaA - seaB;
      const distA = this.mg.euclideanDistSquared(a, dest);
      const distB = this.mg.euclideanDistSquared(b, dest);
      if (distA !== distB) return distA - distB;
      return waterNeighbors(b) - waterNeighbors(a);
    });
    return candidates.find((t) => t !== this.lastTile) ?? candidates[0];
  }

  /** Patrol around the patrol tile, warship-style but in a tighter area. */
  protected patrol(moveEveryTicks = 1): void {
    if (moveEveryTicks > 1 && this.mg.ticks() % moveEveryTicks !== 0) {
      return;
    }
    const patrolTile = this.unit.warshipState().patrolTile;
    if (patrolTile === undefined || !this.mg.isValidRef(patrolTile)) return;
    // Freshly built ships spawn on the port's land tile: sail out to
    // sea first, whatever the wander RNG would pick, so a new special
    // leaves port and patrols the coast even with no enemy around.
    // (Enclosed lake water with no sea to reach just wanders its lake.)
    if (
      !isSeaTile(this.mg, this.unit.tile()) &&
      (!this.mg.isWater(this.unit.tile()) || this.hasSea(patrolTile))
    ) {
      this.wanderTile = undefined;
      this.moveToward(patrolTile);
      return;
    }
    const distSq = this.mg.euclideanDistSquared(this.unit.tile(), patrolTile);
    if (distSq > PATROL_RADIUS * PATROL_RADIUS) {
      this.wanderTile = undefined;
      this.moveToward(patrolTile);
      return;
    }
    if (this.wanderTile === undefined || this.unit.tile() === this.wanderTile) {
      // Directional back-and-forth on a fixed axis (Matheus
      // 2026-12-29), random water only as a fallback.
      const ends = patrolEndpoints(
        this.mg,
        patrolTile,
        PATROL_RADIUS,
        this.unit.id(),
        (tile) => isSeaTile(this.mg, tile) && !this.mg.isShoreline(tile),
      );
      this.wanderTile =
        ends !== undefined
          ? fartherEndpoint(this.mg, this.unit.tile(), ends)
          : this.randomWaterNear(patrolTile);
      if (this.wanderTile === undefined) return;
    }
    if (this.moveToward(this.wanderTile)) {
      this.wanderTile = undefined;
    }
  }

  private randomWaterNear(center: TileRef): TileRef | undefined {
    const component = this.mg.getWaterComponent(this.unit.tile());
    // Patrol in the sea only: no shoreline, no river channel. The later
    // passes are for enclosed lake water with no sea tile to pick; the
    // last one accepts shoreline water so a ship in a small lake (every
    // tile shoreline) still wanders instead of sitting frozen.
    for (const [seaOnly, allowShoreline] of [
      [true, false],
      [false, false],
      [false, true],
    ] as const) {
      for (let attempt = 0; attempt < 24; attempt++) {
        const x =
          this.mg.x(center) +
          this.random.nextInt(-PATROL_RADIUS, PATROL_RADIUS);
        const y =
          this.mg.y(center) +
          this.random.nextInt(-PATROL_RADIUS, PATROL_RADIUS);
        if (!this.mg.isValidCoord(x, y)) continue;
        const tile = this.mg.ref(x, y);
        if (!this.mg.isWater(tile)) continue;
        if (!allowShoreline && this.mg.isShoreline(tile)) continue;
        if (seaOnly && !isSeaTile(this.mg, tile)) continue;
        if (component !== null && !this.mg.hasWaterComponent(tile, component)) {
          continue;
        }
        return tile;
      }
    }
    return undefined;
  }

  protected cooldownReady(lastTick: number, cooldown: number): boolean {
    return this.mg.ticks() - lastTick >= cooldown;
  }

  // --- snapshot (shared state; each subclass registers its own type) ---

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
      pathfinder:
        this.pathfinder === undefined
          ? null
          : waterPathFinderState(this.pathfinder),
      buildTicksLeft: this.buildTicksLeft,
      lastShotTick: this.lastShotTick,
      torpedoes: this.torpedoes.map((t) => ({ ...t })),
      targetMotion: [...this.targetMotion.entries()].map(([id, m]) => ({
        id,
        ...m,
      })),
      salvoRemaining: this.salvoRemaining,
      salvoNextTick: this.salvoNextTick,
      lastGunTick: this.lastGunTick,
      lastClearTick: this.lastClearTick,
      lastAaTick: this.lastAaTick,
      lastBlockadeCaptureTick: this.lastBlockadeCaptureTick,
      gateAttempts: [...this.gateAttempts.entries()].map(([smallID, tick]) => ({
        smallID,
        tick,
      })),
      wanderTile: this.wanderTile,
      lastTile: this.lastTile,
    };
  }

  protected restoreState(s: SpecialNavalState, r: SnapshotReader): void {
    this.input =
      "unit" in s.input
        ? r.unit(s.input.unit)
        : { owner: r.player(s.input.owner), patrolTile: s.input.patrolTile };
    if (s.initialized) this.mg = r.game;
    if (s.random !== null) this.random = r.random(s.random);
    if (s.unit !== null) this.unit = r.unit(s.unit);
    if (s.pathfinder !== null) {
      this.pathfinder = restoreWaterPathFinder(r.game, s.pathfinder);
    }
    this.buildTicksLeft = s.buildTicksLeft;
    this.lastShotTick = s.lastShotTick;
    this.torpedoes = (s.torpedoes ?? []).map((t) => ({ ...t }));
    this.targetMotion = new Map(
      (s.targetMotion ?? []).map(({ id, x, y, tick }) => [id, { x, y, tick }]),
    );
    this.salvoRemaining = s.salvoRemaining ?? 0;
    this.salvoNextTick = s.salvoNextTick ?? 0;
    this.lastGunTick = s.lastGunTick;
    this.lastClearTick = s.lastClearTick;
    this.lastAaTick = s.lastAaTick ?? -10_000;
    this.lastBlockadeCaptureTick = s.lastBlockadeCaptureTick ?? -10_000;
    this.gateAttempts = new Map(
      s.gateAttempts.map(({ smallID, tick }) => [smallID, tick]),
    );
    this.wanderTile = s.wanderTile;
    this.lastTile = s.lastTile;
    this.escapePath = undefined;
    this.resolvedDest = undefined;
  }

  abstract snapshot(w: SnapshotWriter): ExecRecord;
}

const SpecialNavalStateSchema = z.object({
  input: z.union([
    z.object({ unit: zRef() }),
    z.object({ owner: zPlayerRef(), patrolTile: zTile() }),
  ]),
  initialized: z.boolean(),
  random: zRandom().nullable(),
  unit: zRef().nullable(),
  pathfinder: WaterPathFinderSchema.nullable(),
  buildTicksLeft: zInt(),
  lastShotTick: zInt(),
  // Optional so snapshots from before torpedo flight (slice B) restore.
  torpedoes: z
    .array(
      z.object({
        targetId: zInt(),
        x: z.number(),
        y: z.number(),
        fuelLeft: z.number(),
        damage: zInt(),
      }),
    )
    .optional(),
  targetMotion: z
    .array(z.object({ id: zInt(), x: z.number(), y: z.number(), tick: zInt() }))
    .optional(),
  // Optional so snapshots from before the staggered salvo restore.
  salvoRemaining: zInt().optional(),
  salvoNextTick: zInt().optional(),
  lastGunTick: zInt(),
  lastClearTick: zInt(),
  // Optional so snapshots from before limited AA restore.
  lastAaTick: zInt().optional(),
  lastBlockadeCaptureTick: zInt().optional(),
  gateAttempts: z.array(z.object({ smallID: zInt(), tick: zInt() })),
  wanderTile: zTile().optional(),
  // Optional so snapshots from before the sea-navigation fix restore.
  lastTile: zTile().optional(),
});
type SpecialNavalState = z.infer<typeof SpecialNavalStateSchema>;

/** Stealth torpedo boat. See the counter-cycle note at the top. */
export class SubmarineExecution extends SpecialNavalExecution {
  constructor(input: (UnitParams<UnitType.Submarine> & OwnerComp) | Unit) {
    super(UnitType.Submarine, input);
  }

  protected refreshState(): void {
    this.unit.updateWarshipState({
      // Bar shows torpedoes remaining while a salvo is launching,
      // the full salvo size otherwise (30/12).
      torpedoesPerSalvo:
        this.salvoRemaining > 0
          ? this.salvoRemaining
          : this.mg
              .config()
              .submarineTorpedoesPerSalvo(navalLevelOf(this.unit)),
    });
  }

  protected tickUnit(): void {
    // Stealth rule (rodada 28/12): a submarine NEVER fires on its
    // own. Without an explicit attack order from its owner (human
    // click, or a nation bot's AI decision setting the same order)
    // it only patrols — an enemy sailing past in torpedo range, in
    // peace or in war, is not shot at and no war is declared by a
    // reflex torpedo.
    // Order gone (target sunk / owner cancelled): the rest of the
    // salvo is cancelled; cooldown runs from the last torpedo.
    if (this.salvoRemaining > 0) {
      this.salvoRemaining = 0;
      this.markWeaponFired(
        Math.max(
          0,
          this.lastShotTick +
            this.mg.config().submarineTorpedoCooldown() -
            this.mg.ticks(),
        ),
      );
      this.refreshState();
    }
    this.unit.setTargetUnit(undefined);
    this.patrol();
  }

  protected orderedWeaponRange(): number {
    return this.mg.config().submarineTorpedoRange();
  }

  protected fireOrdered(target: Unit): void {
    const config = this.mg.config();
    // Salvo in progress (30/12): launch the next torpedo when its
    // interval comes, no full cooldown between torpedoes. The
    // owner may redirect the remaining torpedoes by ordering a
    // new target; out of range the salvo pauses (pursuit) and
    // resumes in range.
    if (this.salvoRemaining > 0) {
      if (this.mg.ticks() < this.salvoNextTick) return;
      if (!this.gateAllows(target.owner())) return;
      // Fuel fire control: hold the torpedo (salvo kept) while the
      // target flees beyond intercept reach; the ordered pursuit
      // keeps closing meanwhile.
      if (!this.torpedoFuelAllows(target, config.submarineTorpedoRange())) {
        return;
      }
      this.fireSalvoTorpedo(target);
      return;
    }
    if (
      this.cooldownReady(
        this.lastShotTick,
        config.submarineTorpedoCooldown(),
      ) &&
      this.gateAllows(target.owner()) &&
      this.torpedoFuelAllows(target, config.submarineTorpedoRange())
    ) {
      this.salvoRemaining = config.submarineTorpedoesPerSalvo(
        navalLevelOf(this.unit),
      );
      this.fireSalvoTorpedo(target);
    }
  }

  /** One torpedo of the salvo: reveal, damage, schedule the next.
   *  The 12s cooldown starts only after the last torpedo. */
  private fireSalvoTorpedo(target: Unit): void {
    const config = this.mg.config();
    this.lastShotTick = this.mg.ticks();
    this.salvoRemaining--;
    // Attacking breaks stealth: enemies see the submarine for
    // the reveal window (an enemy destroyer can then hunt it with
    // sonar + torpedo; shells/planes still cannot hurt it).
    this.reveal();
    this.launchTorpedo(
      target,
      config.submarineTorpedoDamage(),
      config.submarineTorpedoRange(),
    );
    if (this.salvoRemaining > 0) {
      this.salvoNextTick =
        this.mg.ticks() + config.submarineSalvoIntervalTicks();
      this.markWeaponFired(config.submarineSalvoIntervalTicks());
    } else {
      this.markWeaponFired(config.submarineTorpedoCooldown());
    }
    this.refreshState();
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return SubmarineExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: SpecialNavalState, r: SnapshotReader): void {
    // Prototype-shell restore skips the constructor, so the readonly
    // unitType parameter property must be refilled here.
    (this as unknown as { unitType: SpecialType }).unitType =
      UnitType.Submarine;
    this.restoreState(s, r);
  }
}

export const SubmarineExecutionSnapshot = execSnapshotType({
  name: "Submarine",
  version: 1,
  schema: SpecialNavalStateSchema,
  cls: () => SubmarineExecution,
});

/** Sonar escort: hunts submarines, sweeps mines, weak vs surface ships. */
/** Deterministic [0,1) roll for destroyer AA atom interception. */
export function aaInterceptRoll(
  unitId: number,
  targetId: number,
  tick: number,
): number {
  let h =
    (Math.imul(unitId + 1, 2654435761) ^
      Math.imul(targetId + 1, 40503) ^
      Math.imul(tick + 1, 2246822519)) >>>
    0;
  h ^= h >>> 15;
  h = Math.imul(h, 2246822519) >>> 0;
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

export class DestroyerExecution extends SpecialNavalExecution {
  constructor(input: (UnitParams<UnitType.Destroyer> & OwnerComp) | Unit) {
    super(UnitType.Destroyer, input);
  }

  /**
   * AA magazine + mine-plant display state. Capacity scales with
   * naval level; levelling up does not instantly refill (the reload
   * clock fills the bigger magazine), levelling down clamps. One
   * shell reloads every destroyerAaReloadTicks, anywhere at sea.
   */
  protected refreshState(): void {
    const config = this.mg.config();
    const state = this.unit.warshipState();
    const capacity = config.destroyerAaCapacity(navalLevelOf(this.unit));
    let ammo = state.aaAmmo ?? capacity;
    let nextReload = state.aaNextReloadTick;
    if (ammo > capacity) ammo = capacity;
    if (ammo < capacity && nextReload === undefined) {
      nextReload = this.mg.ticks() + config.destroyerAaReloadTicks();
    }
    while (
      ammo < capacity &&
      nextReload !== undefined &&
      this.mg.ticks() >= nextReload
    ) {
      ammo++;
      nextReload =
        ammo < capacity
          ? nextReload + config.destroyerAaReloadTicks()
          : undefined;
    }
    if (ammo >= capacity) nextReload = undefined;
    this.unit.updateWarshipState({
      aaAmmo: ammo,
      aaAmmoMax: capacity,
      aaNextReloadTick: nextReload,
      minePlantCost: Number(
        this.mg.unitInfo(UnitType.NavalMine).cost(this.mg, this.unit.owner()),
      ),
      minePlantReadyTick: state.minePlantReadyTick ?? 0,
    });
  }

  /**
   * Anti-aircraft fire (rodada 29/12): carrier planes and the
   * AtomBomb ONLY, inside the short AA reach (40, well under a
   * SAM's 70+). HydrogenBomb, MIRV and MIRV warheads are never AA
   * targets (the SAM launcher keeps those); an atom bomb in reach
   * is shot down by one shell, spending magazine like a plane hit.
   * Intercepting an inbound atom bomb is defensive, like a SAM
   * launch, so it does not pass the diplomacy gate (findTarget
   * already excludes friendly/shielded owners); shooting a plane
   * still does. With an empty magazine both pass unanswered.
   * Returns true when a target is in AA range (fired or not), so
   * the destroyer holds its AA station instead of wandering off.
   */
  private tickAntiAir(): boolean {
    const config = this.mg.config();
    // Atom bomb first: it is the urgent, one-shell interception.
    // Searched directly (not via findTarget) so a birth-shielded or
    // spawn-immune launcher's bomb is still intercepted, exactly as
    // a SAM would; only friendly bombs are spared.
    const owner = this.unit.owner();
    let target: Unit | undefined;
    let bestDist = Infinity;
    const anchored = this.unit.warshipState().defensiveLineAnchor !== undefined;
    for (const { unit, distSquared } of this.mg.nearbyUnits(
      this.unit.tile(),
      config.destroyerAaRange(),
      anchored
        ? [UnitType.AtomBomb, UnitType.HydrogenBomb]
        : [UnitType.AtomBomb],
    )) {
      if (
        !unit.isActive() ||
        unit.owner() === owner ||
        owner.isFriendly(unit.owner(), true)
      ) {
        continue;
      }
      if (distSquared < bestDist) {
        bestDist = distSquared;
        target = unit;
      }
    }
    target ??= this.findTarget(
      [UnitType.CarrierPlane, UnitType.Fighter, UnitType.Bomber],
      config.destroyerAaRange(),
    );
    if (target === undefined) return false;
    const ammo = this.unit.warshipState().aaAmmo ?? 0;
    const gateOk =
      target.type() === UnitType.AtomBomb ||
      target.type() === UnitType.HydrogenBomb ||
      this.gateAllows(target.owner());
    if (
      ammo > 0 &&
      this.cooldownReady(this.lastAaTick, config.destroyerAaCooldown()) &&
      gateOk
    ) {
      this.lastAaTick = this.mg.ticks();
      this.markWeaponFired(config.destroyerAaCooldown());
      const remaining = ammo - 1;
      this.unit.updateWarshipState({
        aaAmmo: remaining,
        aaNextReloadTick:
          this.unit.warshipState().aaNextReloadTick ??
          this.mg.ticks() + config.destroyerAaReloadTicks(),
      });
      // AtomBomb interception is a coin flip per shell (50%,
      // Matheus 2026-12-29) — the SAM stays the reliable killer,
      // a destroyer line leaks. Deterministic hash roll (unit,
      // target, tick) so multiplayer clients agree; the shell is
      // spent hit or miss. Aircraft AA damage is unchanged.
      if (
        (target.type() !== UnitType.AtomBomb &&
          target.type() !== UnitType.HydrogenBomb) ||
        aaInterceptRoll(this.unit.id(), target.id(), this.mg.ticks()) <
          this.aaMissileChance(target.type())
      ) {
        this.damage(target, this.defensiveDamage(config.destroyerAaDamage()));
      }
    }
    return true;
  }

  /**
   * Mine-plant order (plant_mine intent / bot decision): sail to
   * the ordered water, then plant within navalMinePlantRange of
   * the destroyer, paying the NavalMine cost curve, at most one
   * mine per navalMinePlantCooldown. Insufficient gold cancels
   * the order (the client button shows the cost up front).
   * Returns true when the order consumed the tick.
   */
  private tickPlantOrder(): boolean {
    const ordered = this.unit.warshipState().orderedPlantTile;
    if (ordered === undefined) return false;
    const config = this.mg.config();
    // Mines only go in the sea: an order clicked up a river plants at
    // the nearest sea tile instead of parking the destroyer at the
    // mouth with an order that can never complete (29/12).
    const waterTile = this.mg.isWater(ordered)
      ? ordered
      : this.nearestWaterTo(ordered);
    const plantTile =
      waterTile !== undefined && !isSeaTile(this.mg, waterTile)
        ? nearestSeaTile(this.mg, waterTile)
        : waterTile;
    if (plantTile === undefined) {
      this.unit.updateWarshipState({ orderedPlantTile: undefined });
      return false;
    }
    const range = config.navalMinePlantRange();
    if (
      this.mg.euclideanDistSquared(this.unit.tile(), plantTile) >
      range * range
    ) {
      this.moveToward(plantTile);
      return true;
    }
    const readyTick = this.unit.warshipState().minePlantReadyTick ?? 0;
    if (this.mg.ticks() < readyTick) {
      // On station, waiting out the plant cooldown.
      return true;
    }
    const cost = this.mg
      .unitInfo(UnitType.NavalMine)
      .cost(this.mg, this.unit.owner());
    if (this.unit.owner().gold() < cost) {
      this.unit.updateWarshipState({ orderedPlantTile: undefined });
      return false;
    }
    // buildUnit charges the mine cost; the mine inherits the
    // destroyer's home port and naval level.
    const mine = this.unit.owner().buildUnit(UnitType.NavalMine, plantTile, {
      patrolTile: plantTile,
    });
    mine.updateWarshipState({
      homePortId: this.unit.warshipState().homePortId,
      navalLevel: navalLevelOf(this.unit),
      // Settling window (29/12d): armed at once, sweepable only
      // after navalMineSettleTicks, so destroyers already nearby
      // cannot erase the plant before it threatens anyone.
      mineSweepableTick: this.mg.ticks() + config.navalMineSettleTicks(),
    });
    this.mg.addExecution(new NavalMineExecution(mine));
    this.unit.updateWarshipState({
      orderedPlantTile: undefined,
      minePlantReadyTick: this.mg.ticks() + config.navalMinePlantCooldown(),
    });
    this.refreshState();
    return true;
  }

  /**
   * Fire the torpedo if off cooldown and the diplomacy gate allows
   * (29/12g: any ship is a valid torpedo target, not only a
   * submarine). Returns true when it fired.
   */
  private fireTorpedo(target: Unit): boolean {
    const config = this.mg.config();
    if (
      !this.cooldownReady(
        this.lastShotTick,
        config.destroyerTorpedoCooldown(),
      ) ||
      !this.gateAllows(target.owner()) ||
      // Fuel fire control: held, not wasted, vs a fleeing hull
      // beyond intercept reach (the cannon still fires).
      !this.torpedoFuelAllows(target, config.destroyerTorpedoRange())
    ) {
      return false;
    }
    this.lastShotTick = this.mg.ticks();
    this.markWeaponFired(config.destroyerTorpedoCooldown());
    this.launchTorpedo(
      target,
      this.defensiveDamage(config.destroyerTorpedoDamage()),
      config.destroyerTorpedoRange(),
    );
    return true;
  }

  /**
   * Covering the repair retreat (pack 30/12): AA plus torpedo /
   * fast cannon at military ships in an active war — the same
   * automatic rules as patrol, without leaving the retreat leg.
   * A submarine/carrier holds fire while retreating (stealth /
   * no direct weapon).
   */
  protected override defensiveFireWhileRetreating(): void {
    const config = this.mg.config();
    this.tickAntiAir();
    const target = this.findTarget(
      [
        UnitType.AircraftCarrier,
        UnitType.Warship,
        UnitType.Destroyer,
        UnitType.TransportShip,
      ],
      config.destroyerTorpedoRange(),
      (candidate) =>
        !config.strongDiplomacy() ||
        candidate.owner().type() === PlayerType.Bot ||
        this.mg.isWarActive(this.unit.owner(), candidate.owner()),
    );
    if (target !== undefined) this.fireTorpedo(target);
    const surface = this.findTarget(
      [
        UnitType.TransportShip,
        UnitType.Warship,
        UnitType.Destroyer,
        UnitType.AircraftCarrier,
      ],
      config.destroyerGunRange(),
    );
    if (
      surface !== undefined &&
      this.cooldownReady(this.lastGunTick, config.destroyerGunCooldown()) &&
      this.gateAllows(surface.owner())
    ) {
      this.lastGunTick = this.mg.ticks();
      this.damage(surface, config.destroyerGunDamage());
    }
  }

  /** Anchored line-mates within coordination range (incl. self=0). */
  private lineMates(): number {
    if (this.unit.warshipState().defensiveLineAnchor === undefined) return 0;
    return this.unit
      .owner()
      .units(UnitType.Destroyer)
      .filter(
        (d) =>
          d !== this.unit &&
          d.isActive() &&
          d.warshipState().defensiveLineAnchor !== undefined &&
          this.mg.euclideanDistSquared(d.tile(), this.unit.tile()) <= 120 * 120,
      ).length;
  }

  /**
   * Missile AA chance per shell (Matheus 2026-12-29), SAM stays
   * the reliable reference (~100% in radius):
   * - AtomBomb free-sailing: 50%
   * - AtomBomb anchored in line: 65% +5%/line-mate, cap 85%
   * - HydrogenBomb anchored in line ONLY: 35% +5%/mate, cap 60%
   * - HydrogenBomb free-sailing / MIRV always: never targeted.
   */
  private aaMissileChance(type: UnitType): number {
    const config = this.mg.config();
    if (this.unit.warshipState().defensiveLineAnchor === undefined) {
      return config.destroyerAaAtomInterceptChance();
    }
    if (type === UnitType.HydrogenBomb) {
      return Math.min(
        0.6,
        config.destroyerLineAaHydraInterceptChance() + 0.05 * this.lineMates(),
      );
    }
    return Math.min(0.85, 0.65 + 0.05 * this.lineMates());
  }

  /** +25% defensive damage while anchored (coordinated fire). */
  private defensiveDamage(points: number): number {
    return this.unit.warshipState().defensiveLineAnchor === undefined
      ? points
      : Math.round(points * 1.25);
  }

  protected tickUnit(): void {
    const config = this.mg.config();
    const sonar = config.destroyerSonarRange();
    // Defensive line (Matheus 2026-12-29, refined): the destroyer
    // NEVER leaves its station — no patrol wander, no chase, no
    // merchant hunting (that is the warship's job). It reacts in
    // place only when something tries to cross the line: AA,
    // torpedo and gun from the anchor, with coordinated-defence
    // bonuses (aaAtomChance/defensiveDamage). Trade-off: a
    // stationary target that attacks nothing beyond reaction.
    const anchor = this.unit.warshipState().defensiveLineAnchor;
    if (anchor !== undefined) {
      this.unit.updateWarshipState({ patrolTile: anchor });
      if (this.unit.tile() !== anchor) {
        this.moveToward(anchor);
        return;
      }
      this.tickAntiAir();
      const torpRange = config.destroyerTorpedoRange();
      // Naval blockade (Matheus 29/12j): an enemy trade ship that
      // crosses the line is CAPTURED by the line owner — real
      // blockade. Same piracy payout as a warship capture: the
      // ship sails to the captor's port and only then pays.
      // Allies/teammates and treaty partners pass free; a neutral
      // in peacetime is never captured without war (strong
      // diplomacy). One capture per destroyer per 20s, so a line
      // is a blockade, not an infinite money machine.
      if (this.cooldownReady(this.lastBlockadeCaptureTick, 200)) {
        const merchant = this.findTarget(
          [UnitType.TradeShip],
          config.destroyerBlockadeRadius(),
          (c) => {
            const owner = this.unit.owner();
            return (
              !owner.isFriendly(c.owner()) &&
              this.mg.treatyState(owner, c.owner()) === null &&
              (!config.strongDiplomacy() ||
                c.owner().type() === PlayerType.Bot ||
                this.mg.isWarActive(owner, c.owner()))
            );
          },
        );
        if (merchant !== undefined) {
          this.lastBlockadeCaptureTick = this.mg.ticks();
          this.unit.setTargetUnit(merchant);
          this.unit.updateWarshipState({ isInCombat: true });
          this.unit.owner().captureUnit(merchant);
          this.unit.recordTradeCapture();
        }
      }
      const intruder = this.findTarget(
        [
          UnitType.Submarine,
          UnitType.AircraftCarrier,
          UnitType.Warship,
          UnitType.Destroyer,
          UnitType.TransportShip,
        ],
        torpRange,
        (candidate) =>
          candidate.type() === UnitType.Submarine ||
          !config.strongDiplomacy() ||
          candidate.owner().type() === PlayerType.Bot ||
          this.mg.isWarActive(this.unit.owner(), candidate.owner()),
      );
      if (intruder !== undefined) {
        this.fireTorpedo(intruder);
      }
      const surface = this.findTarget(
        [
          UnitType.TransportShip,
          UnitType.Warship,
          UnitType.Destroyer,
          UnitType.AircraftCarrier,
        ],
        config.destroyerGunRange(),
      );
      if (
        surface !== undefined &&
        this.cooldownReady(this.lastGunTick, config.destroyerGunCooldown()) &&
        this.gateAllows(surface.owner())
      ) {
        this.lastGunTick = this.mg.ticks();
        this.markWeaponFired(config.destroyerGunCooldown());
        this.damage(surface, this.defensiveDamage(config.destroyerGunDamage()));
      }
      return; // Hold station. No patrol, no pursuit.
    }

    // 0) AA against carrier planes (automatic; limited magazine).
    if (this.tickAntiAir()) {
      this.patrol();
      return;
    }

    // 1) Detected submarine inside sonar range: close and torpedo.
    const sub = this.findTarget([UnitType.Submarine], sonar);
    if (sub !== undefined) {
      const distSq = this.mg.euclideanDistSquared(this.unit.tile(), sub.tile());
      const torpRange = config.destroyerTorpedoRange();
      if (distSq <= torpRange * torpRange) {
        this.fireTorpedo(sub);
      } else {
        this.unit.setTargetUnit(sub);
        this.moveToward(sub.tile());
        // Same pursuit headway as ordered hunts (29/12f): a fleeing
        // submarine at equal speed would otherwise never be caught.
        if (this.mg.ticks() % 2 === 0) this.moveToward(sub.tile());
      }
      return;
    }

    // 2) Detected mine inside mine-detect range: close and sweep it.
    // Clearing a mine is not an attack on its owner (no diplomacy
    // gate): the mine is a hazard in the water, like a warship
    // capturing trade. Rodada 29/12d: auto-sweep starts at 40 (not
    // the 95 sonar), clears from 25, one mine per 10s, and a mine
    // still settling after planting is not sweepable yet — the
    // destroyer remains the counter, but it works exposed and a
    // planted field is a real threat meanwhile.
    const mine = this.findTarget(
      [UnitType.NavalMine],
      config.destroyerMineDetectRange(),
      (candidate) =>
        this.mg.ticks() >= (candidate.warshipState().mineSweepableTick ?? 0),
    );
    if (mine !== undefined) {
      const distSq = this.mg.euclideanDistSquared(
        this.unit.tile(),
        mine.tile(),
      );
      const clearRange = config.destroyerMineClearRange();
      if (distSq <= clearRange * clearRange) {
        if (
          this.cooldownReady(
            this.lastClearTick,
            config.destroyerMineClearCooldown(),
          )
        ) {
          this.lastClearTick = this.mg.ticks();
          this.markWeaponFired(config.destroyerMineClearCooldown());
          this.unit.setTargetUnit(mine);
          this.unit.updateWarshipState({ isInCombat: true });
          // A swept mine is revealed as it is cleared.
          mine.updateWarshipState({
            revealedUntilTick: this.mg.ticks() + config.stealthRevealTicks(),
          });
          mine.delete(true, this.unit.owner());
        }
      } else {
        this.unit.setTargetUnit(mine);
        this.moveToward(mine.tile());
      }
      return;
    }

    // 3) Mine-plant order: sail to the ordered water and plant.
    if (this.tickPlantOrder()) {
      return;
    }

    // 4) Torpedo vs military ships (29/12g): automatic only in an
    // active war (or tribe/classic rules), carrier first, inside
    // torpedo range; never wasted on a trade ship on its own, but a
    // transport ship IS a valid automatic target in war (Matheus
    // 29/12h: every offensive unit may destroy transports; only
    // camouflaged units wait for an order). Bots get this for free:
    // same execution, same rules as the player.
    const torpTarget = this.findTarget(
      [
        UnitType.AircraftCarrier,
        UnitType.Warship,
        UnitType.Destroyer,
        UnitType.TransportShip,
      ],
      config.destroyerTorpedoRange(),
      (candidate) =>
        !config.strongDiplomacy() ||
        candidate.owner().type() === PlayerType.Bot ||
        this.mg.isWarActive(this.unit.owner(), candidate.owner()),
    );
    const torpedoFired =
      torpTarget !== undefined && this.fireTorpedo(torpTarget);

    // 5) Normal fast cannon (pack 30/12, item 2), firing alongside
    // the torpedo. Planes are
    // the AA magazine's job, never the surface gun's.
    const surface = this.findTarget(
      [
        UnitType.TransportShip,
        UnitType.Warship,
        UnitType.Destroyer,
        UnitType.AircraftCarrier,
      ],
      config.destroyerGunRange(),
    );
    if (
      surface !== undefined &&
      this.cooldownReady(this.lastGunTick, config.destroyerGunCooldown()) &&
      this.gateAllows(surface.owner())
    ) {
      this.lastGunTick = this.mg.ticks();
      this.markWeaponFired(config.destroyerGunCooldown());
      this.damage(surface, config.destroyerGunDamage());
    }

    // 6) Close to torpedo range (rodada 29/12j, Matheus:
    // "destroyers estão tomando pau de navio normal"). A warship
    // shells from 130 tiles; the destroyer torpedoes at 75
    // (29/12n) and guns at 90, and it used to just patrol-wander
    // while being shelled for free. In an active war it now
    // closes on a military ship inside torpedo range + 50 tiles
    // (1.5x pursuit headway, same
    // as an ordered hunt) instead of wandering. Peacetime and
    // trade ships never trigger the chase; the defensive-line
    // branch above still never leaves its anchor.
    // Also close when the torpedo was held by fuel fire control
    // (fleeing hull at the range limit) or is reloading: stopping
    // at the limit would never bring the intercept inside fuel.
    if (!torpedoFired) {
      const closing = this.findTarget(
        [
          UnitType.AircraftCarrier,
          UnitType.Warship,
          UnitType.Destroyer,
          UnitType.TransportShip,
        ],
        config.destroyerTorpedoRange() + 50,
        (candidate) =>
          !config.strongDiplomacy() ||
          candidate.owner().type() === PlayerType.Bot ||
          this.mg.isWarActive(this.unit.owner(), candidate.owner()),
      );
      if (
        closing !== undefined &&
        // Already well inside torpedo range: hold position and
        // let the reload finish instead of ramming the target.
        this.mg.euclideanDistSquared(this.unit.tile(), closing.tile()) >
          (config.destroyerTorpedoRange() * 0.8) ** 2
      ) {
        this.unit.setTargetUnit(closing);
        this.moveToward(closing.tile());
        if (this.mg.ticks() % 2 === 0) this.moveToward(closing.tile());
        return;
      }
    }
    this.patrol();
  }

  protected orderedWeaponRange(target: Unit): number {
    const config = this.mg.config();
    if (
      target.type() === UnitType.Submarine ||
      target.type() === UnitType.Warship ||
      target.type() === UnitType.AircraftCarrier ||
      target.type() === UnitType.Destroyer ||
      target.type() === UnitType.TradeShip ||
      target.type() === UnitType.TransportShip
    ) {
      // Ordered torpedo vs any ship (29/12g): close to torpedo
      // range (the 1.5x pursuit headway applies to destroyers).
      return config.destroyerTorpedoRange();
    }
    if (target.type() === UnitType.NavalMine) {
      return config.destroyerMineClearRange();
    }
    if (
      target.type() === UnitType.CarrierPlane ||
      target.type() === UnitType.AtomBomb ||
      target.type() === UnitType.HydrogenBomb ||
      target.type() === UnitType.MIRV ||
      target.type() === UnitType.MIRVWarhead
    ) {
      // Air/missile targets are the AA magazine's job at AA range,
      // never the 90-tile surface gun's.
      return config.destroyerAaRange();
    }
    return config.destroyerGunRange();
  }

  protected fireOrdered(target: Unit): void {
    const config = this.mg.config();
    if (
      target.type() === UnitType.CarrierPlane ||
      target.type() === UnitType.AtomBomb ||
      (target.type() === UnitType.HydrogenBomb &&
        this.unit.warshipState().defensiveLineAnchor !== undefined)
    ) {
      // Ordered AA still spends the limited magazine; hydra only
      // from a defensive-line station (2026-12-29).
      this.tickAntiAir();
      return;
    }
    if (
      target.type() === UnitType.HydrogenBomb ||
      target.type() === UnitType.MIRV ||
      target.type() === UnitType.MIRVWarhead
    ) {
      // Free-sailing hydra / MIRV: never AA targets, SAMs keep those.
      this.unit.updateWarshipState({
        orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
      });
      return;
    }
    if (target.type() === UnitType.NavalMine) {
      // Still settling (29/12d): hold station in clear range,
      // exposed, until the mine can be swept.
      if (this.mg.ticks() < (target.warshipState().mineSweepableTick ?? 0)) {
        return;
      }
      if (
        this.cooldownReady(
          this.lastClearTick,
          config.destroyerMineClearCooldown(),
        )
      ) {
        this.lastClearTick = this.mg.ticks();
        this.markWeaponFired(config.destroyerMineClearCooldown());
        this.unit.updateWarshipState({ isInCombat: true });
        target.updateWarshipState({
          revealedUntilTick: this.mg.ticks() + config.stealthRevealTicks(),
        });
        target.delete(true, this.unit.owner());
      }
      return;
    }
    if (
      target.type() === UnitType.Submarine ||
      target.type() === UnitType.Warship ||
      target.type() === UnitType.AircraftCarrier ||
      target.type() === UnitType.Destroyer ||
      target.type() === UnitType.TradeShip ||
      target.type() === UnitType.TransportShip
    ) {
      // Ordered torpedo vs any ship (29/12g). While it reloads, the
      // weak surface gun keeps firing at surface targets (never at
      // a submarine or a trade ship: torpedo-only there).
      if (this.fireTorpedo(target)) {
        return;
      }
      if (
        target.type() === UnitType.Submarine ||
        target.type() === UnitType.TradeShip
      ) {
        return;
      }
    }
    if (
      this.cooldownReady(this.lastGunTick, config.destroyerGunCooldown()) &&
      this.gateAllows(target.owner())
    ) {
      this.lastGunTick = this.mg.ticks();
      this.markWeaponFired(config.destroyerGunCooldown());
      this.damage(target, config.destroyerGunDamage());
    }
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return DestroyerExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: SpecialNavalState, r: SnapshotReader): void {
    // Prototype-shell restore skips the constructor, so the readonly
    // unitType parameter property must be refilled here.
    (this as unknown as { unitType: SpecialType }).unitType =
      UnitType.Destroyer;
    this.restoreState(s, r);
  }
}

export const DestroyerExecutionSnapshot = execSnapshotType({
  name: "Destroyer",
  version: 1,
  schema: SpecialNavalStateSchema,
  cls: () => DestroyerExecution,
});

/**
 * A planted mine (destroyers plant them; never built at a port).
 * Static; planting was the owner's order, detonation is by
 * proximity: explodes on the first hostile ship within the
 * trigger radius whose owner passes the diplomacy gate, revealing
 * itself as it goes off. HITKILL (rodada 29/12): whatever sets it
 * off — warship, carrier, trade/transport ship — dies in one blow.
 * Ally/teammate ships are spared. A destroyer never sets one off:
 * that is DETECTION, not damage immunity — its sonar sees the mine
 * and it sweeps it (DestroyerExecution) before ever reaching the
 * trigger radius. A submarine never sets one off either: only a
 * destroyer torpedo or another submarine can damage a submarine,
 * so the mine stays armed as it passes. Against everyone else the
 * gate applies exactly as for a torpedo: in peacetime the first
 * ship to trigger it declares war and the mine stays armed through
 * the 60s warning window; a treaty partner's ship breaks the
 * treaty (-30 reputation) and declares war without taking damage;
 * a birth-shielded player's ship never sets it off. Laying mines
 * and then signing a treaty is therefore a real risk to manage
 * (sweep your own field first).
 */
export class NavalMineExecution extends SpecialNavalExecution {
  constructor(input: (UnitParams<UnitType.NavalMine> & OwnerComp) | Unit) {
    super(UnitType.NavalMine, input);
  }

  protected tickUnit(): void {
    const config = this.mg.config();
    const owner = this.unit.owner();
    const trigger = config.navalMineTriggerRange();
    for (const { unit } of this.mg.nearbyUnits(this.unit.tile(), trigger, [
      UnitType.Warship,
      // No Destroyer: sonar detects the mine, so it never triggers
      // it (detection, not immunity — see the class note).
      // No Submarine: only a destroyer/submarine torpedo can damage
      // a submarine (rodada 29/12), so it never triggers a mine.
      UnitType.AircraftCarrier,
      UnitType.TransportShip,
      UnitType.TradeShip,
    ])) {
      if (!unit.isActive() || unit.owner() === owner) continue;
      if (owner.isFriendly(unit.owner())) continue;
      if (!this.gateAllows(unit.owner())) continue;
      // Detonating breaks stealth: the final update carries the
      // reveal window so the victim sees what hit them.
      this.reveal();
      // Hitkill: floored at the victim's remaining health so no
      // hull (veteran warship included) survives setting it off.
      unit.modifyHealth(
        -Math.max(config.navalMineDamage(), unit.health()),
        owner,
      );
      this.unit.delete(false);
      return;
    }
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return NavalMineExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: SpecialNavalState, r: SnapshotReader): void {
    // Prototype-shell restore skips the constructor, so the readonly
    // unitType parameter property must be refilled here.
    (this as unknown as { unitType: SpecialType }).unitType =
      UnitType.NavalMine;
    this.restoreState(s, r);
  }
}

export const NavalMineExecutionSnapshot = execSnapshotType({
  name: "NavalMine",
  version: 1,
  schema: SpecialNavalStateSchema,
  cls: () => NavalMineExecution,
});

/**
 * Slow capital ship projecting plane sorties. Naval level 1 = one
 * plane at a time; higher level = more planes airborne at once
 * (= level, cap 3). Each plane flies the full cycle (feedback
 * 2026-12-28: planes looked like kamikazes): launch -> fly to the
 * target -> strike -> fly BACK to the carrier (wherever it has
 * sailed to meanwhile) -> land -> its slot rearms for
 * carrierPlaneCooldown from landing before that slot can launch
 * again. Launches stagger by carrierLaunchIntervalTicks. Not
 * stealth: it launches automatically at targets in range, and on
 * attack order.
 *
 * FINITE WING (Matheus 2026-12-29): planes do NOT regenerate. The
 * carrier is built with a full wing (capacity = naval level, cap
 * 3, included in the hull price); a plane shot down, crashed with
 * nowhere to land, or lost for good drops planesInWing and stays
 * gone until a PAID replacement is built on deck
 * (build_carrier_plane, CARRIER_PLANE_COST, ready after
 * CARRIER_PLANE_BUILD_TICKS). Rearming a landed plane's weapons
 * stays free; recreating a dead plane never is. A diverted plane
 * landing from a sunk carrier joins this wing (slot permitting).
 * A carrier at 0 planes stays afloat for now — whether it should
 * be auto-destroyed is Matheus's pending decision, not implemented.
 */
export class AircraftCarrierExecution extends SpecialNavalExecution {
  constructor(
    input: (UnitParams<UnitType.AircraftCarrier> & OwnerComp) | Unit,
  ) {
    super(UnitType.AircraftCarrier, input);
  }

  /** This carrier's planes currently in the air. */
  private planesAirborne(): Unit[] {
    return this.unit
      .owner()
      .units(UnitType.CarrierPlane)
      .filter(
        (plane) =>
          plane.isActive() && plane.warshipState().carrierId === this.unit.id(),
      );
  }

  /** Rearm-ready ticks of landed/building slots still rearming. */
  private rearmingSlots(): number[] {
    return (this.unit.warshipState().planeRearmReadyTicks ?? []).filter(
      (tick) => tick > this.mg.ticks(),
    );
  }

  private maxPlanes(): number {
    return this.mg.config().carrierMaxPlanes(navalLevelOf(this.unit));
  }

  /** Planes owned now; a fresh carrier starts with a full wing. */
  private planesInWing(): number {
    return this.unit.warshipState().planesInWing ?? this.maxPlanes();
  }

  protected refreshState(): void {
    const airborne = this.planesAirborne().length;
    const rearming = this.rearmingSlots();
    const max = this.maxPlanes();
    const inWing = this.planesInWing();
    const launchReadyTick = this.unit.warshipState().weaponReadyTick ?? 0;
    // Undefined while every owned plane is airborne: the next slot
    // frees only after a landing plus its rearm. With an empty
    // wing there is no next plane at all until one is built.
    const nextPlaneReadyTick =
      airborne + rearming.length < Math.min(inWing, max)
        ? launchReadyTick
        : rearming.length > 0
          ? Math.max(launchReadyTick, Math.min(...rearming))
          : undefined;
    this.unit.updateWarshipState({
      planesAirborne: airborne,
      maxPlanes: max,
      planesInWing: inWing,
      nextPlaneReadyTick,
      planeRearmReadyTicks: rearming,
    });
  }

  private readyToLaunch(): boolean {
    if (
      this.planesAirborne().length + this.rearmingSlots().length >=
      Math.min(this.planesInWing(), this.maxPlanes())
    ) {
      return false;
    }
    const readyTick = this.unit.warshipState().weaponReadyTick ?? 0;
    return this.mg.ticks() >= readyTick;
  }

  private launch(target: Unit): void {
    const config = this.mg.config();
    this.lastShotTick = this.mg.ticks();
    // Stagger the next launch; each slot's rearm runs from its own
    // plane's landing (CarrierPlaneExecution.settle). A lost plane
    // never rearms back into existence (finite wing).
    this.markWeaponFired(config.carrierLaunchIntervalTicks());
    this.unit.setTargetUnit(target);
    this.unit.updateWarshipState({ isInCombat: true });
    const plane = this.unit
      .owner()
      .buildUnit(UnitType.CarrierPlane, this.unit.tile(), {
        targetUnit: target,
        patrolTile: target.tile(),
      });
    plane.updateWarshipState({
      state: "patrolling",
      planeState: "outbound",
      carrierId: this.unit.id(),
      patrolTile: target.tile(),
      homePortId: this.unit.warshipState().homePortId,
      navalLevel: navalLevelOf(this.unit),
    });
    this.mg.addExecution(new CarrierPlaneExecution(plane, this.unit));
    this.refreshState();
  }

  protected tickUnit(): void {
    const config = this.mg.config();
    if (this.readyToLaunch()) {
      // AtomBomb interception (Matheus 2026-12-29): a bomb passing
      // near the carrier gets a plane launched at it, defensive
      // (no diplomacy gate, like SAM/AA). ONLY AtomBomb —
      // HydrogenBomb/MIRV are intercontinental, never intercepted
      // by any fighter.
      const bomb = this.nearbyAtomBomb(config.carrierPlaneInterceptRange());
      if (bomb !== undefined) {
        this.launch(bomb);
        this.patrol(2);
        return;
      }
      const target = this.findTarget(
        [
          UnitType.Warship,
          UnitType.AircraftCarrier,
          UnitType.Destroyer,
          UnitType.TransportShip,
          // No TradeShip (29/12f): carrier planes never hunt
          // merchants on their own — sinking one pays zero gold.
          // Naval + coastal port ONLY (Matheus 29/12h): ground
          // attack is the bomber's job; carrier planes never target
          // cities or land units/structures.
          UnitType.Port,
        ],
        config.carrierPlaneRange(),
      );
      if (target !== undefined && this.gateAllows(target.owner())) {
        this.launch(target);
      }
    }
    // Carriers are slow: one tile every two ticks.
    this.patrol(2);
  }

  private nearbyAtomBomb(range: number): Unit | undefined {
    const owner = this.unit.owner();
    let best: Unit | undefined;
    let bestDist = Infinity;
    for (const { unit, distSquared } of this.mg.nearbyUnits(
      this.unit.tile(),
      range,
      [UnitType.AtomBomb],
    )) {
      if (
        !unit.isActive() ||
        unit.owner() === owner ||
        owner.isFriendly(unit.owner(), true)
      ) {
        continue;
      }
      if (distSquared < bestDist) {
        bestDist = distSquared;
        best = unit;
      }
    }
    return best;
  }

  protected orderedWeaponRange(): number {
    return this.mg.config().carrierPlaneRange();
  }

  protected fireOrdered(target: Unit): void {
    // A carrier plane can never damage a submarine (rodada 29/12:
    // only destroyer/submarine torpedoes can), so the order is
    // refused instead of launching a useless sortie. The automatic
    // target list above already excludes submarines.
    if (target.type() === UnitType.Submarine) {
      this.unit.updateWarshipState({
        orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
      });
      return;
    }
    // Naval + coastal port only (Matheus 29/12h): an order onto a
    // city/land unit/structure is refused — ground attack belongs
    // to the bomber. Client shows the reason (special_commands).
    const navalOrPort =
      target.type() === UnitType.Warship ||
      target.type() === UnitType.AircraftCarrier ||
      target.type() === UnitType.Destroyer ||
      target.type() === UnitType.TransportShip ||
      target.type() === UnitType.TradeShip ||
      target.type() === UnitType.Port;
    if (!navalOrPort) {
      this.unit.updateWarshipState({
        orderedAttackBlock: OrderedAttackBlock.InvalidTarget,
      });
      return;
    }
    if (!this.readyToLaunch() || !this.gateAllows(target.owner())) {
      return;
    }
    this.launch(target);
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return AircraftCarrierExecutionSnapshot.write(this.snapshotState(w));
  }

  restoreSnapshot(s: SpecialNavalState, r: SnapshotReader): void {
    // Prototype-shell restore skips the constructor, so the readonly
    // unitType parameter property must be refilled here.
    (this as unknown as { unitType: SpecialType }).unitType =
      UnitType.AircraftCarrier;
    this.restoreState(s, r);
  }
}

export const AircraftCarrierExecutionSnapshot = execSnapshotType({
  name: "AircraftCarrier",
  version: 1,
  schema: SpecialNavalStateSchema,
  cls: () => AircraftCarrierExecution,
});

type PlanePhase = "outbound" | "returning" | "diverting";

/**
 * One carrier plane sortie: fly to the target, strike once, fly back
 * to the carrier (tracking it if it moved) and land; the carrier then
 * rearms before any new launch. If the target dies en route the plane
 * turns back without striking. A plane shot down by AA starts the
 * carrier's rearm clock at the loss.
 *
 * Divert rule (Matheus 2026-12-29): a carrier plane NEVER
 * lands at a port ("não faz sentido"). Carrier destroyed with the
 * plane airborne: it finishes its strike, then diverts to another
 * own carrier WITH A FREE SLOT (slot reserved at once by adopting
 * that carrier; landing there starts its rearm), or to an own
 * airfield with a free slot IF within carrierPlaneRange of the
 * plane. Neither available: the plane crashes, nowhere to land.
 *
 * Client-visible state: warshipState.planeState (outbound/returning/
 * diverting), mirrored into warshipState.state (patrolling/retreating)
 * and patrolTile (current destination) so packed unit updates carry
 * it; pos/lastPos update every step for interpolation.
 */
export class CarrierPlaneExecution implements Execution {
  private mg: Game;
  private pathFinder: SteppingPathFinder<TileRef>;
  private struck = false;
  private phase: PlanePhase = "outbound";
  private active = true;
  /** Rearm clock already handed to the carrier (landing or loss). */
  private settled = false;

  constructor(
    private plane: Unit,
    private carrier: Unit,
  ) {}

  init(mg: Game, _ticks: number): void {
    this.mg = mg;
    this.pathFinder = PathFinding.Air(mg);
  }

  tick(_ticks: number): void {
    if (!this.plane.isActive()) {
      // Shot down (AA retaliation) or removed: finite wing — the
      // plane is GONE, no free respawn after a rearm clock.
      this.settle(false);
      this.active = false;
      return;
    }
    // Planes are fast: four air steps per tick, re-aiming every step
    // so a moving target/carrier is tracked, and the return leg starts
    // the same tick as the strike (no sitting on the target).
    for (let step = 0; step < 4; step++) {
      if (!this.stepOnce()) return;
    }
  }

  /** One air step. False when the sortie ended this step. */
  private stepOnce(): boolean {
    const destination = this.destination();
    if (destination === undefined) {
      // Nowhere to land (carrier gone, no carrier/airfield slot):
      // the plane crashes. Never a port (Matheus 2026-12-29).
      this.mg.displayMessage(
        "events_display.carrier_plane_lost_no_base",
        MessageType.UNIT_DESTROYED,
        this.plane.owner().id(),
        undefined,
        { unit: "unit_type.carrier_plane" },
        this.plane.id(),
      );
      this.plane.delete(false);
      this.settle(false);
      this.active = false;
      return false;
    }
    this.syncState(destination);
    if (this.plane.tile() === destination) {
      return this.arrive();
    }
    // Strike release range (29/12h, Matheus: carrier planes attacked
    // coastal cities/units dealing no damage): like the bomber,
    // release at 4 tiles instead of requiring the exact target
    // tile, which a moving coastal unit could deny forever.
    if (
      this.phase === "outbound" &&
      this.mg.euclideanDistSquared(this.plane.tile(), destination) <= 16
    ) {
      return this.arrive();
    }
    const result = this.pathFinder.next(this.plane.tile(), destination);
    if (result.status === PathStatus.COMPLETE) {
      return this.arrive();
    }
    if (result.status === PathStatus.NEXT) {
      this.plane.move(result.node);
      return true;
    }
    return true;
  }

  /** Where the plane is heading this step; may flip the phase. */
  private destination(): TileRef | undefined {
    // Airborne interception (Matheus 2026-12-29): an AtomBomb
    // passing near the plane pulls it off its sortie. ONLY
    // AtomBomb — hydra/MIRV are intercontinental.
    const current = this.plane.targetUnit();
    if (current?.type() !== UnitType.AtomBomb) {
      const bomb = this.nearbyAtomBomb(
        Math.floor(this.mg.config().carrierPlaneInterceptRange() / 2),
      );
      if (bomb !== undefined) {
        this.plane.setTargetUnit(bomb);
        this.phase = "outbound";
        this.struck = false;
        return bomb.tile();
      }
    }
    if (this.phase === "outbound") {
      // Carrier may already be gone: reserve a divert slot NOW
      // (another carrier, else an airfield in reach) even though
      // the strike finishes first. No slot yet is not fatal here:
      // one may free up before the return leg.
      this.reserveDivertSlot();
      const target = this.plane.targetUnit();
      if (
        target === undefined ||
        !target.isActive() ||
        target.owner() === this.plane.owner() ||
        this.plane.owner().isFriendly(target.owner())
      ) {
        // Nothing left to strike: turn for home.
        this.phase = "returning";
      } else {
        return target.tile();
      }
    }
    if (
      this.carrier.isActive() &&
      this.carrier.owner() === this.plane.owner()
    ) {
      this.phase = "returning";
      return this.carrier.tile();
    }
    // Carrier gone (Matheus 2026-12-29): NEVER a port.
    this.phase = "diverting";
    const field = homeAirfield(this.mg, this.plane);
    if (field !== undefined) {
      return field.tile();
    }
    if (this.reserveDivertSlot()) {
      const reserved = homeAirfield(this.mg, this.plane);
      if (reserved !== undefined) return reserved.tile();
      this.phase = "returning";
      return this.carrier.tile();
    }
    return undefined; // Nowhere to land: crash (stepOnce).
  }

  private nearbyAtomBomb(range: number): Unit | undefined {
    const owner = this.plane.owner();
    let best: Unit | undefined;
    let bestDist = Infinity;
    for (const { unit, distSquared } of this.mg.nearbyUnits(
      this.plane.tile(),
      range,
      [UnitType.AtomBomb],
    )) {
      if (
        !unit.isActive() ||
        unit.owner() === owner ||
        owner.isFriendly(unit.owner(), true)
      ) {
        continue;
      }
      if (distSquared < bestDist) {
        bestDist = distSquared;
        best = unit;
      }
    }
    return best;
  }

  /**
   * Reserve a landing slot after the carrier fell: another own
   * carrier with a free wing slot first (adopted at once —
   * carrierId counts against its capacity, landing starts its
   * rearm), else an own airfield with a free slot within
   * carrierPlaneRange (homeAirfieldId holds the slot during the
   * divert flight). True when the plane has somewhere to land.
   */
  private reserveDivertSlot(): boolean {
    if (
      this.carrier.isActive() &&
      this.carrier.owner() === this.plane.owner()
    ) {
      return true;
    }
    if (homeAirfield(this.mg, this.plane) !== undefined) {
      return true;
    }
    const carrier = this.nearestCarrierWithSlot();
    if (carrier !== undefined) {
      this.carrier = carrier;
      // The plane joins that wing NOW (finite wing): counting it
      // at adoption reserves the slot against other diverting
      // planes; if it is lost en route, settle(false) drops it.
      const max = this.mg.config().carrierMaxPlanes(navalLevelOf(carrier));
      carrier.updateWarshipState({
        planesInWing: (carrier.warshipState().planesInWing ?? max) + 1,
        maxPlanes: max,
      });
      this.plane.updateWarshipState({
        carrierId: carrier.id(),
        homeAirfieldId: undefined,
        homePortId: carrier.warshipState().homePortId,
        navalLevel: navalLevelOf(carrier),
      });
      return true;
    }
    const field = nearestAirfieldWithSlot(
      this.mg,
      this.plane,
      this.mg.config().carrierPlaneRange(),
    );
    if (field !== undefined) {
      this.plane.updateWarshipState({ homeAirfieldId: field.id() });
      return true;
    }
    return false;
  }

  /**
   * Nearest own carrier with a free wing slot: finite wing, so a
   * slot is free only when planes owned < capacity (a full wing
   * with a plane airborne cannot take a diverted plane).
   */
  private nearestCarrierWithSlot(): Unit | undefined {
    let best: Unit | undefined;
    let bestDist = Infinity;
    for (const carrier of this.plane.owner().units(UnitType.AircraftCarrier)) {
      if (!carrier.isActive() || carrier.isUnderConstruction()) continue;
      const max = this.mg.config().carrierMaxPlanes(navalLevelOf(carrier));
      const inWing = carrier.warshipState().planesInWing ?? max;
      if (inWing >= max) continue;
      const d = this.mg.euclideanDistSquared(this.plane.tile(), carrier.tile());
      if (d < bestDist) {
        bestDist = d;
        best = carrier;
      }
    }
    return best;
  }

  /** Arrival at the destination. False when the sortie ended. */
  private arrive(): boolean {
    if (this.phase === "outbound") {
      const target = this.plane.targetUnit();
      this.phase = "returning";
      if (target !== undefined && target.isActive() && !this.struck) {
        this.struck = true;
        // AtomBomb interception: one pass downs it (defensive,
        // no diplomacy gate). Hydra/MIRV/warheads never.
        if (target.type() === UnitType.AtomBomb) {
          target.modifyHealth(
            -Math.max(1000, target.health()),
            this.plane.owner(),
          );
        } else if (
          // Submarine immunity (rodada 29/12): a plane strike never
          // damages a submarine, however the target was assigned.
          target.type() !== UnitType.Submarine &&
          target.type() !== UnitType.HydrogenBomb &&
          target.type() !== UnitType.MIRV &&
          target.type() !== UnitType.MIRVWarhead
        ) {
          const base = this.mg
            .config()
            .carrierPlaneDamage(navalLevelOf(this.plane));
          // Class multiplier (Matheus 29/12h): normal ships take
          // 1.5x, special units 0.75x (their AA already counts),
          // port structure damage handled below at 3x base.
          const points = Math.round(
            base *
              (target.type() === UnitType.Destroyer ||
              target.type() === UnitType.AircraftCarrier
                ? 0.75
                : 1.5),
          );
          if (Structures.has(target.type())) {
            // Structure points: a level is 1000 points, so a raw
            // 300-460 strike was invisible (no level drop, no bar).
            // Air strikes count triple vs structures: two carrier
            // strikes drop a level, damage visibly accumulates.
            target.damageStructure(base * 3, this.plane.owner());
          } else {
            target.modifyHealth(-points, this.plane.owner());
          }
        }
      }
      // Turn for home immediately; remaining steps this tick fly back.
      return true;
    }
    // Landed (carrier, adopted carrier, or divert airfield): over.
    // On a carrier the plane rearms and flies again; at an
    // airfield it leaves the wing system (its carrier is gone).
    this.plane.delete(false);
    this.settle(true);
    this.active = false;
    return false;
  }

  /**
   * Settle the sortie with the carrier (once). Landed on the
   * carrier: the plane rearms (free, weapons only) and this slot
   * launches again after carrierPlaneCooldown. Lost (shot down,
   * crashed with nowhere to land): FINITE WING — planesInWing
   * drops, no rearm tick, no free respawn; only a paid
   * replacement (build_carrier_plane) restores the slot.
   */
  private settle(landed: boolean): void {
    if (this.settled) return;
    this.settled = true;
    if (!this.carrier.isActive()) return;
    const state = this.carrier.warshipState();
    const max = this.mg.config().carrierMaxPlanes(navalLevelOf(this.carrier));
    const inWing = state.planesInWing ?? max;
    const airborne = this.carrier
      .owner()
      .units(UnitType.CarrierPlane)
      .filter(
        (plane) =>
          plane.isActive() &&
          plane !== this.plane &&
          plane.warshipState().carrierId === this.carrier.id(),
      ).length;
    if (!landed) {
      this.carrier.updateWarshipState({
        planesInWing: Math.max(0, inWing - 1),
        planesAirborne: airborne,
        maxPlanes: max,
      });
      return;
    }
    const rearming = [
      ...(state.planeRearmReadyTicks ?? []).filter(
        (tick) => tick > this.mg.ticks(),
      ),
      this.mg.ticks() + this.mg.config().carrierPlaneCooldown(),
    ];
    const launchReadyTick = state.weaponReadyTick ?? 0;
    this.carrier.updateWarshipState({
      planeRearmReadyTicks: rearming,
      planesAirborne: airborne,
      maxPlanes: max,
      planesInWing: inWing,
      nextPlaneReadyTick:
        airborne + rearming.length < Math.min(inWing, max)
          ? launchReadyTick
          : Math.max(launchReadyTick, Math.min(...rearming)),
    });
  }

  private syncState(destination: TileRef): void {
    const state = this.plane.warshipState();
    if (
      state.planeState !== this.phase ||
      state.patrolTile !== destination ||
      state.carrierId !== this.carrier.id()
    ) {
      this.plane.updateWarshipState({
        state: this.phase === "outbound" ? "patrolling" : "retreating",
        planeState: this.phase,
        carrierId: this.carrier.id(),
        patrolTile: destination,
      });
    }
  }

  isActive(): boolean {
    // NOT plane.isActive(): a shot-down plane must get one more
    // tick so settle(false) drops it from the finite wing.
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return CarrierPlaneExecutionSnapshot.write({
      initialized: this.mg !== undefined,
      pathFinder:
        this.pathFinder === undefined
          ? null
          : airPathFinderState(this.pathFinder),
      plane: w.unit(this.plane),
      carrier: w.unit(this.carrier),
      struck: this.struck,
      active: this.active,
      phase: this.phase,
      settled: this.settled,
    });
  }

  restoreSnapshot(s: CarrierPlaneState, r: SnapshotReader): void {
    if (s.initialized) this.mg = r.game;
    if (s.pathFinder !== null) {
      this.pathFinder = restoreAirPathFinder(r.game, s.pathFinder);
    }
    this.plane = r.unit(s.plane);
    this.carrier = r.unit(s.carrier);
    this.struck = s.struck;
    this.active = s.active;
    // Optional so snapshots from before the sortie-cycle fix restore.
    this.phase = s.phase ?? (s.struck ? "returning" : "outbound");
    this.settled = s.settled ?? false;
  }
}

const CarrierPlaneStateSchema = z.object({
  initialized: z.boolean(),
  pathFinder: AirPathFinderSchema.nullable(),
  plane: zRef(),
  carrier: zRef(),
  struck: z.boolean(),
  active: z.boolean(),
  phase: z.enum(["outbound", "returning", "diverting"]).optional(),
  settled: z.boolean().optional(),
});
type CarrierPlaneState = z.infer<typeof CarrierPlaneStateSchema>;

export const CarrierPlaneExecutionSnapshot = execSnapshotType({
  name: "CarrierPlane",
  version: 1,
  schema: CarrierPlaneStateSchema,
  cls: () => CarrierPlaneExecution,
});
