import type {
  GeneralClass,
  GeneralTalent,
  NationPersonality,
} from "@openfront/engine-api/game/GameUpdates";

export type { GeneralClass, GeneralTalent };

/**
 * The general (fatia 4): class / level / XP / talents for real players
 * (humans and nation AIs; tribes have none), in the sober AtWar style —
 * a small bonus with a light drawback, never a portrait or rarity.
 *
 * This module is the single source of the constants: classes, talents,
 * the XP curve, per-source XP caps and effect aggregation. The engine
 * (PlayerImpl) owns the mutable state and awards XP from real actions;
 * the client card only renders what the PlayerUpdate carries plus the
 * definitions here for labels/offers. Everything is deterministic: the
 * same actions always produce the same general.
 *
 * Modes: the general follows strong diplomacy by default (Config
 * .generalEnabled), so Conquista has it and Batalha Rápida — classic
 * rules, 10-20 min — does not. A lobby can override with `general`.
 */

export const GENERAL_CLASSES: readonly GeneralClass[] = [
  "diplomat",
  "strategist",
  "commander",
  "administrator",
];

export type GeneralBranch = "diplomacy" | "economy" | "military";

/**
 * Aggregated general effects. Percent fields are percentage points
 * (e.g. tradePercent 5 = +5% trade-ship gold for that recipient);
 * `diplomacy` is score points added to how warmly nation AIs evaluate
 * this player for alliances/treaties/peace; `treatyDurationBonusSeconds`
 * extends non-aggression treaties this player signs.
 */
export interface GeneralEffects {
  diplomacy: number;
  tradePercent: number;
  workerGoldPercent: number;
  troopGrowthPercent: number;
  attackPercent: number;
  defensePercent: number;
  treatyDurationBonusSeconds: number;
}

export const NO_GENERAL_EFFECTS: GeneralEffects = {
  diplomacy: 0,
  tradePercent: 0,
  workerGoldPercent: 0,
  troopGrowthPercent: 0,
  attackPercent: 0,
  defensePercent: 0,
  treatyDurationBonusSeconds: 0,
};

/** Hard caps so class + stacked talents can never break balance. */
export const GENERAL_EFFECT_CAPS: Record<
  keyof GeneralEffects,
  { min: number; max: number }
> = {
  diplomacy: { min: -2, max: 5 },
  tradePercent: { min: -5, max: 15 },
  workerGoldPercent: { min: 0, max: 16 },
  troopGrowthPercent: { min: 0, max: 9 },
  attackPercent: { min: -5, max: 10 },
  defensePercent: { min: -5, max: 12 },
  treatyDurationBonusSeconds: { min: 0, max: 120 },
};

export interface GeneralClassDef {
  branch: GeneralBranch;
  effects: Partial<GeneralEffects>;
}

/**
 * Classes (bonus + drawback, AtWar style):
 * - diplomat: +2 diplomacy score, -2% attack.
 * - strategist: +3% attack, -3% trade income.
 * - commander: +4% defense, -1 diplomacy score.
 * - administrator: +5% trade income, -2% defense.
 */
export const GENERAL_CLASS_DEFS: Record<GeneralClass, GeneralClassDef> = {
  diplomat: {
    branch: "diplomacy",
    effects: { diplomacy: 2, attackPercent: -2 },
  },
  strategist: {
    branch: "military",
    effects: { attackPercent: 3, tradePercent: -3 },
  },
  commander: {
    branch: "military",
    effects: { defensePercent: 4, diplomacy: -1 },
  },
  administrator: {
    branch: "economy",
    effects: { tradePercent: 5, defensePercent: -2 },
  },
};

/** Nation AIs derive their class from their personality (fatia 3). */
export function generalClassForPersonality(
  personality: NationPersonality,
): GeneralClass {
  switch (personality) {
    case "expansionist":
      return "strategist";
    case "merchant":
      return "administrator";
    case "isolationist":
      return "diplomat";
    case "vengeful":
      return "commander";
  }
}

export interface GeneralTalentDef {
  branch: GeneralBranch;
  /** Effect per rank (picking again stacks, up to the caps). */
  effects: Partial<GeneralEffects>;
}

/**
 * Talents, three per branch. One pick per level, offered one per
 * branch (see talentOffersForLevel); repeats raise the rank.
 * - mediator: +1 diplomacy score.
 * - firm_word: treaties you sign last 60s longer per rank.
 * - embassy_network: +1 diplomacy score, +2% trade income.
 * - trade_routes: +4% trade income.
 * - treasury: +8% worker gold.
 * - logistics: +3% troop growth.
 * - border_guard: +3% defense.
 * - offensive_doctrine: +3% attack.
 * - mobilization: +1% attack, +2% defense.
 */
