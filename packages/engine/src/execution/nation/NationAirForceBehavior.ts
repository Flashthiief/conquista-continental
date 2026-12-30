import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  Difficulty,
  Gold,
  PlayerType,
  Structures,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import type { NationPersonality } from "@openfront/engine-api/game/GameUpdates";
import { PseudoRandom } from "@openfront/engine-lib/PseudoRandom";
import {
  readVersioned,
  snapshotType,
  Versioned,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { aircraftAssignedCount, airfieldHasSlot } from "../../game/AirLevel";
import { Game, Player, Unit } from "../../game/Game";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../../snapshot/SnapshotContext";
import { ConstructionExecution } from "../ConstructionExecution";
import { UpgradeStructureExecution } from "../UpgradeStructureExecution";
import { personalityOf } from "./DiplomacyStrategy";
import { randTerritoryTileArray, type NukeFund } from "./NationUtils";

/**
 * Land air force for nations (2026-12-29), mirroring
 * NationWarshipBehavior.maybeSpawnSpecialUnits: personality order,
 * per-type caps, spare-gold reserves as a multiple of the current
 * cost (the nuke fund stays untouched), and difficulty scaling that
 * never switches the force off — Easy is the single-player default,
 * so an Easy nation fields a smaller, later air force, not none.
 *
 * The aircraft themselves need little steering: a fighter patrols
 * and intercepts on its own, a bomber strikes on its own in wartime
 * inside its action radius and rearms at base. So this behavior is
 * mostly buying right and placing the airfield right:
 *
 * - merchant / isolationist: fighter first (interception is their
 *   shield — enemy bombers and atom bombs), airfield inland/coastal
 *   defensive, a bomber only in wartime and only when rich.
 * - expansionist / vengeful: bomber first (in wartime, or as a
 *   peacetime build-up once a fighter screens it), airfield pushed
 *   toward the frontier / war enemy so the 175-tile bomber radius
 *   actually covers enemy structures, fighter as escort after.
 *
 * One explicit order is given: in wartime a docked bomber with no
 * standing order is ordered onto the most valuable enemy target in
 * radius of its base (silo > SAM > airfield > carrier > port >
 * factory > city > warship > destroyer > defense post), instead of
 * the engine's automatic nearest-first pick. The order is stood
 * down in peacetime, like the submarine's. Every shot still passes
 * the strong-diplomacy gate inside AirForceExecution.
 *
 * Capacity is the binding constraint: an airfield holds
 * min(level, 3) aircraft, so a full base is upgraded (level also
 * raises its aircraft's damage) or a second airfield is built,
 * whichever the personality prefers, before more aircraft are
 * bought. All buys pay the normal escalating cost — no cheating.
 */
export class NationAirForceBehavior {
  constructor(
    private random: PseudoRandom,
    private game: Game,
    private player: Player,
    private nukeFund: NukeFund | null = null,
  ) {}

  // Stateless: every decision reads current game state, so the
  // snapshot is an empty versioned record (kept for symmetry with
  // the other behaviors and future state).
  snapshot(w: SnapshotWriter): Versioned {
    return w.versioned(NationAirForceBehaviorSnapshot, {});
  }

  /** Fills a prototype-only shell; only assigns (see README). */
  restoreSnapshot(
    raw: unknown,
    r: SnapshotReader,
    random: PseudoRandom,
    player: Player,
    nukeFund: NukeFund | null,
  ): void {
    readVersioned(NationAirForceBehaviorSnapshot, raw);
    this.random = random;
    this.game = r.game;
    this.player = player;
    this.nukeFund = nukeFund;
  }

  maybeSpawnAirForce(): void {
    if (
      this.game.config().isUnitDisabled(UnitType.Airfield) ||
      (this.game.config().isUnitDisabled(UnitType.Fighter) &&
        this.game.config().isUnitDisabled(UnitType.Bomber) &&
        this.game.config().isUnitDisabled(UnitType.Drone))
    ) {
      return;
    }
    // An economy base first: an airfield is not a nation's first
    // structure (mirrors specials needing a port). Inland nations
    // qualify through a city/factory, coastal ones through a port.
    if (
      this.player.units(UnitType.City, UnitType.Port, UnitType.Factory)
        .length === 0
    ) {
      return;
    }

    const { difficulty } = this.game.config().gameConfig();
    const personality = personalityOf(this.player);
    const plan = airForcePlan(personality, difficulty);
    // A coastal nation's first military gold belongs to the special
    // navy (destroyer sonar/mines/carrier): its air force buys later
    // and on a thicker reserve, so the two arms do not halve each
    // other. An inland nation has no navy to fund — air is its
    // special arm and buys at the plan's own pace. (6000-tick South
    // America, bots=400: without this, destroyers/mines roughly
    // halved against the no-air-force baseline.)
    if (this.player.units(UnitType.Port).length > 0) {
      plan.odds *= 2;
      for (const type of [
        UnitType.Airfield,
        UnitType.Fighter,
        UnitType.Bomber,
      ] as const) {
        plan.spare[type] += difficulty === Difficulty.Easy ? 0.4 : 0.3;
      }
    }
    const threat = this.airThreat();
    // The war-enemy scan is only paid when a decision needs it:
    // retasking a bomber, placing a base, or wanting a bomber.
    let warEnemyCache: Player | undefined;
    let warEnemyKnown = false;
    const warEnemy = (): Player | undefined => {
      if (!warEnemyKnown) {
        warEnemyCache = this.warEnemy();
        warEnemyKnown = true;
      }
      return warEnemyCache;
    };

    // Explicit bomber orders are retasked on every nation tick, not
    // only when a buy happens (submarine mirror).
    if (this.player.units(UnitType.Bomber).length > 0) {
      this.retaskBombers(warEnemy());
    }
    // Recon (fog pack): the drone watches the war enemy (or home
    // airspace in peace); retasked on the same cadence as bombers.
    if (this.player.units(UnitType.Drone).length > 0) {
      this.retaskDrones(warEnemy());
    }

    const airfields = this.activeAirfields();
    const buildingAirfield = this.player
      .units(UnitType.Airfield)
      .some((field) => field.isActive() && field.isUnderConstruction());

    // A full base with aircraft still wanted: upgrade it (or open a
    // second base) before the purchase odds gate, behind its own
    // reserve — the home-port upgrade mirror.
    if (
      airfields.length > 0 &&
      !buildingAirfield &&
      airfields.every((field) => !this.hasSlot(field)) &&
      this.aircraftCount() <
        plan.caps[UnitType.Fighter] + plan.caps[UnitType.Bomber]
    ) {
      if (this.maybeExpandCapacity(plan, airfields, warEnemy(), difficulty)) {
        return;
      }
    }

    if (!this.random.chance(plan.odds)) return;

    // No base yet (or the only one is still building): the airfield
    // is the buy. Under an air threat the reserve thins — the base
    // is what lets a fighter exist at all.
    if (airfields.length === 0) {
      if (buildingAirfield) return;
      const spare =
        threat !== undefined
          ? Math.min(plan.spare[UnitType.Airfield], 1.2)
          : plan.spare[UnitType.Airfield];
      this.tryBuildAirfield(plan, warEnemy(), spare);
      return;
    }

    // Enemy aircraft near our structures outrank the plan: a fighter
    // first, at a thinner reserve (destroyer-vs-threat mirror).
    if (
      threat !== undefined &&
      !this.game.config().isUnitDisabled(UnitType.Fighter) &&
      this.tryBuildAircraft(
        UnitType.Fighter,
        airfields,
        plan.caps[UnitType.Fighter],
        Math.min(plan.spare[UnitType.Fighter], 1.3),
      )
    ) {
      return;
    }

    // Saving for the first bomber (carrier mirror): an offensive
    // personality that wants a bomber and holds a fifth of its price
    // in spare gold does not let a fighter eat the fund on every
    // reconsider, or the 900k bomber never launches.
    const savingForBomber =
      this.player.units(UnitType.Bomber).length === 0 &&
      this.aircraftWanted(UnitType.Bomber, warEnemy()) &&
      (personality === "expansionist" || personality === "vengeful") &&
      this.spareGold() > this.cost(UnitType.Bomber) / 5n;

    // Two passes over the personality order: the first aircraft of
    // each preferred type before seconds, so a merchant gets a
    // fighter before a second fighter crowds out everything, and an
    // expansionist who cannot yet afford a bomber still fields the
    // screening fighter meanwhile (unless saving, above).
    for (const firstOnly of [true, false]) {
      for (const type of plan.order) {
        if (firstOnly && this.player.units(type).length > 0) continue;
        if (savingForBomber && type !== UnitType.Bomber) continue;
        if (!this.aircraftWanted(type, warEnemy())) continue;
        if (
          this.tryBuildAircraft(
            type,
            airfields,
            plan.caps[type],
            plan.spare[type],
          )
        ) {
          return;
        }
      }
    }

    // Recon (fog pack): one drone per nation before a second
    // airfield, on a thick reserve so it never starves the fighter/
    // bomber plan above; a satellite only for a rich nation with a
    // silo. Same prices/rules as the human — the bot's eye is a
    // real unit that SAM/AA can kill, not free omniscience.
    if (this.maybeBuildRecon(airfields, warEnemy())) {
      return;
    }

    // Nothing bought: if every base is full and a second airfield is
    // still allowed, that is the buy the aircraft are waiting on.
    if (
      !buildingAirfield &&
      airfields.every((field) => !this.hasSlot(field)) &&
      this.aircraftCount() <
        plan.caps[UnitType.Fighter] + plan.caps[UnitType.Bomber]
    ) {
      this.tryBuildAirfield(plan, warEnemy(), plan.spare[UnitType.Airfield]);
    }
  }

  private activeAirfields(): Unit[] {
    return this.player
      .units(UnitType.Airfield)
      .filter((field) => field.isActive() && !field.isUnderConstruction());
  }

  private aircraftCount(): number {
    return (
      this.player.units(UnitType.Fighter).length +
      this.player.units(UnitType.Bomber).length +
      this.player.units(UnitType.Drone).length
    );
  }

  /**
   * A free slot at this airfield, counting aircraft still under
   * construction there (home not yet recorded) so two nation ticks
   * inside one construction window cannot overfill the base.
   */
  private hasSlot(field: Unit): boolean {
    if (!airfieldHasSlot(this.game, field)) return false;
    const pending = this.player
      .units(UnitType.Fighter, UnitType.Bomber, UnitType.Drone)
      .filter(
        (unit) =>
          unit.isActive() &&
          unit.warshipState().homeAirfieldId === undefined &&
          unit.tile() === field.tile(),
      ).length;
    return (
      aircraftAssignedCount(this.game, field) + pending <
      this.game.config().airfieldCapacity(field.level())
    );
  }

  /**
   * Whether the plan's next aircraft of this type makes sense now:
   * fighters are defensive (always), bombers are offensive — in
   * wartime for everyone, and as a peacetime build-up for the
   * offensive personalities once a fighter screens the base.
   */
  private aircraftWanted(
    type: AircraftType,
    warEnemy: Player | undefined,
  ): boolean {
    if (type === UnitType.Fighter) return true;
    if (warEnemy !== undefined) return true;
    const personality = personalityOf(this.player);
    return (
      (personality === "expansionist" || personality === "vengeful") &&
      this.player.units(UnitType.Fighter).length >= 1
    );
  }

  private tryBuildAircraft(
    type: AircraftType,
    airfields: Unit[],
    cap: number,
    spareMultiple: number,
  ): boolean {
    if (this.game.config().isUnitDisabled(type)) return false;
    if (this.player.units(type).length >= cap) return false;
    const field = airfields.find((f) => this.hasSlot(f));
    if (field === undefined) return false;
    if (!this.affordable(type, spareMultiple)) return false;
    // canBuild picks the airfield with a slot nearest the tile;
    // passing the chosen base's tile makes that base the home.
    if (this.player.canBuild(type, field.tile()) === false) return false;
    this.game.addExecution(
      new ConstructionExecution(this.player, type, field.tile()),
    );
    return true;
  }

  private tryBuildAirfield(
    plan: AirForcePlan,
    warEnemy: Player | undefined,
    spareMultiple: number,
  ): boolean {
    if (
      this.player.units(UnitType.Airfield).length >=
      plan.caps[UnitType.Airfield]
    ) {
      return false;
    }
    if (!this.affordable(UnitType.Airfield, spareMultiple)) return false;
    const tile = this.airfieldTile(warEnemy);
    if (tile === null) return false;
    this.game.addExecution(
      new ConstructionExecution(this.player, UnitType.Airfield, tile),
    );
    return true;
  }

  /**
   * Every base is full and more aircraft are wanted: upgrade a base
   * (slot + air level for its aircraft) or open another one.
   * Defensive personalities concentrate (upgrade toward level 3
   * first); offensive ones spread to a second frontier base once
   * the first reaches level 2. Rich only: the reserve thins with
   * difficulty, mirroring the home-port upgrade.
   */
  private maybeExpandCapacity(
    plan: AirForcePlan,
    airfields: Unit[],
    warEnemy: Player | undefined,
    difficulty: Difficulty,
  ): boolean {
    if (!this.random.chance(2)) return false;
    const personality = personalityOf(this.player);
    const offensive =
      personality === "expansionist" || personality === "vengeful";
    const upgradable = airfields
      .filter((field) => field.level() < 3 && this.player.canUpgradeUnit(field))
      .sort((a, b) => b.level() - a.level());
    const canOpenAnother =
      this.player.units(UnitType.Airfield).length <
      plan.caps[UnitType.Airfield];
    const preferNewBase =
      canOpenAnother &&
      offensive &&
      airfields.every((field) => field.level() >= 2);
    if (preferNewBase || upgradable.length === 0) {
      return this.tryBuildAirfield(
        plan,
        warEnemy,
        plan.spare[UnitType.Airfield],
      );
    }
    const spareMultiple =
      difficulty === Difficulty.Easy
        ? 2.4
        : difficulty === Difficulty.Medium
          ? 1.9
          : difficulty === Difficulty.Hard
            ? 1.6
            : 1.35;
    if (!this.affordable(UnitType.Airfield, spareMultiple)) return false;
    this.game.addExecution(
      new UpgradeStructureExecution(this.player, upgradable[0].id()),
    );
    return true;
  }

  /**
   * Placement: sample own territory, score by personality, and take
   * the best tile the engine accepts. Expansionist/vengeful push
   * toward the frontier and the war enemy (bomber radius 175 must
   * cover enemy structures; fighter patrol 120 covers the border);
   * merchant favours the coast (ports/trade under the fighter
   * umbrella); isolationist sits inland, away from the border.
   * Every personality spreads away from existing airfields.
   */
  private airfieldTile(warEnemy: Player | undefined): TileRef | null {
    const candidates = randTerritoryTileArray(
      this.random,
      this.game,
      this.player,
      48,
    ).filter(
      (tile) =>
        this.game.isLand(tile) &&
        !this.game.isImpassable(tile) &&
        !this.game.hasFallout(tile),
    );
    if (candidates.length === 0) return null;

    const border = [...this.player.borderTiles()];
    const borderSample: TileRef[] = [];
    const step = Math.max(1, Math.floor(border.length / 64));
    for (let i = 0; i < border.length; i += step) {
      borderSample.push(border[i]);
    }
    const enemyTiles =
      warEnemy === undefined
        ? []
        : warEnemy
            .units(Structures.types)
            .filter((unit) => unit.isActive())
            .map((unit) => unit.tile());
    const ownFields = this.player.units(UnitType.Airfield);
    const personality = personalityOf(this.player);
    const bomberRange = this.game.config().bomberRange();

    const scored = candidates.map((tile) => {
      const borderDist =
        borderSample.length === 0
          ? 999
          : Math.min(
              ...borderSample.map((b) => this.game.manhattanDist(tile, b)),
            );
      const enemyDist =
        enemyTiles.length === 0
          ? 999
          : Math.min(
              ...enemyTiles.map((e) => this.game.manhattanDist(tile, e)),
            );
      const coast = this.game.isShoreline(tile) ? 1 : 0;
      const spread =
        ownFields.length === 0
          ? 120
          : Math.min(
              120,
              Math.min(
                ...ownFields.map((f) =>
                  this.game.manhattanDist(tile, f.tile()),
                ),
              ),
            );
      let score = spread;
      switch (personality) {
        case "expansionist":
        case "vengeful":
          // Near the frontier but not on it (a base on the border
          // tile falls with the first push): peak around 25 tiles in.
          score += 120 - Math.abs(borderDist - 25) * 2;
          // Inside bomber radius of the war enemy is the point.
          if (enemyDist <= bomberRange) score += 150;
          score -= Math.min(enemyDist, 400) / 4;
          score += coast * 15;
          break;
        case "merchant":
          score += coast * 90;
          score += 60 - Math.abs(borderDist - 40);
          break;
        case "isolationist":
          // Inland depth, capped so the fighter still covers home.
          score +=
            Math.min(borderDist, this.game.config().fighterPatrolRange()) * 1.5;
          score += coast * 20;
          break;
        default:
          score += 60 - Math.abs(borderDist - 40) + coast * 30;
          break;
      }
      return { tile, score };
    });
    scored.sort((a, b) => b.score - a.score);
    for (const { tile } of scored.slice(0, 12)) {
      const canBuild = this.player.canBuild(UnitType.Airfield, tile);
      if (canBuild !== false) return canBuild;
    }
    return null;
  }

  /** Enemy aircraft close enough to our structures to react to. */
  private airThreat(): Unit | undefined {
    const enemyAircraft =
      this.game.unitCount(UnitType.Fighter) -
      this.player.units(UnitType.Fighter).length +
      (this.game.unitCount(UnitType.Bomber) -
        this.player.units(UnitType.Bomber).length) +
      this.game.unitCount(UnitType.CarrierPlane);
    if (enemyAircraft <= 0) return undefined;
    const anchors = this.player.units(
      UnitType.Airfield,
      UnitType.City,
      UnitType.Port,
    );
    if (anchors.length === 0) return undefined;
    for (const type of [
      UnitType.Fighter,
      UnitType.Bomber,
      UnitType.CarrierPlane,
    ] as const) {
      for (const unit of this.game.units(type)) {
        if (
          !unit.isActive() ||
          unit.owner() === this.player ||
          this.player.isFriendly(unit.owner())
        ) {
          continue;
        }
        if (
          anchors.some(
            (anchor) =>
              this.game.manhattanDist(unit.tile(), anchor.tile()) <=
              this.game.config().fighterPatrolRange() + 30,
          )
        ) {
          return unit;
        }
      }
    }
    return undefined;
  }

  /**
   * The nearest real player we are at war with (or, under classic
   * rules, any non-friendly): the bomber's offensive target owner.
   * Distance is measured from our airfields (or border, before the
   * first base) to their structures.
   */
  private warEnemy(): Player | undefined {
    const anchors = this.activeAirfields().map((field) => field.tile());
    let best: Player | undefined;
    let bestDist = Infinity;
    for (const other of this.game.players()) {
      if (
        other === this.player ||
        !other.isAlive() ||
        other.type() === PlayerType.Bot ||
        this.player.isFriendly(other)
      ) {
        continue;
      }
      if (
        this.game.config().strongDiplomacy() &&
        !this.game.isWarActive(this.player, other)
      ) {
        continue;
      }
      const targets = other
        .units(Structures.types)
        .filter((unit) => unit.isActive());
      if (targets.length === 0) continue;
      const dist =
        anchors.length === 0
          ? 0
          : Math.min(
              ...targets.map((target) =>
                Math.min(
                  ...anchors.map((anchor) =>
                    this.game.manhattanDist(anchor, target.tile()),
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

  /**
   * Wartime: order each bomber onto the most valuable war-enemy
   * target inside its base's action radius. Peacetime: stand the
   * order down (the bomber's automatic sorties are war-gated in the
   * engine; a lingering explicit order must not declare a war the
   * diplomacy layer never chose).
   */
  private retaskBombers(warEnemy: Player | undefined): void {
    const bombers = this.player.units(UnitType.Bomber);
    if (bombers.length === 0) return;
    if (warEnemy === undefined) {
      for (const bomber of bombers) {
        if (bomber.warshipState().orderedTargetId !== undefined) {
          bomber.updateWarshipState({ orderedTargetId: undefined });
          bomber.setTargetUnit(undefined);
        }
      }
      return;
    }
    for (const bomber of bombers) {
      if (!bomber.isActive() || bomber.isUnderConstruction()) continue;
      const orderedId = bomber.warshipState().orderedTargetId;
      if (orderedId !== undefined) {
        const ordered = this.game.unit(orderedId);
        if (
          ordered !== undefined &&
          ordered.isActive() &&
          ordered.owner() === warEnemy
        ) {
          continue;
        }
        bomber.updateWarshipState({ orderedTargetId: undefined });
        bomber.setTargetUnit(undefined);
      }
      const home = this.player
        .units(UnitType.Airfield)
        .find((field) => field.id() === bomber.warshipState().homeAirfieldId);
      const baseTile = home?.tile() ?? bomber.tile();
      const target = this.bomberTarget(warEnemy, baseTile);
      if (target !== undefined) {
        // Bots fly escorted when a fighter is free (29/12k).
        bomber.updateWarshipState({
          orderedTargetId: target.id(),
          escortEnabled: true,
        });
        bomber.setTargetUnit(target);
      }
    }
  }

  /** Most valuable war-enemy target inside bomber radius of the base. */
  private bomberTarget(warEnemy: Player, baseTile: TileRef): Unit | undefined {
    // Varied targets with sense (Matheus 29/12k): silo and airfield
    // first, then economy and ships. SAM is never a direct target —
    // it is the bomber's counter.
    const types = [
      UnitType.MissileSilo,
      UnitType.Airfield,
      UnitType.AircraftCarrier,
      UnitType.Port,
      UnitType.Factory,
      UnitType.City,
      UnitType.Warship,
      UnitType.Destroyer,
      UnitType.DefensePost,
      UnitType.TransportShip,
    ] as const;
    const range = this.game.config().bomberRange();
    let best: Unit | undefined;
    let bestPriority = 0;
    let bestDist = 0;
    for (const { unit, distSquared } of this.game.nearbyUnits(
      baseTile,
      range,
      types,
    )) {
      if (
        !unit.isActive() ||
        unit.owner() !== warEnemy ||
        unit.isUnderConstruction() ||
        // SAM cover (29/12f): an automatic bomber sortie into a SAM
        // radius is a one-way trip; bots pick uncovered targets.
        warEnemy.units(UnitType.SAMLauncher).some((sam) => {
          if (!sam.isActive() || sam.isUnderConstruction()) return false;
          const range = this.game.config().samRange(sam.level());
          return (
            this.game.euclideanDistSquared(sam.tile(), unit.tile()) <=
            range * range
          );
        })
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
    return best;
  }

  /** Drone patrol centre: the war enemy's spawn (public capital
   *  knowledge, like the name on the map), else home airspace. The
   *  drone execution clamps it to range of its base. */
  private reconTargetTile(
    warEnemy: Player | undefined,
    fallback: TileRef,
  ): TileRef {
    return warEnemy?.spawnTile() ?? fallback;
  }

  private retaskDrones(warEnemy: Player | undefined): void {
    for (const drone of this.player.units(UnitType.Drone)) {
      if (!drone.isActive() || drone.isUnderConstruction()) continue;
      const home = this.player
        .units(UnitType.Airfield)
        .find((field) => field.id() === drone.warshipState().homeAirfieldId);
      const centre = this.reconTargetTile(
        warEnemy,
        home?.tile() ?? drone.tile(),
      );
      if (drone.warshipState().patrolTile !== centre) {
        drone.updateWarshipState({ patrolTile: centre });
      }
    }
  }

  private maybeBuildRecon(
    airfields: Unit[],
    warEnemy: Player | undefined,
  ): boolean {
    if (!this.game.config().fogOfWar()) return false;
    // Drone first: cheap eye, one per nation, thick reserve.
    if (
      !this.game.config().isUnitDisabled(UnitType.Drone) &&
      this.player.units(UnitType.Drone).length === 0 &&
      this.affordable(UnitType.Drone, 2.5)
    ) {
      const field = airfields.find((f) => this.hasSlot(f));
      if (field !== undefined) {
        const centre = this.reconTargetTile(warEnemy, field.tile());
        if (this.player.canBuild(UnitType.Drone, centre) !== false) {
          this.game.addExecution(
            new ConstructionExecution(this.player, UnitType.Drone, centre),
          );
          return true;
        }
      }
    }
    // Satellite: rich nations only (spare covers it 2.5x), one at a
    // time, launched from an existing silo over the war enemy.
    if (
      !this.game.config().isUnitDisabled(UnitType.Satellite) &&
      this.player.units(UnitType.Satellite).length === 0 &&
      this.player.units(UnitType.MissileSilo).length > 0 &&
      this.affordable(UnitType.Satellite, 2.5)
    ) {
      const silo = this.player.units(UnitType.MissileSilo)[0]!;
      const centre = this.reconTargetTile(warEnemy, silo.tile());
      if (this.player.canBuild(UnitType.Satellite, centre) !== false) {
        this.game.addExecution(
          new ConstructionExecution(this.player, UnitType.Satellite, centre),
        );
        return true;
      }
    }
    return false;
  }

  /** Spare gold covers the cost `spareMultiple` times over. */
  private affordable(type: UnitType, spareMultiple: number): boolean {
    // Fractional multiples compare in tenth-units, staying in
    // bigint arithmetic (special-naval mirror). The reserve left
    // after the buy is (spareMultiple - 1) * cost.
    return (
      this.spareGold() * 10n >
      this.cost(type) * BigInt(Math.round(spareMultiple * 10))
    );
  }

  /** Gold for the air force: not what's set aside for nukes (warship mirror). */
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

  private cost(type: UnitType): Gold {
    return this.game.unitInfo(type).cost(this.game, this.player);
  }
}

export type AircraftType = UnitType.Fighter | UnitType.Bomber;
export type AirForceType = UnitType.Airfield | AircraftType;

export interface AirForcePlan {
  /** Aircraft purchase priority order for this personality. */
  order: AircraftType[];
  /** Alive cap per type (airfields included). */
  caps: Record<AirForceType, number>;
  /**
   * Spare gold required, as a multiple of the unit's current cost, so
   * the reserve left after buying is (multiple - 1) * cost.
   */
  spare: Record<AirForceType, number>;
  /** Reconsider with probability 1/odds per nation tick. */
  odds: number;
}

const AIR_FORCE_PLANS: Record<NationPersonality, AirForcePlan> = {
  merchant: {
    order: [UnitType.Fighter, UnitType.Bomber],
    caps: {
      [UnitType.Airfield]: 2,
      [UnitType.Fighter]: 2,
      [UnitType.Bomber]: 1,
    },
    spare: {
      [UnitType.Airfield]: 1.5,
      [UnitType.Fighter]: 1.3,
      [UnitType.Bomber]: 1.4,
    },
    odds: 3,
  },
  isolationist: {
    order: [UnitType.Fighter, UnitType.Bomber],
    caps: {
      [UnitType.Airfield]: 2,
      [UnitType.Fighter]: 4,
      [UnitType.Bomber]: 1,
    },
    spare: {
      [UnitType.Airfield]: 1.4,
      [UnitType.Fighter]: 1.2,
      [UnitType.Bomber]: 1.4,
    },
    odds: 3,
  },
  expansionist: {
    order: [UnitType.Bomber, UnitType.Fighter],
    caps: {
      [UnitType.Airfield]: 3,
      [UnitType.Fighter]: 2,
      [UnitType.Bomber]: 3,
    },
    spare: {
      [UnitType.Airfield]: 1.4,
      [UnitType.Fighter]: 1.4,
      [UnitType.Bomber]: 1.2,
    },
    odds: 3,
  },
  vengeful: {
    order: [UnitType.Bomber, UnitType.Fighter],
    caps: {
      [UnitType.Airfield]: 2,
      [UnitType.Fighter]: 2,
      [UnitType.Bomber]: 3,
    },
    spare: {
      [UnitType.Airfield]: 1.5,
      [UnitType.Fighter]: 1.4,
      [UnitType.Bomber]: 1.3,
    },
    odds: 3,
  },
};

/**
 * The air-force purchase plan for a personality at a difficulty.
 * Easy (the single-player default) fields a smaller, later force —
 * one airfield (upgraded for slots), at most a fighter pair and a
 * bomber, a thicker reserve, slower reconsidering — but never an
 * empty one. Impossible fields one extra airfield and aircraft on a
 * thinner reserve. Exported for tests.
 */
export function airForcePlan(
  personality: NationPersonality | null,
  difficulty: Difficulty,
): AirForcePlan {
  const base = AIR_FORCE_PLANS[personality ?? "merchant"];
  const plan: AirForcePlan = {
    order: [...base.order],
    caps: { ...base.caps },
    spare: { ...base.spare },
    odds: base.odds,
  };
  if (difficulty === Difficulty.Easy) {
    plan.caps[UnitType.Airfield] = 1;
    plan.caps[UnitType.Fighter] = Math.min(plan.caps[UnitType.Fighter], 2);
    plan.caps[UnitType.Bomber] = Math.min(plan.caps[UnitType.Bomber], 1);
    plan.odds = 4;
    for (const type of [
      UnitType.Airfield,
      UnitType.Fighter,
      UnitType.Bomber,
    ] as const) {
      // The penalty shrinks for the bomber: a fat multiple on a 900k
      // airframe prices it out of an Easy match instead of merely
      // delaying it (carrier mirror). One-decimal steps: the buy
      // check quantizes multiples to tenths.
      plan.spare[type] += type === UnitType.Bomber ? 0.1 : 0.2;
    }
  } else if (difficulty === Difficulty.Impossible) {
    plan.caps[UnitType.Airfield] += 1;
    plan.caps[UnitType.Fighter] += 1;
    plan.caps[UnitType.Bomber] += 1;
    plan.odds = 1;
    for (const type of [
      UnitType.Airfield,
      UnitType.Fighter,
      UnitType.Bomber,
    ] as const) {
      plan.spare[type] = Math.max(1.1, plan.spare[type] - 0.1);
    }
  }
  return plan;
}

export const NationAirForceBehaviorSnapshot = snapshotType({
  name: "NationAirForceBehavior",
  version: 1,
  schema: z.object({}),
});
