import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  AirLevelAircraft,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { Game, Unit } from "./Game";

/**
 * Air level = home-airfield level (land air force, 2026-12-29),
 * mirroring the naval rule (game/NavalLevel.ts):
 * - A fighter/bomber is built at an airfield: that airfield is its
 *   HOME AIRFIELD (warshipState.homeAirfieldId) and the aircraft's
 *   air level (warshipState.airLevel, mirrored into
 *   UnitUpdate.level) is the airfield's level.
 * - While the home airfield stands and belongs to the aircraft's
 *   owner, the air level TRACKS the airfield level both ways:
 *   upgrading the airfield raises its aircraft together (capacity
 *   min(level, 3) and weapon damage scale with it).
 * - If the home airfield falls (destroyed or captured), the
 *   aircraft immediately rebases to the nearest own active
 *   airfield WITH A FREE SLOT (Matheus 2026-12-29: "vai pro
 *   aeródromo livre disponível; se não tiver, o avião cai") — the
 *   slot is reserved by recording the new home at once, so two
 *   homeless aircraft never take the same last slot. With no free
 *   slot anywhere the aircraft is destroyed (nowhere to land).
 *   The divert itself lives in AirForceExecution.ensureHome.
 * - An aircraft with no home recorded (scenario/adopted unit)
 *   adopts its owner's nearest active airfield with a free slot;
 *   with none, it is level 1 and homeless (a bomber then cannot
 *   rearm until it rebases; a fighter keeps patrolling).
 */

export function airLevelOf(unit: Unit): number {
  return unit.warshipState().airLevel ?? 1;
}

/**
 * Aircraft currently based at this airfield (active, same owner).
 * Carrier planes diverting here after their carrier fell
 * (2026-12-29) also hold a slot via homeAirfieldId until they
 * land, so the slot cannot be double-booked mid-divert.
 */
export function aircraftAssignedCount(mg: Game, airfield: Unit): number {
  let count = 0;
  for (const type of [...AirLevelAircraft.types, UnitType.CarrierPlane]) {
    for (const unit of airfield.owner().units(type)) {
      if (
        unit.isActive() &&
        unit.warshipState().homeAirfieldId === airfield.id()
      ) {
        count++;
      }
    }
  }
  return count;
}

export function airfieldHasSlot(mg: Game, airfield: Unit): boolean {
  return (
    aircraftAssignedCount(mg, airfield) <
    mg.config().airfieldCapacity(airfield.level())
  );
}

function ownActiveAirfields(unit: Unit): Unit[] {
  return unit
    .owner()
    .units(UnitType.Airfield)
    .filter((field) => field.isActive() && !field.isUnderConstruction());
}

function nearestAirfield(
  mg: Game,
  unit: Unit,
  fields: Unit[],
): Unit | undefined {
  let best: Unit | undefined;
  let bestDist = Infinity;
  for (const field of fields) {
    const dist = mg.euclideanDistSquared(unit.tile(), field.tile());
    if (dist < bestDist) {
      bestDist = dist;
      best = field;
    }
  }
  return best;
}

/**
 * Record the home airfield at build time: the own active airfield
 * on the spawn tile (canBuild returns the building airfield's
 * tile), else the nearest own airfield with a free slot.
 */
export function assignHomeAirfield(
  mg: Game,
  unit: Unit,
  spawnTile: TileRef,
): void {
  const fields = ownActiveAirfields(unit);
  const home =
    fields.find((field) => field.tile() === spawnTile) ??
    nearestAirfield(
      mg,
      unit,
      fields.filter((field) => airfieldHasSlot(mg, field)),
    );
  if (home === undefined) {
    unit.updateWarshipState({ airLevel: 1 });
    return;
  }
  unit.updateWarshipState({
    homeAirfieldId: home.id(),
    airLevel: home.level(),
  });
}

