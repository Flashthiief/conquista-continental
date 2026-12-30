import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { AirfieldExecution } from "@openfront/engine/execution/AirForceExecution";
import { ConstructionExecution } from "@openfront/engine/execution/ConstructionExecution";
import { MoveWarshipExecution } from "@openfront/engine/execution/MoveWarshipExecution";
import {
  DroneExecution,
  SatelliteExecution,
} from "@openfront/engine/execution/ReconExecution";
import { SAMLauncherExecution } from "@openfront/engine/execution/SAMLauncherExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { buildRelationMatrix } from "../src/client/render/frame/derive/RelationMatrix";
import { VisionTracker } from "../src/client/render/gl/passes/VisionState";
import type { PlayerState, UnitState } from "../src/client/render/types";
import {
  UT_DESTROYER,
  UT_DRONE,
  UT_SAM_LAUNCHER,
  UT_SATELLITE,
  UT_SUBMARINE,
  UT_WARSHIP,
} from "../src/client/render/types";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Fatia FOG/DRONE/SATÉLITE/GUERRA EM CADEIA (2026-12-30).
 * Engine: drone/satellite build gates, patrol clamp, SAM/AA kills,
 * satellite launch prep + sweep, war-chain same activeAt.
 * Client: VisionTracker fog rules + purple-border relation matrix.
 * big_plains is 200x200 all land.
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupPlains(instant = true, diplomacy = true): Promise<void> {
  game = await setup(
    "big_plains",
    {
      infiniteGold: true,
      instantBuild: instant,
      difficulty: Difficulty.Hard,
    },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
  for (let x = 5; x < 60; x++) {
    alice.conquer(game.ref(x, 50));
    bob.conquer(game.ref(x, 120));
  }
  if (diplomacy) {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setBirthShieldTicks(0);
  }
}

function spawnAirfield(owner: Player, x: number, y: number): Unit {
  const field = owner.buildUnit(UnitType.Airfield, game.ref(x, y), {});
  game.addExecution(new AirfieldExecution(field));
  return field;
}

function buildDrone(owner: Player, x: number, y: number): Unit {
  game.addExecution(
    new ConstructionExecution(owner, UnitType.Drone, game.ref(x, y)),
  );
  executeTicks(game, 3);
  const drones = owner.units(UnitType.Drone);
  return drones[drones.length - 1]!;
}

describe("recon: costs and build gates", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("drone cheap/expendable, satellite expensive", async () => {
    const g = await setup("big_plains", {}, [
      playerInfo("alice", PlayerType.Human),
    ]);
    const a = g.player("alice");
    const cost = (t: UnitType, extra = 0) => g.unitInfo(t).cost(g, a, extra);
    expect(cost(UnitType.Drone)).toBe(250_000n);
    expect(cost(UnitType.Satellite)).toBe(3_000_000n);
    expect(game.config().fogOfWar()).toBe(true);
    expect(game.config().droneVisionRadius(1)).toBe(70);
    expect(game.config().droneVisionRadius(5)).toBe(90);
    expect(game.config().satelliteVisionRadius(1)).toBe(140);
    expect(game.config().satelliteVisionRadius(5)).toBe(220);
    expect(game.config().satelliteDelayTicks(1)).toBe(300);
    expect(game.config().satelliteDelayTicks(5)).toBe(60);
  });

  test("drone needs an airfield slot; level follows the airfield", () => {
    expect(alice.canBuild(UnitType.Drone, game.ref(20, 50))).toBe(false);
    const field = spawnAirfield(alice, 20, 50);
    expect(alice.canBuild(UnitType.Drone, game.ref(30, 50))).toBe(field.tile());
    const drone = buildDrone(alice, 30, 50);
    expect(drone.isActive()).toBe(true);
    // Level-1 airfield holds 1 aircraft: the drone took the slot.
    expect(alice.canBuild(UnitType.Fighter, game.ref(20, 50))).toBe(false);
    field.increaseLevel();
    executeTicks(game, 2);
    expect(drone.warshipState().airLevel).toBe(2);
    expect(alice.canBuild(UnitType.Fighter, game.ref(20, 50))).toBe(
      field.tile(),
    );
  });

  test("patrol centre clamps to 160 tiles from base; move order re-tasks", () => {
    spawnAirfield(alice, 20, 50);
    // Click far beyond range: centre clamps, drone heads that way
    // instead of the order being silently dropped.
    const drone = buildDrone(alice, 199, 199);
    executeTicks(game, 60);
    const dx = game.x(drone.tile()) - 20;
    const dy = game.y(drone.tile()) - 50;
    expect(Math.sqrt(dx * dx + dy * dy)).toBeLessThanOrEqual(160 + 25);
    expect(game.x(drone.tile())).toBeGreaterThan(60);
    // Re-task near home: it comes back.
    game.addExecution(
      new MoveWarshipExecution(alice, [drone.id()], game.ref(25, 55)),
    );
    executeTicks(game, 80);
    expect(
      Math.hypot(game.x(drone.tile()) - 25, game.y(drone.tile()) - 55),
    ).toBeLessThan(40);
  });

  test("satellite needs a silo; level comes from the silo", () => {
    expect(alice.canBuild(UnitType.Satellite, game.ref(100, 100))).toBe(false);
    const silo = alice.buildUnit(UnitType.MissileSilo, game.ref(20, 50), {});
    silo.increaseLevel();
    silo.increaseLevel();
    expect(alice.canBuild(UnitType.Satellite, game.ref(100, 100))).toBe(
      silo.tile(),
    );
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Satellite, game.ref(100, 100)),
    );
    executeTicks(game, 3);
    const sat = alice.units(UnitType.Satellite)[0]!;
    expect(sat.level()).toBe(3);
  });
});

