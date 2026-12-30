/**
 * UnitPass — GPU-rendered mobile unit sprites.
 *
 * Renders all mobile (non-structure) units: boats, nukes, shells, SAM
 * missiles, and MIRV warheads. The normal sprites are rotationally
 * symmetric and drawn upright. Sprites are tiny grayscale PNGs colorized on the
 * GPU using the standard 3-band gray replacement (180/130/70). MIRV
 * Warhead uses a programmatic 3×3 white square (colorized to border
 * color); Shell is a single white pixel.
 *
 * Two instanced draw calls per frame — ground units and missiles are
 * split into separate buffers for correct layer ordering:
 *   Ground/sea (boats, trains) → rendered below structures
 *   Missiles (nukes, shells, SAM, MIRV warheads) → rendered above structures
 *
 * Atlas layout (12 columns × 13px cells, pre-built by generate-sprite-atlases.mjs):
 *   Col 0: Transport (5×5)
 *   Col 1: Trade Ship (5×5)
 *   Col 2: Warship (11×11)
 *   Col 3: Atom Bomb (7×7)
 *   Col 4: Hydrogen Bomb (9×9)
 *   Col 5: MIRV (13×13, grayscale colorized)
 *   Col 6: SAM Missile (3×3)
 *   Col 7: Shell (1×1 white pixel)
 *   Col 8: MIRV Warhead (3×3 white square)
 *   Col 9: Train Engine (5×5)
 *   Col 10: Train Carriage (5×5)
 *   Col 11: Train Carriage Loaded (5×5)
 *   Col 12: Submarine (stealth) — art in the special atlas, below
 *   Col 13: Destroyer — special atlas
 *   Col 14: Aircraft Carrier — special atlas
 *   Col 15: Carrier Plane — special atlas
 *   Col 16: Naval Mine (11×11, stealth)
 *   Col 17: Fighter — special atlas
 *   Col 18: Bomber — special atlas
 *
 * Cols 12–15 and 17–18 keep their column numbers (flags, ring, scale
 * key off them) but sample atlases/special-unit-atlas.png instead:
 * 6 cells of 37px (submarine, destroyer, carrier, plane, fighter,
 * bomber in that order) holding the detailed 31×31 top-down sprites
 * (plane 15×15, centered) with a 3px transparent margin so the owner
 * ring clears the bow/stern. The sprites point up (bow/nose at -Y)
 * and the quad rotates to the unit's heading, derived CPU-side from
 * lastPos→pos (see headingByte). Cols 17–18 of unit-atlas.png are
 * transparent padding: ATLAS_COLS must equal its width in cells or
 * every sprite samples the wrong region, even though the land
 * aircraft never sample that atlas.
 *
 * Data flow:
 *   FrameSnapshot.units → filter by typeToAtlasIdx → instance VBO → GPU
 *   Shells emit 2 instances (pos + lastPos) to match live game's 2-pixel trail.
 */

import type { Config } from "@openfront/engine-lib/configuration/Config";
import { assetUrl } from "@openfront/shared/AssetUrls";
import type { RendererConfig, UnitState } from "../../types";
import {
  SMOOTHED_NUKE_TYPES,
  TrainType,
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_MIRV_WARHEAD,
  UT_AIRCRAFT_CARRIER,
  UT_BOMBER,
  UT_CARRIER_PLANE,
  UT_DESTROYER,
  UT_DRONE,
  UT_FIGHTER,
  UT_NAVAL_MINE,
  UT_SAM_MISSILE,
  UT_SATELLITE,
  UT_SHELL,
  UT_SUBMARINE,
  UT_TRADE_SHIP,
  UT_TRAIN,
  UT_TRANSPORT,
  UT_WARSHIP,
} from "../../types";
import { DynamicInstanceBuffer } from "../DynamicBuffer";
import type { RenderSettings } from "../RenderSettings";
import unitFragSrc from "../shaders/unit/unit.frag.glsl?raw";
import unitVertSrc from "../shaders/unit/unit.vert.glsl?raw";
import {
  getPaletteSize,
  MAX_TRAIL_COLORS,
  TRAIN_EFFECT_BLOCK,
  WARSHIP_EFFECT_BLOCK,
} from "../utils/ColorUtils";
import { createProgram, shaderSrc } from "../utils/GlUtils";
import {
  friendlySonarPositions,
  isOwnSubmarineCamouflaged,
  isStealthHidden,
} from "./StealthVisibility";
import type { VisionTracker } from "./VisionState";

const UNIT_ATLAS_PATH = "atlases/unit-atlas.png";
const SPECIAL_ATLAS_PATH = "atlases/special-unit-atlas.png";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Unit types in atlas column order. Index = atlas column.
 *  TrainEngine/TrainCarriage/TrainCarriageLoaded are synthetic names —
 *  they don't match header.unitTypes directly. Train resolution is
 *  handled specially in updateUnits() via trainType + loaded fields.
 */
