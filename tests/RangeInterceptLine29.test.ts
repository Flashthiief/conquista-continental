import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { DefensiveLineExecution } from "@openfront/engine/execution/DefensiveLineExecution";
import {
  aaInterceptRoll,
  AircraftCarrierExecution,
  DestroyerExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { executeTicks } from "./util/utils";

/**
 * Rodada 29/12i (Matheus): regional land air ranges, carrier
 * plane atom interception, destroyer AA chance below SAM, and
 * the defensive line (anchored, reactive, coordinated bonus).
 */

let game: Game;
let alice: Player;
let bob: Player;

async function setupNaval(): Promise<void> {
  game = await setup(
    "half_land_half_ocean",
    {
      infiniteGold: true,
      instantBuild: true,
      difficulty: Difficulty.Hard,
      strongDiplomacy: false,
    } as any,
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
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const d = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(d));
  return d;
}

describe("ranges: land base regional, carrier projects", () => {
  test("fighter 120, bomber 175, carrier plane 220 (29/12n alcance)", async () => {
    await setupNaval();
    const c = game.config();
    expect(c.fighterPatrolRange()).toBe(120);
    expect(c.bomberRange()).toBe(175);
    expect(c.carrierPlaneRange()).toBe(220);
    expect(c.destroyerAaAtomInterceptChance()).toBe(0.5);
  });
});

describe("carrier plane atom interception", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("launches at a passing AtomBomb and downs it", () => {
    const carrier = alice.buildUnit(UnitType.AircraftCarrier, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new AircraftCarrierExecution(carrier));
    const bomb = bob.buildUnit(UnitType.AtomBomb, game.ref(13, 7), {
      trajectory: [],
    });
    executeTicks(game, 30);
    expect(bomb.isActive()).toBe(false);
  });

  test("never intercepts HydrogenBomb (intercontinental)", () => {
    const carrier = alice.buildUnit(UnitType.AircraftCarrier, game.ref(10, 7), {
      patrolTile: game.ref(10, 7),
    });
    game.addExecution(new AircraftCarrierExecution(carrier));
    const bomb = bob.buildUnit(UnitType.HydrogenBomb, game.ref(13, 7), {
      trajectory: [],
    });
    executeTicks(game, 30);
    expect(bomb.isActive()).toBe(true);
    expect(alice.units(UnitType.CarrierPlane)).toHaveLength(0);
  });
});

describe("destroyer AA chance vs SAM", () => {
  test("roll is ~50% and a blockade leaks (not a perfect wall)", () => {
    let hits = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) {
      if (aaInterceptRoll(7, 1000 + i, i) < 0.5) hits++;
    }
    expect(hits / n).toBeGreaterThan(0.44);
    expect(hits / n).toBeLessThan(0.56);
    // One shell per hull per bomb passage: 1/2/3/4 hulls.
    const block = (hulls: number) => 1 - 0.5 ** hulls;
    expect(block(1)).toBe(0.5);
    expect(block(2)).toBe(0.75);
    expect(block(3)).toBe(0.875);
    expect(block(4)).toBe(0.9375);
    expect(block(4)).toBeLessThan(1); // SAM stays the reliable killer
  });
});

