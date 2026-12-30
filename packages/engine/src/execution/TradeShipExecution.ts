import { TileRef } from "@openfront/engine-api/game/GameMap";
import { MessageType, UnitType } from "@openfront/engine-api/game/GameTypes";
import { renderNumber } from "@openfront/engine-lib/Format";
import { GENERAL_XP_AWARDS } from "@openfront/engine-lib/General";
import {
  zInt,
  zPlayerRef,
  zRef,
  zTile,
} from "@openfront/engine-lib/snapshot/SnapshotType";
import { findClosestBy } from "@openfront/engine-lib/Util";
import { z } from "zod";
import { Execution, Game, Player, Unit } from "../game/Game";
import { WaterPathFinder } from "../pathfinding/PathFinder";
import { PathStatus } from "../pathfinding/types";
import { execSnapshotType } from "../snapshot/ExecutionSnapshot";
import {
  restoreWaterPathFinder,
  WaterPathFinderSchema,
  waterPathFinderState,
} from "../snapshot/PathfinderSnapshots";
import type {
  ExecRecord,
  SnapshotReader,
  SnapshotWriter,
} from "../snapshot/SnapshotContext";

export class TradeShipExecution implements Execution {
  private active = true;
  private mg: Game;
  private tradeShip: Unit | undefined;
  private wasCaptured = false;
  private pathFinder: WaterPathFinder;
  private tilesTraveled = 0;
  private motionPlanId = 1;
  private motionPlanDst: TileRef | null = null;
  /** Returning to origin because a blockade closed the route:
   *  arrival pays ZERO gold (29/12j, lost voyage). */
  private returningBlocked = false;
  /** Cached blockade-avoiding route (tiles left to sail). */
  private detourPath: TileRef[] | null = null;
  private detourDst: TileRef | null = null;
  private detourComputedTick = -10_000;
  /** Perf (29/12 freeze): route-crosses-blockade verdict cache. */
  private routeCrossesCache: boolean | null = null;
  private routeCrossesTick = -10_000;
  /** Blocker set the cached detour was computed against. */
  private detourBlockersKey = "";
  /** Detour A* computations this tick, shared game-wide: when a
   *  line forms, every merchant on the route used to recompute its
   *  detour in the SAME tick (freeze on clicking defensive line,
   *  29/12l). Budget spreads them over a few ticks; waiting
   *  merchants hold position. Deterministic: execution order is. */
  private static detourBudget = new WeakMap<
    Game,
    { tick: number; count: number }
  >();
  /** Anchored destroyers, shared by every merchant for one tick.
   *  Keyed by game: the old single static slot leaked one game's
   *  blockers into another game running at the same tick. */
  private static anchoredCache = new WeakMap<
    Game,
    { tick: number; units: Unit[] }
  >();

  constructor(
    private origOwner: Player,
    private srcPort: Unit,
    private _dstPort: Unit,
  ) {}

  init(mg: Game, ticks: number): void {
    this.mg = mg;
    const stagger = mg.nextShipStagger("tradeShip");
    this.pathFinder = new WaterPathFinder(mg, stagger, true); // memoized: port tile to port tile repeats
  }

