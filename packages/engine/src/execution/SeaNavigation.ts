import { TileRef } from "@openfront/engine-api/game/GameMap";
import type { Game } from "../game/Game";

/**
 * Sea-only navigation for the special naval units (submarine, destroyer,
 * aircraft carrier). Decision (Matheus, 2026-12-28): these ships are too
 * big for rivers and stay in the sea. Regular warships are unaffected.
 *
 * The terrain has no "river" bit: a river connected to the ocean is part
 * of the ocean body (isOcean is just the largest water body), and its
 * tiles look like any other shoreline water. What makes a river a river
 * is geometry: a narrow channel with land on BOTH sides. A coastal sea
 * tile has land on one side and open water on the other, so it is sea
 * even though it is shallow and shoreline. A tile is therefore a river
 * tile when, along at least one of the four axes through it, the water
 * run is at most MAX_RIVER_WIDTH tiles wide with land at both ends.
 * Small bays, fjords and harbours narrower than that count as river too:
 * a capital ship does not squeeze in there either. Wide estuaries and
 * straits wider than the limit are sea.
 *
 * "Not a river tile" alone is NOT sea, though (feedback 2026-12-29, one
 * special stuck in a river): at a channel junction a single tile can
 * have long water runs along every axis — a wide pocket inside a narrow
 * river — while every neighbour is a river tile. The old isSeaTile
 * called that pocket sea, the river escape stopped on it (first "sea"
 * tile reached), and from there sea-only navigation had no legal step:
 * the ship sat in the river forever (reproduced on South America: a
 * 1-tile sea component at the Orinoco mouth, 0 sea neighbours, a
 * submarine and a destroyer parked on it for 300+ ticks; the same
 * 1-tile pocket trapped a destroyer in Patagonia). Wide river stretches
 * are the same trap at larger scale. A sea tile must therefore belong
 * to a wide-water component that is a real sea: big enough and holding
 * genuinely open water (a tile far from any land), or the map's largest
 * wide-water body touching the border (small/test maps, a sea corner).
 * Enclosed seas (Mediterranean, Baltic, Great Lakes) qualify by size +
 * open water even behind a narrow strait; pockets and wide river
 * stretches (South America: every non-ocean component is <= 764 tiles)
 * do not, so the escape route sails through them to the real sea and a
 * port whose only "sea" is such a pocket is not a sea port.
 */

/** Widest channel (in tiles) still too narrow for a special ship. */
export const MAX_RIVER_WIDTH = 8;

/**
 * Longest sail (in tiles) from a port to open sea for the port to count
 * as a SEA port where special ships may be built (decision 2026-12-28,
 * feedback "unidades saem dos portos em rios e ficam travadas"): a bay,
 * fjord or estuary port a short channel away from the sea qualifies; a
 * river port deep inland does not — on the South America map the Amazon
 * ports sit 600+ sailing tiles from the mouth, so building there meant
 * a capital ship born trapped (or minutes of river transit, which the
 * "too big for rivers" rule forbids). Construction is refused there
 * instead (build button disabled, bots skip the buy); a special that
 * somehow finds itself in a river still gets an emergency exit route
 * to the sea (escapePathToSea), it just cannot be built or stay there.
 */
export const MAX_SEA_PORT_SAIL = 64;

/** Cap on the water BFS that finds a river mouth, in visited tiles. */
const MOUTH_SEARCH_LIMIT = 60_000;
/** Cap on the emergency-exit BFS, in visited tiles (legacy river ships). */
const ESCAPE_SEARCH_LIMIT = 300_000;
/** How far inland (tiles) a land destination may look for its coast. */
const LAND_TO_COAST_LIMIT = 16;

const AXES: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [1, -1],
];

