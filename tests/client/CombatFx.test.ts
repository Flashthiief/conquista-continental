import { describe, expect, test } from "vitest";
import {
  CombatFxDetector,
  CombatFxKind,
  type CombatFxEvent,
} from "../../src/client/render/gl/passes/CombatFx";
import type { UnitState } from "../../src/client/render/types";

const MAP_W = 400;
const MAX_HEALTH: Record<string, number> = {
  Warship: 1000,
  Submarine: 500,
  Destroyer: 650,
  "Aircraft Carrier": 1500,
  "Carrier Plane": 100,
  "Naval Mine": 100,
};

let nextId = 1;
function unit(partial: Partial<UnitState> & { unitType: string }): UnitState {
  return {
    id: nextId++,
    ownerID: 1,
    lastOwnerID: null,
    pos: 100 * MAP_W + 100,
    lastPos: 100 * MAP_W + 100,
    isActive: true,
    reachedTarget: false,
    retreating: false,
    targetable: true,
    waitTicks: 0,
    markedForDeletion: false,
    health: MAX_HEALTH[partial.unitType] ?? null,
    underConstruction: false,
    targetUnitId: null,
    targetTile: null,
    troops: 0,
    missileTimerQueue: [],
    lastDeparture: 0,
    level: 1,
    veterancy: 0,
    hasTrainStation: false,
    trainType: null,
    loaded: null,
    constructionStartTick: null,
    samUpgradeStartTick: null,
    samUpgradeStartRange: null,
    samUpgradeTargetLevel: null,
    samUpgradeDuration: null,
    ...partial,
  } as UnitState;
}

const at = (x: number, y: number) => y * MAP_W + x;
const mapOf = (...units: UnitState[]) => new Map(units.map((u) => [u.id, u]));
const kinds = (events: CombatFxEvent[]) => events.map((e) => e.kind);
const neverHidden = () => false;

function detector() {
  nextId = 1;
  return new CombatFxDetector(MAP_W, (t) => MAX_HEALTH[t] ?? null);
}

