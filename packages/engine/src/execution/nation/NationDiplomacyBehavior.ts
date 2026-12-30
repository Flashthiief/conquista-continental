import { PlayerType, Relation } from "@openfront/engine-api/game/GameTypes";
import {
  readVersioned,
  snapshotType,
  Versioned,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { LOW_REPUTATION_THRESHOLD } from "../../game/DiplomacyRules";
import { Game, Player } from "../../game/Game";
import type {
  SnapshotReader,
  SnapshotWriter,
} from "../../snapshot/SnapshotContext";
import { AllianceRequestExecution } from "../alliance/AllianceRequestExecution";
import {
  allianceInterestScore,
  betrayalMemoryScore,
  coalitionBias,
  coalitionLeader,
  isTradingPartner,
  personalityOf,
  reputationTrustScore,
  traitsOf,
  warTargetScore,
} from "./DiplomacyStrategy";

/** Cooldowns between a nation's own diplomatic initiatives, per target. */
const PEACE_PROPOSAL_COOLDOWN_MS = 90_000;
const TREATY_PROPOSAL_COOLDOWN_MS = 120_000;
const ALLIANCE_PROPOSAL_COOLDOWN_MS = 120_000;
const WAR_DECLARATION_COOLDOWN_MS = 300_000;
const ULTIMATUM_COOLDOWN_MS = 300_000;
const EMBARGO_COOLDOWN_MS = 120_000;

/**
 * Strong-diplomacy decisions for nation AIs (fatias 2-3): answer and
 * initiate peace and non-aggression treaties, form anti-leader
 * coalition alliances, and occasionally declare war on a runaway
 * leader or a remembered betrayer. Everything is scored from public
 * state only — territory, troops, incoming pressure, war duration,
 * other wars, public reputation, betrayal memory, trade (ports),
 * relations, and the nation's deterministic personality. No hidden
 * information and no resource cheats: the same numbers the diplomacy
 * panel shows a human. The tactical brain (expand/attack/build) is
 * untouched; this layer only biases diplomatic choices.
 *
 * The only state is per-target initiative cooldowns (so a refused
 * offer is not re-sent every attack tick), snapshotted with the other
 * nation behaviors.
 */
export class NationDiplomacyBehavior {
  private cooldowns = new Map<string, number>();

  constructor(
    private game: Game,
    private player: Player,
  ) {}

  snapshot(w: SnapshotWriter): Versioned {
    return w.versioned(NationDiplomacyBehaviorSnapshot, {
      cooldowns: [...this.cooldowns.entries()],
    });
  }

  /** Fills a prototype-only shell; only assigns (see README). */
  restoreSnapshot(raw: unknown, r: SnapshotReader, player: Player): void {
    const s = readVersioned(NationDiplomacyBehaviorSnapshot, raw);
    this.game = r.game;
    this.player = player;
    this.cooldowns = new Map(s.cooldowns);
  }

  /** One diplomacy step, called on the nation's attack tick. */
  handleDiplomacy(): void {
    if (!this.game.config().strongDiplomacy()) return;
    if (!this.player.isAlive() || !this.player.hasSpawned()) return;
    this.player.autoPickGeneralTalents();
    this.handlePeaceProposals();
    this.handleTreatyProposals();
    this.handleUltimatums();
    this.maybeProposePeace();
    this.maybeProposeTreaty();
    this.maybeFormCoalitionAlliance();
    this.maybeEmbargo();
    this.maybeLiftEmbargo();
    this.maybeIssueUltimatum();
    this.maybeDeclareWar();
  }

  // --- Peace (fatia 2, extended in fatia 3) ---

  /** Answer every peace offer waiting on this nation. */
  handlePeaceProposals(): void {
    if (!this.game.config().strongDiplomacy()) return;
    for (const { proposer } of this.game.incomingPeaceProposals(this.player)) {
      if (this.wouldAcceptPeace(proposer)) {
        this.game.acceptPeace(this.player, proposer);
      } else {
        this.game.rejectPeace(this.player, proposer);
      }
    }
  }

  wouldAcceptPeace(proposer: Player): boolean {
    return this.peaceInterest(proposer) >= 1;
  }

  /**
   * Interest in peace with `proposer`: positive wants out of the war,
   * negative wants to keep fighting. Exported for tests/tuning.
   */
  peaceInterest(proposer: Player): number {
    const war = this.game.warState(this.player, proposer);
    if (war === null) return 0;
    let score = traitsOf(this.player).peace;

    // Relative strength: losing the material comparison wants peace,
    // winning it wants to press on. Territory and troops count alike.
    score += strengthScore(
      this.player.numTilesOwned(),
      proposer.numTilesOwned(),
    );
    score += strengthScore(this.player.troops(), proposer.troops());

    // Under direct pressure right now: their marching troops are a big
    // share of everything this nation has.
    const incoming = this.player
      .incomingAttacks()
      .filter((a) => a.attacker() === proposer && !a.retreating())
      .reduce((sum, a) => sum + a.troops(), 0);
    if (incoming > 0 && incoming >= this.player.troops() * 0.25) score += 2;

    // War fatigue: the longer it runs, the more peace is worth. A war
    // still in its warning window has cost nothing yet, but avoiding
    // it entirely is worth a little.
    const warTicks = this.game.ticks() - war.declaredAt;
    const msPerTick = this.game.config().msPerTick();
    if (!war.active) {
      score += 1;
    } else if (warTicks * msPerTick >= 15 * 60_000) {
      score += 2;
    } else if (warTicks * msPerTick >= 5 * 60_000) {
      score += 1;
    }

    // Fighting on several fronts: closing one is worth a lot.
    const otherWars = this.game
      .warsOf(this.player)
      .filter(({ other, war: w }) => other !== proposer && w.active).length;
    if (otherWars >= 2) score += 2;
    else if (otherWars === 1) score += 1;

    // Trust: peace with a word-keeper holds; peace with a traitor is
    // just time for them to reload. A proposer who betrayed ME before
    // is trusted even less (vengeful nations count it double).
    score += reputationTrustScore(proposer);
    score -= betrayalMemoryScore(this.game, this.player, proposer);
    // A diplomatic general's peace offer lands better (fatia 4).
    score += proposer.generalEffects().diplomacy;

    // Coalition: peace with a fellow non-leader frees both to face the
    // runaway leader; peace with the leader lets them keep running.
    score += coalitionBias(this.game, this.player, proposer);

    return score;
  }

  /**
   * Propose peace on our own initiative when losing or war-weary.
   * Threshold is higher than the accept threshold (>= 2 vs >= 1) so
   * two nations do not flip-flop offers, and a per-target cooldown
   * keeps a refused offer from being re-sent immediately.
   */
  maybeProposePeace(): void {
    if (!this.game.config().strongDiplomacy()) return;
    for (const { other, war } of this.game.warsOf(this.player)) {
      if (!war.active) continue;
      if (this.game.peaceProposal(this.player, other) !== null) continue;
      if (!this.cooldownReady("peace", other, PEACE_PROPOSAL_COOLDOWN_MS)) {
        continue;
      }
      if (this.peaceInterest(other) >= 2) {
        this.markCooldown("peace", other);
        this.game.proposePeace(this.player, other);
        return; // one initiative per diplomacy step
      }
    }
  }

  // --- Non-aggression treaties (fatia 3) ---

  /** Answer every treaty offer waiting on this nation. */
  handleTreatyProposals(): void {
    if (!this.game.config().strongDiplomacy()) return;
    for (const { proposer } of this.game.incomingTreatyProposals(this.player)) {
      if (this.wouldAcceptTreaty(proposer)) {
        this.game.acceptTreaty(this.player, proposer);
      } else {
        this.game.rejectTreaty(this.player, proposer);
      }
    }
  }

  wouldAcceptTreaty(proposer: Player): boolean {
    return this.treatyInterest(proposer) >= 2;
  }

  /**
   * Interest in a non-aggression treaty with `other`. A strong or
   * trading neighbor is worth locking down; a weak, distant, or
   * untrustworthy one is not — and nobody signs with the runaway
   * leader or with whoever betrayed them before.
   */
  treatyInterest(other: Player): number {
    let score = traitsOf(this.player).treaty;
    score += reputationTrustScore(other);
    score -= betrayalMemoryScore(this.game, this.player, other);
    score += coalitionBias(this.game, this.player, other);
    // A diplomatic general is easier to sign with (fatia 4).
    score += other.generalEffects().diplomacy;

    // A neighbor who could hurt us is exactly who a treaty is for.
    if (this.player.sharesBorderWith(other)) {
      score += 1;
      if (other.troops() >= this.player.troops() * 1.5) score += 2;
      else if (other.troops() >= this.player.troops()) score += 1;
      else if (this.player.troops() >= other.troops() * 3) score -= 1;
    } else if (!isTradingPartner(this.player, other)) {
      // Distant and not trading: a treaty buys nothing.
      score -= 1;
    }

    // Trade needs calm borders; war would cut both incomes.
    if (isTradingPartner(this.player, other)) score += 2;

    // Busy elsewhere (either side): securing this border is worth more.
    const myWars = this.game
      .warsOf(this.player)
      .filter(({ war }) => war.active).length;
    const theirWars = this.game
      .warsOf(other)
      .filter(({ war }) => war.active).length;
    if (myWars >= 1) score += 1;
    if (theirWars >= 1) score += 1;

    const relation = this.player.relation(other);
    if (relation === Relation.Friendly) score += 1;
    else if (relation === Relation.Hostile) score -= 2;
    else if (relation === Relation.Distrustful) score -= 1;

    return score;
  }

  /**
   * Propose a treaty (or a renewal near expiry) to the best nearby
   * candidate when the interest is clearly positive (>= 3, one notch
   * above the accept threshold). One proposal per step, per-target
   * cooldown after any proposal.
   */
  maybeProposeTreaty(): void {
    if (!this.game.config().strongDiplomacy()) return;
    let best: Player | null = null;
    let bestScore = 2; // propose only at >= 3
    for (const other of this.nearbyRealPlayers()) {
      if (this.player.isAlliedWith(other) || this.player.isOnSameTeam(other)) {
        continue;
      }
      if (this.game.warState(this.player, other) !== null) continue;
      if (this.game.treatyProposal(this.player, other) !== null) continue;
      const treaty = this.game.treatyState(this.player, other);
      if (treaty !== null) {
        // Renewal only in the last minute (the engine enforces this
        // too); a fresh treaty needs no offer.
        const renewWindow = Math.round(60_000 / this.game.config().msPerTick());
        if (treaty.expiresAt - this.game.ticks() > renewWindow) continue;
      }
      if (!this.cooldownReady("treaty", other, TREATY_PROPOSAL_COOLDOWN_MS)) {
        continue;
      }
      const score = this.treatyInterest(other);
      if (
        score > bestScore ||
        (score === bestScore &&
          best !== null &&
          other.smallID() < best.smallID())
      ) {
        best = other;
        bestScore = score;
      }
    }
    if (best !== null) {
      this.markCooldown("treaty", best);
      this.game.proposeTreaty(this.player, best);
    }
  }

  // --- Ultimatums (fechamento) ---

  /** Answer every ultimatum waiting on this nation. */
  handleUltimatums(): void {
    if (!this.game.config().strongDiplomacy()) return;
    for (const { issuer, ultimatum } of this.game.incomingUltimatums(
      this.player,
    )) {
      if (this.wouldAcceptUltimatum(issuer, ultimatum.demandGold)) {
        this.game.acceptUltimatum(this.player, issuer);
      } else {
        this.game.rejectUltimatum(this.player, issuer);
      }
    }
  }

  wouldAcceptUltimatum(issuer: Player, demandGold: bigint): boolean {
    return this.ultimatumAcceptScore(issuer, demandGold) >= 2;
  }

  /**
   * Interest in paying an ultimatum: paying buys gold-for-treaty
   * safety, refusing risks a war declared with a short warning.
   * Merchants/isolationists pay to be left alone; expansionist and
   * vengeful nations refuse on principle unless clearly outmatched.
   * Nobody pays a known traitor, a remembered betrayer, or the
   * runaway leader (feeding them gold is how they run further).
   */
  ultimatumAcceptScore(issuer: Player, demandGold: bigint): number {
    if (demandGold > this.player.gold()) return -99;
    const personality = personalityOf(this.player);
    let score =
      personality === "merchant" || personality === "isolationist"
        ? 2
        : personality === "expansionist" || personality === "vengeful"
          ? -2
          : 0;
    // Outmatched (troops and territory) pays; stronger refuses.
    score += strengthScore(this.player.troops(), issuer.troops());
    score += strengthScore(this.player.numTilesOwned(), issuer.numTilesOwned());
    // Affordability: a demand that empties the treasury hurts more
    // than the war it avoids; a small one is cheap insurance.
    if (demandGold * 2n > this.player.gold()) score -= 2;
    else if (demandGold * 10n <= this.player.gold()) score += 1;
    score += reputationTrustScore(issuer);
    score -= betrayalMemoryScore(this.game, this.player, issuer);
    score += coalitionBias(this.game, this.player, issuer);
    score += issuer.generalEffects().diplomacy;
    if (isTradingPartner(this.player, issuer)) score += 1;
    const myWars = this.game
      .warsOf(this.player)
      .filter(({ war }) => war.active).length;
    if (myWars >= 1) score += 2;
    const relation = this.player.relation(issuer);
    if (relation === Relation.Friendly) score += 1;
    else if (relation === Relation.Hostile) score -= 1;
    return score;
  }

  /**
   * Issue an ultimatum on our own initiative: only expansionist /
   * vengeful nations extort, only a bordering neighbor they clearly
   * outmatch, only when the indemnity is worth collecting and we
   * are not already busy on two fronts. Engine cooldown (5 min per
   * pair) plus a behavior cooldown keep it from becoming spam.
   */
  maybeIssueUltimatum(): void {
    if (!this.game.config().strongDiplomacy()) return;
    const personality = personalityOf(this.player);
    if (personality !== "expansionist" && personality !== "vengeful") return;
    const myWars = this.game
      .warsOf(this.player)
      .filter(({ war }) => war.active).length;
    if (myWars >= 2) return;
    for (const other of this.nearbyRealPlayers()) {
      if (this.player.isAlliedWith(other) || this.player.isOnSameTeam(other)) {
        continue;
      }
      if (!this.player.sharesBorderWith(other)) continue;
      if (this.game.warState(this.player, other) !== null) continue;
      if (this.game.treatyState(this.player, other) !== null) continue;
      if (this.game.ultimatumState(this.player, other) !== null) continue;
      if (this.game.isBirthShieldProtected(other)) continue;
      if (this.player.troops() < other.troops() * 1.8) continue;
      if (this.player.numTilesOwned() < other.numTilesOwned()) continue;
      if (this.game.ultimatumDemandGold(other) < 25_000n) continue;
      if (!this.cooldownReady("ultimatum", other, ULTIMATUM_COOLDOWN_MS)) {
        continue;
      }
      if (warTargetScore(this.game, this.player, other) < 1) continue;
      this.markCooldown("ultimatum", other);
      this.game.issueUltimatum(this.player, other);
      return; // one initiative per diplomacy step
    }
  }

  // --- Diplomatic embargoes (fechamento) ---

  /**
   * Interest in embargoing `other`: remembered betrayers and the
   * runaway leader get cut off, low reputation and hostility count,
   * a refused ultimatum (just cause) counts. Merchants are
   * reluctant — embargo costs the issuer trade too — and an embargo
   * with no ports on either side cuts nothing, so it never starts.
   */
  embargoInterest(other: Player): number {
    if (!isTradingPartner(this.player, other)) return -99;
    let score = 0;
    if (this.game.betrayalsAgainst(this.player, other) > 0) score += 4;
    const leader = coalitionLeader(this.game);
    if (leader !== null && leader === other) score += 4;
    if (other.reputation() < LOW_REPUTATION_THRESHOLD) score += 3;
    else if (other.reputation() < 75) score += 1;
    else if (other.reputation() >= 90) score -= 1;
    if (this.game.hasUltimatumJustCause(this.player, other)) score += 2;
    const relation = this.player.relation(other);
    if (relation === Relation.Hostile) score += 2;
    else if (relation === Relation.Distrustful) score += 1;
    else if (relation === Relation.Friendly) score -= 2;
    const personality = personalityOf(this.player);
    if (personality === "isolationist") score += 1;
    else if (personality === "merchant") score -= 1;
    // Cutting a trading partner costs us income too.
    score -= 1;
    return score;
  }

  /** Embargo the worst offender when the interest is clear (>= 3). */
  maybeEmbargo(): void {
    if (!this.game.config().strongDiplomacy()) return;
    let best: Player | null = null;
    let bestScore = 2; // embargo only at >= 3
    // Candidates: neighbors plus trading partners — an embargo is
    // about trade, and a betrayer/leader need not share a border.
    const candidates = new Map<number, Player>();
    for (const other of this.nearbyRealPlayers()) {
      candidates.set(other.smallID(), other);
    }
    for (const other of this.game.players()) {
      if (other === this.player) continue;
      if (isTradingPartner(this.player, other)) {
        candidates.set(other.smallID(), other);
      }
    }
    for (const other of [...candidates.values()].sort(
      (a, b) => a.smallID() - b.smallID(),
    )) {
      if (this.player.isAlliedWith(other) || this.player.isOnSameTeam(other)) {
        continue;
      }
      if (this.game.treatyState(this.player, other) !== null) continue;
      if (this.player.hasEmbargoAgainst(other)) continue;
      if (!this.cooldownReady("embargo", other, EMBARGO_COOLDOWN_MS)) {
        continue;
      }
      const score = this.embargoInterest(other);
      if (
        score > bestScore ||
        (score === bestScore &&
          best !== null &&
          other.smallID() < best.smallID())
      ) {
        best = other;
        bestScore = score;
      }
    }
    if (best !== null) {
      this.markCooldown("embargo", best);
      this.game.setDiplomaticEmbargo(this.player, best, true);
    }
  }

  /**
   * Lift our diplomatic embargoes when interest says so: the target
   * is no longer the leader, their reputation recovered, and trade
   * is worth resuming (merchants especially). Betrayers stay cut
   * off unless relations genuinely thawed to Friendly. Peace,
   * treaty and alliance lifts happen in the engine regardless.
   */
  maybeLiftEmbargo(): void {
    if (!this.game.config().strongDiplomacy()) return;
    const leader = coalitionLeader(this.game);
    for (const other of this.game.diplomaticEmbargoesOf(this.player)) {
      if (leader !== null && leader === other) continue;
      if (!this.cooldownReady("embargo", other, EMBARGO_COOLDOWN_MS)) {
        continue;
      }
      let score = 0;
      const personality = personalityOf(this.player);
      if (personality === "merchant") score += 2;
      else if (personality === "isolationist") score -= 1;
      const relation = this.player.relation(other);
      if (relation === Relation.Friendly) score += 2;
      else if (relation === Relation.Neutral) score += 1;
      else if (relation === Relation.Hostile) score -= 2;
      if (other.reputation() >= 80) score += 1;
      if (this.game.betrayalsAgainst(this.player, other) > 0) score -= 2;
      if (score >= 3) {
        this.markCooldown("embargo", other);
        this.game.setDiplomaticEmbargo(this.player, other, false);
      }
    }
  }

  // --- Coalition against the leader (fatia 3) ---

  /**
   * When somebody runs away with the map, offer alliances to fellow
   * non-leader neighbors instead of fighting them. The recipient's
   * own alliance brain (with the same coalition bias) decides.
   */
  maybeFormCoalitionAlliance(): void {
    if (!this.game.config().strongDiplomacy()) return;
    if (this.game.config().disableAlliances()) return;
    const leader = coalitionLeader(this.game);
    if (leader === null || leader === this.player) return;
    let best: Player | null = null;
    let bestScore = 1; // propose only at >= 2
    for (const other of this.nearbyRealPlayers()) {
      if (other === leader) continue;
      if (!this.player.canSendAllianceRequest(other)) continue;
      if (this.game.warState(this.player, other) !== null) continue;
      if (
        !this.cooldownReady("alliance", other, ALLIANCE_PROPOSAL_COOLDOWN_MS)
      ) {
        continue;
      }
      const score = allianceInterestScore(this.game, this.player, other);
      if (
        score > bestScore ||
        (score === bestScore &&
          best !== null &&
          other.smallID() < best.smallID())
      ) {
        best = other;
        bestScore = score;
      }
    }
    if (best !== null) {
      this.markCooldown("alliance", best);
      this.game.addExecution(
        new AllianceRequestExecution(this.player, best.id()),
      );
    }
  }

  /**
   * Declare war on our own initiative only in the cases the
   * strategic layer exists for: a bordering runaway leader we can
   * plausibly pressure, a bordering betrayer we remember, a
   * bordering known aggressor (living reputation < 50: repeated
   * deliberate wars / broken treaties — declaring on them costs
   * no reputation, and warTargetScore still gates by
   * personality, so merchants/isolationists stay out), or a
   * bordering traitor exposed for a fresh betrayal (anyone may
   * declare on them with no warning and no reputation cost, so
   * the coalition punishes together). Normal
   * expansion wars still start the inherited way (by attacking).
   * Never against a treaty partner: breaking a treaty is expensive
   * and stays a deliberate human-scale decision, not bot routine.
   */
  maybeDeclareWar(): void {
    if (!this.game.config().strongDiplomacy()) return;
    const leader = coalitionLeader(this.game);
    for (const other of this.nearbyRealPlayers()) {
      const isLeader = leader !== null && other === leader;
      const betrayedMe = this.game.betrayalsAgainst(this.player, other) > 0;
      const exposed = this.game.isBetrayalExposed(other);
      // A refused ultimatum is just cause: expansionist/vengeful
      // nations follow through while the reduced warning lasts.
      const justCause =
        this.game.hasUltimatumJustCause(this.player, other) &&
        (personalityOf(this.player) === "expansionist" ||
          personalityOf(this.player) === "vengeful");
      const knownAggressor = other.reputation() < LOW_REPUTATION_THRESHOLD;
      if (
        !isLeader &&
        !betrayedMe &&
        !justCause &&
        !exposed &&
        !knownAggressor
      ) {
        continue;
      }
      if (this.player.isAlliedWith(other) || this.player.isOnSameTeam(other)) {
        continue;
      }
      if (this.game.warState(this.player, other) !== null) continue;
      if (this.game.treatyState(this.player, other) !== null) continue;
      if (!this.player.sharesBorderWith(other)) continue;
      if (this.game.isBirthShieldProtected(other)) continue;
      // Don't declare a war we cannot pressure at all.
      // An exposed traitor can be pressured by a weaker nation too:
      // no warning window means the first strike lands, and other
      // nations are likely joining in during the same window.
      const minShare = isLeader || exposed ? 0.6 : 0.8;
      if (this.player.troops() < other.troops() * minShare) continue;
      if (!this.cooldownReady("war", other, WAR_DECLARATION_COOLDOWN_MS)) {
        continue;
      }
      // Exposed traitors bypass the score threshold: the window is
      // short, the strike is free, and joining the punishment is
      // the point — personality still shows in warTargetScore for
      // target preference, and the strength/border gates above
      // still apply.
      if (
        justCause ||
        exposed ||
        warTargetScore(this.game, this.player, other) >= 4
      ) {
        this.markCooldown("war", other);
        this.game.declareWar(this.player, other);
        return;
      }
    }
  }

  // --- Helpers ---

  private nearbyRealPlayers(): Player[] {
    const out: Player[] = [];
    for (const n of this.player.nearby()) {
      if (!n.isPlayer()) continue;
      if (n.type() !== PlayerType.Human && n.type() !== PlayerType.Nation) {
        continue;
      }
      if (!n.isAlive() || n.numTilesOwned() === 0) continue;
      out.push(n);
    }
    out.sort((a, b) => a.smallID() - b.smallID());
    return out;
  }

  private cooldownReady(
    kind: string,
    other: Player,
    cooldownMs: number,
  ): boolean {
    const last = this.cooldowns.get(`${kind}:${other.smallID()}`);
    if (last === undefined) return true;
    const cooldownTicks = Math.round(
      cooldownMs / this.game.config().msPerTick(),
    );
    return this.game.ticks() - last >= cooldownTicks;
  }

  private markCooldown(kind: string, other: Player): void {
    this.cooldowns.set(`${kind}:${other.smallID()}`, this.game.ticks());
  }
}

/** + when `theirs` dwarfs `mine` (losing), − when mine dwarfs theirs. */
function strengthScore(mine: number, theirs: number): number {
  if (theirs >= Math.max(1, mine) * 3) return 2;
  if (theirs >= Math.max(1, mine) * 1.5) return 1;
  if (mine >= Math.max(1, theirs) * 3) return -2;
  if (mine >= Math.max(1, theirs) * 1.5) return -1;
  return 0;
}

export const NationDiplomacyBehaviorSnapshot = snapshotType({
  name: "NationDiplomacyBehavior",
  version: 1,
  schema: z.object({
    cooldowns: z.array(z.tuple([z.string(), z.number().int()])),
  }),
});
