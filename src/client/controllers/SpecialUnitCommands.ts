import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  CARRIER_PLANE_COST,
  CommandableUnits,
  DESTROYER_NUKE_COST,
  DESTROYER_NUKE_RANGE,
  destroyerNukeCooldownTicks,
  OrderedAttackBlock,
  Structures,
  UnitType,
  WarshipState,
} from "@openfront/engine-api/game/GameTypes";
import type { GameView, PlayerView, UnitView } from "../view";

/**
 * Command modes for a selected special unit (submarine, destroyer,
 * aircraft carrier, fighter, bomber), driven by the on-screen command
 * bar in WarshipSelectionController.
 *
 * Why this exists (feedback 2026-12-28): the only "sword" the player could
 * find was the radial menu's centre button, which is disabled on water
 * (`centerButtonElement.disabled` returns true for non-land tiles) — and
 * special units live on water, so clicking the sword did nothing and no
 * attack order was ever sent. The direct click flow (select unit, click
 * enemy) already worked; the bar makes it discoverable and explicit.
 */
export type SpecialCommandMode =
  | "attack"
  | "torpedo"
  | "move"
  | "patrol"
  | "plant_mine"
  | "destroyer_nuke";

/** Units whose direct-fire weapon is a torpedo (pack 30/12, item 1):
 *  pressing T with one selected arms torpedo targeting, and the next
 *  click on an enemy launches the torpedo order immediately. */
export function isTorpedoUnit(type: UnitType): boolean {
  return type === UnitType.Submarine || type === UnitType.Destroyer;
}

/** Units the player can select and order around with the command bar.
 *  Mirrors the engine's CommandableUnits group so a new commandable
 *  type can never exist in the engine without its command bar. */
export function isSpecialCommandUnit(type: UnitType): boolean {
  return CommandableUnits.has(type);
}

/** Land aircraft: every tile is flyable, so land clicks are orders,
 *  not the keep-mode/ignore they are for ships. */
export function isLandAircraft(type: UnitType): boolean {
  return (
    type === UnitType.Fighter ||
    type === UnitType.Bomber ||
    type === UnitType.Drone
  );
}

export type SpecialClickOutcome =
  /** Send special_attack at the enemy unit near the click. */
  | "attack"
  /** Send move_warship to the clicked tile (water for ships, any tile
   *  for land aircraft; move or patrol there). */
  | "move"
  /** Send plant_mine at the clicked water tile (destroyer sails there). */
  | "plant_mine"
  /** Aim a destroyer atom bomb at the clicked tile (land or water);
   *  range/ally validation and its refusal reason live in the
   *  controller, which keeps the mode armed on a refusal. */
  | "destroyer_nuke"
  /** Land with no enemy target while a mode is armed: stay armed. */
  | "keep-mode"
  /** Nothing to do (land click with no mode armed). */
  | "ignore";

/**
 * Resolve a world click for a selected special unit.
 *
 * - No mode (the original direct flow): enemy near click = attack,
 *   water = move, land = ignore.
 * - Attack mode (sword button): ONLY an enemy target attacks. A
 *   click with no valid target keeps the mode armed with a refusal
 *   hint — it NEVER falls back to a move order (rodada 29/12n:
 *   the old water fallback turned a slightly-off click on an enemy
 *   ship into "sail to that water and patrol", so destroyer/sub
 *   read as disobeying the attack order; a submarine never fires
 *   without the order, a destroyer only auto-fires in war).
 * - Move/patrol mode: water = move there even if an enemy is nearby
 *   (the player explicitly asked to reposition/patrol, not engage);
 *   land keeps the mode armed.
 * - Land aircraft (fighter/bomber) fly over everything: move/patrol
 *   accepts any tile, and attack/no-mode with no enemy target is a
 *   move order to that tile (patrol there), never keep-mode/ignore.
 */
