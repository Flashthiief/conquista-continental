/**
 * CombatFx — client-side war-animation detector.
 *
 * Torpedoes are real fuel-limited homing projectiles in the engine
 * (slice B) but have no unit to render, so this detector watches the
 * unit state the client already receives each tick and synthesizes
 * the animation from observable transitions:
 *
 *   - torpedo launch (the shooter's `weaponReadyTick` jumping by its
 *     torpedo reload, target = a ship) → torpedo wake flown at the
 *     engine's speed/fuel numbers, ending at the predicted intercept
 *     — or dying short in the water when the target flees from the
 *     range limit and the fuel runs out, exactly as the engine
 *     resolves it; the explosion then comes from the health drop;
 *   - health drop (+ the attacker's `targetUnitId`) → explosion, or
 *     a synthesized torpedo flight when no launch was observed
 *     (joined mid-flight, destroyer cannon);
 *   - a mine vanishing next to a ship that just lost health → mine
 *     explosion; a mine appearing → launch ripple; a mine swept by a
 *     destroyer → splash + tracer;
 *   - shells / carrier planes moving → tracer / contrail segments, and
 *     a dashed, bowed route line for the plane that flips from its
 *     target to the nearest friendly carrier once it turns back, so the
 *     sortie reads as ida E volta without any new engine API;
 *   - damaged ships → periodic smoke; moving warships/specials → wake.
 *
 * Pure logic, no GL: CombatFxPass feeds it units and renders the events.
 * Stealth: the caller passes an `isHidden` predicate (sonar rules); a
 * hidden submarine's torpedo starts partway to the target so the wake
 * is visible without leaking the boat's exact position, and hidden
 * units emit no wake/smoke/ripple at all.
 */

import type { UnitState } from "../../types";
import {
  UT_AIRCRAFT_CARRIER,
  UT_BOMBER,
  UT_CARRIER_PLANE,
  UT_DESTROYER,
  UT_FIGHTER,
  UT_NAVAL_MINE,
  UT_SHELL,
  UT_SUBMARINE,
  UT_TRADE_SHIP,
  UT_TRANSPORT,
  UT_WARSHIP,
} from "../../types";

export const CombatFxKind = {
  Torpedo: 0,
  Tracer: 1,
  Explosion: 2,
  Smoke: 3,
  Ripple: 4,
  Contrail: 5,
  Route: 6,
  Muzzle: 7,
  DepthCharge: 8,
  Wake: 9,
} as const;
export type CombatFxKind = (typeof CombatFxKind)[keyof typeof CombatFxKind];

export interface CombatFxEvent {
  kind: CombatFxKind;
  /** Segment start (or point centre), world tiles. */
  x1: number;
  y1: number;
  /** Segment end; equals start for point effects. */
  x2: number;
  y2: number;
  /** Ms from `now` until the effect starts (explosion on arrival). */
  delayMs: number;
  durationMs: number;
  /** Effect radius / half-width in world tiles (shader enforces a
   *  minimum on-screen size so it reads at normal zoom). */
  size: number;
  seed: number;
}

interface PrevUnit {
  type: string;
  ownerID: number;
  x: number;
  y: number;
  health: number | null;
  active: boolean;
  underConstruction: boolean;
  lastCombatTick: number;
  weaponReadyTick: number;
  targetUnitId: number | null;
}

interface PlaneTrack {
  returning: boolean;
  lastTargetDist: number;
  /** Ticks in a row the distance to the target grew. */
  awayTicks: number;
}

const ATTACKER_TYPES: ReadonlySet<string> = new Set([
  UT_SUBMARINE,
  UT_DESTROYER,
  UT_WARSHIP,
  UT_AIRCRAFT_CARRIER,
  UT_CARRIER_PLANE,
  UT_FIGHTER,
  UT_BOMBER,
]);

/** Units whose disappearance means "destroyed" — sunk ships and
 *  shot-down land aircraft (transport/trade vanish or change owner
 *  for peaceful reasons, so they are excluded). */