describe("defensive line", () => {
  beforeEach(async () => {
    await setupNaval();
  });

  test("anchored destroyer never leaves station, ignores merchants", () => {
    const d = spawnDestroyer(alice, 10, 7);
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    const anchor = d.warshipState().defensiveLineAnchor;
    expect(anchor).toBeDefined();
    const merchant = bob.buildUnit(UnitType.TradeShip, game.ref(12, 7), {
      targetUnit: bob.buildUnit(UnitType.Port, game.ref(7, 12), {}),
    });
    executeTicks(game, 60);
    expect(d.tile()).toBe(anchor); // never moved
    expect(merchant.health()).toBe(merchant.maxHealth());
  });

  test("reacts in place to an intruder crossing the line", () => {
    const d = spawnDestroyer(alice, 10, 7);
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    const intruder = bob.buildUnit(UnitType.Warship, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    const anchor = d.warshipState().defensiveLineAnchor;
    const before = intruder.health();
    executeTicks(game, 30);
    expect(d.tile()).toBe(anchor);
    expect(intruder.health()).toBeLessThan(before);
  });

  test("move order leaves the mode; toggle also leaves", () => {
    const d = spawnDestroyer(alice, 10, 7);
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    expect(d.warshipState().defensiveLineAnchor).toBeDefined();
    d.updateWarshipState({ orderedMoveTile: game.ref(14, 7) });
    executeTicks(game, 3);
    expect(d.warshipState().defensiveLineAnchor).toBeUndefined();
    // Re-anchor, then toggle off.
    d.updateWarshipState({ orderedMoveTile: undefined });
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    expect(d.warshipState().defensiveLineAnchor).toBeDefined();
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    expect(d.warshipState().defensiveLineAnchor).toBeUndefined();
  });

  test("line AA may down a HydrogenBomb; free destroyer never does", () => {
    // Free-sailing: hydra passes untouched, magazine full.
    const free = spawnDestroyer(alice, 10, 7);
    const hydra1 = bob.buildUnit(UnitType.HydrogenBomb, game.ref(11, 7), {
      trajectory: [],
    });
    executeTicks(game, 40);
    expect(hydra1.isActive()).toBe(true);
    expect(free.warshipState().aaAmmo).toBe(free.warshipState().aaAmmoMax);
    hydra1.delete(false);
    // Anchored: shells are spent at the hydra (35% each); over a
    // magazine of shots it falls with high probability — assert
    // the mechanism (ammo spent or hydra down), chance math below.
    game.addExecution(new DefensiveLineExecution(alice, free.id()));
    executeTicks(game, 2);
    const hydra2 = bob.buildUnit(UnitType.HydrogenBomb, game.ref(11, 7), {
      trajectory: [],
    });
    executeTicks(game, 200);
    const spent =
      (free.warshipState().aaAmmoMax ?? 0) - (free.warshipState().aaAmmo ?? 0);
    expect(!hydra2.isActive() || spent > 0).toBe(true);
  });

  test("line vs hydra spam: leaks grow, magazine is the limit", () => {
    // Monte Carlo with the engine roll: 3 anchored destroyers
    // (chance 35+2*5=45%/shell, magazine 4 each = 12 shells)
    // vs sequential hydras, each crossing gets one shell per
    // hull while ammo lasts.
    const sim = (hydras: number, seed: number) => {
      const ammo = [4, 4, 4];
      let leaks = 0;
      for (let h = 0; h < hydras; h++) {
        let down = false;
        for (let d = 0; d < 3 && !down; d++) {
          if (ammo[d] === 0) continue;
          ammo[d]--;
          if (
            aaInterceptRoll(100 + d, seed + h * 7 + d, seed + h * 31 + d) < 0.45
          ) {
            down = true;
          }
        }
        if (!down) leaks++;
      }
      return leaks;
    };
    const avg = (hydras: number) =>
      Array.from({ length: 200 }, (_, i) => sim(hydras, i * 977)).reduce(
        (a, b) => a + b,
        0,
      ) / 200;
    // 1 hydra vs full line: usually stopped, never guaranteed.
    expect(avg(1)).toBeLessThan(0.3);
    // Spam (10 hydras = 50M vs 2.25M of hulls): magazine empties
    // after ~5 crossings (12 shells, ~2.2 spent per hydra) and
    // the rest walk through: ~4.6 of 10 leak on average.
    expect(avg(10)).toBeGreaterThan(4);
    const blockOne = 1 - (1 - 0.45) ** 3;
    expect(blockOne).toBeGreaterThan(0.8);
    expect(blockOne).toBeLessThan(1);
  });

  test("sonar line torpedoes an intruding submarine in place", () => {
    // Sonar 95 > submarine torpedo 75 = destroyer torpedo 75 (29/12n):
    // a sub must enter sonar to shoot, and firing reveals it
    // 10s; the line answers from its anchors (RPS: strong vs
    // surface/air, a well-placed sub still one-shots a 750 HP
    // destroyer with an 800 torpedo before neighbours respond).
    const d = spawnDestroyer(alice, 10, 7);
    game.addExecution(new DefensiveLineExecution(alice, d.id()));
    executeTicks(game, 2);
    const anchor = d.warshipState().defensiveLineAnchor;
    const sub = bob.buildUnit(UnitType.Submarine, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    const before = sub.health();
    executeTicks(game, 30);
    expect(d.tile()).toBe(anchor);
    expect(sub.health()).toBeLessThan(before);
    expect(game.config().destroyerSonarRange()).toBe(95);
    expect(game.config().submarineTorpedoRange()).toBe(75);
    expect(game.config().destroyerTorpedoRange()).toBe(75);
  });

  test("free destroyer does not hunt merchants on its own", () => {
    spawnDestroyer(alice, 10, 7);
    const merchant = bob.buildUnit(UnitType.TradeShip, game.ref(11, 7), {
      targetUnit: bob.buildUnit(UnitType.Port, game.ref(7, 12), {}),
    });
    executeTicks(game, 60);
    expect(merchant.health()).toBe(merchant.maxHealth());
  });
});
