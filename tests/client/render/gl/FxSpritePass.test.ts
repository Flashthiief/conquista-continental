/**
 * FxSpritePass: which atlas it loads and the effects it spawns. The real pass
 * runs on a stub WebGL context; spawned effects are read back from its
 * instance uploads.
 */

import type { Config } from "@openfront/engine-lib/configuration/Config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FxSpritePass } from "../../../../src/client/render/gl/passes/fx-pass/FxSpritePass";
import type { RenderSettings } from "../../../../src/client/render/gl/RenderSettings";
import type { RendererConfig } from "../../../../src/client/render/types";
import { UT_ATOM_BOMB } from "../../../../src/client/render/types";

const requested: string[] = [];
class StubImage {
  crossOrigin = "";
  private url = "";
  get src() {
    return this.url;
  }
  set src(url: string) {
    this.url = url;
    requested.push(url);
  }
  decode(): Promise<void> {
    return Promise.resolve();
  }
}

interface Drawn {
  type: number;
  frame: number;
  y: number;
}

function makePass() {
  let drawn: Drawn[] = [];
  const gl = new Proxy({} as Record<string, unknown>, {
    get(_t, name) {
      if (name === "bufferSubData") {
        return (
          _target: number,
          _offset: number,
          data: Float32Array,
          _start: number,
          length: number,
        ) => {
          const bytes = new Uint8Array(data.buffer);
          drawn = [];
          for (let i = 0; i < length; i += 4) {
            drawn.push({
              type: data[i + 2],
              frame: bytes[i * 4 + 12],
              y: data[i + 1],
            });
          }
        };
      }
      // Constants read as numbers; every call returns a truthy handle.
      return /^[A-Z0-9_]+$/.test(String(name)) ? 1 : () => ({});
    },
  }) as unknown as WebGL2RenderingContext;

  let now = 0;
  const passEnabled = { fx: true };
  const pass = new FxSpritePass(
    gl,
    { mapWidth: 100, mapHeight: 100 } as unknown as RendererConfig,
    {
      passEnabled,
      fx: {
        nukeRadiusAtom: 140,
        nukeRadiusHydro: 280,
        nukeRadiusMirv: 70,
        debrisDensity: 1,
        debrisLifetimeMs: 6000,
        debrisFadeIn: 0.1,
        debrisFadeOut: 0.8,
        conquestLifetimeMs: 2500,
        conquestFadeIn: 0.1,
        conquestFadeOut: 0.6,
      },
    } as unknown as RenderSettings,
    { msPerTick: () => 100 } as unknown as Config,
  );
  pass.setTimeFn(() => now);
  return {
    pass,
    passEnabled,
    /** Advance to `ms` and return what the pass draws there. */
    at(ms: number): Drawn[] {
      now = ms;
      drawn = [];
      pass.tick();
      pass.draw(new Float32Array(9));
      return drawn;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function nukeAt(pass: FxSpritePass) {
  pass.spawnFxForUnit(
    { unitType: UT_ATOM_BOMB, pos: 5050, reachedTarget: true } as Parameters<
      FxSpritePass["spawnFxForUnit"]
    >[0],
    0,
  );
}

beforeEach(() => {
  requested.length = 0;
  vi.stubGlobal("Image", StubImage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("FxSpritePass", () => {
  it("loads only the normal atlas", async () => {
    const h = makePass();
    await settle();
    expect(requested).toEqual([expect.stringContaining("fx-atlas.png")]);
    expect(h.at(600_000)).toEqual([]);
  });

  it("plays the nuke blast and its long-lived debris", async () => {
    const h = makePass();
    await settle();
    nukeAt(h.pass);
    // The blast is 9 frames of 70 ms, and its debris outlives it.
    expect(h.at(600).find((d) => d.type === 0)?.frame).toBe(8);
    expect(new Set(h.at(5900).map((d) => d.type))).toEqual(
      new Set([6, 7, 8, 9]),
    );
    expect(h.at(600_000)).toEqual([]);
  });
});

describe("conquest", () => {
  it("leaves the swords where they were", async () => {
    const h = makePass();
    await settle();
    h.pass.applyConquestEvents([{ x: 50, y: 50, gold: 1000 }]);
    expect(h.at(1000)[0].y).toBe(50);
  });
});
