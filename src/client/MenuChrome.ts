/**
 * Whether the menu chrome has been torn down for a starting game and not
 * yet put back. (This used to also hide/restore the homepage ad slots;
 * the ads are gone, the flag remains because Main's leave/restore paths
 * and the Jingle Jam banner key off it.)
 *
 * The gate is keyed on the teardown ITSELF rather than on any separate
 * signal that happens to correlate with it. That distinction is
 * load-bearing: the teardown runs in `prestart.then(...)`, while
 * setInGameSignal(true) runs later in `join.then(...)`. For multiplayer
 * those are two distinct server messages with a real gap between them
 * while terrain loads — the "prestart->start window" ClientGameRunner
 * names. A leave inside that window found the chrome torn down but the
 * `in-game` body class never set, so keying on the class restored
 * nothing (OPE-255). Keying on the teardown makes the gate true for
 * exactly as long as there is something to undo, whatever the join
 * lifecycle is doing.
 */
let tornDown = false;

export function menuChromeIsTornDown(): boolean {
  return tornDown;
}

/** Mark the menu chrome torn down for a game that is starting. */
export function hideMenuChrome(): void {
  tornDown = true;
}

/** Mark the menu chrome restored (the player is back on the menu). */
export function restoreMenuChrome(): void {
  tornDown = false;
}