describe("recon: counters", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("SAM shoots a camouflaged drone down in peacetime, no war declared", () => {
    spawnAirfield(alice, 20, 50);
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(40, 120), {});
    game.addExecution(new SAMLauncherExecution(bob, null, sam));
    const drone = buildDrone(alice, 40, 110);
    executeTicks(game, 300);
    expect(drone.isActive()).toBe(false);
    expect(game.warState(alice, bob)).toBeNull();
  });

  test("destroyer AA downs a drone in two hits, no war declared", () => {
    spawnAirfield(alice, 20, 50);
    bob.buildUnit(UnitType.Destroyer, game.ref(40, 110), {
      patrolTile: game.ref(40, 110),
    });
    const drone = buildDrone(alice, 40, 110);
    executeTicks(game, 120);
    expect(drone.isActive()).toBe(false);
    expect(game.warState(alice, bob)).toBeNull();
  });

  test("enemy fighter intercepts the drone in wartime", () => {
    // Peace gate: fighters hold fire in peacetime (SAM/AA do not);
    // in an active war the drone is a normal aircraft target.
    (game.config() as TestConfig).setWarDeclarationWarningTicks(0);
    expect(game.declareWar(bob, alice)).toBe(true);
    spawnAirfield(alice, 20, 50);
    spawnAirfield(bob, 40, 120);
    game.addExecution(
      new ConstructionExecution(bob, UnitType.Fighter, game.ref(40, 110)),
    );
    executeTicks(game, 3);
    const drone = buildDrone(alice, 40, 110);
    executeTicks(game, 600);
    expect(drone.isActive()).toBe(false);
  });

  test("nobody shoots the satellite: SAM ignores it", () => {
    alice.buildUnit(UnitType.MissileSilo, game.ref(20, 50), {});
    const sam = bob.buildUnit(UnitType.SAMLauncher, game.ref(100, 100), {});
    game.addExecution(new SAMLauncherExecution(bob, null, sam));
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Satellite, game.ref(100, 100)),
    );
    executeTicks(game, 300);
    const sat = alice.units(UnitType.Satellite)[0]!;
    expect(sat.isActive()).toBe(true);
    expect(sat.health()).toBe(sat.maxHealth());
  });
});

describe("recon: satellite launch prep and sweep", () => {
  test("60s preparation on the silo, then a slow sweep", async () => {
    await setupPlains(false);
    alice.buildUnit(UnitType.MissileSilo, game.ref(20, 50), {});
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Satellite, game.ref(100, 100)),
    );
    executeTicks(game, 100);
    const sat = alice.units(UnitType.Satellite)[0]!;
    expect(sat.isUnderConstruction()).toBe(true);
    executeTicks(game, 560);
    expect(sat.isUnderConstruction()).toBe(false);
    // Sweeping around the clicked centre, moving slowly east-west.
    const x0 = game.x(sat.tile());
    expect(Math.abs(x0 - 100)).toBeLessThanOrEqual(85);
    expect(game.y(sat.tile())).toBe(100);
    executeTicks(game, 40);
    expect(game.x(sat.tile())).not.toBe(x0);
  });

  test("snapshot round-trips drone and satellite executions", async () => {
    await setupPlains(true, false);
    spawnAirfield(alice, 20, 50);
    alice.buildUnit(UnitType.MissileSilo, game.ref(25, 50), {});
    buildDrone(alice, 40, 60);
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Satellite, game.ref(100, 100)),
    );
    executeTicks(game, 20);
    await expectSnapshotRoundTrip(game, "big_plains", 30);
  });
});

