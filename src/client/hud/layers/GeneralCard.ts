import type {
  GeneralClass,
  GeneralTalent,
  GeneralView,
} from "@openfront/engine-api/game/GameUpdates";
import {
  GENERAL_CLASSES,
  GENERAL_TALENT_DEFS,
} from "@openfront/engine-lib/General";
import { EventBus } from "@openfront/shared/EventBus";
import { html, LitElement } from "lit";
import { customElement, state } from "lit/decorators.js";
import { Controller } from "../../Controller";
import {
  SendChooseGeneralClassIntentEvent,
  SendChooseGeneralTalentIntentEvent,
} from "../../Transport";
import { translateText } from "../../Utils";
import { GameView, PlayerView } from "../../view";

/**
 * General card (fatia 4): the sober HUD card from the approved sketch —
 * a geometric insignia, class, level, XP bar and chosen talents.
 * No portrait, no rarity stars, no shop/profile chrome. Humans pick
 * their class once here and one talent per level; nation AIs pick
 * automatically in the engine. Hidden when the general is off
 * (Batalha Rápida), before spawning, or for spectators.
 *
 * First-match layout rule: the tutorial panel owns the bottom-left
 * corner while it is up (its Skip/close must always be reachable), so
 * this card lifts itself to sit directly above the tutorial instead of
 * covering it. It also stacks below the bottom HUD (z-150 < z-200) so
 * even a transient overlap can never swallow a tutorial click.
 */
@customElement("general-card")
export class GeneralCard extends LitElement implements Controller {
  public game: GameView;
  public eventBus: EventBus;

  @state() private open = true;
  /** Bottom offset (px) while lifted above the tutorial; 0 = resting. */
  @state() private tutorialLiftPx = 0;
  private signature = "";

  createRenderRoot() {
    return this;
  }

  init() {
    this.open = true;
    this.tutorialLiftPx = 0;
    this.signature = "";
    this.requestUpdate();
  }

  /**
   * How far above the viewport bottom this card must sit so it clears
   * the tutorial panel, or 0 when no tutorial is showing. Pure given
   * the two measurements, so the first-match path is unit-testable.
   */
  static liftAboveTutorial(
    tutorialTopPx: number | null,
    viewportHeightPx: number,
  ): number {
    if (tutorialTopPx === null) return 0;
    return Math.max(0, Math.ceil(viewportHeightPx - tutorialTopPx + 12));
  }

  private measureTutorialLift(): number {
    const panel = document.querySelector("tutorial-panel");
    if (
      panel === null ||
      panel.classList.contains("hidden") ||
      panel.getBoundingClientRect().height === 0
    ) {
      return 0;
    }
    return GeneralCard.liftAboveTutorial(
      panel.getBoundingClientRect().top,
      window.innerHeight,
    );
  }

  getTickIntervalMs() {
    return 250;
  }

