import { PlayerBuildableUnitType } from "@openfront/engine-api/game/GameTypes";

export interface UIState {
  preventStacking?: boolean;
  attackRatio: number;
  ghostStructure: PlayerBuildableUnitType | null;
  rocketDirectionUp: boolean;
  upgradeMultiplier: number;
  /** Selected special naval unit (sub/destroyer/carrier), if any. Lets the
   *  radial menu's centre sword order it to attack/move on water, where
   *  the land-attack sword is otherwise disabled. */
  selectedSpecialUnitId?: number | null;
  /** A submarine/destroyer is selected, so KeyT arms torpedo targeting
   *  (pack 30/12) instead of its default attack-ratio-down binding.
   *  WarshipSelectionController owns this flag; InputHandler only
   *  reads it to yield the key. */
  torpedoShortcutActive?: boolean;
}
