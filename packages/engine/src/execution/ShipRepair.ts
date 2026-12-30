import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { Game, Player, Unit } from "../game/Game";

/**
 * Ship repair rules shared by the coast guard (WarshipExecution)
 * and the special ships (SpecialNavalExecution) — pack 30/12,
 * itens 3/4:
 *
 * - A ship under 30% HP leaves its formation (defensive-line
 *   anchor / patrol station), sails to a repair port, stops and
 *   repairs slowly, then returns to the station it left.
 * - Own port: free. Ally/teammate port: paid per HP healed to
 *   the port's owner. Bots use and accept this with no consent
 *   step — the same executions run their ships, and an ally bot
 *   simply receives the gold.
 * - Healing only runs stopped at the port, out of combat for
 *   shipRepairQuietTicks and with no pursuer targeting the ship.
 *   Combat, a pursuer or a blockade pauses it; the ship stays
 *   docked (and targetable) until the water is quiet again.
 * - Blocked ports: port owner at war with the ship owner; port
 *   owner allied/friendly with a player at active war with the
 *   ship owner (the attacker's ally does not host repairs); or
 *   an enemy defensive-line destroyer blockading the port.
 * - A manual order (move/attack/plant/line) always wins: the
 *   executions cancel the repair cycle before obeying it.
 */

export const RepairShipTypes = [
  UnitType.Warship,
  UnitType.Destroyer,
  UnitType.Submarine,
  UnitType.AircraftCarrier,
] as const;

export function isRepairing(ship: Unit): boolean {
  return ship.warshipState().repairPortId !== undefined;
}

/** Strictly below the threshold percent of (veteran) max health. */
export function needsRepair(
  mg: Game,
  ship: Unit,
  thresholdPercent: number = mg.config().shipRepairThresholdPercent(),
): boolean {
  if (!ship.hasHealth() || ship.maxHealth() <= 0) return false;
  return ship.health() * 100 < ship.maxHealth() * thresholdPercent;
}

/** Players at active war with `player` (strong diplomacy). */
function warEnemies(mg: Game, player: Player): Player[] {
  return mg
    .warsOf(player)
    .filter(({ war }) => war.active)
    .map(({ other }) => other);
}

/**
 * Why this port cannot repair this ship right now, or null when
 * it can. Own ports are never blocked by the ally-of-attacker
 * rule (your own harbour is yours), but an enemy blockade line
 * over it still pauses repairs there.
 */
export function repairPortBlock(
  mg: Game,
  ship: Unit,
  port: Unit,
): "war" | "ally-of-attacker" | "blockade" | null {
  const owner = ship.owner();
  const portOwner = port.owner();
  if (portOwner !== owner) {
    if (!owner.isFriendly(portOwner)) return "war";
    if (mg.isWarActive(owner, portOwner)) return "war";
    // The attacker's ally does not host repairs: a port owner
    // allied/friendly with anyone at active war with the ship
    // owner is blocked, even though they are our ally too.
    for (const enemy of warEnemies(mg, owner)) {
      if (enemy !== portOwner && portOwner.isFriendly(enemy)) {
        return "ally-of-attacker";
      }
    }
  }
  // Enemy defensive-line blockade over the port (the line's
  // blockade radius is its torpedo radius).
  const radius = mg.config().destroyerBlockadeRadius();
  for (const { unit } of mg.nearbyUnits(port.tile(), radius, [
    UnitType.Destroyer,
  ])) {
    if (
      unit.isActive() &&
      unit.owner() !== owner &&
      !owner.isFriendly(unit.owner()) &&
      unit.warshipState().defensiveLineAnchor !== undefined &&
      (!mg.config().strongDiplomacy() ||
        unit.owner().type() === PlayerType.Bot ||
        mg.isWarActive(owner, unit.owner()))
    ) {
      return "blockade";
    }
  }
  return null;
}

/** Ships currently docked repairing at this port (capacity). */
export function dockedRepairCount(
  mg: Game,
  port: Unit,
  exclude?: Unit,
): number {
  // Docked ships sit within docking range of the port: a spatial
  // query, not a scan of every player's fleet per tick.
  let count = 0;
  const range = mg.config().shipRepairDockingRange() + 5;
  for (const { unit } of mg.nearbyUnits(port.tile(), range, [
    ...RepairShipTypes,
  ])) {
    if (unit === exclude || !unit.isActive()) continue;
    const state = unit.warshipState();
    if (state.state === "docked" && state.repairPortId === port.id()) {
      count++;
    }
  }
  return count;
}

export function repairPortFull(mg: Game, port: Unit, exclude?: Unit): boolean {
  return dockedRepairCount(mg, port, exclude) >= Math.max(1, port.level());
}

/**
 * Reachable, unblocked own/ally ports. Reachable = same water
 * component as the ship (a port across land is not a repair
 * option, however close). Ally ports count at 1.5x distance in
 * the choice: free own repair wins unless the ally is much
 * nearer. A full port is chosen only when nothing else exists
 * (the ship waits off it).
 */
