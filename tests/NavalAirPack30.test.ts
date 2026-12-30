import {
  Difficulty,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  AirfieldExecution,
  BomberExecution,
  FighterExecution,
} from "@openfront/engine/execution/AirForceExecution";
import { AttackExecution } from "@openfront/engine/execution/AttackExecution";
import { MoveWarshipExecution } from "@openfront/engine/execution/MoveWarshipExecution";
import { ShellExecution } from "@openfront/engine/execution/ShellExecution";
import {
  AircraftCarrierExecution,
  DestroyerExecution,
  SubmarineExecution,
} from "@openfront/engine/execution/SpecialNavalExecution";
import {
  fighterDamageDealt,
  fighterDamageTaken,
} from "@openfront/engine/game/AirLevel";
import { Game, Player, Unit } from "@openfront/engine/game/Game";
import { playerInfo, setup } from "./util/Setup";
import { expectSnapshotRoundTrip } from "./util/Snapshot";
import { TestConfig } from "./util/TestConfig";
import { executeTicks } from "./util/utils";

/**
 * Pack 30/12, fatia naval/aérea (itens 2,3,4,7,8,9,10):
 * destroyer canhão normal rápido + torpedo; reparo em porto
 * próprio grátis / aliado pago por HP, só fora de combate e sem
 * perseguidor, parado e devagar, com bloqueios; navio <30% sai
 * da formação, repara e volta, ordem manual vence; teto
 * proporcional de carriers/aeródromos (slice C) mesmo com ouro
 * infinito; cooldown de
 * reposição bombardeiro 20s / caça 10s reduzindo com o nível do
 * aeródromo e preço fixo; caça defensor sobre o próprio
 * território com vantagem, fora 50/50; bombardeiro mirando o
 * front suprime/atrasa o avanço, escalando com a quantidade.
 */

let game: Game;
let alice: Player;
let bob: Player;
let carol: Player;

async function setupSea(): Promise<void> {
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
  carol = game.player("carol");
  for (let x = 0; x < 7; x++) {
    alice.conquer(game.ref(x, 2));
    bob.conquer(game.ref(x, 12));
    carol.conquer(game.ref(x, 7));
  }
}

function spawnDestroyer(owner: Player, x: number, y: number): Unit {
  const destroyer = owner.buildUnit(UnitType.Destroyer, game.ref(x, y), {
    patrolTile: game.ref(x, y),
  });
  game.addExecution(new DestroyerExecution(destroyer));
  return destroyer;
}

function enableDiplomacy(): void {
  const config = game.config() as TestConfig;
  config.setStrongDiplomacy(true);
  config.setWarDeclarationWarningTicks(10);
  config.setBirthShieldTicks(0);
}

describe("item 2: destroyer fast cannon + torpedo", () => {
  beforeEach(setupSea);

  test("cannon is normal and fast, torpedo unchanged", () => {
    const config = game.config();
    expect(config.destroyerGunDamage()).toBe(60);
    expect(config.destroyerGunCooldown()).toBe(10); // 1s
    expect(config.destroyerTorpedoDamage()).toBe(450);
    expect(config.destroyerTorpedoCooldown()).toBe(50); // 5s
  });

  test("cannon fires alongside torpedo at an enemy destroyer in war", () => {
    enableDiplomacy();
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    spawnDestroyer(alice, 9, 7);
    const enemy = bob.buildUnit(UnitType.Destroyer, game.ref(12, 7), {
      patrolTile: game.ref(12, 7),
    });
    executeTicks(game, 15);
    // Torpedo (450) + at least one cannon shell (60) in 1.5s.
    expect(enemy.health()).toBeLessThanOrEqual(750 - 450 - 60);
  });
});

