import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  AllPlayers,
  CARRIER_PLANE_COST,
  Difficulty,
  Gold,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import type { NationPersonality } from "@openfront/engine-api/game/GameUpdates";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  readVersioned,
  snapshotType,
  Versioned,
  zRef,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { assertNever } from "@openfront/engine-lib/Util";
import { z } from "zod";
import { Game, Player, Unit } from "../../game/Game";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../../snapshot/SnapshotContext";
import { BuildCarrierPlaneExecution } from "../BuildCarrierPlaneExecution";
import { ConstructionExecution } from "../ConstructionExecution";
import { spacedAnchor } from "../DefensiveLineExecution";
import { isSeaPort, isSeaTile } from "../SeaNavigation";
import { isRepairing, needsRepair } from "../ShipRepair";
import { UpgradeStructureExecution } from "../UpgradeStructureExecution";
import { personalityOf } from "./DiplomacyStrategy";
import {
  EMOJI_WARSHIP_RETALIATION,
  NationEmojiBehavior,
} from "./NationEmojiBehavior";
import type { NukeFund } from "./NationUtils";

export class NationWarshipBehavior {
  // Track our transport ships we currently own
  private trackedTransportShips: Set<Unit> = new Set();
  // Track our trade ships we currently own
  private trackedTradeShips: Set<Unit> = new Set();
  // Track incoming transport ships
  private trackedIncomingTransportShips: Set<Unit> = new Set();
  // Track incoming transport ships we have dealt with
  private dealtWithTransportShip: Set<Unit> = new Set();

  constructor(
    private random: PseudoRandom,
    private game: Game,
    private player: Player,
    private emojiBehavior: NationEmojiBehavior,
    private nukeFund: NukeFund | null = null,
  ) {}

  /**
   * Repair cycle (pack 30/12, itens 3/4): bot ships use the same
   * repair executions as humans — under 30% they leave formation
   * and repair at an own/ally port (ally bots accept, paid per
   * HP). The bot layer must not retask such a ship mid-cycle.
   */
  private shipRepairingOrCrippled(ship: Unit): boolean {
    return isRepairing(ship) || needsRepair(this.game, ship);
  }

  snapshot(w: SnapshotWriter): Versioned {
    // Sets are iterated in order and may hold dead units.
    const units = (set: Set<Unit>) => [...set].map((u) => w.unit(u));
    return w.versioned(NationWarshipBehaviorSnapshot, {
      trackedTransportShips: units(this.trackedTransportShips),
      trackedTradeShips: units(this.trackedTradeShips),
      trackedIncomingTransportShips: units(this.trackedIncomingTransportShips),
      dealtWithTransportShip: units(this.dealtWithTransportShip),
    });
  }

  /** Fills a prototype-only shell; only assigns (see README). */
  restoreSnapshot(
    raw: unknown,
    r: SnapshotReader,
    random: PseudoRandom,
    player: Player,
    emojiBehavior: NationEmojiBehavior,
    nukeFund: NukeFund | null,
  ): void {
    const s = readVersioned(NationWarshipBehaviorSnapshot, raw);
    const units = (refs: number[]) => new Set(refs.map((i) => r.unit(i)));
    this.random = random;
    this.game = r.game;
    this.player = player;
    this.emojiBehavior = emojiBehavior;
    this.nukeFund = nukeFund;
    this.trackedTransportShips = units(s.trackedTransportShips);
    this.trackedTradeShips = units(s.trackedTradeShips);
    this.trackedIncomingTransportShips = units(s.trackedIncomingTransportShips);
    this.dealtWithTransportShip = units(s.dealtWithTransportShip);
  }

  maybeSpawnWarship(): boolean {
    if (this.player === null) throw new Error("not initialized");
    if (this.game.config().isUnitDisabled(UnitType.Warship)) {
      return false;
    }
    if (!this.random.chance(50)) {
      return false;
    }
    const ports = this.player.units(UnitType.Port);
    const ships = this.player.units(UnitType.Warship);
    if (
      ports.length > 0 &&
      ships.length === 0 &&
      this.spareGold() > this.cost(UnitType.Warship)
    ) {
      const port = this.random.randElement(ports);
      const targetTile = this.warshipSpawnTile(port.tile(), 250);
      if (targetTile === null) {
        return false;
      }
      const canBuild = this.player.canBuild(UnitType.Warship, targetTile);
      if (canBuild === false) {
        return false;
      }
      this.game.addExecution(
        new ConstructionExecution(this.player, UnitType.Warship, targetTile),
      );
      return true;
    }
    return false;
  }

  private warshipSpawnTile(portTile: TileRef, radius: number): TileRef | null {
    for (let attempts = 0; attempts < 50; attempts++) {
      const randX = this.random.nextInt(
        this.game.x(portTile) - radius,
        this.game.x(portTile) + radius,
      );
      const randY = this.random.nextInt(
        this.game.y(portTile) - radius,
        this.game.y(portTile) + radius,
      );
      if (!this.game.isValidCoord(randX, randY)) {
        continue;
      }
      const tile = this.game.ref(randX, randY);
      // Sanity check
      if (!this.game.isWater(tile)) {
        continue;
      }
      return tile;
    }
    return null;
  }

  trackShipsAndRetaliate(): void {
    this.trackTransportShipsAndRetaliate();
    this.trackTradeShipsAndRetaliate();
    this.trackIncomingTransportsAndRetaliate();
  }

  // Send out a warship if our transport ship got captured
  private trackTransportShipsAndRetaliate(): void {
    if (this.game.config().isUnitDisabled(UnitType.TransportShip)) {
      return;
    }
    // Add any currently owned transport ships to our tracking set
    this.player
      .units(UnitType.TransportShip)
      .forEach((u) => this.trackedTransportShips.add(u));

    // Iterate tracked transport ships; if it got destroyed by an enemy:
    // retaliate. Deleting the current entry while iterating a Set is safe.
    for (const ship of this.trackedTransportShips) {
      if (!ship.isActive()) {
        // Distinguish between arrival/retreat and enemy destruction
        if (ship.wasDestroyedByEnemy() && ship.destroyer() !== undefined) {
          this.maybeRetaliateWithWarship(
            ship.tile(),
            ship.destroyer()!,
            "transport",
          );
        }
        this.trackedTransportShips.delete(ship);
      }
    }
  }

  // Send out a warship if our trade ship got captured
  private trackTradeShipsAndRetaliate(): void {
    // Add any currently owned trade ships to our tracking map
    this.player
      .units(UnitType.TradeShip)
      .forEach((u) => this.trackedTradeShips.add(u));

    // Iterate tracked trade ships; if we no longer own it, it was captured:
    // retaliate. Deleting the current entry while iterating a Set is safe.
    for (const ship of this.trackedTradeShips) {
      if (!ship.isActive()) {
        this.trackedTradeShips.delete(ship);
        continue;
      }
      if (ship.owner().id() !== this.player.id()) {
        // Ship was ours and is now owned by someone else -> captured
        this.maybeRetaliateWithWarship(ship.tile(), ship.owner(), "trade");
        this.trackedTradeShips.delete(ship);
      }
    }
  }

