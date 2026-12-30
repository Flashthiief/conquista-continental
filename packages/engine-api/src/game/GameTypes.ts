import { AllPlayersStats, ClientID } from "../Schemas";

import { TileRef } from "./GameMap";
import { GameUpdate, GameUpdateType } from "./GameUpdates";
import { GameMapType, maps, type MapInfo } from "./Maps.gen";

function isEnumValue<T extends Record<string, string | number>>(
  enumObj: T,
  value: unknown,
): value is T[keyof T] {
  return Object.values(enumObj).includes(value as T[keyof T]);
}

export type PlayerID = string;

export type Tick = number;

export type Gold = bigint;

export type WarshipState = {
  state: "patrolling" | "retreating" | "docked";
  patrolTile?: TileRef;
  retreatPort?: TileRef;
  isInCombat?: boolean;
  lastCombatTick: number;
  // Veterancy level (0–max) plus a shared integer progress meter fed by
  // transport kills and trade captures (see UnitImpl.addVeterancyProgress).
  veterancy: number;
  veterancyProgress: number;
  // Player orders for special naval units (sub/destroyer/carrier):
  // sail directly to orderedMoveTile, or hunt orderedTargetId.
  orderedMoveTile?: TileRef;
  orderedTargetId?: number;
  // Why an ordered attack is not firing yet (rodada 29/12n):
  // OrderedAttackBlock code set by the engine each tick the order
  // stands (pursuing out of range / waiting out the war warning /
  // birth shield / treaty just broken / invalid target), cleared
  // when the weapon fires or the order ends. The command bar
  // shows it in PT-BR/EN: without it, a destroyer/submarine
  // shadowing its target through the 60s declaration window read
  // as "clica atacar e nao obedece" (feedback 2026-12-29).
  orderedAttackBlock?: number;
  // Tick the main weapon is ready again (cooldown display).
  weaponReadyTick?: number;
  // Carrier plane sortie state (CarrierPlane units only): outbound to
  // the target, returning to its carrier, or diverting to a friendly
  // port because the carrier is gone. Mirrored into `state` above
  // (patrolling = outbound, retreating = returning/diverting) and
  // `patrolTile` (current destination) so the packed unit updates the
  // client already receives carry it without a format change.
  planeState?: "outbound" | "returning" | "diverting";
  // Unit id of the carrier this plane launched from.
  carrierId?: number;
  // --- Naval level + special-weapon state (rodada 28/12) ---
  // Naval level = home-port level (warship/submarine/destroyer/
  // carrier/mine/plane). Mirrored into UnitUpdate.level for these
  // types; the exact home-port/frozen/rebase rule is documented in
  // packages/engine/src/game/NavalLevel.ts.
  navalLevel?: number;
  // Unit id of the port this ship was built at (its home port).
  homePortId?: number;
  // Stealth units (submarine/mine): visible to enemies until this
  // tick after attacking; after it, hidden again unless an enemy
  // destroyer's sonar covers the unit. Owner/allies always see it.
  revealedUntilTick?: number;
  // Destroyer AA magazine: shells left / capacity at its naval
  // level / tick the next shell finishes reloading (undefined when
  // full). AA fires only at carrier planes, never at MIRV/nukes.
  aaAmmo?: number;
  aaAmmoMax?: number;
  aaNextReloadTick?: number;
  // Destroyer mine planting: tick it may plant again, current gold
  // cost of its next mine, and the water tile it was ordered to
  // plant at (it sails there, then plants within plant range).
  minePlantReadyTick?: number;
  minePlantCost?: number;
  orderedPlantTile?: TileRef;
  // Destroyer atomic launch (rodada 29/12): tick this destroyer may
  // launch another atom bomb. Engine-enforced and snapshotted with
  // the unit, like minePlantReadyTick, and packed for the client
  // button. See DestroyerNukeExecution.
  nukeLaunchReadyTick?: number;
  // Planted mine (rodada 29/12d): tick from which a destroyer may
  // sweep this mine. For navalMineSettleTicks after planting the
  // mine is already armed (it detonates) but still settling on its
  // mooring, so sonar cannot clear it yet — planting into disputed
  // water is not instantly erased by the destroyers already there.
  // Undefined = sweepable now (scenario/adopted/pre-round mines).
  mineSweepableTick?: number;
  // Carrier air wing: planes airborne now / max at its naval level
  // / tick the next plane slot is ready (launch interval or rearm).
  planesAirborne?: number;
  maxPlanes?: number;
  // Carrier only (Matheus 2026-12-29, finite wing): planes the
  // carrier actually OWNS now (ready + airborne + rearming/
  // building). A destroyed plane does NOT regenerate: this count
  // drops and only a paid replacement (build_carrier_plane) or a
  // diverted plane landing from another carrier raises it again.
  // Display "Aviões: planesInWing/maxPlanes".
  planesInWing?: number;
  nextPlaneReadyTick?: number;
  // Submarine: torpedoes in its next salvo at its naval level.
  torpedoesPerSalvo?: number;
  // Carrier only: rearm-ready tick of each landed/lost plane slot
  // still rearming. Engine bookkeeping; not packed for the client
  // (nextPlaneReadyTick/planesAirborne/maxPlanes are the display).
  planeRearmReadyTicks?: number[];
  // --- Land air force (2026-12-29) ---
  // Fighter/Bomber: level = home airfield's level (same frozen/
  // rebase spirit as naval level; see execution/AirForceExecution).
  airLevel?: number;
  // Unit id of the airfield this aircraft is based at.
  homeAirfieldId?: number;
  // Airfield only: aircraft based here now / capacity at its level
  // (min(level, 3), mirroring the carrier air wing).
  aircraftAssigned?: number;
  aircraftCapacity?: number;
  // Destroyer defensive line (Matheus 2026-12-29): anchor station
  // of the AA/sonar screen; undefined = not in line mode. Any
  // move/attack order clears it.
  defensiveLineAnchor?: TileRef;
  // Bomber escort toggle (Matheus 2026-12-29): undefined/true = a
  // free fighter launches with the sortie; false = flies alone.
  escortEnabled?: boolean;
  // Fighter only: bomber this fighter is escorting right now.
  escortBomberId?: number;
  // Fighter only: last ship that shot it (revide rule) + tick.
  lastAttackerUnitId?: number;
  lastAttackerTick?: number;
  // --- Ship repair (pack 30/12, itens 3/4) ---
  // Port this ship is sailing to / docked at for repair (own port
  // free, ally port paid per HP to its owner). Undefined = not in
  // the repair cycle. state "retreating" = sailing there (or
  // waiting off a full/blocked port), "docked" = stopped at the
  // port, healing slowly only out of combat with no pursuer.
  repairPortId?: number;
  // Formation station to return to after a full repair: the patrol
  // tile the ship left, and its defensive-line anchor if it had
  // one (a ship under 30% HP leaves the line, repairs, returns).
  repairReturnTile?: TileRef;
  repairReturnAnchor?: TileRef;
  // --- Bomber front suppression (pack 30/12, item 10) ---
  // Ordered front-strike tile (land advance to suppress) and the
  // suppression zone this bomber's last front strike created:
  // land attacks advancing through it are slowed/suppressed until
  // suppressionUntilTick; zones from several bombers stack.
  orderedStrikeTile?: TileRef;
  suppressionTile?: TileRef;
  suppressionUntilTick?: number;
};

