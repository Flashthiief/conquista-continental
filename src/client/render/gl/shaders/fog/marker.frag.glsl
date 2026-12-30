#version 300 es
precision highp float;

// Hollow diamond that fades as the last-known contact ages.

in vec2 vLocal;
in float vAgeFrac;
out vec4 fragColor;

void main() {
  float d = abs(vLocal.x) + abs(vLocal.y); // diamond distance
  float ring = smoothstep(0.95, 0.8, d) * smoothstep(0.45, 0.62, d);
  float dot_ = smoothstep(0.18, 0.1, length(vLocal));
  float alpha = max(ring, dot_) * (1.0 - vAgeFrac) * 0.9;
  if (alpha <= 0.003) discard;
  fragColor = vec4(vec3(1.0, 0.75, 0.25), alpha);
}