export function resolveSpecialClick(
  mode: SpecialCommandMode | null,
  click: { hasEnemyTarget: boolean; isWater: boolean; isAircraft?: boolean },
): SpecialClickOutcome {
  if (mode === "move" || mode === "patrol") {
    return click.isWater || click.isAircraft ? "move" : "keep-mode";
  }
  if (mode === "plant_mine") {
    // Planting is about the water tile, never about an enemy near it.
    return click.isWater ? "plant_mine" : "keep-mode";
  }
  if (mode === "destroyer_nuke") {
    // The target tile itself is the aim point, land or water; the
    // controller refuses out-of-range/allied clicks with a reason
    // and stays armed so the player can pick another tile.
    return "destroyer_nuke";
  }
  if (click.hasEnemyTarget) return "attack";
  // Torpedo mode (T / Torpedo button) is attack mode with a name the
  // player can find: only a target fires, a miss stays armed and
  // NEVER becomes a move order.
  if (mode === "attack" || mode === "torpedo") return "keep-mode";
  if (click.isWater || click.isAircraft) return "move";
  return "ignore";
}

/** How close (Manhattan tiles) a click must be to an enemy unit/structure
 *  for it to count as that target. Shared by the direct click flow and the
 *  radial menu's centre sword. */
export const SPECIAL_TARGET_RADIUS = 10;

/**
 * Target-click radius in tiles for a given zoom scale (rodada
 * 29/12n): ~20 screen px of slack at any zoom, like the selection
 * radius fix (29/12l). At the old fixed 10 tiles, zoomed out on a
 * big map a click visually ON an enemy ship landed >10 tiles from
 * its tile, found no target, and (attack mode) became a move order
 * to empty water — "clica atacar e nao obedece".
 */
export function specialTargetRadius(scale: number): number {
  return Math.max(SPECIAL_TARGET_RADIUS, Math.ceil(20 / Math.max(scale, 0.05)));
}

/**
 * Target-click radius for the DIRECT flow (no command mode armed),
 * where the same click also means "sail to this water" (rodada
 * 29/12 noite, Matheus online: "clico na unidade, clico no destino
 * e às vezes não responde"). The armed-attack radius above is 100
 * Manhattan tiles at minimum zoom and the target list includes
 * every enemy structure, so a move click on water anywhere near an
 * enemy coast was hijacked into an attack order on a city/port up
 * to 100 tiles away — the ship then pursued/waited on the war
 * warning instead of sailing to the clicked tile, intermittently
 * depending on zoom and how close the destination was to enemy
 * structures. Direct clicks keep only a tight slack (the player
 * who wants a far-off target arms Atacar first, which keeps the
 * full radius), and the controller additionally never lets a
 * structure hijack a direct click on water.
 */
export function directSpecialTargetRadius(scale: number): number {
  return Math.min(
    28,
    Math.max(SPECIAL_TARGET_RADIUS, Math.ceil(12 / Math.max(scale, 0.05))),
  );
}

/**
 * Enemy types a special unit may be ordered to attack, by attacker:
 * - Fighter: pure interceptor — enemy aircraft and AtomBomb only,
 *   never ground/naval targets and never HydrogenBomb/MIRV (the
 *   destroyer-AA rule; the engine refuses anything else anyway).
 * - Bomber: any ship or structure (airfields included) except a
 *   SAM launcher — the SAM is its counter, never a direct target
 *   (Matheus 29/12k). Never a submarine or aircraft.
 * - Special ships (and no attacker given): the naval list plus
 *   structures — which now includes coastal airfields.
 */
export function specialTargetTypes(
  attackerType?: UnitType,
): readonly UnitType[] {
  if (attackerType === UnitType.Fighter) {
    return [
      UnitType.CarrierPlane,
      UnitType.Fighter,
      UnitType.Bomber,
      UnitType.AtomBomb,
    ];
  }
  if (attackerType === UnitType.AircraftCarrier) {
    // Naval + coastal port only (Matheus 29/12h): ground attack is
    // the bomber's job, carrier planes never target cities/land.
    return [
      UnitType.Warship,
      UnitType.AircraftCarrier,
      UnitType.Destroyer,
      UnitType.TransportShip,
      UnitType.TradeShip,
      UnitType.Port,
    ];
  }
  if (attackerType === UnitType.Bomber) {
    return [
      UnitType.Warship,
      UnitType.AircraftCarrier,
      UnitType.Destroyer,
      UnitType.TransportShip,
      UnitType.TradeShip,
      ...Structures.types.filter((type) => type !== UnitType.SAMLauncher),
    ];
  }
  return [
    UnitType.Warship,
    UnitType.AircraftCarrier,
    UnitType.Destroyer,
    UnitType.Submarine,
    UnitType.NavalMine,
    UnitType.TransportShip,
    UnitType.TradeShip,
    ...Structures.types,
  ];
}