  private trackIncomingTransportsAndRetaliate(): void {
    // Add any transports which are targeting us to our tracking map
    for (const p of this.game.units(UnitType.TransportShip)) {
      const target = p.targetTile();
      if (
        target &&
        p.isActive() &&
        !p.transportShipState().isRetreating &&
        this.game.ownerID(target) === this.player?.smallID() &&
        p.owner().smallID() !== this.player?.smallID()
      ) {
        this.trackedIncomingTransportShips.add(p);
      }
    }

    // Deleting the current entry while iterating a Set is safe.
    for (const transport of this.trackedIncomingTransportShips) {
      const target = transport.targetTile();
      if (
        !transport.isActive() ||
        target === undefined ||
        transport.transportShipState().isRetreating
      ) {
        this.trackedIncomingTransportShips.delete(transport);
        this.dealtWithTransportShip.delete(transport);
        continue;
      }
      // Transport has already been dealt with
      if (this.dealtWithTransportShip.has(transport)) {
        continue;
      }

      const distanceToTarget = this.game.manhattanDist(
        transport.tile(),
        target,
      );
      // Too close to deal with
      if (distanceToTarget < 20) {
        this.dealtWithTransportShip.add(transport);
        continue;
      }

      // Possible dock snipe counter? Too niche?
      if (!transport.owner().isAlliedWith(this.player)) {
        if (
          this.game.hasUnitNearby(
            target,
            90,
            UnitType.Warship,
            this.player.id(),
            true,
          ) ||
          this.player.units(UnitType.Warship).filter((p) => {
            const patrolTile = p.warshipState().patrolTile;
            return (
              patrolTile !== undefined &&
              this.game.manhattanDist(target, patrolTile) < 90
            );
          }).length > 0
        ) {
          this.dealtWithTransportShip.add(transport);
          continue;
        }
        const oceanTiles = this.warshipSpawnTile(target, 30);
        if (oceanTiles === null) continue;
        this.maybeRetaliateWithWarship(
          oceanTiles,
          transport.owner(),
          "invasion",
        );
        this.dealtWithTransportShip.add(transport);
        break;
      }
    }
  }

  private maybeRetaliateWithWarship(
    tile: TileRef,
    enemy: Player,
    reason: "trade" | "transport" | "invasion",
  ): void {
    // Don't retaliate against ourselves (e.g. own nuke destroyed own ship)
    if (enemy === this.player) {
      return;
    }

    // One of ours already patrols there (sent by any trigger): don't pile up more
    if (this.warshipsCovering(tile).length > 0) {
      return;
    }

    // Don't send too many warships
    if (this.player.units(UnitType.Warship).length >= 10) {
      this.maybeMoveWarship(tile);
      return;
    }

    const { difficulty } = this.game.config().gameConfig();
    // In Easy never retaliate. In Medium retaliate with 15% chance. Hard with 50%, Impossible with 80%.
    if (
      (difficulty === Difficulty.Medium && this.random.nextInt(0, 100) < 15) ||
      (difficulty === Difficulty.Hard && this.random.nextInt(0, 100) < 50) ||
      (difficulty === Difficulty.Impossible && this.random.nextInt(0, 100) < 80)
    ) {
      const canBuild = this.player.canBuild(UnitType.Warship, tile);
      // Stopping an invasion may dip into the gold kept for nukes
      const affordable =
        reason === "invasion" ||
        this.spareGold() >= this.cost(UnitType.Warship);
      if (canBuild === false || !affordable) {
        this.maybeMoveWarship(tile);
        return;
      }
      this.game.addExecution(
        new ConstructionExecution(this.player, UnitType.Warship, tile),
      );
      this.emojiBehavior.maybeSendEmoji(enemy, EMOJI_WARSHIP_RETALIATION);
      this.player.updateRelation(enemy, reason === "trade" ? -7.5 : -15);
    }
  }

  // Send a squad at the fleet blocking our boats, all at once or not at all:
  // Hard as many ships as they have, Impossible one more
  clearSeaLane(blocker: Unit): void {
    if (this.game.config().isUnitDisabled(UnitType.Warship)) return;
    const { difficulty } = this.game.config().gameConfig();
    const target = blocker.tile();
    const fleet = this.hostileWarshipsNear(target);
    let wanted: number;
    switch (difficulty) {
      case Difficulty.Easy:
      case Difficulty.Medium:
        return;
      case Difficulty.Hard:
        wanted = fleet;
        break;
      case Difficulty.Impossible:
        wanted = fleet + 1;
        break;
      default:
        assertNever(difficulty);
    }

    const covering = this.warshipsCovering(target);
    const component = this.game.getWaterComponent(target);
    // Ships with enemies around their patrol tile are busy; pulling them away would thrash
    const spare = this.player
      .units(UnitType.Warship)
      .filter((w) => {
        const state = w.warshipState();
        return (
          !covering.includes(w) &&
          state.state === "patrolling" &&
          this.game.getWaterComponent(w.tile()) === component &&
          (state.patrolTile === undefined ||
            this.hostileWarshipsNear(state.patrolTile) === 0)
        );
      })
      .sort(
        (a, b) =>
          this.game.manhattanDist(a.tile(), target) -
          this.game.manhattanDist(b.tile(), target),
      );
    const recruits = spare.slice(0, Math.max(0, wanted - covering.length));
    const builds = wanted - covering.length - recruits.length;
    // Ships sent in one by one get sunk one by one
    if (builds > 0) {
      if (this.player.units(UnitType.Warship).length + builds > 10) return;
      // Each ship we own raises the price of the next
      let total = 0n;
      for (let i = 0; i < builds; i++) {
        total += this.cost(UnitType.Warship, i);
      }
      if (this.spareGold() < total) return;
      if (this.player.canBuild(UnitType.Warship, target) === false) return;
    }
    for (const w of recruits) {
      w.updateWarshipState({ patrolTile: target });
    }
    for (let i = 0; i < builds; i++) {
      this.game.addExecution(
        new ConstructionExecution(this.player, UnitType.Warship, target),
      );
    }
  }

  private hostileWarshipsNear(tile: TileRef): number {
    return this.game
      .nearbyUnits(
        tile,
        this.game.config().warshipTargettingRange(),
        UnitType.Warship,
      )
      .filter(({ unit }) => unit.owner().canAttackPlayer(this.player, true))
      .length;
  }

  // Our warships on the same water whose patrol area includes `tile`
  private warshipsCovering(tile: TileRef): Unit[] {
    const component = this.game.getWaterComponent(tile);
    const patrolRange = this.game.config().warshipPatrolRange();
    return this.player.units(UnitType.Warship).filter((w) => {
      const patrolTile = w.warshipState().patrolTile;
      return (
        patrolTile !== undefined &&
        this.game.getWaterComponent(w.tile()) === component &&
        this.game.manhattanDist(patrolTile, tile) <= patrolRange
      );
    });
  }

