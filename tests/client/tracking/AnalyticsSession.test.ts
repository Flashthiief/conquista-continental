import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EventTracker,
  type AnalyticsEvent,
  type EventsBody,
  type SendResult,
} from "../../../src/client/tracking/Analytics";
import {
  AnalyticsSession,
  firstSession,
  isRevisit,
  sessionEntry,
} from "../../../src/client/tracking/AnalyticsSession";

const HOST = "openfront.io";

describe("sessionEntry", () => {
  const entry = (pathname: string, referrer = "", revisit = false) =>
    sessionEntry(pathname, referrer, HOST, null, revisit);

  it("names the portal first", () => {
    expect(sessionEntry("/game/abc", "", HOST, "crazygames", false)).toBe(
      "crazygames",
    );
    expect(sessionEntry("/", "https://discord.com/", HOST, "poki", true)).toBe(
      "poki",
    );
  });

  it("recognises join and creator links ahead of the referrer", () => {
    expect(entry("/game/abc", "https://discord.com/channels/1")).toBe(
      "join_link",
    );
    expect(entry("/w3/game/abc")).toBe("join_link");
    expect(entry("/v/abc123/w0/game/abc")).toBe("join_link");
    expect(entry("/c/CODE", "https://www.youtube.com/watch")).toBe(
      "creator_link",
    );
  });

  it("groups referrers into a fixed set", () => {
    expect(entry("/", "https://discord.com/channels/1/2")).toBe("discord");
    expect(entry("/", "https://ptb.discordapp.com/")).toBe("discord");
    expect(entry("/", "https://discord.gg/abc")).toBe("discord");
    expect(entry("/", "https://m.youtube.com/")).toBe("youtube");
    expect(entry("/", "https://youtu.be/x")).toBe("youtube");
    expect(entry("/", "https://old.reddit.com/r/x")).toBe("reddit");
    expect(entry("/", "https://www.google.com/")).toBe("search");
    expect(entry("/", "https://www.google.co.uk/")).toBe("search");
    expect(entry("/", "https://duckduckgo.com/")).toBe("search");
    expect(entry("/", "https://search.brave.com/search")).toBe("search");
    expect(entry("/", "https://example.com/some/page")).toBe("other_site");
  });

  it("is direct with no referrer", () => {
    expect(entry("/")).toBe("direct");
    expect(entry("/", "not a url")).toBe("direct");
  });

  it("is internal for a load from this site or a revisit, whatever the path", () => {
    expect(entry("/", "https://www.openfront.io/")).toBe("internal");
    expect(entry("/", "https://openfront.io/leaderboard")).toBe("internal");
    expect(entry("/w0/game/abc", "https://openfront.io/")).toBe("internal");
    expect(entry("/w0/game/abc", "https://www.google.com/", true)).toBe(
      "internal",
    );
    expect(entry("/", "", true)).toBe("internal");
  });
});

describe("isRevisit", () => {
  afterEach(() => vi.unstubAllGlobals());
  const navigation = (...types: string[]) =>
    vi.stubGlobal("performance", {
      getEntriesByType: () => types.map((type) => ({ type })),
    });

  it("is true for a reload or a Back/Forward load", () => {
    navigation("reload");
    expect(isRevisit()).toBe(true);
    navigation("back_forward");
    expect(isRevisit()).toBe(true);
  });

  it("is false for a fresh navigation or no timing entry", () => {
    navigation("navigate");
    expect(isRevisit()).toBe(false);
    navigation();
    expect(isRevisit()).toBe(false);
  });
});

describe("firstSession", () => {
  beforeEach(() => localStorage.clear());

  it("is true once per browser, then false", () => {
    expect(firstSession(localStorage)).toBe(true);
    expect(firstSession(localStorage)).toBe(false);
  });

  it("is undefined when storage throws", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
    } as unknown as Storage;
    expect(firstSession(broken)).toBeUndefined();
  });
});

