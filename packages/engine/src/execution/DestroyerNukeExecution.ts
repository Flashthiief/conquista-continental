import { TileRef } from "@openfront/engine-api/game/GameMap";
import {
  DESTROYER_NUKE_COOLDOWN_TICKS,
  DESTROYER_NUKE_COST,
  DESTROYER_NUKE_COST_MULTIPLIER,
  DESTROYER_NUKE_RANGE,
  destroyerNukeCooldownTicks,
  MessageType,
  PlayerType,
  UnitType,
} from "@openfront/engine-api/game/GameTypes";
import { GameUpdateType } from "@openfront/engine-api/game/GameUpdates";
import { wouldNukeBreakAlliance } from "@openfront/engine-lib/execution/NukeAlliance";
import {
  zInt,
  zPlayerRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";
import { NukeExecution } from "./NukeExecution";

// Re-exported for integration: the canonical constants live in
// engine-api GameTypes (shared with the client button) because
// Config.ts belonged to another front in the 29/12 round. Moving
// them into Config later only changes these imports.
//   range    200 tiles (carrier plane 180, SAM max 150, silo global)
//   cost     2x the silo atom bomb = 1.5M nominal
//   cooldown 60s at naval level 1, 50/40/30/20s at levels 2-5+
//   (home-port level; warshipState.nukeLaunchReadyTick)
export {
  destroyerNukeCooldownTicks,
  DESTROYER_NUKE_COOLDOWN_TICKS,
  DESTROYER_NUKE_COST,
  DESTROYER_NUKE_COST_MULTIPLIER,
  DESTROYER_NUKE_RANGE,
};

/**
 * Player order (rodada 29/12, Matheus): a destroyer launches an atom
 * bomb, but only within DESTROYER_NUKE_RANGE tiles of itself — a
 * silo launches globally, a destroyer must sail into the theatre.
 *
 * Init-only, like PlantMineExecution: every check runs here, in an
 * order that never punishes a refused click —
 *   1. unit/order sanity, range, cooldown, gold, allied/own target
 *      (refused outright: no surprise betrayal from a destroyer,
 *      and a blast that would break an alliance is refused too);
 *   2. the strong-diplomacy gate (birth shield blocks; in peace
 *      this declares war and the launch waits out the 60s warning —
 *      the player clicks again once the war is active);
 *   3. only then gold is charged, the per-destroyer cooldown is
 *      stamped into warshipState.nukeLaunchReadyTick, and a real
 *      UnitType.AtomBomb is put in flight from the destroyer's tile
 *      via NukeExecution, so SAM interception (and destroyer AA,
 *      per the parallel rule) treats it exactly like a silo bomb.
 *
 * The flight uses NukeExecution's freeLaunch path because the
 * normal path requires a loaded missile silo (canBuild/nukeSpawn)
 * and charges the silo price; gate, cost, cooldown and stats are
 * therefore handled here instead. freeLaunch skips the alliance
 * break, which is safe because allied targets/blasts are refused
 * above before launch.
 *
 * Bots do not use this yet (deliberate, 29/12): nation AI keeps its
 * silo nukes, and a mobile 200-range nuke in bot hands needs its
 * own balance pass. Hook for later: NationWarshipBehavior can
 * issue this same execution for a nation destroyer in range of a
 * wartime target when gold >= cost and the cooldown is ready —
 * every rule above already applies to bots unchanged.
 */
export class DestroyerNukeExecution implements Execution {
  constructor(
    private owner: Player,
    private unitId: number,
    private tile: TileRef,
  ) {}

  init(mg: Game, _ticks: number): void {
    const unit = mg.unit(this.unitId);
    if (
      unit === undefined ||
      unit.owner() !== this.owner ||
      !unit.isActive() ||
      unit.type() !== UnitType.Destroyer ||
      !mg.isValidRef(this.tile) ||
      mg.isImpassable(this.tile) ||
      mg.config().isUnitDisabled(UnitType.AtomBomb) ||
      mg.isSpawnImmunityActive()
    ) {
      console.warn(
        `DestroyerNukeExecution: invalid order unit=${this.unitId} tile=${this.tile}`,
      );
      return;
    }

    const range = DESTROYER_NUKE_RANGE;
    if (mg.euclideanDistSquared(unit.tile(), this.tile) > range * range) {
      this.refuse(mg, "events_display.destroyer_nuke_out_of_range", {
        range,
      });
      return;
    }

    const readyTick = unit.warshipState().nukeLaunchReadyTick ?? 0;
    if (mg.ticks() < readyTick) {
      this.refuse(mg, "events_display.destroyer_nuke_cooldown", {
        seconds: Math.ceil((readyTick - mg.ticks()) / 10),
      });
      return;
    }

    // 2x the silo atom bomb, derived from the unit cost so gold
    // multipliers and the infinite-gold cheat keep applying.
    const cost =
      mg.unitInfo(UnitType.AtomBomb).cost(mg, this.owner) *
      BigInt(DESTROYER_NUKE_COST_MULTIPLIER);
    if (this.owner.gold() < cost) {
      this.refuse(mg, "events_display.destroyer_nuke_not_enough_gold", {
        cost: Number(cost),
      });
      return;
    }

    const target = mg.owner(this.tile);
    if (target.isPlayer()) {
      if (target === this.owner || this.owner.isFriendly(target, true)) {
        this.refuse(mg, "events_display.destroyer_nuke_ally_target", {
          name: target.displayName(),
        });
        return;
      }
    }

    // A blast that would break an alliance (ally/teammate tiles over
    // the threshold or a friendly structure inside) is refused, not
    // launched as a betrayal — that path stays with silo nukes.
    const friendlyIds = new Set(
      mg
        .players()
        .filter((p) => p !== this.owner && this.owner.isFriendly(p, true))
        .map((p) => p.smallID()),
    );
    if (
      friendlyIds.size > 0 &&
      wouldNukeBreakAlliance({
        game: mg,
        targetTile: this.tile,
        magnitude: mg.config().nukeMagnitudes(UnitType.AtomBomb),
        allySmallIds: friendlyIds,
        threshold: mg.config().nukeAllianceBreakThreshold(UnitType.AtomBomb),
      })
    ) {
      this.refuse(mg, "events_display.destroyer_nuke_ally_in_blast", {});
      return;
    }

    // Strong diplomacy: shield blocks, peace declares war and waits
    // out the warning, treaty breaks and blocks. Only an active war
    // (or rules not applying: tribe/neutral/off) launches. Nothing
    // is charged for a blocked launch.
    if (target.isPlayer() && target !== this.owner) {
      const attempt = mg.attemptDiplomaticAttack(this.owner, target);
      if (attempt !== "allowed") {
        mg.addUpdate({
          type: GameUpdateType.NukeLaunchBlocked,
          playerID: this.owner.smallID(),
          tile: this.tile,
        });
        return;
      }
    }

    this.owner.removeGold(cost);
    unit.updateWarshipState({
      // Reload shrinks with naval level (= home-port level, kept in
      // sync by syncNavalLevel): 60/50/40/30/20s for levels 1-5+.
      nukeLaunchReadyTick:
        mg.ticks() +
        destroyerNukeCooldownTicks(unit.warshipState().navalLevel ?? 1),
      isInCombat: true,
    });
    if (target.isPlayer()) {
      target.updateRelation(this.owner, -100);
    }
    mg.stats().bombLaunch(this.owner, target, UnitType.AtomBomb);
    mg.addExecution(
      new NukeExecution(
        UnitType.AtomBomb,
        this.owner,
        this.tile,
        unit.tile(),
        -1,
        0,
        true,
        // freeLaunch: no silo, no second charge — see class doc.
        true,
        false,
      ),
    );
  }

  /** Refuse with a reason the player can read; never charges gold. */
  private refuse(
    mg: Game,
    messageKey: string,
    params: Record<string, string | number>,
  ): void {
    mg.addUpdate({
      type: GameUpdateType.NukeLaunchBlocked,
      playerID: this.owner.smallID(),
      tile: this.tile,
    });
    if (this.owner.type() === PlayerType.Human) {
      mg.displayMessage(
        messageKey,
        MessageType.ATTACK_BLOCKED,
        this.owner.id(),
        undefined,
        params,
        this.unitId,
      );
    }
  }

  tick(_ticks: number): void {}

  isActive(): boolean {
    return false;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return DestroyerNukeExecutionSnapshot.write({
      owner: w.player(this.owner),
      unitId: this.unitId,
      tile: this.tile,
    });
  }

  restoreSnapshot(s: DestroyerNukeState, r: SnapshotReader): void {
    this.owner = r.player(s.owner);
    this.unitId = s.unitId;
    this.tile = s.tile;
  }
}

const DestroyerNukeStateSchema = z.object({
  owner: zPlayerRef(),
  unitId: zInt(),
  tile: zTile(),
});
type DestroyerNukeState = z.infer<typeof DestroyerNukeStateSchema>;

export const DestroyerNukeExecutionSnapshot = execSnapshotType({
  name: "DestroyerNuke",
  version: 1,
  schema: DestroyerNukeStateSchema,
  cls: () => DestroyerNukeExecution,
});