/** orderedAttackBlock codes (WarshipState, rodada 29/12n). */
export const OrderedAttackBlock = {
  /** Out of weapon range: sailing to close (1.5x pursuit). */
  Pursuing: 1,
  /** Peace: war declared, waiting out the 60s warning window. */
  WaitingWar: 2,
  /** Target under the birth shield: cannot be attacked yet. */
  BirthShield: 3,
  /** Treaty just broken by this order: warning window applies. */
  TreatyBroken: 4,
  /** Target invalid/friendly for this unit: order refused. */
  InvalidTarget: 5,
} as const;

/**
 * Destroyer atomic launch (rodada 29/12, pedido do Matheus:
 * "destroyers podem lancar bombas atomicas porem com raio
 * limitado"). Shared engine/client constants — they live here, not
 * in Config.ts, because that file was owned by another front this
 * round; integration may move them into Config as
 * destroyerNukeRange()/destroyerNukeCooldownTicks() later.
 *
 * Range 200 tiles: a silo launches globally, so 200 is a hard
 * tactical leash — the destroyer must sail into the theatre. It
 * sits above the land bomber radius (175, rodada 29/12n), below
 * the carrier plane strike radius (220), and above
 * the SAM launcher's maximum range (150), so a destroyer can loose
 * from outside a maxed SAM umbrella's edge, but the bomb itself
 * still flies through that umbrella and stays SAM-interceptable
 * (and, per the parallel AA rule, destroyer-AA-interceptable).
 *
 * Cost: twice the silo atom bomb (750k -> 1.5M). The premium pays
 * for needing no silo (1M + cooldown queue) and for a mobile
 * launch platform; the engine derives it as 2x the AtomBomb unit
 * cost so gold multipliers/cheats keep applying, and this constant
 * is the nominal price the client button shows.
 *
 * Cooldown (rodada 29/12d, feedback do Matheus jogando: 4 min was
 * far too long): 60s at naval level 1, shrinking as the home port
 * levels up — 60/50/40/30/20s for levels 1/2/3/4/5+, the same
 * home-port level that scales AA/salvo/planes. The 1.5M gold cost
 * per launch is what stops a flotilla carpet-nuking a coast; the
 * cooldown only paces a single hull.
 */
