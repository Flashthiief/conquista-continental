import { GameMap, TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Cell,
  ColoredTeams,
  Difficulty,
  Duos,
  EmojiMessage,
  GameMode,
  GameType,
  GameUpdates,
  HumansVsNations,
  MessageType,
  Nation,
  PlayerID,
  PlayerInfo,
  PlayerType,
  Quads,
  SpawnArea,
  Team,
  TeamGameSpawnAreas,
  TerrainType,
  TerraNullius,
  Tick,
  Trios,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import {
  GameUpdate,
  GameUpdateType,
} from "@openfront/engine-api/game/GameUpdates";
import {
  ReadonlyTileSet,
  UnitPredicate,
} from "@openfront/engine-api/game/ReadViews";
import {
  AllPlayersStats,
  ClientID,
  GameID,
  Winner,
} from "@openfront/engine-api/Schemas";
import { ATTACK_INDEX_SENT } from "@openfront/engine-api/StatsSchemas";
import { renderNumber } from "@openfront/engine-lib/Format";
import { GameMapImpl } from "@openfront/engine-lib/game/GameMapImpl";
import {
  MotionPlanRecord,
  packMotionPlans,
} from "@openfront/engine-lib/game/MotionPlans";
import {
  assignTeams,
  resolveTeamsList,
} from "@openfront/engine-lib/game/TeamAssignment";
import { TerraNulliusImpl } from "@openfront/engine-lib/game/TerraNulliusImpl";
import { UnitGrid } from "@openfront/engine-lib/game/UnitGrid";
import { GENERAL_XP_AWARDS } from "@openfront/engine-lib/General";
import {
  readVersioned,
  SnapshotError,
  snapshotType,
  VersionedSchema,
  zInt,
  zPlayerRef,
  zRef,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { simpleHash } from "@openfront/engine-lib/Util";
import { z } from "zod";
import { EngineConfig } from "../configuration/EngineConfig";
import {
  SharedWaterCache,
  SharedWaterCacheSnapshot,
} from "../execution/nation/SharedWaterCache";
import { NationExecution } from "../execution/NationExecution";
import { warmSeaTiles } from "../execution/SeaNavigation";
import { SpawnTimerExecution } from "../execution/SpawnTimerExecution";
import { TribeExecution } from "../execution/TribeExecution";
import { AbstractGraph } from "../pathfinding/algorithms/AbstractGraph";
import { WaterPathFinder } from "../pathfinding/PathFinder";
import { PathFinder } from "../pathfinding/types";
import {
  nationData,
  NationSchema,
  playerInfoData,
  PlayerInfoSchema,
  UnitTypeSchema,
} from "../snapshot/CommonSchemas";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { AllianceImpl } from "./AllianceImpl";
import { AllianceRequestImpl } from "./AllianceRequestImpl";
import {
  ALLIANCE_KEPT_REPUTATION_CREDIT,
  chainJoiners,
  chainStrength,
  LOW_REPUTATION_THRESHOLD,
  OFFENSIVE_WAR_REPUTATION_COST,
  PEACE_REPUTATION_CREDIT,
  TREATY_KEPT_REPUTATION_CREDIT,
} from "./DiplomacyRules";
import {
  Alliance,
  AllianceRequest,
  DiplomacyAttempt,
  EngineUnitInfo,
  Execution,
  Game,
  MutableAlliance,
  PeaceProposalState,
  Player,
  PlayerIdentity,
  TreatyProposalState,
  TreatyState,
  UltimatumState,
  WarState,
  Unit,
} from "./Game";
import { PlayerImpl } from "./PlayerImpl";
import { RailNetwork } from "./RailNetwork";
import {
  createRailNetwork,
  RailNetworkImpl,
  RailNetworkSnapshot,
} from "./RailNetworkImpl";
import { Railroad } from "./Railroad";
import { Stats } from "./Stats";
import { StatsImpl, StatsSnapshot } from "./StatsImpl";
import { WaterManager, WaterManagerSnapshot } from "./WaterManager";

export function createGame(
  humans: PlayerInfo[],
  nations: Nation[],
  gameMap: GameMap,
  miniGameMap: GameMap,
  config: EngineConfig,
  teamGameSpawnAreas?: TeamGameSpawnAreas,
): Game {
  const stats = new StatsImpl();
  const game = new GameImpl(
    humans,
    nations,
    gameMap,
    miniGameMap,
    config,
    stats,
    teamGameSpawnAreas,
  );
  // Pay the sea-tile cache build at load, not inside the tick
  // where the first special ship / defensive line appears.
  warmSeaTiles(game);
  return game;
}

export type CellString = string;

export class GameImpl implements Game {
  private _ticks = 0;
  private startTick: number | null = null;

  private unInitExecs: Execution[] = [];

  _players: Map<PlayerID, PlayerImpl> = new Map<PlayerID, PlayerImpl>();
  _playersBySmallID: Player[] = [];

  private execs: Execution[] = [];
  private _width: number;
  private _height: number;
  _terraNullius: TerraNulliusImpl;

  allianceRequests: AllianceRequestImpl[] = [];

  private nextPlayerID = 1;
  private _nextUnitID = 1;

  private updates: GameUpdates = createGameUpdatesMap();
  private tileUpdatePairs: number[] = [];
  private viewResyncQueued = false;
  /** [smallID, tilesOwned, gold, troops] quads — see PlayerImpl.toUpdate. */
  private playerStatsQuads: number[] = [];
  /** [smallID, direction, index, troops] quads — see packAttackTroopDeltas. */
  private attackTroopsQuads: number[] = [];
  private motionPlanRecords: MotionPlanRecord[] = [];
  private planDrivenUnitIds = new Set<number>();
  private unitGrid: UnitGrid<Unit>;
  private _unitMap = new Map<number, Unit>();

  private playerTeams: Team[] = [];
  private botTeam: Team = ColoredTeams.Bot;
  private _railNetwork: RailNetwork = createRailNetwork(this);

  // Used to assign unique IDs to each new alliance
  private nextAllianceID: number = 0;

  private _mirvsLaunched = 0;
  private shipStaggers = { tradeShip: 0, transportShip: 0 };
  private _nationMirvTargets = new Map<PlayerID, Tick>();
  /**
   * Strong-diplomacy wars, keyed by the sorted smallID pair "a:b".
   * The pair ids are also stored in the value: warsOf/treatiesOf run
   * for every player every tick (PlayerUpdate), and splitting the key
   * there was a measurable hot spot in the full-game profile.
   */
  private _wars = new Map<
    string,
    {
      a: number;
      b: number;
      declarerSmallID: number;
      declaredAt: Tick;
      activeAt: Tick;
    }
  >();
  /** Pending peace offers, keyed like _wars (one offer per pair). */
  private _peaceProposals = new Map<
    string,
    {
      a: number;
      b: number;
      proposerSmallID: number;
      proposedAt: Tick;
      expiresAt: Tick;
    }
  >();
  /** Active non-aggression treaties, keyed like _wars (fatia 3). */
  private _treaties = new Map<
    string,
    { a: number; b: number; startedAt: Tick; expiresAt: Tick }
  >();
  /** Pending treaty offers, keyed like _wars (one offer per pair). */
  private _treatyProposals = new Map<
    string,
    {
      a: number;
      b: number;
      proposerSmallID: number;
      proposedAt: Tick;
      expiresAt: Tick;
    }
  >();
  /**
   * Betrayal memory: "victimSmallID:betrayerSmallID" -> count of broken
   * alliances/treaties against the victim. Public: the nation AI (and
   * only it, for now) prices it into alliance/treaty/war decisions.
   */
  private _betrayalsAgainst = new Map<string, number>();
  /**
   * Total just cause (2026-12-29, "traição sem espera"):
   * "victimSmallID:betrayerSmallID" -> tick the betrayal happened.
   * While present, the victim may declare war on / attack the
   * betrayer with no warning window at all — breaking an alliance
   * or a treaty forfeits the 60s protection against the victim (the
   * betrayer still pays reputation, and still waits the normal
   * warning when attacking anyone, the victim included). Cleared
   * when the pair reconciles (peace / treaty / alliance) or when
   * the victim uses it and the war goes active; the betrayal count
   * above stays as permanent AI memory either way.
   */
  private _betrayalRetaliations = new Map<string, Tick>();
  /**
   * Betrayal exposure (2026-12-29, "o escudo cai para todos"):
   * betrayerSmallID -> tick the exposure ends. Set by every
   * recordBetrayal (broken alliance or treaty) for
   * config.betrayalExposureTicks() (5 min); a fresh betrayal
   * refreshes it. While exposed, any real player may declare /
   * attack the betrayer with zero warning and no reputation cost.
   * Public punishment: reconciliation with the victim clears the
   * victim's own just cause but NOT this window — only time does.
   * The birth shield still protects an exposed newborn, and the
   * betrayer's own attacks still wait the normal warning.
   */
  private _betrayalExposure = new Map<number, Tick>();
  /** Pending ultimatums, keyed like _wars (one per pair, either way). */
  private _ultimatums = new Map<
    string,
    {
      a: number;
      b: number;
      issuerSmallID: number;
      demandGold: bigint;
      issuedAt: Tick;
      expiresAt: Tick;
    }
  >();
  /** Ultimatum anti-spam: "issuer:target" -> tick it may issue again. */
  private _ultimatumCooldowns = new Map<string, Tick>();
  /**
   * Just cause from a refused/expired ultimatum, keyed like _wars:
   * the issuer may declare with a reduced warning until expiresAt.
   */
  private _ultimatumJustCauses = new Map<
    string,
    { a: number; b: number; issuerSmallID: number; expiresAt: Tick }
  >();
  /**
   * Diplomatic embargoes (directed), "issuer:target" -> startedAt.
   * The trade cut itself is the classic manual embargo on the player;
   * this set marks which ones the diplomacy layer owns (public,
   * relation effects, lifted by peace/treaty/alliance).
   */
  private _diplomaticEmbargoes = new Map<string, Tick>();
  /** Embargo toggle anti-spam: "issuer:target" -> next toggle tick. */
  private _embargoToggleCooldowns = new Map<string, Tick>();
  /**
   * Per-tick diplomacy list index (29/12 noite, "jogo lento
   * online"): warsOf/treatiesOf/treatyProposalsOf/ultimatumsOf/
   * diplomaticEmbargoesOf each scanned every pair for every
   * player in PlayerImpl.toUpdate — O(players x pairs) per tick,
   * warsOf+treatiesOf alone ~5% of tick time in the 6000-tick
   * world profile. The index is built in one pass over each map
   * on first use in a tick and reused by every player that tick;
   * _diplomacyVersion is bumped by every diplomacy mutator so a
   * war declared mid-tick is never served stale.
   */
  private _diplomacyVersion = 0;
  private _diplomacyListCache: {
    tick: Tick;
    version: number;
    wars: Map<number, { other: Player; war: WarState }[]>;
    treaties: Map<number, { other: Player; treaty: TreatyState }[]>;
    treatyProposals: Map<
      number,
      { other: Player; proposal: TreatyProposalState }[]
    >;
    ultimatums: Map<number, { other: Player; ultimatum: UltimatumState }[]>;
    embargoes: Map<number, Player[]>;
  } | null = null;

  private _isPaused: boolean = false;
  private _winner: Player | Team | null = null;
  private _waterManager: WaterManager;
  private _sharedWaterCache: SharedWaterCache;
  private _teamGameSpawnAreas: TeamGameSpawnAreas | undefined;
  /** Tiles from nuke blast radii this tick, drained by the renderer. */
  private _nukeImpactQueue: TileRef[] = [];

  constructor(
    private _humans: PlayerInfo[],
    private _nations: Nation[],
    private _map: GameMap,
    private miniGameMap: GameMap,
    private _config: EngineConfig,
    private _stats: Stats,
    teamGameSpawnAreas?: TeamGameSpawnAreas,
    // Restoring a snapshot: skip team and player setup, the snapshot
    // supplies both (see restoreState).
    restoring: boolean = false,
  ) {
    const constructorStart = performance.now();

    this._teamGameSpawnAreas = teamGameSpawnAreas;
    this._terraNullius = new TerraNulliusImpl();
    this._width = _map.width();
    this._height = _map.height();
    this.unitGrid = new UnitGrid<Unit>(this._map);
    this._waterManager = new WaterManager(
      this._map,
      this.miniGameMap,
      _config.disableNavMesh(),
    );
    this._sharedWaterCache = new SharedWaterCache(this);

    if (!restoring) {
      if (_config.gameConfig().gameMode === GameMode.Team) {
        this.populateTeams();
      }
      this.addPlayers();
    }

    console.log(
      `[GameImpl] Constructor total: ${(performance.now() - constructorStart).toFixed(0)}ms`,
    );
  }

  private populateTeams() {
    const totalPlayers = this._humans.length + this._nations.length;
    this.playerTeams = resolveTeamsList(
      this._config.playerTeams(),
      totalPlayers,
    );
  }

  private addPlayers() {
    if (this.config().gameConfig().gameMode === GameMode.FFA) {
      this._humans.forEach((p) => this.addPlayer(p));
      this._nations.forEach((n) => this.addPlayer(n.playerInfo));
      return;
    }

    if (this._config.playerTeams() === HumansVsNations) {
      this._humans.forEach((p) => this.addPlayer(p, ColoredTeams.Humans));
      this._nations.forEach((n) =>
        this.addPlayer(n.playerInfo, ColoredTeams.Nations),
      );
      return;
    }

    // Team mode
    const allPlayers = [
      ...this._humans,
      ...this._nations.map((n) => n.playerInfo),
    ];
    const pt = this._config.playerTeams();
    const isDuosTriosQuads = pt === Duos || pt === Trios || pt === Quads;
    const playerToTeam = assignTeams(
      allPlayers,
      this.playerTeams,
      isDuosTriosQuads,
    );
    for (const [playerInfo, team] of playerToTeam.entries()) {
      if (team === "kicked") {
        console.warn(`Player ${playerInfo.name} was kicked from team`);
        continue;
      }
      this.addPlayer(playerInfo, team);
    }
  }

  isOnEdgeOfMap(ref: TileRef): boolean {
    return this._map.isOnEdgeOfMap(ref);
  }

  owner(ref: TileRef): Player | TerraNullius {
    return this.playerBySmallID(this.ownerID(ref));
  }

  playerBySmallID(id: number): Player | TerraNullius {
    if (id === 0) {
      return this.terraNullius();
    }
    return this._playersBySmallID[id - 1];
  }
  map(): GameMap {
    return this._map;
  }
  miniMap(): GameMap {
    return this.miniGameMap;
  }

  addUpdate(update: GameUpdate) {
    (this.updates[update.type] as GameUpdate[]).push(update);
  }

  nextUnitID(): number {
    const old = this._nextUnitID;
    this._nextUnitID++;
    return old;
  }

  setFallout(tile: TileRef, value: boolean) {
    if (value && this.hasOwner(tile)) {
      throw Error(`cannot set fallout, tile ${tile} has owner`);
    }
    if (this._map.hasFallout(tile)) {
      return;
    }
    this._territoryVersion++;
    this._map.setFallout(tile, value);
    this.recordTileUpdate(tile);
  }

  setWater(tile: TileRef): void {
    if (!this.isLand(tile)) return;
    if (this.hasOwner(tile)) {
      throw Error(`cannot set water, tile ${tile} has owner`);
    }
    // Clear fallout if present (water tiles shouldn't have fallout)
    if (this._map.hasFallout(tile)) {
      this._map.setFallout(tile, false);
    }
    this._territoryVersion++;
    // Rail paths route around water, so a rail plan must be redone too.
    this._structureVersion++;
    this._map.setWater(tile);
    this.recordTileUpdate(tile);
  }

  setTerrain(tiles: readonly TileRef[], terrain: readonly number[]): void {
    this.recordTerrainChanges(this._waterManager.editTerrain(tiles, terrain));
  }

  endTerrainEdit(): void {
    this.recordTerrainChanges(this._waterManager.endTerrainEdit());
  }

  downscaleMiniMap(): GameMap {
    return this._waterManager.downscaleMiniMap();
  }

  rebuildWaterGraph(): void {
    this._waterManager.rebuildWaterGraph();
  }

  private recordTerrainChanges(tiles: TileRef[]): void {
    for (const tile of tiles) this.recordTileUpdate(tile);
    if (tiles.length === 0) return;
    this._territoryVersion++;
    // Rail paths route around water, so a rail plan must be redone too.
    this._structureVersion++;
  }

  queueWaterConversion(tile: TileRef): void {
    if (!this.isLand(tile)) return;
    if (this.hasOwner(tile)) {
      throw Error(`cannot queue water conversion, tile ${tile} has owner`);
    }
    if (!this._config.waterNukes()) {
      this.setFallout(tile, true);
      return;
    }
    this._waterManager.queueTile(tile);
  }

  queueNukeImpact(tile: TileRef): void {
    this._nukeImpactQueue.push(tile);
  }

  drainNukeImpacts(): TileRef[] {
    const tiles = this._nukeImpactQueue;
    this._nukeImpactQueue = [];
    return tiles;
  }

  unit(id: number): Unit | undefined {
    return this._unitMap.get(id);
  }

  units(): Unit[];
  units(types: readonly UnitType[]): Unit[];
  units(type: UnitType, type2?: UnitType, type3?: UnitType): Unit[];
  units(
    first?: UnitType | readonly UnitType[],
    second?: UnitType,
    third?: UnitType,
  ): Unit[] {
    // Built as a single flat array per call; per-player intermediate arrays
    // would churn the heap (player.units() with no args is allocation-free).
    const out: Unit[] = [];
    if (Array.isArray(first) && (first as readonly UnitType[]).length > 0) {
      const ts = new Set(first as readonly UnitType[]);
      for (const p of this._players.values()) {
        for (const u of p.units()) {
          if (ts.has(u.type())) out.push(u);
        }
      }
      return out;
    }
    if (first === undefined || Array.isArray(first)) {
      for (const p of this._players.values()) {
        for (const u of p.units()) {
          out.push(u);
        }
      }
      return out;
    }
    if (second === undefined) {
      const type = first as UnitType;
      // Single-type query: every nation asks for e.g. all transport ships on
      // every tick, and walking every player's unit list each time was ~3 %
      // of a headless game. The memo is exact — it is invalidated by any
      // unit list change — and callers get their own copy.
      const memo = this.unitsByTypeMemo.get(type);
      if (memo !== undefined && memo.version === this._unitsVersion) {
        return memo.units.slice();
      }
      for (const p of this._players.values()) {
        for (const u of p.units()) {
          if (u.type() === type) out.push(u);
        }
      }
      this.unitsByTypeMemo.set(type, {
        version: this._unitsVersion,
        units: out,
      });
      return out.slice();
    }
    for (const p of this._players.values()) {
      for (const u of p.units()) {
        const t = u.type();
        if (t === first || t === second || t === third) {
          out.push(u);
        }
      }
    }
    return out;
  }

  // Level-weighted count of one unit type across every player. Every port asked
  // for the trade-ship count every tick, and the walk over every player's unit
  // list was ~3.5 % of a long headless game. Memoised on the units version, which
  // moves on any unit list change and on every level-up (UnitImpl.increaseLevel).
  private readonly unitCountMemo = new Map<
    UnitType,
    { version: number; count: number }
  >();
  unitCount(type: UnitType): number {
    const memo = this.unitCountMemo.get(type);
    if (memo !== undefined && memo.version === this._unitsVersion) {
      return memo.count;
    }
    let total = 0;
    for (const player of this._players.values()) {
      total += player.unitCount(type);
    }
    this.unitCountMemo.set(type, { version: this._unitsVersion, count: total });
    return total;
  }

  unitInfo(type: UnitType): EngineUnitInfo {
    return this.config().unitInfo(type);
  }

  nations(): Nation[] {
    return this._nations;
  }

  createAllianceRequest(
    requestor: Player,
    recipient: Player,
  ): AllianceRequest | null {
    if (requestor.isAlliedWith(recipient)) {
      console.log("cannot request alliance, already allied");
      return null;
    }
    if (
      recipient
        .incomingAllianceRequests()
        .find((ar) => ar.requestor() === requestor) !== undefined
    ) {
      console.log(`duplicate alliance request from ${requestor.name()}`);
      return null;
    }
    const correspondingReq = requestor
      .incomingAllianceRequests()
      .find((ar) => ar.requestor() === recipient);
    if (correspondingReq !== undefined) {
      console.log(`got corresponding alliance requests, accepting`);
      correspondingReq.accept();
      return null;
    }
    const ar = new AllianceRequestImpl(requestor, recipient, this._ticks, this);
    this.allianceRequests.push(ar);
    this.addUpdate(ar.toUpdate());
    return ar;
  }

  acceptAllianceRequest(request: AllianceRequestImpl) {
    this.allianceRequests = this.allianceRequests.filter(
      (ar) => ar !== request,
    );

    const requestor = request.requestor();
    const recipient = request.recipient();

    const existing = requestor.allianceWith(recipient);
    if (existing) {
      throw new Error(
        `cannot accept alliance request, already allied with ${recipient.name()}`,
      );
    }

    this.createAlliance(requestor, recipient);
    (request.requestor() as PlayerImpl).pastOutgoingAllianceRequests.push(
      request,
    );

    // Lift the embargoes attacks created; manual ones stay. Here rather than in
    // AllianceRequestExecution so alliances nations and tribes accept lift them too.
    if (requestor.hasEmbargoAgainst(recipient))
      requestor.endTemporaryEmbargo(recipient);
    if (recipient.hasEmbargoAgainst(requestor))
      recipient.endTemporaryEmbargo(requestor);

    this.addUpdate({
      type: GameUpdateType.AllianceRequestReply,
      request: request.toUpdate(),
      accepted: true,
    });
  }

  createAlliance(requestor: Player, recipient: Player): MutableAlliance {
    this._diplomacyVersion++;
    if (requestor === recipient || requestor.isAlliedWith(recipient)) {
      throw new Error(
        `cannot ally ${requestor.name()} with ${recipient.name()}`,
      );
    }
    const alliance = new AllianceImpl(
      this,
      requestor as PlayerImpl,
      recipient as PlayerImpl,
      this._ticks,
      this.nextAllianceID++,
    );
    (requestor as PlayerImpl)._alliances.push(alliance);
    (recipient as PlayerImpl)._alliances.push(alliance);
    // Diplomacy worked: an alliance cancels any declared/active war,
    // and supersedes a non-aggression treaty between the pair.
    this._wars.delete(this.warKey(requestor, recipient));
    this._peaceProposals.delete(this.warKey(requestor, recipient));
    this._treaties.delete(this.warKey(requestor, recipient));
    this._treatyProposals.delete(this.warKey(requestor, recipient));
    this._ultimatums.delete(this.warKey(requestor, recipient));
    this._ultimatumJustCauses.delete(this.warKey(requestor, recipient));
    this.clearBetrayalRetaliations(requestor, recipient);
    this.liftDiplomaticEmbargoesBetween(requestor, recipient);
    this.stats().allianceFormed(requestor);
    this.stats().allianceFormed(recipient);
    return alliance;
  }

  /**
   * Scenario editor: takes back an alliance createAlliance made, with no
   * update or stat, as if it had never been made.
   */
  removeAlliance(alliance: Alliance): void {
    this.detachAlliance(alliance);
  }

  rejectAllianceRequest(request: AllianceRequestImpl) {
    this.allianceRequests = this.allianceRequests.filter(
      (ar) => ar !== request,
    );
    (request.requestor() as PlayerImpl).pastOutgoingAllianceRequests.push(
      request,
    );
    this.addUpdate({
      type: GameUpdateType.AllianceRequestReply,
      request: request.toUpdate(),
      accepted: false,
    });
  }

  hasPlayer(id: PlayerID): boolean {
    return this._players.has(id);
  }
  config(): EngineConfig {
    return this._config;
  }

  isPaused(): boolean {
    return this._isPaused;
  }

  setPaused(paused: boolean): void {
    this._isPaused = paused;
    this.addUpdate({ type: GameUpdateType.GamePaused, paused });
  }

  inSpawnPhase(): boolean {
    return this.startTick === null;
  }

  endSpawnPhase(): void {
    if (this.startTick !== null) {
      return;
    }
    this.startTick = this._ticks;
    this.addUpdate({
      type: GameUpdateType.SpawnPhaseEnd,
      startTick: this.startTick,
    });
  }

  /**
   * Queues, with the next tick's updates, what a view with no history needs
   * to show this game as it stands: a host showing a game restored from a
   * snapshot never saw the updates that built it. Players need nothing here,
   * since a restored player's first update is a full one.
   */
  queueViewResync(): void {
    this.viewResyncQueued = true;
  }

  private addViewResync(): void {
    const map = this._map as GameMapImpl;
    const numTiles = map.width() * map.height();
    for (let tile = 0; tile < numTiles; tile++) {
      if (map.tileState(tile) !== 0 || map.isTerrainEdited(tile)) {
        this.recordTileUpdate(tile);
      }
    }
    // The view never got the motion plans of moves already under way, so
    // those units report each step instead, as unplanned units do.
    this.planDrivenUnitIds.clear();
    for (const unit of this._unitMap.values()) {
      this.addUpdate(unit.toUpdate());
    }
    const railroads = new Set<Railroad>();
    for (const station of this._railNetwork.stationManager().getAll()) {
      for (const railroad of station.getRailroads()) railroads.add(railroad);
    }
    for (const railroad of railroads) {
      this.addUpdate({
        type: GameUpdateType.RailroadConstructionEvent,
        id: railroad.id,
        tiles: railroad.tiles,
      });
    }
    if (this.startTick !== null) {
      this.addUpdate({
        type: GameUpdateType.SpawnPhaseEnd,
        startTick: this.startTick,
      });
    }
  }

  ticks(): number {
    return this._ticks;
  }

  executeNextTick(): GameUpdates {
    this.updates = createGameUpdatesMap();
    this.pruneExpiredPeaceProposals();
    this.pruneExpiredTreaties();
    this.pruneExpiredUltimatums();
    this.tileUpdatePairs.length = 0;
    if (this.viewResyncQueued) {
      this.viewResyncQueued = false;
      this.addViewResync();
    }
    this.execs.forEach((e) => {
      if (
        (!this.inSpawnPhase() || e.activeDuringSpawnPhase()) &&
        e.isActive()
      ) {
        e.tick(this._ticks);
      }
    });
    if (this.unInitExecs.length > 0) {
      const inited: Execution[] = [];
      const unInited: Execution[] = [];
      for (const e of this.unInitExecs) {
        if (!this.inSpawnPhase() || e.activeDuringSpawnPhase()) {
          e.init(this, this._ticks);
          inited.push(e);
        } else {
          unInited.push(e);
        }
      }
      this.execs.push(...inited);
      this.unInitExecs = unInited;
    }

    this.removeInactiveExecutions();

    for (const player of this._playersBySmallID) {
      // Sampled before toUpdate so the reading is of the tick that just ran.
      // Dead and unspawned players are skipped: an eliminated player's fall
      // to zero tiles would otherwise register as a total collapse.
      if (player.isAlive() && player.hasSpawned()) {
        this.stats().recordTickSample(
          player,
          player.numTilesOwned(),
          player.troops(),
          player.alliances().length,
        );
      }
      const update = player.toUpdate(
        this.playerStatsQuads,
        this.attackTroopsQuads,
      );
      if (update !== null) this.addUpdate(update);
    }
    if (this.ticks() % 10 === 0) {
      this.addUpdate({
        type: GameUpdateType.Hash,
        tick: this.ticks(),
        hash: this.hash(),
      });
    }
    // Flush pending water conversions + throttled graph rebuild
    const waterChangedTiles = this._waterManager.tick(this._ticks);
    for (const tile of waterChangedTiles) {
      this.recordTileUpdate(tile);
    }
    // Queued conversions write the map directly, bypassing setWater.
    if (waterChangedTiles.length > 0) this._structureVersion++;
    this._ticks++;
    return this.updates;
  }

  /**
   * Hands over the updates made since the game started, without running a
   * tick: what the scenario editor's commands changed, in an engine that
   * never ticks. Players get their updates as at the end of a tick. (After a
   * tick, the updates still hold that tick's, already handed over.)
   */
  drainPendingUpdates(): GameUpdates {
    for (const player of this._playersBySmallID) {
      const update = player.toUpdate(
        this.playerStatsQuads,
        this.attackTroopsQuads,
      );
      if (update !== null) this.addUpdate(update);
    }
    const updates = this.updates;
    this.updates = createGameUpdatesMap();
    return updates;
  }

  private recordTileUpdate(tile: TileRef): void {
    // Low 16 bits: tile state, bits 16-23: terrain byte
    this.tileUpdatePairs.push(
      tile,
      (this._map.tileState(tile) & 0xffff) |
        (this._map.terrainByte(tile) << 16),
    );
  }

  drainPackedTileUpdates(): Uint32Array {
    const pairs = this.tileUpdatePairs;
    const packed = new Uint32Array(pairs.length);
    for (let i = 0; i < pairs.length; i++) {
      packed[i] = pairs[i];
    }
    pairs.length = 0;
    return packed;
  }

  drainPackedPlayerUpdates(): Float64Array | null {
    const quads = this.playerStatsQuads;
    if (quads.length === 0) return null;
    const packed = Float64Array.from(quads);
    quads.length = 0;
    return packed;
  }

  drainPackedAttackUpdates(): Float64Array | null {
    const quads = this.attackTroopsQuads;
    if (quads.length === 0) return null;
    const packed = Float64Array.from(quads);
    quads.length = 0;
    return packed;
  }

  recordMotionPlan(record: MotionPlanRecord): void {
    switch (record.kind) {
      case "grid":
        this.planDrivenUnitIds.add(record.unitId);
        break;
      case "train":
        this.planDrivenUnitIds.add(record.engineUnitId);
        for (const unitId of record.carUnitIds) {
          this.planDrivenUnitIds.add(unitId);
        }
        break;
    }
    this.motionPlanRecords.push(record);
  }

  private isUnitPlanDriven(unitId: number): boolean {
    return this.planDrivenUnitIds.has(unitId);
  }

  maybeAddUnitUpdate(unit: Unit): void {
    if (!this.isUnitPlanDriven(unit.id())) {
      this.addUpdate(unit.toUpdate());
    }
  }

  onUnitMoved(unit: Unit): void {
    this.updateUnitTile(unit);
    this.maybeAddUnitUpdate(unit);
  }

  drainPackedMotionPlans(): Uint32Array | null {
    const records = this.motionPlanRecords;
    if (records.length === 0) {
      return null;
    }
    const packed = packMotionPlans(records);
    records.length = 0;
    return packed;
  }

  private hash(): number {
    let hash = 1;
    this._players.forEach((p) => {
      hash += p.hash();
    });
    // Rails are not units, so without this a divergence in which rails got
    // built would only show up through the trains that later run on them.
    hash += this._railNetwork.hash();
    return hash;
  }

  terraNullius(): TerraNullius {
    return this._terraNullius;
  }

  removeInactiveExecutions(): void {
    // Compact in place to avoid reallocating the (large) executions array
    // every tick.
    const execs = this.execs;
    const inSpawnPhase = this.inSpawnPhase();
    let w = 0;
    for (let i = 0; i < execs.length; i++) {
      const exec = execs[i];
      const keep = inSpawnPhase
        ? !exec.activeDuringSpawnPhase() || exec.isActive()
        : exec.isActive();
      if (keep) {
        execs[w++] = exec;
      }
    }
    execs.length = w;
  }

  players(): Player[] {
    return this._playersBySmallID.filter((p) => p.isAlive());
  }

  allPlayers(): Player[] {
    return this._playersBySmallID.slice();
  }

  executions(): Execution[] {
    return [...this.execs, ...this.unInitExecs];
  }

  addExecution(...exec: Execution[]) {
    this.unInitExecs.push(...exec);
  }

  removeExecution(exec: Execution) {
    this.execs = this.execs.filter((execution) => execution !== exec);
    this.unInitExecs = this.unInitExecs.filter(
      (execution) => execution !== exec,
    );
  }

  takeoverPlayer(
    player: Player | PlayerID,
    localClientID: ClientID,
    identity?: PlayerIdentity,
  ): void {
    const target = typeof player === "string" ? this.player(player) : player;

    const oldClientID = target.clientID();
    if (oldClientID !== null) {
      this._stats.migrateClientID(oldClientID, localClientID);
    }

    // Remove any NationExecution or TribeExecution controlling this player
    for (const exec of this.executions()) {
      if (
        (exec instanceof NationExecution || exec instanceof TribeExecution) &&
        exec.playerID() === target.id()
      ) {
        this.removeExecution(exec);
      }
    }

    // Update chosen player to be the local human. With an identity, others
    // see the human's name; the player keeps its id, team and flag.
    const chosenInfo = target.info();
    const who = identity ?? chosenInfo;
    const updatedChosenInfo = new PlayerInfo(
      who.name,
      PlayerType.Human,
      localClientID,
      chosenInfo.id,
      who.isLobbyCreator,
      who.clanTag,
      who.friends,
      chosenInfo.teamIndex,
      chosenInfo.nationFlag,
    );
    target.setPlayerInfo(updatedChosenInfo);
    target.markDisconnected(false);

    this._humans = this._humans.filter((h) => h.id !== target.id());
    this._humans.push(updatedChosenInfo);
    this._nations = this._nations.filter(
      (n) => n.playerInfo.id !== target.id(),
    );
  }

  clearHumanPlayer(player: Player | PlayerID): void {
    const target = typeof player === "string" ? this.player(player) : player;
    const pInfo = target.info();
    const updatedBotInfo = new PlayerInfo(
      pInfo.name,
      PlayerType.Nation,
      null,
      pInfo.id,
      false,
      pInfo.clanTag,
      pInfo.friends,
      pInfo.teamIndex,
      pInfo.nationFlag,
    );
    target.setPlayerInfo(updatedBotInfo);
    target.markDisconnected(false);

    this._humans = this._humans.filter((h) => h.id !== target.id());
  }

  clearOtherHumans(keptPlayer: Player | PlayerID): void {
    const target =
      typeof keptPlayer === "string" ? this.player(keptPlayer) : keptPlayer;
    this._humans = this._humans.filter((h) => h.id === target.id());
  }

  convertHumanToNation(player: Player | PlayerID, gameID: GameID): Execution {
    const target = typeof player === "string" ? this.player(player) : player;
    this.clearHumanPlayer(target);

    this._nations = this._nations.filter(
      (n) => n.playerInfo.id !== target.id(),
    );
    const spawnTile = target.spawnTile();
    const spawnCell =
      spawnTile !== undefined ? this.cell(spawnTile) : undefined;
    const nation = new Nation(spawnCell, target.info());
    this._nations.push(nation);

    const nationExec = new NationExecution(gameID, nation);
    this.addExecution(nationExec);
    return nationExec;
  }

  applySingleplayerConfig(difficulty?: Difficulty): void {
    this.config().setGameType(GameType.Singleplayer);
    if (difficulty !== undefined) {
      this.config().setDifficulty(difficulty);
    }
    for (const exec of this.executions()) {
      if (exec instanceof SpawnTimerExecution) {
        this.removeExecution(exec);
      } else if (
        difficulty !== undefined &&
        exec instanceof NationExecution &&
        exec.isActive() &&
        exec.isInitialized()
      ) {
        exec.refreshDifficulty();
      }
    }
  }

  playerView(id: PlayerID): Player {
    return this.player(id);
  }

  /**
   * A scenario bundle's players must all be ones the API screened, so an
   * execution that adds players is one a restored snapshot can bring a new
   * name in by: readSnapshotHeader lists their players (executionPlayerIDs)
   * for the client's checkSnapshotNations. tests/core/snapshot/PlayerAdders
   * fails when another execution starts calling this.
   */
  addPlayer(playerInfo: PlayerInfo, team: Team | null = null): Player {
    const player = new PlayerImpl(
      this,
      this.nextPlayerID,
      playerInfo,
      this.config().startManpower(playerInfo),
      team ?? this.maybeAssignTeam(playerInfo),
    );
    this._playersBySmallID.push(player);
    this.nextPlayerID++;
    this._players.set(playerInfo.id, player);
    return player;
  }

  /**
   * A nation with no spawn cell, which gets its land some other way: the
   * scenario editor's set_owner, or Crowd Control's rebels.
   */
  addNation(info: PlayerInfo, team: Team | null = null): Player {
    const player = this.addPlayer(info, team);
    this._nations.push(new Nation(undefined, info));
    return player;
  }

  /**
   * Scenario editor: deletes the nation's structures, warships and
   * alliances, frees its land and forgets its id. Its small id stays
   * taken, so what is left is a dead player that no longer appears under
   * its id or among the nations.
   */
  removeNation(nation: Player): void {
    for (const alliance of nation.alliances()) this.detachAlliance(alliance);
    for (const unit of [...nation.units()]) unit.delete(false);
    for (const tile of [...nation.tiles()]) this.relinquish(tile);
    this._players.delete(nation.id());
    this._nations = this._nations.filter(
      (n) => n.playerInfo.id !== nation.id(),
    );
  }

  /**
   * Scenario editor: brings back a nation removeNation removed, under its
   * id and small id, as a new nation would start.
   */
  restoreNation(info: PlayerInfo): void {
    const nation = this._playersBySmallID.find((p) => p.id() === info.id);
    if (!(nation instanceof PlayerImpl) || this._players.has(info.id)) {
      throw new Error(`no removed nation ${info.id}`);
    }
    nation.setPlayerInfo(info);
    nation.setTroops(this.config().startManpower(info));
    nation.setGold(this.config().startingGold(info));
    nation.setPlayable(false);
    this._players.set(info.id, nation);
    this._nations.push(new Nation(undefined, info));
  }

  /** Scenario editor: renames a nation or changes its flag. */
  setNationInfo(nation: Player, info: PlayerInfo): void {
    nation.setPlayerInfo(info);
    // The nation and its player share one PlayerInfo, as in a new game.
    this._nations = this._nations.map((n) =>
      n.playerInfo.id === info.id ? new Nation(n.spawnCell, info) : n,
    );
  }

  private maybeAssignTeam(player: PlayerInfo): Team | null {
    if (this._config.gameConfig().gameMode !== GameMode.Team) {
      return null;
    }
    if (player.playerType === PlayerType.Bot) {
      return this.botTeam;
    }
    const rand = simpleHash(player.id);
    return this.playerTeams[rand % this.playerTeams.length];
  }

  player(id: PlayerID): Player {
    const player = this._players.get(id);
    if (player === undefined) {
      throw new Error(`Player with id ${id} not found`);
    }
    return player;
  }

  playerByClientID(id: ClientID): Player | null {
    for (const [, player] of this._players) {
      if (player.clientID() === id) {
        return player;
      }
    }
    return null;
  }

  isOnMap(cell: Cell): boolean {
    return (
      cell.x >= 0 &&
      cell.x < this._width &&
      cell.y >= 0 &&
      cell.y < this._height
    );
  }

  neighborsWithDiag(tile: TileRef): TileRef[] {
    const x = this.x(tile);
    const y = this.y(tile);
    const ns: TileRef[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        if (dx === 0 && dy === 0) continue; // Skip the center tile
        const newX = x + dx;
        const newY = y + dy;
        if (
          newX >= 0 &&
          newX < this._width &&
          newY >= 0 &&
          newY < this._height
        ) {
          ns.push(this._map.ref(newX, newY));
        }
      }
    }
    return ns;
  }

  // Zero-allocation neighbor iteration for performance-critical code
  forEachNeighborWithDiag(
    tile: TileRef,
    callback: (neighbor: TileRef) => void,
  ): void {
    this._map.forEachNeighborWithDiag(tile, callback);
  }

  conquer(owner: PlayerImpl, tile: TileRef): void {
    if (!this.isLand(tile)) {
      throw Error(`cannot conquer water`);
    }
    if (this.isImpassable(tile)) {
      throw Error(`cannot conquer impassable terrain`);
    }
    const previousOwner = this.owner(tile) as TerraNullius | PlayerImpl;
    if (previousOwner.isPlayer()) {
      previousOwner._lastTileChange = this._ticks;
      previousOwner._tileChangeVersion++;
      previousOwner._tiles.delete(tile);
      previousOwner._borderTiles.delete(tile);
    }
    this._territoryVersion++;
    this._map.setOwnerID(tile, owner.smallID());
    owner._tiles.add(tile);
    // General XP for expansion (fatia 4): 1 XP per N tiles taken after
    // the spawn phase, capped per source in awardGeneralXp. The counter
    // keeps this to one increment on the hot path.
    if (
      !this.inSpawnPhase() &&
      previousOwner !== owner &&
      this._config.generalEnabled() &&
      (owner.type() === PlayerType.Human || owner.type() === PlayerType.Nation)
    ) {
      owner._generalTileCounter++;
      if (owner._generalTileCounter >= GENERAL_XP_AWARDS.tilesPerExpansionXp) {
        owner._generalTileCounter = 0;
        owner.awardGeneralXp(1, "expansion");
      }
    }
    owner._lastTileChange = this._ticks;
    owner._tileChangeVersion++;
    this.updateBorders(tile);
    this._map.setFallout(tile, false);
    this.recordTileUpdate(tile);
  }

  relinquish(tile: TileRef) {
    if (!this.hasOwner(tile)) {
      throw new Error(`Cannot relinquish tile because it is unowned`);
    }
    if (this.isWater(tile)) {
      throw new Error("Cannot relinquish water");
    }

    const previousOwner = this.owner(tile) as PlayerImpl;
    previousOwner._lastTileChange = this._ticks;
    previousOwner._tileChangeVersion++;
    previousOwner._tiles.delete(tile);
    previousOwner._borderTiles.delete(tile);

    this._territoryVersion++;
    this._map.setOwnerID(tile, 0);
    this.updateBorders(tile);
    this.recordTileUpdate(tile);
  }

  // Reusable neighbor buffer to avoid closures/allocation in updateBorders.
  private borderNbuf: TileRef[] = [0, 0, 0, 0];

  private updateBorders(tile: TileRef) {
    this.updateBorderStatus(tile);
    const numNeighbors = this._map.neighbors4(tile, this.borderNbuf);
    for (let i = 0; i < numNeighbors; i++) {
      this.updateBorderStatus(this.borderNbuf[i]);
    }
  }

  private updateBorderStatus(t: TileRef): void {
    if (!this._map.hasOwner(t)) {
      return;
    }
    const owner = this.owner(t) as PlayerImpl;
    if (this._map.isBorder(t)) {
      owner._borderTiles.add(t);
    } else {
      owner._borderTiles.delete(t);
    }
  }

  target(targeter: Player, target: Player) {
    this.addUpdate({
      type: GameUpdateType.TargetPlayer,
      playerID: targeter.smallID(),
      targetID: target.smallID(),
    });
  }

  public breakAlliance(breaker: Player, alliance: MutableAlliance) {
    let other: Player;
    if (alliance.requestor() === breaker) {
      other = alliance.recipient();
    } else {
      other = alliance.requestor();
    }
    if (!breaker.isAlliedWith(other)) {
      throw new Error(
        `${breaker} not allied with ${other}, cannot break alliance`,
      );
    }
    const duration = this._ticks - alliance.createdAt();
    if (!other.isTraitor() && !other.isDisconnected()) {
      breaker.markTraitor();
      // Only a real betrayal counts as being betrayed. Gated on the same
      // condition as markTraitor so that a teammate dropping their connection
      // is not recorded as having stabbed anyone in the back.
      this.stats().allianceEnded(other, duration, "brokenByOther");
      if (this.config().strongDiplomacy()) {
        // The victim remembers: nation AIs price this into future
        // alliance/treaty/war decisions (fatia 3).
        this.recordBetrayal(other, breaker);
        other.updateRelation(breaker, -50);
      }
    } else {
      // No traitor mark (ally was traitor/disconnected), but breaking an
      // alliance still costs public reputation under strong diplomacy.
      if (this.config().strongDiplomacy()) {
        breaker.addReputationPenalty(10);
      }
      this.stats().allianceEnded(other, duration, null);
    }
    // The breaker's side is already counted by betray(); this call is only
    // here so their longest-held maximum still sees this alliance.
    this.stats().allianceEnded(breaker, duration, null);

    this.detachAlliance(alliance);

    this.addUpdate({
      type: GameUpdateType.BrokeAlliance,
      traitorID: breaker.smallID(),
      betrayedID: other.smallID(),
      allianceID: alliance.id(),
    });
  }

  public expireAlliance(alliance: Alliance) {
    const p1Set = new Set(alliance.recipient().alliances());
    const alliances = alliance
      .requestor()
      .alliances()
      .filter((a) => p1Set.has(a));
    if (alliances.length !== 1) {
      throw new Error(
        `cannot expire alliance: must have exactly one alliance, have ${alliances.length}`,
      );
    }
    const expiring = alliances[0];
    const duration = this._ticks - expiring.createdAt();
    this.stats().allianceEnded(expiring.requestor(), duration, "expired");
    this.stats().allianceEnded(expiring.recipient(), duration, "expired");
    // General XP: an alliance kept to its natural expiry (fatia 4).
    expiring
      .requestor()
      .awardGeneralXp(GENERAL_XP_AWARDS.allianceKept, "diplomacy");
    expiring
      .recipient()
      .awardGeneralXp(GENERAL_XP_AWARDS.allianceKept, "diplomacy");
    // Living reputation: keeping an alliance to expiry earns
    // trust credit on both sides (strong diplomacy only).
    if (this.config().strongDiplomacy()) {
      expiring.requestor().addReputationCredit(ALLIANCE_KEPT_REPUTATION_CREDIT);
      expiring.recipient().addReputationCredit(ALLIANCE_KEPT_REPUTATION_CREDIT);
    }
    this.detachAlliance(expiring);
    this.addUpdate({
      type: GameUpdateType.AllianceExpired,
      player1ID: alliance.requestor().smallID(),
      player2ID: alliance.recipient().smallID(),
    });
  }

  public removeAlliancesByPlayerSilently(player: Player): void {
    // Snapshot — detachAlliance reassigns the player's _alliances as it goes.
    const removed = [...(player as PlayerImpl)._alliances];
    for (const alliance of removed) {
      // Elimination is the fourth way an alliance ends, and in practice the
      // commonest. Nobody betrayed and nothing expired, so no counter moves;
      // the null counter is here purely so both sides' longest-held maximum
      // still sees the alliance. Without this the survivor's longest held
      // would silently read 0 from an alliance that ran the whole game, and
      // recordAlliancesAtEnd cannot pick it up either — by then it is
      // already detached.
      const duration = this._ticks - alliance.createdAt();
      this.stats().allianceEnded(alliance.requestor(), duration, null);
      this.stats().allianceEnded(alliance.recipient(), duration, null);
      this.detachAlliance(alliance);
    }
  }

  /** Remove an alliance from both participants' per-player alliance lists. */
  private detachAlliance(alliance: Alliance): void {
    const requestor = alliance.requestor() as PlayerImpl;
    const recipient = alliance.recipient() as PlayerImpl;
    requestor._alliances = requestor._alliances.filter((a) => a !== alliance);
    recipient._alliances = recipient._alliances.filter((a) => a !== alliance);
  }

  public isSpawnImmunityActive(): boolean {
    return (
      this.inSpawnPhase() ||
      this.ticksSinceStart() < this.config().spawnImmunityDuration()
    );
  }

  public elapsedGameSeconds(): number {
    return this.ticksSinceStart() / 10;
  }

  public isNationSpawnImmunityActive(): boolean {
    return (
      this.inSpawnPhase() ||
      this.ticksSinceStart() < this.config().nationSpawnImmunityDuration()
    );
  }

  // --- Strong diplomacy (MVP fatia 1) ---

  private pairIds(a: Player, b: Player): { a: number; b: number } {
    return a.smallID() < b.smallID()
      ? { a: a.smallID(), b: b.smallID() }
      : { a: b.smallID(), b: a.smallID() };
  }

  private warKey(a: Player, b: Player): string {
    const pair = this.pairIds(a, b);
    return `${pair.a}:${pair.b}`;
  }

  private static isRealPlayer(player: Player): boolean {
    return (
      player.type() === PlayerType.Human || player.type() === PlayerType.Nation
    );
  }

  warState(a: Player, b: Player): WarState | null {
    const war = this._wars.get(this.warKey(a, b));
    if (war === undefined) return null;
    return {
      declarerSmallID: war.declarerSmallID,
      declaredAt: war.declaredAt,
      activeAt: war.activeAt,
      active: this._ticks >= war.activeAt,
    };
  }

  isWarActive(a: Player, b: Player): boolean {
    return this.warState(a, b)?.active ?? false;
  }

  isBirthShieldProtected(player: Player): boolean {
    return (
      this.config().strongDiplomacy() &&
      GameImpl.isRealPlayer(player) &&
      (this.inSpawnPhase() ||
        this.ticksSinceStart() < this.config().birthShieldTicks())
    );
  }

  attemptDiplomaticAttack(attacker: Player, target: Player): DiplomacyAttempt {
    this._diplomacyVersion++;
    if (
      !this.config().strongDiplomacy() ||
      attacker === target ||
      attacker.isOnSameTeam(target) ||
      !GameImpl.isRealPlayer(target)
    ) {
      return "allowed";
    }
    if (this.isBirthShieldProtected(target)) {
      if (attacker.type() === PlayerType.Human) {
        this.displayMessage(
          "events_display.attack_blocked_shield",
          MessageType.ATTACK_BLOCKED,
          attacker.id(),
          undefined,
          { name: target.displayName() },
          undefined,
          target.id(),
        );
      }
      return "shield";
    }
    if (!GameImpl.isRealPlayer(attacker)) {
      // Tribes keep the classic rules beyond the birth shield above:
      // they neither declare war nor hold reputation.
      return "allowed";
    }
    if (attacker.isAlliedWith(target)) {
      // Surprise attack on an ally (nuke/MIRV path; land attacks are
      // blocked as friendly before reaching here). Allowed, but the
      // alliance break that follows marks the attacker a traitor and
      // drops their reputation; the war is active immediately.
      this._wars.set(this.warKey(attacker, target), {
        ...this.pairIds(attacker, target),
        declarerSmallID: attacker.smallID(),
        declaredAt: this._ticks,
        activeAt: this._ticks,
      });
      this.chainAllyWars(attacker, target, true, this._ticks);
      return "betrayal";
    }
    if (this.treatyState(attacker, target) !== null) {
      // Attacking a treaty partner breaks the treaty in public: heavy
      // reputation cost, the treaty ends, war is declared — and the
      // attack itself is still blocked by the warning window, so a
      // treaty can never be broken by surprise damage. The victim,
      // though, holds total just cause from this moment and may
      // retaliate with no warning at all (recordBetrayal in
      // breakTreaty); the warning now only restrains the breaker.
      this.breakTreaty(attacker, target);
      return "treatyBroken";
    }
    const existing = this._wars.get(this.warKey(attacker, target));
    if (existing !== undefined) {
      if (this._ticks >= existing.activeAt) return "allowed";
      if (
        this.hasBetrayalRetaliation(attacker, target) ||
        this.isBetrayalExposed(target)
      ) {
        // The betrayed side strikes back inside the warning window,
        // and so may anyone else while the target is exposed for
        // betrayal: the war goes active immediately, no waiting.
        // Directional — the betrayer attacking again in the same
        // window gets no such benefit (their target is not the
        // exposed one) and stays blocked below.
        existing.activeAt = this._ticks;
        this._betrayalRetaliations.delete(
          `${attacker.smallID()}:${target.smallID()}`,
        );
        return "allowed";
      }
      if (attacker.type() === PlayerType.Human) {
        this.displayMessage(
          "events_display.attack_blocked_warning",
          MessageType.ATTACK_BLOCKED,
          attacker.id(),
          undefined,
          {
            name: target.displayName(),
            seconds: Math.ceil(
              ((existing.activeAt - this._ticks) * this.config().msPerTick()) /
                1000,
            ),
          },
          undefined,
          target.id(),
        );
      }
      return "warning";
    }
    if (
      this.hasBetrayalRetaliation(attacker, target) ||
      this.isBetrayalExposed(target)
    ) {
      // Total just cause (broken alliance/treaty against the
      // attacker), or the target is exposed for betraying someone
      // else: no declaration wait at all — the war is active this
      // tick and the attack lands, at no reputation cost to the
      // attacker. This is not the ultimatum just cause, which only
      // shortens the warning to 15s. Allies/treaty partners of the
      // betrayer never reach here (handled above): attacking them
      // is their own betrayal, with its own cost and exposure.
      this._betrayalRetaliations.delete(
        `${attacker.smallID()}:${target.smallID()}`,
      );
      this.registerWarDeclaration(attacker, target, true);
      return "allowed";
    }
    // No war yet: this attempt is the declaration. The attack itself is
    // blocked; both sides get the warning window to prepare or negotiate.
    // A deliberate unprovoked declaration costs reputation (living
    // reputation); registerWarDeclaration waives it for just cause
    // and against a known aggressor.
    this.registerWarDeclaration(
      attacker,
      target,
      false,
      true,
      undefined,
      OFFENSIVE_WAR_REPUTATION_COST,
    );
    return "declared";
  }

  /**
   * Record a declaration and notify both sides (shared by both
   * paths). `immediate` is total just cause after a betrayal: zero
   * warning, the war is active on declaration.
   */
  private registerWarDeclaration(
    declarer: Player,
    target: Player,
    immediate = false,
    chain = true,
    forcedActiveAt?: Tick,
    reputationCost = 0,
  ): void {
    // A declaration moots any pending ultimatum between the pair.
    this._ultimatums.delete(this.warKey(declarer, target));
    // Living reputation: a deliberate unprovoked declaration
    // costs the declarer, unless they hold ultimatum just cause
    // (the target was warned in writing) or the target is
    // already a known aggressor (reputation below the threshold:
    // the map punishing them is not aggression). Ally-defense
    // chain declarations and treaty/alliance breaks pass 0 here
    // — those already carry their own (or no) price.
    if (
      reputationCost > 0 &&
      !immediate &&
      !this.hasUltimatumJustCause(declarer, target) &&
      target.reputation() >= LOW_REPUTATION_THRESHOLD
    ) {
      declarer.addReputationPenalty(reputationCost);
    }
    // Just cause (refused/expired ultimatum) shortens the warning:
    // the target was warned already, in writing, with a deadline.
    let warningTicks = immediate
      ? 0
      : this.config().warDeclarationWarningTicks();
    if (this.hasUltimatumJustCause(declarer, target)) {
      if (!immediate) {
        warningTicks = Math.min(
          warningTicks,
          this.config().ultimatumReducedWarningTicks(),
        );
      }
      this._ultimatumJustCauses.delete(this.warKey(declarer, target));
    }
    // Chain declarations inherit the ORIGINAL declaration's
    // activeAt exactly (mesmo aviso): every war in the chain
    // unlocks on the same tick, whatever just-cause shortening
    // the ally might separately hold.
    const activeAt = forcedActiveAt ?? this._ticks + warningTicks;
    this._wars.set(this.warKey(declarer, target), {
      ...this.pairIds(declarer, target),
      declarerSmallID: declarer.smallID(),
      declaredAt: this._ticks,
      activeAt,
    });
    const seconds = Math.round(
      ((activeAt - this._ticks) * this.config().msPerTick()) / 1000,
    );
    this.displayMessage(
      "events_display.war_declared_outgoing",
      MessageType.WAR_DECLARED,
      declarer.id(),
      undefined,
      { name: target.displayName(), seconds },
      undefined,
      target.id(),
    );
    this.displayMessage(
      "events_display.war_declared_incoming",
      MessageType.WAR_DECLARED,
      target.id(),
      undefined,
      { name: declarer.displayName(), seconds },
      undefined,
      declarer.id(),
    );
    target.updateRelation(declarer, -50);
    if (chain) this.chainAllyWars(declarer, target, immediate, activeAt);
  }

  /**
   * Alliance chain (2026-12-29): declaring war on a nation pulls
   * its BOT allies into the war against the aggressor — only
   * direct allies of the victim, never allies-of-allies, so the
   * chain cannot cascade across the map. Human allies are only
   * notified and decide for themselves; nothing is automatic for
   * a real player. The chained declarations keep strong
   * diplomacy: same warning window as the original declaration
   * (zero only when the original was total just cause / the
   * aggressor is exposed for betrayal), no reputation cost for
   * defending an ally, a treaty with the aggressor is honored
   * (that ally stays out), and a birth-shielded aggressor cannot
   * be declared on. An ally already at war with, allied to, or
   * teamed with the aggressor is skipped.
   *
   * Strength gate (slice C, item 5): a bot ally only auto-joins
   * if it is strong enough to fight (see DiplomacyRules.
   * chainJoiners) — at least 10% of the aggressor's effective
   * strength alone, and either 25% alone or a defending bloc
   * that at least matches the aggressor. A 1%-troops ally stays
   * out instead of suiciding; it may still declare later on its
   * own initiative. Human allies are notified regardless of
   * strength and decide for themselves.
   */
  private chainAllyWars(
    aggressor: Player,
    victim: Player,
    immediate: boolean,
    activeAt: Tick = 0,
  ): void {
    if (!this.config().strongDiplomacy()) return;
    const allies = [...victim.allies()].sort(
      (a, b) => a.smallID() - b.smallID(),
    );
    // Effective strength: troops discounted by other active wars
    // (the war being chained into does not count against anyone).
    // Counted straight from _wars, not the per-tick list cache,
    // so the gate is identical on every client.
    const originKey = this.warKey(aggressor, victim);
    const strengthOf = (player: Player): number => {
      let otherActiveWars = 0;
      for (const [key, war] of this._wars) {
        if (key === originKey || this._ticks < war.activeAt) continue;
        if (war.a === player.smallID() || war.b === player.smallID()) {
          otherActiveWars++;
        }
      }
      return chainStrength(player.troops(), otherActiveWars);
    };
    const candidates = allies
      .filter(
        (ally) =>
          ally !== aggressor &&
          ally !== victim &&
          ally.isAlive() &&
          ally.type() === PlayerType.Nation &&
          !ally.isOnSameTeam(aggressor) &&
          !ally.isAlliedWith(aggressor) &&
          !this._wars.has(this.warKey(ally, aggressor)) &&
          this.treatyState(ally, aggressor) === null,
      )
      .map((ally) => ({ ally, strength: strengthOf(ally) }));
    const joiners = chainJoiners(
      strengthOf(aggressor),
      strengthOf(victim),
      candidates,
    );
    for (const ally of allies) {
      if (ally === aggressor || ally === victim || !ally.isAlive()) continue;
      if (ally.isOnSameTeam(aggressor) || ally.isAlliedWith(aggressor)) {
        continue;
      }
      if (ally.type() === PlayerType.Human) {
        // Real players decide for themselves: warn, never auto-join.
        this.displayMessage(
          "events_display.war_declared_ally",
          MessageType.WAR_DECLARED,
          ally.id(),
          undefined,
          {
            name: aggressor.displayName(),
            ally: victim.displayName(),
            seconds: Math.max(
              0,
              Math.round(
                ((activeAt - this._ticks) * this.config().msPerTick()) / 1000,
              ),
            ),
          },
          undefined,
          aggressor.id(),
        );
        continue;
      }
      if (ally.type() !== PlayerType.Nation) continue;
      if (this._wars.has(this.warKey(ally, aggressor))) continue;
      if (this.treatyState(ally, aggressor) !== null) continue;
      if (this.isBirthShieldProtected(aggressor)) continue;
      // No suicide: too weak to fight this aggressor, stays out.
      if (!joiners.has(ally)) continue;
      this.registerWarDeclaration(
        ally,
        aggressor,
        immediate || this.isBetrayalExposed(aggressor),
        false,
        // Mesmo aviso: unlocks with the original declaration —
        // unless the aggressor is exposed for betrayal, which
        // drops the warning for everyone (existing rule).
        this.isBetrayalExposed(aggressor) ? this._ticks : activeAt,
      );
      this.displayMessage(
        "events_display.war_ally_joined",
        MessageType.WAR_DECLARED,
        victim.id(),
        undefined,
        { name: ally.displayName(), ally: aggressor.displayName() },
        undefined,
        ally.id(),
      );
    }
  }

  /** Both sides real, alive, not teammates/allies, rules on. */
  private diplomacyPairApplies(a: Player, b: Player): boolean {
    return (
      this.config().strongDiplomacy() &&
      a !== b &&
      GameImpl.isRealPlayer(a) &&
      GameImpl.isRealPlayer(b) &&
      a.isAlive() &&
      b.isAlive() &&
      !a.isOnSameTeam(b) &&
      !a.isAlliedWith(b)
    );
  }

  declareWar(declarer: Player, target: Player): boolean {
    this._diplomacyVersion++;
    if (!this.diplomacyPairApplies(declarer, target)) return false;
    const existingWar = this._wars.get(this.warKey(declarer, target));
    if (existingWar !== undefined) {
      // Declaring inside the warning window normally does nothing —
      // except for the betrayed side, whose total just cause ends
      // the wait on the spot (the treaty-break window restrains
      // only the breaker).
      if (
        this._ticks < existingWar.activeAt &&
        (this.hasBetrayalRetaliation(declarer, target) ||
          this.isBetrayalExposed(target))
      ) {
        existingWar.activeAt = this._ticks;
        this._betrayalRetaliations.delete(
          `${declarer.smallID()}:${target.smallID()}`,
        );
        return true;
      }
      return false;
    }
    if (this.isBirthShieldProtected(target)) {
      if (declarer.type() === PlayerType.Human) {
        this.displayMessage(
          "events_display.attack_blocked_shield",
          MessageType.ATTACK_BLOCKED,
          declarer.id(),
          undefined,
          { name: target.displayName() },
          undefined,
          target.id(),
        );
      }
      return false;
    }
    if (this.treatyState(declarer, target) !== null) {
      // Declaring war on a treaty partner is breaking the treaty:
      // heavy reputation cost, then the normal warning window (for
      // the breaker; the victim may retaliate immediately).
      this.breakTreaty(declarer, target);
      return true;
    }
    if (
      this.hasBetrayalRetaliation(declarer, target) ||
      this.isBetrayalExposed(target)
    ) {
      // Total just cause, or the target is exposed for betrayal:
      // declaring on the betrayer needs no warning, whoever you are.
      this._betrayalRetaliations.delete(
        `${declarer.smallID()}:${target.smallID()}`,
      );
      this.registerWarDeclaration(declarer, target, true);
      return true;
    }
    // Deliberate declaration: reputation cost (waived inside for
    // ultimatum just cause / a known-aggressor target).
    this.registerWarDeclaration(
      declarer,
      target,
      false,
      true,
      undefined,
      OFFENSIVE_WAR_REPUTATION_COST,
    );
    return true;
  }

  /** Reputation cost of breaking a non-aggression treaty early. */
  static readonly TREATY_BREAK_REPUTATION_COST = 30;

  /**
   * Break the pair's treaty: ends it, costs the breaker reputation,
   * records the betrayal in the victim's memory, and declares war
   * (warning window included). Caller checks a treaty exists.
   */
  private breakTreaty(breaker: Player, victim: Player): void {
    this._treaties.delete(this.warKey(breaker, victim));
    this._treatyProposals.delete(this.warKey(breaker, victim));
    breaker.addReputationPenalty(GameImpl.TREATY_BREAK_REPUTATION_COST);
    this.recordBetrayal(victim, breaker);
    victim.updateRelation(breaker, -50);
    this.displayMessage(
      "events_display.treaty_broken_outgoing",
      MessageType.TREATY,
      breaker.id(),
      undefined,
      {
        name: victim.displayName(),
        cost: GameImpl.TREATY_BREAK_REPUTATION_COST,
      },
      undefined,
      victim.id(),
    );
    this.displayMessage(
      "events_display.treaty_broken_incoming",
      MessageType.TREATY,
      victim.id(),
      undefined,
      { name: breaker.displayName() },
      undefined,
      breaker.id(),
    );
    this.registerWarDeclaration(breaker, victim);
  }

  private recordBetrayal(victim: Player, betrayer: Player): void {
    const key = `${victim.smallID()}:${betrayer.smallID()}`;
    this._betrayalsAgainst.set(key, (this._betrayalsAgainst.get(key) ?? 0) + 1);
    // Total just cause: the victim may retaliate with no warning.
    this._betrayalRetaliations.set(key, this._ticks);
    // And the shield falls for everyone: the betrayer is exposed
    // to immediate, cost-free war from any real player for the
    // exposure window. A fresh betrayal refreshes it.
    this._betrayalExposure.set(
      betrayer.smallID(),
      this._ticks + this.config().betrayalExposureTicks(),
    );
  }

  betrayalExposedUntil(player: Player): Tick {
    if (!this.config().strongDiplomacy()) return 0;
    const until = this._betrayalExposure.get(player.smallID()) ?? 0;
    return this._ticks < until ? until : 0;
  }

  isBetrayalExposed(player: Player): boolean {
    return this.betrayalExposedUntil(player) > 0;
  }

  betrayalsAgainst(victim: Player, betrayer: Player): number {
    return (
      this._betrayalsAgainst.get(`${victim.smallID()}:${betrayer.smallID()}`) ??
      0
    );
  }

  hasBetrayalRetaliation(victim: Player, betrayer: Player): boolean {
    return this._betrayalRetaliations.has(
      `${victim.smallID()}:${betrayer.smallID()}`,
    );
  }

  /** Reconciliation (peace / treaty / alliance) ends just cause both ways. */
  private clearBetrayalRetaliations(a: Player, b: Player): void {
    this._betrayalRetaliations.delete(`${a.smallID()}:${b.smallID()}`);
    this._betrayalRetaliations.delete(`${b.smallID()}:${a.smallID()}`);
  }

  peaceProposal(a: Player, b: Player): PeaceProposalState | null {
    const proposal = this._peaceProposals.get(this.warKey(a, b));
    if (proposal === undefined) return null;
    if (this._ticks >= proposal.expiresAt) return null;
    return {
      proposerSmallID: proposal.proposerSmallID,
      proposedAt: proposal.proposedAt,
      expiresAt: proposal.expiresAt,
    };
  }

  /** One-pass diplomacy list index for this tick (see cache field). */
  private diplomacyLists(): NonNullable<GameImpl["_diplomacyListCache"]> {
    const cached = this._diplomacyListCache;
    if (
      cached !== null &&
      cached.tick === this._ticks &&
      cached.version === this._diplomacyVersion
    ) {
      return cached;
    }
    const push = <T>(map: Map<number, T[]>, id: number, value: T) => {
      const list = map.get(id);
      if (list) list.push(value);
      else map.set(id, [value]);
    };
    const wars = new Map<number, { other: Player; war: WarState }[]>();
    for (const war of this._wars.values()) {
      const state: WarState = {
        declarerSmallID: war.declarerSmallID,
        declaredAt: war.declaredAt,
        activeAt: war.activeAt,
        active: this._ticks >= war.activeAt,
      };
      push(wars, war.a, {
        other: this.playerBySmallID(war.b) as Player,
        war: state,
      });
      push(wars, war.b, {
        other: this.playerBySmallID(war.a) as Player,
        war: state,
      });
    }
    const treaties = new Map<
      number,
      { other: Player; treaty: TreatyState }[]
    >();
    for (const treaty of this._treaties.values()) {
      if (this._ticks >= treaty.expiresAt) continue;
      const state: TreatyState = {
        startedAt: treaty.startedAt,
        expiresAt: treaty.expiresAt,
      };
      push(treaties, treaty.a, {
        other: this.playerBySmallID(treaty.b) as Player,
        treaty: state,
      });
      push(treaties, treaty.b, {
        other: this.playerBySmallID(treaty.a) as Player,
        treaty: state,
      });
    }
    const treatyProposals = new Map<
      number,
      { other: Player; proposal: TreatyProposalState }[]
    >();
    for (const proposal of this._treatyProposals.values()) {
      if (this._ticks >= proposal.expiresAt) continue;
      const state: TreatyProposalState = {
        proposerSmallID: proposal.proposerSmallID,
        proposedAt: proposal.proposedAt,
        expiresAt: proposal.expiresAt,
      };
      push(treatyProposals, proposal.a, {
        other: this.playerBySmallID(proposal.b) as Player,
        proposal: state,
      });
      push(treatyProposals, proposal.b, {
        other: this.playerBySmallID(proposal.a) as Player,
        proposal: state,
      });
    }
    const ultimatums = new Map<
      number,
      { other: Player; ultimatum: UltimatumState }[]
    >();
    for (const ultimatum of this._ultimatums.values()) {
      if (this._ticks >= ultimatum.expiresAt) continue;
      const state: UltimatumState = {
        issuerSmallID: ultimatum.issuerSmallID,
        demandGold: ultimatum.demandGold,
        issuedAt: ultimatum.issuedAt,
        expiresAt: ultimatum.expiresAt,
      };
      push(ultimatums, ultimatum.a, {
        other: this.playerBySmallID(ultimatum.b) as Player,
        ultimatum: state,
      });
      push(ultimatums, ultimatum.b, {
        other: this.playerBySmallID(ultimatum.a) as Player,
        ultimatum: state,
      });
    }
    const embargoes = new Map<number, Player[]>();
    for (const key of this._diplomaticEmbargoes.keys()) {
      const sep = key.indexOf(":");
      push(
        embargoes,
        Number(key.slice(0, sep)),
        this.playerBySmallID(Number(key.slice(sep + 1))) as Player,
      );
    }
    // Deterministic order regardless of map insertion history.
    const byOther = (x: { other: Player }, y: { other: Player }): number =>
      x.other.smallID() - y.other.smallID();
    for (const list of wars.values()) list.sort(byOther);
    for (const list of treaties.values()) list.sort(byOther);
    for (const list of treatyProposals.values()) list.sort(byOther);
    for (const list of ultimatums.values()) list.sort(byOther);
    for (const list of embargoes.values())
      list.sort((x, y) => x.smallID() - y.smallID());
    const built = {
      tick: this._ticks,
      version: this._diplomacyVersion,
      wars,
      treaties,
      treatyProposals,
      ultimatums,
      embargoes,
    };
    this._diplomacyListCache = built;
    return built;
  }

  warsOf(player: Player): { other: Player; war: WarState }[] {
    return [...(this.diplomacyLists().wars.get(player.smallID()) ?? [])];
  }

  incomingPeaceProposals(
    player: Player,
  ): { proposer: Player; proposal: PeaceProposalState }[] {
    const out: { proposer: Player; proposal: PeaceProposalState }[] = [];
    const me = player.smallID();
    for (const proposal of this._peaceProposals.values()) {
      if (proposal.proposerSmallID === me) continue;
      if (this._ticks >= proposal.expiresAt) continue;
      if (proposal.a !== me && proposal.b !== me) continue;
      out.push({
        proposer: this.playerBySmallID(proposal.proposerSmallID) as Player,
        proposal: {
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        },
      });
    }
    out.sort((x, y) => x.proposer.smallID() - y.proposer.smallID());
    return out;
  }

  proposePeace(proposer: Player, recipient: Player): boolean {
    this._diplomacyVersion++;
    if (!this.diplomacyPairApplies(proposer, recipient)) return false;
    if (!this._wars.has(this.warKey(proposer, recipient))) return false;
    const pending = this.peaceProposal(proposer, recipient);
    if (pending !== null) {
      // The other side already offered: proposing back accepts it, the
      // same mutual-offer rule alliance requests use.
      if (pending.proposerSmallID === recipient.smallID()) {
        return this.acceptPeace(proposer, recipient);
      }
      return false;
    }
    this._peaceProposals.set(this.warKey(proposer, recipient), {
      ...this.pairIds(proposer, recipient),
      proposerSmallID: proposer.smallID(),
      proposedAt: this._ticks,
      expiresAt: this._ticks + this.config().peaceProposalDurationTicks(),
    });
    this.displayMessage(
      "events_display.peace_proposed_outgoing",
      MessageType.PEACE,
      proposer.id(),
      undefined,
      { name: recipient.displayName() },
      undefined,
      recipient.id(),
    );
    this.displayMessage(
      "events_display.peace_proposed_incoming",
      MessageType.PEACE,
      recipient.id(),
      undefined,
      { name: proposer.displayName() },
      undefined,
      proposer.id(),
    );
    return true;
  }

  acceptPeace(accepter: Player, proposer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.peaceProposal(accepter, proposer);
    if (pending === null || pending.proposerSmallID !== proposer.smallID()) {
      return false;
    }
    const war = this._wars.get(this.warKey(accepter, proposer));
    if (war === undefined) return false;
    const warWasActive = this._ticks >= war.activeAt;
    this._wars.delete(this.warKey(accepter, proposer));
    if (warWasActive) {
      // General XP: ending an active war by agreement (fatia 4). Peace
      // inside the warning window earns nothing, so declare/peace
      // cycling cannot farm it.
      accepter.awardGeneralXp(GENERAL_XP_AWARDS.peaceMade, "diplomacy");
      proposer.awardGeneralXp(GENERAL_XP_AWARDS.peaceMade, "diplomacy");
      // Living reputation: agreed peace after real fighting earns
      // trust credit on both sides (same anti-farm gate as XP).
      accepter.addReputationCredit(PEACE_REPUTATION_CREDIT);
      proposer.addReputationCredit(PEACE_REPUTATION_CREDIT);
    }
    this._peaceProposals.delete(this.warKey(accepter, proposer));
    // Attacks already marching between the pair stand down, and the
    // temporary embargoes the fighting created are lifted (manual ones
    // stay), mirroring what forming an alliance does.
    for (const [from, to] of [
      [accepter, proposer],
      [proposer, accepter],
    ] as const) {
      for (const attack of from.outgoingAttacks()) {
        if (attack.target() === to && !attack.retreating()) {
          attack.orderRetreat();
        }
      }
      if (from.hasEmbargoAgainst(to)) from.endTemporaryEmbargo(to);
    }
    // Peace also lifts diplomatic embargoes between the pair, and
    // ends any betrayal just cause: the slate is settled in writing.
    this.clearBetrayalRetaliations(accepter, proposer);
    this.liftDiplomaticEmbargoesBetween(accepter, proposer);
    accepter.updateRelation(proposer, 30);
    proposer.updateRelation(accepter, 30);
    this.displayMessage(
      "events_display.peace_accepted_outgoing",
      MessageType.PEACE,
      accepter.id(),
      undefined,
      { name: proposer.displayName() },
      undefined,
      proposer.id(),
    );
    this.displayMessage(
      "events_display.peace_accepted_incoming",
      MessageType.PEACE,
      proposer.id(),
      undefined,
      { name: accepter.displayName() },
      undefined,
      accepter.id(),
    );
    return true;
  }

  rejectPeace(rejecter: Player, proposer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.peaceProposal(rejecter, proposer);
    if (pending === null || pending.proposerSmallID !== proposer.smallID()) {
      return false;
    }
    this._peaceProposals.delete(this.warKey(rejecter, proposer));
    rejecter.updateRelation(proposer, -10);
    this.displayMessage(
      "events_display.peace_rejected_outgoing",
      MessageType.PEACE,
      rejecter.id(),
      undefined,
      { name: proposer.displayName() },
      undefined,
      proposer.id(),
    );
    this.displayMessage(
      "events_display.peace_rejected_incoming",
      MessageType.PEACE,
      proposer.id(),
      undefined,
      { name: rejecter.displayName() },
      undefined,
      rejecter.id(),
    );
    return true;
  }

  // --- Non-aggression treaties (fatia 3) ---

  treatyState(a: Player, b: Player): TreatyState | null {
    const treaty = this._treaties.get(this.warKey(a, b));
    if (treaty === undefined) return null;
    if (this._ticks >= treaty.expiresAt) return null;
    return { startedAt: treaty.startedAt, expiresAt: treaty.expiresAt };
  }

  treatiesOf(player: Player): { other: Player; treaty: TreatyState }[] {
    return [...(this.diplomacyLists().treaties.get(player.smallID()) ?? [])];
  }

  treatyProposal(a: Player, b: Player): TreatyProposalState | null {
    const proposal = this._treatyProposals.get(this.warKey(a, b));
    if (proposal === undefined) return null;
    if (this._ticks >= proposal.expiresAt) return null;
    return {
      proposerSmallID: proposal.proposerSmallID,
      proposedAt: proposal.proposedAt,
      expiresAt: proposal.expiresAt,
    };
  }

  incomingTreatyProposals(
    player: Player,
  ): { proposer: Player; proposal: TreatyProposalState }[] {
    const out: { proposer: Player; proposal: TreatyProposalState }[] = [];
    const me = player.smallID();
    for (const proposal of this._treatyProposals.values()) {
      if (proposal.proposerSmallID === me) continue;
      if (this._ticks >= proposal.expiresAt) continue;
      if (proposal.a !== me && proposal.b !== me) continue;
      out.push({
        proposer: this.playerBySmallID(proposal.proposerSmallID) as Player,
        proposal: {
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        },
      });
    }
    out.sort((x, y) => x.proposer.smallID() - y.proposer.smallID());
    return out;
  }

  treatyProposalsOf(
    player: Player,
  ): { other: Player; proposal: TreatyProposalState }[] {
    return [
      ...(this.diplomacyLists().treatyProposals.get(player.smallID()) ?? []),
    ];
  }

  proposeTreaty(proposer: Player, recipient: Player): boolean {
    this._diplomacyVersion++;
    if (!this.diplomacyPairApplies(proposer, recipient)) return false;
    // No treaty on top of a war: make peace first.
    if (this._wars.has(this.warKey(proposer, recipient))) return false;
    const pending = this.treatyProposal(proposer, recipient);
    if (pending !== null) {
      // Mutual offer = acceptance, like peace and alliance requests.
      if (pending.proposerSmallID === recipient.smallID()) {
        return this.acceptTreaty(proposer, recipient);
      }
      return false;
    }
    const existing = this.treatyState(proposer, recipient);
    if (existing !== null) {
      // Renewal only near expiry (last minute), so a fresh treaty is
      // not spammed with redundant offers.
      const renewWindow = Math.round(60_000 / this.config().msPerTick());
      if (existing.expiresAt - this._ticks > renewWindow) return false;
    }
    this._treatyProposals.set(this.warKey(proposer, recipient), {
      ...this.pairIds(proposer, recipient),
      proposerSmallID: proposer.smallID(),
      proposedAt: this._ticks,
      expiresAt: this._ticks + this.config().treatyProposalDurationTicks(),
    });
    const minutes = Math.round(
      (this.config().nonAggressionTreatyDurationTicks() *
        this.config().msPerTick()) /
        60_000,
    );
    this.displayMessage(
      "events_display.treaty_proposed_outgoing",
      MessageType.TREATY,
      proposer.id(),
      undefined,
      { name: recipient.displayName(), minutes },
      undefined,
      recipient.id(),
    );
    this.displayMessage(
      "events_display.treaty_proposed_incoming",
      MessageType.TREATY,
      recipient.id(),
      undefined,
      { name: proposer.displayName(), minutes },
      undefined,
      proposer.id(),
    );
    return true;
  }

  acceptTreaty(accepter: Player, proposer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.treatyProposal(accepter, proposer);
    if (pending === null || pending.proposerSmallID !== proposer.smallID()) {
      return false;
    }
    if (!this.diplomacyPairApplies(accepter, proposer)) return false;
    if (this._wars.has(this.warKey(accepter, proposer))) return false;
    this._treatyProposals.delete(this.warKey(accepter, proposer));
    // firm_word talent: treaties a side signs last longer (fatia 4).
    const bonusSeconds =
      accepter.generalEffects().treatyDurationBonusSeconds +
      proposer.generalEffects().treatyDurationBonusSeconds;
    const duration =
      this.config().nonAggressionTreatyDurationTicks() +
      Math.round((bonusSeconds * 1000) / this.config().msPerTick());
    this._treaties.set(this.warKey(accepter, proposer), {
      ...this.pairIds(accepter, proposer),
      startedAt: this._ticks,
      expiresAt: this._ticks + duration,
    });
    // Signing a treaty lifts diplomatic embargoes between the pair:
    // non-aggression with trade cut off would be a contradiction.
    // It also ends betrayal just cause between the pair.
    this.clearBetrayalRetaliations(accepter, proposer);
    this.liftDiplomaticEmbargoesBetween(accepter, proposer);
    accepter.updateRelation(proposer, 20);
    proposer.updateRelation(accepter, 20);
    const minutes = Math.round((duration * this.config().msPerTick()) / 60_000);
    this.displayMessage(
      "events_display.treaty_accepted_outgoing",
      MessageType.TREATY,
      accepter.id(),
      undefined,
      { name: proposer.displayName(), minutes },
      undefined,
      proposer.id(),
    );
    this.displayMessage(
      "events_display.treaty_accepted_incoming",
      MessageType.TREATY,
      proposer.id(),
      undefined,
      { name: accepter.displayName(), minutes },
      undefined,
      accepter.id(),
    );
    return true;
  }

  rejectTreaty(rejecter: Player, proposer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.treatyProposal(rejecter, proposer);
    if (pending === null || pending.proposerSmallID !== proposer.smallID()) {
      return false;
    }
    this._treatyProposals.delete(this.warKey(rejecter, proposer));
    rejecter.updateRelation(proposer, -5);
    this.displayMessage(
      "events_display.treaty_rejected_outgoing",
      MessageType.TREATY,
      rejecter.id(),
      undefined,
      { name: proposer.displayName() },
      undefined,
      proposer.id(),
    );
    this.displayMessage(
      "events_display.treaty_rejected_incoming",
      MessageType.TREATY,
      proposer.id(),
      undefined,
      { name: rejecter.displayName() },
      undefined,
      rejecter.id(),
    );
    return true;
  }

  // --- Ultimatums & diplomatic embargoes (fechamento) ---

  /**
   * Indemnity demanded from `target`: 10% of their gold, rounded
   * down to the nearest 1,000, clamped to [25,000, 500,000] — a
   * poor target owes what little they have (0 when broke, which
   * makes issuing impossible), a rich one cannot be extorted dry.
   */
  ultimatumDemandGold(target: Player): bigint {
    const gold = target.gold();
    if (gold < 1_000n) return 0n;
    let demand = (gold / 10n / 1_000n) * 1_000n;
    if (demand < 25_000n)
      demand = gold < 25_000n ? (gold / 1_000n) * 1_000n : 25_000n;
    if (demand > 500_000n) demand = 500_000n;
    return demand;
  }

  issueUltimatum(issuer: Player, target: Player): boolean {
    this._diplomacyVersion++;
    if (!this.diplomacyPairApplies(issuer, target)) return false;
    // No ultimatum on top of a war (already fighting), a treaty
    // (extorting a treaty partner would break its spirit; declare
    // and pay the treaty price instead), or the birth shield.
    if (this._wars.has(this.warKey(issuer, target))) return false;
    if (this.treatyState(issuer, target) !== null) return false;
    if (this.isBirthShieldProtected(target)) return false;
    if (this.ultimatumState(issuer, target) !== null) return false;
    const cooldownKey = `${issuer.smallID()}:${target.smallID()}`;
    if (this._ticks < (this._ultimatumCooldowns.get(cooldownKey) ?? 0)) {
      return false;
    }
    const demandGold = this.ultimatumDemandGold(target);
    if (demandGold <= 0n) return false;
    this._ultimatumCooldowns.set(
      cooldownKey,
      this._ticks + this.config().ultimatumCooldownTicks(),
    );
    const expiresAt = this._ticks + this.config().ultimatumDurationTicks();
    this._ultimatums.set(this.warKey(issuer, target), {
      ...this.pairIds(issuer, target),
      issuerSmallID: issuer.smallID(),
      demandGold,
      issuedAt: this._ticks,
      expiresAt,
    });
    // Being threatened is resented even before the answer.
    target.updateRelation(issuer, -10);
    const seconds = Math.round(
      (this.config().ultimatumDurationTicks() * this.config().msPerTick()) /
        1000,
    );
    const gold = renderNumber(demandGold);
    this.displayMessage(
      "events_display.ultimatum_issued_outgoing",
      MessageType.ULTIMATUM,
      issuer.id(),
      undefined,
      { name: target.displayName(), gold, seconds },
      undefined,
      target.id(),
    );
    this.displayMessage(
      "events_display.ultimatum_issued_incoming",
      MessageType.ULTIMATUM,
      target.id(),
      undefined,
      { name: issuer.displayName(), gold, seconds },
      undefined,
      issuer.id(),
    );
    return true;
  }

  acceptUltimatum(payer: Player, issuer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.ultimatumState(payer, issuer);
    if (pending === null || pending.issuerSmallID !== issuer.smallID()) {
      return false;
    }
    if (payer.gold() < pending.demandGold) return false;
    this._ultimatums.delete(this.warKey(payer, issuer));
    const paid = payer.removeGold(pending.demandGold);
    issuer.addGold(paid);
    // War avoided in writing: a non-aggression treaty starts (same
    // duration/bonus as a negotiated one) and embargoes lift.
    const bonusSeconds =
      payer.generalEffects().treatyDurationBonusSeconds +
      issuer.generalEffects().treatyDurationBonusSeconds;
    const duration =
      this.config().nonAggressionTreatyDurationTicks() +
      Math.round((bonusSeconds * 1000) / this.config().msPerTick());
    this._treaties.set(this.warKey(payer, issuer), {
      ...this.pairIds(payer, issuer),
      startedAt: this._ticks,
      expiresAt: this._ticks + duration,
    });
    this.liftDiplomaticEmbargoesBetween(payer, issuer);
    payer.updateRelation(issuer, 20);
    issuer.updateRelation(payer, 20);
    payer.awardGeneralXp(GENERAL_XP_AWARDS.ultimatumSettled, "diplomacy");
    issuer.awardGeneralXp(GENERAL_XP_AWARDS.ultimatumSettled, "diplomacy");
    const gold = renderNumber(paid);
    const minutes = Math.round((duration * this.config().msPerTick()) / 60_000);
    this.displayMessage(
      "events_display.ultimatum_accepted_outgoing",
      MessageType.ULTIMATUM,
      payer.id(),
      undefined,
      { name: issuer.displayName(), gold, minutes },
      undefined,
      issuer.id(),
    );
    this.displayMessage(
      "events_display.ultimatum_accepted_incoming",
      MessageType.ULTIMATUM,
      issuer.id(),
      paid,
      { name: payer.displayName(), gold, minutes },
      undefined,
      payer.id(),
    );
    return true;
  }

  rejectUltimatum(refuser: Player, issuer: Player): boolean {
    this._diplomacyVersion++;
    const pending = this.ultimatumState(refuser, issuer);
    if (pending === null || pending.issuerSmallID !== issuer.smallID()) {
      return false;
    }
    this._ultimatums.delete(this.warKey(refuser, issuer));
    this.applyUltimatumRefusal(issuer, refuser, false);
    return true;
  }

  /**
   * Refusal/expiry: relations fall both ways and the issuer holds
   * just cause for 3 min (declaring then warns 15s, not 60s). No
   * reputation cost for the refuser — see UltimatumState.
   */
  private applyUltimatumRefusal(
    issuer: Player,
    target: Player,
    expired: boolean,
  ): void {
    issuer.updateRelation(target, -20);
    target.updateRelation(issuer, -20);
    this._ultimatumJustCauses.set(this.warKey(issuer, target), {
      ...this.pairIds(issuer, target),
      issuerSmallID: issuer.smallID(),
      expiresAt: this._ticks + this.config().ultimatumJustCauseTicks(),
    });
    const minutes = Math.round(
      (this.config().ultimatumJustCauseTicks() * this.config().msPerTick()) /
        60_000,
    );
    this.displayMessage(
      expired
        ? "events_display.ultimatum_expired_outgoing"
        : "events_display.ultimatum_rejected_outgoing",
      MessageType.ULTIMATUM,
      issuer.id(),
      undefined,
      { name: target.displayName(), minutes },
      undefined,
      target.id(),
    );
    this.displayMessage(
      expired
        ? "events_display.ultimatum_expired_incoming"
        : "events_display.ultimatum_rejected_incoming",
      MessageType.ULTIMATUM,
      target.id(),
      undefined,
      { name: issuer.displayName(), minutes },
      undefined,
      issuer.id(),
    );
  }

  ultimatumState(a: Player, b: Player): UltimatumState | null {
    const ultimatum = this._ultimatums.get(this.warKey(a, b));
    if (ultimatum === undefined) return null;
    if (this._ticks >= ultimatum.expiresAt) return null;
    return {
      issuerSmallID: ultimatum.issuerSmallID,
      demandGold: ultimatum.demandGold,
      issuedAt: ultimatum.issuedAt,
      expiresAt: ultimatum.expiresAt,
    };
  }

  ultimatumsOf(player: Player): { other: Player; ultimatum: UltimatumState }[] {
    return [...(this.diplomacyLists().ultimatums.get(player.smallID()) ?? [])];
  }

  incomingUltimatums(
    player: Player,
  ): { issuer: Player; ultimatum: UltimatumState }[] {
    return this.ultimatumsOf(player)
      .filter(({ ultimatum }) => ultimatum.issuerSmallID !== player.smallID())
      .map(({ other, ultimatum }) => ({ issuer: other, ultimatum }));
  }

  hasUltimatumJustCause(issuer: Player, target: Player): boolean {
    const cause = this._ultimatumJustCauses.get(this.warKey(issuer, target));
    return (
      cause !== undefined &&
      cause.issuerSmallID === issuer.smallID() &&
      this._ticks < cause.expiresAt
    );
  }

  /** Expired ultimatums count as refusals (just cause included). */
  private pruneExpiredUltimatums(): void {
    this._diplomacyVersion++;
    if (this._ultimatums.size === 0) return;
    for (const [key, ultimatum] of this._ultimatums) {
      if (this._ticks < ultimatum.expiresAt) continue;
      this._ultimatums.delete(key);
      const issuer = this.playerBySmallID(ultimatum.issuerSmallID) as Player;
      const target = this.playerBySmallID(
        ultimatum.a === ultimatum.issuerSmallID ? ultimatum.b : ultimatum.a,
      ) as Player;
      this.applyUltimatumRefusal(issuer, target, true);
    }
  }

  setDiplomaticEmbargo(issuer: Player, target: Player, on: boolean): boolean {
    this._diplomacyVersion++;
    if (!this.diplomacyPairApplies(issuer, target)) return false;
    if (this.hasDiplomaticEmbargo(issuer, target) === on) return false;
    const key = `${issuer.smallID()}:${target.smallID()}`;
    if (this._ticks < (this._embargoToggleCooldowns.get(key) ?? 0)) {
      return false;
    }
    this._embargoToggleCooldowns.set(
      key,
      this._ticks + this.config().embargoToggleCooldownTicks(),
    );
    if (on) {
      this._diplomaticEmbargoes.set(key, this._ticks);
      // The classic manual embargo does the trade cut: canTrade()
      // turns false both ways and sailing trade ships between the
      // pair are deleted by TradeShipExecution on its next tick.
      issuer.addEmbargo(target, false);
      target.updateRelation(issuer, -20);
      issuer.updateRelation(target, -10);
      this.displayMessage(
        "events_display.embargo_started_outgoing",
        MessageType.EMBARGO,
        issuer.id(),
        undefined,
        { name: target.displayName() },
        undefined,
        target.id(),
      );
      this.displayMessage(
        "events_display.embargo_started_incoming",
        MessageType.EMBARGO,
        target.id(),
        undefined,
        { name: issuer.displayName() },
        undefined,
        issuer.id(),
      );
    } else {
      this.liftDiplomaticEmbargo(issuer, target, true);
    }
    return true;
  }

  hasDiplomaticEmbargo(issuer: Player, target: Player): boolean {
    return this._diplomaticEmbargoes.has(
      `${issuer.smallID()}:${target.smallID()}`,
    );
  }

  diplomaticEmbargoesOf(player: Player): Player[] {
    return [...(this.diplomacyLists().embargoes.get(player.smallID()) ?? [])];
  }

  /**
   * Lift one diplomatic embargo (no toggle cooldown: peace, treaty
   * and alliance lifts must not be blocked by anti-spam). Relations
   * partly recover; messages only for a deliberate manual lift.
   */
  private liftDiplomaticEmbargo(
    issuer: Player,
    target: Player,
    notify: boolean,
  ): void {
    this._diplomacyVersion++;
    const key = `${issuer.smallID()}:${target.smallID()}`;
    if (!this._diplomaticEmbargoes.delete(key)) return;
    issuer.stopEmbargo(target);
    target.updateRelation(issuer, 10);
    issuer.updateRelation(target, 10);
    if (!notify) return;
    this.displayMessage(
      "events_display.embargo_lifted_outgoing",
      MessageType.EMBARGO,
      issuer.id(),
      undefined,
      { name: target.displayName() },
      undefined,
      target.id(),
    );
    this.displayMessage(
      "events_display.embargo_lifted_incoming",
      MessageType.EMBARGO,
      target.id(),
      undefined,
      { name: issuer.displayName() },
      undefined,
      issuer.id(),
    );
  }

  private liftDiplomaticEmbargoesBetween(a: Player, b: Player): void {
    this.liftDiplomaticEmbargo(a, b, false);
    this.liftDiplomaticEmbargo(b, a, false);
  }

  /**
   * Drop expired treaty offers and treaties. Expiry is clean: no
   * reputation cost, no war — the pair is simply free again. Humans
   * are notified; nations read the state directly.
   */
  private pruneExpiredTreaties(): void {
    this._diplomacyVersion++;
    for (const [key, proposal] of this._treatyProposals) {
      if (this._ticks < proposal.expiresAt) continue;
      this._treatyProposals.delete(key);
      const proposer = this.playerBySmallID(proposal.proposerSmallID) as Player;
      const other = this.playerBySmallID(
        proposal.a === proposal.proposerSmallID ? proposal.b : proposal.a,
      ) as Player;
      if (proposer.type() === PlayerType.Human) {
        this.displayMessage(
          "events_display.treaty_proposal_expired",
          MessageType.TREATY,
          proposer.id(),
          undefined,
          { name: other.displayName() },
          undefined,
          other.id(),
        );
      }
    }
    for (const [key, treaty] of this._treaties) {
      if (this._ticks < treaty.expiresAt) continue;
      this._treaties.delete(key);
      const a = this.playerBySmallID(treaty.a) as Player;
      const b = this.playerBySmallID(treaty.b) as Player;
      // General XP: a treaty kept to its natural expiry (fatia 4).
      a.awardGeneralXp(GENERAL_XP_AWARDS.treatyKept, "diplomacy");
      b.awardGeneralXp(GENERAL_XP_AWARDS.treatyKept, "diplomacy");
      // Living reputation: a treaty honored to expiry earns
      // trust credit on both sides.
      a.addReputationCredit(TREATY_KEPT_REPUTATION_CREDIT);
      b.addReputationCredit(TREATY_KEPT_REPUTATION_CREDIT);
      for (const [me, other] of [
        [a, b],
        [b, a],
      ] as const) {
        if (me.type() === PlayerType.Human) {
          this.displayMessage(
            "events_display.treaty_expired",
            MessageType.TREATY,
            me.id(),
            undefined,
            { name: other.displayName() },
            undefined,
            other.id(),
          );
        }
      }
    }
  }

  /** Drop expired peace offers; the proposer hears it went unanswered. */
  private pruneExpiredPeaceProposals(): void {
    if (this._peaceProposals.size === 0) return;
    for (const [key, proposal] of this._peaceProposals) {
      if (this._ticks < proposal.expiresAt) continue;
      this._peaceProposals.delete(key);
      const proposer = this.playerBySmallID(proposal.proposerSmallID) as Player;
      const other = this.playerBySmallID(
        proposal.a === proposal.proposerSmallID ? proposal.b : proposal.a,
      ) as Player;
      if (proposer.type() === PlayerType.Human) {
        this.displayMessage(
          "events_display.peace_expired",
          MessageType.PEACE,
          proposer.id(),
          undefined,
          { name: other.displayName() },
          undefined,
          other.id(),
        );
      }
    }
  }

  private ticksSinceStart(): number {
    if (this.inSpawnPhase()) {
      return 0;
    }

    return Math.max(0, this.ticks() - this.startTick!);
  }

  sendEmojiUpdate(msg: EmojiMessage): void {
    this.addUpdate({
      type: GameUpdateType.Emoji,
      emoji: msg,
    });
  }

  setWinner(
    winner: Player | Team | null,
    allPlayersStats: AllPlayersStats,
  ): void {
    this._winner = winner;
    // OFM: snapshot final tiles for standings (bots skipped in recordFinalTiles).
    for (const player of this.players()) {
      this.stats().recordFinalTiles(player, player.numTilesOwned());
      const standing = player.alliances();
      let longest = 0;
      for (const a of standing) {
        const held = this._ticks - a.createdAt();
        if (held > longest) longest = held;
      }
      this.stats().recordAlliancesAtEnd(player, standing.length, longest);
    }
    this.addUpdate({
      type: GameUpdateType.Win,
      winner: winner === null ? undefined : this.makeWinner(winner),
      allPlayersStats,
    });
  }

  getWinner(): Player | Team | null {
    return this._winner;
  }

  private isEligibleForTeamWin(
    p: Player,
    team: string,
    threshold: number,
  ): boolean {
    if (p.team() !== team || p.clientID() === null || !p.hasSpawned()) {
      return false;
    }
    if (!p.isDisconnected()) return true;
    const snap = p.disconnectSnapshot();
    if (!snap || !snap.wasAlive) return true;
    return (
      snap.totalLand > 0 && 10 * snap.teamTiles >= threshold * snap.totalLand
    );
  }

  makeWinner(winner: string | Player): Winner | undefined {
    if (typeof winner === "string") {
      const threshold = this._config.teamLandShareWinThresholdTenths();
      return [
        "team",
        winner,
        ...this.allPlayers()
          .filter((p) => this.isEligibleForTeamWin(p, winner, threshold))
          .map((p) => p.clientID()!),
      ];
    }
    const clientId = winner.clientID();
    return clientId === null ? ["nation", winner.name()] : ["player", clientId];
  }

  teams(): Team[] {
    if (this._config.gameConfig().gameMode !== GameMode.Team) {
      return [];
    }
    return [this.botTeam, ...this.playerTeams];
  }

  teamTilesOwned(team: Team): number {
    let teamTiles = 0;
    for (const p of this.allPlayers()) {
      if (p.team() === team) teamTiles += p.numTilesOwned();
    }
    return teamTiles;
  }

  totalLandTiles(): number {
    return Math.max(0, this.numLandTiles() - this.numTilesWithFallout());
  }

  teamSpawnArea(team: Team): SpawnArea | undefined {
    if (!this._teamGameSpawnAreas) {
      return undefined;
    }
    const numTeams = this.playerTeams.length;
    const areas = this._teamGameSpawnAreas[String(numTeams)];
    if (!areas) {
      return undefined;
    }
    const teamIndex = this.playerTeams.indexOf(team);
    if (teamIndex < 0 || teamIndex >= areas.length) {
      return undefined;
    }
    return areas[teamIndex];
  }

  displayMessage(
    message: string,
    type: MessageType,
    playerID: PlayerID | null,
    goldAmount?: bigint,
    params?: Record<string, string | number>,
    unitID?: number,
    focusPlayerID?: PlayerID,
  ): void {
    let id: number | null = null;
    if (playerID !== null) {
      id = this.player(playerID).smallID();
    }
    const focusID =
      focusPlayerID !== undefined
        ? this.player(focusPlayerID).smallID()
        : undefined;
    this.addUpdate({
      type: GameUpdateType.DisplayEvent,
      messageType: type,
      message: message,
      playerID: id,
      goldAmount: goldAmount,
      params: params,
      unitID: unitID,
      focusPlayerID: focusID,
    });
  }

  displayChat(
    message: string,
    category: string,
    target: PlayerID | undefined,
    playerID: PlayerID | null,
    isFrom: boolean,
    recipient: string,
  ): void {
    let id: number | null = null;
    if (playerID !== null) {
      id = this.player(playerID).smallID();
    }
    this.addUpdate({
      type: GameUpdateType.DisplayChatEvent,
      key: message,
      category: category,
      target: target,
      playerID: id,
      isFrom,
      recipient: recipient,
    });
  }

  displayIncomingUnit(
    unitID: number,
    message: string,
    type: MessageType,
    playerID: PlayerID | null,
  ): void {
    if (playerID === null) return;
    const id = this.player(playerID).smallID();

    this.addUpdate({
      type: GameUpdateType.UnitIncoming,
      unitID: unitID,
      message: message,
      messageType: type,
      playerID: id,
    });
  }

  // Bumped whenever any player's unit list changes (build, delete, capture);
  // keys the units(type) memo below.
  private _unitsVersion = 0;
  private readonly unitsByTypeMemo = new Map<
    UnitType,
    { version: number; units: Unit[] }
  >();
  bumpUnitsVersion(): void {
    this._unitsVersion++;
  }

  // Bumped when a City, Port or Factory is added or removed (the structures
  // the rail network connects) and when land turns to water (rail paths route
  // around it), so rail previews can be memoised while the trains, shells and
  // boats that churn _unitsVersion come and go.
  private _structureVersion = 0;
  structureVersion(): number {
    return this._structureVersion;
  }
  /** Call when a unit the rail network cares about appears, vanishes or changes visibility. */
  noteStructureChange(u: Unit): void {
    const type = u.type();
    if (
      type === UnitType.City ||
      type === UnitType.Port ||
      type === UnitType.Factory
    ) {
      this._structureVersion++;
    }
  }

  // Bumped on every change of tile ownership, fallout or land/water — i.e.
  // anything Player.nearby() can observe — so per-player answers can be memoised
  // for as long as nothing on the map moved.
  private _territoryVersion = 0;
  territoryVersion(): number {
    return this._territoryVersion;
  }

  addUnit(u: Unit) {
    this._unitsVersion++;
    this.noteStructureChange(u);
    this.unitGrid.addUnit(u);
    this._unitMap.set(u.id(), u);
  }
  removeUnit(u: Unit) {
    this._unitsVersion++;
    this.noteStructureChange(u);
    this.unitGrid.removeUnit(u);
    this._unitMap.delete(u.id());
    this.planDrivenUnitIds.delete(u.id());
    if (u.hasTrainStation()) {
      this._railNetwork.removeStation(u);
    }
  }
  updateUnitTile(u: Unit) {
    // A deleted unit has left the grid; moving it must not put it back.
    if (!u.isActive()) return;
    this.unitGrid.updateUnitCell(u);
  }

  hasUnitNearby(
    tile: TileRef,
    searchRange: number,
    type: UnitType,
    playerId?: PlayerID,
    includeUnderConstruction?: boolean,
  ) {
    return this.unitGrid.hasUnitNearby(
      tile,
      searchRange,
      type,
      playerId,
      includeUnderConstruction,
    );
  }

  anyUnitNearby(
    tile: TileRef,
    searchRange: number,
    types: readonly UnitType[],
    predicate: (unit: Unit) => boolean,
    playerId?: PlayerID,
    includeUnderConstruction?: boolean,
  ): boolean {
    return this.unitGrid.anyUnitNearby(
      tile,
      searchRange,
      types,
      predicate,
      playerId,
      includeUnderConstruction,
    );
  }

  nearbyUnits(
    tile: TileRef,
    searchRange: number,
    types: UnitType | readonly UnitType[],
    predicate?: UnitPredicate,
    includeUnderConstruction?: boolean,
  ): Array<{ unit: Unit; distSquared: number }> {
    return this.unitGrid.nearbyUnits(
      tile,
      searchRange,
      types,
      predicate,
      includeUnderConstruction,
    ) as Array<{
      unit: Unit;
      distSquared: number;
    }>;
  }

  ref(x: number, y: number): TileRef {
    return this._map.ref(x, y);
  }
  isValidRef(ref: TileRef): boolean {
    return this._map.isValidRef(ref);
  }
  x(ref: TileRef): number {
    return this._map.x(ref);
  }
  y(ref: TileRef): number {
    return this._map.y(ref);
  }
  cell(ref: TileRef): Cell {
    return this._map.cell(ref);
  }
  width(): number {
    return this._map.width();
  }
  height(): number {
    return this._map.height();
  }
  numLandTiles(): number {
    return this._map.numLandTiles();
  }
  waterVersion(): number {
    return this._map.waterVersion();
  }
  terrainVersion(): number {
    return this._map.terrainVersion();
  }
  isValidCoord(x: number, y: number): boolean {
    return this._map.isValidCoord(x, y);
  }
  isLand(ref: TileRef): boolean {
    return this._map.isLand(ref);
  }
  isImpassable(ref: TileRef): boolean {
    return this._map.isImpassable(ref);
  }
  isOceanShore(ref: TileRef): boolean {
    return this._map.isOceanShore(ref);
  }
  isOcean(ref: TileRef): boolean {
    return this._map.isOcean(ref);
  }
  isShoreline(ref: TileRef): boolean {
    return this._map.isShoreline(ref);
  }
  magnitude(ref: TileRef): number {
    return this._map.magnitude(ref);
  }
  terrainByte(ref: TileRef): number {
    return this._map.terrainByte(ref);
  }
  setShorelineBit(ref: TileRef): void {
    this._map.setShorelineBit(ref);
  }
  clearShorelineBit(ref: TileRef): void {
    this._map.clearShorelineBit(ref);
  }
  setOcean(ref: TileRef): void {
    this._map.setOcean(ref);
  }
  setMagnitude(ref: TileRef, value: number): void {
    this._map.setMagnitude(ref, value);
  }
  setTerrainByte(ref: TileRef, value: number): void {
    this._map.setTerrainByte(ref, value);
  }
  ownerID(ref: TileRef): number {
    return this._map.ownerID(ref);
  }
  hasOwner(ref: TileRef): boolean {
    return this._map.hasOwner(ref);
  }
  setOwnerID(ref: TileRef, playerId: number): void {
    this._territoryVersion++;
    return this._map.setOwnerID(ref, playerId);
  }
  hasFallout(ref: TileRef): boolean {
    return this._map.hasFallout(ref);
  }
  isBorder(ref: TileRef): boolean {
    return this._map.isBorder(ref);
  }
  neighbors(ref: TileRef): TileRef[] {
    return this._map.neighbors(ref);
  }
  // Zero-allocation neighbor iteration (cardinal only)
  forEachNeighbor(tile: TileRef, callback: (neighbor: TileRef) => void): void {
    this._map.forEachNeighbor(tile, callback);
  }
  neighbors4(ref: TileRef, out: TileRef[]): number {
    return this._map.neighbors4(ref, out);
  }
  neighbors8(ref: TileRef, out: TileRef[]): number {
    return this._map.neighbors8(ref, out);
  }
  isWater(ref: TileRef): boolean {
    return this._map.isWater(ref);
  }
  isShore(ref: TileRef): boolean {
    return this._map.isShore(ref);
  }
  cost(ref: TileRef): number {
    return this._map.cost(ref);
  }
  terrainType(ref: TileRef): TerrainType {
    return this._map.terrainType(ref);
  }
  forEachTile(fn: (tile: TileRef) => void): void {
    return this._map.forEachTile(fn);
  }
  manhattanDist(c1: TileRef, c2: TileRef): number {
    return this._map.manhattanDist(c1, c2);
  }
  euclideanDistSquared(c1: TileRef, c2: TileRef): number {
    return this._map.euclideanDistSquared(c1, c2);
  }
  forEachTileInCircle(
    tile: TileRef,
    radius: number,
    fn: (tile: TileRef, d2: number) => boolean | void,
  ): void {
    this._map.forEachTileInCircle(tile, radius, fn);
  }
  circleSearch(
    tile: TileRef,
    radius: number,
    filter?: (tile: TileRef, d2: number) => boolean,
  ): Set<TileRef> {
    return this._map.circleSearch(tile, radius, filter);
  }
  bfsSearch(
    tile: TileRef,
    filter: (gm: GameMap, tile: TileRef) => boolean,
    onVisit?: (tile: TileRef) => boolean | void,
  ): boolean {
    return this._map.bfsSearch(tile, filter, onVisit);
  }
  bfs(
    tile: TileRef,
    filter: (gm: GameMap, tile: TileRef) => boolean,
  ): ReadonlyTileSet {
    return this._map.bfs(tile, filter);
  }
  tileState(tile: TileRef): number {
    return this._map.tileState(tile);
  }
  tileStateBuffer(): Uint16Array {
    return this._map.tileStateBuffer();
  }
  updateTile(tile: TileRef, state: number): boolean {
    return this._map.updateTile(tile, state);
  }
  numTilesWithFallout(): number {
    return this._map.numTilesWithFallout();
  }
  stats(): Stats {
    return this._stats;
  }
  railNetwork(): RailNetwork {
    return this._railNetwork;
  }
  mirvsLaunched(): number {
    return this._mirvsLaunched;
  }
  recordMirvLaunch(): void {
    this._mirvsLaunched++;
  }
  nextShipStagger(kind: "tradeShip" | "transportShip"): number {
    return this.shipStaggers[kind]++ % WaterPathFinder.STAGGER_SPREAD;
  }
  nationMirvTargets(): Map<PlayerID, Tick> {
    return this._nationMirvTargets;
  }
  /** The PlayerInfo object this game holds for a player id, if any. */
  findPlayerInfo(id: PlayerID): PlayerInfo | undefined {
    return (
      this._players.get(id)?.info() ??
      this._humans.find((h) => h.id === id) ??
      this._nations.find((n) => n.playerInfo.id === id)?.playerInfo
    );
  }
  miniWaterHPA(): PathFinder<number> | null {
    return this._waterManager.miniWaterHPA();
  }
  miniWaterGraph(): AbstractGraph | null {
    return this._waterManager.miniWaterGraph();
  }
  waterGraphVersion(): number {
    return this._waterManager.waterGraphVersion();
  }
  getWaterComponent(tile: TileRef): number | null {
    return this._waterManager.getWaterComponent(tile);
  }
  hasWaterComponent(tile: TileRef, component: number): boolean {
    return this._waterManager.hasWaterComponent(tile, component);
  }
  getWaterComponentSize(tile: TileRef): number | null {
    return this._waterManager.getWaterComponentSize(tile);
  }
  sharedWaterComponents(player: Player): Set<number> | null {
    return this._sharedWaterCache.get(player);
  }
  /**
   * Game-level state for a snapshot. Taken at a tick boundary, so the
   * per-tick update buffers (updates, tile pairs, player and attack quads,
   * motion plans, nuke impacts) are always drained and are not stored.
   */
  snapshotState(w: SnapshotWriter): GameState {
    // Exec list order is state: register both lists first so their table
    // rows come out in tick order.
    const execs = this.execs.map((e) => w.exec(e));
    const unInitExecs = this.unInitExecs.map((e) => w.exec(e));
    return {
      ticks: this._ticks,
      startTick: this.startTick,
      humans: this._humans.map(playerInfoData),
      nations: this._nations.map(nationData),
      players: [...this._players.values()].map((p) => w.player(p)),
      execs,
      unInitExecs,
      allianceRequests: this.allianceRequests.map((r) => w.allianceRequest(r)),
      nextPlayerID: this.nextPlayerID,
      nextUnitID: this._nextUnitID,
      nextAllianceID: this.nextAllianceID,
      units: [...this._unitMap.values()].map((u) => w.unit(u)),
      planDrivenUnitIds: [...this.planDrivenUnitIds],
      unitGrid: this.unitGrid.snapshot((u) => w.unit(u)),
      playerTeams: [...this.playerTeams],
      botTeam: this.botTeam,
      isPaused: this._isPaused,
      winner:
        this._winner === null
          ? null
          : typeof this._winner === "string"
            ? { team: this._winner }
            : { player: w.player(this._winner) },
      unitsVersion: this._unitsVersion,
      territoryVersion: this._territoryVersion,
      shipStaggers: { ...this.shipStaggers },
      nationMirvTargets: [...this._nationMirvTargets],
      mirvsLaunched: this._mirvsLaunched,
      wars: [...this._wars.values()].map((war) => {
        return {
          a: war.a,
          b: war.b,
          declarerSmallID: war.declarerSmallID,
          declaredAt: war.declaredAt,
          activeAt: war.activeAt,
        };
      }),
      peaceProposals: [...this._peaceProposals.values()].map((proposal) => {
        return {
          a: proposal.a,
          b: proposal.b,
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        };
      }),
      treaties: [...this._treaties.values()].map((treaty) => {
        return {
          a: treaty.a,
          b: treaty.b,
          startedAt: treaty.startedAt,
          expiresAt: treaty.expiresAt,
        };
      }),
      treatyProposals: [...this._treatyProposals.values()].map((proposal) => {
        return {
          a: proposal.a,
          b: proposal.b,
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        };
      }),
      betrayalsAgainst: [...this._betrayalsAgainst.entries()].map(
        ([key, count]) => {
          const [victim, betrayer] = key.split(":").map(Number);
          return { victim, betrayer, count };
        },
      ),
      betrayalRetaliations: [...this._betrayalRetaliations.entries()].map(
        ([key, grantedAt]) => {
          const [victim, betrayer] = key.split(":").map(Number);
          return { victim, betrayer, grantedAt };
        },
      ),
      betrayalExposure: [...this._betrayalExposure.entries()].map(
        ([betrayer, expiresAt]) => ({ betrayer, expiresAt }),
      ),
      ultimatums: [...this._ultimatums.values()].map((ultimatum) => {
        return {
          a: ultimatum.a,
          b: ultimatum.b,
          issuerSmallID: ultimatum.issuerSmallID,
          demandGold: Number(ultimatum.demandGold),
          issuedAt: ultimatum.issuedAt,
          expiresAt: ultimatum.expiresAt,
        };
      }),
      ultimatumCooldowns: [...this._ultimatumCooldowns.entries()].map(
        ([key, readyAt]) => {
          const [issuer, target] = key.split(":").map(Number);
          return { issuer, target, readyAt };
        },
      ),
      ultimatumJustCauses: [...this._ultimatumJustCauses.values()].map(
        (cause) => {
          return {
            a: cause.a,
            b: cause.b,
            issuerSmallID: cause.issuerSmallID,
            expiresAt: cause.expiresAt,
          };
        },
      ),
      diplomaticEmbargoes: [...this._diplomaticEmbargoes.entries()].map(
        ([key, startedAt]) => {
          const [issuer, target] = key.split(":").map(Number);
          return { issuer, target, startedAt };
        },
      ),
      embargoToggleCooldowns: [...this._embargoToggleCooldowns.entries()].map(
        ([key, readyAt]) => {
          const [issuer, target] = key.split(":").map(Number);
          return { issuer, target, readyAt };
        },
      ),
      rail: w.versioned(
        RailNetworkSnapshot,
        (this._railNetwork as RailNetworkImpl).snapshot(w),
      ),
      water: w.versioned(WaterManagerSnapshot, this._waterManager.snapshot()),
      sharedWaterCache: w.versioned(
        SharedWaterCacheSnapshot,
        this._sharedWaterCache.snapshot(w),
      ),
      stats: w.versioned(StatsSnapshot, (this._stats as StatsImpl).snapshot()),
    };
  }

  /** Registers a restored player shell before any state is filled in. */
  addRestoredPlayer(player: PlayerImpl, id: PlayerID, smallID: number): void {
    // Snapshots store players in small id order, as allPlayers() lists them,
    // and a tile holds its owner's small id in 12 bits.
    if (smallID !== this._playersBySmallID.length + 1 || smallID > 0xfff) {
      throw new SnapshotError(`player ${id} has small id ${smallID}`);
    }
    if (this._players.has(id)) {
      throw new SnapshotError(`player ${id} is stored twice`);
    }
    this._players.set(id, player);
    this._playersBySmallID[smallID - 1] = player;
  }

  /**
   * Applies game-level state to a game constructed with `restoring`, once
   * every player, unit and execution has been restored.
   */
  restoreState(s: GameState, r: SnapshotReader): void {
    this._ticks = s.ticks;
    this.startTick = s.startTick;
    this.execs = s.execs.map((i) => r.exec(i));
    this.unInitExecs = s.unInitExecs.map((i) => r.exec(i));
    this.allianceRequests = s.allianceRequests.map((i) =>
      r.allianceRequest<AllianceRequestImpl>(i),
    );
    this.nextPlayerID = s.nextPlayerID;
    this._nextUnitID = s.nextUnitID;
    this.nextAllianceID = s.nextAllianceID;
    this._unitMap = new Map(
      s.units.map((i) => {
        const u = r.unit(i);
        return [u.id(), u];
      }),
    );
    this.planDrivenUnitIds = new Set(s.planDrivenUnitIds);
    let gridUnits = 0;
    this.unitGrid.restoreSnapshot(s.unitGrid, (i) => {
      const u = r.unit(i);
      // Saves from before the fix can hold deleted units the grid failed to
      // drop (a moved train car after a nuke). Every grid query skips
      // inactive units, so dropping them changes nothing.
      if (!u.isActive() && !this._unitMap.has(u.id())) return null;
      if (this._unitMap.get(u.id()) !== u) {
        throw new SnapshotError(
          `unit grid holds a unit ${u.id()} the game does not`,
        );
      }
      gridUnits++;
      return u;
    });
    if (gridUnits !== this._unitMap.size) {
      throw new SnapshotError("unit grid differs from the game's units");
    }
    this.playerTeams = [...s.playerTeams];
    this.botTeam = s.botTeam;
    this._isPaused = s.isPaused;
    this._winner =
      s.winner === null
        ? null
        : "team" in s.winner
          ? s.winner.team
          : r.player(s.winner.player);
    this._unitsVersion = s.unitsVersion;
    this._territoryVersion = s.territoryVersion;
    // Not snapshotted: it only keys memos, which must not outlive the restore.
    this._structureVersion++;
    this.shipStaggers = { ...s.shipStaggers };
    this._nationMirvTargets = new Map(s.nationMirvTargets);
    this._mirvsLaunched = s.mirvsLaunched;
    this._wars = new Map(
      s.wars.map((war) => [
        `${Math.min(war.a, war.b)}:${Math.max(war.a, war.b)}`,
        {
          a: Math.min(war.a, war.b),
          b: Math.max(war.a, war.b),
          declarerSmallID: war.declarerSmallID,
          declaredAt: war.declaredAt,
          activeAt: war.activeAt,
        },
      ]),
    );
    this._peaceProposals = new Map(
      s.peaceProposals.map((proposal) => [
        `${Math.min(proposal.a, proposal.b)}:${Math.max(proposal.a, proposal.b)}`,
        {
          a: Math.min(proposal.a, proposal.b),
          b: Math.max(proposal.a, proposal.b),
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        },
      ]),
    );
    this._treaties = new Map(
      s.treaties.map((treaty) => [
        `${Math.min(treaty.a, treaty.b)}:${Math.max(treaty.a, treaty.b)}`,
        {
          a: Math.min(treaty.a, treaty.b),
          b: Math.max(treaty.a, treaty.b),
          startedAt: treaty.startedAt,
          expiresAt: treaty.expiresAt,
        },
      ]),
    );
    this._treatyProposals = new Map(
      s.treatyProposals.map((proposal) => [
        `${Math.min(proposal.a, proposal.b)}:${Math.max(proposal.a, proposal.b)}`,
        {
          a: Math.min(proposal.a, proposal.b),
          b: Math.max(proposal.a, proposal.b),
          proposerSmallID: proposal.proposerSmallID,
          proposedAt: proposal.proposedAt,
          expiresAt: proposal.expiresAt,
        },
      ]),
    );
    this._betrayalsAgainst = new Map(
      s.betrayalsAgainst.map((b) => [`${b.victim}:${b.betrayer}`, b.count]),
    );
    this._betrayalRetaliations = new Map(
      s.betrayalRetaliations.map((b) => [
        `${b.victim}:${b.betrayer}`,
        b.grantedAt,
      ]),
    );
    this._betrayalExposure = new Map(
      s.betrayalExposure.map((b) => [b.betrayer, b.expiresAt]),
    );
    this._ultimatums = new Map(
      s.ultimatums.map((ultimatum) => [
        `${Math.min(ultimatum.a, ultimatum.b)}:${Math.max(ultimatum.a, ultimatum.b)}`,
        {
          a: Math.min(ultimatum.a, ultimatum.b),
          b: Math.max(ultimatum.a, ultimatum.b),
          issuerSmallID: ultimatum.issuerSmallID,
          demandGold: BigInt(ultimatum.demandGold),
          issuedAt: ultimatum.issuedAt,
          expiresAt: ultimatum.expiresAt,
        },
      ]),
    );
    this._ultimatumCooldowns = new Map(
      s.ultimatumCooldowns.map((c) => [`${c.issuer}:${c.target}`, c.readyAt]),
    );
    this._ultimatumJustCauses = new Map(
      s.ultimatumJustCauses.map((cause) => [
        `${Math.min(cause.a, cause.b)}:${Math.max(cause.a, cause.b)}`,
        {
          a: Math.min(cause.a, cause.b),
          b: Math.max(cause.a, cause.b),
          issuerSmallID: cause.issuerSmallID,
          expiresAt: cause.expiresAt,
        },
      ]),
    );
    this._diplomacyListCache = null;
    this._diplomacyVersion++;
    this._diplomaticEmbargoes = new Map(
      s.diplomaticEmbargoes.map((e) => [
        `${e.issuer}:${e.target}`,
        e.startedAt,
      ]),
    );
    this._embargoToggleCooldowns = new Map(
      s.embargoToggleCooldowns.map((c) => [
        `${c.issuer}:${c.target}`,
        c.readyAt,
      ]),
    );
    (this._railNetwork as RailNetworkImpl).restoreSnapshot(
      readVersioned(RailNetworkSnapshot, s.rail),
      r,
    );
    this._waterManager.restoreSnapshot(
      readVersioned(WaterManagerSnapshot, s.water),
    );
    this._sharedWaterCache.restoreSnapshot(
      readVersioned(SharedWaterCacheSnapshot, s.sharedWaterCache),
      r,
    );
    (this._stats as StatsImpl).restoreSnapshot(
      readVersioned(StatsSnapshot, s.stats),
    );
    this.checkRestoredState(s);
  }

  /**
   * Snapshots are untrusted (shared scenarios). Rejects one whose records
   * each parse but disagree with each other in ways play never produces and
   * the next ticks would crash or loop on.
   */
  private checkRestoredState(s: GameState): void {
    const players = this._playersBySmallID;
    if (this.nextPlayerID !== players.length + 1) {
      throw new SnapshotError(
        `next player id is ${this.nextPlayerID} with ${players.length} players`,
      );
    }
    const execs = new Set([...this.execs, ...this.unInitExecs]);
    if (execs.size !== this.execs.length + this.unInitExecs.length) {
      throw new SnapshotError("an execution is listed twice");
    }

    // Each live unit is listed once, by its owner, and the game lists it.
    if (this._unitMap.size !== s.units.length) {
      throw new SnapshotError("two units share an id");
    }
    // Far more ids than a game hands out, and far from where incrementing
    // stops changing the counter (2^53).
    if (this._nextUnitID < 1 || this._nextUnitID > 0x80000000) {
      throw new SnapshotError(`next unit id is ${this._nextUnitID}`);
    }
    for (const id of this._unitMap.keys()) {
      if (id >= this._nextUnitID) {
        throw new SnapshotError(`unit ${id} is past next unit id`);
      }
    }
    const listed = new Set<Unit>();
    for (const p of players) {
      for (const u of p.units()) {
        if (u.owner() !== p || !u.isActive()) {
          throw new SnapshotError(`${p.id()} lists unit ${u.id()}`);
        }
        if (this._unitMap.get(u.id()) !== u) {
          throw new SnapshotError(`unit ${u.id()} is missing from the game`);
        }
        if (listed.has(u)) {
          throw new SnapshotError(`unit ${u.id()} is listed twice`);
        }
        listed.add(u);
      }
    }
    if (listed.size !== this._unitMap.size) {
      throw new SnapshotError("the game's units differ from the players'");
    }

    // An alliance is between two players, and both list it once.
    const listings = new Map<Alliance, number>();
    for (const p of players) {
      const allies = new Set<Player>();
      for (const a of p.alliances()) {
        const other = a.requestor() === p ? a.recipient() : a.requestor();
        if (other === p || (a.recipient() !== p && a.requestor() !== p)) {
          throw new SnapshotError(`${p.id()} lists an alliance not its own`);
        }
        if (allies.has(other)) {
          throw new SnapshotError(`${p.id()} is allied twice to ${other.id()}`);
        }
        allies.add(other);
        listings.set(a, (listings.get(a) ?? 0) + 1);
      }
    }
    for (const count of listings.values()) {
      if (count !== 2) {
        throw new SnapshotError("an alliance is listed by only one player");
      }
    }

    // As createAllianceRequest leaves them: one per pair, between players
    // who aren't allies.
    const pairs = new Set<string>();
    for (const ar of this.allianceRequests) {
      const [a, b] = [ar.requestor(), ar.recipient()];
      const pair = [a.smallID(), b.smallID()].sort((x, y) => x - y).join();
      if (a === b || a.isAlliedWith(b) || pairs.has(pair)) {
        throw new SnapshotError(
          `invalid alliance request from ${a.id()} to ${b.id()}`,
        );
      }
      pairs.add(pair);
    }
  }

  conquerPlayer(conqueror: Player, conquered: Player) {
    if (conquered.isDisconnected() && conqueror.isOnSameTeam(conquered)) {
      const ships = conquered
        .units()
        .filter(
          (u) =>
            u.type() === UnitType.Warship ||
            u.type() === UnitType.TransportShip,
        );

      for (const ship of ships) {
        conqueror.captureUnit(ship);
      }
    }

    // Don't transfer gold when the conquered player didn't play (never attacked anyone)
    // This is especially important when starting gold is enabled
    const stats = this._stats.getPlayerStats(conquered);
    const attacksSent = stats?.attacks?.[ATTACK_INDEX_SENT] ?? 0n;
    const skipGoldTransfer =
      attacksSent === 0n && conquered.type() === PlayerType.Human;
    const gold = skipGoldTransfer ? 0n : conquered.gold();
    const goldCaptured = skipGoldTransfer
      ? 0n
      : this._config.conquerGoldAmount(conquered);

    if (skipGoldTransfer) {
      this.displayMessage(
        "events_display.conquered_no_gold",
        MessageType.CONQUERED_PLAYER,
        conqueror.id(),
        undefined,
        {
          name: conquered.displayName(),
        },
        undefined,
        conquered.id(),
      );
    } else {
      this.displayMessage(
        "events_display.received_gold_from_conquest",
        MessageType.CONQUERED_PLAYER,
        conqueror.id(),
        gold,
        {
          gold: renderNumber(goldCaptured),
          name: conquered.displayName(),
        },
        undefined,
        conquered.id(),
      );
      conqueror.addGold(goldCaptured);
      conquered.removeGold(gold);

      // Record stats
      this.stats().goldWar(conqueror, conquered, goldCaptured);
    }

    // OFM: per-kill log for standings (humans-only filtered in recordKill).
    this.stats().recordKill(conqueror, conquered, this.ticks());
    // OFM live standings: attribute the elimination so the live snapshot can
    // credit the kill (null when the conqueror has no client, e.g. a bot/nation),
    // and stamp the finishing place NOW rather than deferring to PlayerExecution:
    // if the game ends this tick (winner declared) the conquered player's
    // execution may never run again. Exclude the conquered player from the alive
    // count. PlayerExecution keeps the same stamp as a fallback for non-conquest
    // deaths; recordDeathPosition is first-write-wins, so this value sticks.
    this.stats().recordKilledBy(conquered, conqueror.clientID());
    this.stats().recordDeathPosition(
      conquered,
      this.players().filter(
        (p) => p !== conquered && p.type() !== PlayerType.Bot,
      ).length + 1,
    );

    // General XP for winning a war outright (fatia 4).
    conqueror.awardGeneralXp(
      conquered.type() === PlayerType.Bot
        ? GENERAL_XP_AWARDS.tribeEliminated
        : GENERAL_XP_AWARDS.playerEliminated,
      "war",
    );

    this.addUpdate({
      type: GameUpdateType.ConquestEvent,
      conquerorId: conqueror.id(),
      conqueredId: conquered.id(),
      gold: goldCaptured,
    });
  }
}

export const GameSnapshot = snapshotType({
  name: "Game",
  version: 7,
  migrations: {
    // v1 had no strong-diplomacy wars.
    1: (d) => ({ ...d, wars: [] }),
    // v2 had wars but no peace offers.
    2: (d) => ({ ...d, peaceProposals: [] }),
    // v3 had peace offers but no treaties or betrayal memory.
    3: (d) => ({
      ...d,
      treaties: [],
      treatyProposals: [],
      betrayalsAgainst: [],
    }),
    // v4 had treaties but no ultimatums or diplomatic embargoes.
    4: (d) => ({
      ...d,
      ultimatums: [],
      ultimatumCooldowns: [],
      ultimatumJustCauses: [],
      diplomaticEmbargoes: [],
      embargoToggleCooldowns: [],
    }),
    // v5 had betrayal memory but no total-just-cause retaliation.
    5: (d) => ({ ...d, betrayalRetaliations: [] }),
    // v6 had victim retaliation but no public betrayal exposure.
    6: (d) => ({ ...d, betrayalExposure: [] }),
  },
  schema: z.object({
    ticks: zInt(),
    startTick: zInt().nullable(),
    humans: z.array(PlayerInfoSchema),
    nations: z.array(NationSchema),
    players: z.array(zPlayerRef()),
    execs: z.array(zRef()),
    unInitExecs: z.array(zRef()),
    allianceRequests: z.array(zRef()),
    nextPlayerID: zInt(),
    nextUnitID: zInt(),
    nextAllianceID: zInt(),
    units: z.array(zRef()),
    planDrivenUnitIds: z.array(zInt()),
    unitGrid: z.array(z.array(z.tuple([UnitTypeSchema, z.array(zRef())]))),
    playerTeams: z.array(z.string()),
    botTeam: z.string(),
    isPaused: z.boolean(),
    winner: z
      .union([
        z.object({ player: zPlayerRef() }),
        z.object({ team: z.string() }),
      ])
      .nullable(),
    unitsVersion: zInt(),
    territoryVersion: zInt(),
    shipStaggers: z.object({ tradeShip: zInt(), transportShip: zInt() }),
    nationMirvTargets: z.array(z.tuple([z.string(), zInt()])),
    mirvsLaunched: zInt(),
    wars: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        declarerSmallID: zInt(),
        declaredAt: zInt(),
        activeAt: zInt(),
      }),
    ),
    peaceProposals: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        proposerSmallID: zInt(),
        proposedAt: zInt(),
        expiresAt: zInt(),
      }),
    ),
    treaties: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        startedAt: zInt(),
        expiresAt: zInt(),
      }),
    ),
    treatyProposals: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        proposerSmallID: zInt(),
        proposedAt: zInt(),
        expiresAt: zInt(),
      }),
    ),
    betrayalsAgainst: z.array(
      z.object({ victim: zInt(), betrayer: zInt(), count: zInt() }),
    ),
    betrayalRetaliations: z.array(
      z.object({ victim: zInt(), betrayer: zInt(), grantedAt: zInt() }),
    ),
    betrayalExposure: z.array(
      z.object({ betrayer: zInt(), expiresAt: zInt() }),
    ),
    ultimatums: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        issuerSmallID: zInt(),
        demandGold: zInt(),
        issuedAt: zInt(),
        expiresAt: zInt(),
      }),
    ),
    ultimatumCooldowns: z.array(
      z.object({ issuer: zInt(), target: zInt(), readyAt: zInt() }),
    ),
    ultimatumJustCauses: z.array(
      z.object({
        a: zInt(),
        b: zInt(),
        issuerSmallID: zInt(),
        expiresAt: zInt(),
      }),
    ),
    diplomaticEmbargoes: z.array(
      z.object({ issuer: zInt(), target: zInt(), startedAt: zInt() }),
    ),
    embargoToggleCooldowns: z.array(
      z.object({ issuer: zInt(), target: zInt(), readyAt: zInt() }),
    ),
    rail: VersionedSchema,
    water: VersionedSchema,
    sharedWaterCache: VersionedSchema,
    stats: VersionedSchema,
  }),
});
export type GameState = z.infer<typeof GameSnapshot.schema>;

const ALL_GAME_UPDATE_TYPES: readonly GameUpdateType[] = Object.values(
  GameUpdateType,
).filter((key): key is GameUpdateType => typeof key === "number");

const createGameUpdatesMap = (): GameUpdates => {
  const map = {} as GameUpdates;
  for (let i = 0; i < ALL_GAME_UPDATE_TYPES.length; i++) {
    map[ALL_GAME_UPDATE_TYPES[i]] = [];
  }
  return map;
};
