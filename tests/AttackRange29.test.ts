import {
  Difficulty,
  OrderedAttackBlock,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  packUnitUpdates,
  unpackUnitUpdates,
} from "@openfront/engine-lib/game/PackedUnitUpdates";
import {
  AirfieldExecution,
  BomberExecution,
  ESCORT_MIN_SEPARATION,
  escortWingOffset,
  FighterExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { DefensiveLineExecution } from "@openfront/engine/execution/DefensiveLineExecution";
import { SpecialAttackExecution } from "@openfront/engine/execution/SpecialAttackExecution";
import {
  DestroyerExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12n (Matheus jogando): alcance + comando de ataque.
 * - "Nao consigo fazer ataques com destroyer/submarino, clica
 *   atacar e nao obedecem" — the click/order path is exercised
 *   here end to end (order -> pursuit -> torpedo), in war, in
 *   peacetime (60s declaration) and under the birth shield, and
 *   the engine stamps orderedAttackBlock so the command bar can
 *   say WHY it is not firing yet.
 * - "Aerodromo em Cuba nao alcanca Belize, so Haiti" — ranges up
 *   a little, measured on the Americas map (see Config.bomberRange).
 * - Escort fighter glued/overlapping the bomber leaving the
 *   airfield: wing formation with a minimum separation, sampled
 *   every tick of the whole sortie.
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupAtlantic(): Promise<void> {
  game = await setup(
    "world",
    { infiniteGold: true, instantBuild: true, difficulty: Difficulty.Hard },
    [
      playerInfo("alice", PlayerType.Human),
      playerInfo("bob", PlayerType.Human),
    ],
  );
  alice = game.player("alice");
  bob = game.player("bob");
}

function spawnSub(x: number, y: number): Unit {
  const sub = alice.buildUnit(UnitType.Submarine, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new SubmarineExecution(sub));
  return sub;
}

function spawnDestroyer(x: number, y: number): Unit {
  const d = alice.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(d));
  return d;
}

describe("ranges 29/12n: a little more reach, counters intact", () => {
  test("fighter 120 < bomber 175 < carrier 220; torpedo 75 < sonar 95", async () => {
    await setupAtlantic();
    const c = game.config();
    expect(c.fighterPatrolRange()).toBe(120);
    expect(c.bomberRange()).toBe(175);
    expect(c.carrierPlaneRange()).toBe(220);
    expect(c.carrierPlaneInterceptRange()).toBe(120);
    expect(c.submarineTorpedoRange()).toBe(75);
    expect(c.destroyerTorpedoRange()).toBe(75);
    expect(c.destroyerBlockadeRadius()).toBe(75);
    expect(c.destroyerSonarRange()).toBe(95);
    // Relations that must not break:
    expect(c.fighterPatrolRange()).toBeGreaterThan(90); // was 90
    expect(c.fighterPatrolRange()).toBeLessThan(c.bomberRange());
    expect(c.bomberRange()).toBeLessThan(c.carrierPlaneRange());
    // Sonar > sub torpedo: the sub enters sonar to shoot and is
    // revealed 10s when it fires (defensive-line counter).
    expect(c.destroyerSonarRange()).toBeGreaterThan(c.submarineTorpedoRange());
    // Destroyer AA stays well under SAM; fighter still only
    // intercepts AtomBomb (never hydra/MIRV) by target list.
    // Real SAM level-1 radius is 70 (TestConfig flattens samRange).
    expect(c.destroyerAaRange()).toBeLessThan(70);
    expect(c.destroyerAaAtomInterceptChance()).toBeLessThan(1);
    // Cuba -> Belize, Americas map (manifest spawns + map.bin land):
    // westernmost Cuba land (1306,1652) to Belize spawn (1213,1779)
    // is 157 tiles; the bomber reaches it with a small margin.
    // Central Cuba spawn-to-spawn is 276: placement still matters.
    expect(c.bomberRange()).toBeGreaterThan(157);
    expect(c.bomberRange() - 157).toBeLessThanOrEqual(25);
  });
});

describe("attack order: player path (destroyer/submarine)", () => {
  beforeEach(async () => {
    await setupAtlantic();
  });

  for (const kind of ["submarine", "destroyer"] as const) {
    test(`${kind}: ordered from outside range, pursues a fleeing ship and torpedoes it`, () => {
      const attacker =
        kind === "submarine" ? spawnSub(510, 350) : spawnDestroyer(510, 350);
      // 100 tiles away: outside the 75 torpedo range.
      const target = bob.buildUnit(UnitType.Warship, game.ref(610, 350), {
        patrolTile: game.ref(610, 350),
      });
      game.addExecution(
        new SpecialAttackExecution(alice, attacker.id(), target.id()),
      );
      executeTicks(game, 3);
      // The bar can say "perseguindo" instead of silence.
      expect(attacker.warshipState().orderedAttackBlock).toBe(
        OrderedAttackBlock.Pursuing,
      );
      // Target flees at full ship speed (1 tile/tick); the 1.5x
      // ordered pursuit must still close and fire.
      let x = 610;
      // Until sunk: the destroyer's cannon chips it first, the
      // torpedo hitkill finishes it (slice B).
      for (let i = 0; i < 300 && target.isActive(); i++) {
        x += 1;
        target.move(game.ref(x, 350));
        executeTicks(game, 1);
      }
      // Coast guard dies to the one torpedo (slice B hitkill);
      // the order then stamps InvalidTarget on the dead hull.
      expect(target.isActive()).toBe(false);
      expect(
        attacker.warshipState().orderedAttackBlock === undefined ||
          attacker.warshipState().orderedAttackBlock ===
            OrderedAttackBlock.InvalidTarget,
      ).toBe(true);
      if (kind === "submarine") {
        // Firing revealed the sub for 10s (stealth rule kept).
        expect(attacker.warshipState().revealedUntilTick).toBeGreaterThan(
          game.ticks(),
        );
      }
    });

    test(`${kind}: ordered in range at a stopped ship fires at once (war/classic)`, () => {
      const attacker =
        kind === "submarine" ? spawnSub(510, 350) : spawnDestroyer(510, 350);
      const target = bob.buildUnit(UnitType.Warship, game.ref(560, 350), {
        patrolTile: game.ref(560, 350),
      });
      game.addExecution(
        new SpecialAttackExecution(alice, attacker.id(), target.id()),
      );
      // Torpedo flight at 50 tiles is ~15 ticks (slice B); the
      // destroyer's cannon connects sooner, the sub's hitkill
      // lands when the torpedo arrives.
      executeTicks(game, 25);
      expect(target.health()).toBeLessThan(target.maxHealth());
    });
  }

  test("peacetime: order declares war, bar says waiting, then it fires", () => {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(50);
    config.setBirthShieldTicks(0);
    const sub = spawnSub(510, 350);
    const target = bob.buildUnit(UnitType.Warship, game.ref(560, 350), {
      patrolTile: game.ref(560, 350),
    });
    game.addExecution(new SpecialAttackExecution(alice, sub.id(), target.id()));
    executeTicks(game, 10);
    // No surprise damage, war declared, reason stamped for the bar.
    expect(target.health()).toBe(target.maxHealth());
    expect(game.warState(alice, bob)).not.toBeNull();
    expect(sub.warshipState().orderedAttackBlock).toBe(
      OrderedAttackBlock.WaitingWar,
    );
    // Warning window over: the standing order fires on its own.
    executeTicks(game, 80);
    expect(target.isActive()).toBe(false); // slice B hitkill
    expect(
      sub.warshipState().orderedAttackBlock === undefined ||
        sub.warshipState().orderedAttackBlock ===
          OrderedAttackBlock.InvalidTarget,
    ).toBe(true);
  });

  test("birth shield: order held, bar says shield, no war declared", () => {
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(50);
    config.setBirthShieldTicks(100_000);
    const destroyer = spawnDestroyer(510, 350);
    const target = bob.buildUnit(UnitType.Warship, game.ref(560, 350), {
      patrolTile: game.ref(560, 350),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, destroyer.id(), target.id()),
    );
    executeTicks(game, 10);
    expect(target.health()).toBe(target.maxHealth());
    expect(game.warState(alice, bob)).toBeNull();
    expect(destroyer.warshipState().orderedAttackBlock).toBe(
      OrderedAttackBlock.BirthShield,
    );
  });

  test("ally target: order refused with a stamped reason, never fired on", () => {
    alice.createAllianceRequest(bob)?.accept();
    expect(alice.isAlliedWith(bob)).toBe(true);
    const sub = spawnSub(510, 350);
    const target = bob.buildUnit(UnitType.Warship, game.ref(560, 350), {
      patrolTile: game.ref(560, 350),
    });
    game.addExecution(new SpecialAttackExecution(alice, sub.id(), target.id()));
    executeTicks(game, 10);
    expect(target.health()).toBe(target.maxHealth());
    expect(sub.warshipState().orderedTargetId).toBeUndefined();
    expect(sub.warshipState().orderedAttackBlock).toBe(
      OrderedAttackBlock.InvalidTarget,
    );
  });

  test("defensive line: attack order leaves the anchor and hunts", () => {
    const destroyer = spawnDestroyer(510, 350);
    game.addExecution(new DefensiveLineExecution(alice, destroyer.id()));
    executeTicks(game, 2);
    expect(destroyer.warshipState().defensiveLineAnchor).toBeDefined();
    const target = bob.buildUnit(UnitType.Warship, game.ref(560, 350), {
      patrolTile: game.ref(560, 350),
    });
    game.addExecution(
      new SpecialAttackExecution(alice, destroyer.id(), target.id()),
    );
    executeTicks(game, 10);
    expect(destroyer.warshipState().defensiveLineAnchor).toBeUndefined();
    expect(target.health()).toBeLessThan(target.maxHealth());
  });

  test("orderedAttackBlock survives packed unit updates to the client", () => {
    const sub = spawnSub(510, 350);
    sub.updateWarshipState({
      orderedTargetId: 999,
      orderedAttackBlock: OrderedAttackBlock.WaitingWar,
    });
    const { packedUnitUpdates, packedMissileTimers } = packUnitUpdates([
      sub.toUpdate(),
    ]);
    const [unpacked] = unpackUnitUpdates(
      packedUnitUpdates,
      packedMissileTimers,
    );
    expect(unpacked.warshipState?.orderedAttackBlock).toBe(
      OrderedAttackBlock.WaitingWar,
    );
  });
});

describe("escort formation 29/12n: wing slot, never glued to the bomber", () => {
  test("wing offset is perpendicular, opposite sides, same world side on return", () => {
    // Heading east: wing abeam (y), slightly astern (x).
    expect(escortWingOffset(1, 0, 1)).toEqual({ x: -6, y: 18 });
    expect(escortWingOffset(1, 0, -1)).toEqual({ x: -6, y: -18 });
    // Heading west (return leg): same world side (+y), astern flips.
    expect(escortWingOffset(-1, 0, 1)).toEqual({ x: 6, y: 18 });
    expect(escortWingOffset(-1, 0, -1)).toEqual({ x: 6, y: -18 });
    // Heading south-east: offset is perpendicular to the axis.
    const o = escortWingOffset(1, 1, 1);
    expect(Math.hypot(o.x, o.y)).toBeGreaterThanOrEqual(ESCORT_MIN_SEPARATION);
  });

  test("two escorts, opposite wings, min separation all sortie (takeoff to landing)", async () => {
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
    for (let x = 5; x < 60; x++) alice.conquer(game.ref(x, 50));
    const field = alice.buildUnit(UnitType.Airfield, game.ref(20, 50), {});
    field.increaseLevel();
    field.increaseLevel();
    game.addExecution(new AirfieldExecution(field));
    const fighters = [0, 1].map(() => {
      const f = alice.buildUnit(UnitType.Fighter, game.ref(20, 50), {
        patrolTile: game.ref(20, 50),
      });
      game.addExecution(new FighterExecution(f));
      return f;
    });
    const bomber = alice.buildUnit(UnitType.Bomber, game.ref(20, 50), {
      patrolTile: game.ref(20, 50),
    });
    game.addExecution(new BomberExecution(bomber));
    const city = bob.buildUnit(UnitType.City, game.ref(150, 50), {});
    game.addExecution(
      new SpecialAttackExecution(alice, bomber.id(), city.id()),
    );

    const dist = (a: Unit, b: Unit) =>
      Math.sqrt(game.euclideanDistSquared(a.tile(), b.tile()));
    let minSep = Infinity;
    let minPair = Infinity;
    let sawEscort = false;
    let struck = false;
    for (let tick = 0; tick < 400; tick++) {
      executeTicks(game, 1);
      const escorting = fighters.filter(
        (f) => f.warshipState().escortBomberId === bomber.id(),
      );
      if (escorting.length > 0 && bomber.warshipState().state !== "docked") {
        sawEscort = true;
        for (const f of escorting) {
          if (f.warshipState().state !== "docked") {
            minSep = Math.min(minSep, dist(f, bomber));
          }
        }
        if (escorting.length === 2) {
          minPair = Math.min(minPair, dist(escorting[0], escorting[1]));
          // Opposite wings: one north, one south of the bomber.
          const sides = escorting.map((f) =>
            Math.sign(game.y(f.tile()) - game.y(bomber.tile())),
          );
          if (tick > 20 && bomber.warshipState().state === "patrolling") {
            expect(new Set(sides).size).toBe(2);
          }
        }
      }
      if (city.structureDamage() > 0) struck = true;
      if (struck && bomber.warshipState().state === "docked") break;
    }
    expect(sawEscort).toBe(true);
    expect(struck).toBe(true);
    // Both fighters were assigned (one each side).
    expect(
      fighters.every((f) => f.warshipState().escortBomberId !== undefined) ||
        minPair !== Infinity,
    ).toBe(true);
    expect(minSep).toBeGreaterThanOrEqual(ESCORT_MIN_SEPARATION);
    expect(minPair).toBeGreaterThanOrEqual(2 * ESCORT_MIN_SEPARATION);
  });
});
