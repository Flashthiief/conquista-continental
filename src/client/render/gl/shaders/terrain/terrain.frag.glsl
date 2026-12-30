#version 300 es
precision highp float;

uniform sampler2D uTerrain;
uniform float uTimeMs;

in vec2 vUV;
in vec2 vWorld;
out vec4 fragColor;

// The terrain texture's alpha channel is a water mask baked by
// encodeTerrainTile (land 255, shoreline water 110, open water 0).
// Bilinear + mip filtering blends it across the coast, which gives us
// a smooth foam band and a water mask for a gentle shimmer — the sea
// of the concept sketch (deep petrol, teal shallows, pale foam edge)
// instead of a flat fill. All of it is a few ALU ops on the base pass.
void main() {
  vec4 terrain = texture(uTerrain, vUV);
  vec3 color = terrain.rgb;
  float mask = terrain.a; // 1 = land, ~0.43 = shoreline, 0 = open water

  float water = 1.0 - smoothstep(0.0, 0.5, mask);
  if (water > 0.001) {
    // Slow, large-scale shimmer so the surface feels alive without
    // sparkling noise at normal zoom.
    float wave =
      sin(vWorld.x * 0.055 + uTimeMs * 0.00045) *
      sin(vWorld.y * 0.07 - uTimeMs * 0.00038);
    float glint = smoothstep(0.55, 1.0, wave) * 0.05;
    color += vec3(0.35, 0.75, 0.72) * glint * water;
  }

  // Foam band where the mask crosses the shoreline, breathing slowly.
  float foamBand =
    smoothstep(0.04, 0.42, mask) * (1.0 - smoothstep(0.55, 0.96, mask));
  if (foamBand > 0.001) {
    float pulse =
      0.75 + 0.25 * sin(uTimeMs * 0.0011 + (vWorld.x + vWorld.y) * 0.08);
    color = mix(color, vec3(0.82, 0.94, 0.92), foamBand * 0.38 * pulse);
  }

  fragColor = vec4(color, 1.0);
}
