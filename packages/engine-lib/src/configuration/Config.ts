import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameType,
  PlayerType,
  Tick,
  UnitInfo,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { PlayerLike } from "@openfront/engine-api/game/ReadViews";
import { GameConfig } from "@openfront/engine-api/Schemas";
import { pow } from "../DetMath";
import { DoomsdayClockSpeed } from "../game/DoomsdayClock";
import {
  droneVisionRadius,
  satelliteDelayTicks,
  satelliteVisionRadius,
} from "../Recon";
import { assertNever } from "../Util";

export interface NukeMagnitude {
  inner: number;
  outer: number;
}

const DEFAULT_SPAWN_IMMUNITY_TICKS = 5 * 10;

/** SAM launcher construction duration in ticks (non-instant-build). */
export const SAM_CONSTRUCTION_TICKS = 30 * 10;

// Doomsday Clock tunables (anti-stall). Off unless enabled in GameConfig.
// Times in seconds. The required map share rises in waves (levels + times in
// DoomsdayClock.ts, chosen by `speed`). A side caught below the bar gets a
// warnSeconds cooldown ("Danger, decay in Xs"), then troops bleed DOWN TO A
// FLOOR (drainFloorPercent of max), not to zero: the warn (30s) + the linear
// drain (~90s from full troops, sooner with fewer troops or a shrinking
// territory) make ~2 minutes from caught to the floor. A doomed side is crippled
// to 5% of max, not eliminated, so a brief dip below the bar is recoverable (the
// drain stops the moment it climbs back); the rising bar still guarantees a
// finish by squeezing territory and leaving the doomed side easy to conquer.
const DOOMSDAY_CLOCK_DEFAULTS = {
  enabled: false,
  speed: "normal" as DoomsdayClockSpeed,
  warnSeconds: 30, // cooldown (the flashing danger cue) before decay begins
  drainStartPercent: 2, // starts bleeding at once (already beats troop income)
  drainMaxPercent: 5,
  drainRampSeconds: 90, // ramps LINEARLY to the max over this long
  drainFloorPercent: 5, // drain settles here: crippled to 5% of max, never wiped
  // The floor decays start -> drainFloorPercent over floorDecaySeconds, leaving
  // one comeback window with a usable army. It must not be permanent: maxTroops is
  // sublinear (~100k at one tile), so a fixed 40% is ~40k troops on a single tile.
  floorStartPercent: 40,
  floorDecaySeconds: 90,
  // TERRITORY ROT — the finisher, since the drain never kills. rotDeathSeconds is
  // a DEADLINE, not a rate: the territory is gone this long after the skull
  // appeared, whatever it holds. 0 disables rot. Timeline:
  //
  //   0s    skull blinks, warn countdown
  //   30s   skull steady, troops draining              (warnSeconds)
  //   120s  floor at 5%, territory rotting, skull RED  (warn + floorDecay)
  //   150s  nothing left, eliminated                   (rotDeathSeconds)
  rotDeathSeconds: 150,
  // Grainy opening: pinholes across this share of the territory before the holes
  // grow together. Held to a third of the rot window, so shortening the window
  // shortens this too: at 20s the speckle WAS the death rather than its opening.
  rotGrainSeconds: 10,
  rotSpecklePercent: 15,
  // Warships bleed on their OWN gentler start + a STEEP (convex) ramp to a much
  // higher ceiling. A ship caught when its side is first doomed lasts about as
  // long as troops (the low start + no income ≈ the troop net rate), but the rate
  // curves up sharply (warshipDrainCurveExponent), so once a side has been under
  // the clock the full ramp, ships drop to the same floor in ~2s (50%/s), not
  // sunk. Ships only.
  warshipDrainStartPercent: 1,
  warshipDrainMaxPercent: 50,
  warshipDrainCurveExponent: 8, // >1 = convex: stays gentle early, then spikes
};

// Share of the land a side must hold to win, in every game mode.
const PERCENT_TILES_OWNED_TO_WIN = 80;

// Overtime tunables (anti-stalemate). Off unless enabled in GameConfig.
// After startMinutes the percentage of tiles required to win falls from the
// base by dropPercentPerMinute, with no floor: the bar keeps sinking until the
// leading side crosses it, so a stalled game always ends. Only `enabled` and
// `startMinutes` are wire-configurable.
const OVERTIME_DEFAULTS = {
  enabled: false,
  startMinutes: 30,
  dropPercentPerMinute: 2,
};

export class Config {
  private unitInfoCache = new Map<UnitType, UnitInfo>();
  constructor(
    protected _gameConfig: GameConfig,
    private _isReplay: boolean,
    public readonly listed: boolean = false,
    private _spectator: boolean = false,
  ) {}

  isReplay(): boolean {
    return this._isReplay;
  }

  /** True when the player joined the lobby as a spectator (watch-only). */
  isIntentionalSpectator(): boolean {
    return this._spectator;
  }

  traitorDefenseDebuff(): number {
    return 0.5;
  }
  traitorDuration(): number {
    return 30 * 10; // 30 seconds
  }

  // Doomsday Clock config, resolved against defaults. One read per tick.
  doomsdayClockConfig(): typeof DOOMSDAY_CLOCK_DEFAULTS {
    const c = this._gameConfig.doomsdayClock;
    const d = DOOMSDAY_CLOCK_DEFAULTS;
    return {
      enabled: c?.enabled ?? d.enabled,
      speed: c?.speed ?? d.speed,
      // Drain/warn tuning is internal (not wire-configurable): always defaults.
      warnSeconds: d.warnSeconds,
      drainStartPercent: d.drainStartPercent,
      drainMaxPercent: d.drainMaxPercent,
      drainRampSeconds: d.drainRampSeconds,
      drainFloorPercent: d.drainFloorPercent,
      floorStartPercent: d.floorStartPercent,
      floorDecaySeconds: d.floorDecaySeconds,
      rotDeathSeconds: d.rotDeathSeconds,
      rotGrainSeconds: d.rotGrainSeconds,
      rotSpecklePercent: d.rotSpecklePercent,
      warshipDrainStartPercent: d.warshipDrainStartPercent,
      warshipDrainMaxPercent: d.warshipDrainMaxPercent,
      warshipDrainCurveExponent: d.warshipDrainCurveExponent,
    };
  }
  // Overtime config, resolved against defaults.
  overtimeConfig(): typeof OVERTIME_DEFAULTS {
    const c = this._gameConfig.overtime;
    const d = OVERTIME_DEFAULTS;
    return {
      enabled: c?.enabled ?? d.enabled,
      startMinutes: c?.startMinutes ?? d.startMinutes,
      // The drop rate is internal (not wire-configurable): always the default.
      dropPercentPerMinute: d.dropPercentPerMinute,
    };
  }
  spawnImmunityDuration(): Tick {
    return (
      this._gameConfig.spawnImmunityDuration ?? DEFAULT_SPAWN_IMMUNITY_TICKS
    );
  }
  nationSpawnImmunityDuration(): Tick {
    return DEFAULT_SPAWN_IMMUNITY_TICKS;
  }
  hasExtendedSpawnImmunity(): boolean {
    return this.spawnImmunityDuration() > DEFAULT_SPAWN_IMMUNITY_TICKS;
  }