  private maybeMoveWarship(tile: TileRef): void {
    // Make sure we are targeting water
    if (this.game.isWater(tile)) {
      const warship = this.player
        .units(UnitType.Warship)
        .filter((p) => {
          const patrolTile = p.warshipState().patrolTile;
          return (
            !this.shipRepairingOrCrippled(p) &&
            patrolTile !== undefined &&
            // Dont send ships which are already traveling
            this.game.manhattanDist(p.tile(), patrolTile) < 130
          );
        })
        .sort((a, b) => {
          // Sort by distance (closest first)
          const distA = this.game.manhattanDist(a.tile(), tile);
          const distB = this.game.manhattanDist(b.tile(), tile);
          return distA - distB;
        })[0];

      if (warship) {
        warship.updateWarshipState({ patrolTile: tile });
      }
    }
  }

  // Prevent warship infestations: if current player is one of the 3 richest and an enemy has too many warships, send a counter-warship.
  // What is a warship infestation? A player tries to dominate the entire ocean to block all trade and transport boats.
  counterWarshipInfestation(): void {
    if (!this.shouldCounterWarshipInfestation()) {
      return;
    }

    const isTeamGame = this.player.team() !== null;

    if (!this.isRichPlayer(isTeamGame)) {
      return;
    }

    const target = this.findWarshipInfestationCounterTarget(isTeamGame);
    if (target !== null) {
      this.buildCounterWarship(target);
    }
  }

  private shouldCounterWarshipInfestation(): boolean {
    if (this.game.config().isUnitDisabled(UnitType.Warship)) {
      return false;
    }

    // Only the smart nations can do this
    const { difficulty } = this.game.config().gameConfig();
    if (
      difficulty !== Difficulty.Hard &&
      difficulty !== Difficulty.Impossible
    ) {
      return false;
    }

    // Quit early if there aren't many warships in the game
    if (this.game.unitCount(UnitType.Warship) <= 10) {
      return false;
    }

    // Quit early if we can't afford a warship
    if (this.cost(UnitType.Warship) > this.spareGold()) {
      return false;
    }

    // Quit early if we don't have a port to send warships from
    if (this.player.units(UnitType.Port).length === 0) {
      return false;
    }

    // Don't send too many warships
    if (this.player.units(UnitType.Warship).length >= 10) {
      return false;
    }

    return true;
  }

  // Check if current player is one of the 3 richest (We don't want poor nations to use their precious gold on this)
  private isRichPlayer(isTeamGame: boolean): boolean {
    const players = this.game.players().filter((p) => {
      if (p.type() === PlayerType.Human) return false;
      return isTeamGame ? p.team() === this.player.team() : true;
    });
    const topThree = players
      .sort((a, b) => Number(b.gold() - a.gold()))
      .slice(0, 3);
    return topThree.some((p) => p.id() === this.player.id());
  }

  private findWarshipInfestationCounterTarget(
    isTeamGame: boolean,
  ): { player: Player; warship: Unit } | null {
    return isTeamGame
      ? this.findTeamGameWarshipTarget()
      : this.findFreeForAllWarshipTarget();
  }

  private findTeamGameWarshipTarget(): {
    player: Player;
    warship: Unit;
  } | null {
    const enemyTeamWarships = new Map<
      string,
      { count: number; team: string; players: Player[] }
    >();

    let ownFleet = 0;
    for (const p of this.game.players()) {
      // Skip friendly players (our team and allies), but count their warships
      if (this.player.isFriendly(p) || p.id() === this.player.id()) {
        ownFleet += p.units(UnitType.Warship).length;
        continue;
      }

      const team = p.team();
      if (team === null) continue;

      const teamKey = team.toString();
      const warshipCount = p.units(UnitType.Warship).length;

      if (!enemyTeamWarships.has(teamKey)) {
        enemyTeamWarships.set(teamKey, {
          count: 0,
          team: teamKey,
          players: [],
        });
      }
      const teamData = enemyTeamWarships.get(teamKey)!;
      teamData.count += warshipCount;
      teamData.players.push(p);
    }

    // Find team with more than 15 warships that outnumbers our team and allies
    for (const [, teamData] of enemyTeamWarships.entries()) {
      if (teamData.count > 15 && teamData.count > ownFleet) {
        // Find player in that team with most warships
        const playerWithMostWarships = teamData.players.reduce(
          (max, p) => {
            const count = p.units(UnitType.Warship).length;
            const maxCount = max ? max.units(UnitType.Warship).length : 0;
            return count > maxCount ? p : max;
          },
          null as Player | null,
        );

        if (playerWithMostWarships) {
          const warships = playerWithMostWarships.units(UnitType.Warship);
          if (warships.length > 3) {
            return {
              player: playerWithMostWarships,
              warship: this.random.randElement(warships),
            };
          }
        }
      }
    }

    return null;
  }

  private findFreeForAllWarshipTarget(): {
    player: Player;
    warship: Unit;
  } | null {
    const enemies = this.game
      .players()
      .filter((p) => !this.player.isFriendly(p) && p.id() !== this.player.id());

    for (const enemy of enemies) {
      const enemyWarships = enemy.units(UnitType.Warship);
      if (enemyWarships.length > 10) {
        return {
          player: enemy,
          warship: this.random.randElement(enemyWarships),
        };
      }
    }

    return null;
  }

  private buildCounterWarship(target: { player: Player; warship: Unit }): void {
    const canBuild = this.player.canBuild(
      UnitType.Warship,
      target.warship.tile(),
    );
    if (canBuild === false) {
      this.maybeMoveWarship(target.warship.tile());
      return;
    }

    this.game.addExecution(
      new ConstructionExecution(
        this.player,
        UnitType.Warship,
        target.warship.tile(),
      ),
    );
    this.emojiBehavior.sendEmoji(AllPlayers, EMOJI_WARSHIP_RETALIATION);
  }

