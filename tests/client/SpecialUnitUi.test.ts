import { readFileSync } from "fs";
import { join } from "path";
import { UnitType } from "../../packages/engine-api/src/game/GameTypes";
import {
  airfieldBuildBlock,
  attackOrderStatus,
  defensiveLineUnderAttack,
  directSpecialTargetRadius,
  findSpecialTarget,
  isLandAircraft,
  isSpecialCommandUnit,
  isTorpedoUnit,
  plantMineButtonState,
  resolveSpecialClick,
  specialTargetRadius,
  specialTargetTypes,
  specialUnitStatus,
} from "../../src/client/controllers/SpecialUnitCommands";
import { COLUMN_DEFS } from "../../src/client/hud/layers/lib/StatsColumns";
import {
  AIR_FORCE_UNIT_TYPES,
  PLAYER_INFO_UNIT_COUNTERS,
  SPECIAL_UNIT_TYPES,
} from "../../src/client/hud/layers/lib/UnitCounters";

const root = join(__dirname, "..", "..");
const lang = (name: string) =>
  JSON.parse(readFileSync(join(root, "resources/lang", name), "utf8"));

describe("top player-info unit counters (feedback 2026-12-28)", () => {
  it("includes the originals and all five special naval units", () => {
    const types = PLAYER_INFO_UNIT_COUNTERS.map((c) => c.type);
    for (const type of [
      UnitType.City,
      UnitType.Factory,
      UnitType.Port,
      UnitType.MissileSilo,
      UnitType.SAMLauncher,
      UnitType.Warship,
      ...SPECIAL_UNIT_TYPES,
    ]) {
      expect(types).toContain(type);
    }
    expect(SPECIAL_UNIT_TYPES).toEqual([
      UnitType.Submarine,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
      UnitType.CarrierPlane,
      UnitType.NavalMine,
    ]);
    expect(new Set(types).size).toBe(types.length);
  });

  it("every counter icon file exists and its label is translated", () => {
    const pt = lang("pt-BR.json");
    const en = lang("en.json");
    for (const counter of PLAYER_INFO_UNIT_COUNTERS) {
      expect(() =>
        readFileSync(join(root, "resources/images", counter.icon)),
      ).not.toThrow();
      const key = counter.labelKey.replace("unit_type.", "");
      expect(pt.unit_type[key]).toBeTruthy();
      expect(en.unit_type[key]).toBeTruthy();
    }
  });

  it("player stats columns include the five specials, counting levels", () => {
    const byId = new Map(COLUMN_DEFS.map((c) => [c.id, c]));
    const player = {
      totalUnitLevels: (type: UnitType) =>
        ({
          [UnitType.Destroyer]: 2,
          [UnitType.Submarine]: 3,
          [UnitType.AircraftCarrier]: 1,
          [UnitType.CarrierPlane]: 1,
          [UnitType.NavalMine]: 7,
        })[type as string] ?? 0,
    } as never;
    const game = {} as never;
    expect(byId.get("destroyers")?.value?.(player, game)).toBe(2);
    expect(byId.get("submarines")?.value?.(player, game)).toBe(3);
    expect(byId.get("carriers")?.value?.(player, game)).toBe(1);
    expect(byId.get("carrierPlanes")?.value?.(player, game)).toBe(1);
    expect(byId.get("navalMines")?.value?.(player, game)).toBe(7);
  });
});