/** Replacement carrier plane (Matheus 2026-12-29): the wing is
 *  finite, a lost plane is rebuilt paying this, never respawned
 *  free. Under a fighter (600k), like a real carrier jet vs a
 *  land fighter, and far under the 10M hull it flies from. */
export const CARRIER_PLANE_COST = 500_000;
/**
 * Airfield upgrade cost by CURRENT level (Matheus 2026-12-29):
 * building one is comparatively cheap (200k), levelling it gets
 * dearer every level — L1->2 400k, L2->3 800k, L3->4 1.6M,
 * L4->5 3.2M, capped 6.4M. Capacity/damage ride on this level,
 * so a maxed base is a real investment, not a formality.
 */
export function airfieldUpgradeCost(currentLevel: number): bigint {
  const level = Math.max(1, Math.floor(currentLevel) || 1);
  return BigInt(Math.min(6_400_000, 200_000 * 2 ** level));
}
/** Ticks a paid replacement takes to be ready on deck (30s). */
export const CARRIER_PLANE_BUILD_TICKS = 300;
export const DESTROYER_NUKE_RANGE = 200;
export const DESTROYER_NUKE_COST = 1_500_000;
export const DESTROYER_NUKE_COST_MULTIPLIER = 2;
/** Level-1 cooldown; higher naval levels reload faster (below). */
export const DESTROYER_NUKE_COOLDOWN_TICKS = 60 * 10; // 60s
/** Ticks between atom-bomb launches for a destroyer at this naval
 *  level (= home-port level): 60/50/40/30/20s, capped at level 5. */
export function destroyerNukeCooldownTicks(navalLevel: number): Tick {
  const level = Math.min(5, Math.max(1, Math.floor(navalLevel) || 1));
  return (70 - 10 * level) * 10;
}

export type TransportShipState = {
  isRetreating: boolean;
  troops: number;
};

export type NukeState = {
  trajectory?: TileRef[];
  trajectoryIndex?: number;
  targetedBySam: boolean;
  waitTicks: number;
};

