import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { EngineConfig } from "@openfront/engine/configuration/EngineConfig";
import { NukeExecution } from "@openfront/engine/execution/NukeExecution";
import { SAMLauncherExecution } from "@openfront/engine/execution/SAMLauncherExecution";
import { ShellExecution } from "@openfront/engine/execution/ShellExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  AircraftCarrierExecution,
  CarrierPlaneExecution,
  DestroyerExecution,
  NavalMineExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { WarshipExecution } from "@openfront/engine/execution/WarshipExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12 (regras de combate do Matheus), itens desta frente:
 * 1 só destroyer (torpedo) e outro submarino destroem submarino;
 * 2 SAM hitkill em avião do carrier dentro do raio do SAM;
 * 5 só warship normal captura navio mercante;
 * 7 mina hitkill em qualquer navio que a disparar;
 * 8 AA do destroyer com alcance bem menor que o SAM (90 -> 40);
 * 9 destroyer abate só míssil atômico (AtomBomb), nunca
 *   HydrogenBomb/MIRV/warhead.
 *
 * Map half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
 * big_plains is 200x200 (all land) for range-boundary tests.
 */

let game: Game;
let alice: Player;
let bob: Player;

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
  alice.conquer(game.ref(10, 50));
  bob.conquer(game.ref(190, 50));
}

function spawnSub(owner: Player, x: number, y: number): Unit {
  const sub = owner.buildUnit(UnitType.Submarine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new SubmarineExecution(sub));
  return sub;
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function spawnCarrier(owner: Player, x: number, y: number): Unit {
  const carrier = owner.buildUnit(UnitType.AircraftCarrier, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new AircraftCarrierExecution(carrier));
  return carrier;
}

function spawnMine(owner: Player, x: number, y: number): Unit {
  const mine = owner.buildUnit(UnitType.NavalMine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new NavalMineExecution(mine));
  return mine;
}

function spawnWarship(owner: Player, x: number, y: number): Unit {
  const warship = owner.buildUnit(UnitType.Warship, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new WarshipExecution(warship));
  return warship;
}

function spawnSam(owner: Player, x: number, y: number): Unit {
  const sam = owner.buildUnit(UnitType.SAMLauncher, game.ref(x, y), {});
  game.addExecution(new SAMLauncherExecution(owner, null, sam));
  return sam;
}

function spawnPlane(owner: Player, x: number, y: number): Unit {
  // Stationary plane unit (no sortie execution): a target in the air.
  // targetUnit is required by the params type; a stationary target
  // plane points at itself (no sortie execution reads it).
  const plane = owner.buildUnit(UnitType.CarrierPlane, game.ref(x, y), {
    targetUnit: undefined as never,
    patrolTile: game.ref(x, y),
  });
  return plane;
}

describe("29/12 item 1: only destroyer torpedo and submarine torpedo hurt a submarine", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("warship never targets or shells a submarine, even revealed point-blank", () => {
    const sub = spawnSub(alice, 10, 7);
    // Revealed (just fired): still immune to shells.
    sub.updateWarshipState({ revealedUntilTick: game.ticks() + 10_000 });
    const warship = spawnWarship(bob, 12, 7);
    executeTicks(game, 60);
    expect(sub.health()).toBe(500);
    expect(warship.targetUnit()).not.toBe(sub);

    // Backstop: a shell already in flight at the sub fizzles.
    game.addExecution(new ShellExecution(warship.tile(), bob, warship, sub));
    executeTicks(game, 10);
    expect(sub.health()).toBe(500);
  });

  test("carrier refuses an attack order on a submarine; a plane strike does no damage", () => {
    const sub = spawnSub(bob, 12, 7);
    const carrier = spawnCarrier(alice, 9, 7);
    game.addExecution(
      new SpecialAttackExecution(alice, carrier.id(), sub.id()),
    );
    executeTicks(game, 30);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
    expect(sub.health()).toBe(500);

    // Backstop: a plane already assigned to the sub strikes for 0.
    const plane = alice.buildUnit(UnitType.CarrierPlane, game.ref(11, 7), {
      targetUnit: sub,
      patrolTile: sub.tile(),
    });
    game.addExecution(new CarrierPlaneExecution(plane, carrier));
    executeTicks(game, 20);
    expect(sub.health()).toBe(500);
  });

  test("a submarine does not trigger a mine; the mine stays armed for the next ship", () => {
    const mine = spawnMine(alice, 11, 7);
    const sub = spawnSub(bob, 12, 7);
    executeTicks(game, 10);
    expect(sub.health()).toBe(500);
    expect(mine.isActive()).toBe(true);

    // Still armed: bob's warship sailing over it dies (item 7).
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 8), {
      patrolTile: game.ref(12, 8),
    });
    executeTicks(game, 3);
    expect(warship.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
    expect(sub.health()).toBe(500);
  });

  test("SAM never targets a submarine inside its radius", () => {
    const sam = spawnSam(alice, 6, 7);
    const sub = spawnSub(bob, 10, 7);
    executeTicks(game, 30);
    expect(sub.health()).toBe(500);
    expect(sam.missileTimerQueue()).toHaveLength(0);
    expect(alice.units(UnitType.SAMMissile)).toHaveLength(0);
  });

  test("destroyer torpedo: 450 a hit, 2 hits sink a submarine (29/12g)", () => {
    const config = game.config();
    expect(config.destroyerTorpedoRange()).toBe(75);
    expect(config.destroyerTorpedoDamage()).toBe(450);
    expect(config.destroyerTorpedoCooldown()).toBe(50);
    expect(Math.ceil(500 / config.destroyerTorpedoDamage())).toBe(2);

    const sub = spawnSub(bob, 12, 7);
    spawnDestroyer(alice, 10, 7);
    executeTicks(game, 5); // torpedo flight (slice B)
    expect(sub.health()).toBe(50);
    executeTicks(game, 90);
    expect(sub.isActive()).toBe(false);
  });

  test("ordered destroyer vs submarine uses the torpedo (450), not the surface gun (70)", () => {
    const sub = spawnSub(bob, 13, 7);
    const destroyer = spawnDestroyer(alice, 10, 7);
    game.addExecution(
      new SpecialAttackExecution(alice, destroyer.id(), sub.id()),
    );
    executeTicks(game, 3);
    expect(sub.health()).toBe(50);
  });

  test("submarine vs submarine: not a one-hit kill, second salvo sinks it (slice B)", () => {
    const target = spawnSub(bob, 12, 7);
    const hunter = spawnSub(alice, 10, 7);
    // No order yet: stealth rule, no reflex torpedo.
    executeTicks(game, 10);
    expect(target.health()).toBe(500);
    game.addExecution(
      new SpecialAttackExecution(alice, hunter.id(), target.id()),
    );
    // Torpedo damage vs a submarine is capped at 450 (slice B):
    // the 800 base salvo leaves it at 50 HP, alive.
    executeTicks(game, 5);
    expect(target.isActive()).toBe(true);
    expect(target.health()).toBe(50);
    // Second salvo after the 120-tick cooldown sinks it.
    executeTicks(game, 130);
    expect(target.isActive()).toBe(false);
  });
});

