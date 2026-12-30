import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Cell,
  destroyerNukeCooldownTicks,
  PatrolShips,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { renderNumber } from "@openfront/engine-lib/Format";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { EventBus } from "@openfront/shared/EventBus";
import { Controller } from "../Controller";
import { renderPackVersionBadge } from "../GameVersion";
import {
  CloseViewEvent,
  ContextMenuEvent,
  MouseUpEvent,
  SelectAllWarshipsEvent,
  TouchEvent,
  UnitSelectionEvent,
  WarshipSelectionBoxCancelEvent,
  WarshipSelectionBoxCompleteEvent,
  WarshipSelectionBoxUpdateEvent,
} from "../InputHandler";
import { MapRenderer } from "../render/gl";
import { clientVisionRadius } from "../render/gl/passes/VisionState";
import { TransformHandler } from "../TransformHandler";
import {
  BuildCarrierPlaneIntentEvent,
  DefensiveLineIntentEvent,
  EscortToggleIntentEvent,
  DestroyerNukeIntentEvent,
  MoveWarshipIntentEvent,
  PlantMineIntentEvent,
  SpecialAttackIntentEvent,
} from "../Transport";
import type { UIState } from "../UIState";
import { translateText } from "../Utils";
import { GameView, UnitView } from "../view";
import {
  attackOrderStatus,
  buildPlaneButtonState,
  defensiveLineUnderAttack,
  destroyerNukeButtonState,
  directSpecialTargetRadius,
  destroyerNukeTargetCheck,
  findSpecialTarget,
  isLandAircraft,
  isSpecialCommandUnit,
  isTorpedoUnit,
  plantMineButtonState,
  resolveSpecialClick,
  selectionRangeSpecs,
  specialTargetRadius,
  specialUnitStatus,
  type SpecialCommandMode,
} from "./SpecialUnitCommands";

const WARSHIP_SELECTION_RADIUS = 10;
/** Land clicks are the main attack gesture, so selecting a parked
 *  fighter/bomber by clicking near it uses a tighter radius than
 *  ships on water (where no land attack competes for the click). */
const AIRCRAFT_LAND_SELECTION_RADIUS = 5;
/** Everything click/box/select-all can pick: patrol ships (warship +
 *  special ships) and the land aircraft, which take the same
 *  move_warship / special_attack orders. */
const SELECTABLE_UNIT_TYPES: readonly UnitType[] = [
  ...PatrolShips.types,
  UnitType.Fighter,
  UnitType.Bomber,
  // Drone (slice A): commandable in the engine and the command
  // bar already handles it, but it was missing here, so a drone
  // could never be click-selected to re-task its patrol.
  UnitType.Drone,
];

/** Typing in chat/a form must never arm the torpedo shortcut. */
function isTextEntryTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  return (
    el.tagName === "INPUT" ||
    el.tagName === "TEXTAREA" ||
    el.tagName === "SELECT" ||
    el.isContentEditable === true
  );
}

/**
 * Controller for warship selection state + click handling.
 *
 * Drawing for selection boxes (single + multi) lives in the WebGL
 * SelectionBoxPass (forwarded via UnitSelectionEvent from ClientGameRunner).
 * The drag-rectangle preview is a screen-space DOM overlay (dragRectEl) we
 * own here.
 *
 * This class does not render anything to canvas2D — it's purely a state +
 * click controller. The "Controller" pattern: main-thread analog of the
 * worker's Execution (init + tick + event subscriptions).
 */
export class WarshipSelectionController implements Controller {
  // Currently selected single warship (game-logic readers use this; the
  // visual is drawn by WebGL SelectionBoxPass).
  private selectedUnit: UnitView | null = null;
  // Currently multi-selected warships (shift+drag box select).
  private multiSelectedWarships: UnitView[] = [];

  // Drag rectangle (shift+drag warship selection box) — a screen-space DOM
  // overlay positioned via inline style.
  private dragRectEl: HTMLDivElement | null = null;

  // Armed command mode from the on-screen command bar (sword = attack).
  // Null = the original direct flow (click enemy to attack, water to move).
  private commandMode: SpecialCommandMode | null = null;
  private commandBarEl: HTMLDivElement | null = null;
  private commandBarSignature = "";
  // Defensive-line under-attack alert (pack 30/12, item 11): a
  // top-centre button shown even with nothing selected; clicking it
  // selects the anchored destroyer that is taking damage.
  private lineAlertEl: HTMLButtonElement | null = null;
  private lineAlertSignature = "";
  private lineAlertUnitId: number | null = null;
  // Sonar/AA rings currently pushed to the renderer (signature so
  // tick() only re-pushes when they actually change — and heals a
  // GL context restore, which drops the renderer's copy).
  private selectionCirclesSignature = "";
  // Destroyer atomic launch (29/12): refusal reason shown in the
  // hint line while aim mode stays armed, the locally confirmed
  // cooldown per destroyer (until nukeLaunchReadyTick is packed
  // for the client), and the launch awaiting visual confirmation.
  private nukeRefusal: string | null = null;
  // Attack-mode click with no valid target (29/12n): refusal hint
  // while the mode stays armed; the click never becomes a move.
  private attackRefusal: string | null = null;
  private nukeLocalReadyTick = new Map<number, number>();
  private pendingNukeLaunch: {
    unitId: number;
    tile: TileRef;
    deadlineTick: number;
    knownBombIds: Set<number>;
  } | null = null;

  constructor(
    private game: GameView,
    private eventBus: EventBus,
    private transformHandler: TransformHandler,
    private view: MapRenderer,
    private uiState?: UIState,
  ) {}

  tick() {
    this.confirmPendingNukeLaunch();
    // Pack version on screen during the match (item 11) + the
    // defensive-line alert + anchored sonar/AA rings. All three are
    // signature-guarded DOM/GL writes, cheap at tick rate.
    if (typeof document !== "undefined") renderPackVersionBadge();
    this.updateLineAlert();
    this.syncSelectionCircles();
    // Prune any destroyed warships from the multi-selection so callers
    // (move-warship intent) don't try to act on dead units. The WebGL
    // SelectionBoxPass also drops them automatically.
    this.multiSelectedWarships = this.multiSelectedWarships.filter((u) =>
      u.isActive(),
    );
    if (this.selectedUnit && !this.selectedUnit.isActive()) {
      this.commandMode = null;
      this.updateCommandBar();
    } else if (this.selectedUnit) {
      // Cooldown/cost/AA/planes change while selected; redraw only when
      // what the bar shows actually changed (second granularity), so a
      // click in flight never lands on a replaced button.
      this.updateCommandBar();
    }
  }