export type SamLauncherState = {
  upgradeStartTick?: number;
  startRange: number;
  targetLevel: number;
  duration: number;
};

export const AllPlayers = "AllPlayers" as const;

// export type GameUpdates = Record<GameUpdateType, GameUpdate[]>;
// Create a type that maps GameUpdateType to its corresponding update type
type UpdateTypeMap<T extends GameUpdateType> = Extract<GameUpdate, { type: T }>;

// Then use it to create the record type
export type GameUpdates = {
  [K in GameUpdateType]: UpdateTypeMap<K>[];
};

export interface MapPos {
  x: number;
  y: number;
}

export enum Difficulty {
  Easy = "Easy",
  Medium = "Medium",
  Hard = "Hard",
  Impossible = "Impossible",
}

export const isDifficulty = (value: unknown): value is Difficulty =>
  isEnumValue(Difficulty, value);

export type Team = string;

export interface SpawnArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type TeamGameSpawnAreas = Record<string, SpawnArea[]>;

export const Duos = "Duos" as const;

export const Trios = "Trios" as const;

export const Quads = "Quads" as const;

export const HumansVsNations = "Humans Vs Nations" as const;

export const ColoredTeams: Record<string, Team> = {
  Red: "Red",
  Blue: "Blue",
  Teal: "Teal",
  Purple: "Purple",
  Yellow: "Yellow",
  Orange: "Orange",
  Green: "Green",
  Bot: "Bot",
  Humans: "Humans",
  Nations: "Nations",
} as const;

// GameMapType and the maps list are generated from
// map-generator/assets/maps/<map>/info.json by the map-generator
// (`npm run gen-maps`).
export {
  GameMapType,
  mapCategoryOrder,
  maps,
  type CustomTribe,
  type GameMapName,
  type MapCategory,
  type MapInfo,
  type SpecialModifierKey,
} from "./Maps.gen";

/**
 * The map of a game whose map files came with its start (a scenario's own
 * terrain) rather than from resources/maps. It is not a stock map: it is not
 * in `GameMapType` or `maps`, so nothing lists, picks or fetches it, and the
 * engine accepts any files for it. A snapshot still refuses to restore onto
 * files other than the ones it was taken on.
 */
export const CustomGameMap = "Custom" as const;

/** A game's map: a stock map, or `CustomGameMap`. */
export type GameMapId = GameMapType | typeof CustomGameMap;

/**
 * The maps players can pick or be dealt: everything but `hidden` ones (the
 * tutorial map), which only code that names them starts.
 */
export const listedMaps: readonly MapInfo[] = maps.filter((m) => !m.hidden);

export enum GameType {
  Singleplayer = "Singleplayer",
  Public = "Public",
  Private = "Private",
}

export const isGameType = (value: unknown): value is GameType =>
  isEnumValue(GameType, value);

export enum GameMode {
  FFA = "Free For All",
  Team = "Team",
}

export enum RankedType {
  OneVOne = "1v1",
  TwoVTwo = "2v2",
  FreeForAll = "ffa",
  ClanWars = "clanwars",
}

export const isGameMode = (value: unknown): value is GameMode =>
  isEnumValue(GameMode, value);

export enum GameMapSize {
  Compact = "Compact",
  Normal = "Normal",
}

export interface PublicGameModifiers {
  isCompact?: boolean;
  isRandomSpawn?: boolean;
  isCrowded?: boolean;
  isHardNations?: boolean;
  startingGold?: number;
  goldMultiplier?: number;
  isAlliancesDisabled?: boolean;
  isPortsDisabled?: boolean;
  isNukesDisabled?: boolean;
  isSAMsDisabled?: boolean;
  isPeaceTime?: boolean;
  isWaterNukes?: boolean;
  isDoomsdayClock?: boolean;
}

// Largest bulk-purchase amount an intent may carry (mirrored by the intent
// schemas' max). Also the length of BuildableUnit.upgradeCosts.
export const MAX_UPGRADE_AMOUNT = 50;

