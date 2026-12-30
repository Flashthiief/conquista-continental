import {
  LAST_KNOWN_SUB_TICKS,
  satelliteDelayTicks,
  unitVisionRadius,
} from "@openfront/engine-lib/Recon";
import type { UnitState } from "../../types";
import {
  UT_DESTROYER,
  UT_DRONE,
  UT_NAVAL_MINE,
  UT_SAM_LAUNCHER,
  UT_SATELLITE,
  UT_SUBMARINE,
} from "../../types";

/**
 * Client vision state for fog of war (fatia FOG/DRONE/SATÉLITE).
 *
 * The simulation is shared/deterministic, so fog is a client-side
 * presentation + information rule: this tracker computes what the
 * LOCAL player may see from own/allied territory (exact, via the
 * tile-owner lookup), own/allied units/structures (vision radii
 * from engine-lib Recon.ts), drones (live) and satellites
 * (delayed footprint). Enemy units outside vision are hidden by
 * UnitPass/BarPass; the map outside vision is darkened by FogPass
 * from the same grid.
 *
 * Performance (4GB PC): vision is stamped into quarter-resolution
 * grids (1 cell = 4 tiles) — a 2000×1000 map is 500×250 cells.
 * Rebuild is O(units + stamped cells), queries are O(1), and the
 * renderer rebuilds at most every other tick. No full-map scan:
 * territory is resolved per query / in the fog shader from the
 * tile texture the renderer already owns.
 *
 * Grids:
 * - vision: everything, satellite delayed footprint and the
 *   territory halo included (uploaded by FogPass).
 * - drone: own+allied drones only (live submarine reveal), plus
 *   ownDrone for the owner's last-known markers.
 * Stealth (submarine/mine) is revealed ONLY by a drone, a friendly
 * destroyer's sonar, or the post-firing window — never by the
 * territory halo, a generic vision bubble, or the delayed
 * satellite picture (slice A, item 7).
 *
 * Slice A (2026-12-30, "fog more open/legible"): the old fog only
 * cleared exact own territory plus small unit bubbles (25–55), so
 * even neighbours were dark. Now own/allied territory projects a
 * wide halo (territoryVisionRadius: neighbours/continent visible,
 * only the far side dark, gradient falloff), unit bubbles are
 * scaled up client-side (clientVisionRadius), and FogPass darkens
 * lightly. The engine radii in Recon.ts are unchanged — this is
 * presentation/information tuning on the client only.
 */

export const VISION_CELL = 4;

/**
 * How far (tiles) vision reaches beyond own/allied territory:
 * 38% of the map's short side, clamped to [280, 560]. A 2000×1000
 * map gets 380 — neighbours and the home continent are visible,
 * the far side of the map stays fogged. Computed from the map
 * size so small maps are not fully revealed and huge maps keep a
 * dark far side.
 */
export function territoryVisionRadius(mapW: number, mapH: number): number {
  return Math.round(Math.min(560, Math.max(280, 0.38 * Math.min(mapW, mapH))));
}

/** Client scale for ordinary unit/structure vision bubbles. */
export const UNIT_VISION_SCALE = 2.4;
/** Client scale for the drone's live bubble (70–90 → 112–144). */
export const DRONE_VISION_SCALE = 1.6;

/**
 * Vision radius the client actually stamps for a friendly unit:
 * engine radius (Recon.ts) scaled up so the fog reads open around
 * your forces. The satellite keeps its real footprint (140–220,
 * delayed — scaling it would erase the delay's price); the drone
 * scales less than surface units so its edge stays the live
 * submarine reveal, not raw area.
 */
export function clientVisionRadius(unitType: string, level = 1): number {
  const base = unitVisionRadius(unitType, level);
  if (base <= 0) return 0;
  if (unitType === UT_SATELLITE) return base;
  if (unitType === UT_DRONE) return Math.round(base * DRONE_VISION_SCALE);
  return Math.round(base * UNIT_VISION_SCALE);
}

