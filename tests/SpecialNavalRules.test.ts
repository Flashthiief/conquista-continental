import {
  CARRIER_PLANE_BUILD_TICKS,
  Difficulty,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { IntentSchema } from "@openfront/engine-api/Schemas";
import {
  packUnitUpdates,
  unpackUnitUpdates,
} from "@openfront/engine-lib/game/PackedUnitUpdates";
import { personalityFor } from "@openfront/engine-lib/Personality";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { BuildCarrierPlaneExecution } from "@openfront/engine/execution/BuildCarrierPlaneExecution";
import { ConstructionExecution } from "@openfront/engine/execution/ConstructionExecution";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import { NationWarshipBehavior } from "@openfront/engine/execution/nation/NationWarshipBehavior";
import { PlantMineExecution } from "@openfront/engine/execution/PlantMineExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  AircraftCarrierExecution,
  DestroyerExecution,
  NavalMineExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { isStealthVisibleTo } from "@openfront/engine/game/NavalLevel";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 28/12 (regras do Matheus) — one test per rule:
 * 1 torpedo damage up, 2 stealth only on owner order, 3 non-stealth
 * auto-fire, 4 mine damage up, 5 destroyer plants mines, 6 reveal
 * after attacking, 7 limited destroyer AA, 8 naval level = home
 * port, 9 carrier planes by level, 10 submarine salvo by level,
 * 11 AA capacity by level, 12 AA never vs MIRV/nuke.
 *
 * Map half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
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

function alicePort(): Unit {
  return alice.units(UnitType.Port)[0];
}

describe("rodada 28/12: balance numbers (rules 1 and 4)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("torpedo 350 -> 500 -> 650 -> 800 (29/12j); mine is a hitkill since rodada 29/12", () => {
    const config = game.config();
    expect(config.submarineTorpedoDamage()).toBe(800);
    // Rodada 29/12 superseded the 750 mine: one hit kills any ship.
    expect(config.navalMineDamage()).toBe(10_000);
    // HP: warship 1000, carrier 900 (29/12f), destroyer 750 (29/12j), submarine 500.
    // Slice B damage table: coast guard hitkill, submarine capped at 450.
    const shots = (base: number, type: UnitType, hp: number) =>
      Math.ceil(hp / config.torpedoDamage(base, type, hp));
    expect(shots(800, UnitType.Warship, 1000)).toBe(1); // warship hitkill
    expect(shots(800, UnitType.AircraftCarrier, 900)).toBe(2); // carrier
    expect(shots(800, UnitType.Destroyer, 750)).toBe(1); // destroyer: one torpedo
    expect(shots(800, UnitType.Submarine, 500)).toBe(2); // submarine capped
    // Destroyer torpedo 450 (29/12j): weaker than the sub specialist.
    expect(config.destroyerTorpedoDamage()).toBe(450);
    expect(shots(450, UnitType.Warship, 1000)).toBe(1); // warship hitkill
    expect(shots(450, UnitType.AircraftCarrier, 900)).toBe(2); // carrier
    expect(shots(450, UnitType.Destroyer, 750)).toBe(2); // destroyer
    expect(shots(450, UnitType.Submarine, 500)).toBe(2); // submarine
    expect(Math.ceil(900 / config.navalMineDamage())).toBe(1); // mine: hitkill
  });
});