  tick(ticks: number): void {
    if (this.pathFinder.rebuilt) {
      this.motionPlanDst = null; // Force motion plan re-recording
    }

    if (this.tradeShip === undefined) {
      const spawn = this.origOwner.canBuild(
        UnitType.TradeShip,
        this.srcPort.tile(),
      );
      if (spawn === false) {
        console.warn(`cannot build trade ship`);
        this.active = false;
        return;
      }
      this.tradeShip = this.origOwner.buildUnit(UnitType.TradeShip, spawn, {
        targetUnit: this._dstPort,
        lastSetSafeFromPirates: ticks,
      });
      this.mg.stats().boatSendTrade(this.origOwner, this._dstPort.owner());
    }

    if (!this.tradeShip.isActive()) {
      this.active = false;
      return;
    }

    const tradeShipOwner = this.tradeShip.owner();
    const dstPortOwner = this._dstPort.owner();
    // Capture (owner change) comes from a normal warship hunting
    // the ship down (WarshipExecution.huntDownTradeShip) or, since
    // 29/12j, from a destroyer anchored in a defensive line whose
    // blockade the merchant crossed. Other specials — submarine,
    // carrier, plane, free-sailing destroyer — may sink a trade
    // ship but never capture one.
    if (this.wasCaptured !== true && this.origOwner !== tradeShipOwner) {
      // Store as variable in case ship is recaptured by previous owner
      this.wasCaptured = true;
      this.mg.displayMessage(
        "events_display.trade_ship_captured",
        MessageType.UNIT_DESTROYED,
        this.origOwner.id(),
        undefined,
        { name: tradeShipOwner.displayName() },
        this.tradeShip.id(),
        tradeShipOwner.id(),
      );
    }

    // If a player captures another player's port while trading we should delete
    // the ship.
    if (
      !this.returningBlocked &&
      dstPortOwner.id() === this.srcPort.owner().id()
    ) {
      this.tradeShip.delete(false);
      this.active = false;
      return;
    }

    if (
      !this.wasCaptured &&
      (!this._dstPort.isActive() || !tradeShipOwner.canTrade(dstPortOwner))
    ) {
      this.tradeShip.delete(false);
      this.active = false;
      return;
    }

    const curTile = this.tradeShip.tile();

    if (
      this.wasCaptured &&
      (tradeShipOwner !== dstPortOwner || !this._dstPort.isActive())
    ) {
      const myComponent = this.mg.getWaterComponent(curTile);
      const nearestPort = findClosestBy(
        tradeShipOwner.units(UnitType.Port),
        (port) => this.mg.manhattanDist(port.tile(), curTile),
        (port) =>
          port.isActive() &&
          !port.isMarkedForDeletion() &&
          !port.isUnderConstruction() &&
          myComponent !== null &&
          this.mg.hasWaterComponent(port.tile(), myComponent),
      );
      if (nearestPort === null) {
        this.tradeShip.delete(false);
        this.active = false;
        return;
      } else {
        this._dstPort = nearestPort;
        this.tradeShip.setTargetUnit(this._dstPort);
        // Plan-driven units don't emit per-tick unit updates, so force a sync for the new target.
        this.tradeShip.touch();
      }
    }

    if (curTile === this.dstPort()) {
      this.complete();
      return;
    }

    const dst = this._dstPort.tile();
    // Naval blockade (29/12j): a defensive line blocks passage
    // for everyone except allies. Merchants route AROUND the
    // blockade radius; if no route exists (blockade closing a
    // river mouth), the ship returns to its origin port and the
    // voyage pays zero. War enemies that still cross are
    // captured by the line destroyer itself.
    const blockadeStep = this.blockadeStep(curTile, dst);
    if (blockadeStep === "complete") {
      this.complete();
      return;
    }
    if (blockadeStep !== null) {
      if (this.mg.isWater(blockadeStep) && this.mg.isShoreline(blockadeStep)) {
        this.tradeShip.setSafeFromPirates();
      }
      this.tradeShip.move(blockadeStep);
      this.tilesTraveled++;
      return;
    }
    const result = this.pathFinder.next(curTile, dst);

    switch (result.status) {
      case PathStatus.NEXT:
        if (dst !== this.motionPlanDst) {
          this.motionPlanId++;
          const from = result.node;
          const path = this.pathFinder.pathForTraversal(from, dst);

          this.mg.recordMotionPlan({
            kind: "grid",
            unitId: this.tradeShip.id(),
            planId: this.motionPlanId,
            startTick: ticks + 1,
            ticksPerStep: 1,
            path,
          });
          this.motionPlanDst = dst;
        }
        // Update safeFromPirates status
        if (this.mg.isWater(result.node) && this.mg.isShoreline(result.node)) {
          this.tradeShip.setSafeFromPirates();
        }
        this.tradeShip.move(result.node);
        this.tilesTraveled++;
        break;
      case PathStatus.COMPLETE:
        this.complete();
        return;
      case PathStatus.NOT_FOUND:
        console.warn("captured trade ship cannot find route");
        if (this.tradeShip.isActive()) {
          this.tradeShip.delete(false);
        }
        this.active = false;
        return;
    }
  }