/** True for a water tile in a channel too narrow for a special ship. */
export function isRiverTile(mg: Game, tile: TileRef): boolean {
  if (!mg.isWater(tile)) return false;
  const cx = mg.x(tile);
  const cy = mg.y(tile);
  for (const [dx, dy] of AXES) {
    let width = 1;
    let landEnds = 0;
    for (const sign of [1, -1] as const) {
      for (let step = 1; step <= MAX_RIVER_WIDTH; step++) {
        const x = cx + dx * step * sign;
        const y = cy + dy * step * sign;
        if (!mg.isValidCoord(x, y)) break; // map edge is open water side
        if (mg.isWater(mg.ref(x, y))) {
          width++;
        } else {
          landEnds++;
          break;
        }
      }
    }
    if (landEnds === 2 && width <= MAX_RIVER_WIDTH) return true;
  }
  return false;
}

/**
 * Smallest wide-water component (tiles) that counts as a sea on its
 * own, and the land distance (tiles) its most open tile must reach.
 * On South America the ocean component is ~2.49M tiles and every
 * inland pocket / wide river stretch / lake component is <= 764, so
 * 1,000 separates them with room; enclosed seas and the Great Lakes
 * on world-scale maps are orders of magnitude larger. A component
 * also needs open water (land distance >= 9, i.e. water more than
 * ~16 tiles across somewhere) so a long wide river stretch cannot
 * qualify on area alone.
 */
const MIN_SEA_COMPONENT = 1_000;
const MIN_OPEN_WATER_LAND_DIST = 9;
/**
 * Land-distance cap for the sea-component build: river classification
 * only matters within MAX_RIVER_WIDTH diagonal steps of land
 * (Manhattan distance <= 16), and open water only needs >= 9.
 */
const LAND_DIST_CAP = 17;

/**
 * Cache of sea tiles per game, keyed by water version (nukes redraw
 * the coast). Built lazily on the first isSeaTile call: typed-array
 * passes over the map (water scan, land-distance BFS, river
 * classification of the coastal band, wide-water components).
 * Measured on South America (1744x2376) at a few hundred ms once per
 * water version; isSeaTile itself is then an array read, which the
 * per-tick navigation checks need.
 */
const seaTilesCache = new WeakMap<
  Game,
  { waterVersion: number; sea: Uint8Array }
>();

function seaTiles(mg: Game): Uint8Array {
  const waterVersion = mg.waterVersion();
  const cached = seaTilesCache.get(mg);
  if (cached !== undefined && cached.waterVersion === waterVersion) {
    return cached.sea;
  }
  const sea = buildSeaTiles(mg);
  seaTilesCache.set(mg, { waterVersion, sea });
  return sea;
}