export interface UnitInfo {
  maxHealth?: number;
  damage?: number;
  constructionDuration?: number;
  upgradable?: boolean;
}

function unitTypeGroup<T extends readonly UnitType[]>(types: T) {
  return {
    types,
    has(type: UnitType): type is T[number] {
      return (types as readonly UnitType[]).includes(type);
    },
  };
}

export enum UnitType {
  TransportShip = "Transport",
  Warship = "Warship",
  Shell = "Shell",
  SAMMissile = "SAMMissile",
  Port = "Port",
  AtomBomb = "Atom Bomb",
  HydrogenBomb = "Hydrogen Bomb",
  TradeShip = "Trade Ship",
  MissileSilo = "Missile Silo",
  DefensePost = "Defense Post",
  SAMLauncher = "SAM Launcher",
  City = "City",
  MIRV = "MIRV",
  MIRVWarhead = "MIRV Warhead",
  Train = "Train",
  Factory = "Factory",
  // Special naval units (fatia 6): stealth submarine, sonar destroyer,
  // aircraft carrier + its plane, and the naval mine.
  Submarine = "Submarine",
  Destroyer = "Destroyer",
  AircraftCarrier = "Aircraft Carrier",
  CarrierPlane = "Carrier Plane",
  NavalMine = "Naval Mine",
  // Land air force (2026-12-29): airfield structure + its aircraft.
  Airfield = "Airfield",
  Fighter = "Fighter",
  Bomber = "Bomber",
  // Recon (fatia FOG/DRONE/SATÉLITE): camouflaged surveillance
  // drone (airfield-built, live vision, SAM/AA counters) and the
  // unkillable satellite (silo-launched, slow sweep, delayed
  // picture). Rules/radii in engine-lib Recon.ts.
  Drone = "Drone",
  Satellite = "Satellite",
}

export enum TrainType {
  Engine = "Engine",
  TailEngine = "TailEngine",
  Carriage = "Carriage",
}

export const Nukes = unitTypeGroup([
  UnitType.AtomBomb,
  UnitType.HydrogenBomb,
  UnitType.MIRVWarhead,
  UnitType.MIRV,
] as const);

export const BuildableAttacks = unitTypeGroup([
  UnitType.AtomBomb,
  UnitType.HydrogenBomb,
  UnitType.MIRV,
  UnitType.Warship,
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
  // NavalMine is NOT buildable at a port (rodada 28/12): only a
  // destroyer plants mines, via the plant_mine intent/order.
  // Land aircraft are built at an airfield with a free slot.
  UnitType.Fighter,
  UnitType.Bomber,
  // Recon: drone built at an airfield (slot + air level), satellite
  // launched from a missile silo (level = silo level).
  UnitType.Drone,
  UnitType.Satellite,
] as const);

/** Aircraft that fly sorties from a base (carrier or airfield). */
export const Aircraft = unitTypeGroup([
  UnitType.CarrierPlane,
  UnitType.Fighter,
  UnitType.Bomber,
  // A drone is a plane for counters: enemy fighters intercept it
  // and ship AA engages it. The satellite is deliberately NOT an
  // aircraft — nobody shoots it down.
  UnitType.Drone,
] as const);

/** Docked aircraft (Matheus 2026-12-29): parked at its base, it
 * renders no sprite and is not a direct target — kill the base to
 * kill the planes allocated there. Airborne it is normal. */
export function isDockedAircraft(
  type: UnitType,
  state: WarshipState | undefined,
): boolean {
  return Aircraft.has(type) && state?.state === "docked";
}

/** Land-based aircraft whose level is their home airfield's level. */
export const AirLevelAircraft = unitTypeGroup([
  UnitType.Fighter,
  UnitType.Bomber,
  // Drone: based at an airfield, takes a slot, level = airfield's.
  UnitType.Drone,
] as const);

