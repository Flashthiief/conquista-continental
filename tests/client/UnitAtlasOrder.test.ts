import { readFileSync } from "fs";
import { join } from "path";
import {
  ALL_UNIT_TYPES,
  STRUCTURE_TYPES,
  UT_AIRCRAFT_CARRIER,
  UT_AIRFIELD,
  UT_BOMBER,
  UT_CARRIER_PLANE,
  UT_DESTROYER,
  UT_FIGHTER,
  UT_NAVAL_MINE,
  UT_SUBMARINE,
} from "../../src/client/render/types/UnitType";

/**
 * Regression (2026-12-28): special units were invisible in game because
 * UNIT_ORDER in UnitPass listed the new types twice and out of atlas
 * order, so ATLAS_COLS (22) disagreed with the atlas texture (17 cols)
 * and sprites sampled the wrong/transparent region. UNIT_ORDER must
 * have exactly one entry per atlas column, in atlas order.
 */

const root = join(__dirname, "..", "..");

function unitOrder(): string[] {
  const src = readFileSync(
    join(root, "src/client/render/gl/passes/UnitPass.ts"),
    "utf8",
  );
  const block = src.match(/const UNIT_ORDER = \[([\s\S]*?)\] as const;/);
  if (!block) throw new Error("UNIT_ORDER not found");
  return [...block[1].matchAll(/^\s*(UT_[A-Z_]+|"[A-Za-z]+"),/gm)].map(
    (m) => m[1],
  );
}

function atlasCols(): number {
  const png = readFileSync(join(root, "resources/atlases/unit-atlas.png"));
  const width = png.readUInt32BE(16); // IHDR width
  return width / 13; // 13px cells
}

test("UNIT_ORDER has one entry per atlas column, no duplicates", () => {
  const order = unitOrder();
  expect(order.length).toBe(atlasCols());
  expect(new Set(order).size).toBe(order.length);
});

test("special units sit on their atlas columns 12-18", () => {
  const order = unitOrder();
  expect(order[12]).toBe("UT_SUBMARINE");
  expect(order[13]).toBe("UT_DESTROYER");
  expect(order[14]).toBe("UT_AIRCRAFT_CARRIER");
  expect(order[15]).toBe("UT_CARRIER_PLANE");
  expect(order[16]).toBe("UT_NAVAL_MINE");
  // Land air force (2026-12-29): after the mine, so no existing
  // column moved.
  expect(order[17]).toBe("UT_FIGHTER");
  expect(order[18]).toBe("UT_BOMBER");
});

/**
 * Regression 2 (2026-12-28, after the UNIT_ORDER fix): specials were STILL
 * invisible on the player's PC. Root cause: ALL_UNIT_TYPES (which feeds
 * RendererConfig.unitTypes) never listed the special types, and UnitPass
 * built its type→atlas-column map only from that header, so updateUnits
 * skipped every special unit (atlasIdx undefined). The dashed selection
 * squares still showed because SelectionBoxPass does not use that map.
 */
test("ALL_UNIT_TYPES includes every special naval unit", () => {
  for (const t of [
    UT_SUBMARINE,
    UT_DESTROYER,
    UT_AIRCRAFT_CARRIER,
    UT_CARRIER_PLANE,
    UT_NAVAL_MINE,
  ]) {
    expect(ALL_UNIT_TYPES).toContain(t);
  }
});

test("ALL_UNIT_TYPES and STRUCTURE_TYPES include the land air force", () => {
  for (const t of [UT_AIRFIELD, UT_FIGHTER, UT_BOMBER]) {
    expect(ALL_UNIT_TYPES).toContain(t);
  }
  expect(STRUCTURE_TYPES.has(UT_AIRFIELD)).toBe(true);
  expect(STRUCTURE_TYPES.has(UT_FIGHTER)).toBe(false);
  expect(STRUCTURE_TYPES.has(UT_BOMBER)).toBe(false);
});

test("UnitPass maps types from UNIT_ORDER, not only the header", () => {
  const src = readFileSync(
    join(root, "src/client/render/gl/passes/UnitPass.ts"),
    "utf8",
  );
  expect(src).toContain("this.typeToAtlasCol.set(UNIT_ORDER[col], col)");
});

/**
 * The detailed sprites (2026-12-29) live in their own atlas: 6 cells
 * of 37px (31px sprite + 3px ring margin) — submarine, destroyer,
 * carrier, plane, fighter, bomber. Cols 12-15 map to cells 0-3 and
 * cols 17-18 to cells 4-5 (the mine at col 16 keeps its 13px sprite,
 * so the fragment shader shifts past it and divides by 6.0). The
 * vertex shader rotates every special except the mine by the
 * heading byte.
 */
test("special-unit-atlas is 6 cells of 37px for cols 12-15 and 17-18", () => {
  const png = readFileSync(
    join(root, "resources/atlases/special-unit-atlas.png"),
  );
  expect(png.readUInt32BE(16)).toBe(6 * 37); // IHDR width
  expect(png.readUInt32BE(20)).toBe(37); // IHDR height
  const frag = readFileSync(
    join(root, "src/client/render/gl/shaders/unit/unit.frag.glsl"),
    "utf8",
  );
  expect(frag).toContain("uSpecialAtlas");
  expect(frag).toContain("/ 6.0");
  expect(frag).toContain("NAVAL_MINE_COL");
  const vert = readFileSync(
    join(root, "src/client/render/gl/shaders/unit/unit.vert.glsl"),
    "utf8",
  );
  expect(vert).toContain("aInstFlags.w");
  expect(vert).toContain("FIGHTER_COL");
});

/**
 * The airfield structure icon is column 6 of icon-atlas (64px cells,
 * appended after missile silo so no existing column moved), and
 * StructurePass/StructureLevelPass list it last in STRUCTURE_ORDER.
 */
test("icon-atlas has the airfield cell and structure passes list it", () => {
  const png = readFileSync(join(root, "resources/atlases/icon-atlas.png"));
  expect(png.readUInt32BE(16)).toBe(7 * 64); // IHDR width
  expect(png.readUInt32BE(20)).toBe(64); // IHDR height
  for (const file of [
    "src/client/render/gl/passes/StructurePass.ts",
    "src/client/render/gl/passes/StructureLevelPass.ts",
  ]) {
    const src = readFileSync(join(root, file), "utf8");
    const block = src.match(/const STRUCTURE_ORDER = \[([\s\S]*?)\] as const;/);
    expect(block, file).toBeTruthy();
    const order = [...block![1].matchAll(/^\s*(UT_[A-Z_]+),/gm)].map(
      (m) => m[1],
    );
    expect(order, file).toEqual([
      "UT_CITY",
      "UT_PORT",
      "UT_FACTORY",
      "UT_DEFENSE_POST",
      "UT_SAM_LAUNCHER",
      "UT_MISSILE_SILO",
      "UT_AIRFIELD",
    ]);
  }
});

/**
 * Matheus (2026-12-29): no yellow/owner ring around special units —
 * the sprite bands already carry the owner color. Pin the shader so
 * the ring draw does not come back.
 */
test("unit shader draws no owner ring around special units", () => {
  const frag = readFileSync(
    join(root, "src/client/render/gl/shaders/unit/unit.frag.glsl"),
    "utf8",
  );
  expect(frag).not.toMatch(/d > 0\.43/);
  expect(frag).not.toMatch(/vec3 ring/);
});