  /**
   * Merchant gold rule (Matheus, 29/12f): sinking a trade ship pays
   * the sinker ZERO gold — bomber, carrier plane, torpedo, mine,
   * nuke, shell, all of them. The only piracy payout is here: a
   * normal warship (or a defensive-line blockade destroyer,
   * 29/12j) captures the ship and the captured ship reaches the
   * captor's port. Audit 29/12f: no kill-reward gold exists anywhere
   * else in the engine; this comment + tests/BomberMerchant29 lock
   * the rule in.
   */
  private complete() {
    this.active = false;
    this.tradeShip!.delete(false);
    if (this.returningBlocked) {
      // Blocked voyage returned to origin: no arrival, no gold
      // for anyone (29/12j). The port economy is untouched; the
      // next merchant spawns on the normal schedule.
      return;
    }
    const gold = this.mg
      .config()
      .tradeShipGold(this.tilesTraveled, this.tradeShip!.owner());

    if (this.wasCaptured && this.tradeShip!.owner() === this.origOwner) {
      // Retaken by its original owner: the payout stands, but nobody pirated it.
      this.origOwner.addGold(gold, this._dstPort.tile());
    } else if (this.wasCaptured) {
      this.tradeShip!.owner().addGold(gold, this._dstPort.tile());
      this.tradeShip!.owner().addPiracyGold(gold);
      this.mg.displayMessage(
        "events_display.received_gold_from_captured_ship",
        MessageType.CAPTURED_ENEMY_UNIT,
        this.tradeShip!.owner().id(),
        gold,
        {
          gold: renderNumber(gold),
          name: this.origOwner.displayName(),
        },
        undefined,
        this.origOwner.id(),
      );
      // Record stats
      this.mg
        .stats()
        .boatCapturedTrade(this.tradeShip!.owner(), this.origOwner, gold);
    } else {
      // General trade bonus (fatia 4) applies per recipient: each port
      // owner's class/talents scale their own share.
      const srcGold = tradeGoldWithGeneralBonus(this.srcPort.owner(), gold);
      const dstGold = tradeGoldWithGeneralBonus(this._dstPort.owner(), gold);
      this.srcPort.owner().addGold(srcGold, this.srcPort.tile());
      this._dstPort.owner().addGold(dstGold, this._dstPort.tile());
      this.srcPort.owner().addTradeGold(srcGold);
      this._dstPort.owner().addTradeGold(dstGold);
      this.srcPort
        .owner()
        .awardGeneralXp(GENERAL_XP_AWARDS.tradeShipArrival, "trade");
      this._dstPort
        .owner()
        .awardGeneralXp(GENERAL_XP_AWARDS.tradeShipArrival, "trade");
      // Record stats
      this.mg
        .stats()
        .boatArriveTrade(this.srcPort.owner(), this._dstPort.owner(), gold);
    }
    return;
  }

  isActive(): boolean {
    return this.active;
  }

  activeDuringSpawnPhase(): boolean {
    return false;
  }

  /** Anchored non-ally destroyers whose blockade this merchant
   *  must not cross (allies pass free; everyone else is blocked,
   *  peace or war). */
  private blockers(): Unit[] {
    // Perf: hundreds of merchants used to each scan every player and
    // destroyer every tick. The anchored list is computed once per
    // tick for the whole game; friendliness is a cheap filter.
    const tick = this.mg.ticks();
    let cache = TradeShipExecution.anchoredCache.get(this.mg);
    if (cache === undefined || cache.tick !== tick) {
      const units: Unit[] = [];
      for (const player of this.mg.players()) {
        for (const d of player.units(UnitType.Destroyer)) {
          if (
            d.isActive() &&
            d.warshipState().defensiveLineAnchor !== undefined
          ) {
            units.push(d);
          }
        }
      }
      cache = { tick, units };
      TradeShipExecution.anchoredCache.set(this.mg, cache);
    }
    if (cache.units.length === 0) return cache.units;
    const owner = this.tradeShip!.owner();
    return cache.units.filter(
      (d) => d.owner() !== owner && !owner.isFriendly(d.owner()),
    );
  }

  private insideBlockade(tile: TileRef, blockers: Unit[]): boolean {
    const r = this.mg.config().destroyerBlockadeRadius();
    const tx = this.mg.x(tile);
    const ty = this.mg.y(tile);
    return blockers.some((d) => {
      const dx = this.mg.x(d.tile()) - tx;
      if (dx > r || dx < -r) return false;
      const dy = this.mg.y(d.tile()) - ty;
      return dy <= r && dy >= -r && dx * dx + dy * dy <= r * r;
    });
  }