describe("itens 3/4: ship repair at own/ally port", () => {
  beforeEach(setupSea);

  test("under 30% leaves defensive line, repairs free at own port, returns to anchor", () => {
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const destroyer = spawnDestroyer(alice, 12, 2);
    destroyer.updateWarshipState({
      defensiveLineAnchor: game.ref(12, 2),
      patrolTile: game.ref(12, 2),
    });
    alice.setGold(100_000n);
    destroyer.modifyHealth(200 - destroyer.health()); // 200/750 = 27%
    executeTicks(game, 30);
    // Left the line and is in the repair cycle.
    expect(destroyer.warshipState().defensiveLineAnchor).toBeUndefined();
    expect(destroyer.warshipState().repairPortId).toBeDefined();
    expect(destroyer.health()).toBeGreaterThan(200);
    // Own port is free.
    expect(alice.gold()).toBe(100_000n);
    // Repairs to full and returns to its anchor station.
    executeTicks(game, 200);
    expect(destroyer.health()).toBe(destroyer.maxHealth());
    expect(destroyer.warshipState().repairPortId).toBeUndefined();
    expect(destroyer.warshipState().defensiveLineAnchor).toBe(game.ref(12, 2));
    expect(destroyer.warshipState().state).toBe("patrolling");
  });

  test("at exactly 30% it does not leave formation", () => {
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const destroyer = spawnDestroyer(alice, 12, 2);
    destroyer.modifyHealth(225 - destroyer.health()); // exactly 30%
    executeTicks(game, 10);
    expect(destroyer.warshipState().repairPortId).toBeUndefined();
  });

  test("ally port repairs paid per HP to the port owner (bot ally accepts)", async () => {
    // Carol is a nation bot ally: same cycle, payment accepted.
    game = await setup(
      "half_land_half_ocean",
      { infiniteGold: false, instantBuild: true, difficulty: Difficulty.Hard },
      [
        playerInfo("alice", PlayerType.Human),
        playerInfo("carol", PlayerType.Nation),
      ],
    );
    alice = game.player("alice");
    carol = game.player("carol");
    for (let x = 0; x < 7; x++) {
      alice.conquer(game.ref(x, 2));
      carol.conquer(game.ref(x, 7));
    }
    game.createAlliance(alice, carol);
    carol.buildUnit(UnitType.Port, game.ref(7, 7), {});
    const destroyer = spawnDestroyer(alice, 10, 7);
    alice.setGold(100_000n);
    carol.setGold(0n);
    destroyer.modifyHealth(200 - destroyer.health());
    executeTicks(game, 40);
    const healed = destroyer.health() - 200;
    expect(healed).toBeGreaterThan(0);
    // 100 gold per HP, paid to the ally port owner.
    expect(carol.gold()).toBe(BigInt(healed * 100));
    expect(alice.gold()).toBe(100_000n - BigInt(healed * 100));
  });

  test("repair pauses with a pursuer and resumes when clear", () => {
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const destroyer = spawnDestroyer(alice, 10, 2);
    destroyer.modifyHealth(200 - destroyer.health());
    executeTicks(game, 20);
    expect(destroyer.warshipState().state).toBe("docked");
    const healing = destroyer.health();
    expect(healing).toBeGreaterThan(200);
    // Enemy warship actively pursuing it: healing stops.
    const pursuer = bob.buildUnit(UnitType.Warship, game.ref(13, 2), {
      patrolTile: game.ref(13, 2),
    });
    pursuer.setTargetUnit(destroyer);
    executeTicks(game, 10);
    expect(destroyer.health()).toBe(healing);
    // Pursuer gone and quiet window passed: healing resumes.
    pursuer.setTargetUnit(undefined);
    executeTicks(game, 10);
    expect(destroyer.health()).toBeGreaterThan(healing);
  });

  test("manual order wins over repair", () => {
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    const destroyer = spawnDestroyer(alice, 10, 2);
    destroyer.modifyHealth(200 - destroyer.health());
    executeTicks(game, 20);
    expect(destroyer.warshipState().state).toBe("docked");
    game.addExecution(
      new MoveWarshipExecution(alice, [destroyer.id()], game.ref(14, 12)),
    );
    executeTicks(game, 5);
    expect(destroyer.warshipState().repairPortId).toBeUndefined();
    expect(destroyer.warshipState().state).toBe("patrolling");
    expect(destroyer.health()).toBeLessThan(destroyer.maxHealth());
  });

  test("carrier and submarine repair too; state survives snapshot", async () => {
    const port = alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    port.increaseLevel(); // capacity 2 ships repairing at once
    const carrier = alice.buildUnit(UnitType.AircraftCarrier, game.ref(10, 2), {
      patrolTile: game.ref(10, 2),
    });
    game.addExecution(new AircraftCarrierExecution(carrier));
    carrier.modifyHealth(200 - carrier.health()); // 200/900 = 22%
    const sub = alice.buildUnit(UnitType.Submarine, game.ref(10, 5), {
      patrolTile: game.ref(10, 5),
    });
    game.addExecution(new SubmarineExecution(sub));
    sub.modifyHealth(100 - sub.health()); // 100/500 = 20%
    executeTicks(game, 30);
    expect(carrier.health()).toBeGreaterThan(200);
    expect(sub.health()).toBeGreaterThan(100);
    await expectSnapshotRoundTrip(game, "half_land_half_ocean", 20);
  });

  test("blocked: ally-of-attacker port does not host repairs", () => {
    enableDiplomacy();
    game.createAlliance(alice, carol);
    game.createAlliance(carol, bob);
    carol.buildUnit(UnitType.Port, game.ref(7, 7), {});
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    expect(game.isWarActive(alice, bob)).toBe(true);
    const destroyer = spawnDestroyer(alice, 10, 7);
    destroyer.modifyHealth(200 - destroyer.health());
    executeTicks(game, 20);
    // Carol is bob's ally: her port is blocked for alice.
    expect(destroyer.warshipState().repairPortId).toBeUndefined();
    expect(destroyer.health()).toBe(200);
  });

  test("blocked: enemy defensive line blockading own port pauses repair choice", () => {
    enableDiplomacy();
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    expect(game.declareWar(alice, bob)).toBe(true);
    executeTicks(game, 15);
    const blocker = bob.buildUnit(UnitType.Destroyer, game.ref(11, 2), {
      patrolTile: game.ref(11, 2),
    });
    blocker.updateWarshipState({ defensiveLineAnchor: game.ref(11, 2) });
    const destroyer = spawnDestroyer(alice, 13, 5);
    destroyer.modifyHealth(200 - destroyer.health());
    executeTicks(game, 5);
    expect(destroyer.warshipState().repairPortId).toBeUndefined();
  });
});

