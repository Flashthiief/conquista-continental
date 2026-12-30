#version 300 es
precision highp float;

// CombatFx fragment shader — procedural war animations (see CombatFx.ts
// for how events are detected). One instanced quad per effect; every
// shape is an SDF in world-tile space with a minimum on-screen size so
// combat reads at normal match zoom without scaling with the map.
//
// Kinds: 0 torpedo, 1 tracer, 2 explosion, 3 smoke, 4 ripple,
//        5 contrail, 6 route, 7 muzzle, 8 depth charge, 9 wake.

uniform float uNowMs;
uniform float uPxPerTile;

in vec2 vWorld;
flat in vec4 vSeg;
flat in vec4 vMeta;
flat in float vSeed;

out vec4 fragColor;

float hash(float n) {
  return fract(sin(n * 127.1 + vSeed * 311.7) * 43758.5453);
}

// Soft disc: 1 inside r0, easing to 0 at r1.
float disc(float d, float r0, float r1) {
  return 1.0 - smoothstep(r0, r1, d);
}

void main() {
  float startMs = vMeta.x;
  float durationMs = max(vMeta.y, 1.0);
  float kind = vMeta.z;
  float size = vMeta.w;
  float t = (uNowMs - startMs) / durationMs;
  if (t < 0.0 || t >= 1.0) discard;

  vec2 a = vSeg.xy;
  vec2 b = vSeg.zw;
  vec2 ab = b - a;
  float len = max(length(ab), 0.001);
  vec2 dir = ab / len;
  vec2 nrm = vec2(-dir.y, dir.x);
  vec2 pa = vWorld - a;
  float along = dot(pa, dir);
  float perp = dot(pa, nrm);

  // Minimum legible sizes in tiles at the current zoom.
  float px = max(uPxPerTile, 0.05);
  float eff = max(size, 7.0 / px); // point-effect radius floor (~7px)
  // Line kinds carry their half-width in `size`; point kinds carry a
  // radius, so their stroke width must not scale with it.
  float lineW = max(size, 2.4 / px);
  float thin = max(0.85, 2.2 / px);

  vec3 color = vec3(1.0);
  float alpha = 0.0;

  if (kind < 0.5) {
    // ---- Torpedo: steel body + foam wake + bubble trail -------------
    // Arrive BEFORE t=1 (29/12j): at t>=1 the whole effect is
    // discarded, so a head that only reaches the target at t=1
    // never visibly connects — it vanished just short of the hull.
    float prog = min(1.0, t * 1.18);
    // Constant speed (30/12): the old quadratic ease crawled for
    // the first third of the flight then rushed the hull, so at
    // low fps the torpedo seemed to sit, jump and vanish.
    float head = len * prog;
    float bodyLen = eff * 3.2;
    float bodyAlong = clamp(along, head - bodyLen, head);
    float bodyDist = length(vec2(along - bodyAlong, perp));
    float body = disc(bodyDist, lineW * 0.3, lineW * 0.48);
    // Bright nose, darker tail.
    float nose = smoothstep(head - bodyLen, head, along);
    vec3 bodyColor = mix(vec3(0.16, 0.22, 0.26), vec3(0.85, 0.92, 0.95), nose * nose);

    float behind = head - along;
    float wakeLen = min(head, len * 0.9 + eff * 6.0);
    float wake = 0.0;
    if (behind > 0.0 && behind < wakeLen) {
      float fade = 1.0 - behind / wakeLen;
      float halfW = lineW * (0.5 + behind * 0.05);
      float foam = disc(abs(perp), halfW * 0.25, halfW);
      // Animated bubble dashes down the centre line.
      float bubbles = 0.55 + 0.45 * sin(along * 1.7 - uNowMs * 0.025 + vSeed * 40.0);
      float centre = disc(abs(perp), lineW * 0.1, lineW * 0.34) * bubbles;
      wake = fade * (foam * 0.65 + centre * 0.95);
    }
    // Bow ripple at the nose.
    float noseDist = length(vec2(along - head, perp));
    float bow = disc(abs(noseDist - eff * 0.9), thin * 0.16, thin * 0.42) * 0.5;

    color = mix(vec3(0.82, 0.96, 0.97), bodyColor, body);
    // After arrival (t > 1/1.18, when the explosion starts) the
    // wake dissolves into the blast instead of popping out whole
    // at t=1 (29/12 noite: "torpedo some logo depois").
    float dissolve = 1.0 - smoothstep(0.85, 1.0, t) * 0.9;
    alpha = max(body * 0.96, max(wake, bow)) * dissolve;
  } else if (kind < 1.5) {
    // ---- Tracer: glowing head, fading tail --------------------------
    float head = len * min(1.0, t * 2.4);
    float tailLen = min(head, len * 0.75 + eff * 5.0);
    float segAlong = clamp(along, head - tailLen, head);
    float d = length(vec2(along - segAlong, perp));
    float tailFade = tailLen > 0.01
      ? clamp(1.0 - (head - along) / tailLen, 0.0, 1.0)
      : 1.0;
    float fadeOut = 1.0 - smoothstep(0.55, 1.0, t);
    float core = disc(d, lineW * 0.3, lineW * 0.52);
    float glow = disc(d, lineW * 0.65, lineW * 1.8);
    color = mix(vec3(1.0, 0.72, 0.35), vec3(1.0, 0.97, 0.85), core);
    alpha = (core * 0.95 + glow * 0.22) * (0.35 + 0.65 * tailFade) * fadeOut;
  } else if (kind < 2.5) {
    // ---- Explosion: fireball, sparks, shock ring, late smoke --------
    float d = length(pa);
    float ease = 1.0 - pow(1.0 - t, 3.0);
    float radius = eff * (0.3 + 0.95 * ease);
    // Flickering, sector-noised edge so it is not a perfect circle.
    float ang = atan(pa.y, pa.x);
    float sector = hash(floor((ang + 3.14159) * 4.0));
    float edge = radius * (0.9 + 0.16 * sector * (1.0 - t));
    float fire = disc(d, edge * 0.55, edge);
    float heat = clamp(1.0 - d / max(edge, 0.001), 0.0, 1.0);
    vec3 fireColor = mix(vec3(0.55, 0.12, 0.03), vec3(1.0, 0.52, 0.1), heat);
    fireColor = mix(fireColor, vec3(1.0, 0.95, 0.75), pow(heat, 3.0) * (1.0 - t));
    // Cooling smoke shell in the second half.
    fireColor = mix(fireColor, vec3(0.23, 0.22, 0.21), smoothstep(0.45, 0.95, t) * 0.75);

    float sparks = 0.0;
    for (int i = 0; i < 10; i++) {
      float sa = hash(float(i)) * 6.28318;
      float sr = radius * (0.75 + 0.85 * t * (0.5 + hash(float(i) + 20.0)));
      vec2 sp = vec2(cos(sa), sin(sa)) * sr;
      sparks = max(sparks, disc(length(pa - sp), thin * 0.14, thin * 0.34));
    }
    float ringR = eff * (0.4 + 1.5 * ease);
    float ring = disc(abs(d - ringR), thin * 0.22, thin * 0.6);

    color = mix(vec3(0.9, 0.97, 0.98), fireColor, fire);
    color = mix(color, vec3(1.0, 0.8, 0.35), sparks * (1.0 - t));
    alpha = max(
      fire * pow(1.0 - t, 1.25) * 0.96,
      max(sparks * (1.0 - t) * 0.9, ring * (1.0 - t) * 0.55)
    );
  } else if (kind < 3.5) {
    // ---- Smoke: three rising, expanding puffs ------------------------
    float puff = 0.0;
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      float local = clamp(t * 1.25 - fi * 0.16, 0.0, 1.0);
      vec2 centre = vec2(
        (hash(fi) - 0.5) * eff * 0.9 + local * eff * 0.7,
        -local * eff * 2.1
      );
      float r = eff * (0.42 + 0.75 * local);
      puff = max(puff, disc(length(pa - centre), r * 0.35, r));
    }
    color = mix(vec3(0.32, 0.33, 0.34), vec3(0.13, 0.13, 0.14), puff);
    alpha = puff * sin(3.14159 * t) * 0.62;
  } else if (kind < 4.5) {
    // ---- Ripple: expanding foam rings (mine laid / splash) ----------
    float d = length(pa);
    float ease = 1.0 - pow(1.0 - t, 2.0);
    float r1 = eff * (0.2 + 1.05 * ease);
    float r2 = r1 * 0.62;
    float ring1 = disc(abs(d - r1), thin * 0.18, thin * 0.55);
    float ring2 = disc(abs(d - r2), thin * 0.14, thin * 0.45);
    // Foam flecks on the outer ring.
    float fleck = 0.65 + 0.35 * sin(atan(pa.y, pa.x) * 14.0 + vSeed * 60.0);
    color = vec3(0.78, 0.95, 0.96);
    alpha = (ring1 * fleck + ring2 * 0.6) * (1.0 - t) * 0.35;
  } else if (kind < 5.5) {
    // ---- Contrail: soft fading segment behind the plane -------------
    float segAlong = clamp(along, 0.0, len);
    float d = length(vec2(along - segAlong, perp));
    float w = lineW * (0.55 + t * 1.1);
    color = vec3(0.94, 0.98, 1.0);
    alpha = disc(d, w * 0.3, w) * (1.0 - t) * 0.5;
  } else if (kind < 6.5) {
    // ---- Route: dashed bowed line plane -> destination --------------
    vec2 ctrl = (a + b) * 0.5 + nrm * len * 0.14;
    float param = clamp(along / len, 0.0, 1.0);
    vec2 curve = mix(mix(a, ctrl, param), mix(ctrl, b, param), param);
    float d = length(vWorld - curve);
    float dash = step(fract(param * len / 7.0 - uNowMs * 0.0011), 0.58);
    float line = disc(d, lineW * 0.3, lineW * 0.62) * dash;
    // Destination marker ring.
    float marker = disc(abs(length(vWorld - b) - eff * 2.6), thin * 0.24, thin * 0.6);
    float fade = sin(3.14159 * clamp(t, 0.0, 1.0));
    color = vec3(0.45, 0.95, 0.9);
    alpha = max(line * 0.75, marker * 0.8) * (0.35 + 0.65 * fade);
  } else if (kind < 7.5) {
    // ---- Muzzle flash: spiked star ----------------------------------
    float d = length(pa);
    float ang = atan(pa.y, pa.x) + vSeed * 6.28318;
    float spikes = 0.55 + 0.45 * abs(cos(ang * 2.0));
    float radius = eff * (0.5 + 0.8 * t) * spikes;
    float flash = disc(d, radius * 0.3, radius);
    color = mix(vec3(1.0, 0.6, 0.15), vec3(1.0, 0.97, 0.85), flash);
    alpha = flash * (1.0 - t) * 0.95;
  } else if (kind < 8.5) {
    // ---- Depth charge: arcing canister + shadow + dotted trail ------
    float prog = t;
    vec2 ground = mix(a, b, prog);
    float height = sin(prog * 3.14159) * len * 0.16;
    vec2 bodyPos = ground + vec2(0.0, -height);
    float body = disc(length(vWorld - bodyPos), lineW * 0.42, lineW * 0.7);
    float shadow = disc(length(vWorld - ground), lineW * 0.6, lineW * 1.4);
    // Dotted arc trail behind the canister.
    float trail = 0.0;
    float trailParam = clamp(along / len, 0.0, prog);
    vec2 trailGround = mix(a, b, trailParam);
    float trailH = sin(trailParam * 3.14159) * len * 0.16;
    float trailDist = length(vWorld - (trailGround + vec2(0.0, -trailH)));
    float dots = step(fract(trailParam * len / 5.0), 0.5);
    trail = disc(trailDist, thin * 0.16, thin * 0.4) * dots *
      clamp(1.0 - (prog - trailParam) * 2.2, 0.0, 1.0);
    color = mix(vec3(0.05, 0.1, 0.12), vec3(0.2, 0.28, 0.3), body);
    color = mix(color, vec3(0.85, 0.95, 0.96), trail);
    alpha = max(body * 0.97, max(shadow * 0.3, trail * 0.65));
  } else {
    // ---- Wake: soft foam capsule along the ship's last step ---------
    float segAlong = clamp(along, 0.0, len);
    float d = length(vec2(along - segAlong, perp));
    float w = lineW * (0.9 + t * 1.7);
    float foam = disc(d, w * 0.35, w);
    float edge = disc(abs(d - w * 0.85), thin * 0.14, thin * 0.42);
    color = vec3(0.8, 0.94, 0.95);
    alpha = (foam * 0.15 + edge * 0.07) * (1.0 - t);
  }

  if (alpha < 0.004) discard;
  fragColor = vec4(color, alpha);
}