/**
 * Enemy unit/structure near a tile that a special unit can be ordered
 * to attack. Stealth subs/mines only appear when the client can see
 * them (sonar), matching the render.
 */
export function findSpecialTarget(
  game: GameView,
  myPlayer: PlayerView,
  clickRef: TileRef,
  attackerType?: UnitType,
  radius: number = SPECIAL_TARGET_RADIUS,
  opts: { excludeStructures?: boolean } = {},
): UnitView | null {
  const types = specialTargetTypes(attackerType).filter(
    (type) => !opts.excludeStructures || !Structures.has(type),
  );
  const candidates = game
    .units(...types)
    .filter(
      (unit) =>
        unit.isActive() &&
        // Docked planes are not targets; kill the base (29/12k).
        // Structures/trade ships have no warship state at all:
        // warshipState() throws on them, which killed the whole
        // click (move AND attack) whenever one was a candidate —
        // found playing 29/12 noite, zoom aberto perto de costa
        // inimiga. Only a docked plane is excluded.
        unit.warshipStateOrUndefined()?.state !== "docked" &&
        unit.owner() !== myPlayer &&
        // Allies/teammates are never targets (29/12n): they used
        // to be offered, the engine refused the order in silence,
        // and the selection/bar vanished with it.
        !myPlayer.isFriendly(unit.owner()) &&
        game.manhattanDist(unit.tile(), clickRef) <= radius,
    )
    .sort(
      (a, b) =>
        game.manhattanDist(a.tile(), clickRef) -
        game.manhattanDist(b.tile(), clickRef),
    );
  return candidates[0] ?? null;
}

/** Why the destroyer's "Plantar mina" button is disabled, if it is. */
export type PlantMineBlock = "gold" | "cooldown" | null;

export interface PlantMineButtonState {
  disabled: boolean;
  block: PlantMineBlock;
  /** Seconds until the destroyer may plant again (0 when ready). */
  cooldownSeconds: number;
  /** Gold cost of the next mine (engine curve, from warshipState). */
  cost: number;
}

/**
 * State of the "Plantar mina" command-bar button. Cost and cooldown come
 * from the destroyer's warshipState (minePlantCost / minePlantReadyTick,
 * engine-enforced); 10 ticks = 1 second. Cooldown wins over gold in the
 * label because it is the wait the player watches counting down.
 */
export function plantMineButtonState(
  state: WarshipState | undefined,
  gold: bigint,
  tick: number,
): PlantMineButtonState {
  const cost = state?.minePlantCost ?? 0;
  const readyTick = state?.minePlantReadyTick ?? 0;
  const cooldownSeconds = Math.max(0, Math.ceil((readyTick - tick) / 10));
  const block: PlantMineBlock =
    cooldownSeconds > 0 ? "cooldown" : gold < BigInt(cost) ? "gold" : null;
  return { disabled: block !== null, block, cooldownSeconds, cost };
}

/** Why the destroyer's atomic-launch button is disabled, if it is. */
export type DestroyerNukeBlock = "gold" | "cooldown" | null;

export interface DestroyerNukeButtonState {
  disabled: boolean;
  block: DestroyerNukeBlock;
  /** Seconds until this destroyer may launch again (0 when ready). */
  cooldownSeconds: number;
  /** Nominal gold cost shown on the button (2x the silo atom bomb). */
  cost: number;
  /** Limited launch range in tiles (a silo is global). */
  range: number;
  /** Full reload at this destroyer's naval level, in seconds
   *  (60/50/40/30/20 for levels 1-5+; rodada 29/12d). */
  reloadSeconds: number;
}

/**
 * State of the "Lançar bomba atômica" command-bar button. The
 * engine stamps warshipState.nukeLaunchReadyTick on launch; until
 * that field is packed for the client (PackedUnitUpdates offset,
 * integration note in DestroyerNukeExecution), the controller also
 * passes a locally confirmed ready tick (set only once the bomb is
 * seen in flight, so a diplomacy-blocked click never starts a
 * phantom countdown). Whichever ready tick is later wins.
 */