  /**
   * Special naval units: nations build and use submarine / destroyer /
   * naval mine / aircraft carrier by personality and economy, paying the
   * normal cost out of spare gold (the nuke fund stays untouched, no
   * resource cheating):
   *
   * - merchant / isolationist: defensive minefield + sonar destroyers
   *   first; a submarine only once at war, a carrier only when rich.
   * - expansionist: submarine + carrier first (offensive), destroyer
   *   escort and a few mines after.
   * - vengeful: submarines first, mines to punish a return visit.
   *
   * Difficulty scales caps, the spare-gold reserve kept after a buy and
   * how often the nation reconsiders — it no longer switches the whole
   * fleet off: Easy is the single-player default, and banning specials
   * there meant bots never used them in a normal match (feedback
   * 2026-12-28). Easy nations still field a small defensive fleet, just
   * later and poorer. Caps (per type and total) keep the special fleet
   * from eating the economy; the escalating unit cost does the rest.
   *
   * Offensive use is retasked on every nation tick, not only when a buy
   * happens: submarines/carriers patrol the nearest coastal war enemy's
   * port (torpedo / plane range), destroyers hunt a detected
   * submarine/mine near our ports, and in peacetime offensive ships are
   * recalled to our own coast so a lingering patrol cannot declare a
   * war the diplomacy layer never chose. Every shot still passes the
   * strong-diplomacy gate inside SpecialNavalExecution.
   *
   * Rodada 28/12 rules, bot side: stealth units only attack on the
   * owner's order, so a bot submarine fires only when this AI
   * explicitly orders a target in wartime (retaskSpecialUnits);
   * mines are planted by destroyers on an explicit plant decision
   * (defensive personalities plant up to their cap first); and the
   * nation upgrades its special fleet's home port toward level 3
   * when rich, so bot salvos/plane wings/AA magazines grow with
   * naval level exactly like the player's.
   */
  maybeSpawnSpecialUnits(): void {
    const ports = this.player
      .units(UnitType.Port)
      .filter((port) => port.isActive() && !port.isUnderConstruction());
    if (ports.length === 0) return;

    const { difficulty } = this.game.config().gameConfig();
    const plan = specialNavalPlan(personalityOf(this.player), difficulty);
    // Special ships are only built at a sea port (too big for rivers):
    // a nation whose ports are all river/lake ports fields no
    // specials (mines need a destroyer to plant them), instead of
    // spawning capital ships trapped in the channel.
    const hasSeaPort = ports.some((port) => isSeaPort(this.game, port.tile()));
    const threat = this.specialThreatNearPorts(ports);
    const warEnemy = this.coastalWarEnemy(ports);
    this.retaskSpecialUnits(ports, threat, warEnemy);
    this.maybeDefensiveLine(ports, warEnemy);

    // Explicit decisions that are not purchases: order a destroyer
    // to plant a mine, or upgrade the fleet's home port. One action
    // per nation tick, each behind its own reserve/cap checks.
    if (this.maybeReplaceCarrierPlane()) return;
    if (this.maybePlantMine(plan, ports, warEnemy, threat)) return;
    if (this.maybeUpgradeHomePort(ports, difficulty)) return;

    if (!this.random.chance(plan.odds)) return;
    if (this.specialCount() >= plan.totalCap) return;

    // A detected submarine/mine near our ports outranks the plan: sonar
    // first, at a thinner reserve than a peacetime escort.
    if (
      threat !== undefined &&
      hasSeaPort &&
      this.tryBuildSpecial(
        UnitType.Destroyer,
        threat.tile(),
        plan.caps[UnitType.Destroyer],
        Math.min(plan.spare[UnitType.Destroyer], 1.3),
      )
    ) {
      return;
    }

    const savingForCarrier =
      this.player.units(UnitType.AircraftCarrier).length === 0 &&
      this.specialWanted(UnitType.AircraftCarrier, warEnemy, threat) &&
      (personalityOf(this.player) === "expansionist" ||
        personalityOf(this.player) === "merchant") &&
      this.spareGold() > this.cost(UnitType.AircraftCarrier) / 5n;

    // Two passes over the personality order: the first unit of each
    // preferred type before seconds, so a merchant gets a destroyer
    // instead of eight mines, and an expansionist who cannot yet afford
    // a carrier still fields a destroyer/mine meanwhile. While saving
    // for a carrier (escort already at sea, a third of the price in
    // spare gold), every other special buy waits — first hulls
    // included: at the doubled 2.5M carrier price (2026-12-29) the
    // old seconds-only block let a first submarine/destroyer eat the
    // fund on every reconsider and no bot carrier ever launched in
    // 6,000-tick South America simulations.
    for (const firstOnly of [true, false]) {
      for (const type of plan.order) {
        if (firstOnly && this.player.units(type).length > 0) continue;
        if (savingForCarrier && type !== UnitType.AircraftCarrier) {
          continue;
        }
        if (!this.specialWanted(type, warEnemy, threat)) continue;
        if (!hasSeaPort) continue;
        if (type === UnitType.NavalMine) {
          // Mines are planted by destroyers, never bought: wanting
          // a minefield with no destroyer at sea means building the
          // minelayer first (defensive personalities' first hull).
          if (this.player.units(UnitType.Destroyer).length === 0) {
            const tile = this.specialTile(UnitType.Destroyer, ports, warEnemy);
            if (
              tile !== null &&
              this.tryBuildSpecial(
                UnitType.Destroyer,
                tile,
                plan.caps[UnitType.Destroyer],
                plan.spare[UnitType.Destroyer],
              )
            ) {
              return;
            }
          }
          continue;
        }
        const tile = this.specialTile(type, ports, warEnemy);
        if (tile === null) continue;
        if (
          this.tryBuildSpecial(type, tile, plan.caps[type], plan.spare[type])
        ) {
          return;
        }
      }
    }
  }

  /**
   * Finite wing (2026-12-29): a carrier below capacity builds a
   * PAID replacement plane when spare gold covers it with reserve
   * to spare — lost planes never regenerate free, for bots either.
   */
  /**
   * Defensive line, bot side (Matheus 2026-12-29, minimal): in a
   * coastal war, a destroyer already near a valuable port (level
   * 2+) anchors as an AA/sonar screen; peace releases the line.
   * Same anchor/spacing rules as the player's button.
   */
  private maybeDefensiveLine(
    ports: Unit[],
    warEnemy: Player | undefined,
  ): void {
    const destroyers = this.player
      .units(UnitType.Destroyer)
      .filter((d) => d.isActive() && !d.isUnderConstruction());
    if (warEnemy === undefined) {
      for (const d of destroyers) {
        if (d.warshipState().defensiveLineAnchor !== undefined) {
          d.updateWarshipState({ defensiveLineAnchor: undefined });
        }
      }
      return;
    }
    const valuable = ports.filter((port) => port.level() >= 2);
    if (valuable.length === 0) return;
    for (const d of destroyers) {
      if (d.warshipState().defensiveLineAnchor !== undefined) continue;
      if (this.shipRepairingOrCrippled(d)) continue;
      const nearPort = valuable.some(
        (port) =>
          this.game.euclideanDistSquared(d.tile(), port.tile()) <= 70 * 70,
      );
      if (!nearPort) continue;
      const anchor = spacedAnchor(this.game, d);
      d.updateWarshipState({
        defensiveLineAnchor: anchor,
        patrolTile: anchor,
      });
    }
  }

  private maybeReplaceCarrierPlane(): boolean {
    if (this.spareGold() <= BigInt(CARRIER_PLANE_COST) * 2n) return false;
    for (const carrier of this.player.units(UnitType.AircraftCarrier)) {
      if (!carrier.isActive() || carrier.isUnderConstruction()) continue;
      const state = carrier.warshipState();
      const capacity = state.maxPlanes;
      if (capacity === undefined) continue;
      if ((state.planesInWing ?? capacity) >= capacity) continue;
      this.game.addExecution(
        new BuildCarrierPlaneExecution(this.player, carrier.id()),
      );
      return true;
    }
    return false;
  }