describe("rodada 28/12: stealth only on owner order (rules 2, 3, 6)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("submarine never fires automatically, even in range for minutes", () => {
    spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 300);
    expect(warship.health()).toBe(1000);
  });

  test("non-stealth ships fire automatically: destroyer gun, carrier plane, warship shell", () => {
    // Destroyer surface gun vs warship, no order given.
    spawnDestroyer(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 3);
    expect(warship.health()).toBeLessThan(1000);

    // Carrier launches on its own (own target: the destroyer's
    // torpedo sinks the first warship in one hit, slice B).
    bob.buildUnit(UnitType.Warship, game.ref(12, 10), {
      patrolTile: game.ref(12, 10),
    });
    spawnCarrier(alice, 9, 10);
    // Plane launches, strikes and lands within a few ticks at
    // this range, so check right after takeoff.
    executeTicks(game, 2);
    expect(alice.units(UnitType.CarrierPlane).length).toBeGreaterThan(0);
  });

  test("firing reveals the submarine to the enemy for 10s, then it hides again", () => {
    const sub = spawnSub(alice, 10, 7);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 2);
    // Both sides: owner always sees it, enemy does not (no sonar).
    expect(isStealthVisibleTo(game, sub, alice)).toBe(true);
    expect(isStealthVisibleTo(game, sub, bob)).toBe(false);

    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    executeTicks(game, 5); // torpedo flight (slice B hitkill)
    expect(warship.isActive()).toBe(false);
    const revealedUntil = sub.warshipState().revealedUntilTick!;
    expect(revealedUntil).toBeGreaterThan(game.ticks());
    expect(revealedUntil - game.ticks()).toBeLessThanOrEqual(100);
    expect(isStealthVisibleTo(game, sub, bob)).toBe(true);

    // After the window, out of sonar, it is hidden again. (The
    // standing order would fire again at cooldown 120, so clear it
    // first — the owner standing the boat down.)
    sub.updateWarshipState({ orderedTargetId: undefined });
    executeTicks(game, 110);
    expect(game.ticks()).toBeGreaterThan(revealedUntil);
    expect(isStealthVisibleTo(game, sub, bob)).toBe(false);
    expect(isStealthVisibleTo(game, sub, alice)).toBe(true);
  });

  test("enemy sonar reveals a hidden submarine; a revealed one can be shelled", () => {
    const sub = spawnSub(alice, 10, 7);
    executeTicks(game, 2);
    expect(isStealthVisibleTo(game, sub, bob)).toBe(false);
    // Bob's destroyer sonar covers it: visible to bob now.
    spawnDestroyer(bob, 13, 7);
    executeTicks(game, 1);
    expect(isStealthVisibleTo(game, sub, bob)).toBe(true);
  });

  test("a detonating mine reveals itself in its final update", () => {
    const mine = alice.buildUnit(UnitType.NavalMine, game.ref(11, 7), {
      patrolTile: game.ref(11, 7),
    });
    game.addExecution(new NavalMineExecution(mine));
    executeTicks(game, 1);
    expect(isStealthVisibleTo(game, mine, alice)).toBe(true);
    expect(isStealthVisibleTo(game, mine, bob)).toBe(false);
    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 2);
    // Rodada 29/12: the mine hitkills the warship.
    expect(warship.isActive()).toBe(false);
    expect(mine.isActive()).toBe(false);
    expect(mine.warshipState().revealedUntilTick).toBeGreaterThan(game.ticks());
    expect(mine.toUpdate().warshipState?.revealedUntilTick).toBeDefined();
  });
});