// MUST match the atlas layout documented at the top of this file exactly:
// index = atlas column, one entry per column, no duplicates. The atlas is
// 19 columns wide (247px / 13px cells); a longer list makes ATLAS_COLS
// disagree with the texture and every sprite samples the wrong region
// (special units rendered invisible — bug reported 2026-12-28).
const UNIT_ORDER = [
  UT_TRANSPORT, // 0
  UT_TRADE_SHIP, // 1
  UT_WARSHIP, // 2
  UT_ATOM_BOMB, // 3
  UT_HYDROGEN_BOMB, // 4
  UT_MIRV, // 5
  UT_SAM_MISSILE, // 6
  UT_SHELL, // 7
  UT_MIRV_WARHEAD, // 8
  "TrainEngine", // 9
  "TrainCarriage", // 10
  "TrainCarriageLoaded", // 11
  UT_SUBMARINE, // 12
  UT_DESTROYER, // 13
  UT_AIRCRAFT_CARRIER, // 14
  UT_CARRIER_PLANE, // 15
  UT_NAVAL_MINE, // 16
  UT_FIGHTER, // 17
  UT_BOMBER, // 18
] as const;

const ATLAS_COLS = UNIT_ORDER.length;

/** Atlas column of the hydrogen bomb — drives the GPU glow halo. */
const HYDROGEN_BOMB_COL = UNIT_ORDER.indexOf(UT_HYDROGEN_BOMB);

/** Atlas column of the warship — gates the warship cosmetic effect. */
const WARSHIP_COL = UNIT_ORDER.indexOf(UT_WARSHIP);

/** First atlas column of the train sprites (engine, carriage, loaded
 *  carriage are contiguous) — gates the train cosmetic effect. */
const TRAIN_FIRST_COL = UNIT_ORDER.indexOf("TrainEngine");

/** First atlas column of the special naval units (submarine, destroyer,
 *  carrier, carrier plane, naval mine — contiguous to the atlas end).
 *  They render enlarged with an owner ring so they read at normal zoom. */
const SPECIAL_FIRST_COL = UNIT_ORDER.indexOf(UT_SUBMARINE);

/** Atlas column of the naval mine — it renders much smaller than the other
 *  specials (feedback 2026-12-28: at 1.9x it read as a capital ship). */
const NAVAL_MINE_COL = UNIT_ORDER.indexOf(UT_NAVAL_MINE);

/** Atlas column of the fighter (special-atlas cell 4; the bomber is
 *  the next column, cell 5). */
const FIGHTER_COL = UNIT_ORDER.indexOf(UT_FIGHTER);

/** Atlas column of the aircraft carrier — the biggest naval hull,
 *  but no longer city-sized (pack 30/12, item 6). */
const CARRIER_COL = UNIT_ORDER.indexOf(UT_AIRCRAFT_CARRIER);

/** Quad scale of the naval mine vs 1.5 for sub/destroyer and 1.0 for
 *  a warship: clearly the smallest thing on the water, still visible
 *  with its owner ring. Mirrored in unit.vert.glsl via the
 *  NAVAL_MINE_QUAD_SCALE define (x100, shaderSrc defines are integers). */
export const NAVAL_MINE_QUAD_SCALE = 0.8;
/**
 * Special naval quad scale — SAME detailed sprites, smaller quads
 * (pack 30/12, item 6: "navais menores, mesmo sprite"). Was 2.4:
 * hull length ≈2.0×unitSize read as a city next to structures.
 * 1.5 (−37%) puts a sub/destroyer hull at ≈1.2×unitSize — still
 * ~1.4× a warship's ≈0.85, legible at normal zoom, no longer
 * dominating the coast. Sprite bboxes measured in the atlas:
 * sub 13×30, destroyer 9×29, carrier 19×31 of the 37px cell.
 */
export const SPECIAL_QUAD_SCALE = 1.5;
/** Carrier quad scale: the capital hull stays the biggest ship
 *  (≈1.42×unitSize long, ≈0.87 wide) but at 1.7 (−29% from 2.4)
 *  its hull is plainly smaller than a city icon on screen (city
 *  ≈30px vs hull ≈28px at zoom 1.5; was ≈32px, city-sized) and
 *  every plane reads smaller than it. Mirrored via CARRIER_QUAD_SCALE_X100. */
export const CARRIER_QUAD_SCALE = 1.7;
/** Fighter quad scale: about a coast-guard warship's size (pack
 *  30/12: "aviões tamanho guarda costeira, menor que o carrier").
 *  Sprite 27×29 of 37px: 1.0 reads ≈0.78×unitSize long vs the
 *  warship's ≈0.85 — same class, far under the carrier's ≈1.42.
 *  Was 2.0 → 1.3 (30/12 morning) → 1.0. Mirrored in
 *  unit.vert.glsl via the FIGHTER_QUAD_SCALE_X100 define. */
export const FIGHTER_QUAD_SCALE = 1.0;
/** Bomber quad scale: only a little bigger than the fighter (pack
 *  30/12: "bombardeiro pouco maior que o caça"). Sprite 33×31:
 *  1.15 reads ≈0.96×unitSize long / ≈1.03 wingspan, ~23% over the
 *  fighter, still well under the carrier. Was 2.4 → 1.55 → 1.15.
 *  Mirrored via PLANE_QUAD_SCALE_X100. */
export const PLANE_QUAD_SCALE = 1.15;
/** Carrier-plane quad scale: its sprite is only 15×14 in the 37px
 *  cell, so 1.6 reads ≈0.61×unitSize — the smallest plane, clearly
 *  a deck aircraft next to its ≈1.42×unitSize carrier, still
 *  visible. Was 2.4 → 2.0 → 1.6. */
export const CARRIER_PLANE_QUAD_SCALE = 1.6;