/** Ships whose level is their home port's level (see NavalLevel). */
export const NavalLevelShips = unitTypeGroup([
  UnitType.Warship,
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
  UnitType.CarrierPlane,
  UnitType.NavalMine,
] as const);

/** Ships that patrol around a tile and can be re-tasked like a warship. */
export const PatrolShips = unitTypeGroup([
  UnitType.Warship,
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
] as const);

/**
 * Units the player can select and order (move/patrol/attack) with the
 * special command bar: special ships + land aircraft.
 */
export const CommandableUnits = unitTypeGroup([
  UnitType.Submarine,
  UnitType.Destroyer,
  UnitType.AircraftCarrier,
  UnitType.Fighter,
  UnitType.Bomber,
  // Drone: selectable, move order re-tasks its patrol centre. The
  // satellite is not commandable once launched (orbit is fixed).
  UnitType.Drone,
] as const);

/** Hidden from enemies without a friendly destroyer's sonar nearby. */
export const StealthUnits = unitTypeGroup([
  UnitType.Submarine,
  UnitType.NavalMine,
] as const);

export const Structures = unitTypeGroup([
  UnitType.City,
  UnitType.DefensePost,
  UnitType.SAMLauncher,
  UnitType.MissileSilo,
  UnitType.Port,
  UnitType.Factory,
  UnitType.Airfield,
] as const);

export const BuildMenus = unitTypeGroup([
  ...Structures.types,
  ...BuildableAttacks.types,
] as const);

export const PlayerBuildable = unitTypeGroup([
  ...BuildMenus.types,
  UnitType.TransportShip,
] as const);

export type PlayerBuildableUnitType = (typeof PlayerBuildable.types)[number];

export enum Relation {
  Hostile = 0,
  Distrustful = 1,
  Neutral = 2,
  Friendly = 3,
}

export class Nation {
  constructor(
    public readonly spawnCell: Cell | undefined,
    public readonly playerInfo: PlayerInfo,
  ) {}
}

export class Cell {
  public index: number;

  private strRepr: string;

  constructor(
    public readonly x: number,
    public readonly y: number,
  ) {
    this.strRepr = `Cell[${this.x},${this.y}]`;
  }

  pos(): MapPos {
    return {
      x: this.x,
      y: this.y,
    };
  }

  toString(): string {
    return this.strRepr;
  }
}

export enum TerrainType {
  Plains,
  Highland,
  Mountain,
  Ocean,
  Impassable,
}

export enum PlayerType {
  Bot = "BOT",
  Human = "HUMAN",
  Nation = "NATION",
}

export class PlayerInfo {
  public readonly displayName: string;

  constructor(
    public readonly name: string,
    public readonly playerType: PlayerType,
    // null if tribe.
    public readonly clientID: ClientID | null,
    // TODO: make player id the small id
    public readonly id: PlayerID,
    public readonly isLobbyCreator: boolean = false,
    public readonly clanTag: string | null = null,
    public readonly friends: ClientID[] = [],
    // Server-pinned team slot (index into the game's team list) for
    // matchmade team games; null = assign normally.
    public readonly teamIndex: number | null = null,
    // Manifest flag code (e.g. "in", "pk") for PlayerType.Nation players.
    // Carried from the map manifest through to the client so it can render
    // the correct flag even when multiple nations on a map share a display
    // name (e.g. India's and Pakistan's "Punjab").
    public readonly nationFlag: string | null = null,
  ) {
    this.displayName = formatPlayerDisplayName(this.name, this.clanTag);
  }
}

export interface TerraNullius {
  isPlayer(): false;
  id(): null;
  clientID(): ClientID;
  smallID(): number;
}

export interface PlayerActions {
  canAttack: boolean;
  buildableUnits: BuildableUnit[];
  canSendEmojiAllPlayers: boolean;
  canEmbargoAll?: boolean;
  interaction?: PlayerInteraction;
}

