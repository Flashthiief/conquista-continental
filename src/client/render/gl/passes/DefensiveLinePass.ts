/**
 * DefensiveLinePass — translucent line connecting destroyers
 * anchored in a defensive line (Matheus 2026-12-29): same owner,
 * anchors within coordination reach, drawn discreetly under the
 * combat FX. Purely visual; the engine owns the rules.
 */
import type { UnitState } from "../../types";
import { createProgram } from "../utils/GlUtils";

import fragSrc from "../shaders/defensive-line/defensive-line.frag.glsl?raw";
import vertSrc from "../shaders/defensive-line/defensive-line.vert.glsl?raw";

const MAX_LINK_DIST = 170;

export class DefensiveLinePass {
  private gl: WebGL2RenderingContext;
  private mapW: number;
  private program: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private buf: WebGLBuffer;
  private uCamera: WebGLUniformLocation;
  private segments = new Float32Array(0);

  constructor(gl: WebGL2RenderingContext, mapW: number) {
    this.gl = gl;
    this.mapW = mapW;
    this.program = createProgram(gl, vertSrc, fragSrc, "DefensiveLinePass");
    this.uCamera = gl.getUniformLocation(this.program, "uCamera")!;
    this.vao = gl.createVertexArray()!;
    this.buf = gl.createBuffer()!;
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
  }

  updateUnits(units: Map<number, UnitState>): void {
    const anchored: { owner: number; x: number; y: number }[] = [];
    for (const unit of units.values()) {
      if (
        unit.unitType !== "Destroyer" ||
        !unit.isActive ||
        unit.defensiveLineAnchor === undefined
      ) {
        continue;
      }
      anchored.push({
        owner: unit.ownerID,
        x: unit.defensiveLineAnchor % this.mapW,
        y: Math.floor(unit.defensiveLineAnchor / this.mapW),
      });
    }
    const pts: number[] = [];
    for (let i = 0; i < anchored.length; i++) {
      for (let j = i + 1; j < anchored.length; j++) {
        const a = anchored[i];
        const b = anchored[j];
        if (a.owner !== b.owner) continue;
        const dx = a.x - b.x;
        const dy = a.y - b.y;
        if (dx * dx + dy * dy > MAX_LINK_DIST * MAX_LINK_DIST) continue;
        pts.push(a.x, a.y, b.x, b.y);
      }
    }
    this.segments = new Float32Array(pts);
  }

  draw(cameraMatrix: Float32Array): void {
    if (this.segments.length === 0) return;
    const gl = this.gl;
    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uCamera, false, cameraMatrix);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buf);
    gl.bufferData(gl.ARRAY_BUFFER, this.segments, gl.DYNAMIC_DRAW);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.lineWidth(2);
    gl.drawArrays(gl.LINES, 0, this.segments.length / 2);
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteProgram(this.program);
    gl.deleteVertexArray(this.vao);
    gl.deleteBuffer(this.buf);
  }
}
