import type { NationPersonality } from "@openfront/engine-api/game/GameUpdates";
import { simpleHash } from "./Util";

export type { NationPersonality };

export const NATION_PERSONALITIES: readonly NationPersonality[] = [
  "expansionist",
  "merchant",
  "isolationist",
  "vengeful",
];

/**
 * Deterministic nation personality (strong diplomacy, fatia 3),
 * derived from the nation's name and id. The id carries the game's
 * nation seed, so the same nation name can behave differently in
 * another game, but it never changes mid-game and never depends on
 * call order or RNG state. Public information: the diplomacy panel
 * may show it.
 */
export function personalityFor(name: string, id: string): NationPersonality {
  // simpleHash's low bits are poorly distributed for similar names
  // (nation-0, nation-1, ...), so mix before taking the remainder.
  let h = simpleHash(`${name}:${id}`);
  h ^= h >>> 16;
  h = Math.imul(h, 0x45d9f3b);
  h ^= h >>> 16;
  return NATION_PERSONALITIES[(h >>> 0) % 4];
}
