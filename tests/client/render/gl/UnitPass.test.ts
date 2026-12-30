/**
 * UnitPass: which atlas it loads. The real pass runs on a stub WebGL context.
 */

import type { Config } from "@openfront/engine-lib/configuration/Config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  headingByte,
  UnitPass,
} from "../../../../src/client/render/gl/passes/UnitPass";
import { createRenderSettings } from "../../../../src/client/render/gl/RenderSettings";
import {
  type RendererConfig,
  type UnitState,
  UT_ATOM_BOMB,
} from "../../../../src/client/render/types";

const requested: string[] = [];
/** Atlas images uploaded since the pass was built. */
let uploads = 0;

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

/** Build a pass with one bomb in flight. */
function makePass(): { draw(): void; dispose(): void } {
  const gl = new Proxy({} as Record<string, unknown>, {
    get(_t, name) {
      if (name === "texImage2D") uploads++;
      return /^[A-Z0-9_]+$/.test(String(name)) ? 1 : () => ({});
    },
  }) as unknown as WebGL2RenderingContext;
  const pass = new UnitPass(
    gl,
    { mapWidth: 100, unitTypes: [UT_ATOM_BOMB] } as unknown as RendererConfig,
    {} as WebGLTexture,
    {} as WebGLTexture,
    createRenderSettings(),
    {
      msPerTick: () => 100,
      destroyerSonarRange: () => 10,
    } as unknown as Config,
  );
  const bomb = {
    id: 1,
    unitType: UT_ATOM_BOMB,
    ownerID: 1,
    pos: 5050,
    lastPos: 5049,
    isActive: true,
    targetable: true,
  } as unknown as UnitState;
  pass.updateUnits(new Map([[1, bomb]]), 1);
  uploads = 0; // the placeholder
  return {
    draw: () => pass.drawMissiles(new Float32Array(9)),
    dispose: () => pass.dispose(),
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  requested.length = 0;
  vi.stubGlobal("Image", StubImage);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("UnitPass", () => {
  it("loads the normal and special atlases", async () => {
    const h = makePass();
    await settle();
    expect(requested).toEqual([
      expect.stringContaining("atlases/unit-atlas.png"),
      expect.stringContaining("atlases/special-unit-atlas.png"),
    ]);
    h.draw();
  });

  it("leaves the context alone if disposed while loading", async () => {
    makePass().dispose();
    await settle();
    expect(uploads).toBe(0);
  });
});

describe("headingByte (bow-up sprites)", () => {
  it("encodes the movement direction as angle/2π×256", () => {
    expect(headingByte(0, -1)).toBe(0); // north: sprite as drawn
    expect(headingByte(1, -1)).toBe(32); // north-east
    expect(headingByte(1, 0)).toBe(64); // east
    expect(headingByte(0, 1)).toBe(128); // south
    expect(headingByte(-1, 0)).toBe(192); // west
  });
});