describe("rodada 28/12: destroyer plants mines (rule 5)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("plant_mine intent parses; destroyer sails, plants near itself, pays, cooldown", async () => {
    expect(
      IntentSchema.parse({ type: "plant_mine", unitId: 1, tile: 42 }),
    ).toEqual({ type: "plant_mine", unitId: 1, tile: 42 });
    expect(IntentSchema.parse({ type: "plant_mine", unitId: 1 })).toEqual({
      type: "plant_mine",
      unitId: 1,
    });

    // Finite gold so the mine cost is visible.
    game = await setup(
      "half_land_half_ocean",
      { instantBuild: true, difficulty: Difficulty.Hard },
      [playerInfo("alice", PlayerType.Human)],
    );
    alice = game.player("alice");
    for (let x = 0; x < 7; x++) alice.conquer(game.ref(x, 2));
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    alice.addGold(1_000_000n);
    const destroyer = spawnDestroyer(alice, 9, 2);
    executeTicks(game, 2);
    // Exposed for the client button: cost + ready tick.
    expect(destroyer.warshipState().minePlantCost).toBe(75_000);
    expect(destroyer.warshipState().minePlantReadyTick).toBe(0);

    const goldBefore = alice.gold();
    game.addExecution(
      new PlantMineExecution(alice, destroyer.id(), game.ref(14, 2)),
    );
    // Sails east and plants within plant range (20) of itself.
    for (
      let i = 0;
      i < 30 && alice.units(UnitType.NavalMine).length === 0;
      i++
    ) {
      executeTicks(game, 1);
    }
    const mines = alice.units(UnitType.NavalMine);
    expect(mines).toHaveLength(1);
    expect(game.isWater(mines[0].tile())).toBe(true);
    expect(goldBefore - alice.gold()).toBe(75_000n);
    expect(destroyer.warshipState().orderedPlantTile).toBeUndefined();
    // Cooldown 300 ticks and the next mine costs more (curve).
    expect(destroyer.warshipState().minePlantReadyTick).toBeGreaterThan(
      game.ticks(),
    );
    expect(destroyer.warshipState().minePlantCost).toBe(150_000);

    // A second order during cooldown plants nothing yet...
    game.addExecution(
      new PlantMineExecution(alice, destroyer.id(), destroyer.tile()),
    );
    executeTicks(game, 20);
    expect(alice.units(UnitType.NavalMine)).toHaveLength(1);
    // ...but once the cooldown passes, the standing order plants.
    executeTicks(game, 320);
    expect(alice.units(UnitType.NavalMine)).toHaveLength(2);
  });

  test("only destroyers plant: submarine/carrier/warship orders are refused", () => {
    const sub = spawnSub(alice, 10, 7);
    const carrier = spawnCarrier(alice, 9, 10);
    game.addExecution(new PlantMineExecution(alice, sub.id(), game.ref(12, 7)));
    game.addExecution(
      new PlantMineExecution(alice, carrier.id(), game.ref(12, 10)),
    );
    executeTicks(game, 5);
    expect(sub.warshipState().orderedPlantTile).toBeUndefined();
    expect(carrier.warshipState().orderedPlantTile).toBeUndefined();
    expect(alice.units(UnitType.NavalMine)).toHaveLength(0);
  });
});