export interface BuildableUnit {
  canBuild: TileRef | false;
  // unit id of the existing unit that can be upgraded, or false if it cannot be upgraded.
  canUpgrade: number | false;
  type: PlayerBuildableUnitType;
  cost: Gold;
  // Cumulative cost of upgrading 1..MAX_UPGRADE_AMOUNT times (upgrade costs
  // escalate per level, so a bulk total is NOT cost * amount). Only set when
  // canUpgrade is not false.
  upgradeCosts?: Gold[];
  overlappingRailroads: TileRef[];
  ghostRailPaths: TileRef[][];
}

// Total price of buying `amount` of a buildable in one intent. Upgrades use
// the escalating totals from core; flat-cost units (nukes) scale linearly.
export function bulkCost(bu: BuildableUnit, amount: number): Gold {
  return bu.upgradeCosts?.[amount - 1] ?? bu.cost * BigInt(amount);
}

// Largest amount (up to MAX_UPGRADE_AMOUNT) whose bulk total fits in `gold`.
// 0 when not even a single purchase is affordable.
export function maxBulkAmount(bu: BuildableUnit, gold: Gold): number {
  let max = 0;
  for (let n = 1; n <= MAX_UPGRADE_AMOUNT; n++) {
    // Never price upgrades past the shipped totals — beyond the array,
    // bulkCost would silently fall back to linear pricing.
    if (bu.upgradeCosts !== undefined && n > bu.upgradeCosts.length) {
      break;
    }
    if (bulkCost(bu, n) > gold) {
      break;
    }
    max = n;
  }
  return max;
}

// Fixed mid-ladder steps for the bulk menus. Bombs come in smaller batches
// than structure upgrades — x2 is the standard play against a single SAM.
export const NUKE_BULK_STEPS: readonly number[] = [2, 5];

export const STRUCTURE_BULK_STEPS: readonly number[] = [5, 10];

export interface PlayerProfile {
  relations: Record<number, Relation>;
  alliances: number[];
}

export interface PlayerBorderTiles {
  borderTiles: ReadonlySet<TileRef>;
}

/**
 * The humans' stats as they stand right now, for the client's provisional XP
 * figure (src/client/ProvisionalXp.ts): the player's own XP is scored from
 * the same per-player stats the end-of-game record carries, and in FFA from
 * who went out before them. Built by the engine's humanStatsSnapshot().
 */
export interface HumanStatsSnapshot extends HumanDisconnects {
  // Every human's stats, keyed by clientID: the object the archived record
  // carries per player (players who never spawned have none).
  stats: AllPlayersStats;
}

/**
 * Just the snapshot's tick and who is disconnected, without the stats: what
 * the client needs at the end of the game, where it has the stats from the
 * Win update already. Built by the engine's humanDisconnects().
 */
export interface HumanDisconnects {
  // The tick the snapshot was taken at.
  tick: number;
  // Humans whose connection is currently marked lost: clientID -> the tick
  // it was. The API reads a player who never came back as having left then.
  disconnectedAt: Record<ClientID, number>;
}

export interface AllianceInfo {
  expiresAt: Tick;
  inExtensionWindow: boolean;
  myPlayerAgreedToExtend: boolean;
  otherAgreedToExtend: boolean;
  canExtend: boolean;
}

export interface PlayerInteraction {
  sharedBorder: boolean;
  canSendEmoji: boolean;
  canSendAllianceRequest: boolean;
  canBreakAlliance: boolean;
  canTarget: boolean;
  canDonateGold: boolean;
  canDonateTroops: boolean;
  canEmbargo: boolean;
  allianceInfo?: AllianceInfo;
}

export interface EmojiMessage {
  message: string;
  senderID: number;
  recipientID: number | typeof AllPlayers;
  createdAt: Tick;
}