describe("special unit command bar / sword logic", () => {
  it("only sub, destroyer and carrier get the command bar", () => {
    expect(isSpecialCommandUnit(UnitType.Submarine)).toBe(true);
    expect(isSpecialCommandUnit(UnitType.Destroyer)).toBe(true);
    expect(isSpecialCommandUnit(UnitType.AircraftCarrier)).toBe(true);
    expect(isSpecialCommandUnit(UnitType.Warship)).toBe(false);
    expect(isSpecialCommandUnit(UnitType.NavalMine)).toBe(false);
    expect(isSpecialCommandUnit(UnitType.CarrierPlane)).toBe(false);
  });

  it("direct flow (no mode): enemy = attack, water = move, land = ignore", () => {
    expect(
      resolveSpecialClick(null, { hasEnemyTarget: true, isWater: true }),
    ).toBe("attack");
    expect(
      resolveSpecialClick(null, { hasEnemyTarget: true, isWater: false }),
    ).toBe("attack");
    expect(
      resolveSpecialClick(null, { hasEnemyTarget: false, isWater: true }),
    ).toBe("move");
    expect(
      resolveSpecialClick(null, { hasEnemyTarget: false, isWater: false }),
    ).toBe("ignore");
  });

  it("attack mode (sword): only a target attacks; a miss stays armed, never moves (29/12n)", () => {
    expect(
      resolveSpecialClick("attack", { hasEnemyTarget: true, isWater: false }),
    ).toBe("attack");
    // The old water fallback turned an off click on an enemy ship
    // into a move order to empty water ("nao obedece", 29/12n).
    expect(
      resolveSpecialClick("attack", { hasEnemyTarget: false, isWater: true }),
    ).toBe("keep-mode");
    expect(
      resolveSpecialClick("attack", { hasEnemyTarget: false, isWater: false }),
    ).toBe("keep-mode");
  });

  it("move/patrol mode: water moves even next to an enemy, land stays armed", () => {
    for (const mode of ["move", "patrol"] as const) {
      expect(
        resolveSpecialClick(mode, { hasEnemyTarget: true, isWater: true }),
      ).toBe("move");
      expect(
        resolveSpecialClick(mode, { hasEnemyTarget: false, isWater: false }),
      ).toBe("keep-mode");
    }
  });

  it("command labels and hints exist in PT-BR and EN", () => {
    for (const name of ["pt-BR.json", "en.json"]) {
      const commands = lang(name).special_commands;
      for (const key of [
        "attack",
        "move",
        "patrol",
        "cancel",
        "choose_target",
        "choose_move",
        "choose_patrol",
      ]) {
        expect(commands[key], `${name} ${key}`).toBeTruthy();
      }
    }
    expect(lang("pt-BR.json").special_commands.attack).toBe("Atacar");
    // Compact bar (feedback 2026-12-29 20:02): short labels, no wrap.
    const ptCmd = lang("pt-BR.json").special_commands;
    expect(ptCmd.destroyer_nuke).toBe("Bomba atômica · {cost}");
    expect(ptCmd.destroyer_nuke).not.toContain("raio");
    expect(ptCmd.destroyer_nuke_hint).toContain("{range}");
    expect(ptCmd.defensive_line_off).toBe("Sair da linha");
    const bar = readFileSync(
      join(root, "src/client/controllers/WarshipSelectionController.ts"),
      "utf8",
    );
    // One compact line (pack 30/12, item 11): nowrap row, small
    // buttons, sideways scroll instead of wrapping tall.
    expect(bar).toContain("padding:3px 6px");
    expect(bar).toContain("white-space:nowrap");
    expect(bar).toContain("flex-wrap:nowrap");
    expect(bar).toContain("max-width:98vw");
    expect(bar).not.toContain("flex-direction:column");
  });

  it("torpedo shortcut T: sub/destroyer only, target fires, miss stays armed (pack 30/12 item 1)", () => {
    expect(isTorpedoUnit(UnitType.Submarine)).toBe(true);
    expect(isTorpedoUnit(UnitType.Destroyer)).toBe(true);
    for (const t of [
      UnitType.AircraftCarrier,
      UnitType.Warship,
      UnitType.Fighter,
      UnitType.Bomber,
    ]) {
      expect(isTorpedoUnit(t)).toBe(false);
    }
    expect(
      resolveSpecialClick("torpedo", { hasEnemyTarget: true, isWater: true }),
    ).toBe("attack");
    expect(
      resolveSpecialClick("torpedo", { hasEnemyTarget: false, isWater: true }),
    ).toBe("keep-mode");
    expect(
      resolveSpecialClick("torpedo", {
        hasEnemyTarget: false,
        isWater: false,
      }),
    ).toBe("keep-mode");
    // Bar/tooltip/hint labels PT-BR + EN, shortcut on the button.
    for (const name of ["pt-BR.json", "en.json"]) {
      const commands = lang(name).special_commands;
      for (const key of [
        "torpedo",
        "torpedo_hint",
        "choose_torpedo",
        "torpedo_no_target",
      ]) {
        expect(commands[key], `${name} ${key}`).toBeTruthy();
      }
      expect(commands.torpedo).toContain("(T)");
      expect(commands.torpedo_hint).toContain("{range}");
      expect(commands.choose_torpedo).toContain("{range}");
    }
    // KeyT wiring + attack-ratio yield while a torpedo unit is selected.
    const bar = readFileSync(
      join(root, "src/client/controllers/WarshipSelectionController.ts"),
      "utf8",
    );
    expect(bar).toContain('e.code === "KeyT"');
    expect(bar).toContain("torpedoShortcutActive");
    const input = readFileSync(
      join(root, "src/client/InputHandler.ts"),
      "utf8",
    );
    expect(input).toContain("torpedoShortcutActive");
  });

  it("defensive line alert + anchored radii (pack 30/12 item 11)", () => {
    const base = {
      state: "patrolling",
      lastCombatTick: 900,
      veterancy: 0,
      veterancyProgress: 0,
    } as const;
    // Anchored + hit 5s ago: alert. Anchored + old hit: quiet.
    expect(
      defensiveLineUnderAttack({ ...base, defensiveLineAnchor: 42 }, 950),
    ).toBe(true);
    expect(
      defensiveLineUnderAttack({ ...base, defensiveLineAnchor: 42 }, 1_500),
    ).toBe(false);
    // Free-sailing under fire never alerts; no state never alerts.
    expect(defensiveLineUnderAttack(base, 950)).toBe(false);
    expect(defensiveLineUnderAttack(undefined, 950)).toBe(false);
    for (const name of ["pt-BR.json", "en.json"]) {
      const commands = lang(name).special_commands;
      expect(commands.defensive_line_under_attack).toContain("{count}");
      expect(commands.anchored_radii).toContain("{sonar}");
      expect(commands.anchored_radii).toContain("{aa}");
    }
    const bar = readFileSync(
      join(root, "src/client/controllers/WarshipSelectionController.ts"),
      "utf8",
    );
    expect(bar).toContain("defensive-line-alert");
    expect(bar).toContain("setSelectionRangeCircles");
    expect(bar).toContain("destroyerSonarRange()");
    expect(bar).toContain("destroyerAaRange()");
    expect(bar).toContain("renderPackVersionBadge");
  });
});

