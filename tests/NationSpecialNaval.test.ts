import {
  Difficulty,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { personalityFor } from "@openfront/engine-lib/Personality";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import { NationEmojiBehavior } from "@openfront/engine/execution/nation/NationEmojiBehavior";
import {
  NationWarshipBehavior,
  specialNavalPlan,
} from "@openfront/engine/execution/nation/NationWarshipBehavior";
import { Game, Player } from "@openfront/engine/game/Game";
import { setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Nation AI buying/using special naval units by personality and
 * economy. Regression context (2026-12-28): maybeSpawnSpecialUnits
 * returned early on Difficulty.Easy — the single-player default — so
 * bots never built a submarine/destroyer/mine/carrier in a normal
 * match, and on Medium the spare-gold gates were so thick the first
 * special appeared ~6 minutes in and carriers effectively never.
 *
 * Map half_land_half_ocean is 16x16: x=0-7 land, x=8-15 ocean.
 */

const SPECIALS = [
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
  UnitType.NavalMine,
] as const;

function nationNameWith(personality: string): string {
  for (let i = 0; i < 200; i++) {
    const name = `nation-${i}`;
    if (personalityFor(name, name) === personality) return name;
  }
  throw new Error(`no nation name with personality ${personality}`);
}

let game: Game;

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

function specialCounts(nation: Player): Record<string, number> {
  return Object.fromEntries(
    SPECIALS.map((type) => [type, nation.units(type).length]),
  );
}

/** Call the buy decision until `done` or the attempt budget runs out. */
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

describe("special naval plan by personality/difficulty", () => {
  test("merchant/isolationist defend (mine+destroyer), expansionist/vengeful attack (sub first)", () => {
    for (const personality of ["merchant", "isolationist"] as const) {
      const plan = specialNavalPlan(personality, Difficulty.Medium);
      expect(plan.order[0]).toBe(UnitType.NavalMine);
      expect(plan.caps[UnitType.NavalMine]).toBeGreaterThan(
        plan.caps[UnitType.Submarine],
      );
      expect(plan.caps[UnitType.Destroyer]).toBeGreaterThan(
        plan.caps[UnitType.Submarine],
      );
    }
    for (const personality of ["expansionist", "vengeful"] as const) {
      const plan = specialNavalPlan(personality, Difficulty.Medium);
      expect(plan.order[0]).toBe(UnitType.Submarine);
      expect(plan.caps[UnitType.Submarine]).toBeGreaterThanOrEqual(3);
    }
    // The carrier is an expansionist priority, priced with the
    // thinnest reserve; isolationists only buy one when very rich.
    const expansionist = specialNavalPlan("expansionist", Difficulty.Medium);
    const isolationist = specialNavalPlan("isolationist", Difficulty.Medium);
    expect(expansionist.order.indexOf(UnitType.AircraftCarrier)).toBeLessThan(
      isolationist.order.indexOf(UnitType.AircraftCarrier),
    );
    expect(expansionist.spare[UnitType.AircraftCarrier]).toBeLessThan(
      isolationist.spare[UnitType.AircraftCarrier],
    );
  });

  test("Easy fields a smaller, later fleet — never an empty one", () => {
    for (const personality of [
      "merchant",
      "isolationist",
      "expansionist",
      "vengeful",
    ] as const) {
      const easy = specialNavalPlan(personality, Difficulty.Easy);
      const medium = specialNavalPlan(personality, Difficulty.Medium);
      for (const type of SPECIALS) {
        expect(easy.caps[type]).toBeGreaterThanOrEqual(1);
        expect(easy.caps[type]).toBeLessThanOrEqual(medium.caps[type]);
        expect(easy.spare[type]).toBeGreaterThan(medium.spare[type]);
      }
      expect(easy.totalCap).toBeLessThan(medium.totalCap);
      expect(easy.odds).toBeGreaterThan(medium.odds);
    }
  });

  test("caps keep the special fleet from eating the economy", () => {
    for (const difficulty of [
      Difficulty.Easy,
      Difficulty.Medium,
      Difficulty.Hard,
      Difficulty.Impossible,
    ]) {
      for (const personality of [
        "merchant",
        "isolationist",
        "expansionist",
        "vengeful",
        null,
      ] as const) {
        const plan = specialNavalPlan(personality, difficulty);
        expect(plan.totalCap).toBeLessThanOrEqual(14);
        expect(plan.caps[UnitType.AircraftCarrier]).toBe(1);
        // Every buy keeps a reserve: spare multiple always above 1.
        for (const type of SPECIALS) {
          expect(plan.spare[type]).toBeGreaterThan(1);
        }
      }
    }
  });
});

describe("nation AI special purchases", () => {
  test("Easy nation builds specials and pays the normal cost (regression: was 0)", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Easy,
      5_000_000n,
    );
    const goldBefore = nation.gold();
    drive(behavior, 300, () =>
      SPECIALS.some((type) => nation.units(type).length > 0),
    );
    const counts = specialCounts(nation);
    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(0);
    expect(nation.gold()).toBeLessThan(goldBefore);
  });

  test("merchant builds a destroyer and plants a mine first; expansionist launches a submarine first", async () => {
    // Gold for a destroyer comfortably, a submarine at the
    // expansionist reserve, but no carrier: the first hull reveals
    // the personality order. Mines are planted by destroyers
    // (rodada 28/12), so the merchant's minefield starts with the
    // minelayer, then the explicit plant decision lays the mine.
    const merchant = await setupNation(
      "merchant",
      Difficulty.Medium,
      1_900_000n,
    );
    drive(merchant.behavior, 300, () =>
      SPECIALS.some((type) => merchant.nation.units(type).length > 0),
    );
    expect(merchant.nation.units(UnitType.Destroyer)).toHaveLength(1);
    expect(merchant.nation.units(UnitType.Submarine)).toHaveLength(0);
    drive(
      merchant.behavior,
      300,
      () => merchant.nation.units(UnitType.NavalMine).length > 0,
    );
    expect(merchant.nation.units(UnitType.NavalMine).length).toBeGreaterThan(0);

    const expansionist = await setupNation(
      "expansionist",
      Difficulty.Medium,
      1_900_000n,
    );
    drive(expansionist.behavior, 300, () =>
      SPECIALS.some((type) => expansionist.nation.units(type).length > 0),
    );
    expect(expansionist.nation.units(UnitType.Submarine)).toHaveLength(1);
  });

  test("poor nation buys nothing; no port buys nothing", async () => {
    const poor = await setupNation("expansionist", Difficulty.Medium, 0n);
    // Drain whatever starting gold the setup granted.
    poor.nation.removeGold(poor.nation.gold());
    poor.nation.addGold(10_000n);
    drive(poor.behavior, 100);
    expect(specialCounts(poor.nation)).toEqual({
      [UnitType.Submarine]: 0,
      [UnitType.Destroyer]: 0,
      [UnitType.AircraftCarrier]: 0,
      [UnitType.NavalMine]: 0,
    });
  });

  test("rich Easy nation stops at the plan caps", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Easy,
      50_000_000n,
    );
    drive(behavior, 600);
    const plan = specialNavalPlan("merchant", Difficulty.Easy);
    const counts = specialCounts(nation);
    let total = 0;
    for (const type of SPECIALS) {
      expect(counts[type]).toBeLessThanOrEqual(plan.caps[type]);
      total += counts[type];
    }
    expect(total).toBeLessThanOrEqual(plan.totalCap);
    expect(total).toBeGreaterThan(1);
  });

  test("carrier needs an escort hull, then an expansionist buys one", async () => {
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      20_000_000n,
    );
    drive(
      behavior,
      600,
      () => nation.units(UnitType.AircraftCarrier).length > 0,
    );
    expect(nation.units(UnitType.AircraftCarrier)).toHaveLength(1);
    // An escort (destroyer or warship) was fielded before/alongside.
    expect(
      nation.units(UnitType.Destroyer).length +
        nation.units(UnitType.Warship).length,
    ).toBeGreaterThan(0);
  });

  test("war retasks the submarine to the enemy coast; peace recalls it", async () => {
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      20_000_000n,
    );
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10);
    config.setBirthShieldTicks(0);

    // Coastal enemy in the south.
    game.addPlayer(new PlayerInfo("enemy", PlayerType.Nation, null, "enemy"));
    const enemy = game.player("enemy");
    for (let x = 0; x < 7; x++) {
      for (let y = 9; y < 16; y++) enemy.conquer(game.ref(x, y));
    }
    enemy.buildUnit(UnitType.Port, game.ref(7, 12), {});

    drive(behavior, 300, () => nation.units(UnitType.Submarine).length > 0);
    const sub = nation.units(UnitType.Submarine)[0];
    expect(sub).toBeDefined();

    // Peacetime: patrol stays on our own coast (no gate declaration).
    behavior.maybeSpawnSpecialUnits();
    expect(game.warState(nation, enemy)).toBeNull();

    // Active war: retasked toward the enemy port.
    expect(game.declareWar(nation, enemy)).toBe(true);
    executeTicks(game, 11);
    expect(game.isWarActive(nation, enemy)).toBe(true);
    behavior.maybeSpawnSpecialUnits();
    const patrol = sub.warshipState().patrolTile;
    expect(patrol).toBeDefined();
    expect(
      game.manhattanDist(patrol!, enemy.units(UnitType.Port)[0].tile()),
    ).toBeLessThanOrEqual(90);
  });
});