/** Atlas columns of the bomber and carrier plane (plane scale above). */
const BOMBER_COL = UNIT_ORDER.indexOf(UT_BOMBER);
const CARRIER_PLANE_COL = UNIT_ORDER.indexOf(UT_CARRIER_PLANE);

// ---------------------------------------------------------------------------
// Instance data layout
// ---------------------------------------------------------------------------

/**
 * Per-instance data (16 bytes):
 *   float x, y, ownerID   — 12 bytes (3 floats)
 *   uint8 atlasIdx         —  1 byte  (atlas column 0–11)
 *   uint8 flags            —  1 byte  (0 = normal, 1 = flicker, 2 = angry, 3 = trade-friendly, 4 = retreating, 5 = flicker-untargetable)
 *   uint8 flickerHash      —  1 byte  (per-instance flicker phase offset)
 *   uint8 heading          —  1 byte  (special ships/plane only: bow
 *                            direction as angle/2π×256, 0 = pointing up;
 *                            0 for every other unit)
 */
const FLOATS_PER_INSTANCE = 4;
const BYTES_PER_INSTANCE = FLOATS_PER_INSTANCE * 4;

/** Flag values — passed as uint8, received as float in shader via normalized attribute */
const FLAG_NORMAL = 0;
const FLAG_FLICKER = 1;
const FLAG_ANGRY = 2;
const FLAG_TRADE_FRIENDLY = 3;
const FLAG_RETREATING = 4;
const FLAG_FLICKER_UNTARGETABLE = 5;
const FLAG_TRADE_SELF = 6;
const FLAG_STEALTH_DIM = 7; // own/allied camouflaged submarine: slight transparency

/** Atlas column indices for train sub-types (resolved from trainType + loaded) */
const TRAIN_ENGINE_COL = UNIT_ORDER.indexOf("TrainEngine");
const TRAIN_CARRIAGE_COL = UNIT_ORDER.indexOf("TrainCarriage");
const TRAIN_CARRIAGE_LOADED_COL = UNIT_ORDER.indexOf("TrainCarriageLoaded");

/** Nuke + warhead types — rendered with flickering hot colors */
const FLICKER_TYPES: ReadonlySet<string> = new Set([
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_MIRV_WARHEAD,
  UT_SAM_MISSILE,
  UT_SHELL,
]);

/** Missile/projectile types — rendered on top of structures in the layer order.
 *  Ground/sea units (boats, trains) render below structures. */
const MISSILE_TYPES: ReadonlySet<string> = new Set([
  UT_ATOM_BOMB,
  UT_HYDROGEN_BOMB,
  UT_MIRV,
  UT_CARRIER_PLANE, // flies: drawn above structures like a projectile
  UT_FIGHTER,
  UT_BOMBER,
  UT_DRONE, // flies: drawn above structures
  UT_SATELLITE, // orbit marker (own/allied only)
  UT_SAM_MISSILE,
  UT_SHELL,
  UT_MIRV_WARHEAD,
]);

/** Values per smoothing segment in the flat `smoothSegs` array:
 *  (instanceIdx, lastX, lastY, x, y). The push site and the read loop must
 *  agree on this width — it's the record size, not a tunable. */
const SMOOTH_SEG_STRIDE = 5;

/** Per-instance flicker phase offset, hashed from the tick position. Computed
 *  CPU-side (not from the shader's instance position) so per-frame position
 *  smoothing doesn't re-roll the flicker every frame. Matches the formula the
 *  vertex shader previously applied to its rendered position. */
export function flickerHashByte(x: number, y: number): number {
  const f = x * 0.1731 + y * 0.3179;
  return ((f - Math.floor(f)) * 255) | 0;
}

/**
 * Bow direction for the special ship/plane sprites, which are drawn
 * pointing up (-Y): the rotation angle θ with (sin θ, -cos θ) parallel
 * to the movement (dx, dy), encoded as θ/2π×256 for the vertex shader.
 * There is no heading field in the unit update, so UnitPass derives it
 * from lastPos→pos and remembers the last one per unit while stationary.
 */
export function headingByte(dx: number, dy: number): number {
  const theta = Math.atan2(dx, -dy);
  return Math.round((theta / (2 * Math.PI)) * 256) & 0xff;
}

/**
 * Smooth heading tracker (29/12f + 29/12h, Matheus: "o avião ainda
 * anda girando, não anda em linha reta, anda todo troncho").
 * Root cause: the air pathfinder steps tile by tile, randomly
 * alternating diagonal/orthogonal steps, so the plane's tile
 * position zigzags even on a straight flight; a heading measured
 * over a short baseline chases that zigzag and the sprite looks
 * crooked/spinning. Fix:
 * - direction measured over a LONG baseline (anchor 28 tiles back
 *   for planes, 12 for ships) so tile zigzag averages out and the
 *   nose aligns with the overall displacement;
 * - turn rate limited per elapsed tick (planes 0.05 rad/tick,
 *   ships 0.04) with a small deadband, so straight flight holds a
 *   steady heading and real course changes are wide curves;
 * - first real displacement sets the heading directly (no slow
 *   swing from north on spawn);
 * - stationary units keep their last heading.
 * Pure logic, unit-tested in tests/client/HeadingSmoothing.test.ts.
 */
export class HeadingSmoother {
  private state = new Map<
    number,
    {
      angle: number;
      anchorX: number;
      anchorY: number;
      lastTick: number;
      hasHeading: boolean;
      targetAngle: number;
    }
  >();