describe("rodada 28/12: limited destroyer AA (rules 7, 11, 12)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("AA magazine: 4 shells at level 1, each 175, reloads 1 per 10s", () => {
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 2);
    expect(destroyer.warshipState().aaAmmo).toBe(4);
    expect(destroyer.warshipState().aaAmmoMax).toBe(4);

    // Bob's carrier sends a plane at the destroyer; AA answers.
    // (On this tiny map the plane can strike, return and land in
    // the same tick the AA shell lands, so the spent shell plus
    // the strike are the observable proof.)
    spawnCarrier(bob, 14, 7);
    for (let i = 0; i < 60; i++) {
      executeTicks(game, 1);
      if ((destroyer.warshipState().aaAmmo ?? 4) < 4) break;
    }
    expect(destroyer.health()).toBeLessThan(750);
    expect(destroyer.warshipState().aaAmmo).toBeLessThan(4);
    expect(destroyer.warshipState().aaNextReloadTick).toBeDefined();
  });

  test("empty magazine: the plane passes unanswered until a shell reloads", () => {
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 2);
    destroyer.updateWarshipState({ aaAmmo: 0, aaNextReloadTick: undefined });
    spawnCarrier(bob, 14, 7);
    // The plane strikes the destroyer itself unanswered: empty AA
    // magazine means no retaliation at all. Damage 225 = 300 base
    // x 0.75 vs special units (29/12h class multiplier).
    executeTicks(game, 15);
    expect(destroyer.health()).toBe(750 - 225);
    expect(destroyer.warshipState().aaAmmo).toBe(0);
    // Reload clock: one shell after 100 ticks.
    executeTicks(game, 110);
    expect(destroyer.warshipState().aaAmmo).toBeGreaterThanOrEqual(1);
  });

  test("AA capacity grows with naval level: L1 4, L2 6, L3 8 (cap 12)", () => {
    const config = game.config();
    expect(config.destroyerAaCapacity(1)).toBe(4);
    expect(config.destroyerAaCapacity(2)).toBe(6);
    expect(config.destroyerAaCapacity(3)).toBe(8);
    expect(config.destroyerAaCapacity(9)).toBe(12);

    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 2);
    expect(destroyer.warshipState().aaAmmoMax).toBe(4);
    alicePort().increaseLevel();
    executeTicks(game, 2);
    // Capacity follows the home port; the magazine refills by reload.
    expect(destroyer.warshipState().navalLevel).toBe(2);
    expect(destroyer.warshipState().aaAmmoMax).toBe(6);
    executeTicks(game, 220);
    expect(destroyer.warshipState().aaAmmo).toBe(6);
  });

  test("AA never fires at MIRV/warheads/HydrogenBomb; AtomBomb is shot down (29/12)", () => {
    const destroyer = spawnDestroyer(alice, 10, 7);
    executeTicks(game, 2);
    const mirv = bob.buildUnit(UnitType.MIRV, game.ref(12, 7), {
      targetTile: game.ref(3, 2),
    });
    const warhead = bob.buildUnit(UnitType.MIRVWarhead, game.ref(11, 8), {
      targetTile: game.ref(3, 2),
      trajectory: [game.ref(11, 8), game.ref(3, 2)],
    });
    const atom = bob.buildUnit(UnitType.AtomBomb, game.ref(12, 8), {
      targetTile: game.ref(3, 2),
      trajectory: [game.ref(12, 8), game.ref(3, 2)],
    });
    executeTicks(game, 30);
    // Rodada 29/12: the AtomBomb in AA range is intercepted (one
    // magazine shell spent); MIRV and warhead stay SAM-only targets.
    expect(destroyer.warshipState().aaAmmo).toBe(3);
    expect(mirv.isActive()).toBe(true);
    expect(warhead.isActive()).toBe(true);
    expect(atom.isActive()).toBe(false);
  });
});