describe("CombatFxDetector", () => {
  test("first observation only seeds (no burst on join/seek)", () => {
    const d = detector();
    const mine = unit({ unitType: "Naval Mine", pos: at(50, 50) });
    expect(d.observe(mapOf(mine), 0, neverHidden)).toEqual([]);
  });

  test("submarine hit synthesizes a torpedo and a delayed explosion", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(160, 100),
    });
    const sub = unit({
      unitType: "Submarine",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(sub, warship), 0, neverHidden);
    const hurt = { ...warship, health: 700 };
    const events = d.observe(mapOf(sub, hurt), 100, neverHidden);
    const torpedo = events.find((e) => e.kind === CombatFxKind.Torpedo);
    const boom = events.find((e) => e.kind === CombatFxKind.Explosion);
    expect(torpedo).toBeDefined();
    expect(torpedo!.x1).toBeCloseTo(120.5);
    expect(torpedo!.x2).toBeCloseTo(160.5);
    expect(boom).toBeDefined();
    // Explosion starts when the head arrives (before the wake
    // finishes dissolving), never after the torpedo pops out.
    expect(boom!.delayMs).toBeLessThan(torpedo!.durationMs);
    expect(boom!.delayMs).toBeGreaterThan(torpedo!.durationMs * 0.8);
  });

  test("hidden submarine torpedo surfaces partway (no position leak)", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(160, 100),
    });
    const sub = unit({
      unitType: "Submarine",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(sub, warship), 0, neverHidden);
    const events = d.observe(
      mapOf(sub, { ...warship, health: 700 }),
      100,
      (u) => u.id === sub.id,
    );
    const torpedo = events.find((e) => e.kind === CombatFxKind.Torpedo);
    expect(torpedo!.x1).toBeGreaterThan(130);
  });

  test("torpedo leads a moving hull (29/12j: no vanishing short of target)", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(160, 100),
    });
    const destroyer = unit({
      unitType: "Destroyer",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(destroyer, warship), 0, neverHidden);
    // Warship sails +1 tile/tick in x and takes the torpedo hit.
    const hurt = { ...warship, pos: at(161, 100), health: 550 };
    const events = d.observe(mapOf(destroyer, hurt), 100, neverHidden);
    const torpedo = events.find((e) => e.kind === CombatFxKind.Torpedo);
    const boom = events.find((e) => e.kind === CombatFxKind.Explosion);
    expect(torpedo).toBeDefined();
    // Endpoint is led ahead of the hull's current tile, and the
    // explosion waits for the torpedo at that led point.
    expect(torpedo!.x2).toBeGreaterThan(161.5);
    expect(boom!.x1).toBeCloseTo(torpedo!.x2);
    expect(boom!.delayMs).toBeLessThan(torpedo!.durationMs);
  });

  test("destroyer vs submarine is a depth charge, vs surface a torpedo", () => {
    const d = detector();
    const sub = unit({ unitType: "Submarine", ownerID: 2, pos: at(140, 100) });
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(150, 130),
    });
    const destroyer = unit({
      unitType: "Destroyer",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: sub.id,
    });
    d.observe(mapOf(destroyer, sub, warship), 0, neverHidden);
    let events = d.observe(
      mapOf(destroyer, { ...sub, health: 300 }, warship),
      100,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.DepthCharge);
    expect(kinds(events)).toContain(CombatFxKind.Muzzle);

    const gunner = { ...destroyer, targetUnitId: warship.id };
    d.observe(
      mapOf(gunner, { ...sub, health: 300 }, warship),
      200,
      neverHidden,
    );
    events = d.observe(
      mapOf(gunner, { ...sub, health: 300 }, { ...warship, health: 900 }),
      300,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.Torpedo);
  });

  test("mine laid ripples; mine exploding on a ship booms at the mine", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(105, 100),
    });
    d.observe(mapOf(warship), 0, neverHidden);
    const mine = unit({
      unitType: "Naval Mine",
      ownerID: 1,
      pos: at(100, 100),
    });
    let events = d.observe(mapOf(warship, mine), 100, neverHidden);
    expect(kinds(events)).toContain(CombatFxKind.Ripple);

    events = d.observe(mapOf({ ...warship, health: 600 }), 200, neverHidden);
    const boom = events.find((e) => e.kind === CombatFxKind.Explosion);
    expect(boom).toBeDefined();
    expect(boom!.x1).toBeCloseTo(100.5); // at the mine, not just the ship
  });

  test("swept mine splashes with a destroyer tracer, no explosion", () => {
    const d = detector();
    const mine = unit({
      unitType: "Naval Mine",
      ownerID: 2,
      pos: at(140, 100),
    });
    const destroyer = unit({
      unitType: "Destroyer",
      ownerID: 1,
      pos: at(125, 100),
      targetUnitId: mine.id,
    });
    d.observe(mapOf(destroyer, mine), 0, neverHidden);
    const events = d.observe(mapOf(destroyer), 100, neverHidden);
    expect(kinds(events)).toContain(CombatFxKind.Tracer);
    expect(kinds(events)).toContain(CombatFxKind.Ripple);
    expect(kinds(events)).not.toContain(CombatFxKind.Explosion);
  });

  test("carrier plane: contrail + route out, route home after the turn", () => {
    const d = detector();
    const carrier = unit({
      unitType: "Aircraft Carrier",
      ownerID: 1,
      pos: at(100, 100),
    });
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(200, 100),
    });
    const plane = unit({
      unitType: "Carrier Plane",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(carrier, warship, plane), 0, neverHidden);

    // Outbound: contrail behind it, route to the target.
    let events = d.observe(
      mapOf(carrier, warship, { ...plane, pos: at(140, 100) }),
      100,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.Contrail);
    let route = events.find((e) => e.kind === CombatFxKind.Route);
    expect(route!.x2).toBeCloseTo(200.5);

    // Strike pass, then distance to the target grows: volta leg.
    d.observe(
      mapOf(carrier, warship, { ...plane, pos: at(196, 100) }),
      200,
      neverHidden,
    );
    d.observe(
      mapOf(carrier, warship, { ...plane, pos: at(188, 100) }),
      300,
      neverHidden,
    );
    events = d.observe(
      mapOf(carrier, warship, { ...plane, pos: at(172, 100) }),
      400,
      neverHidden,
    );
    route = events.find((e) => e.kind === CombatFxKind.Route);
    expect(route).toBeDefined();
    expect(route!.x2).toBeCloseTo(100.5); // back to the carrier
  });

  test("plane vanishing by its carrier lands softly; elsewhere it falls", () => {
    const d = detector();
    const carrier = unit({
      unitType: "Aircraft Carrier",
      ownerID: 1,
      pos: at(100, 100),
    });
    const plane = unit({
      unitType: "Carrier Plane",
      ownerID: 1,
      pos: at(108, 100),
    });
    d.observe(mapOf(carrier, plane), 0, neverHidden);
    let events = d.observe(mapOf(carrier), 100, neverHidden);
    expect(kinds(events)).toContain(CombatFxKind.Ripple);
    expect(kinds(events)).not.toContain(CombatFxKind.Explosion);

    const d2 = detector();
    const carrier2 = unit({
      unitType: "Aircraft Carrier",
      ownerID: 1,
      pos: at(100, 100),
    });
    const lost = unit({
      unitType: "Carrier Plane",
      ownerID: 1,
      pos: at(300, 300),
    });
    d2.observe(mapOf(carrier2, lost), 0, neverHidden);
    events = d2.observe(mapOf(carrier2), 100, neverHidden);
    expect(kinds(events)).toContain(CombatFxKind.Explosion);
  });

  test("damaged ship smokes, moving warship leaves a wake, shell traces", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 1,
      pos: at(100, 100),
      health: 400,
    });
    d.observe(mapOf(warship), 0, neverHidden);
    let events = d.observe(
      mapOf({ ...warship, pos: at(102, 100) }),
      100,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.Smoke);
    expect(kinds(events)).toContain(CombatFxKind.Wake);

    const shell = unit({ unitType: "Shell", ownerID: 2, pos: at(150, 100) });
    events = d.observe(
      mapOf({ ...warship, pos: at(102, 100) }, shell),
      200,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.Muzzle);
    events = d.observe(
      mapOf({ ...warship, pos: at(102, 100) }, { ...shell, pos: at(146, 100) }),
      300,
      neverHidden,
    );
    expect(kinds(events)).toContain(CombatFxKind.Tracer);
  });

  test("sunk warship explodes even when it leaves the map that tick", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(160, 100),
      health: 120,
    });
    const sub = unit({
      unitType: "Submarine",
      ownerID: 1,
      pos: at(130, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(sub, warship), 0, neverHidden);
    const events = d.observe(mapOf(sub), 100, neverHidden);
    expect(kinds(events)).toContain(CombatFxKind.Torpedo);
    expect(kinds(events)).toContain(CombatFxKind.Explosion);
  });
});

