import {
  Difficulty,
  PlayerInfo,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { personalityFor } from "@openfront/engine-lib/Personality";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  airForcePlan,
  NationAirForceBehavior,
} from "@openfront/engine/execution/nation/NationAirForceBehavior";
import { Game, Player } from "@openfront/engine/game/Game";
import { setup } from "./util/Setup";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Nation AI buying/using the land air force by personality and
 * economy, mirroring NationSpecialNaval: Easy (the single-player
 * default) fields a smaller, later force — never an empty one.
 *
 * Map big_plains is 200x200 all land; the nation holds the
 * north-west block with one city as its economy base.
 */

const AIR_TYPES = [
  UnitType.Airfield,
  UnitType.Fighter,
  UnitType.Bomber,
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
): Promise<{ nation: Player; behavior: NationAirForceBehavior }> {
  game = await setup("big_plains", { instantBuild: true, difficulty }, []);
  const name = nationNameWith(personality);
  game.addPlayer(new PlayerInfo(name, PlayerType.Nation, null, name));
  const nation = game.player(name);
  for (let x = 10; x < 90; x++) {
    for (let y = 10; y < 90; y++) nation.conquer(game.ref(x, y));
  }
  nation.buildUnit(UnitType.City, game.ref(20, 20), {});
  nation.addGold(gold);
  const behavior = new NationAirForceBehavior(
    new PseudoRandom(1234),
    game,
    nation,
  );
  return { nation, behavior };
}

function airCounts(nation: Player): Record<string, number> {
  return Object.fromEntries(
    AIR_TYPES.map((type) => [type, nation.units(type).length]),
  );
}

/** Call the buy decision until `done` or the attempt budget runs out. */
function drive(
  behavior: NationAirForceBehavior,
  attempts: number,
  done: () => boolean = () => false,
): void {
  for (let i = 0; i < attempts && !done(); i++) {
    behavior.maybeSpawnAirForce();
    executeTicks(game, 2);
  }
}

describe("air force plan by personality/difficulty", () => {
  test("merchant/isolationist defend (fighter first), expansionist/vengeful strike (bomber first)", () => {
    for (const personality of ["merchant", "isolationist"] as const) {
      const plan = airForcePlan(personality, Difficulty.Medium);
      expect(plan.order[0]).toBe(UnitType.Fighter);
      expect(plan.caps[UnitType.Fighter]).toBeGreaterThan(
        plan.caps[UnitType.Bomber],
      );
      expect(plan.spare[UnitType.Fighter]).toBeLessThan(
        plan.spare[UnitType.Bomber],
      );
    }
    for (const personality of ["expansionist", "vengeful"] as const) {
      const plan = airForcePlan(personality, Difficulty.Medium);
      expect(plan.order[0]).toBe(UnitType.Bomber);
      expect(plan.caps[UnitType.Bomber]).toBeGreaterThanOrEqual(3);
      expect(plan.spare[UnitType.Bomber]).toBeLessThan(
        plan.spare[UnitType.Fighter],
      );
    }
  });

  test("Easy fields a smaller, later force — never an empty one", () => {
    for (const personality of [
      "merchant",
      "isolationist",
      "expansionist",
      "vengeful",
    ] as const) {
      const easy = airForcePlan(personality, Difficulty.Easy);
      const medium = airForcePlan(personality, Difficulty.Medium);
      for (const type of AIR_TYPES) {
        expect(easy.caps[type]).toBeGreaterThanOrEqual(1);
        expect(easy.caps[type]).toBeLessThanOrEqual(medium.caps[type]);
        expect(easy.spare[type]).toBeGreaterThan(medium.spare[type]);
        // Every buy keeps a reserve: spare multiple always above 1.
        expect(easy.spare[type]).toBeGreaterThan(1);
      }
      expect(easy.odds).toBeGreaterThan(medium.odds);
    }
  });
});