/** Ticks between territory-halo rebuilds (territory moves slowly). */
export const HALO_REBUILD_TICKS = 8;

export interface VisionTrackerOptions {
  /** Destroyer sonar range (config.destroyerSonarRange()). */
  sonarRange?: number;
  /** Destroyer AA range (config.destroyerAaRange()). */
  destroyerAaRange?: number;
  /** SAM range by level (config.samRange(level)). */
  samRange?: (level: number) => number;
}

export interface LastKnownMarker {
  unitId: number;
  x: number;
  y: number;
  /** 0 = just lost, 1 = about to expire. */
  ageFrac: number;
}

interface SatelliteSample {
  tick: number;
  x: number;
  y: number;
  level: number;
}

export class VisionTracker {
  readonly gridW: number;
  readonly gridH: number;
  /** Quarter-res vision grid (255 = seen), uploaded by FogPass. */
  readonly visionGrid: Uint8Array;
  /** Cached territory halo (gradient), merged into visionGrid. */
  private haloGrid: Uint8Array;
  private haloDist: Float32Array;
  private haloTick = -Infinity;
  private haloDirty = true;
  /** Territory halo radius for this map, in tiles. */
  readonly haloRadius: number;
  private droneGrid: Uint8Array;
  private ownDroneGrid: Uint8Array;
  private sonarRange: number;
  private destroyerAaRange: number;
  private samRange: (level: number) => number;

  private enabled = false;
  private localPlayerID = 0;
  private friendlyOwners: ReadonlySet<number> = new Set();
  private tileOwner: (pos: number) => number = () => 0;
  private lastTick = -1;
  private satelliteHistory = new Map<number, SatelliteSample[]>();
  private currentlySeenSubs = new Set<number>();
  private lastKnown = new Map<
    number,
    { x: number; y: number; seenTick: number }
  >();
  /** Viewer SAM/destroyer-AA revealers for enemy drones. */
  private droneRevealers: { x: number; y: number; r: number }[] = [];
  /** Friendly destroyer sonar positions (sub/mine reveal). */
  private sonarPositions: { x: number; y: number }[] = [];

