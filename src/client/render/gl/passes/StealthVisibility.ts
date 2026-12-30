import type { UnitState } from "../../types";
import { UT_DESTROYER, UT_NAVAL_MINE, UT_SUBMARINE } from "../../types";

/**
 * Stealth visibility (fatia 6): an enemy submarine or naval mine is
 * hidden unless a friendly destroyer's sonar covers it, or it fired
 * within the last STEALTH_REVEAL_TICKS. Own and allied stealth units
 * are always visible; spectators (no local player) see everything.
 * Shared by UnitPass (sprites) and BarPass (health bars) so a hidden
 * unit cannot leak through its health bar.
 */

const STEALTH_TYPES: ReadonlySet<string> = new Set([
  UT_SUBMARINE,
  UT_NAVAL_MINE,
]);

/** Ticks a stealth unit stays revealed after firing. */
export const STEALTH_REVEAL_TICKS = 100;

/**
 * Opacity of an own/allied submarine while camouflaged (Matheus,
 * 2026-12-29): only slightly transparent, so the owner still sees it
 * clearly but can tell at a glance whether enemies can see it.
 * Revealed (fired within STEALTH_REVEAL_TICKS) renders at 1.0.
 * Mirrored in unit.frag.glsl (FLAG_STEALTH_DIM).
 */
export const CAMOUFLAGED_SUBMARINE_OPACITY = 0.7;

/**
 * True when this submarine is own/allied and currently camouflaged
 * (not in the post-firing reveal window) — the sprite renders at
 * CAMOUFLAGED_SUBMARINE_OPACITY. Enemy submarines are governed by
 * isStealthHidden instead (invisible camouflaged, full opacity when
 * revealed/sonar-detected); spectators see full opacity.
 */
export function isOwnSubmarineCamouflaged(
  unit: UnitState,
  localPlayerID: number,
  friendlyOwners: ReadonlySet<number>,
  gameTick: number,
): boolean {
  if (unit.unitType !== UT_SUBMARINE) return false;
  if (localPlayerID <= 0) return false;
  if (unit.ownerID !== localPlayerID && !friendlyOwners.has(unit.ownerID)) {
    return false;
  }
  return gameTick - (unit.lastCombatTick ?? -10000) > STEALTH_REVEAL_TICKS;
}

export interface SonarPosition {
  x: number;
  y: number;
}

/** Positions of the local player's and allies' active destroyers. */
export function friendlySonarPositions(
  units: Map<number, UnitState>,
  localPlayerID: number,
  friendlyOwners: ReadonlySet<number>,
  mapW: number,
): SonarPosition[] {
  const positions: SonarPosition[] = [];
  if (localPlayerID <= 0) return positions;
  for (const unit of units.values()) {
    if (
      unit.unitType === UT_DESTROYER &&
      unit.isActive &&
      (unit.ownerID === localPlayerID || friendlyOwners.has(unit.ownerID))
    ) {
      const x = unit.pos % mapW;
      positions.push({ x, y: (unit.pos - x) / mapW });
    }
  }
  return positions;
}

export function isStealthHidden(
  unit: UnitState,
  sonarPositions: readonly SonarPosition[],
  sonarRange: number,
  localPlayerID: number,
  friendlyOwners: ReadonlySet<number>,
  mapW: number,
  gameTick: number,
): boolean {
  if (!STEALTH_TYPES.has(unit.unitType)) return false;
  if (localPlayerID <= 0) return false;
  if (unit.ownerID === localPlayerID || friendlyOwners.has(unit.ownerID)) {
    return false;
  }
  if (gameTick - (unit.lastCombatTick ?? -10000) <= STEALTH_REVEAL_TICKS) {
    return false;
  }
  const ux = unit.pos % mapW;
  const uy = (unit.pos - ux) / mapW;
  const rangeSq = sonarRange * sonarRange;
  return !sonarPositions.some((d) => {
    const dx = d.x - ux;
    const dy = d.y - uy;
    return dx * dx + dy * dy <= rangeSq;
  });
}
