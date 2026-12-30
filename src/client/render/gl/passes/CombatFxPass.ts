/**
 * CombatFxPass — GPU rendering for the war animations detected by
 * CombatFx.ts (torpedo wakes, tracers, explosions, smoke, mine
 * ripples, plane contrails/routes, wakes). One instanced quad per
 * effect, procedural SDF fragment shader, no textures: a busy battle
 * is a few hundred instances in a single draw call.
 *
 * Fed from Renderer.updateUnits() each tick; drawn above units and
 * below names. Stealth visibility uses the same sonar rules as
 * UnitPass/BarPass so hidden submarines/mines do not leak.
 */

import type { UnitType } from "@openfront/engine-api/game/GameTypes";
import type { Config } from "@openfront/engine-lib/configuration/Config";
import type { UnitState } from "../../types";
import { DynamicInstanceBuffer } from "../DynamicBuffer";
import { createProgram } from "../utils/GlUtils";
import { CombatFxDetector, type CombatFxEvent } from "./CombatFx";
import { friendlySonarPositions, isStealthHidden } from "./StealthVisibility";

import fragSrc from "../shaders/combat-fx/combat-fx.frag.glsl?raw";
import vertSrc from "../shaders/combat-fx/combat-fx.vert.glsl?raw";

interface ActiveFx extends CombatFxEvent {
  startMs: number;
}

// x1,y1,x2,y2, startMs,durationMs,kind,size, seed
const FLOATS_PER_INSTANCE = 9;
const MAX_ACTIVE = 2600;

export class CombatFxPass {
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private instanceBuf: DynamicInstanceBuffer;
  private uCamera: WebGLUniformLocation;
  private uNowMs: WebGLUniformLocation;
  private uPxPerTileVert: WebGLUniformLocation;
  private uPxPerTileFrag: WebGLUniformLocation;

  private detector: CombatFxDetector;
  private active: ActiveFx[] = [];
  private localPlayerID = 0;
  private friendlyOwners = new Set<number>();
  private sonarRange: number;
  private maxHealthCache = new Map<string, number | null>();

  constructor(
    private gl: WebGL2RenderingContext,
    private mapW: number,
    private config: Config,
  ) {
    this.sonarRange = config.destroyerSonarRange();
    this.detector = new CombatFxDetector(mapW, (type) => {
      let max = this.maxHealthCache.get(type);
      if (max === undefined) {
        max = config.unitInfo(type as UnitType).maxHealth ?? null;
        this.maxHealthCache.set(type, max);
      }
      return max;
    });

    this.program = createProgram(gl, vertSrc, fragSrc, "CombatFxPass");
    this.uCamera = gl.getUniformLocation(this.program, "uCamera")!;
    this.uNowMs = gl.getUniformLocation(this.program, "uNowMs")!;
    this.uPxPerTileVert = gl.getUniformLocation(this.program, "uPxPerTile")!;
    this.uPxPerTileFrag = this.uPxPerTileVert;

    this.vao = gl.createVertexArray()!;
    gl.bindVertexArray(this.vao);

    const quadBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([0, 0, 1, 0, 0, 1, 1, 0, 1, 1, 0, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const glBuf = gl.createBuffer()!;
    this.instanceBuf = new DynamicInstanceBuffer(
      gl,
      glBuf,
      256,
      FLOATS_PER_INSTANCE,
    );
    gl.bindBuffer(gl.ARRAY_BUFFER, glBuf);
    const stride = FLOATS_PER_INSTANCE * 4;
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, stride, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.FLOAT, false, stride, 16);
    gl.vertexAttribDivisor(2, 1);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, stride, 32);
    gl.vertexAttribDivisor(3, 1);

    gl.bindVertexArray(null);
  }

  setLocalPlayer(id: number): void {
    this.localPlayerID = id;
  }

  setAllies(allies: Set<number>): void {
    this.friendlyOwners = allies;
  }

  /** Observe one tick of unit state and queue the resulting effects. */
  updateUnits(
    units: Map<number, UnitState>,
    gameTick: number,
    nowMs: number = performance.now(),
  ): void {
    const sonar = friendlySonarPositions(
      units,
      this.localPlayerID,
      this.friendlyOwners,
      this.mapW,
    );
    const events = this.detector.observe(units, nowMs, (unit) =>
      isStealthHidden(
        unit,
        sonar,
        this.sonarRange,
        this.localPlayerID,
        this.friendlyOwners,
        this.mapW,
        gameTick,
      ),
    );
    for (const e of events) {
      this.active.push({ ...e, startMs: nowMs + e.delayMs });
    }
    if (this.active.length > MAX_ACTIVE) {
      // Drop ambient effects (wake/smoke/contrail/route) first, then
      // the oldest of the rest. Trimming from the front used to cut
      // torpedoes mid-flight in a busy battle — hundreds of wakes
      // queued after them pushed the buffer over the cap and the
      // torpedo vanished before reaching the hull (30/12).
      const ambient = new Set([3, 5, 6, 9]); // smoke/contrail/route/wake
      let excess = this.active.length - MAX_ACTIVE;
      this.active = this.active.filter((fx) => {
        if (excess > 0 && ambient.has(fx.kind)) {
          excess--;
          return false;
        }
        return true;
      });
      if (this.active.length > MAX_ACTIVE) {
        this.active.splice(0, this.active.length - MAX_ACTIVE);
      }
    }
  }

  draw(cameraMatrix: Float32Array, zoom: number): void {
    const now = performance.now();
    // Prune finished effects (in place, no allocation per frame).
    let write = 0;
    for (let i = 0; i < this.active.length; i++) {
      const fx = this.active[i];
      if (now - fx.startMs < fx.durationMs) this.active[write++] = fx;
    }
    this.active.length = write;
    if (write === 0) return;

    const gl = this.gl;
    this.instanceBuf.ensureCapacity(write);
    const data = this.instanceBuf.float32;
    for (let i = 0; i < write; i++) {
      const fx = this.active[i];
      const o = i * FLOATS_PER_INSTANCE;
      data[o] = fx.x1;
      data[o + 1] = fx.y1;
      data[o + 2] = fx.x2;
      data[o + 3] = fx.y2;
      data[o + 4] = fx.startMs;
      data[o + 5] = fx.durationMs;
      data[o + 6] = fx.kind;
      data[o + 7] = fx.size;
      data[o + 8] = fx.seed;
    }

    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uCamera, false, cameraMatrix);
    gl.uniform1f(this.uNowMs, now);
    gl.uniform1f(this.uPxPerTileVert, zoom);
    if (this.uPxPerTileFrag !== this.uPxPerTileVert) {
      gl.uniform1f(this.uPxPerTileFrag, zoom);
    }

    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuf.buffer);
    gl.bufferSubData(
      gl.ARRAY_BUFFER,
      0,
      data.subarray(0, write * FLOATS_PER_INSTANCE),
    );
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, write);
    gl.bindVertexArray(null);
  }

  clear(): void {
    this.active.length = 0;
    this.detector.reset();
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteProgram(this.program);
    gl.deleteVertexArray(this.vao);
    this.instanceBuf.dispose();
  }
}
