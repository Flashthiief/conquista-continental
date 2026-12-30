import { PlayerID } from "@openfront/engine-api/game/GameTypes";
import { zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../../game/Game";
import { execSnapshotType } from "../../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../../snapshot/SnapshotContext";

export type DiplomacyAction =
  | "declareWar"
  | "proposePeace"
  | "acceptPeace"
  | "rejectPeace"
  | "proposeTreaty"
  | "acceptTreaty"
  | "rejectTreaty"
  | "issueUltimatum"
  | "acceptUltimatum"
  | "rejectUltimatum";

/**
 * One strong-diplomacy intent (fatia 2): declare war from the panel
 * button, propose/accept/reject peace, or propose/accept/reject a
 * non-aggression treaty, or an ultimatum (issue/pay/refuse). The
 * rules live on Game; this only routes the intent to them, like
 * AllianceRejectExecution does for alliances. `otherID` is the
 * recipient for declare/propose/issue and the proposer/issuer for
 * accept/reject.
 */
export class DiplomacyExecution implements Execution {
  private active = true;

  constructor(
    private action: DiplomacyAction,
    private player: Player,
    private otherID: PlayerID,
  ) {}

  init(mg: Game, ticks: number): void {
    this.active = false;
    if (!mg.hasPlayer(this.otherID)) {
      console.warn(
        `[DiplomacyExecution] ${this.action} target ${this.otherID} not found`,
      );
      return;
    }
    const other = mg.player(this.otherID);
    switch (this.action) {
      case "declareWar":
        mg.declareWar(this.player, other);
        break;
      case "proposePeace":
        mg.proposePeace(this.player, other);
        break;
      case "acceptPeace":
        mg.acceptPeace(this.player, other);
        break;
      case "rejectPeace":
        mg.rejectPeace(this.player, other);
        break;
      case "proposeTreaty":
        mg.proposeTreaty(this.player, other);
        break;
      case "acceptTreaty":
        mg.acceptTreaty(this.player, other);
        break;
      case "rejectTreaty":
        mg.rejectTreaty(this.player, other);
        break;
      case "issueUltimatum":
        mg.issueUltimatum(this.player, other);
        break;
      case "acceptUltimatum":
        mg.acceptUltimatum(this.player, other);
        break;
      case "rejectUltimatum":
        mg.rejectUltimatum(this.player, other);
        break;
    }
  }

  tick(ticks: number): void {}

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return DiplomacyExecutionSnapshot.write({
      active: this.active,
      action: this.action,
      player: w.player(this.player),
      otherID: this.otherID,
    });
  }

  restoreSnapshot(s: DiplomacyState, r: SnapshotReader): void {
    this.active = s.active;
    this.action = s.action;
    this.player = r.player(s.player);
    this.otherID = s.otherID;
  }
}

const DiplomacyStateSchema = z.object({
  active: z.boolean(),
  action: z.enum([
    "declareWar",
    "proposePeace",
    "acceptPeace",
    "rejectPeace",
    "proposeTreaty",
    "acceptTreaty",
    "rejectTreaty",
    "issueUltimatum",
    "acceptUltimatum",
    "rejectUltimatum",
  ]),
  player: zPlayerRef(),
  otherID: z.string(),
});
type DiplomacyState = z.infer<typeof DiplomacyStateSchema>;

export const DiplomacyExecutionSnapshot = execSnapshotType({
  name: "Diplomacy",
  version: 1,
  schema: DiplomacyStateSchema,
  cls: () => DiplomacyExecution,
});
