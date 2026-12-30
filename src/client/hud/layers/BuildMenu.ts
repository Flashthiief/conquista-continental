import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  BuildableUnit,
  BuildMenus,
  Gold,
  PlayerBuildableUnitType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { renderNumber } from "@openfront/engine-lib/Format";
import { assetUrl } from "@openfront/shared/AssetUrls";
import { EventBus } from "@openfront/shared/EventBus";
import { css, html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { translateText } from "../../../client/Utils";
import { Controller } from "../../Controller";
import {
  airfieldBuildBlock,
  ownAirfieldSlots,
} from "../../controllers/SpecialUnitCommands";
import {
  CloseViewEvent,
  MouseDownEvent,
  ShowBuildMenuEvent,
  ShowEmojiMenuEvent,
} from "../../InputHandler";
import { TransformHandler } from "../../TransformHandler";
import {
  BuildUnitIntentEvent,
  SendUpgradeStructureIntentEvent,
} from "../../Transport";
import { UIState } from "../../UIState";
import { GameView } from "../../view";
const warshipIcon = assetUrl("images/BattleshipIconWhite.svg");
const submarineIcon = assetUrl("images/SubmarineIconWhite.svg");
const destroyerIcon = assetUrl("images/DestroyerIconWhite.svg");
const aircraftCarrierIcon = assetUrl("images/AircraftCarrierIconWhite.svg");
const airfieldIcon = assetUrl("images/AirfieldIconWhite.svg");
const fighterIcon = assetUrl("images/FighterIconWhite.svg");
const bomberIcon = assetUrl("images/BomberIconWhite.svg");
const droneIcon = assetUrl("images/DroneIconWhite.svg");
const satelliteIcon = assetUrl("images/SatelliteIconWhite.svg");
const cityIcon = assetUrl("images/CityIconWhite.svg");
const factoryIcon = assetUrl("images/FactoryIconWhite.svg");
const goldCoinIcon = assetUrl("images/GoldCoinIcon.svg");
const mirvIcon = assetUrl("images/MIRVIcon.svg");
const missileSiloIcon = assetUrl("images/MissileSiloIconWhite.svg");
const hydrogenBombIcon = assetUrl("images/MushroomCloudIconWhite.svg");
const atomBombIcon = assetUrl("images/NukeIconWhite.svg");
const portIcon = assetUrl("images/PortIcon.svg");
const samlauncherIcon = assetUrl("images/SamLauncherIconWhite.svg");
const shieldIcon = assetUrl("images/ShieldIconWhite.svg");

export interface BuildItemDisplay {
  unitType: PlayerBuildableUnitType;
  icon: string;
  description?: string;
  key?: string;
  countable?: boolean;
}

const buildTable: BuildItemDisplay[][] = [
  [
    {
      unitType: UnitType.AtomBomb,
      icon: atomBombIcon,
      description: "build_menu.desc.atom_bomb",
      key: "unit_type.atom_bomb",
      countable: false,
    },
    {
      unitType: UnitType.MIRV,
      icon: mirvIcon,
      description: "build_menu.desc.mirv",
      key: "unit_type.mirv",
      countable: false,
    },
    {
      unitType: UnitType.HydrogenBomb,
      icon: hydrogenBombIcon,
      description: "build_menu.desc.hydrogen_bomb",
      key: "unit_type.hydrogen_bomb",
      countable: false,
    },
    {
      unitType: UnitType.Warship,
      icon: warshipIcon,
      description: "build_menu.desc.warship",
      key: "unit_type.warship",
      countable: true,
    },
    {
      unitType: UnitType.Destroyer,
      icon: destroyerIcon,
      description: "build_menu.desc.destroyer",
      key: "unit_type.destroyer",
      countable: true,
    },
    {
      unitType: UnitType.Submarine,
      icon: submarineIcon,
      description: "build_menu.desc.submarine",
      key: "unit_type.submarine",
      countable: true,
    },
    {
      unitType: UnitType.AircraftCarrier,
      icon: aircraftCarrierIcon,
      description: "build_menu.desc.aircraft_carrier",
      key: "unit_type.aircraft_carrier",
      countable: true,
    },
    {
      unitType: UnitType.Airfield,
      icon: airfieldIcon,
      description: "build_menu.desc.airfield",
      key: "unit_type.airfield",
      countable: true,
    },
    {
      unitType: UnitType.Fighter,
      icon: fighterIcon,
      description: "build_menu.desc.fighter",
      key: "unit_type.fighter",
      countable: true,
    },
    {
      unitType: UnitType.Bomber,
      icon: bomberIcon,
      description: "build_menu.desc.bomber",
      key: "unit_type.bomber",
      countable: true,
    },
    {
      unitType: UnitType.Drone,
      icon: droneIcon,
      description: "build_menu.desc.drone",
      key: "unit_type.drone",
      countable: true,
    },
    {
      unitType: UnitType.Satellite,
      icon: satelliteIcon,
      description: "build_menu.desc.satellite",
      key: "unit_type.satellite",
      countable: true,
    },
    {
      unitType: UnitType.Port,
      icon: portIcon,
      description: "build_menu.desc.port",
      key: "unit_type.port",
      countable: true,
    },
    {
      unitType: UnitType.MissileSilo,
      icon: missileSiloIcon,
      description: "build_menu.desc.missile_silo",
      key: "unit_type.missile_silo",
      countable: true,
    },
    {
      unitType: UnitType.SAMLauncher,
      icon: samlauncherIcon,
      description: "build_menu.desc.sam_launcher",
      key: "unit_type.sam_launcher",
      countable: true,
    },
    {
      unitType: UnitType.DefensePost,
      icon: shieldIcon,
      description: "build_menu.desc.defense_post",
      key: "unit_type.defense_post",
      countable: true,
    },
    {
      unitType: UnitType.City,
      icon: cityIcon,
      description: "build_menu.desc.city",
      key: "unit_type.city",
      countable: true,
    },
    {
      unitType: UnitType.Factory,
      icon: factoryIcon,
      description: "build_menu.desc.factory",
      key: "unit_type.factory",
      countable: true,
    },
  ],
];

export const flattenedBuildTable = buildTable.flat();

@customElement("build-menu")
export class BuildMenu extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;
  public uiState: UIState;
  private clickedTile: TileRef;
  public playerBuildables: BuildableUnit[] | null = null;
  private filteredBuildTable: BuildItemDisplay[][] = buildTable;
  public transformHandler: TransformHandler;

  init() {
    this.eventBus.on(ShowBuildMenuEvent, (e) => {
      if (!this.game.myPlayer()?.isAlive()) {
        return;
      }
      if (!this._hidden) {
        // Players sometimes hold control while building a unit,
        // so if the menu is already open, ignore the event.
        return;
      }
      const clickedCell = this.transformHandler.screenToWorldCoordinates(
        e.x,
        e.y,
      );
      if (!this.game.isValidCoord(clickedCell.x, clickedCell.y)) {
        return;
      }
      const tile = this.game.ref(clickedCell.x, clickedCell.y);
      this.showMenu(tile);
    });
    this.eventBus.on(CloseViewEvent, () => this.hideMenu());
    this.eventBus.on(ShowEmojiMenuEvent, () => this.hideMenu());
    this.eventBus.on(MouseDownEvent, () => this.hideMenu());
  }

  tick() {
    if (!this._hidden) {
      void this.refresh();
    }
  }

  static styles = css`
    :host {
      display: block;
    }
    .build-menu {
      position: fixed;
      bottom: calc(14px / var(--hud-zoom, 1));
      left: 50%;
      transform: translateX(-50%);
      z-index: 9999;
      background: linear-gradient(
        180deg,
        rgba(13, 32, 44, 0.92),
        rgba(7, 19, 28, 0.94)
      );
      border: 1px solid rgba(45, 212, 191, 0.22);
      padding: 10px 12px;
      box-shadow:
        0 14px 36px rgba(0, 0, 0, 0.55),
        inset 0 1px 0 rgba(255, 255, 255, 0.06);
      border-radius: 16px;
      backdrop-filter: blur(8px);
      display: flex;
      flex-direction: column;
      align-items: center;
      max-width: calc(97vw / var(--hud-zoom, 1));
      overflow-x: hidden;
      overflow-y: hidden;
    }
    .build-description {
      display: none;
    }
    .build-row {
      /* Wrap instead of one scrolling row (slice A): with 18 items
         the drone/satellite buttons (11th/12th) sat off-screen on
         laptop/mobile widths and read as missing from the bottom
         bar. Wrapping keeps every buildable visible at once. */
      display: flex;
      justify-content: center;
      flex-wrap: wrap;
      width: auto;
      max-width: 100%;
    }
    .build-button {
      position: relative;
      flex: 0 0 auto;
      width: 104px;
      height: 116px;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background-color: rgba(255, 255, 255, 0.05);
      color: white;
      border-radius: 12px;
      cursor: pointer;
      transition:
        background-color 0.1s,
        border-color 0.1s,
        transform 0.1s;
      display: flex;
      flex-direction: column;
      justify-content: center;
      align-items: center;
      margin: 4px;
      padding: 8px 6px;
      gap: 3px;
    }
    .build-button img {
      width: 52px;
      height: 52px;
      object-fit: contain;
      filter: drop-shadow(0 3px 6px rgba(0, 0, 0, 0.45));
    }
    .build-button:not(:disabled):hover {
      background-color: rgba(20, 184, 166, 0.16);
      transform: translateY(-3px);
      border-color: rgba(45, 212, 191, 0.7);
      box-shadow:
        0 0 0 1px rgba(45, 212, 191, 0.35),
        0 8px 18px rgba(0, 0, 0, 0.4);
    }
    .build-button:not(:disabled):active {
      background-color: rgba(20, 184, 166, 0.22);
      transform: scale(0.95);
    }
    .build-button:disabled {
      background-color: rgba(255, 255, 255, 0.02);
      border-color: rgba(255, 255, 255, 0.07);
      cursor: not-allowed;
      opacity: 0.7;
    }
    .build-button:disabled img {
      opacity: 0.5;
    }
    .build-button:disabled .build-cost {
      color: #ff4444;
    }
    .build-icon {
      font-size: 40px;
      margin-bottom: 5px;
    }
    .build-name {
      font-size: 13px;
      font-weight: 600;
      text-align: center;
      line-height: 1.15;
    }
    .build-cost {
      font-size: 15px;
      font-weight: 700;
      color: #fbbf24;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .build-cost img {
      width: 15px;
      height: 15px;
    }
    .hidden {
      display: none !important;
    }
    .build-count-chip {
      position: absolute;
      top: -10px;
      right: -10px;
      background-color: #0b1622;
      color: white;
      padding: 2px 10px;
      border-radius: 10000px;
      transition:
        background-color 0.1s,
        border-color 0.1s;
      font-size: 12px;
      display: flex;
      justify-content: center;
      align-content: center;
      border: 1px solid rgba(255, 255, 255, 0.14);
    }
    .build-button:not(:disabled):hover > .build-count-chip {
      background-color: rgba(20, 184, 166, 0.18);
      border-color: rgba(45, 212, 191, 0.55);
    }
    .build-button:not(:disabled):active > .build-count-chip {
      background-color: rgba(20, 184, 166, 0.26);
    }
    .build-button:disabled > .build-count-chip {
      background-color: #0b1622;
      border-color: rgba(255, 255, 255, 0.07);
      cursor: not-allowed;
    }
    .build-count {
      font-weight: bold;
      font-size: 14px;
    }

    @media (max-width: 768px) {
      .build-menu {
        padding: 8px;
        bottom: calc(8px / var(--hud-zoom, 1));
      }
      .build-button {
        width: 88px;
        height: 104px;
        margin: 3px;
        padding: 6px;
        gap: 3px;
      }
      .build-button img {
        width: 42px;
        height: 42px;
      }
      .build-icon {
        font-size: 28px;
      }
      .build-name {
        font-size: 12px;
        margin-bottom: 3px;
      }
      .build-cost {
        font-size: 11px;
      }
      .build-count {
        font-weight: bold;
        font-size: 10px;
      }
      .build-count-chip {
        padding: 1px 5px;
      }
    }

    @media (max-width: 480px) {
      .build-menu {
        padding: 6px;
      }
      .build-button {
        width: 76px;
        height: 96px;
        margin: 2px;
        padding: 4px;
        border-width: 1px;
      }
      .build-icon {
        font-size: 24px;
      }
      .build-name {
        font-size: 10px;
        margin-bottom: 2px;
      }
      .build-cost {
        font-size: 9px;
      }
      .build-count {
        font-weight: bold;
        font-size: 8px;
      }
      .build-count-chip {
        padding: 0 3px;
      }
      .build-button img {
        width: 36px;
        height: 36px;
      }
      .build-cost img {
        width: 12px;
        height: 12px;
      }
    }
  `;

  @state()
  private _hidden = true;

  public canBuildOrUpgrade(item: BuildItemDisplay): boolean {
    if (this.game?.myPlayer() === null || this.playerBuildables === null) {
      return false;
    }
    const unit = this.playerBuildables.find((u) => u.type === item.unitType);
    if (this.uiState.preventStacking) return !!unit && unit.canBuild !== false;
    return unit ? unit.canBuild !== false || unit.canUpgrade !== false : false;
  }

  public cost(item: BuildItemDisplay): Gold {
    for (const bu of this.playerBuildables ?? []) {
      if (bu.type === item.unitType) {
        return bu.cost;
      }
    }
    return 0n;
  }

  public count(item: BuildItemDisplay): string {
    const player = this.game?.myPlayer();
    if (!player) {
      return "?";
    }

    return player.totalUnitLevels(item.unitType).toString();
  }

  public sendBuildOrUpgrade(buildableUnit: BuildableUnit, tile: TileRef): void {
    if (buildableUnit.canUpgrade !== false && !this.uiState.preventStacking) {
      this.eventBus.emit(
        new SendUpgradeStructureIntentEvent(
          buildableUnit.canUpgrade,
          buildableUnit.type,
        ),
      );
    } else if (buildableUnit.canBuild !== false) {
      const rocketDirectionUp =
        buildableUnit.type === UnitType.AtomBomb ||
        buildableUnit.type === UnitType.HydrogenBomb
          ? this.uiState.rocketDirectionUp
          : undefined;
      this.eventBus.emit(
        new BuildUnitIntentEvent(buildableUnit.type, tile, rocketDirectionUp),
      );
    }
    this.hideMenu();
  }

  /**
   * Why a build button is disabled. Special ships also refuse river
   * ports (too big for rivers, sea port only) and land aircraft need
   * an airfield with a free slot — neither is a money problem, so
   * say so instead of the generic not-enough-money title. The
   * airfield reason wins over gold: more gold would not help.
   */
  private disabledReason(
    item: BuildItemDisplay,
    buildableUnit: BuildableUnit,
    enabled: boolean,
  ): string {
    if (enabled) return "";
    if (
      item.unitType === UnitType.Fighter ||
      item.unitType === UnitType.Bomber ||
      item.unitType === UnitType.Drone
    ) {
      const block = airfieldBuildBlock(ownAirfieldSlots(this.game?.myPlayer()));
      if (block === "no_airfield") {
        return translateText("build_menu.aircraft_needs_airfield");
      }
      if (block === "airfield_full") {
        return translateText("build_menu.airfield_full");
      }
    }
    const gold = this.game?.myPlayer()?.gold?.() ?? 0n;
    if (gold < buildableUnit.cost) {
      return translateText("build_menu.not_enough_money");
    }
    if (item.unitType === UnitType.Satellite) {
      return translateText("build_menu.satellite_needs_silo");
    }
    if (
      item.unitType === UnitType.Submarine ||
      item.unitType === UnitType.Destroyer ||
      item.unitType === UnitType.AircraftCarrier
    ) {
      return translateText("build_menu.special_needs_sea_port");
    }
    return translateText("build_menu.not_enough_money");
  }

  render() {
    return html`
      <div
        class="build-menu ${this._hidden ? "hidden" : ""}"
        @contextmenu=${(e: MouseEvent) => e.preventDefault()}
      >
        ${this.filteredBuildTable.map(
          (row) => html`
            <div class="build-row">
              ${row.map((item) => {
                const buildableUnit = this.playerBuildables?.find(
                  (bu) => bu.type === item.unitType,
                );
                if (buildableUnit === undefined) {
                  return html``;
                }
                const enabled = this.canBuildOrUpgrade(item);
                return html`
                  <button
                    class="build-button"
                    @click=${() =>
                      this.sendBuildOrUpgrade(buildableUnit, this.clickedTile)}
                    ?disabled=${!enabled}
                    title=${
                      !enabled
                        ? this.disabledReason(item, buildableUnit, enabled)
                        : item.description
                          ? translateText(item.description)
                          : ""
                    }
                  >
                    <img
                      src=${item.icon}
                      alt="${item.unitType}"
                      width="52"
                      height="52"
                    />
                    <span class="build-name">
                      ${item.key && translateText(item.key)}
                    </span>
                    <span class="build-description"
                      >${
                        item.description && translateText(item.description)
                      }</span
                    >
                    <span class="build-cost" translate="no">
                      ${renderNumber(
                        this.game && this.game.myPlayer() ? this.cost(item) : 0,
                      )}
                      <img
                        src=${goldCoinIcon}
                        alt="gold"
                        width="12"
                        height="12"
                        class="align-middle"
                      />
                    </span>
                    ${
                      item.countable
                        ? html`<div class="build-count-chip">
                            <span class="build-count">${this.count(item)}</span>
                          </div>`
                        : ""
                    }
                  </button>
                `;
              })}
            </div>
          `,
        )}
      </div>
    `;
  }

  hideMenu() {
    this._hidden = true;
    this.requestUpdate();
  }

  showMenu(clickedTile: TileRef) {
    this.clickedTile = clickedTile;
    this._hidden = false;
    void this.refresh();
  }

  private refresh() {
    const refresh = this.game
      .myPlayer()
      ?.buildables(this.clickedTile, BuildMenus.types)
      .then((buildables) => {
        this.playerBuildables = buildables;
        this.requestUpdate();
      })
      .catch((error) => {
        // Retain the last successful snapshot, including newer overlapping replies.
        console.warn("Failed to refresh build menu", error);
      });

    // remove disabled buildings from the buildtable
    this.filteredBuildTable = this.getBuildableUnits();
    return refresh;
  }

  private getBuildableUnits(): BuildItemDisplay[][] {
    return buildTable.map((row) =>
      row.filter((item) => !this.game?.config()?.isUnitDisabled(item.unitType)),
    );
  }

  get isVisible() {
    return !this._hidden;
  }
}