function buildSeaTiles(mg: Game): Uint8Array {
  const width = mg.width();
  const height = mg.height();
  const count = width * height;
  const water = new Uint8Array(count);
  // Direct terrain-byte read (land bit 7): mg.isWater() per tile
  // over a world map was a large slice of the 1.4s first-build
  // freeze when the first special ship / defensive line appeared
  // (29/12l).
  for (let tile = 0; tile < count; tile++) {
    if ((mg.terrainByte(tile) & 0x80) === 0) water[tile] = 1;
  }

  // Distance to land (4-neighbour BFS, capped). Seeds are the water
  // tiles touching land; open-ocean interior stays at the cap.
  const landDist = new Int16Array(count).fill(LAND_DIST_CAP);
  const queue = new Int32Array(count);
  let head = 0;
  let tail = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tile = y * width + x;
      if (!water[tile]) continue;
      if (
        (x > 0 && !water[tile - 1]) ||
        (x < width - 1 && !water[tile + 1]) ||
        (y > 0 && !water[tile - width]) ||
        (y < height - 1 && !water[tile + width])
      ) {
        landDist[tile] = 1;
        queue[tail++] = tile;
      }
    }
  }
  while (head < tail) {
    const tile = queue[head++];
    const dist = landDist[tile];
    if (dist >= LAND_DIST_CAP - 1) continue;
    const x = tile % width;
    const nd = dist + 1;
    if (x > 0 && water[tile - 1] && landDist[tile - 1] === LAND_DIST_CAP) {
      landDist[tile - 1] = nd;
      queue[tail++] = tile - 1;
    }
    if (
      x < width - 1 &&
      water[tile + 1] &&
      landDist[tile + 1] === LAND_DIST_CAP
    ) {
      landDist[tile + 1] = nd;
      queue[tail++] = tile + 1;
    }
    if (
      tile >= width &&
      water[tile - width] &&
      landDist[tile - width] === LAND_DIST_CAP
    ) {
      landDist[tile - width] = nd;
      queue[tail++] = tile - width;
    }
    if (
      tile < count - width &&
      water[tile + width] &&
      landDist[tile + width] === LAND_DIST_CAP
    ) {
      landDist[tile + width] = nd;
      queue[tail++] = tile + width;
    }
  }

  // River tiles, same axis rule as isRiverTile, on the typed arrays.
  // Tiles farther than MAX_RIVER_WIDTH diagonal steps from land
  // (Manhattan > 16) cannot have land at both ends of an axis run.
  const river = new Uint8Array(count);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const tile = y * width + x;
      if (!water[tile] || landDist[tile] > 2 * MAX_RIVER_WIDTH) continue;
      for (const [dx, dy] of AXES) {
        let runWidth = 1;
        let landEnds = 0;
        for (const sign of [1, -1] as const) {
          for (let step = 1; step <= MAX_RIVER_WIDTH; step++) {
            const nx = x + dx * step * sign;
            const ny = y + dy * step * sign;
            if (nx < 0 || ny < 0 || nx >= width || ny >= height) break;
            if (water[ny * width + nx]) {
              runWidth++;
            } else {
              landEnds++;
              break;
            }
          }
        }
        if (landEnds === 2 && runWidth <= MAX_RIVER_WIDTH) {
          river[tile] = 1;
          break;
        }
      }
    }
  }

  // Wide-water (non-river) components. A component is sea when it is
  // big with open water, or the map's largest wide-water body
  // touching the border / holding open water (small maps whose whole
  // ocean is under MIN_SEA_COMPONENT, a sea in the map corner).
  const component = new Int32Array(count).fill(-1);
  const components: {
    size: number;
    maxLandDist: number;
    border: boolean;
  }[] = [];
  for (let start = 0; start < count; start++) {
    if (!water[start] || river[start] || component[start] >= 0) continue;
    const id = components.length;
    let size = 0;
    let maxLandDist = 0;
    let border = false;
    head = 0;
    tail = 0;
    queue[tail++] = start;
    component[start] = id;
    while (head < tail) {
      const tile = queue[head++];
      size++;
      if (landDist[tile] > maxLandDist) maxLandDist = landDist[tile];
      const x = tile % width;
      const y = (tile / width) | 0;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        border = true;
      }
      if (x > 0 && water[tile - 1] && !river[tile - 1] && component[tile - 1] < 0) {
        component[tile - 1] = id;
        queue[tail++] = tile - 1;
      }
      if (
        x < width - 1 &&
        water[tile + 1] &&
        !river[tile + 1] &&
        component[tile + 1] < 0
      ) {
        component[tile + 1] = id;
        queue[tail++] = tile + 1;
      }
      if (
        tile >= width &&
        water[tile - width] &&
        !river[tile - width] &&
        component[tile - width] < 0
      ) {
        component[tile - width] = id;
        queue[tail++] = tile - width;
      }
      if (
        tile < count - width &&
        water[tile + width] &&
        !river[tile + width] &&
        component[tile + width] < 0
      ) {
        component[tile + width] = id;
        queue[tail++] = tile + width;
      }
    }
    components.push({ size, maxLandDist, border });
  }

  let largest = -1;
  for (let id = 0; id < components.length; id++) {
    if (largest < 0 || components[id].size > components[largest].size) {
      largest = id;
    }
  }
  const seaComponent = components.map(
    (c, id) =>
      (c.size >= MIN_SEA_COMPONENT &&
        c.maxLandDist >= MIN_OPEN_WATER_LAND_DIST) ||
      (id === largest &&
        (c.border || c.maxLandDist >= MIN_OPEN_WATER_LAND_DIST)),
  );

  const sea = new Uint8Array(count);
  for (let tile = 0; tile < count; tile++) {
    const id = component[tile];
    if (id >= 0 && seaComponent[id]) sea[tile] = 1;
  }
  return sea;
}