describe("item 7: proportional caps even with infinite gold (slice C)", () => {
  beforeEach(setupSea);

  test("carrier cap grows with territory (minimum at start)", () => {
    alice.conquer(game.ref(7, 2));
    alice.buildUnit(UnitType.Port, game.ref(7, 2), {});
    // 8 of 128 land tiles on a continental map: cap = 3 + floor(2*16*8/128) = 5.
    const cap = game
      .config()
      .maxUnitsPerPlayer(
        UnitType.AircraftCarrier,
        alice,
        game.totalLandTiles(),
      );
    expect(cap).toBe(5);
    for (let i = 0; i < cap; i++) {
      alice.buildUnit(UnitType.AircraftCarrier, game.ref(10, 2), {
        patrolTile: game.ref(10, 2),
      });
    }
    // Infinite gold in this setup: cost is 0, cap still refuses.
    expect(alice.canBuild(UnitType.AircraftCarrier, game.ref(10, 2))).toBe(
      false,
    );
    // Conquering the whole landmass raises the cap to the
    // continental ceiling (16): building is allowed again.
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) alice.conquer(game.ref(x, y));
    }
    expect(alice.canBuild(UnitType.AircraftCarrier, game.ref(10, 2))).not.toBe(
      false,
    );
  });

  test("airfield cap is the continental ceiling at full territory, upgrade still allowed at cap", () => {
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 8; x++) alice.conquer(game.ref(x, y));
    }
    const cap = game
      .config()
      .maxUnitsPerPlayer(UnitType.Airfield, alice, game.totalLandTiles());
    expect(cap).toBe(24);
    let last: Unit | undefined;
    for (let i = 0; i < cap; i++) {
      last = alice.buildUnit(UnitType.Airfield, game.ref(0, 0), {});
    }
    expect(alice.canBuild(UnitType.Airfield, game.ref(6, 15))).toBe(false);
    alice.setGold(10_000_000n);
    expect(alice.canUpgradeUnit(last!)).toBe(true);
  });
});

describe("item 8: replacement cooldown by airfield level, fixed price", () => {
  beforeEach(setupSea);

  test("bomber 20s / fighter 10s at level 1, shrinking with level", () => {
    const config = game.config();
    expect(config.aircraftReplacementCooldownTicks(UnitType.Bomber, 1)).toBe(
      200,
    );
    expect(config.aircraftReplacementCooldownTicks(UnitType.Fighter, 1)).toBe(
      100,
    );
    expect(config.aircraftReplacementCooldownTicks(UnitType.Bomber, 3)).toBe(
      140,
    );
    expect(config.aircraftReplacementCooldownTicks(UnitType.Fighter, 5)).toBe(
      40,
    );
  });

  test("fixed price at any count", () => {
    const cost = (type: UnitType, extra: number) =>
      game.config().unitInfo(type).cost(game, alice, extra);
    // alice has infinite gold here, so price the curve via bob in
    // a non-infinite setup is covered by SpecialEconomy29; here
    // the curve itself is flat in extraUnits.
    expect(cost(UnitType.Fighter, 0)).toBe(cost(UnitType.Fighter, 10));
    expect(cost(UnitType.Bomber, 0)).toBe(cost(UnitType.Bomber, 10));
  });

  test("replacement fighter builds faster at a level-3 airfield", async () => {
    game = await setup(
      "big_plains",
      { infiniteGold: true, instantBuild: false, difficulty: Difficulty.Hard },
      [playerInfo("alice", PlayerType.Human)],
    );
    alice = game.player("alice");
    for (let x = 5; x < 60; x++) alice.conquer(game.ref(x, 50));
    const field = alice.buildUnit(UnitType.Airfield, game.ref(30, 50), {});
    field.increaseLevel();
    field.increaseLevel(); // level 3: fighter cooldown 70 ticks
    game.addExecution(
      new FighterExecution({ owner: alice, patrolTile: game.ref(30, 50) }),
    );
    executeTicks(game, 1); // execution init builds the fighter
    const fighter = alice.units(UnitType.Fighter)[0];
    expect(fighter.isUnderConstruction()).toBe(true);
    executeTicks(game, 60);
    expect(fighter.isUnderConstruction()).toBe(true);
    executeTicks(game, 10);
    expect(fighter.isUnderConstruction()).toBe(false);
  });
});

