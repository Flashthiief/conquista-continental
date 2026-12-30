import { html, LitElement, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import {
  formatCountdown,
  GAME_NAME,
  OFFICIAL_MODES,
  rotationState,
  type OfficialMode,
  type OfficialModeId,
} from "../GameModes";
import { whenModalLoaded } from "../LazyModals";
import type { SinglePlayerModal } from "../SinglePlayerModal";
import { translateText } from "../Translate";
import type { UsernameInput } from "../UsernameInput";

/**
 * The home screen's official modes: always-open matches that bots complete,
 * so the game never depends on other players being online or on
 * player-created lobbies. Entering starts the match immediately (locally,
 * against nation AIs + tribes — see GameModes.ts for why the rotation is
 * simulated on the client for now). Custom games and multiplayer keep
 * their existing flows below this section.
 */
@customElement("home-modes")
export class HomeModes extends LitElement {
  @state() private nowMs = Date.now();
  @state() private startingModeId: OfficialModeId | null = null;
  private tickTimer: number | undefined;

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    this.nowMs = Date.now();
    this.tickTimer = window.setInterval(() => {
      this.nowMs = Date.now();
    }, 1000);
  }

  disconnectedCallback() {
    window.clearInterval(this.tickTimer);
    super.disconnectedCallback();
  }

  // Same silent backstop as GameModeSelector: an invalid name shows its
  // error under the username field, and the buttons below do nothing.
  private validateUsername(): boolean {
    const usernameInput = document.querySelector(
      "username-input",
    ) as UsernameInput | null;
    return usernameInput ? usernameInput.canPlay() : true;
  }

  private enterMode = (mode: OfficialMode) => {
    if (!mode.available || this.startingModeId !== null) return;
    if (!this.validateUsername()) return;
    this.startingModeId = mode.id;
    whenModalLoaded("single-player-modal", () => {
      const modal = document.querySelector(
        "single-player-modal",
      ) as SinglePlayerModal | null;
      if (!modal) {
        this.startingModeId = null;
        return;
      }
      void modal.startOfficialMode(mode).finally(() => {
        this.startingModeId = null;
      });
    });
  };

  private openCustomGame = () => {
    if (!this.validateUsername()) return;
    whenModalLoaded("single-player-modal", () => {
      (
        document.querySelector("single-player-modal") as SinglePlayerModal
      )?.open();
    });
  };

  private durationLabel(mode: OfficialMode): string {
    const { min, max } = mode.durationMinutes;
    return max === null
      ? translateText("home_modes.duration_plus", { min })
      : translateText("home_modes.duration_range", { min, max });
  }

  private renderModeCard(mode: OfficialMode) {
    const rotation = rotationState(mode, this.nowMs);
    const starting = this.startingModeId === mode.id;
    const config = mode.config;
    return html`
      <article
        class="flex flex-col gap-3 rounded-xl border border-teal-100/10 bg-[#0a1a24]/90 p-5 text-white backdrop-blur-sm ${
          mode.featured ? "border-teal-300/50 ring-1 ring-teal-300/60" : ""
        } ${mode.available ? "" : "opacity-70"}"
      >
        <div class="flex items-start justify-between gap-2">
          <h3 class="text-xl font-bold tracking-wide">
            ${translateText(mode.titleKey)}
          </h3>
          <span
            class="shrink-0 rounded-full bg-white/10 px-2.5 py-1 text-xs font-semibold uppercase tracking-wider text-white/80"
          >
            ${this.durationLabel(mode)}
          </span>
        </div>
        ${
          mode.featured
            ? html`<span
                class="w-fit rounded bg-teal-400/15 px-2 py-0.5 text-xs font-bold uppercase tracking-widest text-teal-300"
              >
                ${translateText("home_modes.main_mode")}
              </span>`
            : nothing
        }
        <p class="text-sm leading-relaxed text-white/70">
          ${translateText(mode.taglineKey)}
        </p>
        ${
          config
            ? html`<ul class="flex flex-col gap-1 text-sm text-white/60">
                <li>
                  ${translateText("home_modes.map_line", {
                    map: translateText("map.southamerica"),
                  })}
                </li>
                <li>
                  ${
                    config.strongDiplomacy
                      ? translateText("home_modes.diplomacy_strong")
                      : translateText("home_modes.diplomacy_light")
                  }
                </li>
                <li>
                  ${
                    config.nations === "default"
                      ? translateText("home_modes.opponents_all_nations", {
                          tribes: config.bots,
                        })
                      : translateText("home_modes.opponents_count", {
                          nations: config.nations,
                          tribes: config.bots,
                        })
                  }
                </li>
              </ul>`
            : nothing
        }
        <div class="mt-auto flex flex-col gap-3 pt-1">
          ${
            mode.available
              ? html`<p
                  class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-white/70"
                >
                  <span
                    class="inline-block size-2 rounded-full bg-emerald-400"
                    aria-hidden="true"
                  ></span>
                  <span class="font-semibold text-emerald-300">
                    ${translateText("home_modes.match_open")}
                  </span>
                  <span>
                    ${translateText("home_modes.match_number", {
                      number: rotation.matchNumber,
                    })}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    ${translateText("home_modes.next_rotation", {
                      time: formatCountdown(rotation.secondsUntilNextRotation),
                    })}
                  </span>
                </p>`
              : html`<p class="text-sm text-white/60">
                  ${translateText("home_modes.coming_soon_note")}
                </p>`
          }
          <button
            data-mode=${mode.id}
            @click=${() => this.enterMode(mode)}
            ?disabled=${!mode.available || this.startingModeId !== null}
            class="w-full rounded-lg px-4 py-3 text-base font-bold uppercase tracking-wider transition-all duration-200 ${
              mode.available
                ? "bg-teal-600 text-white hover:bg-teal-500 active:bg-teal-700 disabled:opacity-60"
                : "cursor-not-allowed bg-white/10 text-white/50"
            }"
          >
            ${
              !mode.available
                ? translateText("home_modes.coming_soon")
                : starting
                  ? translateText("home_modes.starting")
                  : translateText("home_modes.enter")
            }
          </button>
        </div>
      </article>
    `;
  }

  render() {
    return html`
      <section class="flex w-full flex-col gap-4 px-4 sm:px-0">
        <header class="flex flex-col gap-1 pt-2">
          <h1
            class="text-3xl font-extrabold uppercase tracking-wide text-white lg:text-4xl"
          >
            ${GAME_NAME}
          </h1>
          <p
            class="max-w-2xl text-sm leading-relaxed text-white/70 lg:text-base"
          >
            ${translateText("home_modes.subtitle")}
          </p>
          <p
            class="mt-1 flex w-fit items-center gap-2 rounded-full border border-emerald-400/40 bg-emerald-400/10 px-3 py-1 text-sm font-medium text-emerald-200"
          >
            <span
              class="inline-block size-2 rounded-full bg-emerald-400"
              aria-hidden="true"
            ></span>
            ${translateText("home_modes.always_open")}
          </p>
        </header>

        <div class="grid gap-4 md:grid-cols-3">
          ${OFFICIAL_MODES.map((mode) => this.renderModeCard(mode))}
        </div>

        <div
          class="flex flex-wrap items-center gap-x-4 gap-y-2 pb-1 text-sm text-white/60"
        >
          <button
            data-action="custom-game"
            @click=${this.openCustomGame}
            class="rounded-lg border border-teal-100/15 bg-[#0a1a24]/90 px-4 py-2 font-semibold uppercase tracking-wider text-white transition-all duration-200 hover:border-teal-300/40 hover:brightness-125 active:brightness-95"
          >
            ${translateText("home_modes.custom_game")}
          </button>
          <span>${translateText("home_modes.multiplayer_below")}</span>
        </div>
      </section>
    `;
  }
}