  /**
   * Explicit mine-plant decision: an idle destroyer is ordered to
   * plant the next mine of the defensive field near our ports.
   * Defensive personalities (merchant/isolationist) and vengeful
   * plant up to their cap whenever the reserve allows;
   * expansionists plant a token field in peacetime and fill it in
   * wartime. The destroyer pays the normal mine cost and obeys
   * its plant cooldown inside SpecialNavalExecution.
   */
  private maybePlantMine(
    plan: SpecialNavalPlan,
    ports: Unit[],
    warEnemy: Player | undefined,
    threat: Unit | undefined,
  ): boolean {
    if (this.game.config().isUnitDisabled(UnitType.NavalMine)) return false;
    const mines = this.player.units(UnitType.NavalMine).length;
    const destroyers = this.player.units(UnitType.Destroyer);
    const pending = destroyers.filter(
      (d) => d.warshipState().orderedPlantTile !== undefined,
    ).length;
    if (mines + pending >= plan.caps[UnitType.NavalMine]) return false;
    if (this.specialCount() + pending >= plan.totalCap) return false;
    const personality = personalityOf(this.player);
    if (
      personality === "expansionist" &&
      warEnemy === undefined &&
      threat === undefined &&
      mines + pending >= 2
    ) {
      return false;
    }
    const cost = this.cost(UnitType.NavalMine);
    if (
      this.spareGold() * 10n <=
      cost * BigInt(Math.round(plan.spare[UnitType.NavalMine] * 10))
    ) {
      return false;
    }
    const now = this.game.ticks();
    const layer = destroyers.find(
      (d) =>
        d.isActive() &&
        !d.isUnderConstruction() &&
        d.warshipState().orderedTargetId === undefined &&
        d.warshipState().orderedPlantTile === undefined &&
        !this.shipRepairingOrCrippled(d) &&
        (d.warshipState().minePlantReadyTick ?? 0) <= now &&
        d.health() * 2 >= d.maxHealth(),
    );
    if (layer === undefined) return false;
    const tile = this.mineTile(ports);
    if (tile === null) return false;
    layer.updateWarshipState({
      orderedPlantTile: tile,
      patrolTile: tile,
    });
    layer.setTargetTile(undefined);
    return true;
  }

  /**
   * Upgrade the special fleet's home port toward level 3 when rich:
   * naval level is home-port level, so this is how bot submarine
   * salvos, carrier plane wings and destroyer AA magazines grow.
   * Concentrates on the fleet's actual home port (carrier first),
   * behind a thick spare-gold reserve that thins with difficulty.
   */
  private maybeUpgradeHomePort(ports: Unit[], difficulty: Difficulty): boolean {
    const fleet =
      this.player.units(UnitType.Submarine).length +
      this.player.units(UnitType.Destroyer).length +
      this.player.units(UnitType.AircraftCarrier).length;
    const hasCarrier = this.player.units(UnitType.AircraftCarrier).length > 0;
    if (fleet < 2 && !hasCarrier) return false;
    if (!this.random.chance(2)) return false;
    const seaPorts = ports.filter((port) => isSeaPort(this.game, port.tile()));
    if (seaPorts.length === 0) return false;
    // Upgrade the port the fleet actually calls home (carrier home
    // weighs most: its plane wing scales with level), not just the
    // highest-level port on the coast.
    const homeWeight = new Map<number, number>();
    for (const ship of this.player.units(
      UnitType.Submarine,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
    )) {
      const homePortId = ship.warshipState().homePortId;
      if (homePortId === undefined) continue;
      const weight = ship.type() === UnitType.AircraftCarrier ? 3 : 1;
      homeWeight.set(homePortId, (homeWeight.get(homePortId) ?? 0) + weight);
    }
    const home = seaPorts.reduce((best, port) => {
      const portWeight = homeWeight.get(port.id()) ?? 0;
      const bestWeight = homeWeight.get(best.id()) ?? 0;
      if (portWeight !== bestWeight) {
        return portWeight > bestWeight ? port : best;
      }
      return port.level() > best.level() ? port : best;
    });
    if (home.level() >= 3) return false;
    if (!this.player.canUpgradeUnit(home)) return false;
    const spareMultiple =
      difficulty === Difficulty.Easy
        ? 2.4
        : difficulty === Difficulty.Medium
          ? 1.9
          : difficulty === Difficulty.Hard
            ? 1.6
            : 1.35;
    const cost = this.cost(UnitType.Port);
    if (
      this.spareGold() * 10n <=
      cost * BigInt(Math.round(spareMultiple * 10))
    ) {
      return false;
    }
    this.game.addExecution(
      new UpgradeStructureExecution(this.player, home.id()),
    );
    return true;
  }

  /** Alive special units (all four types) owned by this nation. */
  private specialCount(): number {
    return (
      this.player.units(UnitType.Submarine).length +
      this.player.units(UnitType.Destroyer).length +
      this.player.units(UnitType.AircraftCarrier).length +
      this.player.units(UnitType.NavalMine).length
    );
  }

  /**
   * Whether the plan's next unit of this type makes sense right now:
   * mines/destroyers are defensive (always), submarines are offensive
   * (war, a detected threat, or an offensive personality building up in
   * peacetime), and a carrier needs an escort hull already at sea.
   */
  private specialWanted(
    type: SpecialNavalType,
    warEnemy: Player | undefined,
    threat: Unit | undefined,
  ): boolean {
    switch (type) {
      case UnitType.NavalMine:
      case UnitType.Destroyer:
        return true;
      case UnitType.Submarine: {
        if (warEnemy !== undefined || threat !== undefined) return true;
        const personality = personalityOf(this.player);
        return personality === "expansionist" || personality === "vengeful";
      }
      case UnitType.AircraftCarrier:
        return (
          this.player.units(UnitType.Warship).length >= 1 ||
          this.player.units(UnitType.Destroyer).length >= 1
        );
    }
  }

  /** Patrol/lay tile for a new special unit of this type. */
  private specialTile(
    type: SpecialNavalType,
    ports: Unit[],
    warEnemy: Player | undefined,
  ): TileRef | null {
    switch (type) {
      case UnitType.NavalMine:
        return this.mineTile(ports);
      case UnitType.Destroyer:
        return this.waterNearPorts(ports, 100);
      case UnitType.Submarine:
        // Torpedo range is 75 (29/12n) and the patrol wanders 45
        // around the patrol tile, so anchor close to the enemy
        // port; in peacetime (offensive build-up) stay on our coast.
        return warEnemy !== undefined
          ? this.waterNearEnemyPort(warEnemy, ports, 45)
          : this.waterNearPorts(ports, 110);
      case UnitType.AircraftCarrier:
        // Plane range is 220 (29/12n): anchor off the enemy coast,
        // not on top of it, so the carrier itself stays out of
        // torpedo water (75) while its planes still reach.
        return warEnemy !== undefined
          ? this.waterNearEnemyPort(
              warEnemy,
              ports,
              Math.round(this.game.config().carrierPlaneRange() * 0.64),
            )
          : this.waterNearPorts(ports, 130);
    }
  }