describe("attack command feedback (29/12n)", () => {
  it("target click radius keeps ~20 screen px of slack at any zoom", () => {
    // Zoomed in: the old 10-tile floor.
    expect(specialTargetRadius(2)).toBe(10);
    // Zoomed out on a big map: a click on the sprite is many
    // tiles from its tile and must still find the target.
    expect(specialTargetRadius(0.5)).toBe(40);
    expect(specialTargetRadius(0.2)).toBe(100);
  });

  it("findSpecialTarget never offers an ally/teammate", () => {
    const me = { isFriendly: (o: unknown) => o === ally } as never;
    const ally = { name: "ally" };
    const enemy = { name: "enemy" };
    const mkUnit = (owner: unknown, tile: number) =>
      ({
        isActive: () => true,
        warshipStateOrUndefined: () => ({}),
        owner: () => owner,
        tile: () => tile,
      }) as never;
    const game = {
      units: () => [mkUnit(ally, 100), mkUnit(enemy, 103)],
      manhattanDist: (a: number, b: number) => Math.abs(a - b),
    } as never;
    // Click right on the ally: the enemy 3 tiles away is picked,
    // never the ally (the engine used to refuse it in silence).
    const found = findSpecialTarget(game, me, 100 as never, undefined, 10);
    expect(found?.owner()).toBe(enemy);
  });

  it("findSpecialTarget survives structure/trade-ship candidates (no warship state)", () => {
    // Regression 29/12 noite, found playing: warshipState() throws
    // on structures and trade ships, so any move/attack click with
    // one inside the radius died with a pageerror and the ship
    // "não respondia". Only docked planes are excluded.
    const enemy = { name: "enemy" };
    const me = { isFriendly: () => false } as never;
    const structure = {
      isActive: () => true,
      warshipState: () => {
        throw new Error("warshipState called on non-warship unit");
      },
      warshipStateOrUndefined: () => undefined,
      owner: () => enemy,
      tile: () => 102,
    } as never;
    const dockedPlane = {
      isActive: () => true,
      warshipStateOrUndefined: () => ({ state: "docked" }),
      owner: () => enemy,
      tile: () => 100,
    } as never;
    const game = {
      units: () => [dockedPlane, structure],
      manhattanDist: (a: number, b: number) => Math.abs(a - b),
    } as never;
    const found = findSpecialTarget(game, me, 100 as never, undefined, 10);
    expect(found).toBe(structure);
  });

  it("attack order status maps the engine block codes for the bar", () => {
    const base = {
      state: "patrolling",
      lastCombatTick: 0,
      veterancy: 0,
      veterancyProgress: 0,
    } as const;
    expect(attackOrderStatus(undefined)).toBeNull();
    expect(attackOrderStatus(base)).toBeNull();
    expect(attackOrderStatus({ ...base, orderedAttackBlock: 1 })).toBe(
      "pursuing",
    );
    expect(attackOrderStatus({ ...base, orderedAttackBlock: 2 })).toBe(
      "waiting_war",
    );
    expect(attackOrderStatus({ ...base, orderedAttackBlock: 3 })).toBe(
      "birth_shield",
    );
    expect(attackOrderStatus({ ...base, orderedAttackBlock: 4 })).toBe(
      "treaty_broken",
    );
    expect(attackOrderStatus({ ...base, orderedAttackBlock: 5 })).toBe(
      "invalid_target",
    );
    // Labels exist PT-BR/EN for every status + the no-target hint.
    for (const name of ["pt-BR.json", "en.json"]) {
      const commands = lang(name).special_commands;
      for (const key of [
        "attack_pursuing",
        "attack_waiting_war",
        "attack_birth_shield",
        "attack_treaty_broken",
        "attack_invalid_target",
        "attack_no_target",
      ]) {
        expect(commands[key], `${name} ${key}`).toBeTruthy();
      }
    }
    expect(lang("pt-BR.json").special_commands.attack_pursuing).toContain(
      "Perseguindo",
    );
    expect(lang("pt-BR.json").special_commands.attack_waiting_war).toContain(
      "Guerra declarada",
    );
  });
});

