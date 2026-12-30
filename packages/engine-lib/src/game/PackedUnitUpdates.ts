import { TrainType, UnitType } from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdateType,
  UnitUpdate,
} from "@openfront/engine-api/game/GameUpdates";

// Stride grew 22 -> 40 in the naval-level round so the full
// WarshipState reaches the client: player orders, weapon cooldown,
// plane sortie state and the naval-level/AA/mine-plant/carrier
// fields (offsets 22+). NaN = field absent.
export const UNIT_UPDATE_STRIDE = 49;

export const OFFSET_ID = 0;
export const OFFSET_POS = 1;
export const OFFSET_LAST_POS = 2;
export const OFFSET_TROOPS = 3;
export const OFFSET_HEALTH = 4;
export const OFFSET_TARGET_TILE = 5;
export const OFFSET_TARGET_UNIT_ID = 6;
export const OFFSET_MARKED_FOR_DELETION = 7;
export const OFFSET_WARSHIP_LAST_COMBAT_TICK = 8;
export const OFFSET_WARSHIP_PATROL_TILE = 9;
export const OFFSET_WARSHIP_RETREAT_PORT = 10;
export const OFFSET_WARSHIP_VETERANCY_PROGRESS = 11;
export const OFFSET_SAM_UPGRADE_START_TICK = 12;
export const OFFSET_SAM_UPGRADE_DURATION = 13;
export const OFFSET_SAM_UPGRADE_START_RANGE = 14;
export const OFFSET_SAM_UPGRADE_TARGET_LEVEL = 15;
export const OFFSET_TRANSPORT_TROOPS = 16;
export const OFFSET_NUKE_WAIT_TICKS = 17;
export const OFFSET_PACKED_A = 18;
export const OFFSET_PACKED_B = 19;
export const OFFSET_LEVEL = 20;
export const OFFSET_SILO_LAST_DEPARTURE = 21;
export const OFFSET_WARSHIP_ORDERED_MOVE_TILE = 22;
export const OFFSET_WARSHIP_ORDERED_TARGET_ID = 23;
export const OFFSET_WARSHIP_WEAPON_READY_TICK = 24;
// 0 = none, 1 = outbound, 2 = returning, 3 = diverting.
export const OFFSET_WARSHIP_PLANE_STATE = 25;
export const OFFSET_WARSHIP_CARRIER_ID = 26;
export const OFFSET_WARSHIP_NAVAL_LEVEL = 27;
export const OFFSET_WARSHIP_HOME_PORT_ID = 28;
export const OFFSET_WARSHIP_REVEALED_UNTIL_TICK = 29;
export const OFFSET_WARSHIP_AA_AMMO = 30;
export const OFFSET_WARSHIP_AA_AMMO_MAX = 31;
export const OFFSET_WARSHIP_AA_NEXT_RELOAD_TICK = 32;
export const OFFSET_WARSHIP_MINE_PLANT_READY_TICK = 33;
export const OFFSET_WARSHIP_MINE_PLANT_COST = 34;
export const OFFSET_WARSHIP_ORDERED_PLANT_TILE = 35;
export const OFFSET_WARSHIP_PLANES_AIRBORNE = 36;
export const OFFSET_WARSHIP_MAX_PLANES = 37;
export const OFFSET_WARSHIP_NEXT_PLANE_READY_TICK = 38;
export const OFFSET_WARSHIP_TORPEDOES_PER_SALVO = 39;
export const OFFSET_WARSHIP_NUKE_LAUNCH_READY_TICK = 40;
// Land air force (2026-12-29): air level / home airfield / airfield
// aircraft assigned+capacity.
export const OFFSET_WARSHIP_AIR_LEVEL = 41;
export const OFFSET_WARSHIP_HOME_AIRFIELD_ID = 42;
export const OFFSET_WARSHIP_AIRCRAFT_ASSIGNED = 43;
export const OFFSET_WARSHIP_AIRCRAFT_CAPACITY = 44;
// Finite carrier wing (2026-12-29): planes owned now.
export const OFFSET_WARSHIP_PLANES_IN_WING = 45;
// Destroyer defensive-line anchor tile (2026-12-29).
export const OFFSET_WARSHIP_DEFENSIVE_LINE_ANCHOR = 46;
export const OFFSET_WARSHIP_ESCORT_ENABLED = 47;
// Ordered-attack block reason code (rodada 29/12n, command-bar
// feedback: pursuing / waiting war / shield / invalid target).
export const OFFSET_WARSHIP_ORDERED_ATTACK_BLOCK = 48;