/**
 * Water a special ship may sail on: a real sea (see the component
 * rule above), not a river channel and not a wide pocket inside one.
 */
/** Build the sea cache now (game creation / loading) so the
 *  first special ship or defensive-line click never pays the
 *  whole-map build inside a tick (freeze, 29/12l). */
export function warmSeaTiles(mg: Game): void {
  seaTiles(mg);
}

export function isSeaTile(mg: Game, tile: TileRef): boolean {
  if (!mg.isValidRef(tile) || !mg.isWater(tile)) return false;
  return seaTiles(mg)[tile] === 1;
}

/**
 * The sea tile a special ship should actually head for when ordered to
 * `tile`: the tile itself when it is sea; otherwise the river mouth
 * (foz) — the first sea tile reached by sailing the water from `tile`,
 * so a river order ends at the mouth instead of entering the river or
 * freezing against its banks. A land tile resolves to the sea off its
 * coast. Undefined when no sea is reachable (enclosed lake/river with
 * no mouth within the search cap): the order is then simply refused.
 */
/**
 * Cache of tile -> river mouth, per game. Pure terrain function,
 * dropped when the water version changes. Without it, a ship sailing
 * an enclosed lake (no sea tile anywhere in its component) reran the
 * full BFS from every new tile, every tick.
 */
const nearestSeaCache = new WeakMap<
  Game,
  Map<TileRef, { waterVersion: number; sea: TileRef | undefined }>
>();

export function nearestSeaTile(mg: Game, tile: TileRef): TileRef | undefined {
  if (!mg.isValidRef(tile)) return undefined;
  if (isSeaTile(mg, tile)) return tile;
  let cache = nearestSeaCache.get(mg);
  if (cache === undefined) {
    cache = new Map();
    nearestSeaCache.set(mg, cache);
  }
  const waterVersion = mg.waterVersion();
  const cached = cache.get(tile);
  if (cached !== undefined && cached.waterVersion === waterVersion) {
    return cached.sea;
  }
  const { sea, exhausted } = nearestSeaTileUncached(mg, tile);
  if (cache.size > 131_072) cache.clear();
  cache.set(tile, { waterVersion, sea });
  if (sea === undefined && exhausted !== undefined) {
    // The BFS drained this whole water body without finding sea:
    // every tile in it has the same answer, so a ship sailing an
    // enclosed lake does not rerun the BFS from each new tile.
    for (const visitedTile of exhausted) {
      cache.set(visitedTile, { waterVersion, sea: undefined });
    }
  }
  return sea;
}

function nearestSeaTileUncached(
  mg: Game,
  tile: TileRef,
): { sea: TileRef | undefined; exhausted?: Set<TileRef> } {
  // Seed the water BFS: the tile itself when it is (river) water, else
  // the water around a land tile, searching a little inland for a coast.
  const seeds: TileRef[] = [];
  if (mg.isWater(tile)) {
    seeds.push(tile);
  } else {
    const cx = mg.x(tile);
    const cy = mg.y(tile);
    for (let r = 1; r <= LAND_TO_COAST_LIMIT && seeds.length === 0; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          if (!mg.isValidCoord(cx + dx, cy + dy)) continue;
          const t = mg.ref(cx + dx, cy + dy);
          if (mg.isWater(t)) seeds.push(t);
        }
      }
    }
    if (seeds.length === 0) return { sea: undefined };
  }

  // BFS through water only: the first sea tile found is the mouth of
  // this river (nearest by sailing distance, never across land). An
  // enclosed lake with no sea tile at all returns undefined; callers
  // fall back to sailing that lake rather than freezing in port.
  const visited = new Set<TileRef>(seeds);
  const queue: TileRef[] = [...seeds];
  for (let head = 0; head < queue.length; head++) {
    if (visited.size > MOUTH_SEARCH_LIMIT) return { sea: undefined };
    const current = queue[head];
    if (isSeaTile(mg, current)) return { sea: current };
    mg.forEachNeighbor(current, (neighbor) => {
      if (mg.isWater(neighbor) && !visited.has(neighbor)) {
        visited.add(neighbor);
        queue.push(neighbor);
      }
    });
  }
  return { sea: undefined, exhausted: visited };
}