describe("29/12 item 1: nukes/MIRV never sink a submarine", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("atom bomb detonating on the submarine's tile: warship dies, submarine survives at full HP", () => {
    // Stationary units (no executions) right at the aim point.
    const sub = bob.buildUnit(UnitType.Submarine, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    // freeLaunch from alice's coast: a normal launch cannot target
    // open water, and the detonation sweep is what is under test.
    game.addExecution(
      new NukeExecution(
        UnitType.AtomBomb,
        alice,
        game.ref(12, 7),
        game.ref(3, 2),
        -1,
        0,
        true,
        true,
      ),
    );
    for (let i = 0; i < 120 && warship.isActive(); i++) {
      executeTicks(game, 1);
    }
    expect(warship.isActive()).toBe(false); // detonation really happened
    expect(sub.isActive()).toBe(true);
    expect(sub.health()).toBe(500);
  });

  test("MIRV warhead detonating on the submarine's tile: submarine survives", () => {
    const sub = bob.buildUnit(UnitType.Submarine, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    game.addExecution(
      new NukeExecution(
        UnitType.MIRVWarhead,
        alice,
        game.ref(12, 7),
        game.ref(3, 2),
      ),
    );
    for (let i = 0; i < 120 && warship.isActive(); i++) {
      executeTicks(game, 1);
    }
    expect(warship.isActive()).toBe(false);
    expect(sub.isActive()).toBe(true);
    expect(sub.health()).toBe(500);
  });
});

describe("29/12 item 2: SAM hitkills a carrier plane inside the SAM radius", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("plane inside the SAM radius: one missile, plane dead, tube spent", () => {
    // Real config: SAM L1 radius 70 (TestConfig flattens it to 20
    // for tests, which is the radius the functional part uses).
    const real = new EngineConfig(game.config().gameConfig(), false);
    expect(real.samRange(1)).toBe(70);
    expect(game.config().samRange(1)).toBe(20);
    expect(game.config().samPlaneDamage()).toBe(1000); // hitkill: above every aircraft HP (plane 700, bomber 800)
    const sam = spawnSam(alice, 10, 50);
    const plane = spawnPlane(bob, 25, 50); // 15 <= 20
    expect(plane.health()).toBe(700);
    executeTicks(game, 20);
    expect(plane.isActive()).toBe(false);
    // Exactly one tube spent on the normal SAM cooldown.
    expect(sam.missileTimerQueue()).toHaveLength(1);
    expect(alice.units(UnitType.SAMMissile)).toHaveLength(0);
  });

  test("plane outside the SAM radius (30 > 20 in TestConfig): no launch, plane untouched", () => {
    const sam = spawnSam(alice, 10, 50);
    const plane = spawnPlane(bob, 40, 50);
    executeTicks(game, 30);
    expect(plane.isActive()).toBe(true);
    expect(plane.health()).toBe(700);
    expect(sam.missileTimerQueue()).toHaveLength(0);
  });

  test("friendly plane inside the radius is spared", () => {
    const sam = spawnSam(alice, 10, 50);
    const plane = spawnPlane(alice, 25, 50);
    executeTicks(game, 20);
    expect(plane.isActive()).toBe(true);
    expect(sam.missileTimerQueue()).toHaveLength(0);
  });

  test("anti-plane missile in flight survives a snapshot round trip", async () => {
    spawnSam(alice, 10, 50);
    const plane = spawnPlane(bob, 28, 50); // 18 <= 20, missile needs 2 ticks
    executeTicks(game, 2); // missile launched, still in flight
    expect(alice.units(UnitType.SAMMissile)).toHaveLength(1);
    expect(plane.isActive()).toBe(true);
    await expectSnapshotRoundTrip(game, "big_plains", 15);
    expect(plane.isActive()).toBe(false);
  });
});