// unitType mapping
export const PACKED_UNIT_TYPES: readonly UnitType[] = [
  UnitType.TransportShip, // 1
  UnitType.Warship, // 2
  UnitType.Shell, // 3
  UnitType.SAMMissile, // 4
  UnitType.Port, // 5
  UnitType.AtomBomb, // 6
  UnitType.HydrogenBomb, // 7
  UnitType.TradeShip, // 8
  UnitType.MissileSilo, // 9
  UnitType.DefensePost, // 10
  UnitType.SAMLauncher, // 11
  UnitType.City, // 12
  UnitType.MIRV, // 13
  UnitType.MIRVWarhead, // 14
  UnitType.Train, // 15
  UnitType.Factory, // 16
  // Special naval units (fatia 6), appended so old packed ints keep meaning.
  UnitType.Submarine, // 17
  UnitType.Destroyer, // 18
  UnitType.AircraftCarrier, // 19
  UnitType.CarrierPlane, // 20
  UnitType.NavalMine, // 21
  // Land air force (2026-12-29), appended likewise.
  UnitType.Airfield, // 22
  UnitType.Fighter, // 23
  UnitType.Bomber, // 24
  UnitType.Drone, // 25
  UnitType.Satellite, // 26
] as const;

const UNIT_TYPE_TO_INT = new Map<UnitType, number>(
  PACKED_UNIT_TYPES.map((t, idx) => [t, idx + 1]),
);

export const unitTypeToInt = (type: UnitType): number => {
  const val = UNIT_TYPE_TO_INT.get(type);
  if (val === undefined) {
    throw new Error(`Unknown UnitType: ${type}`);
  }
  return val;
};

export const intToUnitType = (val: number): UnitType => {
  const type = PACKED_UNIT_TYPES[val - 1];
  if (!type) {
    throw new Error(`Unknown packed unit type int: ${val}`);
  }
  return type;
};

export const trainTypeToInt = (type: TrainType | undefined): number => {
  if (!type) return 0;
  switch (type) {
    case TrainType.Engine:
      return 1;
    case TrainType.TailEngine:
      return 2;
    case TrainType.Carriage:
      return 3;
    default:
      return 0;
  }
};

export const intToTrainType = (val: number): TrainType | undefined => {
  switch (val) {
    case 1:
      return TrainType.Engine;
    case 2:
      return TrainType.TailEngine;
    case 3:
      return TrainType.Carriage;
    default:
      return undefined;
  }
};

// Packed A: ownerID (12 bits), lastOwnerID (12 bits), unitType (5 bits)
export const packA = (
  ownerID: number,
  lastOwnerID: number | undefined,
  unitType: UnitType,
): number => {
  const oID = ownerID & 0xfff;
  const lID = lastOwnerID !== undefined ? lastOwnerID & 0xfff : 0xfff;
  const uType = unitTypeToInt(unitType) & 0x1f;
  return oID | (lID << 12) | (uType << 24);
};

export const unpackAOwnerID = (packed: number): number => packed & 0xfff;
export const unpackALastOwnerID = (packed: number): number | undefined => {
  const val = (packed >> 12) & 0xfff;
  return val === 0xfff ? undefined : val;
};
export const unpackAUnitType = (packed: number): UnitType =>
  intToUnitType((packed >> 24) & 0x1f);