  /** Heading byte for a unit at (x, y) this tick. */
  update(
    id: number,
    x: number,
    y: number,
    isPlane: boolean,
    tick: number,
  ): number {
    const baseline = isPlane ? 28 : 8;
    const turnRate = isPlane ? 0.05 : 0.09; // rad per tick; ships track travel closely (29/12k)
    let s = this.state.get(id);
    if (s === undefined) {
      s = {
        angle: 0,
        anchorX: x,
        anchorY: y,
        lastTick: tick,
        hasHeading: false,
        targetAngle: 0,
      };
      this.state.set(id, s);
      return 0;
    }
    if (tick === s.lastTick) {
      return Math.round((s.angle / (2 * Math.PI)) * 256) & 0xff;
    }
    const elapsed = Math.max(1, tick - s.lastTick);
    s.lastTick = tick;
    const dx = x - s.anchorX;
    const dy = y - s.anchorY;
    const dist = Math.hypot(dx, dy);
    if (dist >= baseline) {
      s.targetAngle = Math.atan2(dx, -dy);
      if (!s.hasHeading) {
        s.angle = s.targetAngle;
        s.hasHeading = true;
      }
      // Slide the anchor so it stays ~baseline/2 behind: direction
      // keeps averaging recent travel without lagging a real turn.
      const keep = baseline / 2 / dist;
      s.anchorX = x - dx * keep;
      s.anchorY = y - dy * keep;
    }
    // Turn toward the target EVERY tick (not only on baseline
    // crossings) so the sprite rotates in small even steps instead
    // of jumping a few heading bytes every few ticks.
    if (s.hasHeading) {
      let delta = s.targetAngle - s.angle;
      while (delta > Math.PI) delta -= 2 * Math.PI;
      while (delta < -Math.PI) delta += 2 * Math.PI;
      if (Math.abs(delta) > 0.01) {
        const maxTurn = turnRate * elapsed;
        s.angle += Math.max(-maxTurn, Math.min(maxTurn, delta));
      }
    }
    return Math.round((s.angle / (2 * Math.PI)) * 256) & 0xff;
  }

  forgetMissing(ids: Set<number>): void {
    if (this.state.size <= 512) return;
    for (const id of this.state.keys()) {
      if (!ids.has(id)) this.state.delete(id);
    }
  }
}

// ---------------------------------------------------------------------------
// Helper: create a VAO for instanced unit rendering
// ---------------------------------------------------------------------------

function createUnitVao(
  gl: WebGL2RenderingContext,
  quadBuf: WebGLBuffer,
  instanceBuf: WebGLBuffer,
): WebGLVertexArrayObject {
  const vao = gl.createVertexArray()!;
  gl.bindVertexArray(vao);

  // Attribute 0: unit quad [0,0]->[1,1]
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

  // Attribute 1: per-instance vec3 (x, y, ownerID) — 3 floats at offset 0
  gl.bindBuffer(gl.ARRAY_BUFFER, instanceBuf);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, BYTES_PER_INSTANCE, 0);
  gl.vertexAttribDivisor(1, 1);

  // Attribute 2: per-instance (atlasIdx, flags, flickerHash, pad) — 4 uint8s at offset 12, converted to float
  gl.enableVertexAttribArray(2);
  gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, false, BYTES_PER_INSTANCE, 12);
  gl.vertexAttribDivisor(2, 1);

  gl.bindVertexArray(null);
  return vao;
}

// ---------------------------------------------------------------------------
// UnitPass
// ---------------------------------------------------------------------------

export class UnitPass {
  private gl: WebGL2RenderingContext;
  private settings: RenderSettings;
  private program: WebGLProgram;

  private uCamera: WebGLUniformLocation;
  private uTick: WebGLUniformLocation;
  private uTime: WebGLUniformLocation;
  private uUnitSize: WebGLUniformLocation;
  private uFlickerSpeed: WebGLUniformLocation;
  private uAngryColor: WebGLUniformLocation;
  private uAltView: WebGLUniformLocation;
  private uSelfColor: WebGLUniformLocation;
  private uAllyColor: WebGLUniformLocation;
  private uHBombGlowScale: WebGLUniformLocation;
  private uHBombGlowColor: WebGLUniformLocation;
  private uHBombGlowStrength: WebGLUniformLocation;
  private uHBombGlowInner: WebGLUniformLocation;
  private uUntargetableAlpha: WebGLUniformLocation;

  private affiliationTex: WebGLTexture | null = null;
  private altView = false;

  // Ground/sea units (boats, trains) — render below structures
  private groundVao: WebGLVertexArrayObject;
  private groundBuf: DynamicInstanceBuffer;
  private groundCount = 0;

  // Missiles/projectiles (nukes, shells, SAM) — render above structures
  private missileVao: WebGLVertexArrayObject;
  private missileBuf: DynamicInstanceBuffer;
  private missileCount = 0;

  // Per-frame nuke smoothing: flat SMOOTH_SEG_STRIDE-wide tuples
  // (instanceIdx, lastX, lastY, x, y) recorded each tick, lerped into the
  // missile buffer in drawMissiles.
  private smoothSegs: number[] = [];
  private lastUnitsUpdateMs = 0;

  /** Simulation tick duration in ms (Config.msPerTick). */
  private tickIntervalMs: number;
  private sonarRange: number;

