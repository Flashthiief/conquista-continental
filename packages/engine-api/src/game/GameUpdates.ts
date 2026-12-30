import { AllPlayersStats, ClientID, Winner } from "../Schemas";
import { TileRef } from "./GameMap";
import {
  EmojiMessage,
  GameUpdates,
  Gold,
  MessageType,
  NameViewData,
  NukeState,
  PlayerID,
  PlayerType,
  SamLauncherState,
  Team,
  Tick,
  TrainType,
  TransportShipState,
  UnitType,
  WarshipState,
} from "./GameTypes";

export interface GameUpdateViewData {
  tick: number;
  updates: GameUpdates;
  /**
   * Packed tile updates as `[tileRef, state]` uint32 pairs.
   *
   * `tileRef` is a `TileRef` (fits in uint32), and `state` is the packed per-tile
   * state (`uint16`) stored in a `uint32` lane.
   */
  packedTileUpdates: Uint32Array;
  /**
   * Optional packed motion plan records.
   *
   * When present, this buffer is expected to be transferred worker -> main
   * (similar to `packedTileUpdates`) to avoid structured-clone copies.
   */
  packedMotionPlans?: Uint32Array;
  /**
   * Packed unit updates (UNIT_UPDATE_STRIDE floats per unit, see PackedUnitUpdates).
   */
  packedUnitUpdates?: Float64Array;
  /**
   * Packed missile timer queues.
   * Format: `[unitId, queueLength, timer1, timer2, ...]`.
   */
  packedMissileTimers?: Uint32Array;
  /**
   * Packed per-player numeric stats as
   * `[smallID, tilesOwned, gold, troops, goldEarned]`
   * float64 quints — the fields that change for nearly every alive player
   * every tick. They travel here (transferred, not structured-cloned) instead
   * of in `PlayerUpdate` object diffs, which only carry them on a player's
   * first emission. Gold is exact in a float64 (game values stay far below
   * 2^53). Absent when no player's stats changed.
   */
  packedPlayerUpdates?: Float64Array;
  /**
   * Packed attack troop-count changes as
   * `[ownerSmallID, direction, index, troops]` float64 quads, where
   * `direction` is 0 for the owner's outgoingAttacks and 1 for
   * incomingAttacks, and `index` addresses that array. Troop counts change
   * every tick for every active attack, so they travel here instead of
   * re-sending whole attack arrays in PlayerUpdate diffs; the arrays
   * themselves are only resent when membership/order/retreating changes —
   * which also guarantees the receiver's indexes line up (see
   * packAttackTroopDeltas). Absent when no attack troop count changed.
   */
  packedAttackUpdates?: Float64Array;
  /**
   * Name placement per player. Only present on ticks where the worker
   * recomputed placements (spawn ticks, the first ticks, every 30th tick,
   * spawn end) — between those the values wouldn't change, so the record is
   * omitted instead of re-cloned every tick. Consumers keep the last applied
   * values.
   */
  playerNameViewData?: Record<string, NameViewData>;
  tickExecutionDuration?: number;
  pendingTurns?: number;
  /**
   * Packed tile refs that were inside a nuke blast radius this tick.
   * Used by the renderer to mark nukeable layer tiles as destroyed.
   * Absent when no nukes detonated.
   */
  packedNukeImpacts?: Uint32Array;
}

/**
 * Direction lane of a `packedAttackUpdates` quad: which of the owner's attack
 * arrays the index addresses. Encoder (PlayerImpl.toUpdate →
 * packAttackTroopDeltas) and decoder (client GameView.update) must both use
 * these.
 */
export const ATTACK_DELTA_OUTGOING = 0;
export const ATTACK_DELTA_INCOMING = 1;

export interface ErrorUpdate {
  errMsg: string;
  stack?: string;
}

export enum GameUpdateType {
  // Tile updates are delivered via `packedTileUpdates` on the outer GameUpdateViewData.
  Tile,
  Unit,
  Player,
  DisplayEvent,
  DisplayChatEvent,
  AllianceRequest,
  AllianceRequestReply,
  BrokeAlliance,
  AllianceExpired,
  AllianceExtension,
  TargetPlayer,
  Emoji,
  Win,
  Hash,
  UnitIncoming,
  BonusEvent,
  RailroadDestructionEvent,
  RailroadConstructionEvent,
  RailroadSnapEvent,
  ConquestEvent,
  EmbargoEvent,
  SpawnPhaseEnd,
  GamePaused,
  DonateEvent,
  NukeLaunchBlocked,
}