  /**
   * A water tile near one of our ports on the same water component as
   * that port — the spawn rule canBuild enforces. Without the component
   * check, a tile across a land/river divide is refused every time and
   * the nation silently never builds the ship.
   */
  private waterNearPorts(
    ports: Unit[],
    radius: number,
    seaOnly = true,
  ): TileRef | null {
    // River/coastal ports may have no non-shoreline water nearby at
    // all; shoreline water still spawns and patrols fine, so fall back
    // to it (and to a wider search) before giving up on the build.
    // Special ships patrol the sea only, so their anchor tile must be
    // a sea tile: anchoring in the river left bots parked in the
    // channel (or frozen trying to reach the anchor).
    const candidates = seaOnly
      ? ports.filter((port) => isSeaPort(this.game, port.tile()))
      : ports;
    if (candidates.length === 0) return null;
    for (const [searchRadius, shoreline] of [
      [radius, false],
      [radius, true],
      [radius * 2, true],
      [radius * 3, true],
    ] as const) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const port = this.random.randElement(candidates);
        const component = this.game.getWaterComponent(port.tile());
        const tile = this.waterNear(
          port.tile(),
          searchRadius,
          shoreline,
          seaOnly,
        );
        if (tile === null) continue;
        if (
          component === null ||
          this.game.hasWaterComponent(tile, component)
        ) {
          return tile;
        }
      }
    }
    return null;
  }

  /** Enemy-coast tile our ports can actually spawn a ship toward. */
  private waterNearEnemyPort(
    warEnemy: Player,
    ports: Unit[],
    radius: number,
  ): TileRef | null {
    const enemyPort = warEnemy.units(UnitType.Port)[0];
    for (let attempt = 0; attempt < 16; attempt++) {
      const tile = this.waterNear(enemyPort.tile(), radius, attempt >= 8, true);
      if (tile === null) continue;
      const component = this.game.getWaterComponent(tile);
      if (
        component !== null &&
        ports.some(
          (port) =>
            isSeaPort(this.game, port.tile()) &&
            this.game.hasWaterComponent(port.tile(), component),
        )
      ) {
        return tile;
      }
    }
    return null;
  }

  /**
   * A mine tile near a sea port, spread from the mines already laid.
   * Sea tiles only (2026-12-29): a river plant tile sent the
   * destroyer to the river mouth, where the plant order could never
   * complete (too big for the channel, plant range short of the
   * tile) and it sat parked with the order forever — one of the
   * "stuck special" sightings. Mines themselves may sit in a river
   * on a human order; the bot field is defensive sea water.
   */
  private mineTile(ports: Unit[]): TileRef | null {
    const seaPorts = ports.filter((port) => isSeaPort(this.game, port.tile()));
    if (seaPorts.length === 0) return null;
    const own = this.player.units(UnitType.NavalMine);
    let fallback: TileRef | null = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      const port = this.random.randElement(seaPorts);
      const tile =
        this.waterNear(port.tile(), 50, false, true) ??
        this.waterNear(port.tile(), 50, true, true);
      if (tile === null) continue;
      const component = this.game.getWaterComponent(port.tile());
      if (component !== null && !this.game.hasWaterComponent(tile, component)) {
        continue;
      }
      fallback ??= tile;
      const crowded = own.some(
        (mine) => this.game.manhattanDist(mine.tile(), tile) < 14,
      );
      if (!crowded) return tile;
    }
    return fallback;
  }

  private tryBuildSpecial(
    type: SpecialNavalType,
    tile: TileRef,
    cap: number,
    spareMultiple: number,
  ): boolean {
    // Mines are planted by destroyers (maybePlantMine), never bought.
    if (type === UnitType.NavalMine) return false;
    if (this.game.config().isUnitDisabled(type)) return false;
    if (this.player.units(type).length >= cap) return false;
    const cost = this.cost(type);
    // spareMultiple may be fractional; compare in tenth-units to
    // stay in bigint arithmetic. The reserve left after the buy is
    // (spareMultiple - 1) * cost. A carrier may dip into half the
    // nuke fund (2026-12-29): at 2.5M it otherwise never launches
    // on Easy, where a rich coastal nation ends a 6,000-tick match
    // holding ~4M gold of which the fund keeps most of the spare —
    // the nation is choosing the capital ship over the next nuke,
    // at the full price either way.
    let spare = this.spareGold();
    if (type === UnitType.AircraftCarrier) {
      const kept = this.player.gold() - spare;
      spare = this.player.gold() - kept / 2n;
    }
    if (spare * 10n <= cost * BigInt(Math.round(spareMultiple * 10))) {
      return false;
    }
    if (this.player.canBuild(type, tile) === false) return false;
    this.game.addExecution(new ConstructionExecution(this.player, type, tile));
    return true;
  }

  /** Enemy submarine/mine close enough to our ports to react to. */
  private specialThreatNearPorts(ports: Unit[]): Unit | undefined {
    // Cheap global guard: no enemy submarine/mine anywhere, no scan.
    const enemySpecials =
      this.game.unitCount(UnitType.Submarine) -
      this.player.units(UnitType.Submarine).length +
      (this.game.unitCount(UnitType.NavalMine) -
        this.player.units(UnitType.NavalMine).length);
    if (enemySpecials <= 0) return undefined;
    for (const port of ports) {
      for (const { unit } of this.game.nearbyUnits(port.tile(), 100, [
        UnitType.Submarine,
        UnitType.NavalMine,
      ])) {
        if (
          unit.isActive() &&
          unit.owner() !== this.player &&
          !this.player.isFriendly(unit.owner())
        ) {
          return unit;
        }
      }
    }
    return undefined;
  }

  /**
   * The nearest real player we are at war with (or, under classic
   * rules, any non-friendly) who has a port: the offensive target.
   */
  private coastalWarEnemy(ports: Unit[]): Player | undefined {
    let best: Player | undefined;
    let bestDist = Infinity;
    for (const other of this.game.players()) {
      if (
        other === this.player ||
        !other.isAlive() ||
        other.type() === PlayerType.Bot ||
        this.player.isFriendly(other) ||
        other.units(UnitType.Port).length === 0
      ) {
        continue;
      }
      if (
        this.game.config().strongDiplomacy() &&
        !this.game.isWarActive(this.player, other)
      ) {
        continue;
      }
      const dist = Math.min(
        ...other
          .units(UnitType.Port)
          .map((enemyPort) =>
            Math.min(
              ...ports.map((port) =>
                this.game.manhattanDist(port.tile(), enemyPort.tile()),
              ),
            ),
          ),
      );
      if (dist < bestDist) {
        bestDist = dist;
        best = other;
      }
    }
    return best;
  }

  /** Point existing special ships at the current threat / war enemy. */
  private retaskSpecialUnits(
    ports: Unit[],
    threat: Unit | undefined,
    warEnemy: Player | undefined,
  ): void {
    if (threat !== undefined) {
      for (const destroyer of this.player.units(UnitType.Destroyer)) {
        if (destroyer.warshipState().orderedTargetId !== undefined) continue;
        if (this.shipRepairingOrCrippled(destroyer)) continue;
        // A threat inside a river is out of a destroyer's reach (too
        // big for the channel); anchoring there parks it at the mouth.
        if (!isSeaTile(this.game, threat.tile())) continue;
        // Hunting the threat outranks a pending mine-plant order.
        destroyer.updateWarshipState({
          patrolTile: threat.tile(),
          orderedPlantTile: undefined,
        });
        destroyer.setTargetTile(undefined);
      }
    }
    const offensive = this.player.units(
      UnitType.Submarine,
      UnitType.AircraftCarrier,
    );
    // Carrier escort (29/12f): the carrier's own defence was cut
    // (900 HP) so it depends on a strike group. Destroyers with no
    // threat to hunt patrol around the carrier instead of wandering
    // home waters, and an unescorted carrier anchors farther from
    // the enemy coast (still inside its 220 plane range, 29/12n).
    const carriers = this.player.units(UnitType.AircraftCarrier);
    if (threat === undefined && carriers.length > 0) {
      for (const destroyer of this.player.units(UnitType.Destroyer)) {
        if (destroyer.warshipState().orderedTargetId !== undefined) continue;
        if (destroyer.warshipState().orderedPlantTile !== undefined) continue;
        if (this.shipRepairingOrCrippled(destroyer)) continue;
        destroyer.updateWarshipState({ patrolTile: carriers[0].tile() });
        destroyer.setTargetTile(undefined);
      }
    }
    if (offensive.length === 0) return;
    if (warEnemy !== undefined) {
      const enemyPort = warEnemy.units(UnitType.Port)[0];
      for (const ship of offensive) {
        if (this.shipRepairingOrCrippled(ship)) continue;
        if (ship.type() === UnitType.Submarine) {
          // Stealth rule: the submarine fires ONLY on an explicit
          // order, so the AI decision is to order a target now
          // (capital ships first). Without a target in reach it
          // sails to the enemy coast and waits for the next
          // decision — it never torpedoes by reflex.
          if (this.orderSubmarineTarget(ship, warEnemy)) continue;
        }
        if (ship.warshipState().orderedTargetId !== undefined) continue;
        const patrol = ship.warshipState().patrolTile;
        const escorted =
          ship.type() !== UnitType.AircraftCarrier ||
          this.player
            .units(UnitType.Destroyer)
            .some((d) => this.game.manhattanDist(d.tile(), ship.tile()) <= 160);
        const planeRange = this.game.config().carrierPlaneRange();
        const anchor =
          ship.type() === UnitType.Submarine
            ? 45
            : escorted
              ? Math.round(planeRange * 0.64) // ~140 of 220
              : Math.round(planeRange * 0.86); // ~190 of 220
        if (
          patrol === undefined ||
          this.game.manhattanDist(patrol, enemyPort.tile()) > anchor + 90
        ) {
          const tile = this.waterNearEnemyPort(warEnemy, ports, anchor);
          if (tile !== null) {
            ship.updateWarshipState({ patrolTile: tile });
            ship.setTargetTile(undefined);
          }
        }
      }
      return;
    }
    // Peacetime: stand down any submarine attack order (stealth
    // units do not fire without a current owner decision) and
    // recall offensive ships patrolling a foreign coast to our own
    // ports; the next war retasks them again.
    for (const ship of offensive) {
      if (this.shipRepairingOrCrippled(ship)) continue;
      if (
        ship.type() === UnitType.Submarine &&
        ship.warshipState().orderedTargetId !== undefined
      ) {
        ship.updateWarshipState({ orderedTargetId: undefined });
        ship.setTargetUnit(undefined);
      }
      if (ship.warshipState().orderedTargetId !== undefined) continue;
      const patrol = ship.warshipState().patrolTile;
      if (patrol === undefined) continue;
      const nearHome = ports.some(
        (port) =>
          this.game.manhattanDist(patrol, port.tile()) <=
          this.game.config().carrierPlaneRange(),
      );
      if (!nearHome) {
        const tile = this.waterNearPorts(ports, 110);
        if (tile !== null) {
          ship.updateWarshipState({ patrolTile: tile });
          ship.setTargetTile(undefined);
        }
      }
    }
  }

  /**
   * The AI's explicit attack order for one submarine in wartime:
   * keep a still-valid ordered target, else order the best enemy
   * target within reach (carrier > warship > destroyer > transport
   * > trade > coastal port). Returns true when an order stands.
   */
  private orderSubmarineTarget(sub: Unit, warEnemy: Player): boolean {
    const orderedId = sub.warshipState().orderedTargetId;
    if (orderedId !== undefined) {
      const ordered = this.game.unit(orderedId);
      if (
        ordered !== undefined &&
        ordered.isActive() &&
        ordered.owner() === warEnemy
      ) {
        return true;
      }
      sub.updateWarshipState({ orderedTargetId: undefined });
      sub.setTargetUnit(undefined);
    }
    const types = [
      UnitType.AircraftCarrier,
      UnitType.Warship,
      UnitType.Destroyer,
      UnitType.TransportShip,
      UnitType.TradeShip,
      UnitType.Port,
    ] as const;
    let best: Unit | undefined;
    let bestPriority = 0;
    let bestDist = 0;
    for (const { unit, distSquared } of this.game.nearbyUnits(
      sub.tile(),
      280,
      types,
    )) {
      if (
        !unit.isActive() ||
        unit.owner() !== warEnemy ||
        unit.isUnderConstruction()
      ) {
        continue;
      }
      const priority = (types as readonly UnitType[]).indexOf(unit.type());
      if (
        best === undefined ||
        priority < bestPriority ||
        (priority === bestPriority && distSquared < bestDist)
      ) {
        best = unit;
        bestPriority = priority;
        bestDist = distSquared;
      }
    }
    if (best === undefined) return false;
    sub.updateWarshipState({
      orderedTargetId: best.id(),
      orderedMoveTile: undefined,
      // Never anchor the patrol in a river: a target up a channel
      // (warship in the river, river port) is hunted from the mouth,
      // and anchoring there parked the submarine in the channel
      // once the order cleared (2026-12-29 river-stuck hunt).
      patrolTile: isSeaTile(this.game, best.tile())
        ? best.tile()
        : sub.warshipState().patrolTile,
    });
    sub.setTargetUnit(best);
    return true;
  }

  /** A random water tile within radius of a tile, or null. */
  private waterNear(
    tile: TileRef,
    radius: number,
    allowShoreline = false,
    seaOnly = false,
  ): TileRef | null {
    for (let attempts = 0; attempts < 40; attempts++) {
      const x = this.random.nextInt(
        this.game.x(tile) - radius,
        this.game.x(tile) + radius,
      );
      const y = this.random.nextInt(
        this.game.y(tile) - radius,
        this.game.y(tile) + radius,
      );
      if (!this.game.isValidCoord(x, y)) continue;
      const candidate = this.game.ref(x, y);
      if (
        this.game.isWater(candidate) &&
        (allowShoreline || !this.game.isShoreline(candidate)) &&
        (!seaOnly || isSeaTile(this.game, candidate))
      ) {
        return candidate;
      }
    }
    return null;
  }

  /** Gold for warships that don't stop an invasion: not what's set aside for nukes at the runaway leader, and with atom bombs disabled, silo owners keep a hydrogen bomb's price. */
  private spareGold(): Gold {
    const config = this.game.config();
    let kept = this.nukeFund?.nukeFund() ?? 0n;
    if (
      config.isUnitDisabled(UnitType.AtomBomb) &&
      !config.isUnitDisabled(UnitType.HydrogenBomb) &&
      this.player.unitCount(UnitType.MissileSilo) > 0
    ) {
      const hydro = this.cost(UnitType.HydrogenBomb);
      if (hydro > kept) kept = hydro;
    }
    return this.player.gold() - kept;
  }

  private cost(type: UnitType, extraUnits: number = 0): Gold {
    return this.game.unitInfo(type).cost(this.game, this.player, extraUnits);
  }
}