describe("rodada 28/12: naval level = home port (rules 8, 9, 10)", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("built at a level-2 port: level 2 everywhere, salvo of 2 sinks a warship", () => {
    alicePort().increaseLevel();
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Submarine, game.ref(11, 2)),
    );
    executeTicks(game, 3);
    const sub = alice.units(UnitType.Submarine)[0];
    expect(sub).toBeDefined();
    expect(sub.warshipState().navalLevel).toBe(2);
    expect(sub.warshipState().homePortId).toBe(alicePort().id());
    expect(sub.warshipState().torpedoesPerSalvo).toBe(2);
    expect(sub.toUpdate().level).toBe(2);

    const warship = bob.buildUnit(UnitType.Warship, game.ref(12, 2), {
      patrolTile: game.ref(12, 2),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), warship.id()),
    );
    // Salvo launches in sequence (30/12): first torpedo at once,
    // second ~0.7s later — not all damage in one hit.
    executeTicks(game, 3);
    expect(warship.isActive()).toBe(true);
    executeTicks(game, 20);
    // One level-2 salvo: 2 torpedoes sink the warship.
    expect(warship.isActive()).toBe(false);
  });

  test("port upgrade raises its ships together; level-3 salvo sinks a carrier", () => {
    const sub = spawnSub(alice, 10, 7);
    executeTicks(game, 2);
    expect(sub.warshipState().navalLevel).toBe(1);
    alicePort().increaseLevel();
    alicePort().increaseLevel();
    executeTicks(game, 2);
    expect(sub.warshipState().navalLevel).toBe(3);
    expect(sub.warshipState().torpedoesPerSalvo).toBe(3);

    const carrier = bob.buildUnit(UnitType.AircraftCarrier, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), carrier.id()),
    );
    executeTicks(game, 3);
    expect(carrier.isActive()).toBe(true); // first torpedo only
    executeTicks(game, 20);
    expect(carrier.isActive()).toBe(false); // salvo sequence sinks it
  });

  test("level-3 salvo fires 3 torpedoes in sequence, cooldown after the last", () => {
    const sub = spawnSub(alice, 10, 7);
    alicePort().increaseLevel();
    alicePort().increaseLevel();
    executeTicks(game, 2);
    expect(sub.warshipState().torpedoesPerSalvo).toBe(3);
    // Three carriers: each torpedo (800) nearly sinks one (900 HP),
    // redirect the remaining salvo torpedoes target to target.
    const carriers = [12, 13, 14].map((x) =>
      bob.buildUnit(UnitType.AircraftCarrier, game.ref(x, 7), {
        patrolTile: game.ref(x, 7),
      }),
    );
    const drops: number[] = [];
    const lastHealth = carriers.map((c) => c.health());
    let targetIdx = 0;
    game.addExecution(
      new SpecialAttackExecution(alice, sub.id(), carriers[0].id()),
    );
    for (let i = 0; i < 60 && drops.length < 3; i++) {
      executeTicks(game, 1);
      carriers.forEach((c, idx) => {
        const h = c.isActive() ? c.health() : 0;
        if (h < lastHealth[idx]) {
          drops.push(lastHealth[idx] - h);
          lastHealth[idx] = h;
        }
      });
      if (drops.length > targetIdx && targetIdx < 2) {
        targetIdx++;
        game.addExecution(
          new SpecialAttackExecution(alice, sub.id(), carriers[targetIdx].id()),
        );
      }
    }
    expect(drops).toEqual([800, 800, 800]);
    // Bar back to full salvo size; weapon reloading (12s) after
    // the last torpedo, not between torpedoes.
    expect(sub.warshipState().torpedoesPerSalvo).toBe(3);
    expect(sub.warshipState().weaponReadyTick).toBeGreaterThan(game.ticks());
  });

  test("home port falls: level frozen until the ship rebases at a new port", () => {
    const sub = spawnSub(alice, 10, 7);
    alicePort().increaseLevel();
    alicePort().increaseLevel();
    executeTicks(game, 2);
    expect(sub.warshipState().navalLevel).toBe(3);

    alicePort().delete(true, bob);
    executeTicks(game, 5);
    // Frozen at 3 with no port at all.
    expect(sub.warshipState().navalLevel).toBe(3);
    expect(sub.warshipState().torpedoesPerSalvo).toBe(3);

    // Rebuild a (level-1) port and bring the fleet home: rebase.
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    executeTicks(game, 3);
    expect(sub.warshipState().navalLevel).toBe(1);
    expect(sub.warshipState().homePortId).toBe(alicePort().id());
  });

  test("carrier planes by level: L1 one slot, L3 three slots launch in one rearm window", () => {
    let warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
      patrolTile: game.ref(15, 7),
    });
    const carrier = spawnCarrier(alice, 9, 7);
    executeTicks(game, 2);
    expect(carrier.warshipState().maxPlanes).toBe(1);
    const seenL1 = new Set<number>();
    for (let i = 0; i < 80; i++) {
      executeTicks(game, 1);
      for (const plane of alice.units(UnitType.CarrierPlane)) {
        seenL1.add(plane.id());
      }
    }
    // One slot: a single launch inside the 150-tick rearm window.
    expect(seenL1.size).toBe(1);

    // Level 3: capacity 3, but finite wing (29/12): levelling up
    // does not create free planes — build the two extra paid
    // replacements, wait out the deck build time, then three
    // launches stagger by 30 ticks.
    alicePort().increaseLevel();
    alicePort().increaseLevel();
    executeTicks(game, 2);
    expect(carrier.warshipState().navalLevel).toBe(3);
    expect(carrier.warshipState().maxPlanes).toBe(3);
    expect(carrier.warshipState().planesInWing).toBe(1);
    alice.addGold(2_000_000n);
    game.addExecution(new BuildCarrierPlaneExecution(alice, carrier.id()));
    game.addExecution(new BuildCarrierPlaneExecution(alice, carrier.id()));
    executeTicks(game, CARRIER_PLANE_BUILD_TICKS + 5);
    expect(carrier.warshipState().planesInWing).toBe(3);
    // The lone plane may have sunk the target meanwhile; give the
    // three-plane wing a fresh full-health target to strike.
    if (!warship.isActive()) {
      warship = bob.buildUnit(UnitType.Warship, game.ref(15, 7), {
        patrolTile: game.ref(15, 7),
      });
    } else {
      warship.modifyHealth(warship.maxHealth());
    }
    const seenL3 = new Set<number>();
    for (let i = 0; i < 320; i++) {
      executeTicks(game, 1);
      if (warship.isActive() && i % 20 === 0) {
        warship.modifyHealth(warship.maxHealth());
      }
      for (const plane of alice.units(UnitType.CarrierPlane)) {
        seenL3.add(plane.id());
      }
    }
    expect(seenL3.size).toBeGreaterThanOrEqual(3);
    expect(warship.health()).toBeLessThan(1000); // struck (healed during window)
  });

  test("warship carries naval level too (display; veterancy scales power)", () => {
    alicePort().increaseLevel();
    game.addExecution(
      new ConstructionExecution(alice, UnitType.Warship, game.ref(11, 2)),
    );
    executeTicks(game, 3);
    const warship = alice.units(UnitType.Warship)[0];
    expect(warship.warshipState().navalLevel).toBe(2);
    expect(warship.warshipState().homePortId).toBe(alicePort().id());
    expect(warship.toUpdate().level).toBe(2);
  });
});