describe("naval mine visual scale", () => {
  it("mine quad is much smaller than the other specials and a warship", () => {
    const pass = readFileSync(
      join(root, "src/client/render/gl/passes/UnitPass.ts"),
      "utf8",
    );
    const mine = Number(pass.match(/NAVAL_MINE_QUAD_SCALE = ([\d.]+)/)?.[1]);
    const special = Number(pass.match(/SPECIAL_QUAD_SCALE = ([\d.]+)/)?.[1]);
    expect(special).toBe(1.5);
    expect(mine).toBeGreaterThan(0.5); // still visible, ring included
    expect(mine).toBeLessThan(1.0); // smaller than a warship
    expect(mine / special).toBeLessThan(0.55); // about half a destroyer
    const vert = readFileSync(
      join(root, "src/client/render/gl/shaders/unit/unit.vert.glsl"),
      "utf8",
    );
    expect(vert).toContain("NAVAL_MINE_COL");
    expect(vert).toContain("NAVAL_MINE_QUAD_SCALE_X100");
  });

  it("pack 30/12 item 6: smaller navals, planes ~warship, bomber a bit over fighter, carrier not city-sized", () => {
    const pass = readFileSync(
      join(root, "src/client/render/gl/passes/UnitPass.ts"),
      "utf8",
    );
    const scale = (name: string) =>
      Number(pass.match(new RegExp(`${name} = ([\\d.]+)`))?.[1]);
    const special = scale("SPECIAL_QUAD_SCALE"); // sub/destroyer
    const carrier = scale("CARRIER_QUAD_SCALE");
    const fighter = scale("FIGHTER_QUAD_SCALE");
    const bomber = scale("PLANE_QUAD_SCALE");
    const carrierPlane = scale("CARRIER_PLANE_QUAD_SCALE");
    expect([special, carrier, fighter, bomber, carrierPlane]).toEqual([
      1.5, 1.7, 1.0, 1.15, 1.6,
    ]);
    // Effective sprite length in unitSize units (bbox height / 37px
    // cell × quad scale; bboxes measured in special-unit-atlas.png).
    const len = (bboxH: number, quad: number) => (bboxH / 37) * quad;
    const warship = 11 / 13; // 11px sprite, quad 1.0
    const subLen = len(30, special);
    const destroyerLen = len(29, special);
    const carrierLen = len(31, carrier);
    const fighterLen = len(29, fighter);
    const bomberLen = len(31, bomber);
    const carrierPlaneLen = len(14, carrierPlane);
    // Navals smaller than the old 2.4 but still clearly over a warship.
    expect(subLen).toBeLessThan(len(30, 2.4) * 0.7);
    expect(destroyerLen).toBeGreaterThan(warship * 1.3);
    // Carrier: biggest ship, hull under a city icon on screen
    // (zoom 1.5: city 30px, carrier hull 13×carrierLen×1.5 ≈ 28px;
    // at the old 2.4 it was ≈32px, city-sized), planes smaller.
    expect(carrierLen).toBeGreaterThan(subLen);
    expect(13 * carrierLen * 1.5).toBeLessThan(30);
    for (const plane of [fighterLen, bomberLen, carrierPlaneLen]) {
      expect(plane).toBeLessThan(carrierLen);
    }
    // Planes about coast-guard (warship) size; bomber only a little
    // bigger than the fighter; carrier plane smallest, still visible.
    expect(fighterLen).toBeGreaterThan(warship * 0.9);
    expect(fighterLen).toBeLessThan(warship * 1.2);
    expect(bomberLen / fighterLen).toBeGreaterThan(1.1);
    expect(bomberLen / fighterLen).toBeLessThan(1.35);
    expect(carrierPlaneLen).toBeLessThan(fighterLen);
    expect(carrierPlaneLen).toBeGreaterThan(0.5);
    const vert = readFileSync(
      join(root, "src/client/render/gl/shaders/unit/unit.vert.glsl"),
      "utf8",
    );
    expect(vert).toContain("CARRIER_COL");
    expect(vert).toContain("CARRIER_QUAD_SCALE_X100");
  });
});