export type SpecialNavalType =
  | UnitType.Submarine
  | UnitType.Destroyer
  | UnitType.AircraftCarrier
  | UnitType.NavalMine;

export interface SpecialNavalPlan {
  /** Purchase priority order for this personality. */
  order: SpecialNavalType[];
  /** Alive cap per type. */
  caps: Record<SpecialNavalType, number>;
  /**
   * Spare gold required, as a multiple of the unit's current cost, so
   * the reserve left after buying is (multiple - 1) * cost.
   */
  spare: Record<SpecialNavalType, number>;
  /** Alive cap across all special types (economy guard). */
  totalCap: number;
  /** Reconsider with probability 1/odds per nation tick. */
  odds: number;
}

/**
 * Spare multiples after the 2026-12-29 specials-economy repricing
 * (destroyer 750k, submarine 1.5M, carrier 10M, mine 75k): each
 * multiple compressed toward 1 so the absolute reserve kept after
 * a buy stays sane instead of scaling with the price — otherwise
 * Easy/Medium nations hoard forever and specials vanish. The hull
 * still costs the full price, same as the player; only the idle
 * reserve shrinks. Carrier stays 1.1 (quantized tenths): at 10M
 * even that is a 1M reserve.
 */
const SPECIAL_PLANS: Record<NationPersonality, SpecialNavalPlan> = {
  merchant: {
    order: [
      UnitType.NavalMine,
      UnitType.Destroyer,
      UnitType.Submarine,
      UnitType.AircraftCarrier,
    ],
    caps: {
      [UnitType.NavalMine]: 8,
      [UnitType.Destroyer]: 3,
      [UnitType.Submarine]: 1,
      [UnitType.AircraftCarrier]: 1,
    },
    spare: {
      [UnitType.NavalMine]: 1.3,
      [UnitType.Destroyer]: 1.2,
      [UnitType.Submarine]: 1.3,
      [UnitType.AircraftCarrier]: 1.1,
    },
    totalCap: 12,
    odds: 2,
  },
  isolationist: {
    order: [
      UnitType.NavalMine,
      UnitType.Destroyer,
      UnitType.Submarine,
      UnitType.AircraftCarrier,
    ],
    caps: {
      [UnitType.NavalMine]: 8,
      [UnitType.Destroyer]: 3,
      [UnitType.Submarine]: 1,
      [UnitType.AircraftCarrier]: 1,
    },
    spare: {
      [UnitType.NavalMine]: 1.3,
      [UnitType.Destroyer]: 1.2,
      [UnitType.Submarine]: 1.4,
      [UnitType.AircraftCarrier]: 1.2,
    },
    totalCap: 12,
    odds: 2,
  },
  expansionist: {
    order: [
      UnitType.Submarine,
      UnitType.AircraftCarrier,
      UnitType.Destroyer,
      UnitType.NavalMine,
    ],
    caps: {
      [UnitType.Submarine]: 3,
      [UnitType.AircraftCarrier]: 1,
      [UnitType.Destroyer]: 2,
      [UnitType.NavalMine]: 3,
    },
    spare: {
      [UnitType.Submarine]: 1.2,
      [UnitType.AircraftCarrier]: 1.1,
      [UnitType.Destroyer]: 1.3,
      [UnitType.NavalMine]: 1.5,
    },
    totalCap: 9,
    odds: 2,
  },
  vengeful: {
    order: [
      UnitType.Submarine,
      UnitType.NavalMine,
      UnitType.Destroyer,
      UnitType.AircraftCarrier,
    ],
    caps: {
      [UnitType.Submarine]: 3,
      [UnitType.NavalMine]: 4,
      [UnitType.Destroyer]: 2,
      [UnitType.AircraftCarrier]: 1,
    },
    spare: {
      [UnitType.Submarine]: 1.2,
      [UnitType.NavalMine]: 1.4,
      [UnitType.Destroyer]: 1.3,
      [UnitType.AircraftCarrier]: 1.1,
    },
    totalCap: 10,
    odds: 2,
  },
};