/** Per-tick sync of airLevel with the home airfield (rule above). */
export function syncAirLevel(mg: Game, unit: Unit): void {
  const state = unit.warshipState();
  const home =
    state.homeAirfieldId === undefined
      ? undefined
      : mg.unit(state.homeAirfieldId);
  if (
    home !== undefined &&
    home.isActive() &&
    home.type() === UnitType.Airfield &&
    home.owner() === unit.owner()
  ) {
    if (state.airLevel !== home.level()) {
      unit.updateWarshipState({ airLevel: home.level() });
    }
    return;
  }
  const withSlot = ownActiveAirfields(unit).filter((field) =>
    airfieldHasSlot(mg, field),
  );
  if (state.homeAirfieldId === undefined) {
    const adopted = nearestAirfield(mg, unit, withSlot);
    if (adopted !== undefined) {
      unit.updateWarshipState({
        homeAirfieldId: adopted.id(),
        airLevel: adopted.level(),
      });
    } else if (state.airLevel === undefined) {
      unit.updateWarshipState({ airLevel: 1 });
    }
    return;
  }
  // Home airfield fell: AirForceExecution.ensureHome rebases or
  // destroys the aircraft the same tick; this near-slot adoption
  // only covers units whose execution has not run yet.
  const range = mg.config().navalRebaseRange();
  const candidate = nearestAirfield(mg, unit, withSlot);
  if (
    candidate !== undefined &&
    mg.euclideanDistSquared(unit.tile(), candidate.tile()) <= range * range
  ) {
    unit.updateWarshipState({
      homeAirfieldId: candidate.id(),
      airLevel: candidate.level(),
    });
  } else if (state.airLevel === undefined) {
    unit.updateWarshipState({ airLevel: 1 });
  }
}

/**
 * Nearest own active airfield with a free slot, optionally within
 * maxRange tiles of the aircraft (carrier-plane divert rule:
 * airfield only counts if in reach). Undefined when every own
 * airfield is full, under construction, or out of reach.
 */
export function nearestAirfieldWithSlot(
  mg: Game,
  unit: Unit,
  maxRange?: number,
): Unit | undefined {
  const candidate = nearestAirfield(
    mg,
    unit,
    ownActiveAirfields(unit).filter((field) => airfieldHasSlot(mg, field)),
  );
  if (candidate === undefined) return undefined;
  if (
    maxRange !== undefined &&
    mg.euclideanDistSquared(unit.tile(), candidate.tile()) > maxRange * maxRange
  ) {
    return undefined;
  }
  return candidate;
}

/** The aircraft's home airfield unit, if it still stands and is own. */
export function homeAirfield(mg: Game, unit: Unit): Unit | undefined {
  const id = unit.warshipState().homeAirfieldId;
  if (id === undefined) return undefined;
  const home = mg.unit(id);
  if (
    home === undefined ||
    !home.isActive() ||
    home.type() !== UnitType.Airfield ||
    home.owner() !== unit.owner()
  ) {
    return undefined;
  }
  return home;
}

/**
 * Fighter home-territory advantage (pack 30/12, item 9): over its
 * OWN territory a fighter deals +50% and takes -50%; outside it
 * is even (50/50). Ally territory does not count — only the
 * fighter owner's own tiles.
 */
export function fighterOverHomeTerritory(mg: Game, fighter: Unit): boolean {
  return (
    fighter.type() === UnitType.Fighter &&
    mg.owner(fighter.tile()) === fighter.owner()
  );
}

export function fighterDamageDealt(
  mg: Game,
  fighter: Unit,
  points: number,
): number {
  return fighterOverHomeTerritory(mg, fighter)
    ? Math.round(points * mg.config().fighterHomeDamageMultiplier())
    : points;
}

export function fighterDamageTaken(
  mg: Game,
  fighter: Unit,
  points: number,
): number {
  return fighterOverHomeTerritory(mg, fighter)
    ? Math.round(points * mg.config().fighterHomeDefenseMultiplier())
    : points;
}