const SINKABLE_TYPES: ReadonlySet<string> = new Set([
  UT_WARSHIP,
  UT_SUBMARINE,
  UT_DESTROYER,
  UT_AIRCRAFT_CARRIER,
  UT_FIGHTER,
  UT_BOMBER,
]);

const WAKE_TYPES: ReadonlyMap<string, number> = new Map([
  [UT_WARSHIP, 2.2],
  [UT_DESTROYER, 2.6],
  [UT_SUBMARINE, 2.4],
  [UT_AIRCRAFT_CARRIER, 3.6],
  [UT_TRADE_SHIP, 1.6],
  [UT_TRANSPORT, 1.8],
]);

const SMOKE_TYPES: ReadonlySet<string> = new Set([
  UT_WARSHIP,
  UT_SUBMARINE,
  UT_DESTROYER,
  UT_AIRCRAFT_CARRIER,
  UT_FIGHTER,
  UT_BOMBER,
  UT_TRADE_SHIP,
  UT_TRANSPORT,
]);

/** Hard cap per tick so a huge battle cannot flood the GPU buffer;
 *  combat events are emitted before wake/smoke, which get trimmed. */
export const MAX_COMBAT_FX_PER_TICK = 420;

/**
 * Fraction of a torpedo event's duration at which the head reaches
 * the target in the shader (`prog = min(1, t * 1.18)` in
 * combat-fx.frag.glsl, so arrival is t = 1/1.18 ≈ 0.847). The
 * explosion is delayed to this instant — not to the full duration:
 * before (29/12 noite) the head arrived, sat on the hull, and the
 * whole effect was discarded at t=1 before the explosion started,
 * so the torpedo read as vanishing just before connecting.
 */
export const TORPEDO_ARRIVAL_FRACTION = 1 / 1.18;

/**
 * Engine torpedo numbers (Config.torpedoSpeed /
 * torpedoMaxTravelDistance, slice B), mirrored here so the wake
 * flies and dies exactly where the engine torpedo does: 10/3
 * tiles/tick (30ms/tile), fuel 1.2x the 75-tile launch range =
 * 90 tiles (~2.7s). A ship fleeing from the range limit outruns
 * the fuel and the wake ends short of it, with no explosion.
 */
export const TORPEDO_SPEED_TILES_PER_TICK = 10 / 3;
export const TORPEDO_FUEL_TILES = 90;

/**
 * Torpedo event duration for a run of `distTiles`: the head must
 * arrive at the engine flight time (30ms/tile), and the shader
 * puts arrival at TORPEDO_ARRIVAL_FRACTION of the duration, so
 * duration = flight / fraction. Floor keeps a point-blank shot
 * readable; cap is a full-fuel run.
 */
export function torpedoFlightMs(distTiles: number): number {
  return clamp(
    (distTiles * 30) / TORPEDO_ARRIVAL_FRACTION,
    420,
    (TORPEDO_FUEL_TILES * 30) / TORPEDO_ARRIVAL_FRACTION,
  );
}

/** Ship hulls a torpedo can be launched at (launch detection). */
const TORPEDO_TARGET_TYPES: ReadonlySet<string> = new Set([
  UT_WARSHIP,
  UT_AIRCRAFT_CARRIER,
  UT_DESTROYER,
  UT_SUBMARINE,
  UT_TRADE_SHIP,
  UT_TRANSPORT,
]);

const clamp = (v: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, v));

export class CombatFxDetector {
  private prev = new Map<number, PrevUnit>();
  private planes = new Map<number, PlaneTrack>();
  private lastSmokeAt = new Map<number, number>();
  /** Torpedo launches already drawn, key attacker:victim -> expiry
   *  ms; the impact health drop then draws only the explosion. */
  private torpedoLaunches = new Map<string, number>();
  private seeded = false;
  private seedCounter = 1;

