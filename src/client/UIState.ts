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
}