/**
 * Nearest water tile to a (land) tile, searching outward a little.
 * Fallback destination for enclosed water with no sea tile: a special
 * built at a lake port sails its lake instead of sitting in port.
 */
export function nearestWaterTile(mg: Game, tile: TileRef): TileRef | undefined {
  if (!mg.isValidRef(tile)) return undefined;
  if (mg.isWater(tile)) return tile;
  const cx = mg.x(tile);
  const cy = mg.y(tile);
  for (let r = 1; r <= LAND_TO_COAST_LIMIT; r++) {
    let best: TileRef | undefined;
    let bestDist = Infinity;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (!mg.isValidCoord(cx + dx, cy + dy)) continue;
        const t = mg.ref(cx + dx, cy + dy);
        if (!mg.isWater(t)) continue;
        const d = dx * dx + dy * dy;
        if (d < bestDist) {
          bestDist = d;
          best = t;
        }
      }
    }
    if (best !== undefined) return best;
  }
  return undefined;
}

/**
 * Cache of port tile -> sea exit, per game. A pure function of the
 * terrain, dropped when the water version changes (nukes redraw the
 * coast). canBuild asks this for every port on every build-menu refresh
 * and every nation buy decision, so the BFS must not rerun each time.
 */
const seaPortCache = new WeakMap<
  Game,
  Map<TileRef, { waterVersion: number; exit: TileRef | undefined }>
>();

/**
 * The first sea tile reached sailing from `portTile` (a land port tile
 * or water next to it), when it is at most MAX_SEA_PORT_SAIL sailing
 * tiles away; undefined for a river/lake port too far from the sea.
 */
export function seaPortExit(mg: Game, portTile: TileRef): TileRef | undefined {
  if (!mg.isValidRef(portTile)) return undefined;
  let cache = seaPortCache.get(mg);
  if (cache === undefined) {
    cache = new Map();
    seaPortCache.set(mg, cache);
  }
  const waterVersion = mg.waterVersion();
  const cached = cache.get(portTile);
  if (cached !== undefined && cached.waterVersion === waterVersion) {
    return cached.exit;
  }
  const exit = sailToSea(mg, portTile, MAX_SEA_PORT_SAIL)?.seaTile;
  cache.set(portTile, { waterVersion, exit });
  return exit;
}

/** True when special ships may be built at this port (see above). */
export function isSeaPort(mg: Game, portTile: TileRef): boolean {
  return seaPortExit(mg, portTile) !== undefined;
}

/**
 * Emergency exit route for a special ship that finds itself in a river
 * (built before the sea-port rule, placed by a scenario, coast redrawn
 * by nukes): the water path from `from` to the nearest sea tile, step
 * by step, so it sails out instead of freezing against the banks or
 * wandering the channel. Undefined when no sea is reachable (enclosed
 * lake): the ship then just sails its lake. The greedy adjacent-step
 * fallback this replaces got stuck in river meanders, which is exactly
 * the "travadas nos rios" feedback.
 */
export function escapePathToSea(
  mg: Game,
  from: TileRef,
): TileRef[] | undefined {
  return sailToSea(mg, from, ESCAPE_SEARCH_LIMIT)?.path;
}

