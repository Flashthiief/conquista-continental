import { PlayerType } from "@openfront/engine-api/game/GameTypes";
import { EventBus } from "@openfront/shared/EventBus";
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Controller } from "../../Controller";
import type {
  TreatyData,
  TreatyProposalData,
  UltimatumData,
  WarData,
} from "../../render/types";
import {
  SendAcceptPeaceIntentEvent,
  SendAcceptTreatyIntentEvent,
  SendAcceptUltimatumIntentEvent,
  SendDeclareWarIntentEvent,
  SendEmbargoIntentEvent,
  SendIssueUltimatumIntentEvent,
  SendProposePeaceIntentEvent,
  SendProposeTreatyIntentEvent,
  SendRejectPeaceIntentEvent,
  SendRejectTreatyIntentEvent,
  SendRejectUltimatumIntentEvent,
} from "../../Transport";
import { translateText } from "../../Utils";
import { GameView, PlayerView } from "../../view";

/**
 * Diplomacy panel (strong diplomacy, fatias 2-3 + fechamento): a
 * compact, collapsible card under the game timer — own reputation,
 * declared/active wars with the warning countdown, pending peace
 * offers with accept/refuse, non-aggression treaties with their
 * countdown and pending treaty offers, ultimatums (pay/refuse with
 * the gold demand and deadline), diplomatic embargoes (mine with
 * lift, and who embargoes me), allies, and the biggest rivals as
 * treaty / ultimatum / embargo / declare-war candidates (with
 * their nation personality). Dark and
 * quiet like the approved sketch: no portrait, no rarity stars, no
 * shop/profile chrome. Hidden entirely when strong diplomacy is off
 * (Batalha Rápida) or before spawning.
 */