export const GENERAL_TALENT_DEFS: Record<GeneralTalent, GeneralTalentDef> = {
  mediator: { branch: "diplomacy", effects: { diplomacy: 1 } },
  firm_word: {
    branch: "diplomacy",
    effects: { treatyDurationBonusSeconds: 60 },
  },
  embassy_network: {
    branch: "diplomacy",
    effects: { diplomacy: 1, tradePercent: 2 },
  },
  trade_routes: { branch: "economy", effects: { tradePercent: 4 } },
  treasury: { branch: "economy", effects: { workerGoldPercent: 8 } },
  logistics: { branch: "economy", effects: { troopGrowthPercent: 3 } },
  border_guard: { branch: "military", effects: { defensePercent: 3 } },
  offensive_doctrine: { branch: "military", effects: { attackPercent: 3 } },
  mobilization: {
    branch: "military",
    effects: { attackPercent: 1, defensePercent: 2 },
  },
};

export const GENERAL_TALENTS_BY_BRANCH: Record<
  GeneralBranch,
  readonly GeneralTalent[]
> = {
  diplomacy: ["mediator", "firm_word", "embassy_network"],
  economy: ["trade_routes", "treasury", "logistics"],
  military: ["border_guard", "offensive_doctrine", "mobilization"],
};

/**
 * The three talents offered for the pick earned at `level` (2-10):
 * one per branch, rotating through each branch's list so consecutive
 * levels offer different builds. Deterministic in the level alone.
 */
export function talentOffersForLevel(level: number): GeneralTalent[] {
  const idx = Math.max(0, level - 2) % 3;
  return [
    GENERAL_TALENTS_BY_BRANCH.diplomacy[idx],
    GENERAL_TALENTS_BY_BRANCH.economy[idx],
    GENERAL_TALENTS_BY_BRANCH.military[idx],
  ];
}

/** Cumulative XP needed to BE each level; index 0 = level 1. */
export const GENERAL_XP_THRESHOLDS: readonly number[] = [
  0, 100, 250, 450, 700, 1000, 1350, 1750, 2200, 2700,
];
export const GENERAL_MAX_LEVEL = GENERAL_XP_THRESHOLDS.length;

export function generalLevelForXp(xp: number): number {
  let level = 1;
  for (let i = 1; i < GENERAL_XP_THRESHOLDS.length; i++) {
    if (xp >= GENERAL_XP_THRESHOLDS[i]) level = i + 1;
    else break;
  }
  return level;
}

/**
 * XP sources. Each has a lifetime cap so no single loop can max the
 * general: expansion alone stops at 600 (level 4), and reaching the
 * top levels needs a mix of building, trade, diplomacy and war.
 */
export type GeneralXpSource =
  | "expansion"
  | "construction"
  | "trade"
  | "diplomacy"
  | "war";

export const GENERAL_XP_SOURCE_CAPS: Record<GeneralXpSource, number> = {
  expansion: 600,
  construction: 300,
  trade: 300,
  diplomacy: 400,
  war: 600,
};

/** XP award sizes (engine call sites reference these, never literals). */
export const GENERAL_XP_AWARDS = {
  /** 1 XP per this many tiles conquered after the spawn phase. */
  tilesPerExpansionXp: 500,
  structureBuilt: 5,
  structureUpgraded: 3,
  /** Per trade-ship arrival, to each port owner. */
  tradeShipArrival: 1,
  /** Treaty kept to its natural expiry, to both sides. */
  treatyKept: 25,
  /** Alliance kept to its natural expiry, to both sides. */
  allianceKept: 30,
  /** Peace accepted after an active war, to both sides. */
  peaceMade: 20,
  /** Ultimatum settled by payment (war avoided), to both sides. */
  ultimatumSettled: 15,
  /** Eliminating a real player (human/nation). */
  playerEliminated: 100,
  /** Eliminating a tribe. */
  tribeEliminated: 10,
} as const;

/** Sum class + talent ranks into capped effects. */
export function generalEffects(
  generalClass: GeneralClass | null,
  talents: readonly GeneralTalent[],
): GeneralEffects {
  const out: GeneralEffects = { ...NO_GENERAL_EFFECTS };
  const add = (effects: Partial<GeneralEffects>) => {
    for (const key of Object.keys(effects) as (keyof GeneralEffects)[]) {
      out[key] += effects[key] ?? 0;
    }
  };
  if (generalClass !== null) add(GENERAL_CLASS_DEFS[generalClass].effects);
  for (const talent of talents) add(GENERAL_TALENT_DEFS[talent].effects);
  for (const key of Object.keys(out) as (keyof GeneralEffects)[]) {
    const cap = GENERAL_EFFECT_CAPS[key];
    out[key] = Math.min(cap.max, Math.max(cap.min, out[key]));
  }
  return out;
}

