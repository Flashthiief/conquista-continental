/**
 * Canonical unit type string constants.
 *
 * These match the strings the upstream game sends in UnitEventUpdate.unitType.
 * Use these instead of raw string literals to prevent typos and enable
 * find-all-references.
 */

// ---------------------------------------------------------------------------
// Individual unit type constants
// ---------------------------------------------------------------------------

// Mobile units
export const UT_TRANSPORT = "Transport" as const;
export const UT_TRADE_SHIP = "Trade Ship" as const;
export const UT_WARSHIP = "Warship" as const;
export const UT_ATOM_BOMB = "Atom Bomb" as const;
export const UT_HYDROGEN_BOMB = "Hydrogen Bomb" as const;
export const UT_MIRV = "MIRV" as const;
export const UT_SAM_MISSILE = "SAMMissile" as const;
export const UT_SHELL = "Shell" as const;
export const UT_MIRV_WARHEAD = "MIRV Warhead" as const;
export const UT_TRAIN = "Train" as const;
// Special naval units (fatia 6)
export const UT_SUBMARINE = "Submarine" as const;
export const UT_DESTROYER = "Destroyer" as const;
export const UT_AIRCRAFT_CARRIER = "Aircraft Carrier" as const;
export const UT_CARRIER_PLANE = "Carrier Plane" as const;
export const UT_NAVAL_MINE = "Naval Mine" as const;
// Land air force (2026-12-29)
export const UT_FIGHTER = "Fighter" as const;
export const UT_BOMBER = "Bomber" as const;
// Recon (fatia FOG/DRONE/SATÉLITE)
export const UT_DRONE = "Drone" as const;
export const UT_SATELLITE = "Satellite" as const;

// Structures
export const UT_CITY = "City" as const;
export const UT_PORT = "Port" as const;
export const UT_FACTORY = "Factory" as const;
export const UT_DEFENSE_POST = "Defense Post" as const;
export const UT_SAM_LAUNCHER = "SAM Launcher" as const;
export const UT_MISSILE_SILO = "Missile Silo" as const;
export const UT_AIRFIELD = "Airfield" as const;

// ---------------------------------------------------------------------------
// Derived sets
// ---------------------------------------------------------------------------

export const STRUCTURE_TYPES: ReadonlySet<string> = new Set([
  UT_CITY,
  UT_PORT,
  UT_FACTORY,
  UT_DEFENSE_POST,
  UT_SAM_LAUNCHER,
  UT_MISSILE_SILO,
  UT_AIRFIELD,
]);

export const NUKE_TYPES: ReadonlySet<string> = new Set([
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
]);

/** Nuke types whose rendered position is interpolated lastPos→pos each render
 *  frame (UnitPass). Their trails stamp only up to lastPos so the tail never
 *  leads the smoothly-moving missile. */
export const SMOOTHED_NUKE_TYPES: ReadonlySet<string> = new Set([
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_MIRV_WARHEAD,
]);

/** Units that leave a trail on the map (TrailManager). */
export const TRAIL_TYPES: ReadonlySet<string> = new Set([
  UT_TRANSPORT,
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_MIRV_WARHEAD,
]);

/** Blast radii (in tiles) matching upstream DefaultConfig.nukeMagnitudes(). */
export const NUKE_MAGNITUDES: Readonly<
  Record<string, { inner: number; outer: number }>
> = {
  [UT_ATOM_BOMB]: { inner: 12, outer: 30 },
  [UT_HYDROGEN_BOMB]: { inner: 80, outer: 100 },
  [UT_MIRV_WARHEAD]: { inner: 12, outer: 18 },
};

// ---------------------------------------------------------------------------
// Ordered lists (atlas column order — used by GPU passes + header)
// ---------------------------------------------------------------------------

/** All unit type strings in the canonical order used by RendererConfig.unitTypes. */
export const ALL_UNIT_TYPES = [
  UT_TRANSPORT,
  UT_TRADE_SHIP,
  UT_WARSHIP,
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_SAM_MISSILE,
  UT_SHELL,
  UT_MIRV_WARHEAD,
  UT_CITY,
  UT_PORT,
  UT_FACTORY,
  UT_DEFENSE_POST,
  UT_SAM_LAUNCHER,
  UT_MISSILE_SILO,
  UT_TRAIN,
  // Special naval units — MUST be listed here: this feeds
  // RendererConfig.unitTypes, and UnitPass only draws unit types present
  // in that header. Omitting them made specials invisible in game even
  // though they existed and cost gold (bug reported 2026-12-28).
  UT_SUBMARINE,
  UT_DESTROYER,
  UT_AIRCRAFT_CARRIER,
  UT_CARRIER_PLANE,
  UT_NAVAL_MINE,
  // Land air force — same invisibility rule as the specials above:
  // Airfield renders via StructurePass, Fighter/Bomber via UnitPass
  // atlas cols 17/18 (special-unit-atlas cells 4/5).
  UT_AIRFIELD,
  UT_FIGHTER,
  UT_BOMBER,
  // Recon — same invisibility rule: listed so the header carries
  // them; UnitPass aliases their atlas cells (drone = carrier
  // plane cell, satellite = MIRV cell) instead of growing the atlas.
  UT_DRONE,
  UT_SATELLITE,
] as const;
