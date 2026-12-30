/**
 * FogPass — fog-of-war darkening + last-known submarine markers
 * (fatia FOG/DRONE/SATÉLITE).
 *
 * One map-quad draw: fragments outside the local player's vision
 * (own/allied territory exact via the tile texture, plus the
 * quarter-resolution vision grid from VisionTracker) get a dark
 * overlay. Drawn late in the overlay stack so names/structures
 * outside vision are silhouettes too; enemy units there are
 * hidden CPU-side by UnitPass/BarPass, never just darkened.
 * Markers (drone owner's last-known submarine positions, ~30s)
 * draw on top of the fog as instanced diamonds.
 *
 * Cost: one fullscreen-ish quad with 3 texture fetches + a tiny
 * instanced draw. The vision grid upload is quarter-resolution
 * R8 at most every other tick (~125KB on a 2000×1000 map).
 */

import { DynamicInstanceBuffer } from "../DynamicBuffer";
import {
  createMapQuad,
  createProgram,
  createTexture2D,
  shaderSrc,
} from "../utils/GlUtils";
import { TILE_DEFINES } from "../utils/TileCodec";
import type { LastKnownMarker, VisionTracker } from "./VisionState";

import fogFragSrc from "../shaders/fog/fog.frag.glsl?raw";
import markerFragSrc from "../shaders/fog/marker.frag.glsl?raw";
import markerVertSrc from "../shaders/fog/marker.vert.glsl?raw";
import overlayVertSrc from "../shaders/map-overlay/overlay.vert.glsl?raw";

/**
 * Darkening alpha outside vision (slice A: 0.58 → 0.34). Light
 * enough that terrain/territory colours stay legible on the far
 * side of the map, dark enough to read as fog at a glance.
 */
export const FOG_DARKEN_ALPHA = 0.34;

const FRIENDLY_TEX_W = 4096; // covers the 12-bit smallID range

export class FogPass {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private markerProgram: WebGLProgram;
  private vao: WebGLVertexArrayObject;
  private markerVao: WebGLVertexArrayObject;
  private markerBuf: DynamicInstanceBuffer;
  private markerCount = 0;

  private uCamera: WebGLUniformLocation;
  private uMapSize: WebGLUniformLocation;
  private uDarken: WebGLUniformLocation;
  private uMarkerCamera: WebGLUniformLocation;
  private uMarkerRadius: WebGLUniformLocation;

  private tileTex: WebGLTexture;
  private visionTex: WebGLTexture;
  private friendlyTex: WebGLTexture;
  private friendlyCpu = new Uint8Array(FRIENDLY_TEX_W);
  private friendlyDirty = true;
  private visionDirty = true;