  // --- Strong diplomacy (MVP fatia 1, modo Conquista) ---
  // On unless the lobby/mode explicitly turns it off (Batalha Rapida).
  strongDiplomacy(): boolean {
    return this._gameConfig.strongDiplomacy ?? true;
  }
  /**
   * General (fatia 4): class/level/XP/talents for real players.
   * Follows strong diplomacy unless the lobby overrides it, so
   * Conquista has a general and Batalha Rapida does not.
   */
  generalEnabled(): boolean {
    return this._gameConfig.general ?? this.strongDiplomacy();
  }
  /** Warning window between declaring war and the first legal attack: 60s. */
  warDeclarationWarningTicks(): Tick {
    return Math.round(60_000 / this.msPerTick());
  }
  /** Birth shield: no attacks/nukes on a real player for the first 3 min. */
  birthShieldTicks(): Tick {
    return Math.round(180_000 / this.msPerTick());
  }
  /**
   * Betrayal exposure (2026-12-29, "o escudo cai para todos"): for
   * 5 min after breaking an alliance/treaty, the betrayer may be
   * attacked / declared on by ANY real player with no warning
   * window and no reputation cost to the attacker. Same length as
   * a non-aggression treaty: long enough for the map to punish,
   * short enough that one mistake is not a death sentence.
   */
  betrayalExposureTicks(): Tick {
    return Math.round(300_000 / this.msPerTick());
  }
  /** A peace offer stays open for 90s before it expires unanswered. */
  peaceProposalDurationTicks(): Tick {
    return Math.round(90_000 / this.msPerTick());
  }
  /** A non-aggression treaty lasts 5 min; renew by proposing again. */
  nonAggressionTreatyDurationTicks(): Tick {
    return Math.round(300_000 / this.msPerTick());
  }
  /** A treaty offer stays open for 90s before it expires unanswered. */
  treatyProposalDurationTicks(): Tick {
    return Math.round(90_000 / this.msPerTick());
  }
  /** An ultimatum (pay indemnity or face war) gives the target 90s. */
  ultimatumDurationTicks(): Tick {
    return Math.round(90_000 / this.msPerTick());
  }
  /** Anti-spam: same issuer cannot ultimatum the same target for 5 min. */
  ultimatumCooldownTicks(): Tick {
    return Math.round(300_000 / this.msPerTick());
  }
  /**
   * Refusing/ignoring an ultimatum gives the issuer just cause for
   * 3 min: declaring war in that window warns for only 15s, not 60s.
   */
  ultimatumJustCauseTicks(): Tick {
    return Math.round(180_000 / this.msPerTick());
  }
  ultimatumReducedWarningTicks(): Tick {
    return Math.round(15_000 / this.msPerTick());
  }
  /** Anti-spam: diplomatic embargo start/stop toggles at most every 30s. */
  embargoToggleCooldownTicks(): Tick {
    return Math.round(30_000 / this.msPerTick());
  }

  gameConfig(): GameConfig {
    return this._gameConfig;
  }

  cityTroopIncrease(): number {
    return 250_000;
  }
  msPerTick(): number {
    return 100;
  }
  SAMCooldown(): number {
    return 90;
  }
  SiloCooldown(): number {
    return 90;
  }

  defensePostRange(): number {
    return 30;
  }

  isUnitDisabled(unitType: UnitType): boolean {
    return this._gameConfig.disabledUnits?.includes(unitType) ?? false;
  }
  instantBuild(): boolean {
    return this._gameConfig.instantBuild;
  }
  disableAlliances(): boolean {
    // customAllianceDuration === 0 disables alliances (the "custom alliances"
    // control at 0). The legacy boolean is still honored for older configs.
    return (
      this._gameConfig.customAllianceDuration === 0 ||
      (this._gameConfig.disableAlliances ?? false)
    );
  }
  isRandomSpawn(): boolean {
    return this._gameConfig.randomSpawn;
  }
  infiniteTroops(): boolean {
    return this._gameConfig.infiniteTroops;
  }
  donateTroops(): boolean {
    return this._gameConfig.donateTroops;
  }
  trainStationMaxRange(): number {
    return 110;
  }