export function destroyerNukeButtonState(
  state: WarshipState | undefined,
  gold: bigint,
  tick: number,
  localReadyTick = 0,
): DestroyerNukeButtonState {
  const readyTick = Math.max(state?.nukeLaunchReadyTick ?? 0, localReadyTick);
  const cooldownSeconds = Math.max(0, Math.ceil((readyTick - tick) / 10));
  const block: DestroyerNukeBlock =
    cooldownSeconds > 0
      ? "cooldown"
      : gold < BigInt(DESTROYER_NUKE_COST)
        ? "gold"
        : null;
  return {
    disabled: block !== null,
    block,
    cooldownSeconds,
    cost: DESTROYER_NUKE_COST,
    range: DESTROYER_NUKE_RANGE,
    reloadSeconds: destroyerNukeCooldownTicks(state?.navalLevel ?? 1) / 10,
  };
}

/** Client-side aim check for a destroyer nuke click; the engine
 *  re-checks everything (plus gold/cooldown/diplomacy) on arrival. */
export type DestroyerNukeTargetCheck =
  | "ok"
  | "out_of_range"
  | "ally"
  | "impassable";

export function destroyerNukeTargetCheck(click: {
  distSquared: number;
  /** Owner of the clicked tile, relative to the destroyer's owner. */
  targetOwner: "self" | "friendly" | "enemy" | "neutral";
  impassable: boolean;
}): DestroyerNukeTargetCheck {
  if (click.impassable) return "impassable";
  if (click.distSquared > DESTROYER_NUKE_RANGE * DESTROYER_NUKE_RANGE) {
    return "out_of_range";
  }
  if (click.targetOwner === "self" || click.targetOwner === "friendly") {
    return "ally";
  }
  return "ok";
}

/** Why the carrier's "Construir avião" button is disabled, if it is. */
export type BuildPlaneBlock = "full" | "gold" | null;

export interface BuildPlaneButtonState {
  disabled: boolean;
  block: BuildPlaneBlock;
  cost: number;
}

/**
 * State of the carrier replacement-plane button (finite wing,
 * 2026-12-29): disabled when the wing is full (nothing lost to
 * replace) or gold is short; the engine re-checks both.
 */
export function buildPlaneButtonState(
  state: WarshipState | undefined,
  gold: bigint,
): BuildPlaneButtonState {
  const max = state?.maxPlanes ?? 0;
  const inWing = state?.planesInWing ?? max;
  const block: BuildPlaneBlock =
    inWing >= max ? "full" : gold < BigInt(CARRIER_PLANE_COST) ? "gold" : null;
  return { disabled: block !== null, block, cost: CARRIER_PLANE_COST };
}

export interface SpecialUnitStatus {
  /** Naval level = home-port level (1 when the engine sent none). */
  navalLevel: number;
  /** Air level = home-airfield level (fighter/bomber only). */
  airLevel?: number;
  /** Seconds until the aircraft's weapon is ready again (bomber
   *  rearm after a sortie; 0/undefined = ready). */
  rearmSeconds?: number;
  /** Destroyer AA magazine [shells left, capacity]. */
  aa?: [number, number];
  /** Carrier air wing [planes owned now, capacity at this level]
   *  (finite wing: lost planes drop the first number). */
  planes?: [number, number];
  /** Submarine torpedoes per salvo at this level. */
  torpedoesPerSalvo?: number;
  /** Seconds this stealth unit stays revealed to enemies (0 = hidden). */
  revealedSeconds: number;
}

/**
 * What the command bar shows for the selected special: naval level
 * for the ships, air level for the land aircraft, plus the one
 * weapon number that defines each hull. Reads only warshipState
 * fields the engine packs for the client.
 */
export function specialUnitStatus(
  type: UnitType,
  state: WarshipState | undefined,
  tick: number,
): SpecialUnitStatus {
  const status: SpecialUnitStatus = {
    navalLevel: state?.navalLevel ?? 1,
    revealedSeconds: Math.max(
      0,
      Math.ceil(((state?.revealedUntilTick ?? 0) - tick) / 10),
    ),
  };
  if (type === UnitType.Destroyer && state?.aaAmmoMax !== undefined) {
    status.aa = [state.aaAmmo ?? 0, state.aaAmmoMax];
  }
  if (type === UnitType.AircraftCarrier && state?.maxPlanes !== undefined) {
    status.planes = [state.planesInWing ?? state.maxPlanes, state.maxPlanes];
  }
  if (type === UnitType.Submarine && state?.torpedoesPerSalvo !== undefined) {
    status.torpedoesPerSalvo = state.torpedoesPerSalvo;
  }
  if (isLandAircraft(type)) {
    status.airLevel = state?.airLevel ?? 1;
  }
  // Weapon cooldown countdown for every special (29/12f): the
  // submarine's 12s torpedo reload was invisible, so a second click
  // read as "torpedo não funciona". Bomber rearm shares the field.
  const rearm = Math.max(
    0,
    Math.ceil(((state?.weaponReadyTick ?? 0) - tick) / 10),
  );
  if (rearm > 0) status.rearmSeconds = rearm;
  return status;
}

