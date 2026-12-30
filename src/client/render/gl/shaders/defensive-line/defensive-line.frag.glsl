#version 300 es
precision highp float;

out vec4 fragColor;

void main() {
  // Discreet translucent screen line (Matheus 2026-12-29).
  fragColor = vec4(0.65, 0.95, 1.0, 0.35);
}