  unitInfo(type: UnitType): UnitInfo {
    const cached = this.unitInfoCache.get(type);
    if (cached !== undefined) {
      return cached;
    }

    let info: UnitInfo;
    switch (type) {
      case UnitType.Warship:
        info = { maxHealth: 1000 };
        break;
      // Special naval units (fatia 6). Build times apply at the port
      // (under construction, cannot move or fire); instantBuild skips them.
      case UnitType.Submarine:
        info = {
          maxHealth: 500,
          constructionDuration: this.instantBuild() ? 0 : 15 * 10,
        };
        break;
      case UnitType.Destroyer:
        // HP 650 -> 750 (rodada 29/12j): a 750k special was losing
        // the straight duel to a 250k warship (shells ~262 avg
        // every 2s from 130 tiles vs torpedo range 60).
        info = {
          maxHealth: 750,
          constructionDuration: this.instantBuild() ? 0 : 10 * 10,
        };
        break;
      case UnitType.AircraftCarrier:
        // Rodada 29/12f (Matheus): "os porta aviões tem que ter a
        // defesa mais reduzida pra depender de um Striker group ou
        // escolta". HP 1500 -> 900: alone it is a valuable, fragile
        // target (2 submarine torpedoes or 2 bomber strikes sink
        // it, less than a warship's 1000 HP); escorted by destroyers
        // / warships / fighters it stays strong through its planes.
        info = {
          maxHealth: 900,
          constructionDuration: this.instantBuild() ? 0 : 30 * 10,
        };
        break;
      case UnitType.CarrierPlane:
        // A squadron, not a single plane: it must survive a warship's
        // AA retaliation (shells of 200-325, one per 20 ticks) on the
        // way in and back out, or every sortie reads as a kamikaze
        // (feedback 2026-12-28). Concentrated AA / a destroyer escort
        // still shoots it down.
        info = { maxHealth: 700 };
        break;
      case UnitType.NavalMine:
        info = {
          maxHealth: 100,
          constructionDuration: this.instantBuild() ? 0 : 5 * 10,
        };
        break;
      // Land air force (2026-12-29). Airfield is an upgradable land
      // structure; fighter/bomber are built at an airfield with a
      // free slot and sit under construction there before flying.
      case UnitType.Airfield:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 10 * 10,
          upgradable: true,
        };
        break;
      case UnitType.Fighter:
        info = {
          maxHealth: 500,
          constructionDuration: this.instantBuild() ? 0 : 10 * 10,
        };
        break;
      case UnitType.Bomber:
        info = {
          maxHealth: 800,
          constructionDuration: this.instantBuild() ? 0 : 15 * 10,
        };
        break;
      // Recon (fatia FOG/DRONE/SATÉLITE). Drone: fragile (200 HP —
      // two destroyer-AA shells, one SAM, two fighter bursts), built
      // at an airfield in 8s. Satellite: no health pool that matters
      // (nothing can target it) and a LONG launch preparation (60s)
      // at the silo before the sweep starts.
      case UnitType.Drone:
        info = {
          maxHealth: 200,
          constructionDuration: this.instantBuild() ? 0 : 8 * 10,
        };
        break;
      case UnitType.Satellite:
        info = {
          maxHealth: 1000,
          constructionDuration: this.instantBuild() ? 0 : 60 * 10,
        };
        break;
      case UnitType.Shell:
        info = { damage: 250 };
        break;
      case UnitType.Port:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 5 * 10,
          upgradable: true,
        };
        break;
      case UnitType.MissileSilo:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 10 * 10,
          upgradable: true,
        };
        break;
      case UnitType.DefensePost:
        info = { constructionDuration: this.instantBuild() ? 0 : 5 * 10 };
        break;
      case UnitType.SAMLauncher:
        info = {
          constructionDuration: this.instantBuild()
            ? 0
            : SAM_CONSTRUCTION_TICKS,
          upgradable: true,
        };
        break;
      case UnitType.City:
      case UnitType.Factory:
        info = {
          constructionDuration: this.instantBuild() ? 0 : 2 * 10,
          upgradable: true,
        };
        break;
      case UnitType.TransportShip:
      case UnitType.SAMMissile:
      case UnitType.AtomBomb:
      case UnitType.HydrogenBomb:
      case UnitType.MIRV:
      case UnitType.MIRVWarhead:
      case UnitType.TradeShip:
      case UnitType.Train:
        info = {};
        break;
      default:
        assertNever(type);
    }

    this.unitInfoCache.set(type, info);
    return info;
  }

  private hasInfiniteTroopsFor(player: PlayerLike): boolean {
    if (this.infiniteTroops()) return true;
    return (
      (this._gameConfig.hostCheats?.infiniteTroops ?? false) &&
      player.isLobbyCreator()
    );
  }
  deletionMarkDuration(): Tick {
    return 30 * 10;
  }

  deleteUnitCooldown(): Tick {
    return 30 * 10;
  }
  allianceRequestDuration(): Tick {
    return 20 * 10;
  }
  allianceDuration(): Tick {
    // Host can set a custom alliance duration in minutes (1-15); 0 disables
    // alliances (see disableAlliances). Falls back to the 5 minute default.
    const m = this._gameConfig.customAllianceDuration;
    if (typeof m === "number" && m > 0) return m * 60 * 10;
    return 300 * 10; // 5 minutes.
  }

  // The win bar in tenths of a percent (800 = 80.0%). Integer math, so the
  // sim's check is exact; a host can set the base to any tenth (see
  // GameConfig.winThresholdTenths).
  percentageTilesOwnedToWinTenths(elapsedGameSeconds: number): number {
    const base =
      this._gameConfig.winThresholdTenths ?? PERCENT_TILES_OWNED_TO_WIN * 10;
    const sd = this.overtimeConfig();
    if (!sd.enabled) {
      return base;
    }
    // Whole seconds only: elapsedGameSeconds is ticks/10 and can carry a
    // fractional part. The bar moves in WHOLE percentage points (one step
    // every 60/dropPercentPerMinute seconds), so the HUD shows exactly the
    // integer the sim checks — and integer math is trivially deterministic.
    const secondsPastStart =
      Math.floor(elapsedGameSeconds) - sd.startMinutes * 60;
    if (secondsPastStart <= 0) {
      return base;
    }
    return Math.max(
      0,
      base - Math.floor((secondsPastStart * sd.dropPercentPerMinute) / 60) * 10,
    );
  }

  // The same bar as a percentage, for display (80, or 75.5 for a custom one).
  percentageTilesOwnedToWin(elapsedGameSeconds: number): number {
    return this.percentageTilesOwnedToWinTenths(elapsedGameSeconds) / 10;
  }
  armyLimitWarningThreshold(): number {
    return 0.8;
  }
  numSpawnPhaseTurns(): number {
    if (this._gameConfig.gameType === GameType.Singleplayer) {
      return 100;
    }
    if (this.isRandomSpawn()) {
      return 150;
    }
    return 200;
  }

  maxTroops(player: PlayerLike): number {
    return this.troopCap(player, true);
  }

  /** maxTroops without what cities add */
  maxTroopsWithoutCities(player: PlayerLike): number {
    return this.troopCap(player, false);
  }

  private troopCap(player: PlayerLike, withCities: boolean): number {
    const cityTroops = withCities
      ? player
          .units(UnitType.City)
          .filter((u) => !u.isUnderConstruction())
          .map((city) => city.level())
          .reduce((a, b) => a + b, 0) * this.cityTroopIncrease()
      : 0;
    const maxTroops =
      player.type() === PlayerType.Human && this.hasInfiniteTroopsFor(player)
        ? 1_000_000_000
        : 2 * (pow(player.numTilesOwned(), 0.6) * 1000 + 50000) + cityTroops;

    // The tutorial's nation and tribe never spend troops on attacks: at their
    // usual cap they'd bank more than a new player could beat.
    if (this._gameConfig.tutorial && player.type() !== PlayerType.Human) {
      return maxTroops * 0.1;
    }

    if (player.type() === PlayerType.Bot) {
      return maxTroops / 3;
    }

    if (player.type() === PlayerType.Human) {
      return maxTroops;
    }

    switch (this._gameConfig.difficulty) {
      case Difficulty.Easy:
        return maxTroops * 0.5;
      case Difficulty.Medium:
        return maxTroops * 0.75;
      case Difficulty.Hard:
        return maxTroops * 1; // Like humans
      case Difficulty.Impossible:
        return maxTroops * 1.25;
      default:
        assertNever(this._gameConfig.difficulty);
    }
  }

  troopIncreaseRate(player: PlayerLike): number {
    const max = this.maxTroops(player);

    let toAdd = 10 + pow(player.troops(), 0.73) / 4;

    const ratio = 1 - player.troops() / max;
    toAdd *= ratio;

    if (player.type() === PlayerType.Bot) {
      toAdd *= 0.5;
    }

    if (player.type() === PlayerType.Nation) {
      switch (this._gameConfig.difficulty) {
        case Difficulty.Easy:
          toAdd *= 0.9;
          break;
        case Difficulty.Medium:
          toAdd *= 0.95;
          break;
        case Difficulty.Hard:
          toAdd *= 1; // Like humans
          break;
        case Difficulty.Impossible:
          toAdd *= 1.05;
          break;
        default:
          assertNever(this._gameConfig.difficulty);
      }
    }

    return Math.min(player.troops() + toAdd, max) - player.troops();
  }

  nukeMagnitudes(unitType: UnitType): NukeMagnitude {
    switch (unitType) {
      case UnitType.MIRVWarhead:
        return { inner: 12, outer: 18 };
      case UnitType.AtomBomb:
        // The onboarding tutorial's nukes hurt without wiping out a new
        // player's small territory.
        if (this._gameConfig.tutorial) return { inner: 8, outer: 16 };
        return { inner: 12, outer: 30 };
      case UnitType.HydrogenBomb:
        return { inner: 80, outer: 100 };
    }
    throw new Error(`Unknown nuke type: ${unitType}`);
  }

  nukeSpeed(unitType: UnitType): number {
    switch (unitType) {
      case UnitType.AtomBomb:
      case UnitType.HydrogenBomb:
        return 10;
      case UnitType.MIRV:
        return 15;
      case UnitType.MIRVWarhead:
        return 22;
    }
    throw new Error(`Unknown nuke type: ${unitType}`);
  }

  // Weighted tiles of a player's territory (inner circle 1, outer ring 0.5)
  // a nuke must cover before it breaks the alliance.
  nukeAllianceBreakThreshold(unitType: UnitType): number {
    return unitType === UnitType.HydrogenBomb ? 1000 : 150;
  }

  samRange(level: number): number {
    // rational growth function (level 1 = 70, level 5 just above hydro range, asymptotically approaches 150)
    return this.maxSamRange() - 480 / (level + 5);
  }

  maxSamRange(): number {
    return 150;
  }

  structureMinDist(): number {
    return 15;
  }

  /** Max-health boost per veterancy level, as an integer percent of base max
   *  health. Integer-only to keep the engine deterministic (no float constants). */
  warshipVeterancyHealthBonus(): number {
    return 20;
  }

  allianceExtensionPromptOffset(): number {
    return 300; // 30 seconds before expiration
  }

  // --- Special naval units (fatia 6; rodadas 28/12 e 29/12, regras
  // do Matheus) ---
  // Counter cycle: submarine (stealth torpedo, ONLY on its owner's
  // explicit order — never automatic fire) > warship/carrier/trade;
  // destroyer (sonar + torpedo vs any ship + mine clearing +
  // limited AA, plants the mines) > submarine/mine/plane/atom bomb;
  // warship/carrier > destroyer in a surface fight; mine > anything
  // that sails over it undetected (one hit kills, see navalMineDamage).
  // ONLY a destroyer (its torpedo) and another submarine (its torpedo,
  // on order) can damage a submarine at all (rodada 29/12): warship
  // shells, carrier planes, SAMs, mines and nukes/MIRVs never hurt
  // one, revealed or not. Non-stealth ships (destroyer,
  // carrier/plane, warship) fire automatically; stealth ships
  // (submarine, mine) only act on the owner's order (for a bot, an
  // explicit AI decision). A stealth unit that attacks is revealed
  // to enemies for stealthRevealTicks.
  // Naval level = home-port level (see game/NavalLevel.ts for the
  // exact rule); it scales submarine salvo size, carrier planes in
  // the air at once and destroyer AA capacity. Ranges in tiles,
  // cooldowns in ticks (10 ticks = 1s).

  /**
   * Radius a destroyer's sonar reveals submarines and mines in.
   * 75 -> 95 (rodada 29/12n, alcance): torpedo range rose 60 -> 75,
   * and sonar must stay ABOVE the submarine's torpedo range so a
   * submarine still has to enter sonar to shoot and is revealed
   * for 10s when it fires (defensive-line counter). Margin 20.
   */
  destroyerSonarRange(): number {
    return 95;
  }
  /**
   * Destroyer torpedo (rodada 29/12g, Matheus: "Destroyers tem
   * torpedos tambem" + "o dano do torpedo aumente"): a real torpedo
   * against ANY ship — warship, carrier, destroyer, submarine,
   * trade and transport — ordered by the player, and automatic in
   * an active war against military ships (carrier first; never
   * wasted on a trade ship on its own). Damage 200 -> 300
   * (29/12g) -> 450 with cooldown 6s -> 5s (29/12j, Matheus:
   * destroyers were losing to normal warships; a torpedo that
   * connects is devastating, above all to smaller hulls) —
   * still below the submarine specialist (800/salvo, stealth).
   * Breakpoints (slice B, torpedoDamage): warship/trade/transport
   * 1 torpedo (hitkill), carrier (900) 2, destroyer (750) 2,
   * submarine (500, capped at 450) 2 — a caught submarine dies in
   * ~5s of sustained contact but can still break away if it
   * leaves the torpedo range between shots, and a ship fleeing
   * from the range limit outruns the torpedo's fuel entirely.
   * Range 60 -> 75 (rodada 29/12n): Matheus found destroyer/sub
   * attacks reading as disobedient at 60; sonar rose to 95 in the
   * same round so the counter relation (sonar > sub torpedo) holds.
   */
  destroyerTorpedoRange(): number {
    return 75;
  }
  /**
   * Naval blockade radius (29/12j): a destroyer anchored in a
   * defensive line blocks passage for everyone except allies.
   * Enemy merchants crossing it in war are captured; merchants
   * in peacetime route around it or return to their origin port
   * unpaid. Same radius as the torpedo it enforces with.
   */
  destroyerBlockadeRadius(): number {
    return this.destroyerTorpedoRange();
  }
  destroyerTorpedoDamage(): number {
    return 450;
  }
  destroyerTorpedoCooldown(): Tick {
    return 50; // 5s
  }
  /** @deprecated Renamed to destroyerTorpedo* (rodada 29/12). */
  destroyerDepthChargeRange(): number {
    return this.destroyerTorpedoRange();
  }
  /** @deprecated Renamed to destroyerTorpedo* (rodada 29/12). */
  destroyerDepthChargeDamage(): number {
    return this.destroyerTorpedoDamage();
  }
  /** @deprecated Renamed to destroyerTorpedo* (rodada 29/12). */
  destroyerDepthChargeCooldown(): Tick {
    return this.destroyerTorpedoCooldown();
  }
  /**
   * Normal fast cannon (pack 30/12, item 2): the destroyer fights
   * with BOTH weapons — torpedo (450/5s) and a normal surface
   * cannon firing every second. Was a weak gun (70/2s = 35 dps,
   * "loses a straight fight to a warship"); now 60/1s = 60 dps
   * alongside the torpedo, so a 750k destroyer clearly beats one
   * 250k coast guard (whose shell is already cut to 40% against
   * it, 30/12) while three coast guards still threaten it: their
   * reduced shells (~50 dps each) sink it in ~5s, about when its
   * torpedo+cannon finish the first of them. The cannon never
   * targets a submarine (torpedo-only rule) or a trade ship on
   * its own.
   */
  destroyerGunRange(): number {
    return 90;
  }
  destroyerGunDamage(): number {
    return 60;
  }
  destroyerGunCooldown(): Tick {
    return 10; // 1s: fast normal cannon, torpedo reloads apart
  }
  /**
   * Mine counterplay (rodada 29/12d, feedback do Matheus jogando:
   * "as minas nao tao muito funcionais ainda... estava colocando
   * elas enquanto tinham varios destroyers perto"). Before: sonar
   * found a mine at 75 and the destroyer cleared it from 50 tiles
   * away every 3s, so a mine planted anywhere near enemy
   * destroyers vanished almost instantly and never threatened
   * anyone. Now the destroyer is still THE counter, but it has to
   * work exposed:
   * - auto-sweep only starts inside destroyerMineDetectRange (40,
   *   well under the 95 sonar that still reveals mines/subs and
   *   hunts submarines; a player can still order a clear on a
   *   mine they can see, the ship sails to it);
   * - clearing itself reaches only 25 tiles, so the destroyer
   *   must close into the field (inside surface-gun/torpedo
   *   reach of whatever guards it) instead of vacuuming from 50;
   * - one mine per 10s per destroyer, so a field of N mines holds
   *   a lone sweeper for ~10s x N in the open;
   * - a freshly planted mine settles for navalMineSettleTicks:
   *   armed and detonating, but not sweepable yet, so planting
   *   into disputed water always buys a real threat window.
   */
  destroyerMineDetectRange(): number {
    return 40;
  }
  destroyerMineClearRange(): number {
    return 25;
  }
  destroyerMineClearCooldown(): Tick {
    return 100; // 10s per mine swept
  }
  /** Ticks a planted mine detonates but cannot be swept yet. */
  navalMineSettleTicks(): Tick {
    return 100; // 10s
  }
  /**
   * Submarine torpedo: range/damage/cooldown (12s between salvos).
   * Damage raised 350 -> 500 (rodada 28/12) -> 650 (29/12g) ->
   * 800 (29/12j, Matheus: a torpedo that connects is devastating,
   * above all to smaller hulls). Shots to sink at level 1
   * (one torpedo per salvo, slice B torpedoDamage): warship /
   * trade / transport 1 (hitkill), carrier (900) 2, destroyer
   * (750) 1, submarine (500, capped at 450) 2. Higher naval level
   * fires a bigger salvo at once (submarineTorpedoesPerSalvo), so
   * a level-2 salvo (1600) sinks a carrier outright —
   * the reward for upgrading the home port, paid for by the 10s
   * reveal after firing. Still the strongest torpedo in the game:
   * the destroyer's is 450 (see destroyerTorpedoDamage).
   */
  submarineTorpedoRange(): number {
    // 60 -> 75 (rodada 29/12n, alcance), same as the destroyer
    // torpedo; destroyer sonar is 95, so the sub still enters
    // sonar before it can fire.
    return 75;
  }
  submarineTorpedoDamage(): number {
    return 800;
  }
  submarineTorpedoCooldown(): Tick {
    return 120;
  }
  /** Ticks between torpedoes of one salvo (30/12, Matheus: a
   *  level-3 sub fired once and waited — the salvo now launches
   *  visibly in sequence, ~0.7s apart; the 12s cooldown starts
   *  only after the last torpedo). */
  submarineSalvoIntervalTicks(): Tick {
    return 7;
  }
  /** Torpedoes per salvo by naval level: = level, capped at 3. */
  submarineTorpedoesPerSalvo(navalLevel: number): number {
    return Math.min(3, Math.max(1, navalLevel));
  }
  /**
   * Torpedo flight + fuel (pack 30/12, slice B): a torpedo is a
   * real homing projectile now, not instant damage. It runs at
   * torpedoSpeed tiles/tick (10/3 ≈ 3.33, so a max-range 75-tile
   * shot takes ~2.3s — the flight the CombatFx wake already drew)
   * and its fuel is torpedoMaxTravelDistance: 1.2x the launch
   * range (90 tiles / ~2.7s at full range), then it dies in the
   * water. A ship at the range limit fleeing at full speed (1
   * tile/tick) needs ~107 tiles of torpedo travel to be caught,
   * so it escapes; a stationary ship at the limit (75) or one
   * fleeing from inside ~63 tiles is still hit. No infinite
   * homing, and the wake FX uses the same speed/fuel numbers.
   */
  torpedoSpeed(): number {
    return 10 / 3;
  }
  torpedoMaxTravelDistance(range: number): number {
    return range * 1.2;
  }
  /**
   * Torpedo damage by target hull (pack 30/12, slice B): one
   * torpedo sinks the smaller hulls outright — coast guard
   * (Warship), trade ship and transport are a HITKILL, floored at
   * the victim's remaining health like a mine (veteran warships
   * included). The special hulls are not: destroyer vs destroyer
   * stays 450 vs 750 HP (2 hits) and a submarine (500 HP) takes
   * at most 450 from any torpedo, so sub vs sub (800 base) and an
   * anchored destroyer's +25% torpedo (562) also need 2 hits.
   * Carrier keeps the base damage (destroyer 450 / sub 800, 2
   * hits either way); sub vs destroyer stays the specialist's
   * 800 vs 750 one-hit breakpoint. The destroyer cannon is
   * untouched (60/1s, normal damage against everything).
   */
  torpedoDamage(
    baseDamage: number,
    targetType: UnitType,
    targetHealth: number,
  ): number {
    if (
      targetType === UnitType.Warship ||
      targetType === UnitType.TradeShip ||
      targetType === UnitType.TransportShip
    ) {
      return Math.max(baseDamage, targetHealth);
    }
    if (targetType === UnitType.Submarine) {
      return Math.min(baseDamage, 450);
    }
    return baseDamage;
  }
  /**
   * Ticks a stealth unit (submarine/mines) stays visible to enemies
   * after attacking (10s). After the window it hides again unless an
   * enemy destroyer's sonar still covers it.
   */
  stealthRevealTicks(): Tick {
    return 100;
  }
  /**
   * Mines are planted by destroyers only (no port construction):
   * the destroyer sails to the ordered water and plants within
   * navalMinePlantRange tiles of itself, paying the NavalMine cost
   * curve (25k -> 150k), at most one mine per cooldown.
   */
  navalMinePlantRange(): number {
    return 20;
  }
  navalMinePlantCooldown(): Tick {
    return 300; // 30s between mines from the same destroyer
  }
  /** A ship sailing within this radius of an armed mine sets it off. */
  navalMineTriggerRange(): number {
    return 6;
  }
  /**
   * Mine damage is a HITKILL (rodada 29/12, was 750): any ship that
   * sets a mine off dies in one blow — warship (1000 HP), carrier
   * (1500), trade/transport ships and the specials alike. The value
   * is deliberately far above every ship's max health (veteran
   * warships included), and NavalMineExecution also floors the hit
   * at the victim's remaining health, so no hull survives it.
   * Two exceptions are DETECTION, not damage immunity: a destroyer
   * never triggers a mine because its sonar sees and sweeps it
   * first, and a submarine never triggers one either — only a
   * destroyer torpedo or another submarine can damage a submarine
   * (rodada 29/12), so the mine stays armed as it passes.
   * Flat damage at every naval level (the level is exposed for
   * display; the scaling stats are salvo/planes/AA).
   */
  navalMineDamage(): number {
    return 10_000;
  }
  /**
   * Destroyer anti-aircraft fire: carrier planes and the AtomBomb
   * ONLY (rodada 29/12: an atom bomb in AA range is shot down,
   * spending one magazine shell; HydrogenBomb, MIRV and MIRV
   * warheads are NEVER AA targets — those stay with the SAM
   * launcher). Finite ammunition: capacity grows with naval level,
   * one shell reloads every destroyerAaReloadTicks (10s), so an
   * emptied destroyer lets planes/bombs through until it reloads.
   * Damage 175 x capacity 4 = 700 at level 1: a full magazine
   * exactly downs one plane (700 HP) if every shell connects; an
   * atom bomb (no hull health) falls to a single shell.
   *
   * Range cut 90 -> 40 (rodada 29/12): destroyer AA must reach WELL
   * less than a SAM launcher (samRange level 1 = 70, up to 150).
   * 40 is a little over half the level-1 SAM radius, so the SAM is
   * the area air defence and the destroyer only covers its own
   * immediate escort bubble. The surface gun keeps its 90 range.
   */
  destroyerAaRange(): number {
    return 40;
  }
  /**
   * SAM launcher vs carrier plane (rodada 29/12): a plane inside the
   * SAM radius (samRange(level), 70 at level 1) is shot down by ONE
   * SAM missile — damage equals the plane's full 700 HP. Firing
   * spends a SAM tube on the normal SAMCooldown, exactly like an
   * anti-nuke launch.
   */
  samPlaneDamage(): number {
    // Hitkill against every aircraft (carrier plane 700 HP, fighter
    // 500, bomber 800): one SAM missile inside the radius downs it.
    return 1000;
  }
  destroyerAaDamage(): number {
    return 175;
  }
  destroyerAaCooldown(): Tick {
    return 15; // 1.5s between AA shells
  }
  /**
   * Chance one destroyer AA shell downs an AtomBomb (Matheus
   * 2026-12-29): 50%, deliberately BELOW the SAM, which stays
   * reliable/hitkill in radius. A destroyer line is a leaky
   * screen, not a wall: 1 hull 50%, 2 hulls 75%, 3 hulls 87.5%,
   * 4 hulls 93.75% per bomb (one shell each), and the finite
   * magazine caps salvo defence. AA vs aircraft unchanged.
   */
  destroyerAaAtomInterceptChance(): number {
    return 0.5;
  }
  /**
   * Defensive-line AA vs HydrogenBomb (Matheus 2026-12-29): ONLY
   * anchored in the line, 35% per shell (+5% per coordinated
   * line-mate, cap 60% — see DestroyerExecution.aaMissileChance),
   * well under the SAM's reliable interception. Free-sailing
   * destroyers never touch hydra/MIRV. Hydra spam still breaks a
   * line: magazine is finite and each hydra costs 5M against
   * 750k hulls — money against money on both sides.
   */
  destroyerLineAaHydraInterceptChance(): number {
    return 0.35;
  }
  /**
   * Carrier plane AtomBomb interception (Matheus 2026-12-29): the
   * carrier launches a plane at an atom bomb passing within this
   * radius; an airborne plane diverts to one within half of it.
   * ONLY AtomBomb — HydrogenBomb/MIRV are intercontinental, no
   * fighter intercepts those.
   */
  carrierPlaneInterceptRange(): number {
    // 90 -> 120 (rodada 29/12n), matching the land fighter's new
    // patrol radius: the carrier's defensive bubble is at least a
    // land base's, its strike radius (220) is the projection.
    return 120;
  }
  /** AA magazine by naval level: 4/6/8/10/12, capped at 12. */
  destroyerAaCapacity(navalLevel: number): number {
    return Math.min(12, 4 + 2 * Math.max(0, navalLevel - 1));
  }
  /** Ticks to reload one AA shell (continuous, anywhere at sea). */
  destroyerAaReloadTicks(): Tick {
    return 100;
  }
  /**
   * Carrier air wing: strike radius, plane damage, rearm cooldown.
   * Strike radius 180 -> 220 (rodada 29/12n): land bomber rose
   * 140 -> 175, and the carrier must keep projecting FARTHER than
   * a fixed airfield — that projection is its whole job (10M).
   */
  carrierPlaneRange(): number {
    return 220;
  }
  /**
   * Carrier-plane strike damage by naval level (29/12f, Matheus:
   * "o dano dos aviões aumentam suavemente conforme o nível
   * aumenta" — ALL aircraft). Was flat 300 at every level; now
   * 300/340/380/420/460 (L1-L5+), the same smooth ~11-14%/level
   * curve as fighter (+25) and bomber (+50): every level gains,
   * no jump. Level = home-port level via the carrier.
   */
  carrierPlaneDamage(navalLevel = 1): number {
    return 300 + 40 * Math.min(4, Math.max(0, navalLevel - 1));
  }
  carrierPlaneCooldown(): Tick {
    return 150; // 15s to rearm AFTER the plane lands back (or is lost)
  }
  /** Planes airborne at once by naval level: = level, capped at 3. */
  carrierMaxPlanes(navalLevel: number): number {
    return Math.min(3, Math.max(1, navalLevel));
  }
  /** Minimum ticks between two launches from the same carrier. */
  carrierLaunchIntervalTicks(): Tick {
    return 30; // 3s, so a multi-plane salvo staggers visibly
  }
  /**
   * A ship whose home port fell keeps its naval level frozen; it
   * rebases (adopts a new home port, tracking its level from then)
   * when it sails within this many tiles of an own active port.
   */
  navalRebaseRange(): number {
    return 30;
  }
  // --- Land air force (2026-12-29) ---
  // Airfield capacity mirrors the carrier wing: min(level, 3)
  // aircraft based at once. Aircraft level = home airfield level;
  // it scales capacity (via the base) and weapon damage below.
  // Fighter: pure interceptor — enemy aircraft + AtomBomb only,
  // never HydrogenBomb/MIRV/warheads (same rule as destroyer AA),
  // and NO ground/naval damage at all. Bomber: one heavy strike
  // per sortie inside its action radius from the base, then it
  // must fly home and rearm; SAM (hitkill), destroyer AA and
  // enemy fighters are its counters. Prices: fighter 600k,
  // bomber 2M, airfield 200k build / level-priced upgrades.
  airfieldCapacity(level: number): number {
    return Math.min(3, Math.max(1, level));
  }
  /**
   * Fighter patrol/intercept radius around its base (tiles).
   * 150 -> 90 (Matheus 2026-12-29, fuel/range: a land base is
   * REGIONAL) -> 120 (rodada 29/12n: 90 read as too short in
   * play — an airfield in Cuba barely covered Haiti). Still
   * regional, still under the bomber (175) and far under the
   * carrier plane (220): no plane crosses the map.
   */
  fighterPatrolRange(): number {
    return 120;
  }
  /** Fighter weapon reach once it closes on the target. */
  fighterWeaponRange(): number {
    return 30;
  }
  /** Damage per burst by air level: 175/200/225/250/275 (L1-L5+).
   *  L1: 4 bursts down a carrier plane (700), 3 a fighter (500),
   *  5 a bomber (800). An AtomBomb falls to one burst. */
  fighterDamage(airLevel: number): number {
    return 175 + 25 * Math.min(4, Math.max(0, airLevel - 1));
  }
  fighterCooldown(): Tick {
    return 20; // 2s between bursts
  }
  /** Air steps per tick (carrier plane flies 4). */
  fighterSpeed(): number {
    return 5;
  }
  /**
   * Bomber action radius from its home airfield (tiles).
   * 220 -> 140 (Matheus 2026-12-29: regional strike) -> 175
   * (rodada 29/12n, measured on the Americas map, the playable
   * map with both Cuba and Belize nations: westernmost Cuba land
   * (1306,1652) to the Belize spawn (1213,1779) is 157 tiles, so
   * 140 could not reach Belize even from west Cuba, while east
   * Cuba reaches Haiti's spawn at 63. 175 reaches Belize from a
   * west-Cuba airfield with ~18 tiles to spare; from central
   * Cuba (spawn to spawn 276) it still does not — placement
   * matters, and the carrier (220) still projects farther).
   */
  bomberRange(): number {
    return 175;
  }
  /** Strike damage by air level: 450/500/550/600/650 (L1-L5+).
   *  L1: warship (1000) 3 sorties, destroyer (650) 2, carrier
   *  (1500) 4, structure level (1000 pts) 3. Never a submarine. */
  bomberDamage(airLevel: number): number {
    return 450 + 50 * Math.min(4, Math.max(0, airLevel - 1));
  }
  /** Rearm time at the base after landing from a sortie. */
  bomberRearmTicks(): Tick {
    return 200; // 20s
  }
  bomberSpeed(): number {
    return 3;
  }
  /**
   * Bomb-release radius (rodada 29/12f): the bomber strikes when it
   * closes to this many tiles of the target instead of having to
   * land exactly on the target's tile — against a moving ship the
   * exact-tile rule read as "ataques não tão funcionando tão bem"
   * (feedback do Matheus jogando): the bomber chased, overflew and
   * turned home with the bombs still aboard.
   */
  bomberStrikeRange(): number {
    return 8;
  }

  // --- Pack 30/12 (itens 3/4/7/8/9/10) ---

  /**
   * Hard alive caps per player (slice C, item 1 — replaces the
   * fixed 30 airfields / 20 carriers). The cap is proportional to
   * BOTH the map's scope and the player's territory, with a
   * minimum available from the start:
   *
   *   cap = min(ceiling, minimum + floor(2 * ceiling * landShare))
   *   landShare = player tiles / total land tiles (0..1)
   *
   * Scope ceilings (airfield/carrier): world maps 48/32,
   * continental maps (South America, Americas, Africa, Asia,
   * Europe, North America, Oceania, Antarctica) 24/16, every
   * other (regional/custom) map 16/10. Scope, not raw tile count:
   * South America is drawn at a finer resolution than World (more
   * land tiles) but is the smaller game, so it allows fewer.
   * Compact map size halves the ceiling (never below the
   * minimum). Minimums: 4 airfields / 3 carriers at spawn, so a
   * small nation can always field a token air force/navy; the
   * ceiling is reached at 50% of the land. Examples (airfield):
   * 10% land -> world 13, South America 8; 25% -> 28 vs 16.
   *
   * The cap is a hull/base count, not a price: it holds even with
   * infinite gold. Upgrading an existing airfield at the cap
   * stays allowed; only a NEW hull/base is refused, and losing
   * territory never deletes existing units — it only blocks new
   * ones until the count is back under the cap. Other types are
   * uncapped here (price curves pace them). Without a player /
   * land total (legacy callers) the scope ceiling is returned.
   */
  maxUnitsPerPlayer(
    type: UnitType,
    player?: PlayerLike,
    totalLandTiles?: number,
  ): number {
    if (type !== UnitType.AircraftCarrier && type !== UnitType.Airfield) {
      return Number.POSITIVE_INFINITY;
    }
    const minimum = type === UnitType.Airfield ? 4 : 3;
    const scope = this.mapScope();
    let ceiling =
      scope === "world"
        ? type === UnitType.Airfield
          ? 48
          : 32
        : scope === "continental"
          ? type === UnitType.Airfield
            ? 24
            : 16
          : type === UnitType.Airfield
            ? 16
            : 10;
    if (this._gameConfig.gameMapSize === GameMapSize.Compact) {
      ceiling = Math.max(minimum, Math.ceil(ceiling / 2));
    }
    if (player === undefined || !totalLandTiles || totalLandTiles <= 0) {
      return ceiling;
    }
    const landShare = Math.min(
      1,
      Math.max(0, player.numTilesOwned() / totalLandTiles),
    );
    return Math.min(ceiling, minimum + Math.floor(2 * ceiling * landShare));
  }

  /** Geographic scope of the configured map, for cap ceilings. */
  private mapScope(): "world" | "continental" | "regional" {
    switch (this._gameConfig.gameMap) {
      case GameMapType.World:
      case GameMapType.World4000:
      case GameMapType.World10000:
      case GameMapType.WorldInverted:
      case GameMapType.GiantWorldMap:
      case GameMapType.Dyslexdria:
        return "world";
      case GameMapType.SouthAmerica:
      case GameMapType.Americas:
      case GameMapType.NorthAmerica:
      case GameMapType.Africa:
      case GameMapType.Asia:
      case GameMapType.Europe:
      case GameMapType.EuropeClassic:
      case GameMapType.Oceania:
      case GameMapType.Antarctica:
        return "continental";
      default:
        return "regional";
    }
  }

  /**
   * Ship repair (itens 3/4). A ship below 30% HP leaves its
   * formation (defensive-line anchor / patrol station), sails to
   * the nearest reachable own or ally port, stops there and
   * repairs SLOWLY, then returns to its station. Own port is
   * free; an ally port charges shipRepairGoldPerHp per HP healed,
   * paid to the port's owner (bots use and accept this exactly
   * like humans — same executions, no consent step). Healing
   * itself only runs stopped at the port, out of combat for
   * shipRepairQuietTicks and with no pursuer targeting the ship;
   * entering combat, a pursuer arriving or an enemy defensive
   * line blockading the port pauses it. A manual order always
   * wins over the repair cycle. Blocked ports: the port owner is
   * at war with the ship owner, is allied/friendly with a player
   * at active war with the ship owner (the attacker's ally does
   * not host repairs), or an enemy defensive line blockades the
   * port. Rate: warshipPortHealingBonusPerLevel (5) HP/tick per
   * port level, capacity = port level ships at once — a warship
   * from 30% needs ~14s at a level-1 port, ~5s at level 3.
   */
  shipRepairThresholdPercent(): number {
    return 30;
  }
  shipRepairGoldPerHp(): number {
    return 100;
  }
  shipRepairQuietTicks(): Tick {
    return 100; // 10s without dealing/taking damage
  }
  shipRepairDockingRange(): number {
    return 10;
  }

  /**
   * Aircraft replacement/rearm cooldown (item 8): bomber 20s,
   * fighter 10s at airfield level 1, shrinking 15% per extra
   * airfield level (floor 40% of base: bomber 20/17/14/11/8s,
   * fighter 10/8.5/7/5.5/4s at levels 1-5+). Applies to the
   * bomber's rearm after landing, the fighter's refuel/repair
   * after landing, and building a replacement aircraft at the
   * base. The PRICE is fixed (EngineConfig: fighter 600k, bomber
   * 2M at any count/level) — levelling the airfield buys time
   * and damage, never a dearer plane.
   */
  aircraftReplacementCooldownTicks(type: UnitType, airLevel: number): Tick {
    const base = type === UnitType.Bomber ? 200 : 100;
    const levels = Math.min(4, Math.max(0, airLevel - 1));
    return Math.max(
      Math.round(base * 0.4),
      Math.round(base * (1 - 0.15 * levels)),
    );
  }

  /**
   * Fighter home-territory advantage (item 9): a fighter fighting
   * over its OWN territory deals +50% damage and takes -50%
   * damage (ground radar, short lines, home crowd). Outside its
   * own territory it is even — 50/50, no bonus either way. SAM
   * hitkill is unchanged (the SAM stays the hard counter).
   */
  fighterHomeDamageMultiplier(): number {
    return 1.5;
  }
  fighterHomeDefenseMultiplier(): number {
    return 0.5;
  }

  /**
   * Bomber front suppression (item 10): a bomber ordered onto a
   * land front (or auto-scrambled against an incoming land
   * advance in war) strikes the front tile and suppresses it for
   * 30s in a 35-tile radius instead of damaging a structure.
   * A land attack advancing through the zone is delayed and
   * suppressed, scaling with the number of bombers whose zones
   * overlap the front: speed x0.55 / x0.40 / x0.30 and attacker
   * troop losses x1.20 / x1.35 / x1.50 for 1 / 2 / 3+ bombers.
   * One bomber buys the defender time; a wing can stall a push,
   * but never stops it outright and deals no direct troop kills.
   */
  bomberSuppressionRadius(): number {
    return 35;
  }
  bomberSuppressionTicks(): Tick {
    return 300; // 30s per front strike
  }
  bomberSuppressionSpeedFactor(zones: number): number {
    return zones >= 3 ? 0.3 : zones === 2 ? 0.4 : zones === 1 ? 0.55 : 1;
  }
  bomberSuppressionLossFactor(zones: number): number {
    return zones >= 3 ? 1.5 : zones === 2 ? 1.35 : zones === 1 ? 1.2 : 1;
  }

  // --- Recon / fog (fatia FOG/DRONE/SATÉLITE) ---
  // Radii/delays live in engine-lib Recon.ts (shared with the
  // client fog); these wrappers keep the Config surface uniform.
  /** Fog of war is part of the strong-diplomacy (Conquista) rules. */
  fogOfWar(): boolean {
    return this.strongDiplomacy();
  }
  droneVisionRadius(airLevel: number): number {
    return droneVisionRadius(airLevel);
  }
  satelliteVisionRadius(level: number): number {
    return satelliteVisionRadius(level);
  }
  satelliteDelayTicks(level: number): number {
    return satelliteDelayTicks(level);
  }

  /** Structure damage points that knock one level off a structure. */
  structureDamagePerLevel(): number {
    return 1000;
  }
}
