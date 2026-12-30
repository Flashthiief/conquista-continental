import { PlayerID } from "@openfront/engine-api/game/GameTypes";
import { zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../game/Game";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

export class EmbargoExecution implements Execution {
  private active = true;
  private mg: Game | undefined;

  private target: Player;

  constructor(
    private player: Player,
    private targetID: PlayerID,
    private action: "start" | "stop",
  ) {}

  init(mg: Game, _: number): void {
    this.mg = mg;
    if (!mg.hasPlayer(this.targetID)) {
      console.warn(`EmbargoExecution recipient ${this.targetID} not found`);
      this.active = false;
      return;
    }
    this.target = mg.player(this.targetID);
  }

  tick(_: number): void {
    // Strong diplomacy: a manual embargo is a diplomatic embargo
    // (public, relation effects, lifted by peace/treaty/alliance).
    // Classic rules (Batalha Rapida) keep the plain embargo.
    if (this.mg?.config().strongDiplomacy()) {
      this.mg.setDiplomaticEmbargo(
        this.player,
        this.target,
        this.action === "start",
      );
    } else if (this.action === "start") {
      this.player.addEmbargo(this.target, false);
    } else {
      this.player.stopEmbargo(this.target);
    }

    this.active = false;
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return EmbargoExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      target: this.target === undefined ? null : w.player(this.target),
      player: w.player(this.player),
      targetID: this.targetID,
      action: this.action,
    });
  }

  restoreSnapshot(s: EmbargoState, r: SnapshotReader): void {
    if (s.initialized) this.mg = r.game;
    this.active = s.active;
    if (s.target !== null) this.target = r.player(s.target);
    this.player = r.player(s.player);
    this.targetID = s.targetID;
    this.action = s.action;
  }
}

const EmbargoStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  target: zPlayerRef().nullable(),
  player: zPlayerRef(),
  targetID: z.string(),
  action: z.enum(["start", "stop"]),
});
type EmbargoState = z.infer<typeof EmbargoStateSchema>;

export const EmbargoExecutionSnapshot = execSnapshotType({
  name: "Embargo",
  version: 2,
  migrations: {
    // v1 did not store whether init() had run (mg presence).
    1: (d) => ({ ...d, initialized: d.target !== null }),
  },
  schema: EmbargoStateSchema,
  cls: () => EmbargoExecution,
});