/**
 * The special-naval purchase plan for a personality at a difficulty.
 * Easy (the single-player default) fields a smaller, later fleet —
 * caps roughly halved, a thicker gold reserve, slower reconsidering —
 * but never an empty one. Impossible fields one extra hull of the
 * cheap types on a thinner reserve. Exported for tests.
 */
export function specialNavalPlan(
  personality: NationPersonality | null,
  difficulty: Difficulty,
): SpecialNavalPlan {
  const base = SPECIAL_PLANS[personality ?? "merchant"];
  const plan: SpecialNavalPlan = {
    order: [...base.order],
    caps: { ...base.caps },
    spare: { ...base.spare },
    totalCap: base.totalCap,
    odds: base.odds,
  };
  if (difficulty === Difficulty.Easy) {
    plan.caps[UnitType.NavalMine] = Math.min(plan.caps[UnitType.NavalMine], 4);
    plan.caps[UnitType.Destroyer] = Math.min(plan.caps[UnitType.Destroyer], 2);
    plan.caps[UnitType.Submarine] = Math.min(plan.caps[UnitType.Submarine], 1);
    plan.totalCap = Math.min(plan.totalCap, 7);
    plan.odds = 3;
    for (const type of plan.order) {
      // The penalty shrinks for the expensive hulls: a fat multiple
      // on a 2.5M carrier (or a 600k submarine) prices it out of an
      // Easy match entirely instead of merely delaying it. Halved
      // with the 2026-12-29 cost doubling, like the base multiples.
      // One-decimal steps: the buy check quantizes multiples to
      // tenths, so a 1.45 would silently act as 1.5.
      plan.spare[type] +=
        type === UnitType.AircraftCarrier || type === UnitType.Submarine
          ? 0.1
          : type === UnitType.Destroyer
            ? 0.2
            : 0.3;
    }
  } else if (difficulty === Difficulty.Impossible) {
    plan.caps[UnitType.NavalMine] += 1;
    plan.caps[UnitType.Destroyer] += 1;
    plan.caps[UnitType.Submarine] += 1;
    plan.totalCap += 2;
    plan.odds = 1;
    for (const type of plan.order) {
      plan.spare[type] = Math.max(1.1, plan.spare[type] - 0.1);
    }
  }
  return plan;
}

export const NationWarshipBehaviorSnapshot = snapshotType({
  name: "NationWarshipBehavior",
  version: 1,
  schema: z.object({
    trackedTransportShips: z.array(zRef()),
    trackedTradeShips: z.array(zRef()),
    trackedIncomingTransportShips: z.array(zRef()),
    dealtWithTransportShip: z.array(zRef()),
  }),
});
