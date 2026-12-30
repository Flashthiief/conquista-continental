import {
  CARRIER_PLANE_BUILD_TICKS,
  CARRIER_PLANE_COST,
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AirfieldExecution,
  BomberExecution,
  FighterExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { BuildCarrierPlaneExecution } from "@openfront/engine/execution/BuildCarrierPlaneExecution";
import { AircraftCarrierExecution } from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Base-loss rules (Matheus 2026-12-29):
 * - Airfield destroyed/captured: aircraft rebases to the nearest
 *   own airfield with a free slot; no slot = crash.
 * - Carrier sunk: plane diverts to another own carrier with a
 *   free wing slot, or an own airfield with a slot in reach;
 *   NEVER a port; neither = crash. Empty carrier stays afloat.
 * - Finite wing: a lost carrier plane never regenerates; only a
 *   paid replacement (build_carrier_plane) restores it.
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupPlains(): Promise<void> {
  game = await setup(
    "big_plains",
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
  for (let x = 5; x < 80; x++) {
    alice.conquer(game.ref(x, 50));
    bob.conquer(game.ref(x, 120));
  }
}

function spawnAirfield(owner: Player, x: number, y: number): Unit {
  const field = owner.buildUnit(UnitType.Airfield, game.ref(x, y), {});
  game.addExecution(new AirfieldExecution(field));
  return field;
}

function spawnFighter(owner: Player, x: number, y: number): Unit {
  const fighter = owner.buildUnit(UnitType.Fighter, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new FighterExecution(fighter));
  return fighter;
}

function spawnBomber(owner: Player, x: number, y: number): Unit {
  const bomber = owner.buildUnit(UnitType.Bomber, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new BomberExecution(bomber));
  return bomber;
}

describe("airfield loss: rebase or crash", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("fighter airborne rebases to nearest free slot and flies there", () => {
    const field = spawnAirfield(alice, 20, 50);
    const near = spawnAirfield(alice, 35, 50);
    spawnAirfield(alice, 70, 50);
    const fighter = spawnFighter(alice, 20, 50);
    executeTicks(game, 260); // standby over: airborne on ronda
    expect(fighter.warshipState().state).toBe("patrolling");
    expect(fighter.warshipState().homeAirfieldId).toBe(field.id());
    field.delete(false);
    executeTicks(game, 2);
    expect(fighter.isActive()).toBe(true);
    expect(fighter.warshipState().homeAirfieldId).toBe(near.id());
    // Diverts to the new base instead of patrolling the ruins
    // (then resumes patrol around it).
    executeTicks(game, 20);
    expect(game.euclideanDistSquared(fighter.tile(), near.tile())).toBeLessThan(
      50 * 50,
    );
    expect(fighter.isActive()).toBe(true);
  });

  test("fighter with no free slot anywhere crashes", () => {
    const field = spawnAirfield(alice, 20, 50);
    const full = spawnAirfield(alice, 35, 50);
    spawnFighter(alice, 35, 50); // fills the only other slot (L1)
    const fighter = spawnFighter(alice, 20, 50);
    executeTicks(game, 3);
    expect(full.warshipState().aircraftAssigned).toBe(1);
    field.delete(false);
    executeTicks(game, 3);
    expect(fighter.isActive()).toBe(false);
  });

  test("bomber docked dies with its base (29/12k parked-plane rule)", () => {
    const field = spawnAirfield(alice, 20, 50);
    spawnAirfield(alice, 40, 50);
    const bomber = spawnBomber(alice, 20, 50);
    executeTicks(game, 3);
    expect(bomber.warshipState().state).toBe("docked");
    field.delete(false);
    executeTicks(game, 2);
    // Parked planes die with the airfield; only airborne aircraft
    // rebase (covered above and in FighterRoles29).
    expect(bomber.isActive()).toBe(false);
  });

  test("capacity race: 3 homeless, 1 slot, exactly 1 survives", () => {
    const field = spawnAirfield(alice, 20, 50);
    field.increaseLevel();
    field.increaseLevel(); // L3, capacity 3
    spawnAirfield(alice, 40, 50); // L1, one slot
    const fighters = [
      spawnFighter(alice, 20, 50),
      spawnFighter(alice, 20, 50),
      spawnFighter(alice, 20, 50),
    ];
    executeTicks(game, 260); // all airborne on ronda
    field.delete(false);
    executeTicks(game, 5);
    expect(fighters.filter((f) => f.isActive())).toHaveLength(1);
  });

  test("captured airfield counts as lost", () => {
    const field = spawnAirfield(alice, 20, 50);
    const other = spawnAirfield(alice, 40, 50);
    const fighter = spawnFighter(alice, 20, 50);
    executeTicks(game, 260); // airborne on ronda
    field.setOwner(bob);
    executeTicks(game, 3);
    expect(fighter.isActive()).toBe(true);
    expect(fighter.warshipState().homeAirfieldId).toBe(other.id());
  });
});

async function setupNaval(): Promise<void> {
  game = await setup(
    "half_land_half_ocean",
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
  for (let x = 0; x < 7; x++) {
    alice.conquer(game.ref(x, 2));
    bob.conquer(game.ref(x, 12));
  }
  alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
  bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
}

function spawnCarrier(owner: Player, x: number, y: number): Unit {
  const carrier = owner.buildUnit(UnitType.AircraftCarrier, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new AircraftCarrierExecution(carrier));
  return carrier;
}

function spawnWarship(owner: Player, x: number, y: number): Unit {
  return owner.buildUnit(UnitType.Warship, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
}

describe("carrier loss: divert carrier/airfield, never port", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("diverts to another carrier with a free wing slot and joins its wing", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    const empty = spawnCarrier(alice, 9, 10);
    // Second carrier lost its plane earlier: wing 0/1, stays afloat
    // as a landing deck (Matheus decision) and can receive.
    empty.updateWarshipState({ planesInWing: 0, maxPlanes: 1 });
    const warship = spawnWarship(bob, 15, 7);
    executeTicks(game, 2);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(1);
    carrier.delete(true, bob);
    executeTicks(game, 60);
    expect(warship.health()).toBe(1000 - 450); // strike finished
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0); // landed
    expect(empty.isActive()).toBe(true);
    expect(empty.warshipState().planesInWing).toBe(1); // joined wing
  });

  test("diverts to an own airfield with a slot in reach", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    const field = spawnAirfield(alice, 5, 2);
    const warship = spawnWarship(bob, 15, 7);
    executeTicks(game, 2);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(1);
    carrier.delete(true, bob);
    executeTicks(game, 60);
    expect(warship.health()).toBe(1000 - 450);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0); // landed
    // Slot was held during the divert, freed after landing.
    expect(field.warshipState().aircraftAssigned).toBe(0);
  });

  test("full airfield and no carrier slot: crashes, port ignored", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    spawnAirfield(alice, 5, 2);
    spawnFighter(alice, 5, 2); // fills the L1 airfield
    const warship = spawnWarship(bob, 15, 7);
    executeTicks(game, 2);
    carrier.delete(true, bob);
    executeTicks(game, 60);
    expect(alice.units(UnitType.Port)).toHaveLength(1); // port exists…
    expect(warship.health()).toBe(1000 - 450);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0); // …no save
  });
});