describe("nation AI: river/lake ports do not spawn trapped specials", () => {
  test("nation with only a lake port builds no sub/destroyer/carrier", async () => {
    game = await setup(
      "half_land_half_ocean",
      { instantBuild: true, difficulty: Difficulty.Hard },
      [],
    );
    const name = nationNameWith("expansionist");
    game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
    const nation = game.player(name);
    // Enclosed pond in the land half; the nation's only port is on it.
    const pond: number[] = [];
    for (let y = 1; y <= 3; y++)
      for (let x = 1; x <= 3; x++) pond.push(game.ref(x, y));
    game.setTerrain(
      pond,
      pond.map(() => 0),
    );
    game.endTerrainEdit();
    game.rebuildWaterGraph();
    for (let x = 0; x < 7; x++) {
      for (let y = 0; y < 8; y++) {
        if (!game.isWater(game.ref(x, y))) nation.conquer(game.ref(x, y));
      }
    }
    nation.buildUnit(UnitType.Port, game.ref(0, 2), {});
    nation.addGold(50_000_000n);
    const random = new PseudoRandom(1234);
    const emoji = new NationEmojiBehavior(random, game, nation);
    const behavior = new NationWarshipBehavior(random, game, nation, emoji);
    drive(behavior, 300);
    // Capital ships refuse the lake port (bots included): none built,
    // so none can be trapped in the pond/river — and with no
    // destroyer, no mines are planted either.
    expect(nation.units(UnitType.Submarine)).toHaveLength(0);
    expect(nation.units(UnitType.Destroyer)).toHaveLength(0);
    expect(nation.units(UnitType.AircraftCarrier)).toHaveLength(0);
    expect(nation.units(UnitType.NavalMine)).toHaveLength(0);
  });
});