/**
 * Which offered talent a nation AI picks, by personality: merchants
 * and isolationists lean economy/diplomacy, expansionists and the
 * vengeful lean military; the class branch breaks toward its own.
 * Deterministic in (personality, class, offers, owned, seed).
 */
export function botTalentChoice(
  personality: NationPersonality,
  generalClass: GeneralClass | null,
  offers: readonly GeneralTalent[],
  owned: readonly GeneralTalent[] = [],
  seed = "",
): GeneralTalent {
  const branchScore: Record<GeneralBranch, number> = {
    diplomacy: 0,
    economy: 0,
    military: 0,
  };
  switch (personality) {
    case "expansionist":
      branchScore.military += 2;
      break;
    case "merchant":
      branchScore.economy += 2;
      branchScore.diplomacy += 1;
      break;
    case "isolationist":
      branchScore.diplomacy += 2;
      branchScore.economy += 1;
      break;
    case "vengeful":
      branchScore.military += 2;
      branchScore.diplomacy -= 1;
      break;
  }
  if (generalClass !== null) {
    branchScore[GENERAL_CLASS_DEFS[generalClass].branch] += 1;
  }
  // Variety within the lean: each pick already taken in a branch
  // dulls it a little, and a deterministic per-nation jitter breaks
  // ties differently, so two strategists do not build identically.
  const ownedInBranch: Record<GeneralBranch, number> = {
    diplomacy: 0,
    economy: 0,
    military: 0,
  };
  for (const talent of owned) {
    ownedInBranch[GENERAL_TALENT_DEFS[talent].branch]++;
  }
  let best = offers[0];
  let bestScore = -Infinity;
  for (const talent of offers) {
    const branch = GENERAL_TALENT_DEFS[talent].branch;
    let h = 0;
    const key = `${seed}:${talent}`;
    for (let i = 0; i < key.length; i++) {
      h = (Math.imul(h, 31) + key.charCodeAt(i)) | 0;
    }
    const jitter = ((h >>> 0) % 5) * 0.5;
    const score = branchScore[branch] - 0.7 * ownedInBranch[branch] + jitter;
    if (score > bestScore) {
      best = talent;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Auto-pick (Matheus 2026-12-29): a human who does not click a
 * class/talent gets one chosen by the game after this long,
 * matching how they have actually been playing. Clicking first
 * always wins; the deadline is per pending choice.
 */
export const GENERAL_AUTO_PICK_TICKS = 600; // 60s at 10 ticks/s

/** Behaviour signals read from real actions (XP by source). */
export interface GeneralBehavior {
  expansion: number;
  war: number;
  trade: number;
  construction: number;
  diplomacy: number;
  /** Live alliances + treaties right now (diplomatic posture). */
  diplomaticBonds?: number;
}

/**
 * Which branch the player's behaviour leans to: expansionist
 * (territory/war XP) -> military, economic (trade/construction
 * XP) -> economy, diplomatic (diplomacy XP, live bonds, or simply
 * quiet — no strong signal yet) -> diplomacy.
 */
export function generalBranchForBehavior(
  behavior: GeneralBehavior,
): GeneralBranch {
  const military = behavior.expansion + behavior.war;
  const economy = behavior.trade + behavior.construction;
  const diplomacy = behavior.diplomacy + 20 * (behavior.diplomaticBonds ?? 0);
  if (military === 0 && economy === 0 && diplomacy === 0) {
    return "diplomacy"; // Quiet player: diplomacy by default.
  }
  if (military >= economy && military >= diplomacy) return "military";
  if (economy >= diplomacy) return "economy";
  return "diplomacy";
}

/** Auto-picked class for a behaviour branch. */
export function generalClassForBehavior(
  behavior: GeneralBehavior,
): GeneralClass {
  switch (generalBranchForBehavior(behavior)) {
    case "military":
      return "strategist";
    case "economy":
      return "administrator";
    case "diplomacy":
      return "diplomat";
  }
}

/** Auto-picked talent: the offered one in the behaviour branch. */
export function generalTalentForBehavior(
  behavior: GeneralBehavior,
  offers: readonly GeneralTalent[],
): GeneralTalent {
  const branch = generalBranchForBehavior(behavior);
  return (
    offers.find((talent) => GENERAL_TALENT_DEFS[talent].branch === branch) ??
    offers[0]
  );
}
