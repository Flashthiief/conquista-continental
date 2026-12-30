import type {
  GeneralClass,
  GeneralTalent,
} from "@openfront/engine-api/game/GameUpdates";
import { zPlayerRef } from "@openfront/engine-lib/snapshot/SnapshotType";
import { z } from "zod";
import { Execution, Game, Player } from "../../game/Game";
import { execSnapshotType } from "../../snapshot/ExecutionSnapshot";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../../snapshot/SnapshotContext";

/**
 * One general intent (fatia 4): a human picks their class once or one
 * talent for a pending level-up, from the HUD card. Validation (class
 * not yet chosen, talent actually on offer) lives on Player; this only
 * routes the intent, like DiplomacyExecution does.
 */
export class GeneralExecution implements Execution {
  private active = true;

  constructor(
    private player: Player,
    private generalClass: GeneralClass | null,
    private talent: GeneralTalent | null,
  ) {}

  init(mg: Game, ticks: number): void {
    this.active = false;
    if (this.generalClass !== null) {
      this.player.chooseGeneralClass(this.generalClass);
    }
    if (this.talent !== null) {
      this.player.chooseGeneralTalent(this.talent);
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
    return GeneralExecutionSnapshot.write({
      active: this.active,
      player: w.player(this.player),
      generalClass: this.generalClass,
      talent: this.talent,
    });
  }

  restoreSnapshot(s: GeneralState, r: SnapshotReader): void {
    this.active = s.active;
    this.player = r.player(s.player);
    this.generalClass = s.generalClass;
    this.talent = s.talent;
  }
}

const GeneralStateSchema = z.object({
  active: z.boolean(),
  player: zPlayerRef(),
  generalClass: z
    .enum(["diplomat", "strategist", "commander", "administrator"])
    .nullable(),
  talent: z
    .enum([
      "mediator",
      "firm_word",
      "embassy_network",
      "trade_routes",
      "treasury",
      "logistics",
      "border_guard",
      "offensive_doctrine",
      "mobilization",
    ])
    .nullable(),
});
type GeneralState = z.infer<typeof GeneralStateSchema>;

export const GeneralExecutionSnapshot = execSnapshotType({
  name: "General",
  version: 1,
  schema: GeneralStateSchema,
  cls: () => GeneralExecution,
});