describe("sea-only tooltip for the big specials", () => {
  it("sub, destroyer and carrier say so in PT-BR and EN; mine does not", () => {
    const pt = lang("pt-BR.json").build_menu.desc;
    const en = lang("en.json").build_menu.desc;
    for (const key of ["submarine", "destroyer", "aircraft_carrier"]) {
      expect(pt[key]).toContain("Só navega no mar");
      expect(pt[key]).toContain("rios");
      expect(en[key]).toContain("Sea only");
      expect(en[key]).toContain("rivers");
    }
    expect(pt.naval_mine).not.toContain("Só navega no mar");
  });
});

describe("plant mine command (rodada regras navais 28/12)", () => {
  it("plant mode: water plants (even near an enemy), land stays armed", () => {
    expect(
      resolveSpecialClick("plant_mine", {
        hasEnemyTarget: false,
        isWater: true,
      }),
    ).toBe("plant_mine");
    expect(
      resolveSpecialClick("plant_mine", {
        hasEnemyTarget: true,
        isWater: true,
      }),
    ).toBe("plant_mine");
    expect(
      resolveSpecialClick("plant_mine", {
        hasEnemyTarget: false,
        isWater: false,
      }),
    ).toBe("keep-mode");
  });

  it("button state: cost, gold block and cooldown countdown", () => {
    const state = {
      state: "patrolling",
      lastCombatTick: 0,
      veterancy: 0,
      veterancyProgress: 0,
      minePlantCost: 25_000,
      minePlantReadyTick: 1_300,
    } as const;
    // Ready and rich: enabled.
    expect(plantMineButtonState(state, 100_000n, 1_300)).toEqual({
      disabled: false,
      block: null,
      cooldownSeconds: 0,
      cost: 25_000,
    });
    // Cooldown: 250 ticks left = 25s, disabled even with gold.
    expect(plantMineButtonState(state, 100_000n, 1_050)).toEqual({
      disabled: true,
      block: "cooldown",
      cooldownSeconds: 25,
      cost: 25_000,
    });
    // Ready but poor: gold block.
    expect(plantMineButtonState(state, 24_999n, 1_300).block).toBe("gold");
    // No state yet (first update): free/ready, never crashes the bar.
    expect(plantMineButtonState(undefined, 0n, 0).disabled).toBe(false);
  });

  it("status line data: naval level + the hull's weapon number", () => {
    const base = {
      state: "patrolling",
      lastCombatTick: 0,
      veterancy: 0,
      veterancyProgress: 0,
    } as const;
    expect(
      specialUnitStatus(
        UnitType.Destroyer,
        { ...base, navalLevel: 3, aaAmmo: 4, aaAmmoMax: 8 },
        0,
      ),
    ).toMatchObject({ navalLevel: 3, aa: [4, 8] });
    expect(
      specialUnitStatus(
        UnitType.AircraftCarrier,
        { ...base, navalLevel: 2, planesInWing: 1, maxPlanes: 2 },
        0,
      ),
    ).toMatchObject({ navalLevel: 2, planes: [1, 2] });
    const sub = specialUnitStatus(
      UnitType.Submarine,
      { ...base, navalLevel: 3, torpedoesPerSalvo: 3, revealedUntilTick: 170 },
      100,
    );
    expect(sub).toMatchObject({ navalLevel: 3, torpedoesPerSalvo: 3 });
    expect(sub.revealedSeconds).toBe(7); // 70 ticks left of the 10s reveal
    // Missing fields degrade to level 1, hidden, no weapon number.
    expect(specialUnitStatus(UnitType.Submarine, undefined, 0)).toEqual({
      navalLevel: 1,
      revealedSeconds: 0,
    });
  });

  it("mine is not buildable in the build bar/menu, counters keep it", () => {
    for (const file of [
      "src/client/hud/layers/BuildMenu.ts",
      "src/client/hud/layers/UnitDisplay.ts",
    ]) {
      const src = readFileSync(join(root, file), "utf8");
      expect(src, file).not.toContain("UnitType.NavalMine");
    }
    // Counters/stats still count planted mines.
    expect(PLAYER_INFO_UNIT_COUNTERS.map((c) => c.type)).toContain(
      UnitType.NavalMine,
    );
  });

  it("plant/status labels and rule tooltips exist in PT-BR and EN", () => {
    for (const name of ["pt-BR.json", "en.json"]) {
      const commands = lang(name).special_commands;
      for (const key of [
        "plant_mine",
        "plant_mine_cooldown",
        "plant_mine_hint",
        "choose_plant_mine",
        "naval_level",
        "aa_ammo",
        "planes",
        "torpedoes_per_salvo",
        "revealed",
      ]) {
        expect(commands[key], `${name} ${key}`).toBeTruthy();
      }
    }
    const pt = lang("pt-BR.json");
    expect(pt.special_commands.plant_mine).toBe("Mina · {cost}");
    expect(pt.special_commands.choose_plant_mine).toContain("Esc cancela");
    // Camouflage rule + reveal, mine planted by destroyer, level from
    // the port, limited AA that never downs a MIRV.
    expect(pt.build_menu.desc.submarine).toContain("só ataca com a sua ordem");
    expect(pt.build_menu.desc.submarine).toContain("revelado");
    expect(pt.build_menu.desc.submarine).toContain("10s");
    expect(pt.build_menu.desc.destroyer).toContain("Plantar mina");
    expect(pt.build_menu.desc.destroyer).toContain("nem MIRV");
    expect(pt.build_menu.desc.destroyer).toContain("munição limitada");
    expect(pt.build_menu.desc.aircraft_carrier).toContain("porto");
    expect(pt.build_menu.desc.naval_mine).toContain(
      "plantada por um destroyer",
    );
    const en = lang("en.json");
    expect(en.build_menu.desc.submarine).toContain(
      "only attacks on your order",
    );
    expect(en.build_menu.desc.destroyer).toContain("hydrogen bombs or MIRVs");
    expect(en.build_menu.desc.naval_mine).toContain("planted by a destroyer");
  });
});