  constructor(
    gl: WebGL2RenderingContext,
    private mapW: number,
    private mapH: number,
    tileTex: WebGLTexture,
    private tracker: VisionTracker,
  ) {
    this.gl = gl;
    this.tileTex = tileTex;

    this.program = createProgram(
      gl,
      overlayVertSrc,
      shaderSrc(fogFragSrc, { ...TILE_DEFINES }),
      "FogPass",
    );
    this.uCamera = gl.getUniformLocation(this.program, "uCamera")!;
    this.uMapSize = gl.getUniformLocation(this.program, "uMapSize")!;
    this.uDarken = gl.getUniformLocation(this.program, "uDarken")!;
    gl.useProgram(this.program);
    gl.uniform1i(gl.getUniformLocation(this.program, "uTileTex"), 0);
    gl.uniform1i(gl.getUniformLocation(this.program, "uVisionTex"), 1);
    gl.uniform1i(gl.getUniformLocation(this.program, "uFriendlyTex"), 2);
    this.vao = createMapQuad(gl, mapW, mapH);

    this.visionTex = createTexture2D(gl, {
      width: tracker.gridW,
      height: tracker.gridH,
      internalFormat: gl.R8,
      format: gl.RED,
      type: gl.UNSIGNED_BYTE,
      data: tracker.visionGrid,
      filter: gl.LINEAR,
    });
    this.friendlyTex = createTexture2D(gl, {
      width: FRIENDLY_TEX_W,
      height: 1,
      internalFormat: gl.R8,
      format: gl.RED,
      type: gl.UNSIGNED_BYTE,
      data: this.friendlyCpu,
      filter: gl.NEAREST,
    });

    // Markers: instanced [-1,1] quad + per-instance (x, y, ageFrac).
    this.markerProgram = createProgram(
      gl,
      markerVertSrc,
      markerFragSrc,
      "FogMarkerPass",
    );
    this.uMarkerCamera = gl.getUniformLocation(this.markerProgram, "uCamera")!;
    this.uMarkerRadius = gl.getUniformLocation(this.markerProgram, "uRadius")!;
    this.markerVao = gl.createVertexArray()!;
    gl.bindVertexArray(this.markerVao);
    const quadBuf = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const instBuf = gl.createBuffer()!;
    this.markerBuf = new DynamicInstanceBuffer(gl, instBuf, 16, 3);
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 12, 0);
    gl.vertexAttribDivisor(1, 1);
    gl.bindVertexArray(null);
  }

  /** Local player + allies/teammates whose territory is seen. */
  setFriendlyOwners(
    localPlayerID: number,
    friendly: ReadonlySet<number>,
  ): void {
    this.friendlyCpu.fill(0);
    if (localPlayerID > 0 && localPlayerID < FRIENDLY_TEX_W) {
      this.friendlyCpu[localPlayerID] = 255;
    }
    for (const id of friendly) {
      if (id > 0 && id < FRIENDLY_TEX_W) this.friendlyCpu[id] = 255;
    }
    this.friendlyDirty = true;
  }

  /** Vision grid was rebuilt (tracker.update) — re-upload on draw. */
  markVisionDirty(): void {
    this.visionDirty = true;
  }

  updateMarkers(markers: readonly LastKnownMarker[]): void {
    this.markerCount = markers.length;
    if (markers.length === 0) return;
    this.markerBuf.ensureCapacity(markers.length);
    const data = this.markerBuf.float32;
    markers.forEach((m, i) => {
      data[i * 3] = m.x + 0.5;
      data[i * 3 + 1] = m.y + 0.5;
      data[i * 3 + 2] = m.ageFrac;
    });
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, this.markerBuf.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, markers.length * 3);
  }

  draw(cameraMatrix: Float32Array): void {
    if (!this.tracker.isEnabled()) return;
    const gl = this.gl;

    if (this.visionDirty) {
      this.visionDirty = false;
      gl.bindTexture(gl.TEXTURE_2D, this.visionTex);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        this.tracker.gridW,
        this.tracker.gridH,
        gl.RED,
        gl.UNSIGNED_BYTE,
        this.tracker.visionGrid,
      );
    }
    if (this.friendlyDirty) {
      this.friendlyDirty = false;
      gl.bindTexture(gl.TEXTURE_2D, this.friendlyTex);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        FRIENDLY_TEX_W,
        1,
        gl.RED,
        gl.UNSIGNED_BYTE,
        this.friendlyCpu,
      );
    }

    gl.useProgram(this.program);
    gl.uniformMatrix3fv(this.uCamera, false, cameraMatrix);
    gl.uniform2f(this.uMapSize, this.mapW, this.mapH);
    gl.uniform1f(this.uDarken, FOG_DARKEN_ALPHA);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tileTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.visionTex);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.friendlyTex);
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 6);

    if (this.markerCount > 0) {
      gl.useProgram(this.markerProgram);
      gl.uniformMatrix3fv(this.uMarkerCamera, false, cameraMatrix);
      gl.uniform1f(this.uMarkerRadius, 7);
      gl.bindVertexArray(this.markerVao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, this.markerCount);
    }
    gl.bindVertexArray(null);
  }

  dispose(): void {
    const gl = this.gl;
    gl.deleteProgram(this.program);
    gl.deleteProgram(this.markerProgram);
    gl.deleteVertexArray(this.vao);
    gl.deleteVertexArray(this.markerVao);
    gl.deleteTexture(this.visionTex);
    gl.deleteTexture(this.friendlyTex);
    this.markerBuf.dispose();
  }
}