/** Command-bar reason an ordered attack is not firing yet. */
export type AttackOrderStatus =
  | "pursuing"
  | "waiting_war"
  | "birth_shield"
  | "treaty_broken"
  | "invalid_target"
  | null;

/**
 * Map the engine's orderedAttackBlock code (29/12n) to the bar
 * status. The engine stamps it every tick the order stands:
 * pursuing out of range, waiting out the 60s war warning, birth
 * shield, treaty just broken, or invalid/friendly target.
 */
export function attackOrderStatus(
  state: WarshipState | undefined,
): AttackOrderStatus {
  switch (state?.orderedAttackBlock) {
    case OrderedAttackBlock.Pursuing:
      return "pursuing";
    case OrderedAttackBlock.WaitingWar:
      return "waiting_war";
    case OrderedAttackBlock.BirthShield:
      return "birth_shield";
    case OrderedAttackBlock.TreatyBroken:
      return "treaty_broken";
    case OrderedAttackBlock.InvalidTarget:
      return "invalid_target";
    default:
      return null;
  }
}

/** Why a fighter/bomber build button is disabled, if it is. */
export type AirfieldBuildBlock = "no_airfield" | "airfield_full" | null;

/** One own airfield as the build surfaces see it. */
export interface AirfieldSlotState {
  level: number;
  /** Aircraft based here now (warshipState.aircraftAssigned). */
  aircraftAssigned?: number;
  /** Capacity at this level (warshipState.aircraftCapacity). */
  aircraftCapacity?: number;
  /** Still under construction: it cannot take aircraft yet, but it
   *  does mean "you have an airfield coming", not "build one". */
  underConstruction?: boolean;
}

/**
 * Fighter/bomber build gate from the player's own airfields: no
 * airfield at all, every finished airfield full (capacity
 * min(level, 3), mirroring the carrier wing), or a free slot.
 * Missing packed fields fall back to the level curve; a missing
 * assigned count reads as empty so the button never lies locked
 * when the engine simply has not packed the field yet — the engine
 * still refuses a build with no real slot.
 */
export function airfieldBuildBlock(
  airfields: readonly AirfieldSlotState[],
): AirfieldBuildBlock {
  if (airfields.length === 0) return "no_airfield";
  const hasFreeSlot = airfields.some((field) => {
    if (field.underConstruction) return false;
    const capacity =
      field.aircraftCapacity ?? Math.min(3, Math.max(1, field.level));
    return (field.aircraftAssigned ?? 0) < capacity;
  });
  return hasFreeSlot ? null : "airfield_full";
}

/** Ticks a defensive-line alert stays up after the last hit (10s). */
export const DEFENSIVE_LINE_ALERT_TICKS = 100;

/**
 * Is this anchored destroyer under attack right now (pack 30/12,
 * item 11)? The engine stamps lastCombatTick when a warship takes
 * damage from an attacker, so a recent stamp on an anchored hull is
 * exactly "the line is being shot at" — no new engine field needed.
 * Free-sailing destroyers never alert: only the line is a station
 * the player is not watching.
 */
export function defensiveLineUnderAttack(
  state: WarshipState | undefined,
  tick: number,
): boolean {
  if (state?.defensiveLineAnchor === undefined) return false;
  const last = state.lastCombatTick;
  return last >= 0 && tick - last <= DEFENSIVE_LINE_ALERT_TICKS;
}