export enum MessageType {
  ATTACK_FAILED,
  ATTACK_CANCELLED,
  ATTACK_REQUEST,
  CONQUERED_PLAYER,
  MIRV_INBOUND,
  NUKE_INBOUND,
  NUKE_DETONATED,
  HYDROGEN_BOMB_INBOUND,
  NAVAL_INVASION_INBOUND,
  SAM_MISS,
  SAM_HIT,
  CAPTURED_ENEMY_UNIT,
  UNIT_DESTROYED,
  ALLIANCE_ACCEPTED,
  ALLIANCE_REJECTED,
  ALLIANCE_REQUEST,
  ALLIANCE_BROKEN,
  ALLIANCE_EXPIRED,
  DONATION_SENT,
  DONATION_RECEIVED,
  CHAT,
  RENEW_ALLIANCE,
  WAR_DECLARED,
  ATTACK_BLOCKED,
  PEACE,
  TREATY,
  GENERAL_LEVEL_UP,
  ULTIMATUM,
  EMBARGO,
}

// Message categories used for filtering events in the EventsDisplay
export enum MessageCategory {
  ATTACK = "ATTACK",
  NUKE = "NUKE",
  ALLIANCE = "ALLIANCE",
  TRADE = "TRADE",
  CHAT = "CHAT",
}

// Ensures that all message types are included in a category
export const MESSAGE_TYPE_CATEGORIES: Record<MessageType, MessageCategory> = {
  [MessageType.ATTACK_FAILED]: MessageCategory.ATTACK,
  [MessageType.ATTACK_CANCELLED]: MessageCategory.ATTACK,
  [MessageType.ATTACK_REQUEST]: MessageCategory.ATTACK,
  [MessageType.CONQUERED_PLAYER]: MessageCategory.ATTACK,
  [MessageType.MIRV_INBOUND]: MessageCategory.NUKE,
  [MessageType.NUKE_INBOUND]: MessageCategory.NUKE,
  [MessageType.NUKE_DETONATED]: MessageCategory.NUKE,
  [MessageType.HYDROGEN_BOMB_INBOUND]: MessageCategory.NUKE,
  [MessageType.NAVAL_INVASION_INBOUND]: MessageCategory.ATTACK,
  [MessageType.SAM_MISS]: MessageCategory.ATTACK,
  [MessageType.SAM_HIT]: MessageCategory.ATTACK,
  [MessageType.CAPTURED_ENEMY_UNIT]: MessageCategory.ATTACK,
  [MessageType.UNIT_DESTROYED]: MessageCategory.ATTACK,
  [MessageType.ALLIANCE_ACCEPTED]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_REJECTED]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_REQUEST]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_BROKEN]: MessageCategory.ALLIANCE,
  [MessageType.ALLIANCE_EXPIRED]: MessageCategory.ALLIANCE,
  [MessageType.RENEW_ALLIANCE]: MessageCategory.ALLIANCE,
  [MessageType.DONATION_SENT]: MessageCategory.TRADE,
  [MessageType.DONATION_RECEIVED]: MessageCategory.TRADE,
  [MessageType.CHAT]: MessageCategory.CHAT,
  [MessageType.WAR_DECLARED]: MessageCategory.ATTACK,
  [MessageType.ATTACK_BLOCKED]: MessageCategory.ATTACK,
  [MessageType.PEACE]: MessageCategory.ALLIANCE,
  [MessageType.TREATY]: MessageCategory.ALLIANCE,
  [MessageType.GENERAL_LEVEL_UP]: MessageCategory.ALLIANCE,
  [MessageType.ULTIMATUM]: MessageCategory.ATTACK,
  [MessageType.EMBARGO]: MessageCategory.TRADE,
} as const;

/**
 * Get the category of a message type
 */
export function getMessageCategory(messageType: MessageType): MessageCategory {
  return MESSAGE_TYPE_CATEGORIES[messageType];
}

export interface NameViewData {
  x: number;
  y: number;
  size: number;
}

export function formatPlayerDisplayName(
  username: string,
  clanTag?: string | null,
): string {
  return clanTag ? `[${clanTag}] ${username}` : username;
}