  tick() {
    if (!this.game) return;
    const lift = this.measureTutorialLift();
    if (Math.abs(lift - this.tutorialLiftPx) > 2) {
      this.tutorialLiftPx = lift;
      this.signature = "";
    }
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
      // The guided onboarding tutorial keeps the screen to its own guide.
      this.game.config().gameConfig().tutorial === true ||
      !this.game.config().generalEnabled() ||
      this.game.inSpawnPhase() ||
      !me.hasSpawned() ||
      !me.isAlive() ||
      me.general() === undefined
    ) {
      return null;
    }
    return me;
  }

  private computeSignature(): string {
    const me = this.me();
    if (me === null) return "hidden";
    const g = me.general()!;
    return [
      this.open,
      g.generalClass ?? "none",
      g.level,
      g.xp,
      g.talents.join(","),
      g.pendingTalentChoices,
      // Auto-pick countdown (seconds left) so the timer ticks down.
      g.autoPickAtTick === null
        ? ""
        : Math.max(0, Math.ceil((g.autoPickAtTick - this.game.ticks()) / 10)),
      me.isAlive(),
    ].join("|");
  }

  /** Geometric insignia per class — shapes only, never a face. */
  private insignia(generalClass: GeneralClass | null) {
    const shapes: Record<GeneralClass, string> = {
      // Diamond in a ring.
      diplomat: "M24 6 L38 24 L24 42 L10 24 Z M24 15 L31 24 L24 33 L17 24 Z",
      // Forward chevrons.
      strategist: "M10 12 L24 24 L10 36 M22 12 L36 24 L22 36",
      // Shield outline with a bar.
      commander:
        "M24 6 L38 11 V24 C38 34 32 40 24 43 C16 40 10 34 10 24 V11 Z M15 24 H33",
      // Stacked bars.
      administrator: "M12 14 H36 M12 24 H36 M12 34 H36 M24 8 V40",
    };
    const d =
      generalClass === null
        ? "M24 8 L40 24 L24 40 L8 24 Z"
        : shapes[generalClass];
    return html`<svg
      viewBox="0 0 48 48"
      class="size-11 shrink-0 text-[#d8bd8a]"
      fill="none"
      stroke="currentColor"
      stroke-width="2.4"
      stroke-linejoin="round"
      stroke-linecap="round"
      aria-hidden="true"
    >
      <circle cx="24" cy="24" r="22" class="text-white/25" />
      <path d=${d} />
    </svg>`;
  }

  private talentChips(g: GeneralView) {
    if (g.talents.length === 0) {
      return html`<div class="text-[11px] leading-snug text-white/50">
        ${translateText("general_panel.no_talents")}
      </div>`;
    }
    const ranks = new Map<GeneralTalent, number>();
    for (const t of g.talents) ranks.set(t, (ranks.get(t) ?? 0) + 1);
    return html`<div class="flex flex-wrap gap-1">
      ${[...ranks.entries()].map(
        ([talent, rank]) =>
          html`<span
            class="rounded-md border border-white/15 bg-white/5 px-1.5 py-0.5 text-[11px] text-white/85"
            title=${translateText(`general_panel.talent_${talent}_desc`)}
          >
            ${translateText(`general_panel.talent_${talent}`)}${
              rank > 1
                ? html` <span class="font-bold text-[#a9c6b4]">${rank}</span>`
                : html``
            }
          </span>`,
      )}
    </div>`;
  }

  /** Discreet auto-pick countdown under the pending choice. */
  private autoPickTimer(g: GeneralView) {
    if (g.autoPickAtTick === null) return html``;
    const seconds = Math.max(
      0,
      Math.ceil((g.autoPickAtTick - this.game.ticks()) / 10),
    );
    return html`<div class="mt-1 text-[10px] tabular-nums text-white/45">
      ${translateText("general_panel.auto_pick_in", { seconds })}
    </div>`;
  }

  private classPicker() {
    return html`
      <div class="mt-2 text-[12px] font-semibold text-[#cfe0d4]">
        ${translateText("general_panel.choose_class")}
      </div>
      <div class="mt-1 grid grid-cols-2 gap-1">
        ${GENERAL_CLASSES.map(
          (cls) =>
            html`<button
              data-general-class=${cls}
              class="rounded-md border border-[#8fb3a4]/45 px-2 py-1.5 text-left transition hover:bg-[#8fb3a4]/15"
              @click=${() =>
                this.eventBus.emit(new SendChooseGeneralClassIntentEvent(cls))}
            >
              <span class="block text-[12px] font-bold text-white">
                ${translateText(`general_panel.class_${cls}`)}
              </span>
              <span class="block text-[10px] text-white/60">
                ${translateText(`general_panel.class_${cls}_desc`)}
              </span>
            </button>`,
        )}
      </div>
    `;
  }

  private talentPicker(g: GeneralView) {
    return html`
      <div class="mt-2 text-[12px] font-semibold text-[#cfe0d4]">
        ${translateText("general_panel.choose_talent")}
        ${
          g.pendingTalentChoices > 1
            ? html`<span class="text-white/50">
                (${translateText("general_panel.pending", {
                  count: g.pendingTalentChoices,
                })})
              </span>`
            : html``
        }
      </div>
      <div class="mt-1 flex flex-col gap-1">
        ${g.talentOffers.map((talent) => {
          const branch = GENERAL_TALENT_DEFS[talent].branch;
          return html`<button
            data-general-talent=${talent}
            class="flex items-center gap-2 rounded-md border border-[#8fb3a4]/45 px-2 py-1.5 text-left transition hover:bg-[#8fb3a4]/15"
            @click=${() =>
              this.eventBus.emit(
                new SendChooseGeneralTalentIntentEvent(talent),
              )}
          >
            <span
              class="shrink-0 rounded-full border border-white/20 px-1.5 py-px text-[9px] font-bold uppercase tracking-wider text-white/60"
            >
              ${translateText(`general_panel.branch_${branch}`)}
            </span>
            <span class="min-w-0 flex-1">
              <span class="block truncate text-[12px] font-bold text-white">
                ${translateText(`general_panel.talent_${talent}`)}
              </span>
              <span class="block truncate text-[10px] text-white/60">
                ${translateText(`general_panel.talent_${talent}_desc`)}
              </span>
            </span>
          </button>`;
        })}
      </div>
    `;
  }

  render() {
    const me = this.me();
    if (me === null) return html``;
    const g = me.general()!;
    const classLabel =
      g.generalClass === null
        ? translateText("general_panel.title")
        : translateText(`general_panel.class_${g.generalClass}`);
    const xpSpan =
      g.xpForNextLevel === null ? 1 : g.xpForNextLevel - g.xpForLevel;
    const xpPct =
      g.xpForNextLevel === null
        ? 100
        : Math.min(100, Math.max(0, ((g.xp - g.xpForLevel) / xpSpan) * 100));
    const needsChoice = g.generalClass === null || g.pendingTalentChoices > 0;

    return html`
      <div
        data-general-card
        data-tutorial-lift=${this.tutorialLiftPx}
        style="bottom: ${
          this.tutorialLiftPx > 0 ? `${this.tutorialLiftPx}px` : "0.75rem"
        }; max-height: calc(100dvh - ${
          this.tutorialLiftPx > 0 ? `${this.tutorialLiftPx}px` : "0.75rem"
        } - 0.75rem)"
        class="pointer-events-auto fixed left-3 z-[150] w-[290px] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-md border ${
          needsChoice ? "border-[#c9a86a]/55" : "border-white/10"
        } bg-[#171f21]/92 text-white shadow-2xl backdrop-blur-md"
      >
        <div class="flex items-center gap-2.5 px-3 py-2">
          ${this.insignia(g.generalClass)}
          <div class="min-w-0 flex-1">
            <div class="flex items-baseline gap-2">
              <span class="truncate text-[15px] font-bold tracking-wide">
                ${classLabel}
              </span>
              <span class="shrink-0 text-[12px] font-semibold text-[#a9c6b4]">
                ${translateText("general_panel.level", { level: g.level })}
              </span>
            </div>
            ${
              g.generalClass !== null
                ? html`<div class="truncate text-[10px] text-white/55">
                    ${translateText(
                      `general_panel.class_${g.generalClass}_desc`,
                    )}
                  </div>`
                : html``
            }
            <div
              class="mt-1 h-1.5 overflow-hidden rounded-full bg-white/10"
              role="progressbar"
              aria-valuenow=${Math.round(xpPct)}
              aria-valuemin="0"
              aria-valuemax="100"
            >
              <div
                class="h-full rounded-full bg-[#c9a86a] transition-[width] duration-300"
                style="width: ${xpPct}%"
              ></div>
            </div>
            <div class="mt-0.5 text-[10px] tabular-nums text-white/55">
              ${
                g.xpForNextLevel === null
                  ? translateText("general_panel.xp_max", { xp: g.xp })
                  : translateText("general_panel.xp", {
                      xp: g.xp,
                      next: g.xpForNextLevel,
                    })
              }
            </div>
          </div>
          ${
            needsChoice && !this.open
              ? html`<span
                  class="grid size-5 shrink-0 place-items-center rounded-full bg-[#c9a86a] text-[11px] font-bold text-[#1d1a12]"
                  >!</span
                >`
              : html``
          }
          <button
            class="shrink-0 rounded-md px-1.5 py-1 text-white/60 hover:bg-white/10"
            title=${translateText(
              this.open ? "general_panel.collapse" : "general_panel.expand",
            )}
            aria-expanded=${this.open}
            @click=${() => {
              this.open = !this.open;
              this.signature = "";
              this.requestUpdate();
            }}
          >
            ${this.open ? "▾" : "▸"}
          </button>
        </div>
        ${
          this.open
            ? html`<div class="border-t border-white/10 px-3 py-2">
                ${this.talentChips(g)}
                ${g.generalClass === null ? this.classPicker() : html``}
                ${g.pendingTalentChoices > 0 ? this.talentPicker(g) : html``}
                ${needsChoice ? this.autoPickTimer(g) : html``}
              </div>`
            : html``
        }
      </div>
    `;
  }
}