/**
 * Selection radius rings (slice A, item 8): the REAL radius of
 * each weapon/sensor the selected unit carries, widest first so
 * RangeCirclePass draws inner rings on top. Before this only an
 * anchored destroyer showed sonar+AA; now every selectable type
 * shows its own radii — destroyer sonar/torpedo/AA (+ the atom
 * bomb's launch range while aim mode is armed), submarine
 * torpedo, SAM missile radius by level, carrier plane reach,
 * fighter patrol, bomber action radius, drone vision. Radii come
 * from Config (structural subset, so tests pass a fake); nothing
 * is hard-coded here except DESTROYER_NUKE_RANGE, the shared
 * engine-api constant the aim check already uses.
 */
export type SelectionRangeKind =
  | "sonar"
  | "aa"
  | "torpedo"
  | "missile"
  | "vision"
  | "patrol"
  | "strike";

export interface SelectionRangeSpec {
  kind: SelectionRangeKind;
  radius: number;
  /** RGB 0–1 ring colour. */
  color: readonly [number, number, number];
}

/** Config surface the rings read (Config satisfies it as-is). */
export interface SelectionRangeConfig {
  destroyerSonarRange(): number;
  destroyerTorpedoRange(): number;
  destroyerAaRange(): number;
  submarineTorpedoRange(): number;
  samRange(level: number): number;
  carrierPlaneRange(): number;
  fighterPatrolRange(): number;
  bomberRange(): number;
}

const RING_COLORS: Record<
  SelectionRangeKind,
  readonly [number, number, number]
> = {
  sonar: [0.25, 0.85, 1], // cyan
  aa: [1, 0.72, 0.25], // amber
  torpedo: [1, 0.35, 0.3], // red
  missile: [0.85, 0.4, 1], // violet
  vision: [0.4, 1, 0.75], // mint
  patrol: [0.45, 0.75, 1], // blue
  strike: [1, 0.55, 0.2], // orange
};

export function selectionRangeSpecs(
  type: UnitType,
  config: SelectionRangeConfig,
  options: {
    /** Unit/structure level (SAM radius, drone vision). */
    level?: number;
    /** Destroyer atom-bomb aim mode armed: show launch range. */
    destroyerNukeAim?: boolean;
    /** Client vision radius for the drone (scaled, VisionState). */
    droneVisionRadius?: number;
  } = {},
): SelectionRangeSpec[] {
  const spec = (kind: SelectionRangeKind, radius: number) => ({
    kind,
    radius,
    color: RING_COLORS[kind],
  });
  let specs: SelectionRangeSpec[];
  switch (type) {
    case UnitType.Destroyer:
      specs = [
        spec("sonar", config.destroyerSonarRange()),
        spec("torpedo", config.destroyerTorpedoRange()),
        spec("aa", config.destroyerAaRange()),
      ];
      if (options.destroyerNukeAim) {
        specs.push(spec("missile", DESTROYER_NUKE_RANGE));
      }
      break;
    case UnitType.Submarine:
      specs = [spec("torpedo", config.submarineTorpedoRange())];
      break;
    case UnitType.SAMLauncher:
      specs = [spec("missile", config.samRange(options.level ?? 1))];
      break;
    case UnitType.AircraftCarrier:
      specs = [spec("strike", config.carrierPlaneRange())];
      break;
    case UnitType.Fighter:
      specs = [spec("patrol", config.fighterPatrolRange())];
      break;
    case UnitType.Bomber:
      specs = [spec("strike", config.bomberRange())];
      break;
    case UnitType.Drone:
      specs =
        options.droneVisionRadius && options.droneVisionRadius > 0
          ? [spec("vision", options.droneVisionRadius)]
          : [];
      break;
    default:
      // Warship (shell range is engine-internal, no config value
      // to draw honestly), structures, transports: no ring.
      specs = [];
  }
  return specs.filter((s) => s.radius > 0).sort((a, b) => b.radius - a.radius);
}

/** The player's own airfields as slot states, for the build surfaces. */
export function ownAirfieldSlots(
  player: PlayerView | null | undefined,
): AirfieldSlotState[] {
  if (!player) return [];
  return player
    .units(UnitType.Airfield)
    .filter((unit) => unit.isActive())
    .map((unit) => {
      const state = unit.warshipStateOrUndefined();
      return {
        level: unit.level(),
        aircraftAssigned: state?.aircraftAssigned,
        aircraftCapacity: state?.aircraftCapacity,
        underConstruction: unit.isUnderConstruction(),
      };
    });
}
