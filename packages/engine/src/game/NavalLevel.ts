import { TileRef } from "@openfront/engine-api/game/GameMap";
import { StealthUnits, UnitType } from "@openfront/engine-api/game/GameTypes";
import { Game, Player, Unit } from "./Game";

/**
 * Naval level = home-port level (rodada 28/12, regra do Matheus).
 *
 * Exact rule:
 * - A naval ship (warship, submarine, destroyer, aircraft carrier;
 *   a planted mine and a carrier plane inherit their destroyer's /
 *   carrier's) is built at a port: that port is its HOME PORT
 *   (warshipState.homePortId) and the ship's naval level
 *   (warshipState.navalLevel, mirrored into UnitUpdate.level) is
 *   the home port's level.
 * - While the home port stands and belongs to the ship's owner, the
 *   naval level TRACKS the port level both ways: upgrading the port
 *   raises every ship built there together; special-weapon damage
 *   knocking a level off the port lowers them together.
 * - If the home port falls (destroyed or captured), the naval level
 *   is FROZEN at its last value — the fleet does not collapse with
 *   the port. It stays frozen until the ship REBASES: sailing within
 *   config.navalRebaseRange() tiles of an own active port adopts
 *   that port as the new home port, and the level tracks it from
 *   then (rebuilding a port and bringing the fleet home is how a
 *   frozen level is replaced).
 * - A ship with no home port recorded (scenario/editor placement,
 *   adopted unit, pre-round snapshot) adopts its owner's nearest
 *   active port; with no port at all it is level 1.
 * - What the level scales: submarine torpedoes per salvo
 *   (min(level,3)), carrier planes airborne at once (min(level,3)),
 *   destroyer AA magazine (4+2/level, cap 12). Warship level is
 *   display/home-port identity only — its power already scales with
 *   veterancy, so shells/HP do not double-scale. Mine damage is
 *   flat at every level.
 */

export function navalLevelOf(unit: Unit): number {
  return unit.warshipState().navalLevel ?? 1;
}

function ownActivePorts(unit: Unit): Unit[] {
  return unit
    .owner()
    .units(UnitType.Port)
    .filter((port) => port.isActive() && !port.isUnderConstruction());
}

function nearestPort(mg: Game, unit: Unit, ports: Unit[]): Unit | undefined {
  let best: Unit | undefined;
  let bestDist = Infinity;
  for (const port of ports) {
    const dist = mg.euclideanDistSquared(unit.tile(), port.tile());
    if (dist < bestDist) {
      bestDist = dist;
      best = port;
    }
  }
  return best;
}

/**
 * Record the home port at build time: the own active port on the
 * spawn tile (canBuild returns the building port's tile), else the
 * nearest own port. Sets navalLevel from that port immediately so
 * the very first update already carries the right level.
 */
export function assignHomePort(mg: Game, unit: Unit, spawnTile: TileRef): void {
  const ports = ownActivePorts(unit);
  const home =
    ports.find((port) => port.tile() === spawnTile) ??
    nearestPort(mg, unit, ports);
  if (home === undefined) {
    unit.updateWarshipState({ navalLevel: 1 });
    return;
  }
  unit.updateWarshipState({
    homePortId: home.id(),
    navalLevel: home.level(),
  });
}

/**
 * Per-tick sync of navalLevel with the home port (see the rule at
 * the top). Cheap: one unit lookup while the home port stands; the
 * port scan only runs for a ship with no home port or a fallen one.
 */
export function syncNavalLevel(mg: Game, unit: Unit): void {
  const state = unit.warshipState();
  const home =
    state.homePortId === undefined ? undefined : mg.unit(state.homePortId);
  if (
    home !== undefined &&
    home.isActive() &&
    home.type() === UnitType.Port &&
    home.owner() === unit.owner()
  ) {
    if (state.navalLevel !== home.level()) {
      unit.updateWarshipState({ navalLevel: home.level() });
    }
    return;
  }
  if (state.homePortId === undefined) {
    // Scenario/adopted ship: adopt the nearest own port outright.
    const adopted = nearestPort(mg, unit, ownActivePorts(unit));
    if (adopted !== undefined) {
      unit.updateWarshipState({
        homePortId: adopted.id(),
        navalLevel: adopted.level(),
      });
    } else if (state.navalLevel === undefined) {
      unit.updateWarshipState({ navalLevel: 1 });
    }
    return;
  }
  // Home port fell: level frozen until the ship rebases near an own
  // active port.
  const range = mg.config().navalRebaseRange();
  const candidate = nearestPort(mg, unit, ownActivePorts(unit));
  if (
    candidate !== undefined &&
    mg.euclideanDistSquared(unit.tile(), candidate.tile()) <= range * range
  ) {
    unit.updateWarshipState({
      homePortId: candidate.id(),
      navalLevel: candidate.level(),
    });
  } else if (state.navalLevel === undefined) {
    unit.updateWarshipState({ navalLevel: 1 });
  }
}

/**
 * Stealth visibility from one viewer's side (rodada 28/12): the
 * owner and allies always see their submarine/mine; an enemy sees
 * it only while revealed after attacking (revealedUntilTick) or
 * while one of the viewer's/allies' destroyers has it inside sonar
 * range. Non-stealth units are visible to everyone. The client
 * renders by the same rule from the exposed state; the engine uses
 * it for targeting (a revealed submarine can be shelled).
 */
export function isStealthVisibleTo(
  mg: Game,
  unit: Unit,
  viewer: Player,
): boolean {
  if (!StealthUnits.has(unit.type())) return true;
  if (unit.owner() === viewer || viewer.isFriendly(unit.owner())) {
    return true;
  }
  const revealedUntil = unit.warshipState().revealedUntilTick ?? -1;
  if (mg.ticks() <= revealedUntil) return true;
  const sonar = mg.config().destroyerSonarRange();
  for (const { unit: destroyer } of mg.nearbyUnits(
    unit.tile(),
    sonar,
    UnitType.Destroyer,
  )) {
    if (
      destroyer.isActive() &&
      (destroyer.owner() === viewer || viewer.isFriendly(destroyer.owner()))
    ) {
      return true;
    }
  }
  return false;
}
