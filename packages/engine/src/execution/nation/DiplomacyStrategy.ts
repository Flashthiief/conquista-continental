import { PlayerType, UnitType } from "@openfront/engine-api/game/GameTypes";
import type { NationPersonality } from "@openfront/engine-api/game/GameUpdates";
import { personalityFor } from "@openfront/engine-lib/Personality";
import {
  chainJoiners,
  chainStrength,
  LOW_REPUTATION_THRESHOLD,
} from "../../game/DiplomacyRules";
import type { Game, Player } from "../../game/Game";

export type { NationPersonality };
export { personalityFor };

/**
 * Strategic diplomacy layer (strong diplomacy, fatia 3): personality,
 * reputation pricing, betrayal memory and the anti-leader coalition
 * bias, shared by the nation behaviors. This sits ON TOP of the
 * inherited tactical brain (expand/attack/build/naval/nuke) — it only
 * biases diplomatic decisions and target preference, from public state
 * only (territory, troops, reputation, treaties, relations, trade).
 * No resource cheats, no hidden information, fully deterministic:
 * the same public state always yields the same scores.
 */

/** Personality of a player; null for humans/tribes (they choose freely). */
export function personalityOf(player: Player): NationPersonality | null {
  if (player.type() !== PlayerType.Nation) return null;
  return personalityFor(player.name(), player.id());
}

/**
 * How a personality shifts the diplomatic score thresholds. Scores in
 * NationDiplomacyBehavior are small integers; a trait of ±1/±2 is a
 * real nudge, not a script.
 *
 * - expansionist: hungrier for war, colder to treaties/peace, allies
 *   only when useful.
 * - merchant: loves treaties and peace (trade needs calm borders),
 *   allies readily, reluctant to declare war on a trading partner.
 * - isolationist: wants to be left alone — treaties and peace yes,
 *   alliances and offensive war no.
 * - vengeful: remembers betrayal longest (see betrayalMemoryScore),
 *   warms to war against whoever wronged it, slow to forgive in peace.
 */
export interface PersonalityTraits {
  /** Added to alliance interest. */
  alliance: number;
  /** Added to war interest (declaring / preferring a target). */
  war: number;
  /** Added to peace interest. */
  peace: number;
  /** Added to treaty interest. */
  treaty: number;
  /** Multiplier on betrayal-memory scores against the betrayer. */
  grudge: number;
}

export const PERSONALITY_TRAITS: Record<NationPersonality, PersonalityTraits> =
  {
    expansionist: { alliance: -1, war: 2, peace: -1, treaty: -2, grudge: 1 },
    merchant: { alliance: 1, war: -2, peace: 1, treaty: 2, grudge: 1 },
    isolationist: { alliance: -2, war: -2, peace: 2, treaty: 1, grudge: 1 },
    vengeful: { alliance: 0, war: 1, peace: -1, treaty: 0, grudge: 2 },
  };

export function traitsOf(player: Player): PersonalityTraits {
  const personality = personalityOf(player);
  // Humans/tribes have no personality; neutral traits keep callers simple.
  return personality === null
    ? { alliance: 0, war: 0, peace: 0, treaty: 0, grudge: 1 }
    : PERSONALITY_TRAITS[personality];
}

/**
 * Trust score from living reputation (slice C, item 6), for
 * allying / signing treaties / accepting peace with `other`:
 * a clean record (>= 90) is worth +2, a mostly clean one
 * (>= 75) +1, a stained one (< 75) -1, a repeat aggressor
 * (< 60) -2, and a known aggressor/traitor (< 50) a hard -4
 * (alliance with them is refused outright in
 * NationAllianceBehavior). Banked trust credit — treaties /
 * alliances kept to expiry, agreed peace — adds +1 once it
 * reaches 4, so a demonstrably diplomatic player is trusted
 * more than a merely untested clean record.
 */
export function reputationTrustScore(other: Player): number {
  const reputation = other.reputation();
  let score: number;
  if (reputation >= 90) score = 2;
  else if (reputation >= 75) score = 1;
  else if (reputation < LOW_REPUTATION_THRESHOLD) score = -4;
  else if (reputation < 60) score = -2;
  else score = -1;
  if (other.reputationCredit() >= 4) score += 1;
  return score;
}

/**
 * How much heavier a neighbor's troops weigh as a threat when
 * deciding how many troops to keep home (armed posture toward a
 * known aggressor, item 6): reputation < 50 counts 1.5x,
 * < 75 counts 1.25x, a clean record counts as-is.
 */
export function reputationThreatMultiplier(other: Player): number {
  const reputation = other.reputation();
  if (reputation < LOW_REPUTATION_THRESHOLD) return 1.5;
  if (reputation < 75) return 1.25;
  return 1;
}

/**
 * Memory of betrayal against me: each time `other` broke an alliance
 * or treaty against this nation counts, scaled by the grudge trait
 * (vengeful nations count it double). Capped so one ancient betrayal
 * cannot dominate forever.
 */