  /**
   * Blockers whose disc can actually intersect a detour around the
   * cur->target corridor (segment distance <= blockade radius +
   * detour slack). Perf (29/12 noite, "jogo lento online"): the
   * detour cache key and the A* blocked-check used EVERY anchored
   * destroyer in the world, so a bot anchoring a line on the other
   * side of the map invalidated every detouring merchant's cached
   * route and each A* expansion tested every blocker — in the
   * 6000-tick world profile TradeShipExecution was 58.6% of tick
   * time, avoidingPath alone 30.9%. A disc farther than this from
   * the corridor cannot be crossed by the detour; the next-step
   * guard in blockadeStep still checks all blockers before the
   * ship actually steps anywhere.
   */
  private relevantBlockers(
    curTile: TileRef,
    target: TileRef,
    blockers: Unit[],
  ): Unit[] {
    if (blockers.length <= 1) return blockers;
    const r = this.mg.config().destroyerBlockadeRadius() + 96;
    const ax = this.mg.x(curTile);
    const ay = this.mg.y(curTile);
    const dx = this.mg.x(target) - ax;
    const dy = this.mg.y(target) - ay;
    const lenSq = dx * dx + dy * dy || 1;
    return blockers.filter((d) => {
      const px = this.mg.x(d.tile()) - ax;
      const py = this.mg.y(d.tile()) - ay;
      const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
      const ex = px - t * dx;
      const ey = py - t * dy;
      return ex * ex + ey * ey <= r * r;
    });
  }