describe("AnalyticsSession", () => {
  let send: ReturnType<typeof vi.fn<(b: EventsBody) => Promise<SendResult>>>;
  let tracker: EventTracker;
  let session: AnalyticsSession;
  const sent = (): AnalyticsEvent[] =>
    send.mock.calls.flatMap((c) =>
      c[0].events.map(({ event_id, client_ts, ...e }) => e as AnalyticsEvent),
    );
  const setVisibility = (state: DocumentVisibilityState) => {
    Object.defineProperty(document, "visibilityState", {
      value: state,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    send = vi.fn(async () => "ok" as const);
    tracker = new EventTracker({ send });
    session = new AnalyticsSession({
      tracker,
      entry: "discord",
      firstSession: true,
      startedAt: Date.now(),
    });
  });
  afterEach(() => {
    session.dispose();
    tracker.dispose();
    setVisibility("visible");
    vi.useRealTimers();
  });

  it("starts as soon as the player is known when ads never show", () => {
    session.playerKnown(true);
    tracker.flush();
    expect(sent()).toEqual([
      {
        event: "session_start",
        entry: "discord",
        first_session: true,
        ad_free: true,
      },
    ]);
  });

  it("only starts once", () => {
    session.playerKnown(false);
    session.playerKnown(true);
    tracker.flush();
    expect(sent()).toHaveLength(1);
  });

  it("omits what isn't known", () => {
    session.dispose();
    session = new AnalyticsSession({
      tracker,
      entry: "direct",
      firstSession: undefined,
      startedAt: Date.now(),
    });
    session.playerKnown(undefined);
    tracker.flush();
    expect(sent()).toEqual([{ event: "session_start", entry: "direct" }]);
  });

  it("ends with the seconds since the page loaded when the page is hidden", () => {
    session.playerKnown(true);
    vi.advanceTimersByTime(42_400);
    setVisibility("hidden");
    expect(sent()).toEqual([
      expect.objectContaining({ event: "session_start" }),
      { event: "session_end", seconds: 42 },
    ]);
  });

  it("counts from the start time it's given, not from when it was built", () => {
    session.dispose();
    session = new AnalyticsSession({
      tracker,
      entry: "direct",
      firstSession: false,
      startedAt: Date.now() - 8_000,
    });
    vi.advanceTimersByTime(2_000);
    window.dispatchEvent(new Event("pagehide"));
    expect(sent()).toContainEqual({ event: "session_end", seconds: 10 });
  });

  it("stops tracking hides once disposed", () => {
    session.dispose();
    window.dispatchEvent(new Event("pagehide"));
    expect(send).not.toHaveBeenCalled();
  });

  it("sends one end per hide, even when pagehide follows visibilitychange", () => {
    session.playerKnown(true);
    setVisibility("hidden");
    window.dispatchEvent(new Event("pagehide"));
    expect(sent().filter((e) => e.event === "session_end")).toHaveLength(1);
  });

  it("ends again, longer, after the page is shown and hidden again", () => {
    session.playerKnown(true);
    vi.advanceTimersByTime(10_000);
    setVisibility("hidden");
    vi.advanceTimersByTime(20_000);
    setVisibility("visible");
    setVisibility("hidden");
    expect(sent().filter((e) => e.event === "session_end")).toEqual([
      { event: "session_end", seconds: 10 },
      { event: "session_end", seconds: 30 },
    ]);
  });

  it("sends the start before the end when hidden after the player is known", () => {
    session.playerKnown(false);
    window.dispatchEvent(new Event("pagehide"));
    expect(sent()).toEqual([
      {
        event: "session_start",
        entry: "discord",
        first_session: true,
        ad_free: false,
      },
      { event: "session_end", seconds: 0 },
    ]);
  });

  it("sends the start on hide before the player is known, and not again after", () => {
    window.dispatchEvent(new Event("pagehide"));
    session.playerKnown(true);
    tracker.flush();
    expect(sent()).toEqual([
      { event: "session_start", entry: "discord", first_session: true },
      { event: "session_end", seconds: 0 },
    ]);
  });
});
