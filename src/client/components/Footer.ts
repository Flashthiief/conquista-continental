import { LitElement, html, nothing } from "lit";
import { customElement, state } from "lit/decorators.js";
import {
  composeVersionDisplay,
  desktopVersion,
  isSteamShell,
} from "../DesktopShell";
import { currentGameVersion } from "../GameVersion";
import { translateText } from "../Translate";

@customElement("page-footer")
export class Footer extends LitElement {
  // Per instance, not at module scope: currentGameVersion reads
  // BOOTSTRAP_CONFIG, which the server injects into the page and which is not
  // guaranteed to exist at the moment this module is first imported.
  private readonly gameVersion = currentGameVersion();

  // Starts as the game version alone and gains the shell version once the
  // bridge answers, so the line is never blank while that call is in flight.
  @state() private versionLabel = this.gameVersion;

  createRenderRoot() {
    return this;
  }

  connectedCallback() {
    super.connectedCallback();
    // desktopVersion() resolves null off the desktop shell and on its own
    // timeout, so this can only ever leave the label as-is or extend it.
    void desktopVersion().then((shellVersion) => {
      this.versionLabel = composeVersionDisplay(this.gameVersion, shellVersion);
    });
  }

  render() {
    // Scaled to 3/4 on compact screens (styles.css), like the nav bar, from sm
    // up so phones keep their full-size footer.
    return html`
      <footer
        class="[.in-game_&]:hidden bg-[#10161a]/95 flex flex-col items-center justify-center gap-1 pt-2 pb-3 text-white/50 w-full border-t border-[#c9a86a]/15 shrink-0 relative z-50 sm:compact:[zoom:0.75]"
      >
        ${
          isSteamShell()
            ? html`<div class="footer-version text-xs text-center px-4">
                ${this.versionLabel}
              </div>`
            : nothing
        }
        <div
          class="text-xs flex flex-wrap items-center justify-center gap-x-4 gap-y-1 px-4"
        >
          <a
            href="/terms-of-service.html"
            data-i18n="main.terms_of_service"
            target="_blank"
            class="hover:text-white transition-colors"
          ></a>
          <span data-i18n="main.copyright"></span>
          <a
            href="/privacy-policy.html"
            data-i18n="main.privacy_policy"
            target="_blank"
            class="hover:text-white transition-colors"
          ></a>
        </div>
        <!-- AGPL credit: Warfront Diplomacy is built on OpenFront. Kept
             small in the footer; the link is the upstream source. -->
        <p class="px-4 text-center text-[11px] text-white/35">
          ${translateText("home_modes.credit")} ·
          <a
            href="https://github.com/openfrontio/OpenFrontIO"
            target="_blank"
            rel="noopener noreferrer"
            data-i18n-title="main.github"
            class="underline decoration-white/25 underline-offset-2 hover:text-white/70"
            >github.com/openfrontio/OpenFrontIO</a
          >
        </p>
        <!-- Single instance: translateText() resolves the active language via
             document.querySelector("lang-selector"), so a second one would
             shadow it. -->
        <lang-selector
          class="absolute right-4 top-3 lg:top-1/2 lg:-translate-y-1/2"
        ></lang-selector>
      </footer>
    `;
  }
}
