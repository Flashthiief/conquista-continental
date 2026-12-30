// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  hideMenuChrome,
  menuChromeIsTornDown,
  restoreMenuChrome,
} from "../src/client/MenuChrome";

// OPE-255: the gate is keyed on "did we tear the chrome down?" rather than
// on any separate signal that happens to correlate. The teardown runs in
// `prestart.then(...)` while `setInGameSignal(true)` runs later in
// `join.then(...)`; a leave inside that prestart->start window must still
// restore. (The ad slots this used to hide/restore are gone; the flag
// remains for Main's leave/restore paths.)

afterEach(() => {
  document.body.classList.remove("in-game");
  restoreMenuChrome();
});

describe("menuChromeIsTornDown", () => {
  it("is false at the menu, so a pre-start leave restores nothing", () => {
    expect(menuChromeIsTornDown()).toBe(false);
  });

  it("is true as soon as the chrome is hidden", () => {
    hideMenuChrome();
    expect(menuChromeIsTornDown()).toBe(true);
  });

  it("is true during the prestart->start window, before any in-game signal", () => {
    hideMenuChrome();
    expect(document.body.classList.contains("in-game")).toBe(false);
    expect(menuChromeIsTornDown()).toBe(true);
  });

  it("is false again once the chrome has been restored", () => {
    hideMenuChrome();
    restoreMenuChrome();
    expect(menuChromeIsTornDown()).toBe(false);
  });

  it("does not consult the in-game class", () => {
    document.body.classList.add("in-game");
    expect(menuChromeIsTornDown()).toBe(false);
  });

  it("hide/restore are idempotent", () => {
    hideMenuChrome();
    hideMenuChrome();
    expect(menuChromeIsTornDown()).toBe(true);
    restoreMenuChrome();
    restoreMenuChrome();
    expect(menuChromeIsTornDown()).toBe(false);
  });
});