  /**
   * One step of blockade-aware sailing. Returns a tile to move
   * to, "complete" when the blocked return reached origin, or
   * null to sail the normal route (no blockade in the way).
   */
  private blockadeStep(
    curTile: TileRef,
    dst: TileRef,
  ): TileRef | "complete" | null {
    if (this.wasCaptured) return null;
    const blockers = this.blockers();
    if (blockers.length === 0) return null;

    // Already inside a blockade radius (line formed on top of
    // us, or the origin port itself is blockaded): the avoiding
    // search below cannot leave the disc, so the ship returns
    // home unpaid instead of sailing through. Peace is never
    // captured; war capture is the destroyer's own decision.

    const target = this.returningBlocked ? this.srcPort.tile() : dst;
    if (curTile === target) {
      return this.returningBlocked ? "complete" : null;
    }

    // Does the normal route cross a blockade? Only then detour.
    // Perf: this used to rebuild the full route for every merchant
    // every tick whenever ANY destroyer was anchored anywhere —
    // the freeze Matheus reported. Now: a geometric pre-check
    // (blocker disc vs the straight ship->dst segment, with slack
    // for route curvature) skips distant blockades entirely, and
    // the exact verdict is cached, staggered per merchant.
    if (!this.returningBlocked && this.detourPath === null) {
      const r = this.mg.config().destroyerBlockadeRadius() + 24;
      const ax = this.mg.x(curTile);
      const ay = this.mg.y(curTile);
      const bx = this.mg.x(dst);
      const by = this.mg.y(dst);
      const dx = bx - ax;
      const dy = by - ay;
      const lenSq = dx * dx + dy * dy || 1;
      const nearRoute = blockers.some((d) => {
        const px = this.mg.x(d.tile()) - ax;
        const py = this.mg.y(d.tile()) - ay;
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
        const ex = px - t * dx;
        const ey = py - t * dy;
        return ex * ex + ey * ey <= r * r;
      });
      if (!nearRoute) return null;
      const stagger = (this.tradeShip?.id() ?? 0) % 30;
      if (this.routeCrossesCache === null) {
        // First verdict after a line forms: stagger by ship id so
        // a whole convoy does not pathfind in the same tick. Hold
        // position until our slot (peace is never captured).
        if ((this.mg.ticks() + stagger) % 30 !== 0) return curTile;
      }
      if (
        this.routeCrossesCache === null ||
        this.mg.ticks() - this.routeCrossesTick >= 30 + stagger
      ) {
        this.routeCrossesTick = this.mg.ticks();
        const route = this.pathFinder.findPath(curTile, dst);
        this.routeCrossesCache =
          route !== null &&
          route.some((t) => t !== dst && this.insideBlockade(t, blockers));
      }
      if (!this.routeCrossesCache) return null;
    }

    // (Re)compute the avoiding route only when exhausted, the
    // target changed, or the RELEVANT blocker set changed. The old
    // every-100-ticks recompute made every detouring merchant
    // re-run A* in sync — freeze, unfreeze, freeze again (29/12l);
    // keying on every anchored destroyer worldwide (29/12 noite)
    // did the same whenever any bot anchored anywhere. The key
    // uses the anchor tile, not the current tile: a destroyer
    // still sailing to its station changed tile every tick and
    // invalidated every detour each tick. The next-step guard
    // below still refuses to step into any real blockade radius.
    const relevant = this.relevantBlockers(curTile, target, blockers);
    const blockersKey = relevant
      .map((d) => `${d.id()}@${d.warshipState().defensiveLineAnchor}`)
      .join(",");
    // A computed detour stays valid while it lasts: the relevant
    // set changes as the merchant itself sails (the corridor
    // segment moves), and keying staleness on it recomputed the
    // tile-level A* every few ticks per merchant (302 of 763
    // searches in the 29/12 noite profile). A new line forming on
    // the detour is caught by the next-step guard below, which
    // drops the path and recomputes; a line that left only means
    // a slightly longer detour until the staggered age limit.
    const detourAgeLimit = 300 + ((this.tradeShip?.id() ?? 0) % 300);
    const stale =
      this.detourPath === null ||
      this.detourPath.length === 0 ||
      this.detourDst !== target ||
      this.mg.ticks() - this.detourComputedTick >= detourAgeLimit;
    if (stale) {
      if (!this.claimDetourBudget()) return curTile; // hold a tick
      this.detourComputedTick = this.mg.ticks();
      this.detourDst = target;
      this.detourBlockersKey = blockersKey;
      this.detourPath = this.avoidingPath(curTile, target, relevant);
      if (this.detourPath === null && !this.returningBlocked) {
        // No way through: return to origin, unpaid.
        this.returningBlocked = true;
        this._dstPort = this.srcPort;
        this.tradeShip!.setTargetUnit(this.srcPort);
        this.tradeShip!.touch();
        this.motionPlanDst = null;
        this.detourDst = this.srcPort.tile();
        this.detourPath = this.avoidingPath(
          curTile,
          this.srcPort.tile(),
          this.relevantBlockers(curTile, this.srcPort.tile(), blockers),
        );
        if (this.detourPath === null) {
          // Even the way home is inside the radius: sail home by
          // the normal route (peace cannot be captured).
          return null;
        }
      }
      if (this.detourPath === null) return null;
    }
    const path = this.detourPath!;
    while (path.length > 0 && path[0] === curTile) path.shift();
    const next = path[0];
    if (next === undefined) {
      this.detourPath = null;
      return curTile === target && this.returningBlocked ? "complete" : null;
    }
    // Never step into the radius (blockade may have moved/formed).
    if (next !== target && this.insideBlockade(next, blockers)) {
      this.detourPath = null;
      this.detourComputedTick = -10_000;
      return curTile; // hold one tick, recompute next tick
    }
    path.shift();
    this.motionPlanDst = null;
    return next;
  }

  private claimDetourBudget(): boolean {
    const tick = this.mg.ticks();
    let budget = TradeShipExecution.detourBudget.get(this.mg);
    if (budget === undefined || budget.tick !== tick) {
      budget = { tick, count: 0 };
      TradeShipExecution.detourBudget.set(this.mg, budget);
    }
    // One tile-level A* per tick game-wide (was 2): a single
    // search can still expand tens of thousands of tiles, and two
    // in one tick was the p99 spike in the 29/12 noite profile.
    // Waiting merchants hold position one extra tick.
    if (budget.count >= 1) return false;
    budget.count++;
    return true;
  }