export function chooseRepairPort(mg: Game, ship: Unit): Unit | undefined {
  const owner = ship.owner();
  const component = mg.getWaterComponent(ship.tile());
  if (component === null) return undefined;
  const candidates: { port: Unit; score: number; full: boolean }[] = [];
  const owners = [owner, ...owner.allies()];
  // Teammates who are not formal allies also host repairs.
  for (const player of mg.allPlayers()) {
    if (
      player !== owner &&
      owner.isOnSameTeam(player) &&
      !owners.includes(player)
    ) {
      owners.push(player);
    }
  }
  for (const portOwner of owners) {
    for (const port of portOwner.units(UnitType.Port)) {
      if (!port.isActive() || port.isUnderConstruction()) continue;
      if (port.isMarkedForDeletion()) continue;
      if (!mg.hasWaterComponent(port.tile(), component)) continue;
      if (repairPortBlock(mg, ship, port) !== null) continue;
      const distSq = mg.euclideanDistSquared(ship.tile(), port.tile());
      const score = portOwner === owner ? distSq : distSq * 2.25;
      candidates.push({
        port,
        score,
        full: repairPortFull(mg, port, ship),
      });
    }
  }
  candidates.sort((a, b) => {
    if (a.full !== b.full) return a.full ? 1 : -1;
    return a.score - b.score;
  });
  return candidates[0]?.port;
}

/** The ship's current repair port, if it still exists/qualifies. */
export function currentRepairPort(mg: Game, ship: Unit): Unit | undefined {
  const id = ship.warshipState().repairPortId;
  if (id === undefined) return undefined;
  const port = mg.unit(id);
  if (
    port === undefined ||
    !port.isActive() ||
    port.type() !== UnitType.Port ||
    port.isUnderConstruction()
  ) {
    return undefined;
  }
  return port;
}

/**
 * A hostile military unit actively pursuing this ship: targeting
 * it (targetUnit / ordered attack) within pursuit range. A
 * merely nearby enemy that is fighting someone else is not a
 * pursuer; recent damage is covered by the quiet window.
 */
export function hasPursuer(mg: Game, ship: Unit): boolean {
  const owner = ship.owner();
  const range = 160;
  for (const { unit } of mg.nearbyUnits(ship.tile(), range, [
    UnitType.Warship,
    UnitType.Destroyer,
    UnitType.Submarine,
    UnitType.AircraftCarrier,
    UnitType.CarrierPlane,
    UnitType.Fighter,
    UnitType.Bomber,
  ])) {
    if (!unit.isActive() || unit.owner() === owner) continue;
    if (owner.isFriendly(unit.owner())) continue;
    if (unit.targetUnit() === ship) return true;
    if (unit.warshipState().orderedTargetId === ship.id()) return true;
  }
  return false;
}

/** Out of combat long enough and nobody chasing: may heal. */
export function repairQuiet(mg: Game, ship: Unit): boolean {
  const quiet = mg.config().shipRepairQuietTicks();
  if (mg.ticks() - ship.warshipState().lastCombatTick < quiet) {
    return false;
  }
  return !hasPursuer(mg, ship);
}

/**
 * Heal one tick docked at `port`. Returns HP healed. Own port
 * free; ally port charges per HP to the port owner, healing
 * only what the ship owner can pay for this tick (a broke owner
 * waits docked while income accrues — bots included).
 */
export function healDockedTick(mg: Game, ship: Unit, port: Unit): number {
  const config = mg.config();
  if (ship.owner().inDoomsdayClock()) return 0;
  const missing = ship.maxHealth() - ship.health();
  if (missing <= 0) return 0;
  let rate =
    Math.max(1, port.level()) * config.warshipPortHealingBonusPerLevel();
  rate = Math.min(rate, missing);
  if (rate <= 0) return 0;
  if (port.owner() !== ship.owner()) {
    const perHp = BigInt(config.shipRepairGoldPerHp());
    const affordable = Number(ship.owner().gold() / perHp);
    rate = Math.min(rate, affordable);
    if (rate <= 0) return 0;
    const paid = ship.owner().removeGold(perHp * BigInt(rate));
    port.owner().addGold(paid);
  }
  ship.modifyHealth(rate);
  return rate;
}

/** Enter the repair cycle: leave formation, remember the station. */
export function startRepair(mg: Game, ship: Unit, port: Unit): void {
  const state = ship.warshipState();
  ship.updateWarshipState({
    repairPortId: port.id(),
    repairReturnTile: state.defensiveLineAnchor ?? state.patrolTile,
    repairReturnAnchor: state.defensiveLineAnchor,
    defensiveLineAnchor: undefined,
    retreatPort: port.tile(),
    state: "retreating",
    orderedPlantTile: undefined,
  });
  ship.setTargetUnit(undefined);
}

/**
 * Leave the repair cycle. `restoreStation` (full repair) sends
 * the ship back to the formation station it left; a manual order
 * cancelling repair does not restore it (the order wins).
 */
export function endRepair(ship: Unit, restoreStation: boolean): void {
  const state = ship.warshipState();
  ship.updateWarshipState({
    repairPortId: undefined,
    repairReturnTile: undefined,
    repairReturnAnchor: undefined,
    retreatPort: undefined,
    state: "patrolling",
    ...(restoreStation
      ? {
          patrolTile: state.repairReturnTile ?? state.patrolTile,
          defensiveLineAnchor: state.repairReturnAnchor,
        }
      : {}),
  });
  ship.setTargetTile(undefined);
}