export type GameUpdate =
  | UnitUpdate
  | PlayerUpdate
  | AllianceRequestUpdate
  | AllianceRequestReplyUpdate
  | BrokeAllianceUpdate
  | AllianceExpiredUpdate
  | DisplayMessageUpdate
  | DisplayChatMessageUpdate
  | TargetPlayerUpdate
  | EmojiUpdate
  | WinUpdate
  | HashUpdate
  | UnitIncomingUpdate
  | AllianceExtensionUpdate
  | BonusEventUpdate
  | RailroadConstructionUpdate
  | RailroadDestructionUpdate
  | RailroadSnapUpdate
  | ConquestUpdate
  | EmbargoUpdate
  | SpawnPhaseEndUpdate
  | GamePausedUpdate
  | DonateEventUpdate
  | NukeLaunchBlockedUpdate;

export interface BonusEventUpdate {
  type: GameUpdateType.BonusEvent;
  player: PlayerID;
  tile: TileRef;
  gold: number;
  troops: number;
}

export interface RailroadConstructionUpdate {
  type: GameUpdateType.RailroadConstructionEvent;
  id: number;
  tiles: TileRef[];
}

export interface RailroadDestructionUpdate {
  type: GameUpdateType.RailroadDestructionEvent;
  id: number;
}

export interface RailroadSnapUpdate {
  type: GameUpdateType.RailroadSnapEvent;
  originalId: number;
  newId1: number;
  newId2: number;
  tiles1: TileRef[];
  tiles2: TileRef[];
}

export interface ConquestUpdate {
  type: GameUpdateType.ConquestEvent;
  conquerorId: PlayerID;
  conqueredId: PlayerID;
  gold: Gold;
}

export interface DonateEventUpdate {
  type: GameUpdateType.DonateEvent;
  donationType: "troops" | "gold";
  senderId: PlayerID;
  recipientId: PlayerID;
  amount: bigint;
}

export interface UnitUpdate {
  type: GameUpdateType.Unit;
  unitType: UnitType;
  troops: number;
  id: number;
  ownerID: number;
  lastOwnerID?: number;
  // TODO: make these tilerefs
  pos: TileRef;
  lastPos: TileRef;
  isActive: boolean;
  reachedTarget: boolean;
  warshipState?: WarshipState;
  transportShipState?: TransportShipState;
  nukeState?: NukeState;
  targetable: boolean;
  markedForDeletion: number | false;
  targetUnitId?: number; // Only for trade ships
  targetTile?: TileRef; // Only for nukes
  health?: number;
  underConstruction?: boolean;
  missileTimerQueue: number[];
  lastDeparture?: Tick; // Only for missile silos: Unit.lastDeparture
  level: number;
  hasTrainStation: boolean;
  trainType?: TrainType; // Only for trains
  loaded?: boolean; // Only for trains
  samUpgrade?: SamLauncherState;
}

export interface AttackUpdate {
  attackerID: number;
  targetID: number;
  troops: number;
  id: string;
  retreating: boolean;
}

/**
 * Player snapshot delivered worker -> main thread.
 *
 * Only `type` and `id` are guaranteed. Every other field is omitted when its
 * value matches the previous emission for the same player. The first emission
 * for a player always includes all fields; consumers must handle subsequent
 * partial updates by merging into local state, not overwriting.
 *
 * When adding a field here, also wire it into diffPlayerUpdate() and
 * applyStateUpdate() in PlayerStateUpdate.ts — otherwise it is only ever sent on
 * the first emission and later changes are silently dropped.
 */
