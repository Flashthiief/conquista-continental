import {
  Difficulty,
  GameMapSize,
  GameMapType,
  GameMode,
  GameType,
} from "@openfront/engine-api/game/GameTypes";
import type { GameConfig } from "@openfront/engine-api/Schemas";

/**
 * Official modes for the home screen ("fatia 1": home + modes).
 *
 * Warfront Diplomacy keeps the OpenFront base (AGPL v3, see LICENSE) and its
 * multiplayer/custom flows untouched. The official matches below are, for
 * now, started locally as single-player games against nation AIs + tribes
 * (see SinglePlayerModal.startOfficialMode): there is no matchmaking server
 * behind them yet, so the "rotation" is simulated on the client from the
 * wall clock. That is deliberate — the home must always show an open
 * official match that bots complete, even with zero real players online,
 * and entering must never wait for a lobby to fill. When a real server-side
 * rotation exists, only the source of `rotationState` needs to change; the
 * mode configs and the home cards stay as they are.
 */

/** Public game name (English, worldwide audience). Change it here and the home follows. */
export const GAME_NAME = "Warfront Diplomacy";

export type OfficialModeId = "batalha-rapida" | "conquista" | "campanha-longa";

export interface OfficialMode {
  id: OfficialModeId;
  /** i18n keys; the PT-BR texts live in resources/lang/pt-BR.json. */
  titleKey: string;
  taglineKey: string;
  /** Expected match length, for display only. */
  durationMinutes: { min: number; max: number | null };
  /** The main mode gets the highlighted card on the home. */
  featured: boolean;
  /** False renders an "em breve" card with no way in. */
  available: boolean;
  /**
   * Simulated rotation: a new official match "opens" every
   * `rotationSeconds`, offset per mode so the cards do not roll over at
   * the same instant. Entering never waits for the countdown — it only
   * tells the player when the next rotation starts.
   */
  rotationSeconds: number;
  rotationOffsetSeconds: number;
  /** Engine config for the match, or null while the mode is not playable. */
  config: GameConfig | null;
}

function officialConfig(overrides: Partial<GameConfig>): GameConfig {
  return {
    gameMap: GameMapType.SouthAmerica,
    gameMapSize: GameMapSize.Normal,
    gameType: GameType.Singleplayer,
    gameMode: GameMode.FFA,
    difficulty: Difficulty.Medium,
    // Tribes ("bots" in the engine config): simple expanders that fill the
    // map. The real opponents are the positioned nations below.
    bots: 100,
    nations: "default",
    infiniteGold: false,
    donateGold: false,
    donateTroops: false,
    infiniteTroops: false,
    instantBuild: false,
    randomSpawn: false,
    strongDiplomacy: true,
    general: true,
    ...overrides,
  };
}

export const OFFICIAL_MODES: readonly OfficialMode[] = [
  {
    id: "batalha-rapida",
    titleKey: "home_modes.quick_title",
    taglineKey: "home_modes.quick_tagline",
    durationMinutes: { min: 10, max: 20 },
    featured: false,
    available: true,
    rotationSeconds: 180,
    rotationOffsetSeconds: 45,
    config: officialConfig({
      // Smaller, faster map and fewer opponents; classic rules, no birth
      // shield or war-declaration window.
      gameMapSize: GameMapSize.Compact,
      bots: 60,
      nations: 12,
      strongDiplomacy: false,
      // Classic fast mode: no general either (fatia 4).
      general: false,
      maxTimerValue: 20,
    }),
  },
  {
    id: "conquista",
    titleKey: "home_modes.conquest_title",
    taglineKey: "home_modes.conquest_tagline",
    durationMinutes: { min: 40, max: 60 },
    featured: true,
    available: true,
    rotationSeconds: 300,
    rotationOffsetSeconds: 0,
    config: officialConfig({
      // Reference mode: full South America, every positioned nation, strong
      // diplomacy (birth shield, declared wars, public reputation).
      maxTimerValue: 60,
    }),
  },
  {
    id: "campanha-longa",
    titleKey: "home_modes.campaign_title",
    taglineKey: "home_modes.campaign_tagline",
    durationMinutes: { min: 90, max: null },
    featured: false,
    available: false,
    rotationSeconds: 3600,
    rotationOffsetSeconds: 0,
    config: null,
  },
];

export function officialMode(id: OfficialModeId): OfficialMode {
  const mode = OFFICIAL_MODES.find((m) => m.id === id);
  if (!mode) throw new Error(`unknown official mode: ${id}`);
  return mode;
}

/**
 * When official match #1 opened. Counting from a recent epoch keeps match
 * numbers human-sized instead of epoch-sized.
 */
export const ROTATION_EPOCH_MS = Date.UTC(2026, 11, 28);

export interface RotationState {
  /** Sequential number of the currently open official match (1-based). */
  matchNumber: number;
  /** Seconds until the next rotation opens a fresh match. Always > 0. */
  secondsUntilNextRotation: number;
}

/**
 * Where a mode's simulated rotation stands at `nowMs`. Pure and
 * deterministic: every client looking at the home at the same instant sees
 * the same match number and countdown, with no server involved.
 */
export function rotationState(
  mode: OfficialMode,
  nowMs: number,
): RotationState {
  const period = mode.rotationSeconds;
  const elapsed =
    Math.max(0, Math.floor((nowMs - ROTATION_EPOCH_MS) / 1000)) +
    mode.rotationOffsetSeconds;
  const matchNumber = Math.floor(elapsed / period) + 1;
  const secondsUntilNextRotation = period - (elapsed % period);
  return { matchNumber, secondsUntilNextRotation };
}

/** "04:37" for a countdown in seconds; hours appear only when needed. */
export function formatCountdown(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