describe("land air force (aeródromo/caça/bombardeiro, 2026-12-29)", () => {
  it("fighter and bomber get the command bar; airfield does not", () => {
    expect(isSpecialCommandUnit(UnitType.Fighter)).toBe(true);
    expect(isSpecialCommandUnit(UnitType.Bomber)).toBe(true);
    expect(isSpecialCommandUnit(UnitType.Airfield)).toBe(false);
    expect(isLandAircraft(UnitType.Fighter)).toBe(true);
    expect(isLandAircraft(UnitType.Bomber)).toBe(true);
    expect(isLandAircraft(UnitType.CarrierPlane)).toBe(false);
    expect(isLandAircraft(UnitType.Destroyer)).toBe(false);
  });

  it("aircraft clicks: any tile moves/patrols, target attacks, never keep-mode", () => {
    for (const mode of ["move", "patrol"] as const) {
      // Land with an enemy nearby: explicit reposition wins.
      expect(
        resolveSpecialClick(mode, {
          hasEnemyTarget: true,
          isWater: false,
          isAircraft: true,
        }),
      ).toBe("move");
      expect(
        resolveSpecialClick(mode, {
          hasEnemyTarget: false,
          isWater: false,
          isAircraft: true,
        }),
      ).toBe("move");
    }
    expect(
      resolveSpecialClick(null, {
        hasEnemyTarget: true,
        isWater: false,
        isAircraft: true,
      }),
    ).toBe("attack");
    // No mode, no target on land = patrol there.
    expect(
      resolveSpecialClick(null, {
        hasEnemyTarget: false,
        isWater: false,
        isAircraft: true,
      }),
    ).toBe("move");
    // Attack mode, no target: stays armed with a refusal hint,
    // for aircraft too (29/12n) — never a silent patrol order.
    expect(
      resolveSpecialClick("attack", {
        hasEnemyTarget: false,
        isWater: false,
        isAircraft: true,
      }),
    ).toBe("keep-mode");
    // Ships keep the old land behaviour.
    expect(
      resolveSpecialClick("attack", { hasEnemyTarget: false, isWater: false }),
    ).toBe("keep-mode");
    expect(
      resolveSpecialClick(null, { hasEnemyTarget: false, isWater: false }),
    ).toBe("ignore");
  });

  it("target lists: fighter intercepts air only, bomber strikes surface only", () => {
    const fighter = specialTargetTypes(UnitType.Fighter);
    expect(fighter).toContain(UnitType.CarrierPlane);
    expect(fighter).toContain(UnitType.Fighter);
    expect(fighter).toContain(UnitType.Bomber);
    expect(fighter).toContain(UnitType.AtomBomb);
    // Never ground/naval, never the big nukes (SAM's job).
    for (const t of [
      UnitType.Warship,
      UnitType.City,
      UnitType.Airfield,
      UnitType.HydrogenBomb,
      UnitType.MIRV,
      UnitType.MIRVWarhead,
    ]) {
      expect(fighter).not.toContain(t);
    }
    const bomber = specialTargetTypes(UnitType.Bomber);
    for (const t of [
      UnitType.Warship,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
      UnitType.City,
      UnitType.Port,
      UnitType.Airfield,
    ]) {
      expect(bomber).toContain(t);
    }
    // Never a submarine, never aircraft.
    for (const t of [
      UnitType.Submarine,
      UnitType.NavalMine,
      UnitType.CarrierPlane,
      UnitType.Fighter,
      UnitType.Bomber,
    ]) {
      expect(bomber).not.toContain(t);
    }
    // Ships can now shell a coastal airfield (Structures includes it).
    expect(specialTargetTypes(UnitType.Destroyer)).toContain(UnitType.Airfield);
    expect(specialTargetTypes()).toContain(UnitType.Submarine);
  });

  it("status line data: air level + rearm countdown", () => {
    const base = {
      state: "patrolling",
      lastCombatTick: 0,
      veterancy: 0,
      veterancyProgress: 0,
    } as const;
    expect(
      specialUnitStatus(
        UnitType.Bomber,
        { ...base, airLevel: 3, weaponReadyTick: 1_200 },
        1_050,
      ),
    ).toMatchObject({ airLevel: 3, rearmSeconds: 15 });
    // Ready bomber: no rearm number on the bar.
    const ready = specialUnitStatus(
      UnitType.Bomber,
      { ...base, airLevel: 1, weaponReadyTick: 900 },
      1_050,
    );
    expect(ready.airLevel).toBe(1);
    expect(ready.rearmSeconds).toBeUndefined();
    // Missing fields degrade to air level 1.
    expect(specialUnitStatus(UnitType.Fighter, undefined, 0).airLevel).toBe(1);
  });

  it("build gate: no airfield vs full vs free slot", () => {
    expect(airfieldBuildBlock([])).toBe("no_airfield");
    // Level 1, one based: full.
    expect(
      airfieldBuildBlock([
        { level: 1, aircraftAssigned: 1, aircraftCapacity: 1 },
      ]),
    ).toBe("airfield_full");
    // Level curve fallback when packed fields are missing: L2 holds 2.
    expect(airfieldBuildBlock([{ level: 2, aircraftAssigned: 1 }])).toBeNull();
    expect(airfieldBuildBlock([{ level: 2, aircraftAssigned: 2 }])).toBe(
      "airfield_full",
    );
    // Capacity caps at 3 however high the level.
    expect(airfieldBuildBlock([{ level: 9, aircraftAssigned: 3 }])).toBe(
      "airfield_full",
    );
    // A second airfield with room unblocks; one under construction
    // alone reads as full (it exists, it just cannot take aircraft).
    expect(
      airfieldBuildBlock([
        { level: 1, aircraftAssigned: 1, aircraftCapacity: 1 },
        { level: 1, aircraftAssigned: 0, aircraftCapacity: 1 },
      ]),
    ).toBeNull();
    expect(airfieldBuildBlock([{ level: 1, underConstruction: true }])).toBe(
      "airfield_full",
    );
  });

  it("counters, stats columns and build surfaces include the air force", () => {
    const types = PLAYER_INFO_UNIT_COUNTERS.map((c) => c.type);
    for (const type of AIR_FORCE_UNIT_TYPES) {
      expect(types).toContain(type);
    }
    expect(AIR_FORCE_UNIT_TYPES).toEqual([
      UnitType.Airfield,
      UnitType.Fighter,
      UnitType.Bomber,
      UnitType.Drone,
    ]);
    const byId = new Map(COLUMN_DEFS.map((c) => [c.id, c]));
    const player = {
      totalUnitLevels: (type: UnitType) =>
        ({
          [UnitType.Airfield]: 4,
          [UnitType.Fighter]: 2,
          [UnitType.Bomber]: 1,
        })[type as string] ?? 0,
    } as never;
    const game = {} as never;
    expect(byId.get("airfields")?.value?.(player, game)).toBe(4);
    expect(byId.get("fighters")?.value?.(player, game)).toBe(2);
    expect(byId.get("bombers")?.value?.(player, game)).toBe(1);
    // Both build surfaces offer all three (menu + bottom bar).
    for (const file of [
      "src/client/hud/layers/BuildMenu.ts",
      "src/client/hud/layers/UnitDisplay.ts",
    ]) {
      const src = readFileSync(join(root, file), "utf8");
      for (const t of ["Airfield", "Fighter", "Bomber"]) {
        expect(src, `${file} ${t}`).toContain(`UnitType.${t}`);
      }
    }
    // Disabled-units settings can turn each of them off.
    const settings = readFileSync(
      join(root, "src/client/components/GameConfigSettings.ts"),
      "utf8",
    );
    for (const t of ["Airfield", "Fighter", "Bomber"]) {
      expect(settings).toContain(`UnitType.${t}`);
    }
  });

  it("labels, descriptions and command hints exist in PT-BR and EN", () => {
    for (const name of ["pt-BR.json", "en.json"]) {
      const data = lang(name);
      for (const key of ["airfield", "fighter", "bomber"]) {
        expect(data.unit_type[key], `${name} unit_type.${key}`).toBeTruthy();
        expect(
          data.build_menu.desc[key],
          `${name} build_menu.desc.${key}`,
        ).toBeTruthy();
      }
      for (const key of ["aircraft_needs_airfield", "airfield_full"]) {
        expect(data.build_menu[key], `${name} build_menu.${key}`).toBeTruthy();
      }
      for (const key of [
        "air_level",
        "rearming",
        "choose_target_fighter",
        "choose_target_bomber",
        "choose_move_air",
        "choose_patrol_air",
      ]) {
        expect(
          data.special_commands[key],
          `${name} special_commands.${key}`,
        ).toBeTruthy();
      }
      for (const key of ["airfields", "fighters", "bombers"]) {
        expect(
          data.leaderboard[key],
          `${name} leaderboard.${key}`,
        ).toBeTruthy();
      }
    }
    const pt = lang("pt-BR.json");
    expect(pt.unit_type.airfield).toBe("Aeródromo");
    expect(pt.unit_type.fighter).toBe("Caça");
    expect(pt.unit_type.bomber).toBe("Bombardeiro");
    // The rules that define each unit are in the tooltip, not hidden.
    expect(pt.build_menu.desc.fighter).toContain(
      "decola sozinho pra interceptar bomba atômica",
    );
    expect(pt.build_menu.desc.fighter).toContain("nem MIRV");
    expect(pt.build_menu.desc.bomber).toContain("175 tiles");
    expect(pt.build_menu.desc.bomber).toContain("rearma por 20s");
    expect(pt.build_menu.desc.bomber).toContain("Não acerta submarino");
    expect(pt.build_menu.desc.airfield).toContain("até 3");
    expect(pt.build_menu.airfield_full).toContain("lotado");
    const en = lang("en.json");
    expect(en.build_menu.desc.fighter).toContain("scrambles on its own");
    expect(en.build_menu.desc.bomber).toContain("175 tiles");
    expect(en.build_menu.desc.bomber).toContain("cannot hit submarines");
  });
});