export interface PlayerUpdate {
  type: GameUpdateType.Player;
  id: PlayerID;
  nameViewData?: NameViewData;
  clientID?: ClientID | null;
  name?: string;
  displayName?: string;
  clanTag?: string | null;
  nationFlag?: string | null;
  team?: Team;
  smallID?: number;
  playerType?: PlayerType;
  isAlive?: boolean;
  isDisconnected?: boolean;
  killedBy?: ClientID | null;
  deathPosition?: number | null;
  tilesOwned?: number;
  gold?: Gold;
  /** Cumulative ship-trade revenue (changes only on arrivals, so it diffs). */
  tradeGold?: Gold;
  /** Cumulative train revenue: own trains + external stops at own stations. */
  trainGold?: Gold;
  /** Cumulative piracy revenue: captured-ship payouts. */
  piracyGold?: Gold;
  /** Cumulative gold received from all sources (workers, trade, ...). */
  goldEarned?: Gold;
  troops?: number;
  allies?: number[];
  embargoes?: Set<PlayerID>;
  isTraitor?: boolean;
  traitorRemainingTicks?: number;
  inDoomsdayClock?: boolean;
  isDecaying?: boolean;
  markedDoomsdayClockTick?: number;
  targets?: number[];
  outgoingEmojis?: EmojiMessage[];
  outgoingAttacks?: AttackUpdate[];
  incomingAttacks?: AttackUpdate[];
  outgoingAllianceRequests?: PlayerID[];
  alliances?: AllianceView[];
  hasSpawned?: boolean;
  spawnTile?: TileRef;
  betrayals?: number;
  /** Public reputation 0-100 (strong diplomacy). */
  reputation?: number;
  /**
   * Tick until which this player is exposed for betrayal (strong
   * diplomacy): anyone may attack/declare on them with no warning
   * and no reputation cost. 0/absent = not exposed.
   */
  betrayalExposedUntil?: number;
  /** Declared/active wars this player is in (strong diplomacy). */
  wars?: WarView[];
  /** Pending peace offers to/from this player (strong diplomacy). */
  peaceProposals?: PeaceProposalView[];
  /** Nation AI personality (strong diplomacy); absent for humans/tribes. */
  personality?: NationPersonality;
  /** Active non-aggression treaties (strong diplomacy). */
  treaties?: TreatyView[];
  /** Pending treaty offers to/from this player (strong diplomacy). */
  treatyProposals?: TreatyProposalView[];
  /** Pending ultimatums to/from this player (strong diplomacy). */
  ultimatums?: UltimatumView[];
  /**
   * SmallIDs this player diplomatically embargoes (strong diplomacy).
   * Public: anyone can see who embargoes whom; trade ships between
   * the pair stop/never sail while it stands.
   */
  diplomaticEmbargoes?: number[];
  /** The player's general (fatia 4); absent for tribes / general off. */
  general?: GeneralView;
  lastDeleteUnitTick?: Tick;
  isLobbyCreator?: boolean;
  /** Scenario nations: a human may be assigned this one. */
  playable?: boolean;
}

export interface AllianceView {
  id: number;
  other: PlayerID;
  createdAt: Tick;
  expiresAt: Tick;
  hasExtensionRequest: boolean;
}

/** One war from the owning player's point of view (smallIDs, like allies). */
export interface WarView {
  other: number;
  declarer: number;
  declaredAt: Tick;
  /** Attacks unlock at this tick; before it the warning window is running. */
  activeAt: Tick;
}

/** One pending peace offer from the owning player's point of view. */
export interface PeaceProposalView {
  other: number;
  /** True when the owner proposed and is waiting for the answer. */
  outgoing: boolean;
  proposedAt: Tick;
  expiresAt: Tick;
}

/**
 * Nation AI personality (strong diplomacy, fatia 3): derived
 * deterministically from the nation's name/id, public information the
 * panel may show. It biases alliance/war/peace/treaty thresholds; it
 * never grants resources.
 */
export type NationPersonality =
  | "expansionist"
  | "merchant"
  | "isolationist"
  | "vengeful";

/** One active non-aggression treaty from the owner's point of view. */
export interface TreatyView {
  other: number;
  startedAt: Tick;
  expiresAt: Tick;
}

/** One pending treaty offer from the owning player's point of view. */
export interface TreatyProposalView {
  other: number;
  /** True when the owner proposed and is waiting for the answer. */
  outgoing: boolean;
  proposedAt: Tick;
  expiresAt: Tick;
}

/**
 * One pending ultimatum from the owning player's point of view:
 * pay `demandGold` indemnity by `expiresAt` or the issuer may
 * declare war with a reduced warning window (just cause).
 */
export interface UltimatumView {
  other: number;
  /** True when the owner issued it and is waiting for the answer. */
  outgoing: boolean;
  demandGold: number;
  issuedAt: Tick;
  expiresAt: Tick;
}

