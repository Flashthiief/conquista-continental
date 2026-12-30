#version 300 es
precision highp float;
precision highp usampler2D;

uniform usampler2D uTileTex;
uniform sampler2D uPalette;
uniform sampler2D uBorderTex;     // RGBA8 — border flags from BorderComputePass
uniform sampler2D uDefenseCoverageTex; // R8 — 1.0 = defended by same-owner post
uniform sampler2D uAffiliation;   // 256×2 RGBA8 — affiliation colors (row 0 = border)
uniform vec2 uMapSize;
uniform int uAltView;
uniform uint uHighlightOwner;
uniform float uHighlightBrighten;
uniform float uDefenseCheckerDarken;
uniform float uEmbargoTintRatio;
uniform float uFriendlyTintRatio;
uniform vec3 uEmbargoTint;
uniform vec3 uFriendlyTint;

in vec2 vWorldPos;
out vec4 fragColor;

// Soft territory edge: 1 in the interior, ramping down toward a side whose
// neighbour belongs to someone else (or to nobody / off-map). The band is at
// least ~0.35 tile so zoomed-in borders read as a smooth line instead of a
// pixel staircase, and grows with the screen-space footprint (fwidth) so
// zoomed-out views keep ~1px of anti-aliasing without shimmer. Neighbours
// are only fetched on sides the fragment is actually close to.
float edgeCoverage(uint owner, ivec2 tc) {
  vec2 f = fract(vWorldPos);
  float band = clamp(max(fwidth(vWorldPos.x), fwidth(vWorldPos.y)), 0.35, 1.0);
  float cov = 1.0;
  if (f.x < band &&
      (tc.x == 0 ||
       (texelFetch(uTileTex, tc + ivec2(-1, 0), 0).r & uint(OWNER_MASK)) != owner))
    cov = min(cov, smoothstep(0.0, band, f.x));
  if (1.0 - f.x < band &&
      (tc.x + 1 >= int(uMapSize.x) ||
       (texelFetch(uTileTex, tc + ivec2(1, 0), 0).r & uint(OWNER_MASK)) != owner))
    cov = min(cov, smoothstep(0.0, band, 1.0 - f.x));
  if (f.y < band &&
      (tc.y == 0 ||
       (texelFetch(uTileTex, tc + ivec2(0, -1), 0).r & uint(OWNER_MASK)) != owner))
    cov = min(cov, smoothstep(0.0, band, f.y));
  if (1.0 - f.y < band &&
      (tc.y + 1 >= int(uMapSize.y) ||
       (texelFetch(uTileTex, tc + ivec2(0, 1), 0).r & uint(OWNER_MASK)) != owner))
    cov = min(cov, smoothstep(0.0, band, 1.0 - f.y));
  return cov;
}

void main() {
  ivec2 tc = ivec2(floor(vWorldPos));
  if (tc.x < 0 || tc.y < 0 || tc.x >= int(uMapSize.x) || tc.y >= int(uMapSize.y)) discard;

  uint raw = texelFetch(uTileTex, tc, 0).r;
  uint owner = raw & uint(OWNER_MASK);

  // Read pre-computed border flags from BorderComputePass
  vec4 borderData = texelFetch(uBorderTex, tc, 0);
  float borderType = borderData.r;      // 0=interior, ~0.5=normal, ~1.0=highlight
  bool defense = texelFetch(uDefenseCoverageTex, tc, 0).r > 0.5; // same-owner defense post nearby
  float relation = borderData.a;        // 0=neutral, 1/3=friendly, 2/3=embargo, 1=war

  bool isBorder = borderType > 0.25;
  bool isHighlightBorder = borderType > 0.75 || (uHighlightOwner != 0u && owner == uHighlightOwner);

  // --- Border stamp: full-brightness border color ---
  if (isBorder && owner != 0u) {
    vec3 bc;
    if (uAltView != 0) {
      // Alt-view: pure affiliation color from palette row 0
      bc = texelFetch(uAffiliation, ivec2(int(owner), 0), 0).rgb;
    } else {
      float u = (float(owner) + 0.5) / float(PALETTE_SIZE);
      bc = texture(uPalette, vec2(u, 0.75)).rgb;
      if (isHighlightBorder) {
        bc = mix(bc, vec3(1.0), uHighlightBrighten);
      }
      // Relationship tint (applied BEFORE defense checkerboard, matching game)
      if (relation > 0.83) {
        // War (declared or active, incl. chain declarations):
        // purple border, strong enough to read at a glance.
        bc = mix(bc, vec3(0.62, 0.25, 0.95), 0.85);
      } else if (relation > 0.5) {
        bc = mix(bc, uEmbargoTint, uEmbargoTintRatio);
      } else if (relation > 0.16) {
        bc = mix(bc, uFriendlyTint, uFriendlyTintRatio);
      }
      // Defense bonus: checkerboard darken (applied AFTER tint, matching game)
      if (defense) {
        bool checker = ((tc.x + tc.y) & 1) == 1;
        if (checker) bc *= uDefenseCheckerDarken;
      }
    }
    // Glowing owner-colour border (concept sketch): lift the border
    // colour toward a brighter, more saturated version of itself, then
    // ease alpha toward the neighbouring territory (floor of 72% keeps
    // the line legible) with a bright rim at the very edge, instead of
    // a hard pixel step.
    if (uAltView == 0) {
      float luma = dot(bc, vec3(0.299, 0.587, 0.114));
      bc = clamp(mix(vec3(luma), bc, 1.25) * 1.14 + 0.045, 0.0, 1.0);
    }
    float cov = edgeCoverage(owner, tc);
    bc = mix(bc, vec3(1.0), (1.0 - cov) * 0.32);
    fragColor = vec4(bc, mix(0.72, 1.0, cov));
    return;
  }

  discard;
}
