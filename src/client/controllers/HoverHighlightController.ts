/**
 * HoverHighlightController — pushes the cursor's tile-owner to the WebGL
 * view so the territory + border passes can highlight the hovered player.
 *
 * Replaces the hover path inside the renderer's MapInteraction class (which
 * was bound to the WebGL canvas; that canvas has pointer-events: none in the
 * current input architecture so its listeners never fired). All input flows
 * through InputHandler → MouseMoveEvent on the EventBus, so we just listen.
 */

import { UnitType } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import { Controller } from "../Controller";
import { MouseMoveEvent } from "../InputHandler";
import { MapRenderer } from "../render/gl";
import { OWNER_MASK } from "../render/gl/utils/TileCodec";
import { TransformHandler } from "../TransformHandler";
import { translateText } from "../Utils";
import { GameView, UnitView } from "../view";

export class HoverHighlightController implements Controller {
  private lastOwnerID = 0;
  private hoverLabel: HTMLDivElement | null = null;
  private hoverLabelText = "";

  constructor(
    private game: GameView,
    private eventBus: EventBus,
    private transformHandler: TransformHandler,
    private view: MapRenderer,
  ) {}

  init() {
    this.eventBus.on(MouseMoveEvent, (e) => this.onMouseMove(e));
  }

  private navalHighlightEnabled(): boolean {
    // getSettings() returns {} while the renderer is absent (before init, or
    // after a lost WebGL context), so mapOverlay may be missing.
    return this.view.getSettings().mapOverlay?.navalHighlight ?? false;
  }

  /**
   * Discreet hover label for air bases (Matheus 2026-12-29):
   * hovering an airfield or carrier shows "Aviões: atuais/capacidade"
   * so finite wings/slots read at a glance, own or enemy.
   */
  private updateHoverLabel(e: MouseMoveEvent): void {
    const cell = this.transformHandler.screenToWorldCoordinates(e.x, e.y);
    let text = "";
    if (this.game.isValidCoord(cell.x, cell.y)) {
      const ref = this.game.ref(cell.x, cell.y);
      let closest: UnitView | null = null;
      let closestDist = 100; // 10 tiles, like special-unit clicks.
      for (const u of this.game.units(
        UnitType.Airfield,
        UnitType.AircraftCarrier,
      )) {
        if (!u.isActive()) continue;
        const d = this.game.euclideanDistSquared(ref, u.tile());
        if (d < closestDist) {
          closestDist = d;
          closest = u;
        }
      }
      if (closest !== null) {
        const state = closest.warshipStateOrUndefined();
        if (closest.type() === UnitType.Airfield) {
          const max =
            state?.aircraftCapacity ??
            Math.min(3, Math.max(1, closest.level()));
          text = translateText("special_commands.hover_airfield", {
            count: state?.aircraftAssigned ?? 0,
            max,
          });
        } else if (state?.maxPlanes !== undefined) {
          text = translateText("special_commands.hover_carrier", {
            count: state.planesInWing ?? state.maxPlanes,
            max: state.maxPlanes,
          });
        }
      }
    }
    if (text === "") {
      if (this.hoverLabel !== null) this.hoverLabel.style.display = "none";
      this.hoverLabelText = "";
      return;
    }
    if (this.hoverLabel === null) {
      const el = document.createElement("div");
      el.style.cssText =
        "position:fixed;z-index:40;pointer-events:none;padding:3px 8px;" +
        "border-radius:6px;background:rgba(10,22,38,.88);color:#fff;" +
        "font-size:12px;font-weight:600;font-family:inherit;" +
        "border:1px solid rgba(255,255,255,.18);white-space:nowrap";
      document.body.appendChild(el);
      this.hoverLabel = el;
    }
    if (text !== this.hoverLabelText) {
      this.hoverLabel.textContent = text;
      this.hoverLabelText = text;
    }
    this.hoverLabel.style.display = "block";
    this.hoverLabel.style.left = `${e.x + 14}px`;
    this.hoverLabel.style.top = `${e.y + 14}px`;
  }

  private onMouseMove(e: MouseMoveEvent): void {
    this.updateHoverLabel(e);
    const world = this.transformHandler.screenToWorldCoordinatesFloat(e.x, e.y);
    this.view.setMouseWorldPos(world.x, world.y);

    const cell = this.transformHandler.screenToWorldCoordinates(e.x, e.y);
    if (!this.game.isValidCoord(cell.x, cell.y)) {
      if (this.lastOwnerID !== 0) {
        this.lastOwnerID = 0;
        this.view.setHighlightOwner(0);
      }
      return;
    }
    let ownerID = 0;

    const ref = this.game.ref(cell.x, cell.y);
    if (this.game.isLand(ref)) {
      ownerID = this.game.tileState(ref) & OWNER_MASK;
    } else if (this.navalHighlightEnabled()) {
      // Avoid square root for performance; 50 tile radius = 2500 tiles²
      let closestUnit: UnitView | null = null;
      let closestDistSquared = 2500;
      for (const u of this.game.units(
        UnitType.Warship,
        UnitType.Destroyer,
        UnitType.AircraftCarrier,
        UnitType.Fighter,
        UnitType.Bomber,
        UnitType.TradeShip,
        UnitType.TransportShip,
      )) {
        const distSquared = this.game.euclideanDistSquared(ref, u.tile());
        if (distSquared < closestDistSquared) {
          closestDistSquared = distSquared;
          closestUnit = u;
        }
      }
      if (closestUnit !== null) {
        ownerID = closestUnit.owner().smallID();
      }
    }

    if (ownerID === this.lastOwnerID) return;
    this.lastOwnerID = ownerID;
    this.view.setHighlightOwner(ownerID);
  }
}