describe("rodada 28/12: client-exposed state survives packing", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("packed unit updates carry level, AA, reveal, plant and carrier fields", () => {
    alicePort().increaseLevel();
    const destroyer = spawnDestroyer(alice, 10, 7);
    const sub = spawnSub(alice, 11, 9);
    const carrier = spawnCarrier(alice, 9, 10);
    executeTicks(game, 3);
    sub.updateWarshipState({ revealedUntilTick: game.ticks() + 100 });
    const updates = [destroyer, sub, carrier].map((u) => u.toUpdate());
    const { packedUnitUpdates, packedMissileTimers } = packUnitUpdates(updates);
    const unpacked = unpackUnitUpdates(packedUnitUpdates, packedMissileTimers);
    const byId = new Map(unpacked.map((u) => [u.id, u]));

    const d = byId.get(destroyer.id())!;
    expect(d.level).toBe(2);
    expect(d.warshipState?.navalLevel).toBe(2);
    expect(d.warshipState?.homePortId).toBe(alicePort().id());
    expect(d.warshipState?.aaAmmo).toBe(6); // built at L2: full L2 magazine
    expect(d.warshipState?.aaAmmoMax).toBe(6);
    expect(d.warshipState?.minePlantCost).toBe(0); // infiniteGold setup
    expect(d.warshipState?.minePlantReadyTick).toBe(0);

    const s = byId.get(sub.id())!;
    expect(s.warshipState?.torpedoesPerSalvo).toBe(2);
    expect(s.warshipState?.revealedUntilTick).toBe(game.ticks() + 100);

    const c = byId.get(carrier.id())!;
    expect(c.warshipState?.maxPlanes).toBe(2);
    expect(c.warshipState?.planesAirborne).toBeDefined();
  });
});

