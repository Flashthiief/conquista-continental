#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos; // unit quad [0,1]
// Per-instance: segment start/end in world tiles.
layout(location = 1) in vec4 aSeg; // x1, y1, x2, y2
// Per-instance: startMs, durationMs, kind, size (tiles).
layout(location = 2) in vec4 aMeta;
layout(location = 3) in float aSeed;

uniform mat3 uCamera;
uniform float uPxPerTile;

out vec2 vWorld;
flat out vec4 vSeg;
flat out vec4 vMeta;
flat out float vSeed;

void main() {
  vSeg = aSeg;
  vMeta = aMeta;
  vSeed = aSeed;

  float kind = aMeta.z;
  float size = aMeta.w;
  float segLen = length(aSeg.zw - aSeg.xy);

  // Quad = segment bounding box expanded by a kind-specific margin.
  // The screen-space floor keeps zoomed-out effects (whose fragment
  // shader enforces a minimum on-screen size) from being clipped.
  float margin = size * 2.6 + 4.0;
  if (kind < 0.5) margin = size * 5.0 + 10.0; // torpedo wake
  else if (kind > 5.5 && kind < 6.5) margin = segLen * 0.2 + 8.0; // route bow
  else if (kind > 7.5 && kind < 8.5) margin = segLen * 0.24 + 8.0; // depth-charge arc
  margin = max(margin, 30.0 / max(uPxPerTile, 0.05));

  vec2 lo = min(aSeg.xy, aSeg.zw) - margin;
  vec2 hi = max(aSeg.xy, aSeg.zw) + margin;
  vWorld = mix(lo, hi, aPos);

  vec3 clip = uCamera * vec3(vWorld, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
}