  private quadBuf: WebGLBuffer;
  private paletteTex: WebGLTexture;
  private effectTex: WebGLTexture;
  private atlasTex: WebGLTexture;
  private specialAtlasTex: WebGLTexture;
  /** Smoothed headings for special ships/planes (29/12f). */
  private headingSmoother = new HeadingSmoother();
  /** Render frame counter received from renderer — drives uTick shader uniform and flicker effects */
  private frameTick = 0;
  /** Last game engine tick received for smoothing calculation resets */
  private lastGameTick = -1;
  /** Wall-clock start, for uTime (seconds) — matches StructurePass so the
   *  warship/train effects animate at the same pace as the structures effect. */
  private startTime = performance.now();

  /** unitType string → atlas column (0-11) */
  private typeToAtlasCol = new Map<string, number>();
  private mapW: number;

  // Trade-friendly detection: enemy trade ships heading to a self/allied port
  private localPlayerID = 0;
  private friendlyOwners = new Set<number>();
  private visionTracker: VisionTracker | null = null;
  private structures: Map<number, UnitState> = new Map();

  constructor(
    gl: WebGL2RenderingContext,
    header: RendererConfig,
    paletteTex: WebGLTexture,
    effectTex: WebGLTexture,
    settings: RenderSettings,
    config: Config,
  ) {
    this.gl = gl;
    this.settings = settings;
    this.mapW = header.mapWidth;
    this.paletteTex = paletteTex;
    this.effectTex = effectTex;
    this.tickIntervalMs = config.msPerTick();
    this.sonarRange = config.destroyerSonarRange();

    // Build unitType string → atlas column mapping from UNIT_ORDER itself,
    // not only from header.unitTypes: a type missing from the header was
    // silently skipped in updateUnits and rendered invisible (special
    // naval units, bug reported 2026-12-28). Synthetic train names are
    // resolved specially in updateUnits and never match a real unitType.
    for (let col = 0; col < UNIT_ORDER.length; col++) {
      this.typeToAtlasCol.set(UNIT_ORDER[col], col);
    }
    // Recon aliases (no atlas growth): drone = carrier-plane cell
    // (small plane), satellite = MIRV cell (orbit marker).
    this.typeToAtlasCol.set(UT_DRONE, CARRIER_PLANE_COL);
    this.typeToAtlasCol.set(UT_SATELLITE, UNIT_ORDER.indexOf(UT_MIRV));

    // Compile shaders
    this.program = createProgram(
      gl,
      shaderSrc(unitVertSrc, {
        ATLAS_COLS,
        HYDROGEN_BOMB_COL,
        SPECIAL_FIRST_COL,
        NAVAL_MINE_COL,
        FIGHTER_COL,
        BOMBER_COL,
        CARRIER_PLANE_COL,
        CARRIER_COL,
        CARRIER_QUAD_SCALE_X100: Math.round(CARRIER_QUAD_SCALE * 100),
        NAVAL_MINE_QUAD_SCALE_X100: Math.round(NAVAL_MINE_QUAD_SCALE * 100),
        FIGHTER_QUAD_SCALE_X100: Math.round(FIGHTER_QUAD_SCALE * 100),
        PLANE_QUAD_SCALE_X100: Math.round(PLANE_QUAD_SCALE * 100),
        CARRIER_PLANE_QUAD_SCALE_X100: Math.round(
          CARRIER_PLANE_QUAD_SCALE * 100,
        ),
        SPECIAL_QUAD_SCALE_X100: Math.round(SPECIAL_QUAD_SCALE * 100),
      }),
      shaderSrc(unitFragSrc, {
        PALETTE_SIZE: getPaletteSize(),
        ATLAS_COLS,
        SPECIAL_FIRST_COL,
        NAVAL_MINE_COL,
        TRAIN_LAST_COL: TRAIN_FIRST_COL + 2,
        WARSHIP_COL,
        WARSHIP_EFFECT_ROW_BASE: WARSHIP_EFFECT_BLOCK * MAX_TRAIL_COLORS,
        TRAIN_FIRST_COL,
        TRAIN_EFFECT_ROW_BASE: TRAIN_EFFECT_BLOCK * MAX_TRAIL_COLORS,
      }),
      "UnitPass",
    );
    this.uCamera = gl.getUniformLocation(this.program, "uCamera")!;
    this.uTick = gl.getUniformLocation(this.program, "uTick")!;
    this.uTime = gl.getUniformLocation(this.program, "uTime")!;
    this.uUnitSize = gl.getUniformLocation(this.program, "uUnitSize")!;
    this.uFlickerSpeed = gl.getUniformLocation(this.program, "uFlickerSpeed")!;
    this.uAngryColor = gl.getUniformLocation(this.program, "uAngryColor")!;

    this.uAltView = gl.getUniformLocation(this.program, "uAltView")!;
    this.uSelfColor = gl.getUniformLocation(this.program, "uSelfColor")!;
    this.uAllyColor = gl.getUniformLocation(this.program, "uAllyColor")!;
    this.uHBombGlowScale = gl.getUniformLocation(
      this.program,
      "uHBombGlowScale",
    )!;
    this.uHBombGlowColor = gl.getUniformLocation(
      this.program,
      "uHBombGlowColor",
    )!;
    this.uHBombGlowStrength = gl.getUniformLocation(
      this.program,
      "uHBombGlowStrength",
    )!;
    this.uHBombGlowInner = gl.getUniformLocation(
      this.program,
      "uHBombGlowInner",
    )!;
    this.uUntargetableAlpha = gl.getUniformLocation(
      this.program,
      "uUntargetableAlpha",
    )!;

    // Texture unit bindings
    gl.useProgram(this.program);
    gl.uniform1i(gl.getUniformLocation(this.program, "uPalette"), 0);
    gl.uniform1i(gl.getUniformLocation(this.program, "uAtlas"), 1);
    gl.uniform1i(gl.getUniformLocation(this.program, "uAffiliation"), 2);
    gl.uniform1i(gl.getUniformLocation(this.program, "uEffect"), 3);
    gl.uniform1i(gl.getUniformLocation(this.program, "uSpecialAtlas"), 4);

    // Placeholder atlas textures (1x1 gray pixel) until the PNGs decode.
    // NEAREST is load-bearing: LINEAR would blend the 70/130/180 gray
    // bands into each other and the fragment shader would recolor the
    // blend as a different band.
    this.atlasTex = this.placeholderTex(gl.TEXTURE1);
    this.specialAtlasTex = this.placeholderTex(gl.TEXTURE4);

    // Start async atlas loads
    void this.loadAtlas(UNIT_ATLAS_PATH, this.atlasTex, gl.TEXTURE1);
    void this.loadAtlas(SPECIAL_ATLAS_PATH, this.specialAtlasTex, gl.TEXTURE4);

    // --- Shared quad buffer ---
    this.quadBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]),
      gl.STATIC_DRAW,
    );

    // --- Ground instance buffer + VAO ---
    const groundGlBuf = gl.createBuffer()!;
    this.groundBuf = new DynamicInstanceBuffer(
      gl,
      groundGlBuf,
      1024,
      FLOATS_PER_INSTANCE,
    );
    this.groundVao = createUnitVao(gl, this.quadBuf, groundGlBuf);

    // --- Missile instance buffer + VAO ---
    const missileGlBuf = gl.createBuffer()!;
    this.missileBuf = new DynamicInstanceBuffer(
      gl,
      missileGlBuf,
      512,
      FLOATS_PER_INSTANCE,
    );
    this.missileVao = createUnitVao(gl, this.quadBuf, missileGlBuf);
  }

  private isDisposed = false;

  private placeholderTex(unit: number): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([128, 128, 128, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  private async loadAtlas(
    path: string,
    tex: WebGLTexture,
    unit: number,
  ): Promise<void> {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = assetUrl(path);
    await img.decode();
    if (this.isDisposed) return;
    const gl = this.gl;
    gl.activeTexture(unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }

  private emitGround(
    x: number,
    y: number,
    ownerID: number,
    atlasIdx: number,
    flags: number,
    heading = 0,
  ): void {
    this.groundBuf.ensureCapacity(this.groundCount + 1);
    const off = this.groundCount * FLOATS_PER_INSTANCE;
    this.groundBuf.float32[off + 0] = x;
    this.groundBuf.float32[off + 1] = y;
    this.groundBuf.float32[off + 2] = ownerID;
    const byteOff = this.groundCount * BYTES_PER_INSTANCE;
    this.groundBuf.uint8[byteOff + 12] = atlasIdx;
    this.groundBuf.uint8[byteOff + 13] = flags;
    this.groundBuf.uint8[byteOff + 14] = flickerHashByte(x, y);
    this.groundBuf.uint8[byteOff + 15] = heading;
    this.groundCount++;
  }

  private emitMissile(
    x: number,
    y: number,
    ownerID: number,
    atlasIdx: number,
    flags: number,
    heading = 0,
  ): void {
    this.missileBuf.ensureCapacity(this.missileCount + 1);
    const off = this.missileCount * FLOATS_PER_INSTANCE;
    this.missileBuf.float32[off + 0] = x;
    this.missileBuf.float32[off + 1] = y;
    this.missileBuf.float32[off + 2] = ownerID;
    const byteOff = this.missileCount * BYTES_PER_INSTANCE;
    this.missileBuf.uint8[byteOff + 12] = atlasIdx;
    this.missileBuf.uint8[byteOff + 13] = flags;
    this.missileBuf.uint8[byteOff + 14] = flickerHashByte(x, y);
    this.missileBuf.uint8[byteOff + 15] = heading;
    this.missileCount++;
  }

  setFrameTick(frameTick: number): void {
    this.frameTick = frameTick;
  }

  updateUnits(units: Map<number, UnitState>, gameTick: number): void {
    if (gameTick !== this.lastGameTick) {
      this.lastGameTick = gameTick;
      this.lastUnitsUpdateMs = performance.now();
    }
    this.groundCount = 0;
    this.missileCount = 0;
    this.smoothSegs.length = 0;

    // Friendly destroyer positions for the stealth (sonar) check.
    const sonarPositions = friendlySonarPositions(
      units,
      this.localPlayerID,
      this.friendlyOwners,
      this.mapW,
    );

    for (const unit of units.values()) {
      if (!unit.isActive || unit.waitTicks > 0) continue;
      // Parked plane: invisible over its base, no giant sprite
      // (Matheus 2026-12-29). Slots show on the bar/hover instead.
      if (unit.dockedAircraft) continue;

      let atlasIdx = this.typeToAtlasCol.get(unit.unitType);

      // Train sub-type resolution: "Train" isn't in UNIT_ORDER.
      // Resolve to engine/carriage/loaded carriage based on trainType + loaded fields.
      if (atlasIdx === undefined && unit.unitType === UT_TRAIN) {
        const tt = unit.trainType;
        if (tt === TrainType.Engine || tt === TrainType.TailEngine) {
          atlasIdx = TRAIN_ENGINE_COL;
        } else {
          atlasIdx = unit.loaded
            ? TRAIN_CARRIAGE_LOADED_COL
            : TRAIN_CARRIAGE_COL;
        }
      }

      if (atlasIdx === undefined) continue;

      // Fog of war: enemy units outside vision are not drawn at
      // all (camouflaged drone / enemy satellite included).
      if (this.visionTracker && !this.visionTracker.isUnitVisible(unit)) {
        continue;
      }

      // Stealth: an enemy submarine/mine is not drawn at all unless a
      // friendly destroyer's sonar covers it, it fired recently, or
      // a friendly drone is over it (live reveal, no delay).
      if (
        !(this.visionTracker?.droneCovers(unit) ?? false) &&
        isStealthHidden(
          unit,
          sonarPositions,
          this.sonarRange,
          this.localPlayerID,
          this.friendlyOwners,
          this.mapW,
          gameTick,
        )
      ) {
        continue;
      }

      const isRetreatingWarship =
        unit.unitType === UT_WARSHIP && unit.retreating;
      const isAngryWarship =
        unit.unitType === UT_WARSHIP && unit.targetUnitId !== null;
      const isFlicker = FLICKER_TYPES.has(unit.unitType);

      // Alt-view trade ship color from owner + destination port owner:
      //   self involved on either end        -> green  (FLAG_TRADE_SELF)
      //   ally/teammate involved on either end -> yellow (FLAG_TRADE_FRIENDLY)
      //   otherwise                          -> red    (owner affiliation)
      let tradeFlag = FLAG_NORMAL;
      if (
        unit.unitType === UT_TRADE_SHIP &&
        unit.targetUnitId !== null &&
        this.localPlayerID > 0
      ) {
        const targetPort = this.structures.get(unit.targetUnitId);
        if (targetPort) {
          const portOwner = targetPort.ownerID;
          if (
            unit.ownerID === this.localPlayerID ||
            portOwner === this.localPlayerID
          ) {
            tradeFlag = FLAG_TRADE_SELF;
          } else if (
            this.friendlyOwners.has(unit.ownerID) ||
            this.friendlyOwners.has(portOwner)
          ) {
            tradeFlag = FLAG_TRADE_FRIENDLY;
          }
        }
      }

      let flags = FLAG_NORMAL;
      if (
        unit.unitType === UT_DRONE &&
        this.localPlayerID > 0 &&
        (unit.ownerID === this.localPlayerID ||
          this.friendlyOwners.has(unit.ownerID))
      ) {
        // Own/allied drone is camouflaged: slight transparency so
        // the owner reads it as hidden from enemies.
        flags = FLAG_STEALTH_DIM;
      } else if (
        isOwnSubmarineCamouflaged(
          unit,
          this.localPlayerID,
          this.friendlyOwners,
          gameTick,
        )
      ) {
        // Own/allied submarine submerged: slightly transparent so the
        // owner can tell it is camouflaged; full opacity while revealed.
        flags = FLAG_STEALTH_DIM;
      } else if (tradeFlag !== FLAG_NORMAL) {
        flags = tradeFlag;
      } else if (isRetreatingWarship) {
        flags = FLAG_RETREATING;
      } else if (isAngryWarship) {
        flags = FLAG_ANGRY;
      } else if (isFlicker) {
        // Untargetable nukes render dimmed so players can tell SAMs can't hit them
        flags = unit.targetable ? FLAG_FLICKER : FLAG_FLICKER_UNTARGETABLE;
      }
      const isMissile = MISSILE_TYPES.has(unit.unitType);

      const x = unit.pos % this.mapW;
      const y = (unit.pos - x) / this.mapW;

      // Special ships/planes rotate to their heading (cols 12–15 and
      // 17–18; the mine is rotationally symmetric and stays put).
      // Derived from the last step; a stationary unit keeps its
      // previous bow/nose direction.
      let heading = 0;
      if (atlasIdx >= SPECIAL_FIRST_COL && atlasIdx !== NAVAL_MINE_COL) {
        const isPlane =
          unit.unitType === UT_CARRIER_PLANE ||
          unit.unitType === UT_FIGHTER ||
          unit.unitType === UT_BOMBER ||
          unit.unitType === UT_DRONE;
        heading = this.headingSmoother.update(unit.id, x, y, isPlane, gameTick);
      }

      if (isMissile) {
        if (
          SMOOTHED_NUKE_TYPES.has(unit.unitType) &&
          unit.lastPos !== unit.pos
        ) {
          const lx = unit.lastPos % this.mapW;
          const ly = (unit.lastPos - lx) / this.mapW;
          this.smoothSegs.push(this.missileCount, lx, ly, x, y);
        }
        this.emitMissile(x, y, unit.ownerID, atlasIdx, flags, heading);

        // Shells emit a second instance at lastPos (2-pixel trail effect)
        if (unit.unitType === UT_SHELL && unit.lastPos !== unit.pos) {
          const lx = unit.lastPos % this.mapW;
          const ly = (unit.lastPos - lx) / this.mapW;
          this.emitMissile(lx, ly, unit.ownerID, atlasIdx, flags);
        }
      } else {
        this.emitGround(x, y, unit.ownerID, atlasIdx, flags, heading);
      }
    }
    this.headingSmoother.forgetMissing(new Set(units.keys()));
    const gl = this.gl;
    if (this.groundCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.groundBuf.buffer);
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        0,
        this.groundBuf.float32,
        0,
        this.groundCount * FLOATS_PER_INSTANCE,
      );
    }
    if (this.missileCount > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.missileBuf.buffer);
      gl.bufferSubData(
        gl.ARRAY_BUFFER,
        0,
        this.missileBuf.float32,
        0,
        this.missileCount * FLOATS_PER_INSTANCE,
      );
    }
  }

  setAltView(active: boolean): void {
    this.altView = active;
  }
  setAffiliationTex(tex: WebGLTexture): void {
    this.affiliationTex = tex;
  }
  setLocalPlayer(id: number): void {
    this.localPlayerID = id;
  }
  setVisionTracker(tracker: VisionTracker): void {
    this.visionTracker = tracker;
  }
  setAllies(allies: Set<number>): void {
    this.friendlyOwners = allies;
  }
  setStructures(structs: Map<number, UnitState>): void {
    this.structures = structs;
  }

  /** Bind shared program state + uniforms (call before drawGround/drawMissiles). */
  private bindProgram(cameraMatrix: Float32Array): void {
    const gl = this.gl;
    gl.useProgram(this.program);

    const us = this.settings.unit;
    gl.uniformMatrix3fv(this.uCamera, false, cameraMatrix);
    gl.uniform1f(this.uTick, this.frameTick);
    gl.uniform1f(this.uTime, (performance.now() - this.startTime) / 1000);
    gl.uniform1f(this.uUnitSize, us.unitSize);
    gl.uniform1f(this.uFlickerSpeed, us.flickerSpeed);
    gl.uniform3f(this.uAngryColor, us.angryR, us.angryG, us.angryB);
    gl.uniform1i(this.uAltView, this.altView ? 1 : 0);
    const af = this.settings.affiliation;
    gl.uniform3f(this.uSelfColor, af.selfR, af.selfG, af.selfB);
    gl.uniform3f(this.uAllyColor, af.allyR, af.allyG, af.allyB);
    gl.uniform1f(this.uHBombGlowScale, us.hBombGlowScale);
    gl.uniform3f(
      this.uHBombGlowColor,
      us.hBombGlowR,
      us.hBombGlowG,
      us.hBombGlowB,
    );
    gl.uniform1f(this.uHBombGlowStrength, us.hBombGlowStrength);
    gl.uniform1f(this.uHBombGlowInner, us.hBombGlowInner);
    gl.uniform1f(this.uUntargetableAlpha, us.untargetableAlpha);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.atlasTex);

    if (this.affiliationTex) {
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, this.affiliationTex);
    }

    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, this.effectTex);

    gl.activeTexture(gl.TEXTURE4);
    gl.bindTexture(gl.TEXTURE_2D, this.specialAtlasTex);
  }

  /** Draw ground/sea units (boats, trains). Render below structures. */
  drawGround(cameraMatrix: Float32Array): void {
    if (this.groundCount === 0) return;
    this.bindProgram(cameraMatrix);
    const gl = this.gl;
    gl.bindVertexArray(this.groundVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.groundCount);
  }

  /** Draw missiles/projectiles (nukes, shells, SAM, MIRV warheads). Render above structures. */
  drawMissiles(cameraMatrix: Float32Array): void {
    if (this.missileCount === 0) return;
    this.applyMissileSmoothing();
    this.bindProgram(cameraMatrix);
    const gl = this.gl;
    gl.bindVertexArray(this.missileVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.missileCount);
  }

  /** How far through the current tick we are, 0 to 1. */
  private tickProgress(): number {
    return Math.min(
      1,
      (performance.now() - this.lastUnitsUpdateMs) / this.tickIntervalMs,
    );
  }

  /** Lerp smoothed nukes lastPos→pos by wall-clock progress through the
   *  current tick and re-upload the (small) missile instance buffer. */
  private applyMissileSmoothing(): void {
    const segs = this.smoothSegs;
    if (segs.length === 0) return;
    const alpha = this.tickProgress();
    const f32 = this.missileBuf.float32;
    for (let i = 0; i < segs.length; i += SMOOTH_SEG_STRIDE) {
      const off = segs[i] * FLOATS_PER_INSTANCE;
      f32[off + 0] = segs[i + 1] + (segs[i + 3] - segs[i + 1]) * alpha;
      f32[off + 1] = segs[i + 2] + (segs[i + 4] - segs[i + 2]) * alpha;
    }
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.missileBuf.buffer);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      f32,
      0,
      this.missileCount * FLOATS_PER_INSTANCE,
    );
  }

  dispose(): void {
    this.isDisposed = true;
    const gl = this.gl;
    gl.deleteProgram(this.program);
    this.groundBuf.dispose();
    this.missileBuf.dispose();
    gl.deleteBuffer(this.quadBuf);
    gl.deleteVertexArray(this.groundVao);
    gl.deleteVertexArray(this.missileVao);
    gl.deleteTexture(this.atlasTex);
    gl.deleteTexture(this.specialAtlasTex);
  }
}
