import {
  AbstractGraph,
  AbstractGraphBuilder,
} from "@openfront/engine/pathfinding/algorithms/AbstractGraph";
import { AStarWaterHierarchical } from "@openfront/engine/pathfinding/algorithms/AStar.WaterHierarchical";
import { describe, expect, it } from "vitest";
import { createGameMap, L, W } from "./_fixtures";

// Two parallel channels (rows 10 and 20) that only meet through a U-bend in the
// last cluster, so the bend's gateways are 10 tiles apart but 68 tiles by water
function riverWithBend() {
  const width = 160;
  const height = 32;
  const grid: string[] = new Array(width * height).fill(L);
  for (let x = 0; x <= 156; x++) {
    grid[10 * width + x] = W;
    grid[20 * width + x] = W;
  }
  for (let y = 10; y <= 20; y++) grid[y * width + 156] = W;
  return createGameMap({ width, height, grid });
}

describe("AbstractGraph", () => {
  it("links gateways whose river winds far beyond their straight-line distance", () => {
    const map = riverWithBend();
    const graph = new AbstractGraphBuilder(map).build();
    const upper = graph.getAllNodes().find((n) => n.x === 127 && n.y === 10)!;
    const lower = graph.getAllNodes().find((n) => n.x === 127 && n.y === 20)!;

    expect(graph.getEdgeBetween(upper.id, lower.id)?.cost).toBe(68);
  });

  it("routes boats around the bend", () => {
    const map = riverWithBend();
    const hpa = new AStarWaterHierarchical(
      map,
      new AbstractGraphBuilder(map).build(),
    );
    const from = map.ref(2, 10);
    const to = map.ref(2, 20);

    const path = hpa.findPath(from, to);

    expect(path).not.toBeNull();
    expect(path![0]).toBe(from);
    expect(path![path!.length - 1]).toBe(to);
    expect(path).toHaveLength(2 * 154 + 10 + 1);
  });

  // A dirty (stale) graph is stored in game snapshots: restoring it must
  // reproduce nodes, edges, clusters and the path cache exactly, or
  // restored ships route differently from the live game until the next
  // throttled rebuild (FullGameSnapshot "water nukes", tick 1318).
  it("snapshot state round-trips, path cache included", () => {
    const map = riverWithBend();
    const graph = new AbstractGraphBuilder(map).build();
    const hpa = new AStarWaterHierarchical(map, graph, { cachePaths: true });
    const from = map.ref(2, 10);
    const to = map.ref(2, 20);
    const path = hpa.findPath(from, to);

    const state = graph.snapshotState();
    expect(state.pathCache.length).toBeGreaterThan(0);
    const restored = AbstractGraph.fromSnapshotState(
      state,
      map.width(),
      map.height(),
      null,
    );

    expect(restored.snapshotState()).toEqual(state);
    const restoredHpa = new AStarWaterHierarchical(map, restored, {
      cachePaths: true,
    });
    expect(restoredHpa.findPath(from, to)).toEqual(path);
  });

  it("rejects snapshot state the builder could not have produced", () => {
    const map = riverWithBend();
    const graph = new AbstractGraphBuilder(map).build();
    const restore = (
      mutate: (s: ReturnType<typeof graph.snapshotState>) => void,
    ) => {
      const state = graph.snapshotState();
      mutate(state);
      return () =>
        AbstractGraph.fromSnapshotState(state, map.width(), map.height(), null);
    };

    expect(restore((s) => (s.edges[1] = s.nodeTiles.length))).toThrow(
      /water graph is inconsistent/,
    );
    expect(
      restore((s) => (s.nodeTiles[0] = map.width() * map.height())),
    ).toThrow(/water graph is inconsistent/);
    expect(
      restore((s) =>
        s.pathCache.push({ index: s.edges.length, path: Uint32Array.of(0, 1) }),
      ),
    ).toThrow(/water graph is inconsistent/);
  });
});