// Packed B: level (8 bits), warshipState (2 bits), flags (many bits)
export const packB = (update: UnitUpdate): number => {
  let val = 0;
  val |= update.level & 0xff;

  if (update.isActive) val |= 1 << 8;
  if (update.reachedTarget) val |= 1 << 9;
  if (update.targetable) val |= 1 << 10;
  if (update.underConstruction) val |= 1 << 11;
  if (update.hasTrainStation) val |= 1 << 12;

  if (update.loaded !== undefined) {
    val |= (update.loaded ? 2 : 1) << 13;
  }

  val |= (trainTypeToInt(update.trainType) & 0x3) << 15;

  if (update.warshipState) {
    val |= 1 << 17;
    const s =
      update.warshipState.state === "patrolling"
        ? 0
        : update.warshipState.state === "retreating"
          ? 1
          : 2;
    val |= (s & 0x3) << 18;
    if (update.warshipState.isInCombat) val |= 1 << 20;
    val |= (update.warshipState.veterancy & 0x3f) << 21; // 6 bits for veterancy
  }

  if (update.transportShipState) {
    val |= 1 << 27;
    if (update.transportShipState.isRetreating) val |= 1 << 28;
  }

  if (update.nukeState) {
    val |= 1 << 29;
    if (update.nukeState.targetedBySam) val |= 1 << 30;
  }

  if (update.samUpgrade) {
    val |= 1 << 31; // Wait, bit 31 makes it negative when signed, that's fine for bitwise ops, we use >>> 0 in unpack to ensure unsigned if needed. Actually << 31 works.
  }

  return val;
};

// Readers for Packed B
export const unpackBLevel = (packed: number): number => packed & 0xff;
export const unpackBIsActive = (packed: number): boolean =>
  (packed & (1 << 8)) !== 0;
export const unpackBReachedTarget = (packed: number): boolean =>
  (packed & (1 << 9)) !== 0;
export const unpackBTargetable = (packed: number): boolean =>
  (packed & (1 << 10)) !== 0;
export const unpackBUnderConstruction = (packed: number): boolean =>
  (packed & (1 << 11)) !== 0;
export const unpackBHasTrainStation = (packed: number): boolean =>
  (packed & (1 << 12)) !== 0;
export const unpackBLoaded = (packed: number): boolean | undefined => {
  const v = (packed >> 13) & 0x3;
  if (v === 0) return undefined;
  return v === 2;
};
export const unpackBTrainType = (packed: number): TrainType | undefined =>
  intToTrainType((packed >> 15) & 0x3);

export const unpackBHasWarshipState = (packed: number): boolean =>
  (packed & (1 << 17)) !== 0;
export const unpackBWarshipStateState = (
  packed: number,
): "patrolling" | "retreating" | "docked" => {
  const v = (packed >> 18) & 0x3;
  return v === 0 ? "patrolling" : v === 1 ? "retreating" : "docked";
};
export const unpackBWarshipIsInCombat = (packed: number): boolean =>
  (packed & (1 << 20)) !== 0;
export const unpackBWarshipVeterancy = (packed: number): number =>
  (packed >> 21) & 0x3f;

export const unpackBHasTransportShipState = (packed: number): boolean =>
  (packed & (1 << 27)) !== 0;
export const unpackBTransportIsRetreating = (packed: number): boolean =>
  (packed & (1 << 28)) !== 0;

export const unpackBHasNukeState = (packed: number): boolean =>
  (packed & (1 << 29)) !== 0;
export const unpackBNukeTargetedBySam = (packed: number): boolean =>
  (packed & (1 << 30)) !== 0;

// Need to use unsigned right shift for bit 31 if interpreting as unsigned, or just check negative
export const unpackBHasSamUpgrade = (packed: number): boolean =>
  (packed & (1 << 31)) !== 0;