describe("29/12 item 5: only a normal warship captures a trade ship", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("destroyer and submarine alongside a trade ship never capture it", () => {
    const bobPort = bob.units(UnitType.Port)[0];
    const trade = bob.buildUnit(UnitType.TradeShip, game.ref(12, 7), {
      targetUnit: bobPort,
    });
    spawnDestroyer(alice, 10, 7);
    spawnSub(alice, 11, 9);
    executeTicks(game, 60);
    expect(trade.isActive()).toBe(true);
    expect(trade.owner()).toBe(bob);
  });

  test("carrier plane may sink a trade ship but never captures it", () => {
    const bobPort = bob.units(UnitType.Port)[0];
    const trade = bob.buildUnit(UnitType.TradeShip, game.ref(13, 7), {
      targetUnit: bobPort,
    });
    spawnCarrier(alice, 9, 7);
    executeTicks(game, 60);
    // Sunk by the plane or still bob's — never alice's prize.
    expect(trade.owner()).not.toBe(alice);
  });

  test("a normal warship still captures the trade ship", async () => {
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
      [
        playerInfo("alice", PlayerType.Human),
        playerInfo("bob", PlayerType.Human),
        playerInfo("carol", PlayerType.Human),
      ],
    );
    alice = game.player("alice");
    bob = game.player("bob");
    const carol = game.player("carol");
    for (let x = 0; x < 7; x++) {
      alice.conquer(game.ref(x, 2));
      bob.conquer(game.ref(x, 12));
      carol.conquer(game.ref(x, 7));
    }
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const bobPort = bob.buildUnit(UnitType.Port, game.ref(7, 12), {});
    carol.buildUnit(UnitType.Port, game.ref(7, 7), {});
    const trade = alice.buildUnit(UnitType.TradeShip, game.ref(12, 7), {
      targetUnit: bobPort,
    });
    spawnWarship(carol, 13, 7);
    // Past the safe-from-pirates window, the warship hunts it down.
    executeTicks(game, 90);
    expect(trade.isActive()).toBe(true);
    expect(trade.owner()).toBe(carol);
  });
});

describe("29/12 item 7: mine hitkill", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("carrier (900 HP since 29/12f) setting off a mine dies in one blow", () => {
    const mine = spawnMine(alice, 11, 7);
    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 3);
    expect(carrier.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
  });

  test("trade ship and transport ship setting off a mine die in one blow", () => {
    const bobPort = bob.units(UnitType.Port)[0];
    const mine = spawnMine(alice, 11, 7);
    const trade = bob.buildUnit(UnitType.TradeShip, game.ref(12, 7), {
      targetUnit: bobPort,
    });
    executeTicks(game, 3);
    expect(trade.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);

    const mine2 = spawnMine(alice, 11, 10);
    const transport = bob.buildUnit(UnitType.TransportShip, game.ref(12, 10), {
      troops: 100,
    });
    executeTicks(game, 3);
    expect(transport.isActive()).toBe(false);
    expect(mine2.isActive()).toBe(false);
  });

  test("destroyer exception is detection, not immunity: sonar sweeps the mine, destroyer unharmed", () => {
    const mine = spawnMine(bob, 11, 7);
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 5);
    expect(mine.isActive()).toBe(false); // swept, never detonated
    expect(destroyer.health()).toBe(750);
  });
});