  /** A* over water avoiding blockade discs. Null: no route.
   *  Binary-heap open list: the old linear scan + splice was
   *  quadratic in expansions and froze the game for over a second
   *  when a defensive line formed on a busy route (29/12l). */
  private avoidingPath(
    from: TileRef,
    to: TileRef,
    blockers: Unit[],
  ): TileRef[] | null {
    const mg = this.mg;
    // Blocker discs precomputed once: the old blocked() called
    // insideBlockade per neighbor, which re-read config and every
    // blocker's tile/coords for each of up to 40k expansions x 8
    // neighbors (29/12 noite profile: avoidingPath 30.9% of tick).
    const radius = mg.config().destroyerBlockadeRadius();
    const radiusSq = radius * radius;
    const blockerX = blockers.map((d) => mg.x(d.tile()));
    const blockerY = blockers.map((d) => mg.y(d.tile()));
    const mapW = mg.width();
    const mapH = mg.height();
    const toX = mg.x(to);
    const toY = mg.y(to);
    // Enclosed-endpoint pre-check (29/12 noite profile: 334 of
    // ~1165 detour searches burned the full 40k-expansion cap,
    // 83% of all expansions). A defensive line anchored at/near a
    // port puts the destination port deep inside the blockade
    // disc: every neighbor tile of `to` is blocked, so no avoiding
    // route can ever enter — but tile-level A* only discovers that
    // after exploring the reachable ocean. Same for a merchant
    // whose every exit step is inside a disc. Answer null in O(8)
    // instead; the caller then returns home unpaid, as before.
    const insideDisc = (x: number, y: number): boolean => {
      for (let i = 0; i < blockerX.length; i++) {
        const bx = blockerX[i] - x;
        if (bx > radius || bx < -radius) continue;
        const by = blockerY[i] - y;
        if (by <= radius && by >= -radius && bx * bx + by * by <= radiusSq) {
          return true;
        }
      }
      return false;
    };
    const hasOpenNeighbor = (tile: TileRef, other: TileRef): boolean => {
      const tx = tile % mapW;
      const ty = (tile - tx) / mapW;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = tx + dx;
          const ny = ty + dy;
          if (nx < 0 || ny < 0 || nx >= mapW || ny >= mapH) continue;
          const n = ny * mapW + nx;
          if (n === other) return true;
          if (mg.isWater(n) && !insideDisc(nx, ny)) return true;
        }
      }
      return false;
    };
    if (!hasOpenNeighbor(to, from) || !hasOpenNeighbor(from, to)) {
      return null;
    }
    const heapTile: TileRef[] = [from];
    const heapF: number[] = [0];
    const heapPush = (tile: TileRef, f: number) => {
      heapTile.push(tile);
      heapF.push(f);
      let i = heapTile.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (heapF[parent] <= heapF[i]) break;
        [heapTile[parent], heapTile[i]] = [heapTile[i], heapTile[parent]];
        [heapF[parent], heapF[i]] = [heapF[i], heapF[parent]];
        i = parent;
      }
    };
    const heapPop = (): TileRef => {
      const top = heapTile[0];
      const lastTile = heapTile.pop()!;
      const lastF = heapF.pop()!;
      if (heapTile.length > 0) {
        heapTile[0] = lastTile;
        heapF[0] = lastF;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1;
          const r = l + 1;
          let smallest = i;
          if (l < heapF.length && heapF[l] < heapF[smallest]) smallest = l;
          if (r < heapF.length && heapF[r] < heapF[smallest]) smallest = r;
          if (smallest === i) break;
          [heapTile[smallest], heapTile[i]] = [heapTile[i], heapTile[smallest]];
          [heapF[smallest], heapF[i]] = [heapF[i], heapF[smallest]];
          i = smallest;
        }
      }
      return top;
    };
    const cameFrom = new Map<TileRef, TileRef>();
    const gScore = new Map<TileRef, number>([[from, 0]]);
    const closed = new Set<TileRef>();
    let expansions = 0;
    // Neighbor offsets in the exact order the old code visited
    // them (forEachNeighbor N/S/W/E, then the four diagonals), so
    // the chosen detour path is unchanged — only its cost drops.
    const offsets: ReadonlyArray<readonly [number, number]> = [
      [0, -1],
      [0, 1],
      [-1, 0],
      [1, 0],
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ];
    while (heapTile.length > 0) {
      const cur = heapPop();
      if (closed.has(cur)) continue;
      closed.add(cur);
      if (cur === to) {
        const path: TileRef[] = [];
        let t: TileRef | undefined = to;
        while (t !== undefined && t !== from) {
          path.push(t);
          t = cameFrom.get(t);
        }
        path.reverse();
        return path;
      }
      // Bounded search: an impossible detour must not freeze a tick.
      if (++expansions > 40_000) return null;
      const cx = cur % mapW;
      const cy = (cur - cx) / mapW;
      const g = (gScore.get(cur) ?? Infinity) + 1;
      for (const [dx, dy] of offsets) {
        const nx = cx + dx;
        const ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= mapW || ny >= mapH) continue;
        const n = ny * mapW + nx;
        if (closed.has(n)) continue;
        if (n !== to && !mg.isWater(n)) continue;
        if (n !== to && n !== from) {
          let blocked = false;
          for (let i = 0; i < blockerX.length; i++) {
            const bx = blockerX[i] - nx;
            if (bx > radius || bx < -radius) continue;
            const by = blockerY[i] - ny;
            if (
              by <= radius &&
              by >= -radius &&
              bx * bx + by * by <= radiusSq
            ) {
              blocked = true;
              break;
            }
          }
          if (blocked) continue;
        }
        if (g < (gScore.get(n) ?? Infinity)) {
          gScore.set(n, g);
          cameFrom.set(n, cur);
          heapPush(n, g + Math.abs(nx - toX) + Math.abs(ny - toY));
        }
      }
    }
    return null;
  }

  dstPort(): TileRef {
    return this._dstPort.tile();
  }

  snapshot(w: SnapshotWriter): ExecRecord {
    return TradeShipExecutionSnapshot.write({
      active: this.active,
      initialized: this.mg !== undefined,
      tradeShip: this.tradeShip === undefined ? null : w.unit(this.tradeShip),
      wasCaptured: this.wasCaptured,
      pathFinder:
        this.pathFinder === undefined
          ? null
          : waterPathFinderState(this.pathFinder),
      tilesTraveled: this.tilesTraveled,
      motionPlanId: this.motionPlanId,
      motionPlanDst: this.motionPlanDst,
      returningBlocked: this.returningBlocked,
      origOwner: w.player(this.origOwner),
      srcPort: w.unit(this.srcPort),
      dstPort: w.unit(this._dstPort),
    });
  }

  restoreSnapshot(s: TradeShipExecutionState, r: SnapshotReader): void {
    this.active = s.active;
    if (s.initialized) this.mg = r.game;
    this.tradeShip = s.tradeShip === null ? undefined : r.unit(s.tradeShip);
    this.wasCaptured = s.wasCaptured;
    if (s.pathFinder !== null) {
      this.pathFinder = restoreWaterPathFinder(r.game, s.pathFinder);
    }
    this.tilesTraveled = s.tilesTraveled;
    this.motionPlanId = s.motionPlanId;
    this.motionPlanDst = s.motionPlanDst;
    this.returningBlocked = s.returningBlocked ?? false;
    this.origOwner = r.player(s.origOwner);
    this.srcPort = r.unit(s.srcPort);
    this._dstPort = r.unit(s.dstPort);
  }
}

const TradeShipExecutionStateSchema = z.object({
  active: z.boolean(),
  initialized: z.boolean(),
  tradeShip: zRef().nullable(),
  wasCaptured: z.boolean(),
  /** Null before init(). */
  pathFinder: WaterPathFinderSchema.nullable(),
  tilesTraveled: zInt(),
  motionPlanId: zInt(),
  motionPlanDst: zTile().nullable(),
  returningBlocked: z.boolean().optional(),
  origOwner: zPlayerRef(),
  srcPort: zRef(),
  dstPort: zRef(),
});
type TradeShipExecutionState = z.infer<typeof TradeShipExecutionStateSchema>;

export const TradeShipExecutionSnapshot = execSnapshotType({
  name: "TradeShip",
  version: 1,
  schema: TradeShipExecutionStateSchema,
  cls: () => TradeShipExecution,
});

/** Trade-ship gold scaled by the recipient general's trade bonus. */
function tradeGoldWithGeneralBonus(owner: Player, gold: bigint): bigint {
  const percent = owner.generalEffects().tradePercent;
  if (percent === 0) return gold;
  return (gold * BigInt(100 + percent)) / 100n;
}
