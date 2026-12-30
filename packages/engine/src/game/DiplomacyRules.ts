/**
 * Shared strong-diplomacy constants and the alliance-chain
 * strength gate (slice C, items 5-6), used by both the engine
 * (GameImpl.chainAllyWars) and the nation AI's pricing of an
 * allied bloc (DiplomacyStrategy.warTargetScore), so the AI
 * prices exactly the chain the engine will actually trigger.
 */

/** Reputation cost of a deliberate, unprovoked war declaration. */
export const OFFENSIVE_WAR_REPUTATION_COST = 5;
/** Trust credit for ending an active war by agreed peace (both). */
export const PEACE_REPUTATION_CREDIT = 4;
/** Trust credit for holding a treaty to natural expiry (both). */
export const TREATY_KEPT_REPUTATION_CREDIT = 5;
/** Trust credit for holding an alliance to natural expiry (both). */
export const ALLIANCE_KEPT_REPUTATION_CREDIT = 5;
/**
 * Below this reputation a player is a known aggressor/traitor:
 * bots refuse alliances with them outright, declaring war on
 * them costs no reputation, and bordering nations may declare
 * on them on their own initiative.
 */
export const LOW_REPUTATION_THRESHOLD = 50;

/**
 * Chain-war strength gate (item 5): a bot ally of the victim
 * only auto-declares on the aggressor if it is strong enough to
 * fight — no suicide declarations. Human allies are never gated
 * here; they are only notified and decide for themselves.
 *
 * Strength is effective troops: current troops discounted by
 * other active wars already being fought (each extra front
 * halves-ish the force that can actually be brought to bear):
 *
 *   strength = troops / (1 + 0.5 * otherActiveWars)
 *
 * A candidate joins when BOTH:
 * - it fields at least CHAIN_MIN_ALLY_SHARE (10%) of the
 *   aggressor's strength on its own — a 1%-troops ally never
 *   joins, however strong the rest of the bloc is; and
 * - either it fields at least CHAIN_SOLO_SHARE (25%) alone, or
 *   the whole defending bloc (victim + every candidate passing
 *   the 10% floor) at least matches the aggressor, so a modest
 *   ally joining a coalition that can actually win is not
 *   suicide either.
 */
export const CHAIN_MIN_ALLY_SHARE = 0.1;
export const CHAIN_SOLO_SHARE = 0.25;

export function chainStrength(troops: number, otherActiveWars: number): number {
  return troops / (1 + 0.5 * Math.max(0, otherActiveWars));
}

export interface ChainCandidate<T> {
  ally: T;
  strength: number;
}

/** The subset of `candidates` strong enough to auto-join the war. */
export function chainJoiners<T>(
  aggressorStrength: number,
  victimStrength: number,
  candidates: readonly ChainCandidate<T>[],
): Set<T> {
  const joiners = new Set<T>();
  if (aggressorStrength <= 0) {
    for (const c of candidates) joiners.add(c.ally);
    return joiners;
  }
  const viable = candidates.filter(
    (c) => c.strength >= aggressorStrength * CHAIN_MIN_ALLY_SHARE,
  );
  const blocStrength =
    victimStrength + viable.reduce((sum, c) => sum + c.strength, 0);
  const blocCanFight = blocStrength >= aggressorStrength;
  for (const c of viable) {
    if (c.strength >= aggressorStrength * CHAIN_SOLO_SHARE || blocCanFight) {
      joiners.add(c.ally);
    }
  }
  return joiners;
}