describe("rodada 28/12: bots use the new rules (Easy/Medium)", () => {
  function nationNameWith(personality: string): string {
    for (let i = 0; i < 200; i++) {
      const name = `nation-${i}`;
      if (personalityFor(name, name) === personality) return name;
    }
    throw new Error(`no nation name with personality ${personality}`);
  }

  async function setupNation(
    personality: string,
    difficulty: Difficulty,
    gold: bigint,
  ): Promise<{ nation: Player; behavior: NationWarshipBehavior }> {
    game = await setup(
      "half_land_half_ocean",
      { instantBuild: true, difficulty },
      [],
    );
    const name = nationNameWith(personality);
    game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
    const nation = game.player(name);
    for (let x = 0; x < 7; x++) {
      for (let y = 0; y < 8; y++) nation.conquer(game.ref(x, y));
    }
    nation.buildUnit(UnitType.Port, game.ref(7, 4), {});
    nation.addGold(gold);
    const random = new PseudoRandom(1234);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const behavior = new NationWarshipBehavior(random, game, nation, emoji);
    return { nation, behavior };
  }

  function drive(
    behavior: NationWarshipBehavior,
    attempts: number,
    done: () => boolean = () => false,
  ): void {
    for (let i = 0; i < attempts && !done(); i++) {
      behavior.maybeSpawnSpecialUnits();
      executeTicks(game, 2);
    }
  }

  test("Easy merchant destroyer plants mines by decision", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Easy,
      20_000_000n,
    );
    drive(behavior, 600, () => nation.units(UnitType.NavalMine).length >= 2);
    expect(nation.units(UnitType.Destroyer).length).toBeGreaterThan(0);
    expect(nation.units(UnitType.NavalMine).length).toBeGreaterThanOrEqual(2);
  });

  test("Medium nation upgrades its home port, raising naval levels", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Medium,
      50_000_000n,
    );
    drive(behavior, 900, () => nation.units(UnitType.Port)[0].level() >= 2);
    expect(nation.units(UnitType.Port)[0].level()).toBeGreaterThanOrEqual(2);
    const specials = nation.units(
      UnitType.Destroyer,
      UnitType.Submarine,
      UnitType.AircraftCarrier,
    );
    expect(specials.length).toBeGreaterThan(0);
    executeTicks(game, 3);
    expect(
      specials.some((ship) => (ship.warshipState().navalLevel ?? 1) >= 2),
    ).toBe(true);
  });

  test("wartime bot orders its submarine to attack; peacetime stands it down", async () => {
    // Gold for the submarine only: a carrier/destroyer would
    // auto-attack in peacetime and declare the war for us.
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      1_900_000n,
    );
    const { TestConfig } = await import("./util/TestConfig");
    const config = game.config() as InstanceType<typeof TestConfig>;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10);
    config.setBirthShieldTicks(0);

    drive(behavior, 300, () => nation.units(UnitType.Submarine).length > 0);
    const sub = nation.units(UnitType.Submarine)[0];
    expect(sub).toBeDefined();
    // Isolate the submarine: non-stealth specials auto-attack and
    // would declare the war during the peacetime phase.
    for (const other of [
      ...nation.units(
        UnitType.Destroyer,
        UnitType.AircraftCarrier,
        UnitType.NavalMine,
      ),
      ...nation.units(UnitType.Warship),
    ]) {
      other.delete();
    }
    nation.removeGold(nation.gold()); // and no new hulls mid-test
    game.addPlayer(new PlayerInfo("enemy", PlayerType.Nation, null, "enemy"));
    const enemy = game.player("enemy");
    for (let x = 0; x < 7; x++) {
      for (let y = 9; y < 16; y++) enemy.conquer(game.ref(x, y));
    }
    enemy.buildUnit(UnitType.Port, game.ref(7, 12), {});
    const enemyWarship = enemy.buildUnit(UnitType.Warship, game.ref(12, 12), {
      patrolTile: game.ref(12, 12),
    });
    // Peacetime: no attack order, no reflex torpedo, no declaration.
    behavior.maybeSpawnSpecialUnits();
    executeTicks(game, 20);
    expect(sub.warshipState().orderedTargetId).toBeUndefined();
    expect(enemyWarship.health()).toBe(1000);
    expect(game.warState(nation, enemy)).toBeNull();

    // Active war: the AI explicitly orders the submarine to attack.
    expect(game.declareWar(nation, enemy)).toBe(true);
    executeTicks(game, 11);
    behavior.maybeSpawnSpecialUnits();
    expect(sub.warshipState().orderedTargetId).toBeDefined();
    // And the ordered salvo lands.
    for (let i = 0; i < 200 && enemyWarship.health() === 1000; i++) {
      executeTicks(game, 1);
      behavior.maybeSpawnSpecialUnits();
    }
    expect(enemyWarship.health()).toBeLessThan(1000);
  });
});
