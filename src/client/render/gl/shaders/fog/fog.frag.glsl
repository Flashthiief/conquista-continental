#version 300 es
precision highp float;
precision highp usampler2D;

// Fog of war (fatia FOG/DRONE/SATÉLITE): darken everything outside
// the local player's vision. Vision = own/allied territory (exact,
// from the tile texture + friendly-owner lookup) OR the
// quarter-resolution vision grid stamped CPU-side from
// own/allied units, drones (live) and satellites (delayed).
// Enemy units outside vision are hidden CPU-side (UnitPass);
// this pass only darkens, so structures/names stay as silhouettes.

uniform usampler2D uTileTex;   // R16UI — owner in bits 0-11
uniform sampler2D uVisionTex;  // R8, quarter resolution, LINEAR
uniform sampler2D uFriendlyTex; // R8 4096x1 — 1 = local/allied owner
uniform vec2 uMapSize;
uniform float uDarken;         // alpha outside vision (0..1)

in vec2 vWorldPos;
out vec4 fragColor;

void main() {
  ivec2 tc = ivec2(floor(vWorldPos));
  if (tc.x < 0 || tc.y < 0 || tc.x >= int(uMapSize.x) ||
      tc.y >= int(uMapSize.y))
    discard;

  uint owner = texelFetch(uTileTex, tc, 0).r & uint(OWNER_MASK);
  float territory = owner == 0u
      ? 0.0
      : texelFetch(uFriendlyTex, ivec2(int(owner), 0), 0).r;
  if (territory > 0.5) discard;

  float vision = texture(uVisionTex, vWorldPos / uMapSize).r;
  // Soft edge: the territory halo already fades 1 -> 0 across its
  // radius (VisionState gradient); this wide smoothstep keeps the
  // falloff gradual and legible instead of a hard fog wall.
  float seen = smoothstep(0.02, 0.85, vision);
  float alpha = uDarken * (1.0 - seen);
  if (alpha <= 0.003) discard;
  fragColor = vec4(vec3(0.015, 0.03, 0.06), alpha);
}
