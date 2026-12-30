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
 * Three grids:
 * - vision: everything, satellite delayed footprint included.
 * - live: everything EXCEPT satellite (submarines/mines/drones
 *   are only revealed by live eyes — a delayed satellite picture
 *   never reveals stealth).
 * - drone: own+allied drones only (live submarine reveal), plus
 *   ownDrone for the owner's last-known markers.
 */

export const VISION_CELL = 4;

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
  private liveGrid: Uint8Array;
  private droneGrid: Uint8Array;
  private ownDroneGrid: Uint8Array;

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
  /** Friendly destroyer sonar positions (sub/mine reveal, 95). */
  private sonarPositions: { x: number; y: number }[] = [];

  constructor(
    private mapW: number,
    mapH: number,
  ) {
    this.gridW = Math.ceil(mapW / VISION_CELL);
    this.gridH = Math.ceil(mapH / VISION_CELL);
    const n = this.gridW * this.gridH;
    this.visionGrid = new Uint8Array(n);
    this.liveGrid = new Uint8Array(n);
    this.droneGrid = new Uint8Array(n);
    this.ownDroneGrid = new Uint8Array(n);
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
  }

  isEnabled(): boolean {
    return this.enabled && this.localPlayerID > 0;
  }

  setLocalPlayer(id: number): void {
    this.localPlayerID = id;
  }

  setFriendlyOwners(friendly: ReadonlySet<number>): void {
    this.friendlyOwners = friendly;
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
   * Rebuild vision from the current unit map. Called by the
   * renderer at most every other tick; `tick` is the game tick.
   */
  update(units: ReadonlyMap<number, UnitState>, tick: number): void {
    this.lastTick = tick;
    this.visionGrid.fill(0);
    this.liveGrid.fill(0);
    this.droneGrid.fill(0);
    this.ownDroneGrid.fill(0);
    this.droneRevealers.length = 0;
    this.sonarPositions.length = 0;
    if (!this.isEnabled()) return;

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
      // (samRange(level) = 150 - 480/(level+5)) and destroyer AA.
      if (unit.unitType === UT_SAM_LAUNCHER && !unit.underConstruction) {
        this.droneRevealers.push({
          x,
          y,
          r: 150 - 480 / (Math.max(1, unit.level) + 5),
        });
      } else if (unit.unitType === UT_DESTROYER) {
        this.droneRevealers.push({ x, y, r: 40 });
        if (!unit.underConstruction) this.sonarPositions.push({ x, y });
      }
      if (unit.underConstruction) continue;
      const radius = unitVisionRadius(unit.unitType, unit.level);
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
      this.stamp(this.liveGrid, x, y, radius);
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
   * Fog visibility for one unit. Own/allied always visible;
   * spectator / fog off sees everything. Enemy satellite never
   * renders (unkillable orbit, no counterplay in seeing it);
   * enemy drone renders only inside the viewer's SAM/AA reach
   * (camouflaged otherwise); stealth (sub/mine) needs LIVE vision
   * (never the delayed satellite) — sonar/fired-reveal stay with
   * StealthVisibility, which the passes OR with droneCovers().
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
    // Own/allied territory is always seen (exact tile owner).
    if (this.isFriendly(this.tileOwner(unit.pos))) return true;
    if (unit.unitType === UT_SUBMARINE || unit.unitType === UT_NAVAL_MINE) {
      // Live eyes only (never the delayed satellite), plus the
      // established stealth counters: destroyer sonar (95, wider
      // than the destroyer's vision bubble) and the post-firing
      // reveal window.
      if (this.covers(this.liveGrid, x, y)) return true;
      if (this.lastTick - (unit.lastCombatTick ?? -10000) <= 100) return true;
      return this.sonarPositions.some((d) => {
        const dx = d.x - x;
        const dy = d.y - y;
        return dx * dx + dy * dy <= 95 * 95;
      });
    }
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
