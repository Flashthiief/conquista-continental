#version 300 es
precision highp float;

// Last-known submarine marker (drone owner only, ~30s): one
// instanced quad per marker, centred on the last seen tile.

layout(location = 0) in vec2 aCorner; // [-1,1] quad corner
layout(location = 1) in vec3 aMarker; // x, y, ageFrac

uniform mat3 uCamera;
uniform float uRadius; // marker half-size in world tiles

out vec2 vLocal;
out float vAgeFrac;

void main() {
  vec2 world = aMarker.xy + aCorner * uRadius;
  vec3 clip = uCamera * vec3(world, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
  vLocal = aCorner;
  vAgeFrac = aMarker.z;
}
