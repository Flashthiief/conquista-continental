import {
  GameMapSize,
  GameMapType,
  GameType,
} from "@openfront/engine-api/game/GameTypes";
import { GameConfigSchema } from "@openfront/engine-api/Schemas";
import { describe, expect, it } from "vitest";
import {
  formatCountdown,
  GAME_NAME,
  OFFICIAL_MODES,
  officialMode,
  rotationState,
} from "../src/client/GameModes";

describe("official modes", () => {
  it("has the Warfront Diplomacy name in one place", () => {
    expect(GAME_NAME).toBe("Warfront Diplomacy");
  });

  it("offers quick battle, conquest as the main mode, and a coming-soon campaign", () => {
    expect(OFFICIAL_MODES.map((m) => m.id)).toEqual([
      "batalha-rapida",
      "conquista",
      "campanha-longa",
    ]);
    const featured = OFFICIAL_MODES.filter((m) => m.featured);
    expect(featured.map((m) => m.id)).toEqual(["conquista"]);
    expect(officialMode("batalha-rapida").available).toBe(true);
    expect(officialMode("conquista").available).toBe(true);
    const campaign = officialMode("campanha-longa");
    expect(campaign.available).toBe(false);
    expect(campaign.config).toBeNull();
    expect(campaign.durationMinutes.min).toBeGreaterThanOrEqual(90);
  });

  it("quick battle is the smaller, classic-rules mode", () => {
    const quick = officialMode("batalha-rapida");
    expect(quick.durationMinutes).toEqual({ min: 10, max: 20 });
    expect(quick.config?.strongDiplomacy).toBe(false);
    expect(quick.config?.gameMapSize).toBe(GameMapSize.Compact);
    expect(quick.config?.maxTimerValue).toBe(20);
  });

  it("conquest is the full South America strong-diplomacy mode", () => {
    const conquest = officialMode("conquista");
    expect(conquest.durationMinutes).toEqual({ min: 40, max: 60 });
    expect(conquest.config?.strongDiplomacy).toBe(true);
    expect(conquest.config?.gameMap).toBe(GameMapType.SouthAmerica);
    expect(conquest.config?.gameMapSize).toBe(GameMapSize.Normal);
    expect(conquest.config?.nations).toBe("default");
    expect(conquest.config?.maxTimerValue).toBe(60);
  });

  it("every available mode starts locally against bots, with a schema-valid config", () => {
    for (const mode of OFFICIAL_MODES) {
      if (!mode.available) continue;
      expect(mode.config).not.toBeNull();
      expect(mode.config?.gameType).toBe(GameType.Singleplayer);
      // Nation AIs plus tribes fill every seat: an official match must be
      // playable with zero other humans online.
      expect(mode.config?.bots).toBeGreaterThan(0);
      expect(mode.config?.nations).not.toBe("disabled");
      expect(() => GameConfigSchema.parse(mode.config)).not.toThrow();
    }
  });
});

describe("simulated rotation", () => {
  it("is deterministic: same instant, same match and countdown", () => {
    const mode = officialMode("conquista");
    const now = 1_800_000_000_000;
    expect(rotationState(mode, now)).toEqual(rotationState(mode, now));
  });

  it("always has a match open, with the next rotation inside one period", () => {
    for (const mode of OFFICIAL_MODES) {
      for (const now of [0, 1, 59_999, 1_800_000_000_000, 1_900_123_456_789]) {
        const state = rotationState(mode, now);
        expect(state.matchNumber).toBeGreaterThanOrEqual(1);
        expect(state.secondsUntilNextRotation).toBeGreaterThan(0);
        expect(state.secondsUntilNextRotation).toBeLessThanOrEqual(
          mode.rotationSeconds,
        );
      }
    }
  });

  it("rolls over to the next match when the countdown ends", () => {
    const mode = officialMode("conquista");
    const start = 1_800_000_000_000;
    const before = rotationState(mode, start);
    const after = rotationState(
      mode,
      start + before.secondsUntilNextRotation * 1000,
    );
    expect(after.matchNumber).toBe(before.matchNumber + 1);
    expect(after.secondsUntilNextRotation).toBe(mode.rotationSeconds);
  });

  it("counts down one second per second inside a rotation", () => {
    const mode = officialMode("batalha-rapida");
    const start = 1_800_000_000_000;
    const a = rotationState(mode, start);
    const b = rotationState(mode, start + 10_000);
    if (a.secondsUntilNextRotation > 10) {
      expect(b.secondsUntilNextRotation).toBe(a.secondsUntilNextRotation - 10);
      expect(b.matchNumber).toBe(a.matchNumber);
    }
  });
});

describe("formatCountdown", () => {
  it("formats minutes and seconds", () => {
    expect(formatCountdown(0)).toBe("0:00");
    expect(formatCountdown(9)).toBe("0:09");
    expect(formatCountdown(277)).toBe("4:37");
    expect(formatCountdown(3600)).toBe("1:00:00");
    expect(formatCountdown(3725)).toBe("1:02:05");
  });

  it("never goes negative", () => {
    expect(formatCountdown(-30)).toBe("0:00");
  });
});
