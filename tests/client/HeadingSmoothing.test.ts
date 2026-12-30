import { HeadingSmoother } from "../../src/client/render/gl/passes/UnitPass";

/**
 * Rodada 29/12f: aviões/especiais "andam girando". O heading antigo
 * vinha do último passo (8 direções, snap instantâneo) e o
 * pathfinding em tile zigzagueia — o sprite girava destrambelhado.
 */

function byteToAngle(b: number): number {
  return (b / 256) * 2 * Math.PI;
}

function angleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

describe("HeadingSmoother", () => {
  test("zigzag path east: heading stays near east, no spinning", () => {
    const smoother = new HeadingSmoother();
    let x = 0;
    let y = 100;
    let prev = 0;
    let maxStep = 0;
    // East with diagonal/orthogonal zigzag, plane speed.
    for (let tick = 0; tick < 60; tick++) {
      x += 4;
      y += tick % 2 === 0 ? 2 : -2;
      const heading = smoother.update(1, x, y, true, tick);
      const angle = byteToAngle(heading);
      if (tick > 10) {
        // East = theta 90deg (sin, -cos) = (1, 0).
        expect(angleDiff(angle, Math.PI / 2)).toBeLessThan(0.35);
        maxStep = Math.max(maxStep, angleDiff(angle, prev));
      }
      prev = angle;
    }
    expect(maxStep).toBeLessThanOrEqual(0.33);
  });

  test("turn rate is limited: a reversal takes several ticks, wide curve", () => {
    const smoother = new HeadingSmoother();
    let heading = 0;
    for (let tick = 0; tick < 30; tick++) {
      heading = smoother.update(2, tick * 4, 0, true, tick);
    }
    const east = byteToAngle(heading);
    // Reverse direction suddenly.
    let prev = east;
    for (let tick = 30; tick < 160; tick++) {
      heading = smoother.update(2, 120 - (tick - 29) * 4, 0, true, tick);
      const angle = byteToAngle(heading);
      expect(angleDiff(angle, prev)).toBeLessThanOrEqual(0.08);
      prev = angle;
    }
    // Eventually points west.
    expect(angleDiff(prev, -Math.PI / 2)).toBeLessThan(0.4);
  });

  test("stationary unit keeps its heading", () => {
    const smoother = new HeadingSmoother();
    let heading = 0;
    for (let tick = 0; tick < 20; tick++) {
      heading = smoother.update(3, tick, 50, false, tick);
    }
    const settled = heading;
    for (let tick = 20; tick < 40; tick++) {
      heading = smoother.update(3, 19, 50, false, tick);
    }
    expect(heading).toBe(settled);
  });
  test("straight flight with air-pathfinder zigzag: nose stays aligned", () => {
    // Matheus 29/12h: plane flying straight still looked crooked/
    // spinning. The air pathfinder alternates diagonal/orthogonal
    // tile steps randomly; heading must average that out.
    const smoother = new HeadingSmoother();
    let x = 0;
    let y = 500;
    // Deterministic pseudo-random step choice, 5 steps/tick toward
    // a far north-east target (dx=+2, dy=-1 overall slope).
    let seed = 42;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    const headings: number[] = [];
    for (let tick = 0; tick < 120; tick++) {
      for (let step = 0; step < 5; step++) {
        // Overall slope 2 east : 1 north, via zigzag steps.
        if (rand() < 0.5) {
          x += 1;
          y -= rand() < 0.5 ? 1 : 0;
        } else {
          x += 1;
        }
      }
      headings.push(byteToAngle(smoother.update(7, x, y, true, tick)));
    }
    const settled = headings.slice(40);
    const expected = Math.atan2(5, 1.25); // per tick: +5 east, -1.25 north avg
    for (const h of settled) {
      expect(angleDiff(h, expected)).toBeLessThan(0.15);
    }
    // No visible oscillation tick to tick once settled.
    for (let i = 1; i < settled.length; i++) {
      expect(angleDiff(settled[i], settled[i - 1])).toBeLessThan(0.08);
    }
  });

});
