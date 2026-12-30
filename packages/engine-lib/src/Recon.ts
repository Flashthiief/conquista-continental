/**
 * Recon / fog-of-war rules (pack Diplomacy of War, fatia
 * FOG/DRONE/SATÉLITE): one shared source for the engine (drone and
 * satellite behaviour, prices are in EngineConfig) and the client
 * (vision computation, fog overlay, unit hiding), so the radius the
 * player sees is the radius the rules use.
 *
 * Design (Matheus, guardado p/ este pack):
 * - Vision: own/allied territory is always seen; own/allied units
 *   and structures project a vision radius around themselves.
 *   Outside vision the map darkens and enemy UNITS are hidden
 *   (structures stay as dark silhouettes — known buildings).
 * - Drone: camouflaged surveillance aircraft built at an airfield
 *   (takes a slot, level = airfield level). It patrols the ordered
 *   tile with LIVE vision, reveals enemy submarines only while they
 *   are under the drone (no delay), and the drone's OWNER keeps a
 *   last-known-position marker for ~30s after losing a submarine.
 *   Counters: SAM launchers (one missile, like any aircraft) and
 *   destroyer AA inside its short bubble shoot it down; enemy
 *   fighters can intercept it too. Enemies only see the drone
 *   sprite when it is inside their SAM/destroyer-AA reach — the
 *   same reach that can kill it.
 * - Satellite: expensive, launched from a missile silo after a long
 *   launch preparation, level = the silo's level. Nobody can shoot
 *   it down. It sweeps slowly back and forth over the ordered area
 *   with a much larger footprint than a drone, but the picture is
 *   DELAYED (higher level = shorter delay): the client renders
 *   vision from where the satellite WAS delayTicks ago, so a moving
 *   enemy is never tracked live through it. A satellite never
 *   reveals a submarine (stealth + delay): only a drone (live) or a
 *   destroyer's sonar does.
 * - Submarine: stealth, and it projects its own vision radius for
 *   its owner/allies like every unit — a forward sub is also a
 *   picket.
 *
 * Performance: the client stamps these radii into a quarter-
 * resolution vision texture at a low rate (see FogPass); nothing
 * here scans the map.
 */

/** Ticks a drone owner keeps a submarine's last-known marker (~30s). */
export const LAST_KNOWN_SUB_TICKS = 300;

/** Drone live-vision radius by air level: 70 + 5/level, capped. */
export function droneVisionRadius(level: number): number {
  return 70 + 5 * Math.min(4, Math.max(0, level - 1));
}

/** Drone patrol wander radius around its ordered tile. */
export const DRONE_PATROL_WANDER = 18;

/** Drone air steps per tick (fighter flies 5; a drone is slower). */
export const DRONE_SPEED = 3;

/**
 * How far a drone may be ordered from its home airfield: regional,
 * like the fighter (120) but a surveillance drone ranges a bit
 * farther. Enforced as a patrol-centre clamp in DroneExecution so
 * an order across the map reads as "as far as it can go", never as
 * a silently ignored click.
 */
export const DRONE_RANGE_FROM_BASE = 160;

/** Satellite footprint radius by level: 140 + 20/level, capped. */
export function satelliteVisionRadius(level: number): number {
  return 140 + 20 * Math.min(4, Math.max(0, level - 1));
}

/**
 * Satellite picture delay by level, in ticks: 30s at level 1 down
 * to 6s at level 5+. The delay is the price of an unkillable,
 * map-wide eye; levelling the silo buys fresher pictures.
 */
export function satelliteDelayTicks(level: number): number {
  const l = Math.min(5, Math.max(1, level));
  return (36 - 6 * l) * 10;
}

/** Satellite sweep: tiles per tick is 1 / this (slow varredura). */
export const SATELLITE_TICKS_PER_TILE = 4;

/** Half-width of the satellite's back-and-forth sweep, in tiles. */
export function satelliteSweepHalfWidth(level: number): number {
  return Math.round(satelliteVisionRadius(level) / 2);
}

/**
 * Vision radius an own/allied unit or structure projects, by unit
 * type string (client UnitState.unitType / engine UnitType values
 * are the same strings). 0 = projects nothing (shells, missiles,
 * mines, trains). Territory itself is handled exactly in the fog
 * shader; these radii are the bubble around mobile eyes and bases.
 */
export function unitVisionRadius(unitType: string, level = 1): number {
  switch (unitType) {
    case "Drone":
      return droneVisionRadius(level);
    case "Satellite":
      return satelliteVisionRadius(level);
    case "Submarine":
      // Stealth picket: sees farther than a surface ship.
      return 50;
    case "Destroyer":
      // Sonar ship: wide bubble (sonar itself reveals subs at 95).
      return 55;
    case "AircraftCarrier":
      return 55;
    case "Warship":
      return 40;
    case "Carrier Plane":
    case "Fighter":
    case "Bomber":
      return 45;
    case "Transport":
    case "Trade Ship":
      return 25;
    case "City":
    case "Port":
    case "Factory":
    case "Airfield":
    case "Missile Silo":
    case "SAM Launcher":
    case "Defense Post":
      return 40;
    default:
      return 0;
  }
}

/** True for the two recon types (drone live, satellite delayed). */
export function isReconType(unitType: string): boolean {
  return unitType === "Drone" || unitType === "Satellite";
}