export class PackedUnitUpdateDecoder {
  constructor(
    private buffer: Float64Array,
    private offset: number,
  ) {}

  get id(): number {
    return this.buffer[this.offset + OFFSET_ID];
  }
  get pos(): number {
    return this.buffer[this.offset + OFFSET_POS];
  }
  get lastPos(): number {
    return this.buffer[this.offset + OFFSET_LAST_POS];
  }
  get troops(): number {
    return this.buffer[this.offset + OFFSET_TROOPS];
  }
  get health(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_HEALTH];
    return Number.isNaN(v) ? undefined : v;
  }
  get targetTile(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_TARGET_TILE];
    return Number.isNaN(v) ? undefined : v;
  }
  get targetUnitId(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_TARGET_UNIT_ID];
    return Number.isNaN(v) ? undefined : v;
  }
  get markedForDeletion(): number | false {
    const v = this.buffer[this.offset + OFFSET_MARKED_FOR_DELETION];
    return Number.isNaN(v) ? false : v;
  }

  get ownerID(): number {
    return unpackAOwnerID(this.buffer[this.offset + OFFSET_PACKED_A]);
  }
  get lastOwnerID(): number | undefined {
    return unpackALastOwnerID(this.buffer[this.offset + OFFSET_PACKED_A]);
  }
  get unitType(): UnitType {
    return unpackAUnitType(this.buffer[this.offset + OFFSET_PACKED_A]);
  }

  get level(): number {
    return this.buffer[this.offset + OFFSET_LEVEL];
  }
  get isActive(): boolean {
    return unpackBIsActive(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get reachedTarget(): boolean {
    return unpackBReachedTarget(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get targetable(): boolean {
    return unpackBTargetable(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get underConstruction(): boolean {
    return unpackBUnderConstruction(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get hasTrainStation(): boolean {
    return unpackBHasTrainStation(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get loaded(): boolean | undefined {
    return unpackBLoaded(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get trainType(): TrainType | undefined {
    return unpackBTrainType(this.buffer[this.offset + OFFSET_PACKED_B]);
  }

  // States
  get hasWarshipState(): boolean {
    return unpackBHasWarshipState(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get warshipStateState(): "patrolling" | "retreating" | "docked" {
    return unpackBWarshipStateState(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get warshipIsInCombat(): boolean {
    return unpackBWarshipIsInCombat(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get warshipVeterancy(): number {
    return unpackBWarshipVeterancy(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get warshipVeterancyProgress(): number {
    return this.buffer[this.offset + OFFSET_WARSHIP_VETERANCY_PROGRESS];
  }
  get warshipLastCombatTick(): number {
    return this.buffer[this.offset + OFFSET_WARSHIP_LAST_COMBAT_TICK];
  }
  get warshipPatrolTile(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_WARSHIP_PATROL_TILE];
    return Number.isNaN(v) ? undefined : v;
  }
  get warshipRetreatPort(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_WARSHIP_RETREAT_PORT];
    return Number.isNaN(v) ? undefined : v;
  }

  get hasTransportShipState(): boolean {
    return unpackBHasTransportShipState(
      this.buffer[this.offset + OFFSET_PACKED_B],
    );
  }
  get transportIsRetreating(): boolean {
    return unpackBTransportIsRetreating(
      this.buffer[this.offset + OFFSET_PACKED_B],
    );
  }
  get transportTroops(): number {
    return this.buffer[this.offset + OFFSET_TRANSPORT_TROOPS];
  }

  get hasNukeState(): boolean {
    return unpackBHasNukeState(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get nukeTargetedBySam(): boolean {
    return unpackBNukeTargetedBySam(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get nukeWaitTicks(): number {
    return this.buffer[this.offset + OFFSET_NUKE_WAIT_TICKS];
  }

  get hasSamUpgrade(): boolean {
    return unpackBHasSamUpgrade(this.buffer[this.offset + OFFSET_PACKED_B]);
  }
  get samUpgradeStartTick(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_SAM_UPGRADE_START_TICK];
    return Number.isNaN(v) ? undefined : v;
  }
  get samUpgradeDuration(): number {
    return this.buffer[this.offset + OFFSET_SAM_UPGRADE_DURATION];
  }
  get samUpgradeStartRange(): number {
    return this.buffer[this.offset + OFFSET_SAM_UPGRADE_START_RANGE];
  }
  get samUpgradeTargetLevel(): number {
    return this.buffer[this.offset + OFFSET_SAM_UPGRADE_TARGET_LEVEL];
  }

  get lastDeparture(): number | undefined {
    const v = this.buffer[this.offset + OFFSET_SILO_LAST_DEPARTURE];
    return Number.isNaN(v) ? undefined : v;
  }

  private optionalAt(offset: number): number | undefined {
    const v = this.buffer[this.offset + offset];
    return v === undefined || Number.isNaN(v) ? undefined : v;
  }

  get warshipOrderedMoveTile(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_ORDERED_MOVE_TILE);
  }
  get warshipOrderedTargetId(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_ORDERED_TARGET_ID);
  }
  get warshipWeaponReadyTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_WEAPON_READY_TICK);
  }
  get warshipPlaneState(): "outbound" | "returning" | "diverting" | undefined {
    switch (this.optionalAt(OFFSET_WARSHIP_PLANE_STATE)) {
      case 1:
        return "outbound";
      case 2:
        return "returning";
      case 3:
        return "diverting";
      default:
        return undefined;
    }
  }
  get warshipCarrierId(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_CARRIER_ID);
  }
  get warshipNavalLevel(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_NAVAL_LEVEL);
  }
  get warshipHomePortId(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_HOME_PORT_ID);
  }
  get warshipRevealedUntilTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_REVEALED_UNTIL_TICK);
  }
  get warshipAaAmmo(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AA_AMMO);
  }
  get warshipAaAmmoMax(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AA_AMMO_MAX);
  }
  get warshipAaNextReloadTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AA_NEXT_RELOAD_TICK);
  }
  get warshipMinePlantReadyTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_MINE_PLANT_READY_TICK);
  }
  get warshipMinePlantCost(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_MINE_PLANT_COST);
  }
  get warshipOrderedPlantTile(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_ORDERED_PLANT_TILE);
  }
  get warshipPlanesAirborne(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_PLANES_AIRBORNE);
  }
  get warshipMaxPlanes(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_MAX_PLANES);
  }
  get warshipNextPlaneReadyTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_NEXT_PLANE_READY_TICK);
  }
  get warshipTorpedoesPerSalvo(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_TORPEDOES_PER_SALVO);
  }
  get warshipNukeLaunchReadyTick(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_NUKE_LAUNCH_READY_TICK);
  }
  get warshipAirLevel(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AIR_LEVEL);
  }
  get warshipHomeAirfieldId(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_HOME_AIRFIELD_ID);
  }
  get warshipAircraftAssigned(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AIRCRAFT_ASSIGNED);
  }
  get warshipAircraftCapacity(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_AIRCRAFT_CAPACITY);
  }
  get warshipPlanesInWing(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_PLANES_IN_WING);
  }
  get warshipDefensiveLineAnchor(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_DEFENSIVE_LINE_ANCHOR);
  }
  get warshipEscortEnabled(): boolean | undefined {
    const v = this.optionalAt(OFFSET_WARSHIP_ESCORT_ENABLED);
    return v === undefined ? undefined : v !== 0;
  }
  get warshipOrderedAttackBlock(): number | undefined {
    return this.optionalAt(OFFSET_WARSHIP_ORDERED_ATTACK_BLOCK);
  }

  toUnitUpdate(): UnitUpdate {
    let warshipState;
    if (this.hasWarshipState) {
      warshipState = {
        state: this.warshipStateState,
        patrolTile: this.warshipPatrolTile,
        retreatPort: this.warshipRetreatPort,
        isInCombat: this.warshipIsInCombat,
        lastCombatTick: this.warshipLastCombatTick,
        veterancy: this.warshipVeterancy,
        veterancyProgress: this.warshipVeterancyProgress,
        orderedMoveTile: this.warshipOrderedMoveTile,
        orderedTargetId: this.warshipOrderedTargetId,
        weaponReadyTick: this.warshipWeaponReadyTick,
        planeState: this.warshipPlaneState,
        carrierId: this.warshipCarrierId,
        navalLevel: this.warshipNavalLevel,
        homePortId: this.warshipHomePortId,
        revealedUntilTick: this.warshipRevealedUntilTick,
        aaAmmo: this.warshipAaAmmo,
        aaAmmoMax: this.warshipAaAmmoMax,
        aaNextReloadTick: this.warshipAaNextReloadTick,
        minePlantReadyTick: this.warshipMinePlantReadyTick,
        minePlantCost: this.warshipMinePlantCost,
        orderedPlantTile: this.warshipOrderedPlantTile,
        planesAirborne: this.warshipPlanesAirborne,
        maxPlanes: this.warshipMaxPlanes,
        nextPlaneReadyTick: this.warshipNextPlaneReadyTick,
        torpedoesPerSalvo: this.warshipTorpedoesPerSalvo,
        nukeLaunchReadyTick: this.warshipNukeLaunchReadyTick,
        airLevel: this.warshipAirLevel,
        homeAirfieldId: this.warshipHomeAirfieldId,
        aircraftAssigned: this.warshipAircraftAssigned,
        aircraftCapacity: this.warshipAircraftCapacity,
        planesInWing: this.warshipPlanesInWing,
        defensiveLineAnchor: this.warshipDefensiveLineAnchor,
        escortEnabled: this.warshipEscortEnabled,
        orderedAttackBlock: this.warshipOrderedAttackBlock,
      };
    }

    let transportShipState;
    if (this.hasTransportShipState) {
      transportShipState = {
        isRetreating: this.transportIsRetreating,
        troops: this.transportTroops,
      };
    }

    let nukeState;
    if (this.hasNukeState) {
      nukeState = {
        targetedBySam: this.nukeTargetedBySam,
        waitTicks: this.nukeWaitTicks,
      };
    }

    let samUpgrade;
    if (this.hasSamUpgrade) {
      samUpgrade = {
        upgradeStartTick: this.samUpgradeStartTick,
        startRange: this.samUpgradeStartRange,
        targetLevel: this.samUpgradeTargetLevel,
        duration: this.samUpgradeDuration,
      };
    }

    return {
      type: GameUpdateType.Unit,
      unitType: this.unitType,
      troops: this.troops,
      id: this.id,
      ownerID: this.ownerID,
      lastOwnerID: this.lastOwnerID,
      pos: this.pos,
      lastPos: this.lastPos,
      isActive: this.isActive,
      reachedTarget: this.reachedTarget,
      warshipState,
      transportShipState,
      nukeState,
      targetable: this.targetable,
      markedForDeletion: this.markedForDeletion,
      targetUnitId: this.targetUnitId,
      targetTile: this.targetTile,
      health: this.health,
      underConstruction: this.underConstruction,
      level: this.level,
      hasTrainStation: this.hasTrainStation,
      trainType: this.trainType,
      loaded: this.loaded,
      samUpgrade,
      missileTimerQueue: [],
      lastDeparture: this.lastDeparture,
    };
  }
}

