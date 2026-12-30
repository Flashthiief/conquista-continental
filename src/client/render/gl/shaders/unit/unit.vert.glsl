#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;

// Per-instance attributes
layout(location = 1) in vec3 aInstPos;   // x, y, ownerID
layout(location = 2) in vec4 aInstFlags; // atlasIdx, flags, flickerHash, heading (uint8→float)

uniform mat3  uCamera;

uniform float uUnitSize;
uniform float uHBombGlowScale; // quad enlargement for the hydrogen bomb glow halo

out vec2  vQuadPos;     // quad coords [0,1] — drives the radial glow falloff
out vec2  vCellUV;      // sprite cell coords; the central 1/scale region is the sprite
out vec2  vWorldPos;    // world-space tile coords — drives the train effect's gradient
flat out float vAtlasCol;
flat out float vOwnerID;
flat out float vFlags;  // 0.0 = normal, 1.0 = flicker, 2.0 = angry
flat out float vHash;   // per-instance hash for flicker phase offset
flat out float vGlow;   // 1.0 if this instance is a hydrogen bomb (draw glow), else 0.0

void main() {
  float worldX = aInstPos.x;
  float worldY = aInstPos.y;
  vOwnerID = aInstPos.z;

  float atlasCol = aInstFlags.x;
  vFlags = aInstFlags.y;
  vAtlasCol = atlasCol;

  // Per-instance hash so each unit flickers independently. Computed CPU-side
  // from the tick position — hashing worldX/Y here would re-roll the phase
  // every frame for nukes whose position is smoothed per frame.
  vHash = aInstFlags.z * (1.0 / 255.0);

  // Hydrogen bombs render an enlarged quad so there's room for a glow halo
  // around the sprite. All other units keep scale 1 (no behavior change).
  float isHBomb = step(abs(atlasCol - float(HYDROGEN_BOMB_COL)), 0.5);
  vGlow = isHBomb;
  float scale = mix(1.0, uHBombGlowScale, isHBomb);

  // Special units (submarine..bomber, atlas cols >= SPECIAL_FIRST_COL)
  // render enlarged (mine/fighter excepted, below), sprite filling the
  // enlarged quad, so they read clearly at normal match zoom — bigger
  // than trade ships and warships. quadScale enlarges geometry only;
  // vCellUV below still uses `scale`, so the sprite itself grows with
  // the quad.
  float isSpecial = step(float(SPECIAL_FIRST_COL) - 0.5, atlasCol);
  // The naval mine is the exception: much smaller than the other specials
  // (and than a warship).
  // The fighter is smaller than the bomber/capital ships: agile, not a
  // capital unit.
  float isMine = step(abs(atlasCol - float(NAVAL_MINE_COL)), 0.5);
  float isFighter = step(abs(atlasCol - float(FIGHTER_COL)), 0.5);
  float specialScale = mix(
    float(SPECIAL_QUAD_SCALE_X100) / 100.0,
    float(NAVAL_MINE_QUAD_SCALE_X100) / 100.0,
    isMine
  );
  specialScale = mix(
    specialScale,
    float(FIGHTER_QUAD_SCALE_X100) / 100.0,
    isFighter
  );
  // Bomber/carrier plane: smaller than capital ship hulls (feedback
  // 2026-12-30: planes read gigantic at the full special scale). The
  // carrier plane sprite is half-size in its cell, so it shrinks less.
  float isBomber = step(abs(atlasCol - float(BOMBER_COL)), 0.5);
  float isCarrierPlane = step(abs(atlasCol - float(CARRIER_PLANE_COL)), 0.5);
  specialScale = mix(
    specialScale,
    float(PLANE_QUAD_SCALE_X100) / 100.0,
    isBomber
  );
  specialScale = mix(
    specialScale,
    float(CARRIER_PLANE_QUAD_SCALE_X100) / 100.0,
    isCarrierPlane
  );
  // Carrier: biggest hull, still well under a city icon and above
  // every plane (pack 30/12, item 6 — same sprite, smaller quad).
  float isCarrier = step(abs(atlasCol - float(CARRIER_COL)), 0.5);
  specialScale = mix(
    specialScale,
    float(CARRIER_QUAD_SCALE_X100) / 100.0,
    isCarrier
  );
  float quadScale = scale * mix(1.0, specialScale, isSpecial);

  // UNIT_SIZE is in world-space tiles — no zoom division needed.
  // Units scale with the map like territory tiles do.
  float halfSize = uUnitSize * 0.5 * quadScale;

  vec2 center = vec2(worldX + 0.5, worldY + 0.5);
  vec2 offset = (aPos - 0.5) * halfSize * 2.0;
  // Special ships/planes (cols >= SPECIAL_FIRST_COL, mine excepted)
  // are drawn bow/nose-up; rotate the quad so it follows the heading byte
  // (angle/2π×256, (sin θ, -cos θ) = movement direction). vCellUV below
  // stays in sprite space. The mine does not rotate.
  float isShip = isSpecial * (1.0 - isMine);
  float theta = aInstFlags.w * (6.28318530718 / 256.0) * isShip;
  float c = cos(theta);
  float sn = sin(theta);
  offset = mat2(c, sn, -sn, c) * offset;
  vec2 worldPos = center + offset;
  vWorldPos = worldPos;

  vec3 clip = uCamera * vec3(worldPos, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);

  vQuadPos = aPos;

  // Map the enlarged quad back to sprite cell space: the central 1/scale
  // portion is the sprite, anything outside [0,1] is glow-only margin.
  vCellUV = (aPos - 0.5) * scale + 0.5;
}