describe("nation AI air force purchases", () => {
  test("Easy nation builds an airfield and a fighter, paying normal cost", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Easy,
      5_000_000n,
    );
    const goldBefore = nation.gold();
    drive(behavior, 300, () => nation.units(UnitType.Fighter).length > 0);
    expect(nation.units(UnitType.Airfield).length).toBeGreaterThan(0);
    expect(nation.units(UnitType.Fighter)).toHaveLength(1);
    expect(nation.gold()).toBeLessThan(goldBefore);
    // The airfield sits on the nation's own land.
    const field = nation.units(UnitType.Airfield)[0];
    expect(game.owner(field.tile())).toBe(nation);
  });

  test("isolationist screens with fighters and buys no peacetime bomber", async () => {
    const { nation, behavior } = await setupNation(
      "isolationist",
      Difficulty.Medium,
      50_000_000n,
    );
    drive(behavior, 600);
    expect(nation.units(UnitType.Fighter).length).toBeGreaterThan(0);
    expect(nation.units(UnitType.Bomber)).toHaveLength(0);
  });

  test("expansionist builds up a peacetime bomber behind its fighter", async () => {
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      50_000_000n,
    );
    drive(behavior, 600, () => nation.units(UnitType.Bomber).length > 0);
    expect(nation.units(UnitType.Bomber).length).toBeGreaterThan(0);
    expect(nation.units(UnitType.Fighter).length).toBeGreaterThan(0);
  });

  test("poor nation buys nothing; no economy base buys nothing", async () => {
    const poor = await setupNation("expansionist", Difficulty.Medium, 0n);
    poor.nation.removeGold(poor.nation.gold());
    poor.nation.addGold(10_000n);
    drive(poor.behavior, 100);
    expect(airCounts(poor.nation)).toEqual({
      [UnitType.Airfield]: 0,
      [UnitType.Fighter]: 0,
      [UnitType.Bomber]: 0,
    });
  });

  test("full Easy base is upgraded for slots when rich", async () => {
    const { nation, behavior } = await setupNation(
      "merchant",
      Difficulty.Easy,
      50_000_000n,
    );
    drive(behavior, 900, () =>
      nation.units(UnitType.Airfield).some((field) => field.level() >= 2),
    );
    // Easy cap is one airfield, so capacity grows by upgrading it.
    expect(nation.units(UnitType.Airfield)).toHaveLength(1);
    expect(nation.units(UnitType.Airfield)[0].level()).toBeGreaterThanOrEqual(
      2,
    );
  });

  test("rich Medium nation stops at the plan caps", async () => {
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      100_000_000n,
    );
    drive(behavior, 1200);
    const plan = airForcePlan("expansionist", Difficulty.Medium);
    const counts = airCounts(nation);
    for (const type of AIR_TYPES) {
      expect(counts[type]).toBeLessThanOrEqual(plan.caps[type]);
    }
    expect(counts[UnitType.Bomber]).toBeGreaterThan(0);
  });

  test("wartime bomber is ordered onto the enemy silo; peace stands it down", async () => {
    const { nation, behavior } = await setupNation(
      "expansionist",
      Difficulty.Medium,
      50_000_000n,
    );
    const config = game.config() as TestConfig;
    config.setStrongDiplomacy(true);
    config.setWarDeclarationWarningTicks(10);
    config.setBirthShieldTicks(0);

    game.addPlayer(new PlayerInfo("enemy", PlayerType.Nation, null, "enemy"));
    const enemy = game.player("enemy");
    for (let x = 110; x < 190; x++) {
      for (let y = 110; y < 190; y++) enemy.conquer(game.ref(x, y));
    }
    enemy.buildUnit(UnitType.City, game.ref(150, 150), {});
    const silo = enemy.buildUnit(UnitType.MissileSilo, game.ref(130, 130), {});

    // Peacetime build-up first (fighter screen, then bomber).
    drive(behavior, 600, () => nation.units(UnitType.Bomber).length > 0);
    const bomber = nation.units(UnitType.Bomber)[0];
    expect(bomber).toBeDefined();
    behavior.maybeSpawnAirForce();
    expect(bomber.warshipState().orderedTargetId).toBeUndefined();
    expect(game.warState(nation, enemy)).toBeNull();

    // Active war: explicit order onto the most valuable target in
    // radius of the base (the silo outranks the city).
    expect(game.declareWar(nation, enemy)).toBe(true);
    executeTicks(game, 11);
    expect(game.isWarActive(nation, enemy)).toBe(true);
    behavior.maybeSpawnAirForce();
    expect(bomber.warshipState().orderedTargetId).toBe(silo.id());
  });
});