  init() {
    this.eventBus.on(UnitSelectionEvent, (e) => this.onUnitSelection(e));

    this.ensureDragRectEl();
    this.eventBus.on(WarshipSelectionBoxUpdateEvent, (e) => {
      this.updateDragRect(e.startX, e.startY, e.endX, e.endY);
    });
    const clearBox = () => this.hideDragRect();
    this.eventBus.on(WarshipSelectionBoxCompleteEvent, clearBox);
    this.eventBus.on(WarshipSelectionBoxCancelEvent, clearBox);
    this.eventBus.on(CloseViewEvent, clearBox);

    // Warship select/move click flow (previously in the deleted UnitLayer).
    this.eventBus.on(MouseUpEvent, (e) => this.onMouseUp(e));
    this.eventBus.on(TouchEvent, (e) => this.onTouch(e));
    this.eventBus.on(WarshipSelectionBoxCompleteEvent, (e) =>
      this.onSelectionBoxComplete(e),
    );
    this.eventBus.on(SelectAllWarshipsEvent, () => this.onSelectAllWarships());
    // Esc / right-click disarms an armed command mode (the unit stays
    // selected; the radial menu still opens on right-click as before).
    this.eventBus.on(ContextMenuEvent, () => this.setCommandMode(null));
    if (typeof document !== "undefined") {
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") this.setCommandMode(null);
        // Pack 30/12, item 1: T with a submarine/destroyer selected
        // arms torpedo targeting; the next click on an enemy target
        // launches the torpedo order directly (same special_attack
        // intent as Atacar, named for the weapon). T again disarms.
        // InputHandler yields KeyT's attack-ratio binding while
        // uiState.torpedoShortcutActive is set.
        if (
          e.code === "KeyT" &&
          !e.repeat &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          this.selectedUnit !== null &&
          this.selectedUnit.isActive() &&
          isTorpedoUnit(this.selectedUnit.type()) &&
          !isTextEntryTarget(e.target)
        ) {
          e.preventDefault();
          this.setCommandMode(
            this.commandMode === "torpedo" ? null : "torpedo",
          );
        }
      });
    }
  }

  /**
   * Lazily create the shift+drag rectangle overlay. Screen-space DOM element,
   * pointer-events: none so it doesn't intercept the drag itself. z-index
   * sits above the WebGL/canvas2D map canvases but below HUD modals.
   */
  private ensureDragRectEl(): void {
    if (this.dragRectEl !== null) return;
    const el = document.createElement("div");
    el.id = "warship-drag-rect";
    el.style.position = "fixed";
    el.style.pointerEvents = "none";
    el.style.display = "none";
    el.style.zIndex = "30";
    el.style.borderStyle = "dashed";
    el.style.borderWidth = "1px";
    el.style.boxSizing = "border-box";
    document.body.appendChild(el);
    this.dragRectEl = el;
  }

  private updateDragRect(
    startX: number,
    startY: number,
    endX: number,
    endY: number,
  ): void {
    const el = this.dragRectEl;
    if (el === null) return;
    const x1 = Math.min(startX, endX);
    const y1 = Math.min(startY, endY);
    const w = Math.abs(endX - startX);
    const h = Math.abs(endY - startY);

    // Color from the local player's territory tint (matches the canvas2D look).
    const myPlayer = this.game.myPlayer();
    const base = myPlayer ? myPlayer.territoryColor().lighten(0.2) : null;
    const border = base
      ? base.alpha(0.85).toRgbString()
      : "rgba(100, 200, 255, 0.85)";
    const fill = base
      ? base.alpha(0.06).toRgbString()
      : "rgba(100, 200, 255, 0.06)";

    el.style.left = `${x1}px`;
    el.style.top = `${y1}px`;
    el.style.width = `${w}px`;
    el.style.height = `${h}px`;
    el.style.borderColor = border;
    el.style.backgroundColor = fill;
    el.style.display = "block";
  }

  private hideDragRect(): void {
    if (this.dragRectEl !== null) this.dragRectEl.style.display = "none";
  }

  /**
   * Find player-owned warships near the given cell, sorted by distance.
   */
  private findWarshipsNearCell(
    clickRef: TileRef,
    radius = Math.max(
      WARSHIP_SELECTION_RADIUS,
      // ~18 screen px of slack at any zoom: on a big map zoomed out
      // 10 tiles is a few pixels and clicks on a ship missed it
      // entirely, so no selection and no move order (29/12).
      Math.ceil(18 / Math.max(this.transformHandler.scale, 0.05)),
    ),
  ): UnitView[] {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return [];
    return this.game
      .units(...SELECTABLE_UNIT_TYPES)
      .filter(
        (unit) =>
          unit.isActive() &&
          unit.owner() === myPlayer &&
          this.game.manhattanDist(unit.tile(), clickRef) <= radius,
      )
      .sort(
        (a, b) =>
          this.game.manhattanDist(a.tile(), clickRef) -
          this.game.manhattanDist(b.tile(), clickRef),
      );
  }

  private findEnemyTargetNearCell(clickRef: TileRef): UnitView | null {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return null;
    // Armed Atacar: full screen-px slack (29/12n) — the player
    // explicitly wants a target. Direct flow (no mode): the same
    // click is also the move order, so keep the slack tight and
    // never let an enemy structure hijack a click on water into
    // an attack order (29/12 noite: move clicks near an enemy
    // coast silently became attacks on a city/port up to 100
    // tiles away at minimum zoom, and the ship "não respondia").
    const armed =
      this.commandMode === "attack" || this.commandMode === "torpedo";
    return findSpecialTarget(
      this.game,
      myPlayer,
      clickRef,
      this.selectedUnit?.type(),
      armed
        ? specialTargetRadius(this.transformHandler.scale)
        : directSpecialTargetRadius(this.transformHandler.scale),
      { excludeStructures: !armed && this.game.isWater(clickRef) },
    );
  }

  /**
   * Resolve a left-click in the world:
   *  - multi-selected units present + clicked water (or any tile when
   *    the whole selection is land aircraft) → move them all
   *  - single selected unit + clicked water/any tile for aircraft
   *    → move it, then deselect
   *  - otherwise → if there's a nearby own unit, select the closest
   *    one (tight radius on land, where clicks also mean attack)
   */
  private onMouseUp(
    event: MouseUpEvent,
    clickRef?: TileRef,
    nearbyWarships?: UnitView[],
  ) {
    if (clickRef === undefined) {
      const cell = this.transformHandler.screenToWorldCoordinates(
        event.x,
        event.y,
      );
      if (!this.game.isValidCoord(cell.x, cell.y)) return;
      clickRef = this.game.ref(cell.x, cell.y);
    }
    // Special unit selected + click on/near a valid enemy target =
    // attack order (torpedo / depth charge / mine sweep / carrier
    // plane / fighter intercept / bomber strike). Click elsewhere =
    // move order (below): empty water for ships, any tile for land
    // aircraft.
    if (this.selectedUnit && this.selectedUnit.type() !== UnitType.Warship) {
      const target = this.findEnemyTargetNearCell(clickRef);
      const outcome = resolveSpecialClick(this.commandMode, {
        hasEnemyTarget: target !== null,
        isWater: this.game.isWater(clickRef),
        isAircraft: isLandAircraft(this.selectedUnit.type()),
      });
      if (outcome === "destroyer_nuke") {
        this.onDestroyerNukeClick(clickRef);
        return;
      }
      if (outcome === "plant_mine") {
        // Keep the destroyer selected: the bar now shows the cooldown
        // and the next mine's cost counting from this plant order.
        this.eventBus.emit(
          new PlantMineIntentEvent(this.selectedUnit.id(), clickRef),
        );
        this.setCommandMode(null);
        return;
      }
      if (outcome === "attack" && target) {
        this.eventBus.emit(
          new SpecialAttackIntentEvent(this.selectedUnit.id(), target.id()),
        );
        // Keep the unit selected (29/12n): the bar now shows why
        // it is not firing yet (perseguindo / aguardando guerra /
        // escudo). Deselecting here hid every one of those states
        // and the order read as disobeyed.
        this.attackRefusal = null;
        this.setCommandMode(null);
        this.commandBarSignature = "";
        this.updateCommandBar();
        return;
      }
      if (outcome === "keep-mode") {
        if (this.commandMode === "attack" || this.commandMode === "torpedo") {
          this.attackRefusal = translateText(
            this.commandMode === "torpedo"
              ? "special_commands.torpedo_no_target"
              : "special_commands.attack_no_target",
          );
          this.commandBarSignature = "";
          this.updateCommandBar();
        }
        return;
      }
      // "move" falls through to the move order below; "ignore" is a land
      // click with no mode armed, handled by the isWater check below.
    }
    if (!this.game.isWater(clickRef)) {
      // Land click: an all-aircraft multi-selection still takes the
      // move/patrol order here, and with nothing selected a click
      // right on an own fighter/bomber selects it. Anything else is
      // the normal land click (attack/radial), not ours.
      const multiAllAircraft =
        this.multiSelectedWarships.length > 0 &&
        this.multiSelectedWarships.every((u) => isLandAircraft(u.type()));
      const singleAircraft =
        this.selectedUnit !== null && isLandAircraft(this.selectedUnit.type());
      if (!multiAllAircraft && !singleAircraft) {
        if (
          !this.selectedUnit &&
          this.multiSelectedWarships.length === 0 &&
          // A build ghost is armed: the click places the structure,
          // it must not select a parked aircraft instead.
          !this.uiState?.ghostStructure
        ) {
          const nearby = (
            nearbyWarships ??
            this.findWarshipsNearCell(clickRef, AIRCRAFT_LAND_SELECTION_RADIUS)
          ).filter((u) => isLandAircraft(u.type()));
          if (nearby.length > 0) {
            this.eventBus.emit(new UnitSelectionEvent(nearby[0], true));
          }
        }
        return;
      }
      // All-aircraft selection: fall through to the move order below.
    }

    if (this.multiSelectedWarships.length > 0) {
      const myPlayer = this.game.myPlayer();
      const activeIds = this.multiSelectedWarships
        .filter((u) => u.isActive() && u.owner() === myPlayer)
        .map((u) => u.id());

      if (activeIds.length > 0) {
        this.eventBus.emit(new MoveWarshipIntentEvent(activeIds, clickRef));
      }
      this.eventBus.emit(new UnitSelectionEvent(null, false));
      return;
    }

    if (this.selectedUnit) {
      this.eventBus.emit(
        new MoveWarshipIntentEvent([this.selectedUnit.id()], clickRef),
      );
      this.eventBus.emit(new UnitSelectionEvent(this.selectedUnit, false));
      return;
    }

    nearbyWarships ??= this.findWarshipsNearCell(clickRef);
    if (nearbyWarships.length > 0) {
      this.eventBus.emit(new UnitSelectionEvent(nearbyWarships[0], true));
    }
  }

  /**
   * Touch handler mirroring mouse-up. On dry land with no selection, falls
   * back to opening the radial menu.
   */
  private onTouch(event: TouchEvent) {
    const cell = this.transformHandler.screenToWorldCoordinates(
      event.x,
      event.y,
    );
    if (!this.game.isValidCoord(cell.x, cell.y)) return;

    const clickRef = this.game.ref(cell.x, cell.y);
    // The onboarding tutorial teaches one tap: on land it spawns, attacks
    // or sends a boat directly, without the radial menu.
    if (
      this.game.inSpawnPhase() ||
      this.game.config().gameConfig().tutorial === true
    ) {
      if (!this.game.isWater(clickRef)) {
        this.eventBus.emit(new MouseUpEvent(event.x, event.y));
      }
      return;
    }
    if (
      !this.game.isWater(clickRef) &&
      !(this.selectedUnit && this.selectedUnit.type() !== UnitType.Warship) &&
      this.multiSelectedWarships.length === 0
    ) {
      // A tap right on an own fighter/bomber selects it instead of
      // opening the radial menu (tight radius: land taps also attack;
      // never while a build ghost is armed).
      const nearbyAircraft = this.uiState?.ghostStructure
        ? []
        : this.findWarshipsNearCell(
            clickRef,
            AIRCRAFT_LAND_SELECTION_RADIUS,
          ).filter((u) => isLandAircraft(u.type()));
      if (nearbyAircraft.length === 0) {
        this.eventBus.emit(new ContextMenuEvent(event.x, event.y));
        return;
      }
      this.onMouseUp(
        new MouseUpEvent(event.x, event.y),
        clickRef,
        nearbyAircraft,
      );
      return;
    }
    if (this.selectedUnit || this.multiSelectedWarships.length > 0) {
      this.onMouseUp(new MouseUpEvent(event.x, event.y), clickRef);
      return;
    }
    const nearbyWarships = this.findWarshipsNearCell(clickRef);
    if (nearbyWarships.length > 0) {
      this.onMouseUp(
        new MouseUpEvent(event.x, event.y),
        clickRef,
        nearbyWarships,
      );
    } else {
      this.eventBus.emit(new ContextMenuEvent(event.x, event.y));
    }
  }

  /**
   * Resolve a shift+drag selection box: gather all player-owned warships
   * whose screen position falls inside the rectangle.
   */
  private onSelectionBoxComplete(event: WarshipSelectionBoxCompleteEvent) {
    const x1 = Math.min(event.startX, event.endX);
    const y1 = Math.min(event.startY, event.endY);
    const x2 = Math.max(event.startX, event.endX);
    const y2 = Math.max(event.startY, event.endY);

    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return;

    const selected = this.game
      .units(...SELECTABLE_UNIT_TYPES)
      .filter((unit) => {
        if (!unit.isActive() || unit.owner() !== myPlayer) return false;
        const screen = this.transformHandler.worldToScreenCoordinates(
          new Cell(this.game.x(unit.tile()), this.game.y(unit.tile())),
        );
        return (
          screen.x >= x1 && screen.x <= x2 && screen.y >= y1 && screen.y <= y2
        );
      });

    // Clear single selection if we got a box selection
    if (selected.length > 0 && this.selectedUnit) {
      this.eventBus.emit(new UnitSelectionEvent(this.selectedUnit, false));
    }
    this.eventBus.emit(new UnitSelectionEvent(null, true, selected));
  }

  private getAllWarships(): UnitView[] {
    const myPlayer = this.game.myPlayer();
    if (!myPlayer) return [];
    return this.game
      .units(...SELECTABLE_UNIT_TYPES)
      .filter((u) => u.isActive() && u.owner() === myPlayer);
  }

  public selectedAllWarships(): boolean {
    const allWarships = this.getAllWarships();
    return (
      allWarships.length > 0 &&
      this.multiSelectedWarships.length === allWarships.length
    );
  }

  private onSelectAllWarships() {
    const allWarships = this.getAllWarships();
    if (allWarships.length === 0) return;

    if (this.selectedUnit) {
      this.eventBus.emit(new UnitSelectionEvent(this.selectedUnit, false));
    }
    this.eventBus.emit(
      new UnitSelectionEvent(null, !this.selectedAllWarships(), allWarships),
    );
  }

  /**
   * Handle the unit selection event (single or multi).
   * When event.units.length > 0 it's a multi-selection from box/select-all.
   * When event.unit is set it's a single warship selection.
   * When event.isSelected is false it clears all selection state.
   */
  private onUnitSelection(event: UnitSelectionEvent) {
    this.multiSelectedWarships = [];
    this.selectedUnit = null;
    this.commandMode = null;
    this.attackRefusal = null;

    if (!event.isSelected) {
      this.view.setSelectedUnits([]);
      if (this.uiState) {
        this.uiState.selectedSpecialUnitId = null;
        this.uiState.torpedoShortcutActive = false;
      }
      this.updateCommandBar();
      return;
    }

    if ((event.units ?? []).length > 0) {
      this.multiSelectedWarships = event.units;
      this.view.setSelectedUnits(event.units.map((u) => u.id()));
    } else {
      this.selectedUnit = event.unit;
      this.view.setSelectedUnits(event.unit ? [event.unit.id()] : []);
    }
    if (this.uiState) {
      this.uiState.selectedSpecialUnitId =
        this.selectedUnit && isSpecialCommandUnit(this.selectedUnit.type())
          ? this.selectedUnit.id()
          : null;
      this.uiState.torpedoShortcutActive =
        this.selectedUnit !== null && isTorpedoUnit(this.selectedUnit.type());
    }
    this.updateCommandBar();
  }

  private setCommandMode(mode: SpecialCommandMode | null) {
    if (this.commandMode === mode) return;
    this.commandMode = mode;
    this.nukeRefusal = null;
    this.attackRefusal = null;
    this.updateCommandBar();
  }

  /**
   * Aim-mode click for the destroyer's atom bomb: refuse out of
   * range / allied / own / impassable targets with a visible
   * reason and stay armed; otherwise send the intent and watch
   * for the bomb in flight to start the local cooldown countdown
   * (a diplomacy-blocked launch — peace declares war first —
   * never shows a bomb, so it never starts a phantom countdown;
   * the engine's war-declared message explains that case).
   */
  private onDestroyerNukeClick(clickRef: TileRef) {
    const unit = this.selectedUnit;
    const myPlayer = this.game.myPlayer();
    if (!unit || !myPlayer) return;
    const owner = this.game.owner(clickRef);
    const check = destroyerNukeTargetCheck({
      distSquared: this.game.euclideanDistSquared(unit.tile(), clickRef),
      targetOwner: !owner.isPlayer()
        ? "neutral"
        : owner === myPlayer
          ? "self"
          : myPlayer.isFriendly(owner)
            ? "friendly"
            : "enemy",
      impassable: this.game.isImpassable(clickRef),
    });
    if (check !== "ok") {
      this.nukeRefusal = translateText(
        check === "out_of_range"
          ? "special_commands.destroyer_nuke_out_of_range"
          : check === "ally"
            ? "special_commands.destroyer_nuke_ally_target"
            : "special_commands.destroyer_nuke_impassable",
        { range: destroyerNukeButtonState(undefined, 0n, 0).range },
      );
      this.commandBarSignature = "";
      this.updateCommandBar();
      return;
    }
    this.pendingNukeLaunch = {
      unitId: unit.id(),
      tile: clickRef,
      // Intent round-trip + first flight tick; generous for
      // multiplayer latency, still far below the 60s war warning.
      deadlineTick: this.game.ticks() + 150,
      knownBombIds: new Set(
        this.game
          .units(UnitType.AtomBomb)
          .filter((b) => b.owner() === myPlayer)
          .map((b) => b.id()),
      ),
    };
    this.eventBus.emit(new DestroyerNukeIntentEvent(unit.id(), clickRef));
    // Keep the destroyer selected: the bar shows the cooldown once
    // the launch is confirmed in flight.
    this.setCommandMode(null);
  }

  private confirmPendingNukeLaunch() {
    const pending = this.pendingNukeLaunch;
    if (pending === null) return;
    const myPlayer = this.game.myPlayer();
    const launched =
      myPlayer !== null &&
      this.game
        .units(UnitType.AtomBomb)
        .some(
          (b) =>
            b.owner() === myPlayer &&
            b.isActive() &&
            b.targetTile() === pending.tile &&
            !pending.knownBombIds.has(b.id()),
        );
    if (launched) {
      const launcher = this.game.unit(pending.unitId);
      this.nukeLocalReadyTick.set(
        pending.unitId,
        this.game.ticks() +
          destroyerNukeCooldownTicks(
            launcher?.warshipStateOrUndefined()?.navalLevel ?? 1,
          ),
      );
      this.pendingNukeLaunch = null;
      this.commandBarSignature = "";
      this.updateCommandBar();
    } else if (this.game.ticks() > pending.deadlineTick) {
      this.pendingNukeLaunch = null;
    }
  }

  /**
   * Defensive line under attack (pack 30/12, item 11): scan own
   * anchored destroyers for a recent damage stamp and show a
   * top-centre alert even with nothing selected — the line is a
   * station the player is not watching, so silence reads as safety.
   * Clicking the alert selects the first hull under fire. The scan
   * is over own destroyers only (a handful), once per tick.
   */
  private updateLineAlert() {
    if (typeof document === "undefined") return;
    const myPlayer = this.game.myPlayer();
    const tick = this.game.ticks();
    const underFire = myPlayer
      ? this.game
          .units(UnitType.Destroyer)
          .filter(
            (u) =>
              u.isActive() &&
              u.owner() === myPlayer &&
              defensiveLineUnderAttack(u.warshipStateOrUndefined(), tick),
          )
      : [];
    const signature = underFire.map((u) => u.id()).join(",");
    if (signature === this.lineAlertSignature) return;
    this.lineAlertSignature = signature;
    this.lineAlertUnitId = underFire[0]?.id() ?? null;
    if (underFire.length === 0) {
      if (this.lineAlertEl) this.lineAlertEl.style.display = "none";
      return;
    }
    if (this.lineAlertEl === null) {
      const el = document.createElement("button");
      el.id = "defensive-line-alert";
      el.style.cssText =
        "position:fixed;left:50%;transform:translateX(-50%);top:64px;z-index:41;" +
        "pointer-events:auto;cursor:pointer;padding:5px 12px;border-radius:8px;" +
        "border:1px solid #f87171;background:rgba(127,29,29,.94);color:#fff;" +
        "font-size:12px;font-weight:700;white-space:nowrap;font-family:inherit";
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        const unit =
          this.lineAlertUnitId !== null
            ? this.game.unit(this.lineAlertUnitId)
            : undefined;
        if (unit?.isActive()) {
          this.eventBus.emit(new UnitSelectionEvent(unit, true));
        }
      });
      document.body.appendChild(el);
      this.lineAlertEl = el;
    }
    this.lineAlertEl.style.display = "block";
    this.lineAlertEl.title = translateText(
      "special_commands.defensive_line_under_attack_hint",
    );
    this.lineAlertEl.textContent = translateText(
      "special_commands.defensive_line_under_attack",
      { count: underFire.length },
    );
  }

  /**
   * Real radius rings around the selected unit (slice A, item 8;
   * widens pack 30/12 item 11, which only ringed an anchored
   * destroyer): sonar/torpedo/AA/missile/vision/patrol/strike per
   * type, from config via selectionRangeSpecs — a free-sailing
   * destroyer, a submarine, a carrier, aircraft and the drone all
   * show exactly what they cover. Cleared on deselect. The
   * destroyer's atom-bomb ring (200) appears only while aim mode
   * is armed, so it does not clutter normal selection.
   */
  private syncSelectionCircles() {
    const unit = this.selectedUnit;
    const active = unit !== null && unit.isActive();
    const config = this.game.config();
    const specs = active
      ? selectionRangeSpecs(unit.type(), config, {
          level: unit.level(),
          destroyerNukeAim: this.commandMode === "destroyer_nuke",
          // Same level source the vision tracker stamps with, so
          // the ring matches the cleared fog exactly.
          droneVisionRadius: clientVisionRadius(unit.type(), unit.level()),
        })
      : [];
    const signature =
      active && specs.length > 0
        ? `${unit.id()}|${unit.tile()}|${specs
            .map((s) => `${s.kind}:${s.radius}`)
            .join(",")}`
        : "";
    if (signature === this.selectionCirclesSignature) return;
    this.selectionCirclesSignature = signature;
    if (!active || specs.length === 0) {
      this.view.setSelectionRangeCircles([]);
      return;
    }
    const x = this.game.x(unit.tile());
    const y = this.game.y(unit.tile());
    this.view.setSelectionRangeCircles(
      specs.map((s) => ({ x, y, radius: s.radius, color: s.color })),
    );
  }

  /**
   * On-screen command bar for a selected special unit: the sword button
   * (Atacar alvo) arms target mode with a visible instruction, Mover /
   * Patrulhar arm a water click. This replaces the radial menu's centre
   * sword for these units — that button is disabled on water, where
   * specials live, so it never sent an order (feedback 2026-12-28).
   * DOM overlay owned here, like the drag rectangle.
   */
  private updateCommandBar() {
    if (typeof document === "undefined") return;
    const unit = this.selectedUnit;
    const show =
      unit !== null && unit.isActive() && isSpecialCommandUnit(unit.type());
    if (!show) {
      if (this.commandBarEl) this.commandBarEl.style.display = "none";
      this.commandBarSignature = "";
      return;
    }
    if (this.commandBarEl === null) {
      const el = document.createElement("div");
      el.id = "special-unit-commands";
      // ONE compact line (pack 30/12, item 11): name, buttons, status
      // and hint all ride the same row; on a narrow window the row
      // scrolls sideways instead of wrapping tall over the map.
      el.style.cssText =
        "position:fixed;left:50%;transform:translateX(-50%);bottom:150px;max-width:98vw;" +
        "z-index:40;display:flex;flex-direction:row;align-items:center;gap:4px;" +
        "flex-wrap:nowrap;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;" +
        "pointer-events:none;font-family:inherit";
      // A press on the bar must not start a map drag/click underneath.
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
      document.body.appendChild(el);
      this.commandBarEl = el;
    }
    const el = this.commandBarEl;
    el.style.display = "flex";
    const tick = this.game.ticks();
    const state = unit.warshipStateOrUndefined();
    const status = specialUnitStatus(unit.type(), state, tick);
    const isDestroyer = unit.type() === UnitType.Destroyer;
    const plant =
      isDestroyer && !this.game.config().isUnitDisabled(UnitType.NavalMine)
        ? plantMineButtonState(state, this.game.myPlayer()?.gold() ?? 0n, tick)
        : null;
    const buildPlane =
      unit.type() === UnitType.AircraftCarrier
        ? buildPlaneButtonState(state, this.game.myPlayer()?.gold() ?? 0n)
        : null;
    const nuke =
      isDestroyer && !this.game.config().isUnitDisabled(UnitType.AtomBomb)
        ? destroyerNukeButtonState(
            state,
            this.game.myPlayer()?.gold() ?? 0n,
            tick,
            this.nukeLocalReadyTick.get(unit.id()) ?? 0,
          )
        : null;
    // Redraw only when something on the bar changed (tick() calls this
    // every tick for the cooldown countdown).
    const signature = [
      unit.id(),
      this.commandMode,
      status.navalLevel,
      status.airLevel,
      status.rearmSeconds,
      status.aa?.join("/"),
      status.planes?.join("/"),
      status.torpedoesPerSalvo,
      status.revealedSeconds,
      plant?.cost,
      plant?.cooldownSeconds,
      plant?.block,
      nuke?.cost,
      nuke?.cooldownSeconds,
      nuke?.block,
      buildPlane?.block,
      this.nukeRefusal,
      this.attackRefusal,
      state?.orderedTargetId,
      state?.orderedAttackBlock,
      // Pursuing distance, bucketed so the bar does not rebuild
      // (and replace its buttons) every tick while closing.
      state?.orderedTargetId
        ? Math.floor(
            Math.sqrt(
              this.game.euclideanDistSquared(
                unit.tile(),
                this.game.unit(state.orderedTargetId)?.tile() ?? unit.tile(),
              ),
            ) / 10,
          )
        : "",
      state?.defensiveLineAnchor,
    ].join("|");
    if (signature === this.commandBarSignature) return;
    this.commandBarSignature = signature;

    const nameKey =
      unit.type() === UnitType.Submarine
        ? "unit_type.submarine"
        : isDestroyer
          ? "unit_type.destroyer"
          : unit.type() === UnitType.Fighter
            ? "unit_type.fighter"
            : unit.type() === UnitType.Bomber
              ? "unit_type.bomber"
              : unit.type() === UnitType.Drone
                ? "unit_type.drone"
                : "unit_type.aircraft_carrier";
    const aircraft = isLandAircraft(unit.type());
    const button = (
      mode:
        | SpecialCommandMode
        | "cancel"
        | "build_plane"
        | "defensive_line"
        | "escort_toggle",
      label: string,
      icon: string,
      opts: { disabled?: boolean; title?: string } = {},
    ) =>
      `<button data-mode="${mode}" ${opts.disabled ? "disabled" : ""}` +
      (opts.title ? ` title="${opts.title}"` : "") +
      ` style="pointer-events:auto;cursor:${opts.disabled ? "not-allowed" : "pointer"};` +
      `opacity:${opts.disabled ? ".55" : "1"};` +
      `display:inline-flex;align-items:center;gap:3px;padding:3px 6px;border-radius:6px;white-space:nowrap;line-height:1.15;flex:none;` +
      `border:1px solid ${this.commandMode === mode ? "#f87171" : "rgba(255,255,255,.35)"};` +
      `background:${this.commandMode === mode ? "rgba(127,29,29,.95)" : "rgba(10,22,38,.94)"};` +
      `color:#fff;font-size:12px;font-weight:600">` +
      (icon
        ? `<img src="${icon}" alt="" style="width:13px;height:13px">`
        : "") +
      `${label}</button>`;
    // One quiet status line: naval level (from the home port) or air
    // level (from the home airfield), plus the weapon number that
    // defines this unit. No extra HUD panels.
    const statusParts = [
      aircraft
        ? translateText("special_commands.air_level", {
            level: status.airLevel ?? 1,
          })
        : translateText("special_commands.naval_level", {
            level: status.navalLevel,
          }),
    ];
    if (status.rearmSeconds !== undefined) {
      statusParts.push(
        translateText(
          unit.type() === UnitType.Submarine ||
            unit.type() === UnitType.Destroyer
            ? "special_commands.weapon_reloading"
            : "special_commands.rearming",
          { seconds: status.rearmSeconds },
        ),
      );
    }
    // Bomber order held out of base radius (29/12f): say why it is
    // sitting on the ground instead of silently doing nothing.
    if (unit.type() === UnitType.Bomber && state?.orderedTargetId) {
      const target = this.game.unit(state.orderedTargetId);
      const home = state.homeAirfieldId
        ? this.game.unit(state.homeAirfieldId)
        : undefined;
      const range = this.game.config().bomberRange();
      if (
        target &&
        home &&
        this.game.euclideanDistSquared(home.tile(), target.tile()) >
          range * range
      ) {
        statusParts.push(
          translateText("special_commands.bomber_out_of_range", { range }),
        );
      } else if (target && status.rearmSeconds === undefined) {
        statusParts.push(translateText("special_commands.bomber_waiting"));
      }
    }
    // Ordered-attack feedback (29/12n): why it is not firing yet.
    const attackStatus = attackOrderStatus(state);
    if (attackStatus !== null) {
      const target = state?.orderedTargetId
        ? this.game.unit(state.orderedTargetId)
        : undefined;
      const weaponRange =
        unit.type() === UnitType.Submarine
          ? this.game.config().submarineTorpedoRange()
          : unit.type() === UnitType.Destroyer
            ? this.game.config().destroyerTorpedoRange()
            : unit.type() === UnitType.AircraftCarrier
              ? this.game.config().carrierPlaneRange()
              : unit.type() === UnitType.Bomber
                ? this.game.config().bomberRange()
                : this.game.config().fighterPatrolRange();
      statusParts.push(
        translateText(`special_commands.attack_${attackStatus}`, {
          range: weaponRange,
          distance: target
            ? Math.round(
                Math.sqrt(
                  this.game.euclideanDistSquared(unit.tile(), target.tile()),
                ),
              )
            : 0,
        }),
      );
    }
    if (status.aa) {
      statusParts.push(
        translateText("special_commands.aa_ammo", {
          ammo: status.aa[0],
          max: status.aa[1],
        }),
      );
    }
    // Anchored in the defensive line: name the two radii the rings
    // on the map are showing (sonar 95 / AA 40, from config).
    if (isDestroyer && state?.defensiveLineAnchor !== undefined) {
      statusParts.push(
        translateText("special_commands.anchored_radii", {
          sonar: this.game.config().destroyerSonarRange(),
          aa: this.game.config().destroyerAaRange(),
        }),
      );
    }
    // Aircraft damage at the current base level (29/12f): smooth
    // per-level curve, shown so upgrading the base reads as power.
    if (unit.type() === UnitType.Fighter) {
      statusParts.push(
        translateText("special_commands.plane_damage", {
          damage: this.game.config().fighterDamage(status.airLevel ?? 1),
        }),
      );
    } else if (unit.type() === UnitType.Bomber) {
      statusParts.push(
        translateText("special_commands.plane_damage", {
          damage: this.game.config().bomberDamage(status.airLevel ?? 1),
        }),
      );
    } else if (unit.type() === UnitType.AircraftCarrier) {
      statusParts.push(
        translateText("special_commands.plane_damage", {
          damage: this.game.config().carrierPlaneDamage(status.navalLevel),
        }),
      );
    }
    if (unit.type() === UnitType.Drone) {
      statusParts.push(
        translateText("special_commands.drone_vision", {
          radius: this.game.config().droneVisionRadius(status.airLevel ?? 1),
        }),
      );
    }
    if (status.planes) {
      statusParts.push(
        translateText("special_commands.planes", {
          count: status.planes[0],
          max: status.planes[1],
        }),
      );
    }
    if (status.torpedoesPerSalvo !== undefined) {
      statusParts.push(
        translateText("special_commands.torpedoes_per_salvo", {
          count: status.torpedoesPerSalvo,
        }),
      );
    }
    if (status.revealedSeconds > 0) {
      statusParts.push(
        translateText("special_commands.revealed", {
          seconds: status.revealedSeconds,
        }),
      );
    }
    // Torpedo button (pack 30/12, item 1): for sub/destroyer it
    // REPLACES the generic Atacar — same special_attack order, named
    // for the weapon, with the T shortcut on the label and the
    // range/damage/reload numbers in the tooltip (one-line bar:
    // secondary numbers live in tooltips, not in the row).
    const torpedoButton = !isTorpedoUnit(unit.type())
      ? ""
      : button(
          "torpedo",
          translateText("special_commands.torpedo"),
          assetUrl("images/SwordIconWhite.svg"),
          {
            title: translateText("special_commands.torpedo_hint", {
              range:
                unit.type() === UnitType.Submarine
                  ? this.game.config().submarineTorpedoRange()
                  : this.game.config().destroyerTorpedoRange(),
              damage:
                unit.type() === UnitType.Submarine
                  ? this.game.config().submarineTorpedoDamage()
                  : this.game.config().destroyerTorpedoDamage(),
              seconds:
                (unit.type() === UnitType.Submarine
                  ? this.game.config().submarineTorpedoCooldown()
                  : this.game.config().destroyerTorpedoCooldown()) / 10,
            }),
          },
        );
    const plantButton =
      plant === null
        ? ""
        : button(
            "plant_mine",
            translateText("special_commands.plant_mine", {
              cost: renderNumber(plant.cost),
            }) +
              (plant.cooldownSeconds > 0 ? ` · ${plant.cooldownSeconds}s` : ""),
            assetUrl("images/NavalMineIconWhite.svg"),
            {
              disabled: plant.disabled,
              title:
                plant.block === "cooldown"
                  ? translateText("special_commands.plant_mine_cooldown", {
                      seconds: plant.cooldownSeconds,
                    })
                  : plant.block === "gold"
                    ? translateText("build_menu.not_enough_money")
                    : translateText("special_commands.plant_mine_hint"),
            },
          );
    const nukeCooldownLabel =
      nuke !== null && nuke.cooldownSeconds > 0
        ? ` · ${Math.floor(nuke.cooldownSeconds / 60)}:${String(
            nuke.cooldownSeconds % 60,
          ).padStart(2, "0")}`
        : "";
    const nukeButton =
      nuke === null
        ? ""
        : button(
            "destroyer_nuke",
            translateText("special_commands.destroyer_nuke", {
              cost: renderNumber(nuke.cost),
            }) + nukeCooldownLabel,
            assetUrl("images/NukeIconWhite.svg"),
            {
              disabled: nuke.disabled,
              title:
                nuke.block === "cooldown"
                  ? translateText("special_commands.destroyer_nuke_cooldown", {
                      seconds: nuke.cooldownSeconds,
                    })
                  : nuke.block === "gold"
                    ? translateText("build_menu.not_enough_money")
                    : translateText("special_commands.destroyer_nuke_hint", {
                        range: nuke.range,
                        seconds: nuke.reloadSeconds,
                      }),
            },
          );
    const buildPlaneButton =
      buildPlane === null
        ? ""
        : button(
            "build_plane",
            translateText("special_commands.build_plane", {
              cost: renderNumber(buildPlane.cost),
            }),
            assetUrl("images/CarrierPlaneIconWhite.svg"),
            {
              disabled: buildPlane.disabled,
              title:
                buildPlane.block === "full"
                  ? translateText("special_commands.build_plane_full")
                  : buildPlane.block === "gold"
                    ? translateText("build_menu.not_enough_money")
                    : translateText("special_commands.build_plane_hint"),
            },
          );
    const lineButton = !isDestroyer
      ? ""
      : button(
          "defensive_line",
          translateText(
            state?.defensiveLineAnchor !== undefined
              ? "special_commands.defensive_line_off"
              : "special_commands.defensive_line",
          ),
          "",
          { title: translateText("special_commands.defensive_line_hint") },
        );
    const escortButton =
      unit.type() !== UnitType.Bomber
        ? ""
        : button(
            "escort_toggle",
            translateText(
              state?.escortEnabled === false
                ? "special_commands.escort_off"
                : "special_commands.escort_on",
            ),
            "",
            { title: translateText("special_commands.escort_hint") },
          );
    const hint =
      this.nukeRefusal ??
      this.attackRefusal ??
      (this.commandMode === "torpedo"
        ? translateText("special_commands.choose_torpedo", {
            range:
              unit.type() === UnitType.Submarine
                ? this.game.config().submarineTorpedoRange()
                : this.game.config().destroyerTorpedoRange(),
          })
        : this.commandMode === "attack"
          ? translateText(
              aircraft
                ? unit.type() === UnitType.Fighter
                  ? "special_commands.choose_target_fighter"
                  : "special_commands.choose_target_bomber"
                : "special_commands.choose_target",
            )
          : this.commandMode === "move"
            ? translateText(
                aircraft
                  ? "special_commands.choose_move_air"
                  : "special_commands.choose_move",
              )
            : this.commandMode === "patrol"
              ? translateText(
                  aircraft
                    ? "special_commands.choose_patrol_air"
                    : "special_commands.choose_patrol",
                )
              : this.commandMode === "plant_mine"
                ? translateText("special_commands.choose_plant_mine")
                : this.commandMode === "destroyer_nuke" && nuke !== null
                  ? translateText("special_commands.choose_destroyer_nuke", {
                      range: nuke.range,
                      cost: renderNumber(nuke.cost),
                    })
                  : "");
    // ONE compact line (pack 30/12, item 11): name + buttons + status
    // chip + hint chip in a single nowrap row. The status chip
    // truncates with the full text in its title; the hint rides the
    // same row instead of stacking a second banner over the map.
    const statusText = statusParts.join(" · ");
    el.innerHTML =
      `<div style="display:flex;flex-direction:row;align-items:center;gap:4px;flex-wrap:nowrap;` +
      `padding:4px 6px;border-radius:8px;background:rgba(10,22,38,.88);max-width:98vw;` +
      `border:1px solid rgba(255,255,255,.18)">` +
      `<span style="color:#fff;font-size:12px;font-weight:700;padding:0 2px;white-space:nowrap;flex:none">` +
      `${translateText(nameKey)}</span>` +
      // Drone has no weapon: no attack button, move/patrol only.
      (unit.type() === UnitType.Drone
        ? ""
        : torpedoButton ||
          button(
            "attack",
            translateText("special_commands.attack"),
            assetUrl("images/SwordIconWhite.svg"),
          )) +
      button("move", translateText("special_commands.move"), "") +
      button("patrol", translateText("special_commands.patrol"), "") +
      plantButton +
      lineButton +
      escortButton +
      nukeButton +
      buildPlaneButton +
      (this.commandMode !== null
        ? button("cancel", translateText("special_commands.cancel"), "")
        : "") +
      // Hint before status: on a narrow window the armed-mode
      // instruction must stay on screen; the status chip is the one
      // that truncates/scrolls away.
      (hint
        ? `<span title="${hint}" style="pointer-events:none;padding:3px 8px;border-radius:6px;white-space:nowrap;flex:none;` +
          `overflow:hidden;text-overflow:ellipsis;max-width:42vw;` +
          `background:rgba(127,29,29,.92);color:#fff;font-size:11px;font-weight:600">${hint}</span>`
        : "") +
      `<span title="${statusText}" style="color:rgba(255,255,255,.75);font-size:11px;font-weight:600;` +
      `white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:34vw;flex:none">` +
      `${statusText}</span>` +
      `</div>`;
    el.querySelectorAll<HTMLButtonElement>("button[data-mode]").forEach(
      (btn) => {
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (btn.disabled) return;
          const mode = btn.dataset.mode as
            | SpecialCommandMode
            | "cancel"
            | "build_plane"
            | "defensive_line"
            | "escort_toggle";
          if (mode === "escort_toggle") {
            if (this.selectedUnit !== null) {
              this.eventBus.emit(
                new EscortToggleIntentEvent(this.selectedUnit.id()),
              );
            }
            this.commandBarSignature = "";
            return;
          }
          if (mode === "defensive_line") {
            if (this.selectedUnit !== null) {
              this.eventBus.emit(
                new DefensiveLineIntentEvent(this.selectedUnit.id()),
              );
            }
            this.commandBarSignature = "";
            return;
          }
          if (mode === "build_plane") {
            // Instant paid order, not an armed click mode.
            if (this.selectedUnit !== null) {
              this.eventBus.emit(
                new BuildCarrierPlaneIntentEvent(this.selectedUnit.id()),
              );
            }
            this.commandBarSignature = "";
            return;
          }
          // Cancel button, or clicking the armed button again, disarms.
          this.setCommandMode(
            mode === "cancel" || this.commandMode === mode ? null : mode,
          );
        });
      },
    );
  }
}