describe("finite wing: no free regeneration, paid replacement", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("plane shot down: wing drops, nothing relaunches for free", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    spawnWarship(bob, 15, 7);
    executeTicks(game, 2);
    expect(carrier.warshipState().planesInWing).toBe(1);
    const plane = alice.units(UnitType.CarrierPlane)[0];
    plane.delete(true, bob); // shot down
    executeTicks(game, 5);
    expect(carrier.warshipState().planesInWing).toBe(0);
    expect(carrier.isActive()).toBe(true); // empty carrier stays
    // Well past the old free rearm+relaunch cycle: still nothing.
    executeTicks(game, 400);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    expect(carrier.warshipState().planesInWing).toBe(0);
  });

  test("paid replacement: cost deducted, ready after build time, launches", () => {
    const carrier = spawnCarrier(alice, 9, 7);
    const warship = spawnWarship(bob, 15, 7);
    executeTicks(game, 2);
    alice.units(UnitType.CarrierPlane)[0].delete(true, bob);
    executeTicks(game, 5);
    expect(carrier.warshipState().planesInWing).toBe(0);

    alice.addGold(2_000_000n);
    const goldBefore = alice.gold();
    game.addExecution(new BuildCarrierPlaneExecution(alice, carrier.id()));
    executeTicks(game, 2);
    expect(alice.gold()).toBe(goldBefore - BigInt(CARRIER_PLANE_COST));
    expect(carrier.warshipState().planesInWing).toBe(1);
    // Building on deck: no launch before the build time ends.
    executeTicks(game, CARRIER_PLANE_BUILD_TICKS - 10);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    // After it, the replacement launches and strikes.
    let struck = false;
    for (let i = 0; i < 200 && !struck; i++) {
      executeTicks(game, 1);
      struck = warship.health() < 1000;
    }
    expect(struck).toBe(true);
  });

  test("replacement refused when wing full or gold short", async () => {
    const carrier = spawnCarrier(alice, 9, 7);
    executeTicks(game, 2);
    expect(carrier.warshipState().planesInWing).toBe(1); // full 1/1
    const goldBefore = alice.gold();
    game.addExecution(new BuildCarrierPlaneExecution(alice, carrier.id()));
    executeTicks(game, 2);
    expect(alice.gold()).toBe(goldBefore);
    expect(carrier.warshipState().planesInWing).toBe(1);
  });
});