@customElement("diplomacy-panel")
export class DiplomacyPanel extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state() private open = false;
  private signature = "";

  createRenderRoot() {
    return this;
  }

  init() {
    this.open = false;
    this.signature = "";
    this.requestUpdate();
  }

  getTickIntervalMs() {
    return 250;
  }

  tick() {
    if (!this.game) return;
    // Re-render only when something the panel shows actually changed
    // (countdowns tick in whole seconds, so the signature covers them).
    const sig = this.computeSignature();
    if (sig !== this.signature) {
      this.signature = sig;
      this.requestUpdate();
    }
  }

  private me(): PlayerView | null {
    const me = this.game?.myPlayer() ?? null;
    if (
      me === null ||
      !this.game.config().strongDiplomacy() ||
      this.game.inSpawnPhase() ||
      !me.hasSpawned()
    ) {
      return null;
    }
    return me;
  }

  private shieldSecondsLeft(): number {
    const left =
      this.game.config().birthShieldTicks() - this.game.ticksSinceStart();
    return Math.max(
      0,
      Math.ceil((left * this.game.config().msPerTick()) / 1000),
    );
  }

  private computeSignature(): string {
    const me = this.me();
    if (me === null) return "hidden";
    const ticks = this.game.ticks();
    const sec = (t: number) =>
      Math.max(
        0,
        Math.ceil(((t - ticks) * this.game.config().msPerTick()) / 1000),
      );
    return [
      this.open,
      me.reputation(),
      me.isAlive(),
      this.shieldSecondsLeft(),
      me
        .wars()
        .map((w) => `${w.other}:${sec(w.activeAt)}`)
        .join(","),
      me
        .peaceProposals()
        .map((p) => `${p.other}:${p.outgoing ? "o" : "i"}:${sec(p.expiresAt)}`)
        .join(","),
      me
        .treaties()
        .map((t) => `${t.other}:${sec(t.expiresAt)}`)
        .join(","),
      me
        .treatyProposals()
        .map((p) => `${p.other}:${p.outgoing ? "o" : "i"}:${sec(p.expiresAt)}`)
        .join(","),
      me
        .ultimatums()
        .map((u) => `${u.other}:${u.outgoing ? "o" : "i"}:${sec(u.expiresAt)}`)
        .join(","),
      me.diplomaticEmbargoes().join(","),
      sec(me.betrayalExposedUntil()),
      this.exposedTraitors(me)
        .map((p) => `${p.smallID()}:${sec(p.betrayalExposedUntil())}`)
        .join(","),
      this.embargoedBy(me)
        .map((p) => p.smallID())
        .join(","),
      me.state.allies.join(","),
      this.recentWars(me)
        .map((w) => `${w.declarer}:${w.victim}:${w.declaredAt}`)
        .join(","),
      // Rival list identity (names/territory order), not raw tile counts.
      this.rivals(me)
        .map(
          (p) =>
            `${p.smallID()}:${me.diplomaticEmbargoes().includes(p.smallID()) ? 1 : 0}`,
        )
        .join(","),
    ].join("|");
  }

  /** Biggest real rivals not allied/at war/treaty with me. */
  private rivals(me: PlayerView): PlayerView[] {
    const atWar = new Set(me.wars().map((w) => w.other));
    const inTreaty = new Set([
      ...me.treaties().map((t) => t.other),
      ...me.treatyProposals().map((p) => p.other),
    ]);
    return this.game
      .playerViews()
      .filter(
        (p) =>
          p !== me &&
          p.isAlive() &&
          p.hasSpawned() &&
          (p.type() === PlayerType.Human || p.type() === PlayerType.Nation) &&
          !me.isAlliedWith(p) &&
          !me.isOnSameTeam(p) &&
          !atWar.has(p.smallID()) &&
          !inTreaty.has(p.smallID()),
      )
      .sort((a, b) => b.numTilesOwned() - a.numTilesOwned())
      .slice(0, 5);
  }

  /**
   * Recent wars between other players (public state), newest
   * first: distant bot wars live here instead of a screen banner.
   */
  private recentWars(me: PlayerView) {
    const seen = new Set<string>();
    const out: { declarer: number; victim: number; declaredAt: number }[] = [];
    for (const p of this.game.playerViews()) {
      for (const w of p.wars()) {
        if (p.smallID() === me.smallID() || w.other === me.smallID()) {
          continue;
        }
        const victim = w.declarer === p.smallID() ? w.other : p.smallID();
        const key = `${w.declarer}:${victim}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          declarer: w.declarer,
          victim,
          declaredAt: w.declaredAt,
        });
      }
    }
    return out
      .sort((a, b) => b.declaredAt - a.declaredAt)
      .slice(0, 5)
      .map((w) => ({
        ...w,
        declarerView: this.other(w.declarer),
        victimView: this.other(w.victim),
      }))
      .filter(
        (
          w,
        ): w is typeof w & {
          declarerView: PlayerView;
          victimView: PlayerView;
        } => w.declarerView !== null && w.victimView !== null,
      );
  }

  private other(smallID: number): PlayerView | null {
    const p = this.game.playerBySmallID(smallID);
    return p !== null && "displayName" in p ? (p as PlayerView) : null;
  }

  /**
   * Players exposed for a fresh betrayal (public state): anyone may
   * attack/declare on them with no warning and no reputation cost
   * until the window ends. Allies/teammates/treaty partners are
   * excluded — for them attacking would be their own betrayal.
   */
  private exposedTraitors(me: PlayerView): PlayerView[] {
    return this.game
      .playerViews()
      .filter(
        (p) =>
          p !== me &&
          p.isAlive() &&
          p.isBetrayalExposed() &&
          !me.isAlliedWith(p) &&
          !me.isOnSameTeam(p) &&
          me.treatyWith(p) === null,
      )
      .sort((a, b) => a.betrayalExposedUntil() - b.betrayalExposedUntil());
  }

  /** Players who diplomatically embargo me (public state). */
  private embargoedBy(me: PlayerView): PlayerView[] {
    return this.game
      .playerViews()
      .filter((p) => p !== me && p.diplomaticEmbargoes().includes(me.smallID()))
      .sort((a, b) => a.smallID() - b.smallID());
  }

  private reputationBadge(value: number) {
    const color =
      value >= 80
        ? "text-[#a9c6b4] border-[#8fb3a4]/45"
        : value >= 50
          ? "text-amber-300 border-amber-400/40"
          : "text-red-300 border-red-400/40";
    return html`<span
      class="shrink-0 rounded-full border px-1.5 py-px text-[11px] font-semibold tabular-nums ${color}"
      title=${translateText("diplomacy_panel.reputation")}
      >${value}</span
    >`;
  }

  private personalityLabel(other: PlayerView): string {
    const personality = other.personality();
    if (personality === undefined) return "";
    return ` · ${translateText(`diplomacy_panel.personality_${personality}`)}`;
  }

  /** Rival's general (fatia 4): public class + level, when present. */
  private generalLabel(other: PlayerView): string {
    const g = other.general();
    if (g === undefined || g.generalClass === null) return "";
    return ` · ${translateText(`general_panel.class_${g.generalClass}`)} ${translateText(
      "general_panel.level",
      { level: g.level },
    )}`;
  }

  private row(
    other: PlayerView,
    status: string,
    statusClass: string,
    actions: unknown,
  ) {
    return html`
      <div class="flex items-center gap-2 py-1.5">
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-1.5">
            <span class="truncate text-[13px] font-semibold text-white">
              ${other.displayName()}
            </span>
            ${this.reputationBadge(other.reputation())}
          </div>
          <div class="truncate text-[11px] ${statusClass}">${status}</div>
        </div>
        <div class="flex max-w-[176px] shrink-0 flex-wrap justify-end gap-1">
          ${actions}
        </div>
      </div>
    `;
  }

  private actionButton(
    label: string,
    kind: "war" | "peace" | "quiet",
    onClick: () => void,
  ) {
    const cls =
      kind === "war"
        ? "border-red-400/50 text-red-200 hover:bg-red-500/20"
        : kind === "peace"
          ? "border-[#c9a86a]/55 text-[#cfe0d4] hover:bg-[#8fb3a4]/15"
          : "border-white/20 text-white/70 hover:bg-white/10";
    return html`<button
      class="rounded-md border px-2 py-1 text-[11px] font-semibold transition ${cls}"
      @click=${onClick}
    >
      ${label}
    </button>`;
  }

  /** Embargo toggle for a rival row (start, or lift if already on). */
  private embargoButton(me: PlayerView, rival: PlayerView) {
    const active = me.diplomaticEmbargoes().includes(rival.smallID());
    return this.actionButton(
      translateText(
        active ? "diplomacy_panel.lift_embargo" : "diplomacy_panel.embargo",
      ),
      "quiet",
      () =>
        this.eventBus.emit(
          new SendEmbargoIntentEvent(rival, active ? "stop" : "start"),
        ),
    );
  }

  render() {
    const me = this.me();
    if (me === null) return html``;

    const ticks = this.game.ticks();
    const secLeft = (t: number) =>
      Math.max(
        0,
        Math.ceil(((t - ticks) * this.game.config().msPerTick()) / 1000),
      );
    const shield = this.shieldSecondsLeft();
    const incomingPeace = me.peaceProposals().filter((p) => !p.outgoing);
    const incomingTreaty = me.treatyProposals().filter((p) => !p.outgoing);
    const incomingUltimatums = me.ultimatums().filter((u) => !u.outgoing);
    const pendingOffers =
      incomingPeace.length + incomingTreaty.length + incomingUltimatums.length;
    const ultimatums = me
      .ultimatums()
      .map((u) => ({ ultimatum: u, other: this.other(u.other) }))
      .filter(
        (x): x is { ultimatum: UltimatumData; other: PlayerView } =>
          x.other !== null,
      );
    const myEmbargoes = me
      .diplomaticEmbargoes()
      .map((id) => this.other(id))
      .filter((x): x is PlayerView => x !== null);
    const embargoedBy = this.embargoedBy(me);
    const treaties = me
      .treaties()
      .map((t) => ({ treaty: t, other: this.other(t.other) }))
      .filter(
        (x): x is { treaty: TreatyData; other: PlayerView } => x.other !== null,
      );
    const treatyProposals = me
      .treatyProposals()
      .map((p) => ({ proposal: p, other: this.other(p.other) }))
      .filter(
        (
          x,
        ): x is {
          proposal: TreatyProposalData;
          other: PlayerView;
        } => x.other !== null,
      );
    const wars = me
      .wars()
      .map((w) => ({ war: w, other: this.other(w.other) }))
      .filter(
        (x): x is { war: WarData; other: PlayerView } => x.other !== null,
      );
    const allies = me.allies().filter((a) => a !== null && a.isAlive());
    const recentWars = this.recentWars(me);
    const exposed = this.exposedTraitors(me);
    const myExposureLeft = secLeft(me.betrayalExposedUntil());
    const rivals = this.rivals(me);

    return html`
      <div
        class="pointer-events-auto fixed right-3 top-16 z-[1000] w-[300px] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-md border border-white/10 bg-[#171f21]/92 text-white shadow-2xl backdrop-blur-md"
      >
        <button
          class="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-white/5"
          @click=${() => {
            this.open = !this.open;
            this.signature = "";
            this.requestUpdate();
          }}
          aria-expanded=${this.open}
        >
          <span
            class="grid size-6 shrink-0 place-items-center rounded-full border border-[#c9a86a]/55 text-[11px] font-bold text-[#a9c6b4]"
            aria-hidden="true"
            >§</span
          >
          <span class="flex-1 text-[13px] font-bold tracking-wide">
            ${translateText("diplomacy_panel.title")}
          </span>
          ${
            pendingOffers > 0
              ? html`<span
                  class="rounded-full bg-[#c9a86a] px-1.5 py-px text-[11px] font-bold text-[#1d1a12]"
                  >${pendingOffers}</span
                >`
              : html``
          }
          <span class="text-white/60" aria-hidden="true">
            ${this.open ? "▾" : "▸"}
          </span>
        </button>

        ${
          this.open
            ? html`
                <div
                  class="max-h-[62vh] overflow-y-auto border-t border-white/10 px-3 py-2 [scrollbar-width:thin]"
                >
                  <div class="flex items-center justify-between py-1">
                    <span class="text-[12px] text-white/70">
                      ${translateText("diplomacy_panel.your_reputation")}
                    </span>
                    ${this.reputationBadge(me.reputation())}
                  </div>
                  ${
                    shield > 0
                      ? html`<div class="py-0.5 text-[11px] text-[#cfe0d4]/80">
                          ${translateText("diplomacy_panel.shield", {
                            seconds: shield,
                          })}
                        </div>`
                      : html``
                  }
                  ${
                    me.isBetrayalExposed()
                      ? html`<div
                          class="py-0.5 text-[11px] font-semibold text-red-300"
                        >
                          ${translateText(
                            "diplomacy_panel.betrayal_exposed_me",
                            {
                              minutes: Math.floor(myExposureLeft / 60),
                              seconds: myExposureLeft % 60,
                            },
                          )}
                        </div>`
                      : html``
                  }
                  ${
                    exposed.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-red-300/70"
                          >
                            ${translateText(
                              "diplomacy_panel.betrayal_exposed_title",
                            )}
                          </div>
                          ${exposed.map((traitor) => {
                            const left = secLeft(
                              traitor.betrayalExposedUntil(),
                            );
                            const atWar = me.warWith(traitor) !== null;
                            return this.row(
                              traitor,
                              translateText(
                                "diplomacy_panel.betrayal_exposed",
                                {
                                  minutes: Math.floor(left / 60),
                                  seconds: left % 60,
                                },
                              ),
                              "text-red-200/90",
                              atWar
                                ? html``
                                : this.actionButton(
                                    translateText(
                                      "diplomacy_panel.declare_war",
                                    ),
                                    "war",
                                    () =>
                                      this.eventBus.emit(
                                        new SendDeclareWarIntentEvent(traitor),
                                      ),
                                  ),
                            );
                          })}
                        `
                      : html``
                  }
                  ${
                    wars.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.wars")}
                          </div>
                          ${wars.map(({ war, other }) => {
                            const proposal = me
                              .peaceProposals()
                              .find((p) => p.other === other.smallID());
                            const status =
                              proposal !== undefined
                                ? proposal.outgoing
                                  ? translateText(
                                      "diplomacy_panel.outgoing_peace",
                                      { seconds: secLeft(proposal.expiresAt) },
                                    )
                                  : translateText(
                                      "diplomacy_panel.incoming_peace",
                                      { seconds: secLeft(proposal.expiresAt) },
                                    )
                                : ticks < war.activeAt
                                  ? translateText(
                                      "diplomacy_panel.declared_war",
                                      {
                                        seconds: secLeft(war.activeAt),
                                      },
                                    )
                                  : translateText("diplomacy_panel.active_war");
                            const actions =
                              proposal === undefined
                                ? this.actionButton(
                                    translateText(
                                      "diplomacy_panel.propose_peace",
                                    ),
                                    "peace",
                                    () =>
                                      this.eventBus.emit(
                                        new SendProposePeaceIntentEvent(other),
                                      ),
                                  )
                                : proposal.outgoing
                                  ? html``
                                  : html`
                                      ${this.actionButton(
                                        translateText(
                                          "diplomacy_panel.accept_peace",
                                        ),
                                        "peace",
                                        () =>
                                          this.eventBus.emit(
                                            new SendAcceptPeaceIntentEvent(
                                              other,
                                            ),
                                          ),
                                      )}
                                      ${this.actionButton(
                                        translateText(
                                          "diplomacy_panel.reject_peace",
                                        ),
                                        "quiet",
                                        () =>
                                          this.eventBus.emit(
                                            new SendRejectPeaceIntentEvent(
                                              other,
                                            ),
                                          ),
                                      )}
                                    `;
                            return this.row(
                              other,
                              status,
                              proposal !== undefined && !proposal.outgoing
                                ? "text-[#cfe0d4]"
                                : "text-red-200/90",
                              actions,
                            );
                          })}
                        `
                      : html``
                  }
                  ${
                    treaties.length > 0 || treatyProposals.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.treaties")}
                          </div>
                          ${treatyProposals.map(({ proposal, other }) =>
                            this.row(
                              other,
                              proposal.outgoing
                                ? translateText(
                                    "diplomacy_panel.outgoing_treaty",
                                    { seconds: secLeft(proposal.expiresAt) },
                                  )
                                : translateText(
                                    "diplomacy_panel.incoming_treaty",
                                    { seconds: secLeft(proposal.expiresAt) },
                                  ),
                              proposal.outgoing
                                ? "text-white/50"
                                : "text-[#cfe0d4]",
                              proposal.outgoing
                                ? html``
                                : html`
                                    ${this.actionButton(
                                      translateText(
                                        "diplomacy_panel.accept_treaty",
                                      ),
                                      "peace",
                                      () =>
                                        this.eventBus.emit(
                                          new SendAcceptTreatyIntentEvent(
                                            other,
                                          ),
                                        ),
                                    )}
                                    ${this.actionButton(
                                      translateText(
                                        "diplomacy_panel.reject_treaty",
                                      ),
                                      "quiet",
                                      () =>
                                        this.eventBus.emit(
                                          new SendRejectTreatyIntentEvent(
                                            other,
                                          ),
                                        ),
                                    )}
                                  `,
                            ),
                          )}
                          ${treaties.map(({ treaty, other }) => {
                            const left = secLeft(treaty.expiresAt);
                            return this.row(
                              other,
                              translateText("diplomacy_panel.active_treaty", {
                                minutes: Math.floor(left / 60),
                                seconds: left % 60,
                              }) + this.personalityLabel(other),
                              "text-[#cfe0d4]/90",
                              html``,
                            );
                          })}
                        `
                      : html``
                  }
                  ${
                    ultimatums.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.ultimatums")}
                          </div>
                          ${ultimatums.map(({ ultimatum, other }) =>
                            this.row(
                              other,
                              ultimatum.outgoing
                                ? translateText(
                                    "diplomacy_panel.outgoing_ultimatum",
                                    {
                                      gold: ultimatum.demandGold.toLocaleString(),
                                      seconds: secLeft(ultimatum.expiresAt),
                                    },
                                  )
                                : translateText(
                                    "diplomacy_panel.incoming_ultimatum",
                                    {
                                      gold: ultimatum.demandGold.toLocaleString(),
                                      seconds: secLeft(ultimatum.expiresAt),
                                    },
                                  ),
                              ultimatum.outgoing
                                ? "text-white/50"
                                : "text-amber-200",
                              ultimatum.outgoing
                                ? html``
                                : html`
                                    ${this.actionButton(
                                      translateText(
                                        "diplomacy_panel.accept_ultimatum",
                                        {
                                          gold: ultimatum.demandGold.toLocaleString(),
                                        },
                                      ),
                                      "peace",
                                      () =>
                                        this.eventBus.emit(
                                          new SendAcceptUltimatumIntentEvent(
                                            other,
                                          ),
                                        ),
                                    )}
                                    ${this.actionButton(
                                      translateText(
                                        "diplomacy_panel.reject_ultimatum",
                                      ),
                                      "war",
                                      () =>
                                        this.eventBus.emit(
                                          new SendRejectUltimatumIntentEvent(
                                            other,
                                          ),
                                        ),
                                    )}
                                  `,
                            ),
                          )}
                        `
                      : html``
                  }
                  ${
                    myEmbargoes.length > 0 || embargoedBy.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.embargoes")}
                          </div>
                          ${myEmbargoes.map((other) =>
                            this.row(
                              other,
                              translateText("diplomacy_panel.embargo_mine"),
                              "text-[#d8bd8a]",
                              this.actionButton(
                                translateText("diplomacy_panel.lift_embargo"),
                                "quiet",
                                () =>
                                  this.eventBus.emit(
                                    new SendEmbargoIntentEvent(other, "stop"),
                                  ),
                              ),
                            ),
                          )}
                          ${embargoedBy.map((other) =>
                            this.row(
                              other,
                              translateText(
                                "diplomacy_panel.embargo_against_me",
                              ),
                              "text-red-200/90",
                              html``,
                            ),
                          )}
                        `
                      : html``
                  }
                  ${
                    allies.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.allies")}
                          </div>
                          ${allies.map((ally) =>
                            this.row(
                              ally,
                              translateText("diplomacy_panel.ally"),
                              "text-[#cfe0d4]/90",
                              html``,
                            ),
                          )}
                        `
                      : html``
                  }
                  ${
                    recentWars.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-purple-300/70"
                          >
                            ${translateText("diplomacy_panel.recent_wars")}
                          </div>
                          ${recentWars.map(
                            (w) =>
                              html`<div
                                class="truncate py-0.5 text-[12px] text-white/70"
                              >
                                ${translateText("diplomacy_panel.recent_war", {
                                  name: w.declarerView.displayName(),
                                  other: w.victimView.displayName(),
                                })}
                              </div>`,
                          )}
                        `
                      : html``
                  }
                  ${
                    wars.length === 0 &&
                    allies.length === 0 &&
                    treaties.length === 0 &&
                    treatyProposals.length === 0 &&
                    ultimatums.length === 0 &&
                    myEmbargoes.length === 0 &&
                    embargoedBy.length === 0 &&
                    exposed.length === 0
                      ? html`<div
                          class="py-1 text-[12px] leading-snug text-white/60"
                        >
                          ${translateText("diplomacy_panel.empty")}
                        </div>`
                      : html``
                  }
                  ${
                    rivals.length > 0
                      ? html`
                          <div
                            class="mt-1 text-[10px] font-bold uppercase tracking-widest text-white/40"
                          >
                            ${translateText("diplomacy_panel.rivals")}
                          </div>
                          ${rivals.map((rival) =>
                            this.row(
                              rival,
                              `${rival.numTilesOwned().toLocaleString()} · ${translateText("diplomacy_panel.reputation")} ${rival.reputation()}${this.personalityLabel(rival)}${this.generalLabel(rival)}`,
                              "text-white/50",
                              html`
                                ${this.actionButton(
                                  translateText(
                                    "diplomacy_panel.propose_treaty",
                                  ),
                                  "peace",
                                  () =>
                                    this.eventBus.emit(
                                      new SendProposeTreatyIntentEvent(rival),
                                    ),
                                )}
                                ${
                                  shield > 0
                                    ? html` ${this.embargoButton(me, rival)} `
                                    : html`
                                        ${this.actionButton(
                                          translateText(
                                            "diplomacy_panel.issue_ultimatum",
                                          ),
                                          "war",
                                          () =>
                                            this.eventBus.emit(
                                              new SendIssueUltimatumIntentEvent(
                                                rival,
                                              ),
                                            ),
                                        )}
                                        ${this.embargoButton(me, rival)}
                                        ${this.actionButton(
                                          translateText(
                                            "diplomacy_panel.declare_war",
                                          ),
                                          "war",
                                          () =>
                                            this.eventBus.emit(
                                              new SendDeclareWarIntentEvent(
                                                rival,
                                              ),
                                            ),
                                        )}
                                      `
                                }
                              `,
                            ),
                          )}
                        `
                      : html``
                  }
                </div>
              `
            : html``
        }
      </div>
    `;
  }
}