  constructor(
    private mapW: number,
    private mapH: number,
    options: VisionTrackerOptions = {},
  ) {
    this.gridW = Math.ceil(mapW / VISION_CELL);
    this.gridH = Math.ceil(mapH / VISION_CELL);
    const n = this.gridW * this.gridH;
    this.visionGrid = new Uint8Array(n);
    this.haloGrid = new Uint8Array(n);
    this.haloDist = new Float32Array(n);
    this.haloRadius = territoryVisionRadius(mapW, mapH);
    this.droneGrid = new Uint8Array(n);
    this.ownDroneGrid = new Uint8Array(n);
    // Defaults mirror Config (destroyerSonarRange 95,
    // destroyerAaRange 40, samRange 150 - 480/(level+5)); the
    // renderer injects the real config values.
    this.sonarRange = options.sonarRange ?? 95;
    this.destroyerAaRange = options.destroyerAaRange ?? 40;
    this.samRange =
      options.samRange ??
      ((level: number) => 150 - 480 / (Math.max(1, level) + 5));
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) this.haloDirty = true;
  }

  isEnabled(): boolean {
    return this.enabled && this.localPlayerID > 0;
  }

  setLocalPlayer(id: number): void {
    if (id !== this.localPlayerID) this.haloDirty = true;
    this.localPlayerID = id;
  }

  setFriendlyOwners(friendly: ReadonlySet<number>): void {
    this.friendlyOwners = friendly;
    this.haloDirty = true;
  }

  setTileOwnerLookup(fn: (pos: number) => number): void {
    this.tileOwner = fn;
  }

  private isFriendly(ownerID: number): boolean {
    return ownerID === this.localPlayerID || this.friendlyOwners.has(ownerID);
  }

  private stamp(grid: Uint8Array, x: number, y: number, radius: number): void {
    const r = radius / VISION_CELL;
    const cx = x / VISION_CELL;
    const cy = y / VISION_CELL;
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(this.gridW - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(this.gridH - 1, Math.ceil(cy + r));
    const rSq = r * r;
    for (let gy = y0; gy <= y1; gy++) {
      const dy = gy + 0.5 - cy;
      const row = gy * this.gridW;
      for (let gx = x0; gx <= x1; gx++) {
        const dx = gx + 0.5 - cx;
        if (dx * dx + dy * dy <= rSq) grid[row + gx] = 255;
      }
    }
  }

  private covers(grid: Uint8Array, x: number, y: number): boolean {
    const gx = Math.floor(x / VISION_CELL);
    const gy = Math.floor(y / VISION_CELL);
    if (gx < 0 || gy < 0 || gx >= this.gridW || gy >= this.gridH) return false;
    return grid[gy * this.gridW + gx]! > 0;
  }

  /**
   * Rebuild the territory halo: seed quarter-res cells whose centre
   * tile is own/allied, then a two-pass chamfer distance transform
   * (O(grid), no per-tile scan) gives every cell's distance to the
   * nearest friendly territory. Cells within haloRadius get a
   * gradient value (255 at the border → 0 at the edge) so the fog
   * fades in instead of ending at a hard circle. Cached for
   * HALO_REBUILD_TICKS; territory changes show within ~1s.
   */
  private rebuildHalo(tick: number): void {
    this.haloTick = tick;
    this.haloDirty = false;
    const { gridW, gridH, haloDist, haloGrid } = this;
    const INF = 1e9;
    haloDist.fill(INF);
    for (let gy = 0; gy < gridH; gy++) {
      const ty = Math.min(this.mapH - 1, gy * VISION_CELL + VISION_CELL / 2);
      const row = gy * gridW;
      for (let gx = 0; gx < gridW; gx++) {
        const tx = Math.min(this.mapW - 1, gx * VISION_CELL + VISION_CELL / 2);
        if (this.isFriendly(this.tileOwner(ty * this.mapW + tx))) {
          haloDist[row + gx] = 0;
        }
      }
    }
    const diag = Math.SQRT2;
    // Forward pass: left / up-left / up / up-right.
    for (let gy = 0; gy < gridH; gy++) {
      const row = gy * gridW;
      for (let gx = 0; gx < gridW; gx++) {
        const i = row + gx;
        let d = haloDist[i]!;
        if (d === 0) continue;
        if (gx > 0) d = Math.min(d, haloDist[i - 1]! + 1);
        if (gy > 0) {
          d = Math.min(d, haloDist[i - gridW]! + 1);
          if (gx > 0) d = Math.min(d, haloDist[i - gridW - 1]! + diag);
          if (gx < gridW - 1) d = Math.min(d, haloDist[i - gridW + 1]! + diag);
        }
        haloDist[i] = d;
      }
    }
    // Backward pass: right / down-right / down / down-left.
    for (let gy = gridH - 1; gy >= 0; gy--) {
      const row = gy * gridW;
      for (let gx = gridW - 1; gx >= 0; gx--) {
        const i = row + gx;
        let d = haloDist[i]!;
        if (d === 0) continue;
        if (gx < gridW - 1) d = Math.min(d, haloDist[i + 1]! + 1);
        if (gy < gridH - 1) {
          d = Math.min(d, haloDist[i + gridW]! + 1);
          if (gx < gridW - 1) d = Math.min(d, haloDist[i + gridW + 1]! + diag);
          if (gx > 0) d = Math.min(d, haloDist[i + gridW - 1]! + diag);
        }
        haloDist[i] = d;
      }
    }
    const radiusCells = this.haloRadius / VISION_CELL;
    for (let i = 0; i < haloGrid.length; i++) {
      const d = haloDist[i]!;
      if (d >= radiusCells) {
        haloGrid[i] = 0;
      } else {
        const frac = d / radiusCells;
        haloGrid[i] = Math.round(255 * (1 - frac * frac));
      }
    }
  }

  /**
   * Rebuild vision from the current unit map. Called by the
   * renderer at most every other tick; `tick` is the game tick.
   */
  update(units: ReadonlyMap<number, UnitState>, tick: number): void {
    this.lastTick = tick;
    this.visionGrid.fill(0);
    this.droneGrid.fill(0);
    this.ownDroneGrid.fill(0);
    this.droneRevealers.length = 0;
    this.sonarPositions.length = 0;
    if (!this.isEnabled()) return;

    // Territory halo first (gradient); unit stamps write 255 over it.
    if (
      this.haloDirty ||
      tick < this.haloTick ||
      tick - this.haloTick >= HALO_REBUILD_TICKS
    ) {
      this.rebuildHalo(tick);
    }
    this.visionGrid.set(this.haloGrid);

    const seenSatellites = new Set<number>();
    const enemySubs: UnitState[] = [];

    for (const unit of units.values()) {
      if (!unit.isActive) continue;
      const x = unit.pos % this.mapW;
      const y = (unit.pos - x) / this.mapW;
      if (!this.isFriendly(unit.ownerID)) {
        if (unit.unitType === UT_SUBMARINE) enemySubs.push(unit);
        continue;
      }
      // Viewer counters that reveal an enemy drone: SAM radius
      // (config.samRange(level)) and destroyer AA
      // (config.destroyerAaRange()).
      if (unit.unitType === UT_SAM_LAUNCHER && !unit.underConstruction) {
        this.droneRevealers.push({ x, y, r: this.samRange(unit.level) });
      } else if (unit.unitType === UT_DESTROYER) {
        this.droneRevealers.push({ x, y, r: this.destroyerAaRange });
        if (!unit.underConstruction) this.sonarPositions.push({ x, y });
      }
      if (unit.underConstruction) continue;
      const radius = clientVisionRadius(unit.unitType, unit.level);
      if (radius <= 0) continue;
      if (unit.unitType === UT_SATELLITE) {
        seenSatellites.add(unit.id);
        let history = this.satelliteHistory.get(unit.id);
        if (history === undefined) {
          history = [];
          this.satelliteHistory.set(unit.id, history);
        }
        history.push({ tick, x, y, level: unit.level });
        // Delayed picture: stamp where it WAS delayTicks ago.
        const delay = satelliteDelayTicks(unit.level);
        const targetTick = tick - delay;
        let sample: SatelliteSample | undefined;
        for (let i = history.length - 1; i >= 0; i--) {
          if (history[i]!.tick <= targetTick) {
            sample = history[i];
            break;
          }
        }
        // Prune samples older than the delay window (keep one).
        while (history.length > 1 && history[1]!.tick <= targetTick) {
          history.shift();
        }
        if (sample !== undefined) {
          this.stamp(this.visionGrid, sample.x, sample.y, radius);
        }
        continue;
      }
      this.stamp(this.visionGrid, x, y, radius);
      if (unit.unitType === UT_DESTROYER) {
        // Sonar disc clears the fog too (item 7): an enemy sub
        // inside sonar must render clearly, not as a sprite under
        // dark fog just because the vision bubble used to be
        // smaller than the sonar range.
        this.stamp(this.visionGrid, x, y, this.sonarRange);
      }
      if (unit.unitType === UT_DRONE) {
        this.stamp(this.droneGrid, x, y, radius);
        if (unit.ownerID === this.localPlayerID) {
          this.stamp(this.ownDroneGrid, x, y, radius);
        }
      }
    }

    // Satellites that vanished (deleted) drop their history.
    for (const id of this.satelliteHistory.keys()) {
      if (!seenSatellites.has(id)) this.satelliteHistory.delete(id);
    }

    // Last-known submarine markers: ONLY the drone owner's. A sub
    // under an own drone (live, no delay) refreshes its marker;
    // after losing contact the marker stays ~30s, then expires.
    const aliveSubIds = new Set<number>();
    this.currentlySeenSubs.clear();
    for (const sub of enemySubs) {
      aliveSubIds.add(sub.id);
      const x = sub.pos % this.mapW;
      const y = (sub.pos - x) / this.mapW;
      if (this.covers(this.ownDroneGrid, x, y)) {
        this.lastKnown.set(sub.id, { x, y, seenTick: tick });
        this.currentlySeenSubs.add(sub.id);
      }
    }
    for (const [id, marker] of this.lastKnown) {
      if (
        !aliveSubIds.has(id) ||
        tick - marker.seenTick > LAST_KNOWN_SUB_TICKS
      ) {
        this.lastKnown.delete(id);
      }
    }
  }

  /** Enemy submarine currently under an own/allied drone (live). */
  droneCovers(unit: UnitState): boolean {
    if (!this.isEnabled()) return false;
    const x = unit.pos % this.mapW;
    const y = (unit.pos - x) / this.mapW;
    return this.covers(this.droneGrid, x, y);
  }

  /**
   * Enemy stealth unit inside a friendly destroyer's sonar
   * (config.destroyerSonarRange()): visible while inside, hidden
   * again the moment it leaves (item 7). Exact Euclidean check,
   * not the quarter-res grid, so the edge matches the sonar ring
   * drawn for a selected destroyer.
   */
  sonarCovers(unit: UnitState): boolean {
    if (!this.isEnabled()) return false;
    const x = unit.pos % this.mapW;
    const y = (unit.pos - x) / this.mapW;
    const rangeSq = this.sonarRange * this.sonarRange;
    return this.sonarPositions.some((d) => {
      const dx = d.x - x;
      const dy = d.y - y;
      return dx * dx + dy * dy <= rangeSq;
    });
  }

  /**
   * Fog visibility for one unit. Own/allied always visible;
   * spectator / fog off sees everything. Enemy satellite never
   * renders (unkillable orbit, no counterplay in seeing it);
   * enemy drone renders only inside the viewer's SAM/AA reach
   * (camouflaged otherwise); stealth (sub/mine) is revealed ONLY
   * by an own/allied drone (live), a friendly destroyer's sonar,
   * or the post-firing window — never by the territory halo, a
   * generic vision bubble, own territory, or the delayed
   * satellite. Everything else is seen inside the vision grid
   * (territory halo + unit bubbles + satellite footprint) or on
   * own/allied territory.
   */
  isUnitVisible(unit: UnitState): boolean {
    if (!this.isEnabled()) return true;
    if (this.isFriendly(unit.ownerID)) return true;
    if (unit.unitType === UT_SATELLITE) return false;
    const x = unit.pos % this.mapW;
    const y = (unit.pos - x) / this.mapW;
    if (unit.unitType === UT_DRONE) {
      return this.droneRevealers.some((r) => {
        const dx = r.x - x;
        const dy = r.y - y;
        return dx * dx + dy * dy <= r.r * r.r;
      });
    }
    if (unit.unitType === UT_SUBMARINE || unit.unitType === UT_NAVAL_MINE) {
      if (this.covers(this.droneGrid, x, y)) return true;
      if (this.lastTick - (unit.lastCombatTick ?? -10000) <= 100) return true;
      return this.sonarCovers(unit);
    }
    // Own/allied territory is always seen (exact tile owner).
    if (this.isFriendly(this.tileOwner(unit.pos))) return true;
    return this.covers(this.visionGrid, x, y);
  }

  /** Last-known submarine markers for the drone owner (~30s). */
  markers(tick: number): LastKnownMarker[] {
    if (!this.isEnabled()) return [];
    const out: LastKnownMarker[] = [];
    for (const [unitId, marker] of this.lastKnown) {
      if (this.currentlySeenSubs.has(unitId)) continue;
      const age = tick - marker.seenTick;
      if (age <= 0 || age > LAST_KNOWN_SUB_TICKS) continue;
      out.push({
        unitId,
        x: marker.x,
        y: marker.y,
        ageFrac: age / LAST_KNOWN_SUB_TICKS,
      });
    }
    return out;
  }

  get tick(): number {
    return this.lastTick;
  }
}