describe("29/12 items 8+9: destroyer AA range 40, abates só AtomBomb", () => {
  beforeEach(async () => {
    await setupPlains();
  });

  test("AA range 40 is well under SAM level-1 radius 70 (was 90)", () => {
    const config = game.config();
    expect(config.destroyerAaRange()).toBe(40);
    // Real SAM L1 radius (TestConfig flattens samRange to 20).
    const real = new EngineConfig(config.gameConfig(), false);
    expect(real.samRange(1)).toBe(70);
    expect(config.destroyerAaRange()).toBeLessThan(real.samRange(1));
    // Surface gun keeps its reach; only AA shrank.
    expect(config.destroyerGunRange()).toBe(90);
  });

  test("plane at 45 tiles: outside AA reach, magazine untouched; at 35: AA fires", () => {
    const destroyer = spawnDestroyer(alice, 50, 50);
    executeTicks(game, 2);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
    const farPlane = spawnPlane(bob, 95, 50); // 45 > 40
    executeTicks(game, 20);
    expect(farPlane.health()).toBe(700);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
    farPlane.delete(false);

    const nearPlane = spawnPlane(bob, 85, 50); // 35 <= 40
    executeTicks(game, 3);
    expect(nearPlane.health()).toBe(700 - 175);
    expect(destroyer.warshipState().aaAmmo).toBe(3);
  });

  test("atom bomb inside AA reach is shot down, spending one magazine shell", () => {
    const destroyer = spawnDestroyer(alice, 50, 50);
    executeTicks(game, 2);
    const atom = bob.buildUnit(UnitType.AtomBomb, game.ref(80, 50), {
      targetTile: game.ref(10, 50),
      trajectory: [game.ref(80, 50), game.ref(10, 50)],
    });
    executeTicks(game, 5);
    expect(atom.isActive()).toBe(false);
    expect(destroyer.warshipState().aaAmmo).toBe(3);
  });

  test("atom bomb outside AA reach (45 > 40) passes; empty magazine also lets it through", () => {
    const destroyer = spawnDestroyer(alice, 50, 50);
    executeTicks(game, 2);
    const farAtom = bob.buildUnit(UnitType.AtomBomb, game.ref(95, 50), {
      targetTile: game.ref(10, 50),
      trajectory: [game.ref(95, 50), game.ref(10, 50)],
    });
    executeTicks(game, 10);
    expect(farAtom.isActive()).toBe(true);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
    farAtom.delete(false);

    destroyer.updateWarshipState({ aaAmmo: 0, aaNextReloadTick: undefined });
    const nearAtom = bob.buildUnit(UnitType.AtomBomb, game.ref(70, 50), {
      targetTile: game.ref(10, 50),
      trajectory: [game.ref(70, 50), game.ref(10, 50)],
    });
    executeTicks(game, 10);
    expect(nearAtom.isActive()).toBe(true);
    expect(destroyer.warshipState().aaAmmo).toBe(0);
  });

  test("HydrogenBomb, MIRV and MIRV warhead in AA reach are NEVER shot at", () => {
    const destroyer = spawnDestroyer(alice, 50, 50);
    executeTicks(game, 2);
    const hydro = bob.buildUnit(UnitType.HydrogenBomb, game.ref(60, 50), {
      targetTile: game.ref(10, 50),
      trajectory: [game.ref(60, 50), game.ref(10, 50)],
    });
    const mirv = bob.buildUnit(UnitType.MIRV, game.ref(55, 55), {
      targetTile: game.ref(10, 50),
    });
    const warhead = bob.buildUnit(UnitType.MIRVWarhead, game.ref(60, 45), {
      targetTile: game.ref(10, 50),
      trajectory: [game.ref(60, 45), game.ref(10, 50)],
    });
    executeTicks(game, 30);
    expect(hydro.isActive()).toBe(true);
    expect(mirv.isActive()).toBe(true);
    expect(warhead.isActive()).toBe(true);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
  });

  test("friendly atom bomb in AA reach is spared", () => {
    const destroyer = spawnDestroyer(alice, 50, 50);
    executeTicks(game, 2);
    const atom = alice.buildUnit(UnitType.AtomBomb, game.ref(60, 50), {
      targetTile: game.ref(190, 50),
      trajectory: [game.ref(60, 50), game.ref(190, 50)],
    });
    executeTicks(game, 10);
    expect(atom.isActive()).toBe(true);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
  });
});