describe("item 9: fighter home-territory advantage", () => {
  test("over own territory +50% dealt / -50% taken, outside even", async () => {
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
    for (let x = 5; x < 60; x++) {
      alice.conquer(game.ref(x, 50));
      bob.conquer(game.ref(x, 120));
    }
    const home = alice.buildUnit(UnitType.Fighter, game.ref(30, 50), {
      patrolTile: game.ref(30, 50),
    });
    const away = alice.buildUnit(UnitType.Fighter, game.ref(30, 90), {
      patrolTile: game.ref(30, 90),
    });
    expect(fighterDamageDealt(game, home, 200)).toBe(300);
    expect(fighterDamageTaken(game, home, 200)).toBe(100);
    expect(fighterDamageDealt(game, away, 200)).toBe(200);
    expect(fighterDamageTaken(game, away, 200)).toBe(200);

    // Shell integration: coast-guard shell halved over home soil.
    const shooter = bob.buildUnit(UnitType.Warship, game.ref(28, 50), {
      patrolTile: game.ref(28, 50),
    });
    const shellHome = new ShellExecution(game.ref(28, 50), bob, shooter, home);
    shellHome.init(game, game.ticks());
    const shellAway = new ShellExecution(game.ref(28, 50), bob, shooter, away);
    shellAway.init(game, game.ticks());
    expect(shellHome.getEffectOnTargetForTesting()).toBeLessThan(
      shellAway.getEffectOnTargetForTesting(),
    );
  });
});

describe("item 10: bomber front suppression", () => {
  async function setupFront(withBomber: boolean): Promise<number> {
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
      for (let y = 45; y < 55; y++) alice.conquer(game.ref(x, y));
      for (let y = 55; y < 65; y++) bob.conquer(game.ref(x, y));
    }
    alice.setTroops(50_000);
    bob.setTroops(50_000);
    if (withBomber) {
      const field = alice.buildUnit(UnitType.Airfield, game.ref(40, 50), {});
      game.addExecution(new AirfieldExecution(field));
      const bomber = alice.buildUnit(UnitType.Bomber, game.ref(40, 50), {
        patrolTile: game.ref(40, 50),
      });
      game.addExecution(new BomberExecution(bomber));
    }
    const before = alice.numTilesOwned();
    game.addExecution(new AttackExecution(20_000, bob, alice.id()));
    executeTicks(game, 60);
    return before - alice.numTilesOwned();
  }

  test("suppression factors scale with bomber quantity", () => {
    const config = game.config();
    expect(config.bomberSuppressionSpeedFactor(0)).toBe(1);
    expect(config.bomberSuppressionSpeedFactor(1)).toBe(0.55);
    expect(config.bomberSuppressionSpeedFactor(2)).toBe(0.4);
    expect(config.bomberSuppressionSpeedFactor(3)).toBe(0.3);
    expect(config.bomberSuppressionLossFactor(3)).toBeGreaterThan(
      config.bomberSuppressionLossFactor(1),
    );
  });

  test("bomber auto-scrambles to the front and delays the land advance", async () => {
    const without = await setupFront(false);
    const withBomber = await setupFront(true);
    expect(without).toBeGreaterThan(0);
    expect(withBomber).toBeLessThan(without);
  });

  test("ordered front strike creates a suppression zone", async () => {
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
      bob.conquer(game.ref(x, 80));
    }
    const field = alice.buildUnit(UnitType.Airfield, game.ref(40, 50), {});
    game.addExecution(new AirfieldExecution(field));
    const bomber = alice.buildUnit(UnitType.Bomber, game.ref(40, 50), {
      patrolTile: game.ref(40, 50),
    });
    game.addExecution(new BomberExecution(bomber));
    // Move order onto enemy land = front-strike order.
    game.addExecution(
      new MoveWarshipExecution(alice, [bomber.id()], game.ref(40, 80)),
    );
    executeTicks(game, 30);
    expect(bomber.warshipState().suppressionTile).toBe(game.ref(40, 80));
    expect(bomber.warshipState().suppressionUntilTick).toBeGreaterThan(
      game.ticks(),
    );
  });
});