describe("war chain: same warning for the chain", () => {
  test("bot ally declaration shares the original activeAt tick", async () => {
    const g = await setup(
      "plains",
      { infiniteGold: true, instantBuild: true, infiniteTroops: true },
      [
        playerInfo("aggressor", PlayerType.Human),
        playerInfo("victim", PlayerType.Nation),
        playerInfo("botAlly", PlayerType.Nation),
        playerInfo("humanAlly", PlayerType.Human),
      ],
    );
    const config = g.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(100);
    config.setBirthShieldTicks(0);
    const aggressor = g.player("aggressor");
    const victim = g.player("victim");
    const botAlly = g.player("botAlly");
    const humanAlly = g.player("humanAlly");
    [aggressor, victim, botAlly, humanAlly].forEach((p, y) => {
      for (let x = 0; x < 10; x++) p.conquer(g.ref(x, y));
      p.addTroops(100_000);
    });
    victim.createAllianceRequest(botAlly)?.accept();
    victim.createAllianceRequest(humanAlly)?.accept();
    expect(g.declareWar(aggressor, victim)).toBe(true);
    const original = g.warState(aggressor, victim)!;
    const chain = g.warState(botAlly, aggressor)!;
    expect(chain.activeAt).toBe(original.activeAt);
    expect(chain.active).toBe(false);
    // Human ally decides: no automatic war.
    expect(g.warState(humanAlly, aggressor)).toBeNull();
  });
});

// ---------- client fog ----------

const W = 400;
function fakeUnit(
  id: number,
  unitType: string,
  ownerID: number,
  x: number,
  y: number,
  extra: Partial<UnitState> = {},
): UnitState {
  return {
    id,
    unitType,
    ownerID,
    lastOwnerID: null,
    pos: y * W + x,
    lastPos: y * W + x,
    isActive: true,
    reachedTarget: false,
    retreating: false,
    targetable: true,
    waitTicks: 0,
    markedForDeletion: false,
    health: 100,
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
    ...extra,
  } as UnitState;
}

function tracker(): VisionTracker {
  const t = new VisionTracker(W, 400);
  t.setEnabled(true);
  t.setLocalPlayer(1);
  t.setFriendlyOwners(new Set([1, 2])); // 2 = ally
  t.setTileOwnerLookup(() => 0);
  return t;
}

