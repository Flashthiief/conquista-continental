// Where the homepage XP booster card sits: the spot the player dragged it to
// and which half of the window that is.

export type Side = "left" | "right";

/**
 * Where the player dragged the card: the half of the window it's in, its
 * distance from that side's edge, and from the bottom. Measured from its own
 * side, so opening the card grows it inwards and up from the ring.
 */
export type Position = { side: Side; x: number; bottom: number };

/**
 * Where the card shows on wider screens: floating in its corner, or in the
 * page under the game modes. (The column placement was for when a homepage
 * ad covered the corner; with the ads gone the card stays in its corner.)
 */
export type Placement = "corner" | "column";

const POSITION_KEY = "xpBoosterCardPosition";
// Kept this far inside the window.
const EDGE_PX = 8;

export function readPosition(): Position | null {
  try {
    const p = JSON.parse(
      localStorage.getItem(POSITION_KEY) ?? "null",
    ) as Partial<Position> | null;
    if (
      p !== null &&
      typeof p === "object" &&
      (p.side === "left" || p.side === "right") &&
      typeof p.x === "number" &&
      typeof p.bottom === "number"
    ) {
      return { side: p.side, x: p.x, bottom: p.bottom };
    }
  } catch {
    // Unreadable: back to the default spot.
  }
  return null;
}

export function savePosition(position: Position): void {
  try {
    localStorage.setItem(POSITION_KEY, JSON.stringify(position));
  } catch {
    // Storage blocked: the card stays where it was dropped for this visit.
  }
}

/** The half of the window the card's centre is in. */
export function sideOf(
  left: number,
  width: number,
  viewportWidth: number,
): Side {
  return left + width / 2 < viewportWidth / 2 ? "left" : "right";
}

/**
 * An offset from an edge, kept 8px inside the window, and 8px clear of
 * whatever takes up the first `taken` px from that edge. With no room for
 * both, staying inside the window wins.
 */
export function clampOffset(
  value: number,
  size: number,
  viewport: number,
  taken = 0,
): number {
  const max = Math.max(EDGE_PX, viewport - size - EDGE_PX);
  return Math.min(Math.max(value, taken + EDGE_PX), max);
}

/**
 * How much of the window's bottom the page footer takes up, 0 while it's
 * scrolled out of view. The footer is drawn over the card.
 */
export function footerInset(): number {
  const footer = document.querySelector("page-footer footer");
  if (footer === null) return 0;
  const { top, height } = footer.getBoundingClientRect();
  if (height === 0) return 0;
  return Math.max(0, window.innerHeight - top);
}

// Shared by the two card elements: the floating one decides, the one in the
// page follows.
let placement: Placement = "corner";
const listeners = new Set<(p: Placement) => void>();

export function currentPlacement(): Placement {
  return placement;
}

export function setPlacement(next: Placement): void {
  if (next === placement) return;
  placement = next;
  for (const listener of listeners) listener(next);
}

/** Calls `fn` on each change; returns a function that stops it. */
export function onPlacement(fn: (p: Placement) => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