export function betrayalMemoryScore(
  game: Game,
  me: Player,
  other: Player,
): number {
  const betrayals = game.betrayalsAgainst(me, other);
  if (betrayals === 0) return 0;
  return Math.min(4, betrayals * 2 * traitsOf(me).grudge);
}

/**
 * The runaway leader for coalition purposes (fatia 3): the biggest
 * real player (human/nation) holding at least LEADER_MIN_SHARE of all
 * owned real-player land AND at least LEADER_LEAD_FACTOR times the
 * runner-up's territory. Deliberately simpler and earlier than the
 * inherited findRunawayLeader (which gates nukes/crown attacks by
 * difficulty): this one only biases diplomacy, so it can trigger as
 * soon as somebody clearly runs away with the map. Null when nobody
 * has broken away.
 */
export const LEADER_MIN_SHARE = 0.25;
export const LEADER_LEAD_FACTOR = 1.8;

// Memoised per (tick, territoryVersion): every nation asks on its
// attack tick, and territory is the only input that moves.
const leaderCache = new WeakMap<
  Game,
  { tick: number; version: number; leader: Player | null }
>();

export function coalitionLeader(game: Game): Player | null {
  const tick = game.ticks();
  const version = game.territoryVersion();
  const cached = leaderCache.get(game);
  if (
    cached !== undefined &&
    cached.tick === tick &&
    cached.version === version
  ) {
    return cached.leader;
  }
  const leader = computeCoalitionLeader(game);
  leaderCache.set(game, { tick, version, leader });
  return leader;
}

function computeCoalitionLeader(game: Game): Player | null {
  let leader: Player | null = null;
  let runnerUpTiles = 0;
  let totalTiles = 0;
  for (const p of game.players()) {
    if (
      (p.type() !== PlayerType.Human && p.type() !== PlayerType.Nation) ||
      !p.isAlive() ||
      p.numTilesOwned() === 0
    ) {
      continue;
    }
    const tiles = p.numTilesOwned();
    totalTiles += tiles;
    if (leader === null || tiles > leader.numTilesOwned()) {
      runnerUpTiles = leader === null ? runnerUpTiles : leader.numTilesOwned();
      leader = p;
    } else if (tiles > runnerUpTiles) {
      runnerUpTiles = tiles;
    }
  }
  if (leader === null || totalTiles === 0) return null;
  const leaderTiles = leader.numTilesOwned();
  if (leaderTiles / totalTiles < LEADER_MIN_SHARE) return null;
  if (leaderTiles < runnerUpTiles * LEADER_LEAD_FACTOR) return null;
  return leader;
}

/**
 * Anti-leader coalition bias for a diplomatic decision about `other`,
 * from `me`'s point of view. Positive = warmer toward `other`
 * (ally/treaty/peace), negative = colder / more warlike. Zero when
 * there is no runaway leader or I am the leader.
 *
 * - Toward the leader: -3 (don't feed the runaway; war against them
 *   is correspondingly more attractive — see warTargetScore).
 * - Toward a fellow non-leader: +2 (coalition partners should ally
 *   and sign treaties with each other instead of fighting).
 */
export function coalitionBias(game: Game, me: Player, other: Player): number {
  const leader = coalitionLeader(game);
  if (leader === null || leader === me) return 0;
  return other === leader ? -3 : 2;
}

/**
 * War-target preference score (higher = more attractive to declare on /
 * prefer over other bordering enemies). Public state only:
 * - personality war trait;
 * - living reputation: the map punishes aggressors first
 *   (+4 under 35, +3 under 50, +2 under 65, +1 under 80) —
 *   declaring on a known aggressor (< 50) is also free of the
 *   deliberate-war reputation cost — while a clean diplomatic
 *   record (>= 90) is a less attractive target (-1);
 * - betrayal memory against me (vengeful counts double);
 * - exposed for betrayal: +4 — they just broke an alliance/treaty,
 *   so for the exposure window anyone may attack them with no
 *   warning and no reputation cost (2026-12-29). The map punishes
 *   the traitor together; this is the coalition incentive.
 * - the runaway leader: +3, the coalition wants them stopped;
 * - a fellow non-leader while a leader runs away: -2 (don't fight
 *   coalition partners);
 * - a trading partner: -2 for merchants, -1 for everyone else
 *   (war cuts the trade income both sides were earning);
 * - a treaty partner is never a target here (-99): breaking a treaty
 *   is a deliberate, expensive act, not a targeting preference;
 * - an allied bloc is dangerous (2026-12-29): declaring on a nation
 *   pulls its bot allies into the war automatically — but only
 *   those strong enough to fight (slice C, item 5: the same
 *   chainJoiners gate the engine applies, so a 1%-troops ally
 *   that would stay out costs nothing) — so each bot ally that
 *   would actually join costs -2 (cap -6) and each human ally -1
 *   (they decide for themselves, so the risk is only probable).
 *   Allies already at war with me, allied to me, or bound to me by
 *   treaty do not join and do not count.
 */