/**
 * General classes (fatia 4): a sober AtWar-style strategy pick — one
 * small bonus, one light drawback. Humans choose once from the HUD
 * card; nation AIs derive it from their personality. Tribes have no
 * general. Constants/effects live in engine-lib/src/General.ts.
 */
export type GeneralClass =
  | "diplomat"
  | "strategist"
  | "commander"
  | "administrator";

/**
 * General talents (fatia 4): three branches (diplomacy / economy /
 * military), three talents each. One pick per level (2-10), offered
 * one per branch; picking the same talent again raises its rank.
 */
export type GeneralTalent =
  | "mediator"
  | "firm_word"
  | "embassy_network"
  | "trade_routes"
  | "treasury"
  | "logistics"
  | "border_guard"
  | "offensive_doctrine"
  | "mobilization";

/** Public general state of a real player (human/nation). */
export interface GeneralView {
  /** Null until a human picks a class (nations start with theirs). */
  generalClass: GeneralClass | null;
  level: number;
  xp: number;
  /** XP at the current level's floor / next level's threshold. */
  xpForLevel: number;
  xpForNextLevel: number | null;
  /** Talent picks in order; repeats are ranks. */
  talents: GeneralTalent[];
  /** Level-up picks waiting for the human's choice (bots auto-pick). */
  pendingTalentChoices: number;
  /** The three talents on offer for the next pending pick, if any. */
  talentOffers: GeneralTalent[];
  /**
   * Tick at which the game auto-picks the pending class/talent by
   * the human's play style if they have not clicked (2026-12-29,
   * 60s per choice). Null when nothing is pending. Client shows
   * the countdown discreetly on the general card.
   */
  autoPickAtTick: number | null;
}

export interface AllianceRequestUpdate {
  type: GameUpdateType.AllianceRequest;
  requestorID: number;
  recipientID: number;
  createdAt: Tick;
}

export interface AllianceRequestReplyUpdate {
  type: GameUpdateType.AllianceRequestReply;
  request: AllianceRequestUpdate;
  accepted: boolean;
}

export interface BrokeAllianceUpdate {
  type: GameUpdateType.BrokeAlliance;
  traitorID: number;
  betrayedID: number;
  allianceID: number;
}

export interface AllianceExpiredUpdate {
  type: GameUpdateType.AllianceExpired;
  player1ID: number;
  player2ID: number;
}

export interface AllianceExtensionUpdate {
  type: GameUpdateType.AllianceExtension;
  playerID: number;
  allianceID: number;
}

export interface TargetPlayerUpdate {
  type: GameUpdateType.TargetPlayer;
  playerID: number;
  targetID: number;
}

export interface EmojiUpdate {
  type: GameUpdateType.Emoji;
  emoji: EmojiMessage;
}

export interface DisplayMessageUpdate {
  type: GameUpdateType.DisplayEvent;
  message: string;
  messageType: MessageType;
  goldAmount?: bigint;
  playerID: number | null;
  params?: Record<string, string | number>;
  unitID?: number;
  focusPlayerID?: number;
}

export type DisplayChatMessageUpdate = {
  type: GameUpdateType.DisplayChatEvent;
  key: string;
  category: string;
  target: string | undefined;
  playerID: number | null;
  isFrom: boolean;
  recipient: string;
};

export interface WinUpdate {
  type: GameUpdateType.Win;
  allPlayersStats: AllPlayersStats;
  winner: Winner;
}

export interface HashUpdate {
  type: GameUpdateType.Hash;
  tick: Tick;
  hash: number;
}

export interface UnitIncomingUpdate {
  type: GameUpdateType.UnitIncoming;
  unitID: number;
  message: string;
  messageType: MessageType;
  playerID: number;
}

export interface EmbargoUpdate {
  type: GameUpdateType.EmbargoEvent;
  event: "start" | "stop";
  playerID: number;
  embargoedID: number;
}

export interface SpawnPhaseEndUpdate {
  type: GameUpdateType.SpawnPhaseEnd;
  startTick: Tick;
}

export interface GamePausedUpdate {
  type: GameUpdateType.GamePaused;
  paused: boolean;
}

export interface NukeLaunchBlockedUpdate {
  type: GameUpdateType.NukeLaunchBlocked;
  playerID: number;
  tile: TileRef;
}
