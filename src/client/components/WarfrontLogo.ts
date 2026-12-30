import { html, LitElement } from "lit";
import { customElement, property } from "lit/decorators.js";
import { GAME_NAME } from "../GameModes";

/**
 * Warfront Diplomacy wordmark: a treaty-diamond mark (two facing chevrons
 * inside a diamond — fronts meeting at a negotiating table) plus plain
 * text. Inline SVG + system fonts only: no image download, nothing heavy
 * for low-memory PCs, and no portrait/mascot.
 */
@customElement("warfront-logo")
export class WarfrontLogo extends LitElement {
  /** "nav" is the compact two-line lockup; "bar" is one line for phones. */
  @property({ type: String }) variant: "nav" | "bar" = "nav";

  createRenderRoot() {
    return this;
  }

  render() {
    const bar = this.variant === "bar";
    return html`
      <span
        class="flex items-center ${bar ? "gap-2" : "gap-2.5"}"
        role="img"
        aria-label=${GAME_NAME}
      >
        <svg
          viewBox="0 0 48 48"
          class="${bar ? "size-8" : "size-10"} shrink-0 text-[#c9a86a]"
          fill="none"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linejoin="round"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M24 4 L44 24 L24 44 L4 24 Z" />
          <path d="M14 16 L22 24 L14 32" />
          <path d="M34 16 L26 24 L34 32" />
        </svg>
        ${
          bar
            ? html`<span
                class="whitespace-nowrap text-[15px] font-extrabold uppercase tracking-[0.14em] text-[#ece5d3]"
                >Warfront
                <span class="font-semibold text-[#c9a86a]">Diplomacy</span>
              </span>`
            : html`<span class="flex flex-col items-start leading-none">
                <span
                  class="text-[19px] font-extrabold uppercase tracking-[0.18em] text-[#ece5d3]"
                  >Warfront</span
                >
                <span
                  class="mt-1 text-[11px] font-semibold uppercase tracking-[0.42em] text-[#c9a86a]"
                  >Diplomacy</span
                >
              </span>`
        }
      </span>
    `;
  }
}