describe("client fog: VisionTracker", () => {
  test("enemy hidden outside vision, seen inside own drone bubble", () => {
    const t = tracker();
    const drone = fakeUnit(10, UT_DRONE, 1, 100, 100);
    const near = fakeUnit(11, UT_WARSHIP, 3, 130, 100);
    const far = fakeUnit(12, UT_WARSHIP, 3, 300, 300);
    t.update(
      new Map([
        [10, drone],
        [11, near],
        [12, far],
      ]),
      10,
    );
    expect(t.isUnitVisible(near)).toBe(true);
    expect(t.isUnitVisible(far)).toBe(false);
    expect(t.isUnitVisible(drone)).toBe(true);
  });

  test("own/allied territory always seen; ally units give vision", () => {
    const t = tracker();
    t.setTileOwnerLookup((pos) => (pos === 300 * W + 300 ? 2 : 0));
    const allyDrone = fakeUnit(10, UT_DRONE, 2, 100, 100);
    const onAllyLand = fakeUnit(11, UT_WARSHIP, 3, 300, 300);
    const underAllyDrone = fakeUnit(12, UT_WARSHIP, 3, 120, 100);
    t.update(
      new Map([
        [10, allyDrone],
        [11, onAllyLand],
        [12, underAllyDrone],
      ]),
      10,
    );
    expect(t.isUnitVisible(onAllyLand)).toBe(true);
    expect(t.isUnitVisible(underAllyDrone)).toBe(true);
  });

  test("enemy drone camouflaged except inside SAM/AA reach; enemy satellite never renders", () => {
    const t = tracker();
    const sam = fakeUnit(10, UT_SAM_LAUNCHER, 1, 100, 100);
    const destroyer = fakeUnit(11, UT_DESTROYER, 1, 300, 100);
    const droneNearSam = fakeUnit(12, UT_DRONE, 3, 130, 100);
    const droneNearAa = fakeUnit(13, UT_DRONE, 3, 320, 100);
    const droneFar = fakeUnit(14, UT_DRONE, 3, 200, 300);
    const sat = fakeUnit(15, UT_SATELLITE, 3, 100, 100);
    t.update(
      new Map([
        [10, sam],
        [11, destroyer],
        [12, droneNearSam],
        [13, droneNearAa],
        [14, droneFar],
        [15, sat],
      ]),
      10,
    );
    expect(t.isUnitVisible(droneNearSam)).toBe(true);
    expect(t.isUnitVisible(droneNearAa)).toBe(true);
    expect(t.isUnitVisible(droneFar)).toBe(false);
    expect(t.isUnitVisible(sat)).toBe(false);
  });

  test("submarine: live drone reveals now, marker only for drone owner ~30s", () => {
    const t = tracker();
    const drone = fakeUnit(10, UT_DRONE, 1, 100, 100);
    const sub = fakeUnit(11, UT_SUBMARINE, 3, 110, 100);
    t.update(
      new Map([
        [10, drone],
        [11, sub],
      ]),
      100,
    );
    expect(t.droneCovers(sub)).toBe(true);
    expect(t.isUnitVisible(sub)).toBe(true);
    expect(t.markers(100)).toHaveLength(0); // still in contact
    // Sub slips away: marker at last known position.
    const subGone = fakeUnit(11, UT_SUBMARINE, 3, 350, 350);
    t.update(
      new Map([
        [10, drone],
        [11, subGone],
      ]),
      110,
    );
    expect(t.isUnitVisible(subGone)).toBe(false);
    const markers = t.markers(110);
    expect(markers).toHaveLength(1);
    expect(markers[0]!.x).toBe(110);
    expect(markers[0]!.y).toBe(100);
    // Expires after ~30s (300 ticks).
    t.update(
      new Map([
        [10, drone],
        [11, subGone],
      ]),
      401,
    );
    expect(t.markers(401)).toHaveLength(0);
  });

  test("allied drone reveals sub live but creates no marker for me", () => {
    const t = tracker();
    const allyDrone = fakeUnit(10, UT_DRONE, 2, 100, 100);
    const sub = fakeUnit(11, UT_SUBMARINE, 3, 110, 100);
    t.update(
      new Map([
        [10, allyDrone],
        [11, sub],
      ]),
      100,
    );
    expect(t.isUnitVisible(sub)).toBe(true);
    const subGone = fakeUnit(11, UT_SUBMARINE, 3, 350, 350);
    t.update(
      new Map([
        [10, allyDrone],
        [11, subGone],
      ]),
      110,
    );
    expect(t.markers(110)).toHaveLength(0);
  });

  test("satellite picture is delayed and never reveals submarines", () => {
    const t = tracker();
    const sat = fakeUnit(10, UT_SATELLITE, 1, 100, 100);
    const ship = fakeUnit(11, UT_WARSHIP, 3, 150, 100);
    const sub = fakeUnit(12, UT_SUBMARINE, 3, 150, 120);
    // Level-1 delay is 300 ticks: nothing stamped yet.
    t.update(
      new Map([
        [10, sat],
        [11, ship],
        [12, sub],
      ]),
      0,
    );
    expect(t.isUnitVisible(ship)).toBe(false);
    // After the delay the footprint appears (satellite has moved on,
    // the picture is where it WAS).
    const satMoved = fakeUnit(10, UT_SATELLITE, 1, 180, 100);
    t.update(
      new Map([
        [10, satMoved],
        [11, ship],
        [12, sub],
      ]),
      300,
    );
    expect(t.isUnitVisible(ship)).toBe(true);
    expect(t.isUnitVisible(sub)).toBe(false);
  });

  test("fog off / spectator sees everything", () => {
    const t = tracker();
    t.setLocalPlayer(0);
    const far = fakeUnit(11, UT_WARSHIP, 3, 300, 300);
    t.update(new Map([[11, far]]), 10);
    expect(t.isUnitVisible(far)).toBe(true);
  });
});

describe("client: purple war borders relation matrix", () => {
  test("war beats embargo and friendly, symmetric", () => {
    const ps = (smallID: number, extra: Partial<PlayerState>): PlayerState =>
      ({ smallID, ...extra }) as PlayerState;
    const players = new Map<number, PlayerState>([
      [
        1,
        ps(1, { allies: [2], embargoes: [3], wars: [{ other: 3 } as never] }),
      ],
      [2, ps(2, { allies: [1] })],
      [3, ps(3, { embargoes: [1], wars: [{ other: 1 } as never] })],
    ]);
    const { matrix, size } = buildRelationMatrix(players);
    expect(matrix[1 * size + 3]).toBe(3); // war, not embargo
    expect(matrix[3 * size + 1]).toBe(3);
    expect(matrix[1 * size + 2]).toBe(1); // friendly
    expect(matrix[2 * size + 3]).toBe(0); // neutral
  });
});