export function warTargetScore(game: Game, me: Player, other: Player): number {
  if (game.treatyState(me, other) !== null) return -99;
  let score = traitsOf(me).war;
  const reputation = other.reputation();
  if (reputation < 35) score += 4;
  else if (reputation < LOW_REPUTATION_THRESHOLD) score += 3;
  else if (reputation < 65) score += 2;
  else if (reputation < 80) score += 1;
  else if (reputation >= 90) score -= 1;
  score += betrayalMemoryScore(game, me, other);
  if (game.isBetrayalExposed(other)) score += 4;
  const leader = coalitionLeader(game);
  if (leader !== null && leader !== me) {
    score += other === leader ? 3 : -2;
  }
  if (isTradingPartner(me, other)) {
    score += personalityOf(me) === "merchant" ? -2 : -1;
  }
  let blocCost = 0;
  const strengthOf = (player: Player): number =>
    chainStrength(
      player.troops(),
      game
        .warsOf(player)
        .filter(({ other: foe, war }) => war.active && foe !== me).length,
    );
  const botCandidates: { ally: Player; strength: number }[] = [];
  for (const ally of other.allies()) {
    if (ally === me || !ally.isAlive()) continue;
    if (ally.isAlliedWith(me) || ally.isOnSameTeam(me)) continue;
    if (game.warState(me, ally) !== null) continue;
    if (game.treatyState(me, ally) !== null) continue;
    if (ally.type() === PlayerType.Nation) {
      botCandidates.push({ ally, strength: strengthOf(ally) });
    } else {
      blocCost += 1;
    }
  }
  const joiners = chainJoiners(
    strengthOf(me),
    strengthOf(other),
    botCandidates,
  );
  blocCost += 2 * joiners.size;
  score -= Math.min(6, blocCost);
  return score;
}

/**
 * Public proxy for "we actually trade": both sides run a port and
 * neither embargoes the other. (canTrade alone is true for almost
 * everyone, so it says nothing about an existing trade relationship.)
 */
export function isTradingPartner(me: Player, other: Player): boolean {
  return (
    me.canTrade(other) &&
    me.unitCount(UnitType.Port) > 0 &&
    other.unitCount(UnitType.Port) > 0
  );
}

/**
 * Alliance interest score (higher = warmer). Used as a gate/bias on
 * top of the inherited alliance brain, not a replacement for it:
 * personality + reputation trust - betrayal memory + coalition bias.
 * A score of -3 or worse means "do not ally" (known traitor, or the
 * runaway leader, or whoever betrayed me before).
 */
export function allianceInterestScore(
  game: Game,
  me: Player,
  other: Player,
): number {
  return (
    traitsOf(me).alliance +
    reputationTrustScore(other) -
    betrayalMemoryScore(game, me, other) +
    coalitionBias(game, me, other) +
    // The other side's general (fatia 4): a diplomat with mediator /
    // embassy talents is warmer to ally with; a commander is colder.
    other.generalEffects().diplomacy
  );
}

/**
 * The other side of betrayal exposure, priced BEFORE betraying
 * (2026-12-29, "deixa isso explicado para os bots tambem"):
 * breaking an alliance/treaty exposes the betrayer to immediate,
 * cost-free war from everyone for the exposure window, so a nation
 * only betrays when the map around it cannot punish it. Public
 * state only: the troops of nearby real players who are neither
 * allies nor teammates (the victim included — they retaliate with
 * no warning too), against my own troops.
 *
 * Returns the threat ratio; betrayalExposureLimit(personality)
 * is how much punishment risk each personality accepts. Betraying
 * an already-exposed traitor is exempt at the call site: breaking
 * with a traitor records no betrayal and opens no exposure.
 */
export function betrayalExposureRisk(game: Game, me: Player): number {
  let threat = 0;
  for (const other of me.nearby()) {
    if (!other.isPlayer()) continue;
    if (
      other.type() !== PlayerType.Human &&
      other.type() !== PlayerType.Nation
    ) {
      continue;
    }
    if (!other.isAlive() || other === me) continue;
    if (me.isAlliedWith(other) || me.isOnSameTeam(other)) continue;
    if (game.treatyState(me, other) !== null) continue;
    threat += other.troops();
  }
  return threat / Math.max(1, me.troops());
}

/**
 * How much surrounding punishment a personality accepts before
 * betraying: expansionists gamble, merchants/isolationists only
 * betray when almost nobody can answer, vengeful nations accept
 * more when the target wronged them first.
 */
export function betrayalExposureLimit(me: Player, wrongedMe: boolean): number {
  switch (personalityOf(me)) {
    case "expansionist":
      return 1.5;
    case "vengeful":
      return wrongedMe ? 1.2 : 0.9;
    case "merchant":
    case "isolationist":
      return 0.6;
    default:
      return 1;
  }
}