function sailToSea(
  mg: Game,
  from: TileRef,
  limit: number,
): { seaTile: TileRef; path: TileRef[] } | undefined {
  if (!mg.isValidRef(from)) return undefined;
  if (isSeaTile(mg, from)) return { seaTile: from, path: [] };

  // Seed with the water on/around the start tile (a port is land).
  const seeds: TileRef[] = [];
  if (mg.isWater(from)) {
    seeds.push(from);
  } else {
    mg.forEachNeighborWithDiag(from, (neighbor) => {
      if (mg.isWater(neighbor)) seeds.push(neighbor);
    });
  }
  if (seeds.length === 0) return undefined;

  // BFS through water only, remembering parents so the caller can sail
  // the route. `limit` bounds sailing distance for a sea port and
  // visited tiles for the emergency exit; the depth check below is the
  // binding one for ports, the visited cap for deep-river escapes.
  const parent = new Map<TileRef, TileRef>();
  const depth = new Map<TileRef, number>();
  const queue: TileRef[] = [];
  for (const seed of seeds) {
    if (!depth.has(seed)) {
      depth.set(seed, 1);
      queue.push(seed);
    }
  }
  for (let head = 0; head < queue.length; head++) {
    if (depth.size > ESCAPE_SEARCH_LIMIT) return undefined;
    const current = queue[head];
    const currentDepth = depth.get(current)!;
    if (isSeaTile(mg, current)) {
      const path: TileRef[] = [current];
      let node = current;
      while (parent.has(node)) {
        node = parent.get(node)!;
        path.push(node);
      }
      path.reverse();
      return { seaTile: current, path };
    }
    if (currentDepth >= limit) continue;
    mg.forEachNeighbor(current, (neighbor) => {
      if (mg.isWater(neighbor) && !depth.has(neighbor)) {
        depth.set(neighbor, currentDepth + 1);
        parent.set(neighbor, current);
        queue.push(neighbor);
      }
    });
  }
  return undefined;
}

/**
 * Directional patrol endpoints (Matheus 2026-12-29: ships looked
 * adrift, wandering and spinning). Instead of a fresh random tile
 * on every arrival — constant random course changes that read as
 * drifting — a patrolling ship sails a fixed axis back and forth:
 * endpoints on opposite sides of the patrol tile along one of four
 * axes (chosen by seed, stable per unit), each the farthest valid
 * water tile on that ray. Heading stays aligned with travel; the
 * only turn is the deliberate reversal at each end.
 */
export function patrolEndpoints(
  mg: Game,
  center: TileRef,
  radius: number,
  seed: number,
  accept: (tile: TileRef) => boolean,
): [TileRef, TileRef] | undefined {
  const axes: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [1, 1],
    [0, 1],
    [1, -1],
  ];
  const cx = mg.x(center);
  const cy = mg.y(center);
  // Try the seed axis first, then the others (coast may block one).
  for (let k = 0; k < axes.length; k++) {
    const [dx, dy] = axes[(Math.abs(seed) + k) % axes.length];
    const ends: TileRef[] = [];
    for (const sign of [1, -1] as const) {
      let best: TileRef | undefined;
      for (let step = 4; step <= radius; step += 2) {
        const x = cx + dx * sign * step;
        const y = cy + dy * sign * step;
        if (!mg.isValidCoord(x, y)) break;
        const tile = mg.ref(x, y);
        if (!mg.isWater(tile)) break;
        if (accept(tile)) best = tile;
      }
      if (best !== undefined) ends.push(best);
    }
    if (ends.length === 2) return [ends[0], ends[1]];
  }
  return undefined;
}

/** The endpoint farther from the ship: arriving at one end sends
 * it to the other — a clean back-and-forth with no extra state. */
export function fartherEndpoint(
  mg: Game,
  from: TileRef,
  ends: readonly [TileRef, TileRef],
): TileRef {
  return mg.euclideanDistSquared(from, ends[0]) >=
    mg.euclideanDistSquared(from, ends[1])
    ? ends[0]
    : ends[1];
}