describe("destroyer torpedo flight (29/12 noite: some antes de conectar)", () => {
  test("max-range torpedo is a readable run, explosion on arrival", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(195, 100),
    });
    const destroyer = unit({
      unitType: "Destroyer",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(destroyer, warship), 0, neverHidden);
    const events = d.observe(
      mapOf(destroyer, { ...warship, health: 550 }),
      100,
      neverHidden,
    );
    const torpedo = events.find((e) => e.kind === CombatFxKind.Torpedo);
    const boom = events.find((e) => e.kind === CombatFxKind.Explosion);
    // 75 tiles: old clamp crossed it in 620ms and popped out;
    // 16ms/tile (1.25s) still vanished at low fps (30/12).
    expect(torpedo!.durationMs).toBeGreaterThanOrEqual(2000);
    expect(torpedo!.size).toBeGreaterThanOrEqual(4);
    expect(boom!.delayMs).toBeLessThan(torpedo!.durationMs);
    expect(boom!.delayMs).toBeGreaterThan(1600);
  });

  test("lag-batched displacement does not overshoot the lead", () => {
    const d = detector();
    const warship = unit({
      unitType: "Warship",
      ownerID: 2,
      pos: at(160, 100),
    });
    const destroyer = unit({
      unitType: "Destroyer",
      ownerID: 1,
      pos: at(120, 100),
      targetUnitId: warship.id,
    });
    d.observe(mapOf(destroyer, warship), 0, neverHidden);
    // Observed jump of 10 tiles in one observe (online tick batch):
    // raw lead would aim ~60 tiles past the hull.
    const hurt = { ...warship, pos: at(170, 100), health: 550 };
    const events = d.observe(mapOf(destroyer, hurt), 100, neverHidden);
    const torpedo = events.find((e) => e.kind === CombatFxKind.Torpedo);
    expect(torpedo!.x2).toBeGreaterThan(170.5);
    expect(torpedo!.x2).toBeLessThan(185);
  });
});