describe("direct click move vs attack (29/12 noite: nao responde)", () => {
  it("direct radius is capped; armed attack keeps full slack", () => {
    expect(directSpecialTargetRadius(2)).toBe(10);
    expect(directSpecialTargetRadius(0.5)).toBe(24);
    // Was 100 tiles at minimum zoom: a move click on water near an
    // enemy coast became an attack on a city/port far away.
    expect(directSpecialTargetRadius(0.2)).toBe(28);
    expect(specialTargetRadius(0.2)).toBe(100);
  });

  it("excludeStructures keeps ships, drops cities/ports", () => {
    const me = { isFriendly: () => false } as never;
    const enemy = { name: "enemy" };
    const mkUnit = (type: UnitType, tile: number) =>
      ({
        isActive: () => true,
        warshipStateOrUndefined: () => ({}),
        owner: () => enemy,
        tile: () => tile,
        type: () => type,
      }) as never;
    const city = mkUnit(UnitType.City, 101);
    const ship = mkUnit(UnitType.Warship, 140);
    const game = {
      units: (...types: UnitType[]) =>
        [city, ship].filter((u) =>
          types.includes((u as never as { type(): UnitType }).type()),
        ),
      manhattanDist: (a: number, b: number) => Math.abs(a - b),
    } as never;
    // Direct water click next to the city: no hijack into attack.
    expect(
      findSpecialTarget(game, me, 100 as never, UnitType.Destroyer, 28, {
        excludeStructures: true,
      }),
    ).toBeNull();
    // Armed attack / land click: structure is a valid target.
    expect(
      findSpecialTarget(game, me, 100 as never, UnitType.Destroyer, 28),
    ).toBe(city);
  });
});