  constructor(
    private mapW: number,
    private maxHealth: (unitType: string) => number | null,
  ) {}

  reset(): void {
    this.prev.clear();
    this.planes.clear();
    this.lastSmokeAt.clear();
    this.torpedoLaunches.clear();
    this.seeded = false;
  }

  private xy(unit: UnitState): { x: number; y: number } {
    const x = unit.pos % this.mapW;
    return { x: x + 0.5, y: (unit.pos - x) / this.mapW + 0.5 };
  }

  private nextSeed(): number {
    // Deterministic-ish variation without Math.random in the hot path.
    this.seedCounter = (this.seedCounter * 1103515245 + 12345) & 0x7fffffff;
    return (this.seedCounter % 1000) / 1000;
  }

  observe(
    units: Map<number, UnitState>,
    nowMs: number,
    isHidden: (unit: UnitState) => boolean,
  ): CombatFxEvent[] {
    const events: CombatFxEvent[] = [];
    const ambient: CombatFxEvent[] = []; // wake/smoke, trimmed first
    const push = (
      kind: CombatFxKind,
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      delayMs: number,
      durationMs: number,
      size: number,
    ) => {
      events.push({
        kind,
        x1,
        y1,
        x2,
        y2,
        delayMs,
        durationMs,
        size,
        seed: this.nextSeed(),
      });
    };

    // First observation only seeds state: joining mid-battle (or a
    // replay seek) must not burst a ripple/explosion per existing unit.
    if (!this.seeded) {
      this.seeded = true;
      this.snapshot(units);
      return events;
    }

    // Index plausible attackers by the unit they are targeting.
    const attackersByTarget = new Map<number, UnitState[]>();
    const carriers: UnitState[] = [];
    for (const unit of units.values()) {
      if (!unit.isActive) continue;
      if (unit.unitType === UT_AIRCRAFT_CARRIER) carriers.push(unit);
      if (unit.targetUnitId !== null && ATTACKER_TYPES.has(unit.unitType)) {
        const list = attackersByTarget.get(unit.targetUnitId);
        if (list) list.push(unit);
        else attackersByTarget.set(unit.targetUnitId, [unit]);
      }
    }
    const pickAttacker = (
      victimId: number,
      victimOwner: number,
      vx: number,
      vy: number,
    ): UnitState | undefined => {
      const list = attackersByTarget.get(victimId);
      if (!list) return undefined;
      let best: UnitState | undefined;
      let bestDist = Infinity;
      for (const a of list) {
        if (a.ownerID === victimOwner) continue;
        const p = this.xy(a);
        const d = (p.x - vx) ** 2 + (p.y - vy) ** 2;
        if (d < bestDist) {
          bestDist = d;
          best = a;
        }
      }
      return best;
    };

    // Mines that vanished this tick (exploded or swept).
    const vanishedMines: { id: number; prev: PrevUnit }[] = [];
    for (const [id, prev] of this.prev) {
      const cur = units.get(id);
      if (prev.type === UT_NAVAL_MINE && prev.active && !cur?.isActive) {
        vanishedMines.push({ id, prev });
      }
    }
    const mineExplained = new Set<number>();

    const explosionAt = (
      x: number,
      y: number,
      delayMs: number,
      size: number,
    ) => {
      push(CombatFxKind.Explosion, x, y, x, y, delayMs, 620, size);
      push(CombatFxKind.Ripple, x, y, x, y, delayMs, 700, size * 1.05);
    };

    // ---- Torpedo launches (slice B) -----------------------------------
    // The engine torpedo flies for real (speed/fuel above); the
    // launch is observable as the shooter's weaponReadyTick
    // jumping by its torpedo reload (submarine: any increase, it
    // has no other weapon; destroyer: >= 30 ticks, its cannon
    // reload is 10 and never extends a torpedo reload) with a
    // ship as targetUnitId. Draw the wake now, ending at the
    // predicted intercept — or short of a fleeing hull when the
    // intercept needs more travel than the fuel allows, matching
    // the engine fizzle. The explosion comes from the impact
    // health drop (suppressed duplicate torpedo in handleHit).
    for (const unit of units.values()) {
      if (!unit.isActive || unit.underConstruction) continue;
      if (unit.unitType !== UT_SUBMARINE && unit.unitType !== UT_DESTROYER) {
        continue;
      }
      const prev = this.prev.get(unit.id);
      if (!prev) continue;
      const readyDelta = (unit.weaponReadyTick ?? 0) - prev.weaponReadyTick;
      const launched =
        unit.unitType === UT_SUBMARINE ? readyDelta > 0 : readyDelta >= 30;
      if (!launched || unit.targetUnitId === null) continue;
      const target = units.get(unit.targetUnitId);
      if (
        !target?.isActive ||
        target.ownerID === unit.ownerID ||
        !TORPEDO_TARGET_TYPES.has(target.unitType)
      ) {
        continue;
      }
      const a = this.xy(unit);
      const v = this.xy(target);
      const vPrev = this.prev.get(target.id);
      let velX = vPrev ? v.x - vPrev.x : 0;
      let velY = vPrev ? v.y - vPrev.y : 0;
      const velMag = Math.hypot(velX, velY);
      if (velMag > 1.5) {
        velX = (velX / velMag) * 1.5;
        velY = (velY / velMag) * 1.5;
      }
      // Intercept: |V + vel*t - A| = speed*t, smallest t >= 0.
      const rx = v.x - a.x;
      const ry = v.y - a.y;
      const speed = TORPEDO_SPEED_TILES_PER_TICK;
      const qa = velX * velX + velY * velY - speed * speed;
      const qb = 2 * (rx * velX + ry * velY);
      const qc = rx * rx + ry * ry;
      let interceptTicks = Infinity;
      const disc = qb * qb - 4 * qa * qc;
      if (disc >= 0 && qa !== 0) {
        for (const t of [
          (-qb - Math.sqrt(disc)) / (2 * qa),
          (-qb + Math.sqrt(disc)) / (2 * qa),
        ]) {
          if (t >= 0 && t < interceptTicks) interceptTicks = t;
        }
      }
      const fuelTicks = TORPEDO_FUEL_TILES / speed;
      let endX: number;
      let endY: number;
      let travelTiles: number;
      if (interceptTicks * speed <= TORPEDO_FUEL_TILES) {
        endX = v.x + velX * interceptTicks;
        endY = v.y + velY * interceptTicks;
        travelTiles = interceptTicks * speed;
      } else {
        // Fuel runs out first: wake dies at full fuel travel
        // toward where the hull will be then — short of it.
        const aimX = v.x + velX * fuelTicks - a.x;
        const aimY = v.y + velY * fuelTicks - a.y;
        const aimDist = Math.hypot(aimX, aimY) || 1;
        endX = a.x + (aimX / aimDist) * TORPEDO_FUEL_TILES;
        endY = a.y + (aimY / aimDist) * TORPEDO_FUEL_TILES;
        travelTiles = TORPEDO_FUEL_TILES;
      }
      // Hidden submarine: wake surfaces partway (no position leak),
      // covering the remaining run in the remaining flight time.
      const t = unit.unitType === UT_SUBMARINE && isHidden(unit) ? 0.45 : 0;
      const sx = a.x + (endX - a.x) * t;
      const sy = a.y + (endY - a.y) * t;
      if (unit.unitType === UT_DESTROYER) {
        push(CombatFxKind.Muzzle, a.x, a.y, a.x, a.y, 0, 160, 4.5);
      }
      push(
        target.unitType === UT_SUBMARINE
          ? CombatFxKind.DepthCharge
          : CombatFxKind.Torpedo,
        sx,
        sy,
        endX,
        endY,
        0,
        torpedoFlightMs(travelTiles * (1 - t)),
        unit.unitType === UT_SUBMARINE ? 4.4 : 4.2,
      );
      this.torpedoLaunches.set(
        `${unit.id}:${target.id}`,
        nowMs + travelTiles * 30 + 600,
      );
    }
    // Prune expired launch records occasionally.
    if (this.torpedoLaunches.size > 64) {
      for (const [key, expiry] of this.torpedoLaunches) {
        if (expiry < nowMs) this.torpedoLaunches.delete(key);
      }
    }

    // ---- Damage: health drops and sinkings -----------------------------
    const handleHit = (
      victimId: number,
      victimType: string,
      victimOwner: number,
      vx: number,
      vy: number,
      damageFrac: number,
      sunk: boolean,
      velX = 0,
      velY = 0,
    ) => {
      const boomSize = clamp(6 + damageFrac * 14, 6, 13) + (sunk ? 3 : 0);
      // Cap the lead velocity at a real hull speed (ships step at
      // most one tile per tick, diagonal ≈1.41). Online, a laggy
      // tick batch makes the observed displacement span several
      // ticks; leading with it raw overshot the hull by many tiles
      // and the torpedo/explosion landed on empty water past the
      // target — "some antes de conectar" (29/12 noite).
      const velMag = Math.hypot(velX, velY);
      if (velMag > 1.5) {
        velX = (velX / velMag) * 1.5;
        velY = (velY / velMag) * 1.5;
      }
      const attacker = pickAttacker(victimId, victimOwner, vx, vy);
      if (attacker) {
        // Torpedo launch already drawn (slice B): this health drop
        // is the impact (or cannon fire during the run) — explosion
        // on the hull now, no second synthesized torpedo.
        if (
          (attacker.unitType === UT_SUBMARINE ||
            attacker.unitType === UT_DESTROYER) &&
          (this.torpedoLaunches.get(`${attacker.id}:${victimId}`) ?? 0) >= nowMs
        ) {
          explosionAt(vx, vy, 0, boomSize);
          return;
        }
        const a = this.xy(attacker);
        const dist = Math.hypot(vx - a.x, vy - a.y);
        switch (attacker.unitType) {
          case UT_SUBMARINE: {
            // Hidden boat: the wake surfaces partway to the target.
            // Lead the moving hull (29/12j): damage is instant in
            // the engine and this flight is synthesized after the
            // hit, so aiming at the victim's old tile made the
            // torpedo arrive at empty water and vanish "as if
            // blocked" (Matheus). Aim where the hull will be when
            // the wake gets there; explosion lands on it.
            const t = isHidden(attacker) ? 0.45 : 0;
            const sx = a.x + (vx - a.x) * t;
            const sy = a.y + (vy - a.y) * t;
            const flight = torpedoFlightMs(dist * (1 - t));
            const arrival = flight * TORPEDO_ARRIVAL_FRACTION;
            const lead = Math.min(
              arrival / 100,
              10 / Math.max(Math.hypot(velX, velY), 0.001),
            );
            const lx = vx + velX * lead;
            const ly = vy + velY * lead;
            push(CombatFxKind.Torpedo, sx, sy, lx, ly, 0, flight, 4.4);
            explosionAt(lx, ly, arrival, boomSize);
            return;
          }
          case UT_DESTROYER: {
            push(CombatFxKind.Muzzle, a.x, a.y, a.x, a.y, 0, 160, 4.5);
            if (victimType === UT_SUBMARINE) {
              const flight = clamp(dist * 22, 340, 640);
              push(CombatFxKind.DepthCharge, a.x, a.y, vx, vy, 0, flight, 2.4);
              explosionAt(vx, vy, flight, boomSize * 0.85);
            } else {
              // Destroyer vs surface ship is its TORPEDO (29/12g),
              // not the weak gun: draw the bubble-wake torpedo so it
              // does not read as a stray red glow (Matheus 29/12h
              // mistook it for a moving enemy mine).
              const flight = torpedoFlightMs(dist);
              const arrival = flight * TORPEDO_ARRIVAL_FRACTION;
              const lead = Math.min(
                arrival / 100,
                10 / Math.max(Math.hypot(velX, velY), 0.001),
              );
              const lx = vx + velX * lead;
              const ly = vy + velY * lead;
              push(CombatFxKind.Torpedo, a.x, a.y, lx, ly, 0, flight, 4.2);
              explosionAt(lx, ly, arrival, boomSize * 0.8);
            }
            return;
          }
          case UT_CARRIER_PLANE:
            // The plane is already on top of the victim when it strikes.
            explosionAt(vx, vy, 0, boomSize);
            return;
          case UT_FIGHTER: {
            // Cannon burst at close range: fast tracer, small blast.
            const flight = clamp(dist * 3, 90, 200);
            push(CombatFxKind.Tracer, a.x, a.y, vx, vy, 0, flight, 1.5);
            explosionAt(vx, vy, flight, boomSize * 0.7);
            return;
          }
          case UT_BOMBER:
            // One heavy strike from overhead: the biggest conventional
            // blast on the field.
            explosionAt(vx, vy, 0, boomSize * 1.4);
            return;
          default:
            // Warship shell / carrier: the shell's own tracer trail
            // (below) is the flight; this is the arrival.
            explosionAt(vx, vy, 0, boomSize);
            return;
        }
      }
      // No attacker: a mine that just vanished nearby is the culprit.
      for (const mine of vanishedMines) {
        if (mine.prev.ownerID === victimOwner) continue;
        const d = Math.hypot(vx - mine.prev.x, vy - mine.prev.y);
        if (d <= 14) {
          mineExplained.add(mine.id);
          explosionAt(mine.prev.x, mine.prev.y, 0, boomSize + 2.5);
          explosionAt(vx, vy, 60, boomSize * 0.8);
          return;
        }
      }
      explosionAt(vx, vy, 0, boomSize * 0.85);
    };

    for (const unit of units.values()) {
      const prev = this.prev.get(unit.id);
      if (!prev || !unit.isActive) continue;
      if (
        prev.health !== null &&
        unit.health !== null &&
        unit.health < prev.health &&
        !unit.underConstruction
      ) {
        const max = this.maxHealth(unit.unitType);
        const frac = max ? (prev.health - unit.health) / max : 0.25;
        const p = this.xy(unit);
        if (!isHidden(unit) || frac > 0) {
          // A hit on a hidden sub still splashes (that is how you know
          // the depth charge connected); only its wake/smoke are hidden.
          handleHit(
            unit.id,
            unit.unitType,
            unit.ownerID,
            p.x,
            p.y,
            frac,
            false,
            p.x - prev.x,
            p.y - prev.y,
          );
        }
      }
    }
    // Structure strikes (29/12f): structures carry no health, so the
    // health-drop detector above never fired for a bomber/carrier
    // plane/torpedo hit on a city, port or SAM — the strike looked
    // like nothing happened. The attacker's lastCombatTick advancing
    // with a structure target is the observable strike moment.
    for (const unit of units.values()) {
      if (!unit.isActive || !ATTACKER_TYPES.has(unit.unitType)) continue;
      const prev = this.prev.get(unit.id);
      if (!prev || (unit.lastCombatTick ?? 0) <= prev.lastCombatTick) continue;
      const targetId = unit.targetUnitId ?? prev.targetUnitId;
      if (targetId === null) continue;
      const target = units.get(targetId);
      // Structures only (29/12h): health-null also matches moving
      // transport/trade ships, which produced orphan explosion
      // rings travelling across the water with no damage event —
      // Matheus read them as random click/sonar marks.
      const STRUCTURE_TYPES = new Set([
        "City",
        "Port",
        "Factory",
        "DefensePost",
        "MissileSilo",
        "SAMLauncher",
        "Airfield",
      ]);
      if (!target || !STRUCTURE_TYPES.has(target.unitType)) continue;
      const tp = this.xy(target);
      explosionAt(tp.x, tp.y, 0, 8);
    }
    for (const [id, prev] of this.prev) {
      const cur = units.get(id);
      if (cur?.isActive || !prev.active || prev.underConstruction) continue;
      if (SINKABLE_TYPES.has(prev.type)) {
        handleHit(id, prev.type, prev.ownerID, prev.x, prev.y, 0.6, true);
      } else if (prev.type === UT_CARRIER_PLANE) {
        // Landed on a friendly carrier → gentle ring; otherwise the
        // plane was shot down / lost → small explosion where it fell.
        const home = carriers.find(
          (c) =>
            c.ownerID === prev.ownerID &&
            Math.hypot(this.xy(c).x - prev.x, this.xy(c).y - prev.y) <= 22,
        );
        if (home) {
          push(CombatFxKind.Ripple, prev.x, prev.y, prev.x, prev.y, 0, 700, 9);
        } else {
          explosionAt(prev.x, prev.y, 0, 7);
        }
        this.planes.delete(id);
      }
    }

    // ---- Mines: laid / swept -------------------------------------------
    for (const unit of units.values()) {
      if (unit.unitType !== UT_NAVAL_MINE || !unit.isActive) continue;
      const prev = this.prev.get(unit.id);
      const justLaid =
        !prev || (prev.underConstruction && !unit.underConstruction);
      if (justLaid && !unit.underConstruction && !isHidden(unit)) {
        const p = this.xy(unit);
        push(CombatFxKind.Ripple, p.x, p.y, p.x, p.y, 0, 800, 6);
        push(CombatFxKind.Ripple, p.x, p.y, p.x, p.y, 180, 800, 4.5);
      }
    }
    for (const mine of vanishedMines) {
      if (mineExplained.has(mine.id)) continue;
      // Swept by a destroyer (its target was the mine) or just gone:
      // a splash ring either way, plus the destroyer's tracer.
      const sweeper = pickAttacker(
        mine.id,
        mine.prev.ownerID,
        mine.prev.x,
        mine.prev.y,
      );
      if (sweeper?.unitType === UT_DESTROYER) {
        const a = this.xy(sweeper);
        push(
          CombatFxKind.Tracer,
          a.x,
          a.y,
          mine.prev.x,
          mine.prev.y,
          0,
          180,
          1.5,
        );
      }
      push(
        CombatFxKind.Ripple,
        mine.prev.x,
        mine.prev.y,
        mine.prev.x,
        mine.prev.y,
        sweeper ? 180 : 0,
        900,
        10,
      );
    }

    // ---- Moving projectiles / planes / wakes / smoke -------------------
    for (const unit of units.values()) {
      if (!unit.isActive || unit.underConstruction) continue;
      const prev = this.prev.get(unit.id);
      const p = this.xy(unit);
      const moved =
        prev !== undefined &&
        (Math.abs(p.x - prev.x) > 0.01 || Math.abs(p.y - prev.y) > 0.01);

      if (unit.unitType === UT_SHELL) {
        if (!prev) {
          push(CombatFxKind.Muzzle, p.x, p.y, p.x, p.y, 0, 170, 5);
        } else if (moved) {
          push(CombatFxKind.Tracer, prev.x, prev.y, p.x, p.y, 0, 260, 1.6);
        }
        continue;
      }

      if (unit.unitType === UT_CARRIER_PLANE) {
        if (moved && prev) {
          push(CombatFxKind.Contrail, prev.x, prev.y, p.x, p.y, 0, 950, 1.9);
        }
        // Route: dashed bowed line to the destination. Outbound that is
        // the target; once the plane turns back (distance to the target
        // growing after a close pass, or the target gone) it is the
        // nearest friendly carrier — the volta leg, from state alone.
        let track = this.planes.get(unit.id);
        if (!track) {
          track = { returning: false, lastTargetDist: Infinity, awayTicks: 0 };
          this.planes.set(unit.id, track);
        }
        const target =
          unit.targetUnitId !== null ? units.get(unit.targetUnitId) : undefined;
        if (target?.isActive && !track.returning) {
          const tp = this.xy(target);
          const dist = Math.hypot(tp.x - p.x, tp.y - p.y);
          if (dist > track.lastTargetDist + 0.5 && track.lastTargetDist < 30) {
            track.awayTicks++;
            if (track.awayTicks >= 2) track.returning = true;
          } else {
            track.awayTicks = 0;
          }
          track.lastTargetDist = dist;
          if (!track.returning) {
            push(CombatFxKind.Route, p.x, p.y, tp.x, tp.y, 0, 180, 1.4);
          }
        } else if (!target?.isActive) {
          track.returning = true;
        }
        if (track.returning) {
          let home: UnitState | undefined;
          let homeDist = Infinity;
          for (const c of carriers) {
            if (c.ownerID !== unit.ownerID) continue;
            const cp = this.xy(c);
            const d = Math.hypot(cp.x - p.x, cp.y - p.y);
            if (d < homeDist) {
              homeDist = d;
              home = c;
            }
          }
          if (home) {
            const cp = this.xy(home);
            push(CombatFxKind.Route, p.x, p.y, cp.x, cp.y, 0, 180, 1.4);
          }
        }
        continue;
      }

      const wakeSize = WAKE_TYPES.get(unit.unitType);
      if (wakeSize !== undefined && moved && prev && !isHidden(unit)) {
        ambient.push({
          kind: CombatFxKind.Wake,
          x1: prev.x,
          y1: prev.y,
          x2: p.x,
          y2: p.y,
          delayMs: 0,
          durationMs: 1500,
          size: wakeSize,
          seed: this.nextSeed(),
        });
      }

      if (
        SMOKE_TYPES.has(unit.unitType) &&
        unit.health !== null &&
        !isHidden(unit)
      ) {
        const max = this.maxHealth(unit.unitType);
        if (max !== null && max > 0) {
          const frac = unit.health / max;
          if (frac < 0.65 && frac > 0) {
            const interval = frac < 0.35 ? 420 : 780;
            const last = this.lastSmokeAt.get(unit.id) ?? -Infinity;
            // Stagger by id so a damaged fleet does not puff in unison.
            if (nowMs - last >= interval + (unit.id % 5) * 90) {
              this.lastSmokeAt.set(unit.id, nowMs);
              ambient.push({
                kind: CombatFxKind.Smoke,
                x1: p.x,
                y1: p.y,
                x2: p.x,
                y2: p.y,
                delayMs: 0,
                durationMs: 1600,
                size: frac < 0.35 ? 7.5 : 5.5,
                seed: this.nextSeed(),
              });
            }
          }
        }
      }
    }

    this.snapshot(units);
    const room = Math.max(0, MAX_COMBAT_FX_PER_TICK - events.length);
    return events.concat(ambient.slice(0, room));
  }

  private snapshot(units: Map<number, UnitState>): void {
    this.prev.clear();
    for (const unit of units.values()) {
      const p = this.xy(unit);
      this.prev.set(unit.id, {
        type: unit.unitType,
        ownerID: unit.ownerID,
        x: p.x,
        y: p.y,
        health: unit.health,
        active: unit.isActive,
        underConstruction: unit.underConstruction,
        lastCombatTick: unit.lastCombatTick ?? 0,
        weaponReadyTick: unit.weaponReadyTick ?? 0,
        targetUnitId: unit.targetUnitId,
      });
    }
    // Drop smoke timers for units that no longer exist.
    if (this.lastSmokeAt.size > units.size + 64) {
      for (const id of this.lastSmokeAt.keys()) {
        if (!units.has(id)) this.lastSmokeAt.delete(id);
      }
    }
  }
}