export function packUnitUpdates(units: UnitUpdate[]): {
  packedUnitUpdates: Float64Array;
  packedMissileTimers: Uint32Array;
} {
  const packedUnitUpdates = new Float64Array(units.length * UNIT_UPDATE_STRIDE);

  let totalMissileTimers = 0;
  for (let i = 0; i < units.length; i++) {
    if (units[i].missileTimerQueue && units[i].missileTimerQueue.length > 0) {
      totalMissileTimers += 2 + units[i].missileTimerQueue.length; // unitId + length + timers
    }
  }

  const packedMissileTimers = new Uint32Array(totalMissileTimers);
  let timerOffset = 0;

  for (let i = 0; i < units.length; i++) {
    const update = units[i];
    const offset = i * UNIT_UPDATE_STRIDE;

    packedUnitUpdates[offset + OFFSET_ID] = update.id;
    packedUnitUpdates[offset + OFFSET_POS] = update.pos;
    packedUnitUpdates[offset + OFFSET_LAST_POS] = update.lastPos;
    packedUnitUpdates[offset + OFFSET_TROOPS] = update.troops;
    packedUnitUpdates[offset + OFFSET_HEALTH] = update.health ?? NaN;
    packedUnitUpdates[offset + OFFSET_TARGET_TILE] = update.targetTile ?? NaN;
    packedUnitUpdates[offset + OFFSET_TARGET_UNIT_ID] =
      update.targetUnitId ?? NaN;
    packedUnitUpdates[offset + OFFSET_MARKED_FOR_DELETION] =
      update.markedForDeletion !== false ? update.markedForDeletion : NaN;

    if (update.warshipState) {
      const ws = update.warshipState;
      packedUnitUpdates[offset + OFFSET_WARSHIP_LAST_COMBAT_TICK] =
        ws.lastCombatTick;
      packedUnitUpdates[offset + OFFSET_WARSHIP_PATROL_TILE] =
        ws.patrolTile ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_RETREAT_PORT] =
        ws.retreatPort ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_VETERANCY_PROGRESS] =
        ws.veterancyProgress;
      packedUnitUpdates[offset + OFFSET_WARSHIP_ORDERED_MOVE_TILE] =
        ws.orderedMoveTile ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_ORDERED_TARGET_ID] =
        ws.orderedTargetId ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_WEAPON_READY_TICK] =
        ws.weaponReadyTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_PLANE_STATE] =
        ws.planeState === "outbound"
          ? 1
          : ws.planeState === "returning"
            ? 2
            : ws.planeState === "diverting"
              ? 3
              : NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_CARRIER_ID] =
        ws.carrierId ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_NAVAL_LEVEL] =
        ws.navalLevel ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_HOME_PORT_ID] =
        ws.homePortId ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_REVEALED_UNTIL_TICK] =
        ws.revealedUntilTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AA_AMMO] = ws.aaAmmo ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AA_AMMO_MAX] =
        ws.aaAmmoMax ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AA_NEXT_RELOAD_TICK] =
        ws.aaNextReloadTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_MINE_PLANT_READY_TICK] =
        ws.minePlantReadyTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_MINE_PLANT_COST] =
        ws.minePlantCost ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_ORDERED_PLANT_TILE] =
        ws.orderedPlantTile ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_PLANES_AIRBORNE] =
        ws.planesAirborne ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_MAX_PLANES] =
        ws.maxPlanes ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_NEXT_PLANE_READY_TICK] =
        ws.nextPlaneReadyTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_TORPEDOES_PER_SALVO] =
        ws.torpedoesPerSalvo ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_NUKE_LAUNCH_READY_TICK] =
        ws.nukeLaunchReadyTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AIR_LEVEL] = ws.airLevel ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_HOME_AIRFIELD_ID] =
        ws.homeAirfieldId ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AIRCRAFT_ASSIGNED] =
        ws.aircraftAssigned ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_AIRCRAFT_CAPACITY] =
        ws.aircraftCapacity ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_PLANES_IN_WING] =
        ws.planesInWing ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_DEFENSIVE_LINE_ANCHOR] =
        ws.defensiveLineAnchor ?? NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_ESCORT_ENABLED] =
        ws.escortEnabled === undefined ? NaN : ws.escortEnabled ? 1 : 0;
      packedUnitUpdates[offset + OFFSET_WARSHIP_ORDERED_ATTACK_BLOCK] =
        ws.orderedAttackBlock ?? NaN;
    } else {
      packedUnitUpdates[offset + OFFSET_WARSHIP_LAST_COMBAT_TICK] = 0;
      packedUnitUpdates[offset + OFFSET_WARSHIP_PATROL_TILE] = NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_RETREAT_PORT] = NaN;
      packedUnitUpdates[offset + OFFSET_WARSHIP_VETERANCY_PROGRESS] = 0;
      for (
        let extra = OFFSET_WARSHIP_ORDERED_MOVE_TILE;
        extra < UNIT_UPDATE_STRIDE;
        extra++
      ) {
        packedUnitUpdates[offset + extra] = NaN;
      }
    }

    if (update.samUpgrade) {
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_START_TICK] =
        update.samUpgrade.upgradeStartTick ?? NaN;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_DURATION] =
        update.samUpgrade.duration ?? NaN;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_START_RANGE] =
        update.samUpgrade.startRange ?? NaN;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_TARGET_LEVEL] =
        update.samUpgrade.targetLevel ?? NaN;
    } else {
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_START_TICK] = 0;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_DURATION] = 0;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_START_RANGE] = 0;
      packedUnitUpdates[offset + OFFSET_SAM_UPGRADE_TARGET_LEVEL] = 0;
    }

    packedUnitUpdates[offset + OFFSET_TRANSPORT_TROOPS] =
      update.transportShipState ? update.transportShipState.troops : 0;
    packedUnitUpdates[offset + OFFSET_NUKE_WAIT_TICKS] = update.nukeState
      ? update.nukeState.waitTicks
      : 0;

    packedUnitUpdates[offset + OFFSET_PACKED_A] = packA(
      update.ownerID,
      update.lastOwnerID,
      update.unitType,
    );
    packedUnitUpdates[offset + OFFSET_PACKED_B] = packB(update);
    packedUnitUpdates[offset + OFFSET_LEVEL] = update.level;
    packedUnitUpdates[offset + OFFSET_SILO_LAST_DEPARTURE] =
      update.lastDeparture ?? NaN;

    if (update.missileTimerQueue && update.missileTimerQueue.length > 0) {
      packedMissileTimers[timerOffset++] = update.id;
      packedMissileTimers[timerOffset++] = update.missileTimerQueue.length;
      for (let j = 0; j < update.missileTimerQueue.length; j++) {
        packedMissileTimers[timerOffset++] = update.missileTimerQueue[j];
      }
    }
  }

  return { packedUnitUpdates, packedMissileTimers };
}

export function unpackUnitUpdates(
  packedUnitUpdates?: Float64Array,
  packedMissileTimers?: Uint32Array,
): UnitUpdate[] {
  if (!packedUnitUpdates || packedUnitUpdates.length === 0) return [];
  const timersMap = new Map<number, number[]>();
  if (packedMissileTimers) {
    let i = 0;
    while (i < packedMissileTimers.length) {
      const id = packedMissileTimers[i++];
      const len = packedMissileTimers[i++];
      const q: number[] = [];
      for (let j = 0; j < len; j++) q.push(packedMissileTimers[i++]);
      timersMap.set(id, q);
    }
  }

  const result: UnitUpdate[] = [];
  for (
    let offset = 0;
    offset < packedUnitUpdates.length;
    offset += UNIT_UPDATE_STRIDE
  ) {
    const decoder = new PackedUnitUpdateDecoder(packedUnitUpdates, offset);
    const update = decoder.toUnitUpdate() as UnitUpdate;
    update.missileTimerQueue = timersMap.get(update.id) ?? [];
    result.push(update);
  }
  return result;
}
