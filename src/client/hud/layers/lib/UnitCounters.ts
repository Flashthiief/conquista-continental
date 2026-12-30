import { UnitType } from "@openfront/engine-api/game/GameTypes";

/**
 * Unit counters shown in the top player-info bar (PlayerInfoOverlay), in
 * display order: the original structures/warship first, then the five
 * special naval units (feedback 2026-12-28: they were missing up top even
 * though the bottom build bar already counted four of them), then the
 * land air force (airfield/fighter/bomber, 2026-12-29).
 */
export interface UnitCounter {
  readonly type: UnitType;
  /** Icon file under resources/images/. */
  readonly icon: string;
  /** Tooltip / accessible name: the unit_type.* translation key. */
  readonly labelKey: string;
}

export const PLAYER_INFO_UNIT_COUNTERS: readonly UnitCounter[] = [
  {
    type: UnitType.City,
    icon: "CityIconWhite.svg",
    labelKey: "unit_type.city",
  },
  {
    type: UnitType.Factory,
    icon: "FactoryIconWhite.svg",
    labelKey: "unit_type.factory",
  },
  { type: UnitType.Port, icon: "PortIcon.svg", labelKey: "unit_type.port" },
  {
    type: UnitType.MissileSilo,
    icon: "MissileSiloIconWhite.svg",
    labelKey: "unit_type.missile_silo",
  },
  {
    type: UnitType.SAMLauncher,
    icon: "SamLauncherIconWhite.svg",
    labelKey: "unit_type.sam_launcher",
  },
  {
    type: UnitType.Warship,
    icon: "BattleshipIconWhite.svg",
    labelKey: "unit_type.warship",
  },
  {
    type: UnitType.Destroyer,
    icon: "DestroyerIconWhite.svg",
    labelKey: "unit_type.destroyer",
  },
  {
    type: UnitType.Submarine,
    icon: "SubmarineIconWhite.svg",
    labelKey: "unit_type.submarine",
  },
  {
    type: UnitType.AircraftCarrier,
    icon: "AircraftCarrierIconWhite.svg",
    labelKey: "unit_type.aircraft_carrier",
  },
  {
    type: UnitType.CarrierPlane,
    icon: "CarrierPlaneIconWhite.svg",
    labelKey: "unit_type.carrier_plane",
  },
  {
    type: UnitType.NavalMine,
    icon: "NavalMineIconWhite.svg",
    labelKey: "unit_type.naval_mine",
  },
  {
    type: UnitType.Airfield,
    icon: "AirfieldIconWhite.svg",
    labelKey: "unit_type.airfield",
  },
  {
    type: UnitType.Fighter,
    icon: "FighterIconWhite.svg",
    labelKey: "unit_type.fighter",
  },
  {
    type: UnitType.Bomber,
    icon: "BomberIconWhite.svg",
    labelKey: "unit_type.bomber",
  },
  {
    type: UnitType.Drone,
    icon: "DroneIconWhite.svg",
    labelKey: "unit_type.drone",
  },
  {
    type: UnitType.Satellite,
    icon: "SatelliteIconWhite.svg",
    labelKey: "unit_type.satellite",
  },
];

/** The five special naval units, for tests and other counter surfaces. */
export const SPECIAL_UNIT_TYPES: readonly UnitType[] = [
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
  UnitType.CarrierPlane,
  UnitType.NavalMine,
];

/** The land air force, for tests and other counter surfaces. */
export const AIR_FORCE_UNIT_TYPES: readonly UnitType[] = [
  UnitType.Airfield,
  UnitType.Fighter,
  UnitType.Bomber,
  UnitType.Drone,
];

/** Recon units (fog pack), for tests and other counter surfaces. */
export const RECON_UNIT_TYPES: readonly UnitType[] = [
  UnitType.Drone,
  UnitType.Satellite,
];
