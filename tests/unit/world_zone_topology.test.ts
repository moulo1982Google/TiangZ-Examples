import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SpatialMode,
  WORLD_TOPOLOGY_OWNER,
  WORLD_TOPOLOGY_PACK_ID,
  ValidateWorldTopologyPayload,
  ResolveWorldTopologyPack,
  WorldTopologyRegistry,
  WorldZoneTopology,
  ZoneBoundaryHandoffTracker,
  ComputeGrid2DPhysicalWorldBounds,
  type WorldZoneDefinitionInput,
} from "../../modules/mmorpg/src/model/public";

function createTwoByTwoGridWorld(): WorldZoneDefinitionInput[] {
  // Each Grid2D map is 150x150 (1m cell) => local occupiable cells [-74..73].
  // Four zones tiled around corner (45, 45) with origins at (0,0), (90,0), (0,90), (90,90):
  // Zone 1: core [-74..45] x [-74..45], phys [-74..73] x [-74..73] => +X skirt 28m, +Z skirt 28m (>= 26m)
  // Zone 2: core [45..163] x [-74..45], phys [16..163] x [-74..73] => -X skirt 29m, +Z skirt 28m (>= 26m)
  // Zone 3: core [-74..45] x [45..163], phys [-74..73] x [16..163] => +X skirt 28m, -Z skirt 29m (>= 26m)
  // Zone 4: core [45..163] x [45..163], phys [16..163] x [16..163] => -X skirt 29m, -Z skirt 29m (>= 26m)
  return [
    {
      worldId: 1,
      mapConfigId: 1,
      worldOriginX: 0,
      worldOriginZ: 0,
      coreBounds: { minX: -74, maxX: 45, minZ: -74, maxZ: 45 },
    },
    {
      worldId: 1,
      mapConfigId: 2,
      worldOriginX: 90,
      worldOriginZ: 0,
      coreBounds: { minX: 45, maxX: 163, minZ: -74, maxZ: 45 },
    },
    {
      worldId: 1,
      mapConfigId: 3,
      worldOriginX: 0,
      worldOriginZ: 90,
      coreBounds: { minX: -74, maxX: 45, minZ: 45, maxZ: 163 },
    },
    {
      worldId: 1,
      mapConfigId: 4,
      worldOriginX: 90,
      worldOriginZ: 90,
      coreBounds: { minX: 45, maxX: 163, minZ: 45, maxZ: 163 },
    },
  ];
}

describe("WorldZoneTopology and ZoneBoundaryHandoffTracker (L1)", () => {
  it("validates 2x2 Grid2D world alignment, physical skirts, and seam clearance", () => {
    const topology = new WorldZoneTopology(createTwoByTwoGridWorld());
    expect(topology.AdjacentEdges(1)).toHaveLength(2);
    expect(topology.GridDeltaCells(1, 2, 1)).toEqual({ deltaCellX: -90, deltaCellZ: 0 });
    expect(topology.ZoneToZoneLocal(1, 2, 52, 0, 10)).toEqual({ x: -38, y: 0, z: 10 });

    const phys1 = ComputeGrid2DPhysicalWorldBounds(topology.RequireZone(1), 150, 150, 1);
    expect(phys1).toEqual({ minX: -74, maxX: 73, minZ: -74, maxZ: 73 });

    expect(() =>
      topology.ValidateSpatialAndContent([
        {
          mapConfigId: 1,
          spatialMode: SpatialMode.Grid2D,
          widthCells: 150,
          depthCells: 150,
          cellSizeMeters: 1,
          fixedUpdateMs: 50,
          contentPoints: [{ label: "slime_safe", localX: 10, localZ: 10, radiusMeters: 5 }],
        },
        { mapConfigId: 2, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1, fixedUpdateMs: 50 },
        { mapConfigId: 3, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1, fixedUpdateMs: 50 },
        { mapConfigId: 4, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1, fixedUpdateMs: 50 },
      ]),
    ).not.toThrow();
  });

  it("rejects overlapping coreBounds, non-integer Grid2D origin offset, insufficient skirt, and border content invasion", () => {
    // Overlapping coreBounds
    expect(() =>
      new WorldZoneTopology([
        { worldId: 1, mapConfigId: 1, worldOriginX: 0, worldOriginZ: 0, coreBounds: { minX: -50, maxX: 50, minZ: -50, maxZ: 50 } },
        { worldId: 1, mapConfigId: 2, worldOriginX: 90, worldOriginZ: 0, coreBounds: { minX: 40, maxX: 140, minZ: -50, maxZ: 50 } },
      ]),
    ).toThrow(/overlapping coreBounds/);

    // Non-integer Grid2D cell alignment
    const misaligned = new WorldZoneTopology([
      { worldId: 1, mapConfigId: 1, worldOriginX: 0, worldOriginZ: 0, coreBounds: { minX: -74, maxX: 45, minZ: -74, maxZ: 73 } },
      { worldId: 1, mapConfigId: 2, worldOriginX: 90.5, worldOriginZ: 0, coreBounds: { minX: 45, maxX: 163, minZ: -74, maxZ: 73 } },
    ]);
    expect(() =>
      misaligned.ValidateSpatialAndContent([
        { mapConfigId: 1, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1 },
        { mapConfigId: 2, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1 },
      ]),
    ).toThrow(/not aligned to cellSizeMeters/);

    // Insufficient skirt (width 128 => max phys cell 62 => skirt 62 - 45 = 17m < 26m)
    const narrow = new WorldZoneTopology([
      { worldId: 1, mapConfigId: 1, worldOriginX: 0, worldOriginZ: 0, coreBounds: { minX: -63, maxX: 45, minZ: -63, maxZ: 62 } },
      { worldId: 1, mapConfigId: 2, worldOriginX: 90, worldOriginZ: 0, coreBounds: { minX: 45, maxX: 152, minZ: -63, maxZ: 62 } },
    ]);
    expect(() =>
      narrow.ValidateSpatialAndContent([
        { mapConfigId: 1, spatialMode: SpatialMode.Grid2D, widthCells: 128, depthCells: 128, cellSizeMeters: 1 },
        { mapConfigId: 2, spatialMode: SpatialMode.Grid2D, widthCells: 128, depthCells: 128, cellSizeMeters: 1 },
      ]),
    ).toThrow(/skirt on x\+.*requires >= 26m/);

    // Content (monster spawn + wanderRadius) too close to seam
    const topology = new WorldZoneTopology(createTwoByTwoGridWorld());
    expect(() =>
      topology.ValidateSpatialAndContent([
        {
          mapConfigId: 1,
          spatialMode: SpatialMode.Grid2D,
          widthCells: 150,
          depthCells: 150,
          cellSizeMeters: 1,
          contentPoints: [{ label: "monster_near_seam", localX: 30, localZ: 0, radiusMeters: 10 }],
        },
        { mapConfigId: 2, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1 },
        { mapConfigId: 3, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1 },
        { mapConfigId: 4, spatialMode: SpatialMode.Grid2D, widthCells: 150, depthCells: 150, cellSizeMeters: 1 },
      ]),
    ).toThrow(/monster_near_seam.*requires >= 25m/);
  });

  it("prevents boundary ping-pong via 12m hysteresis deadzone and resolves 4-zone diagonal corner in one hop", () => {
    const topology = new WorldZoneTopology(createTwoByTwoGridWorld());
    const tracker = new ZoneBoundaryHandoffTracker(topology, 1_500);

    // Seam at worldX = 45, exitMargin = 6m => Zone 1->2 triggers only at worldX > 51
    expect(tracker.Evaluate(1001, 1, 45, 0, 0, false, 1000)).toBeUndefined();
    expect(tracker.Evaluate(1001, 1, 50.9, 0, 0, false, 1050)).toBeUndefined();
    const crossing12 = tracker.Evaluate(1001, 1, 51.5, 0, 0, false, 1100);
    expect(crossing12?.targetZone.mapConfigId).toBe(2);
    expect(crossing12?.usedCombatGrace).toBe(false);

    // Once inside Zone 2 at worldX = 51.5 (localX = -38.5), stepping back across seam to worldX = 40 (localX = -50)
    // is only 5m past seam (< 6m) => MUST NOT bounce back to Zone 1
    const trackerZone2 = new ZoneBoundaryHandoffTracker(topology, 1_500);
    expect(trackerZone2.Evaluate(1001, 2, -50, 0, 0, false, 1200)).toBeUndefined();
    // Moving to worldX = 38.5 (localX = -51.5, 6.5m into Zone 1) => cleanly returns to Zone 1
    expect(trackerZone2.Evaluate(1001, 2, -51.5, 0, 0, false, 1300)?.targetZone.mapConfigId).toBe(1);

    // Diagonal crossing across 4-zone corner (45, 45) to (52, 52) goes straight from Zone 1 -> Zone 4 in ONE hop
    const diag = tracker.Evaluate(1002, 1, 52, 0, 52, false, 2000);
    expect(diag?.targetZone.mapConfigId).toBe(4);
  });

  it("extends margin during combat, holds grace for 3s after leash drop, and forces handoff after max grace window", () => {
    const topology = new WorldZoneTopology(createTwoByTwoGridWorld());
    const tracker = new ZoneBoundaryHandoffTracker(topology, 1_500);

    // In combat at worldX = 55 (10m past seam: > 6m normal, < 18m combat grace) => deferred
    expect(tracker.Evaluate(1001, 1, 55, 0, 0, true, 10_000)).toBeUndefined();

    // Monster leashes at t=11_000 (isInCombat becomes false), within 3000ms combatGraceHoldMs => still deferred (no snap-cut!)
    expect(tracker.Evaluate(1001, 1, 55, 0, 0, false, 12_500)).toBeUndefined();

    // At t=13_500 (> 3000ms after lastInCombatAtMs=10_000), grace hold expires => now triggers at 10m > 6m
    expect(tracker.Evaluate(1001, 1, 55, 0, 0, false, 13_500)?.targetZone.mapConfigId).toBe(2);

    // Continuous combat exceeding combatExitMarginMeters (18m) triggers immediately at worldX = 64 (19m > 18m)
    const tracker2 = new ZoneBoundaryHandoffTracker(topology, 1_500);
    expect(tracker2.Evaluate(1002, 1, 64, 0, 0, true, 20_000)?.targetZone.mapConfigId).toBe(2);

    // Continuous combat staying at 10m past seam for >= 8000ms (combatGraceMaxMs) forces handoff
    const tracker3 = new ZoneBoundaryHandoffTracker(topology, 1_500);
    expect(tracker3.Evaluate(1003, 1, 55, 0, 0, true, 30_000)).toBeUndefined();
    expect(tracker3.Evaluate(1003, 1, 55, 0, 0, true, 37_500)).toBeUndefined();
    expect(tracker3.Evaluate(1003, 1, 55, 0, 0, true, 38_000)?.targetZone.mapConfigId).toBe(2);

    // Retry throttle prevents spamming every tick
    tracker3.MarkDispatched(1003, 38_000);
    expect(tracker3.Evaluate(1003, 1, 55, 0, 0, true, 38_500)).toBeUndefined();
    expect(tracker3.Evaluate(1003, 1, 55, 0, 0, true, 39_600)?.targetZone.mapConfigId).toBe(2);
  });

  it("validates and loads the local seamless-world demo data pack with 2D + 3D spatial and content clearance", () => {
    const configPath = path.resolve(import.meta.dirname, "../../packages/mmorpg/configs/local/seamless-world-topology.json");
    const raw = JSON.parse(readFileSync(configPath, "utf8"));
    const payload = ValidateWorldTopologyPayload(raw);
    expect(payload.zones).toHaveLength(4);
    expect(payload.publicMapPolicies).toHaveLength(4);
    expect(payload.customMaps).toHaveLength(1);
    expect(payload.customMaps?.[0]).toMatchObject({ id: 101, cloneFromMapConfigId: 100 });

    const pack = {
      formatVersion: 1 as const,
      id: WORLD_TOPOLOGY_PACK_ID,
      ownerModuleId: WORLD_TOPOLOGY_OWNER,
      contentHash: "test-hash",
      source: "packages/mmorpg/configs/local/seamless-world-topology.json",
      payload,
    };

    try {
      const resolved = WorldTopologyRegistry.LoadFromDataPack(pack);
      expect(resolved).toBeDefined();
      expect(WorldTopologyRegistry.Get()).toBe(resolved!.topology);
      // Idempotent reload on the same pack instance returns cached result
      expect(WorldTopologyRegistry.LoadFromDataPack(pack)).toBe(resolved);

      // Validate against real Map 1/2 (Grid2D 150x150) and Map 100/101 (NavMesh3D 60x60)
      expect(() =>
        resolved!.topology.ValidateSpatialAndContent([
          {
            mapConfigId: 1,
            spatialMode: SpatialMode.Grid2D,
            widthCells: 150,
            depthCells: 150,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
            contentPoints: [
              { label: "monsterArea#10001", localX: 40, localZ: 40 },
              { label: "monsterArea#10002", localX: 20, localZ: 20 },
            ],
          },
          {
            mapConfigId: 2,
            spatialMode: SpatialMode.Grid2D,
            widthCells: 150,
            depthCells: 150,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
            contentPoints: [
              { label: "monsterArea#10003", localX: 24, localZ: 22 },
            ],
          },
          {
            mapConfigId: 100,
            spatialMode: SpatialMode.NavMesh3D,
            widthCells: 60,
            depthCells: 60,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
          },
          {
            mapConfigId: 101,
            spatialMode: SpatialMode.NavMesh3D,
            widthCells: 60,
            depthCells: 60,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
          },
        ]),
      ).not.toThrow();

      // Verify full content clearance rejects monster wanderRadius, waypoints, NPCs, and interactables encroaching seam (x=52, clearance=10m)
      expect(() =>
        resolved!.topology.ValidateZoneContentClearance(1, [
          { label: "monsterSpawn#1", localX: 38, localZ: 0, radiusMeters: 6 }, // 52 - 38 - 6 = 8m < 10m
        ]),
      ).toThrow(/monsterSpawn#1/);
      expect(() =>
        resolved!.topology.ValidateZoneContentClearance(1, [
          { label: "npcSpawn#7:wp1", localX: 45, localZ: 10 }, // 52 - 45 = 7m < 10m
        ]),
      ).toThrow(/npcSpawn#7:wp1/);
      expect(() =>
        resolved!.topology.ValidateZoneContentClearance(1, [
          { label: "interactableSpawn#9", localX: 49, localZ: -5 }, // 52 - 49 = 3m < 10m
        ]),
      ).toThrow(/interactableSpawn#9/);
      // Content placed PAST the seam inside the adjacent zone (localX=70 => signed clearance = 52 - 70 = -18m < 10m) MUST also be rejected!
      expect(() =>
        resolved!.topology.ValidateZoneContentClearance(1, [
          { label: "outOfZoneNpc#11", localX: 70, localZ: 0 },
        ]),
      ).toThrow(/outOfZoneNpc#11/);
      expect(() =>
        resolved!.topology.ValidateZoneContentClearance(1, [
          { label: "nanContent#12", localX: Number.NaN, localZ: 0 },
        ]),
      ).toThrow(/must be finite/);

      // Rejects wrong module identity or unknown fields
      expect(() => ResolveWorldTopologyPack({ ...pack, id: "wrong.id" })).toThrow(/module identity/);
      expect(() => ValidateWorldTopologyPayload({ ...raw, unexpectedField: true })).toThrow(/unknown field/);

      // Validates customMaps entryPlayersPerTick and AOI overrides plus 12-zone 2D/3D dual-axis geometry
      const twoAxisZones = [
        ...[1, 2, 11, 12, 13, 14, 15, 16].map((mapConfigId, idx) => {
          const col = idx % 4;
          const row = Math.floor(idx / 4);
          return {
            worldId: 1,
            mapConfigId,
            worldOriginX: col * 104,
            worldOriginZ: row * 104,
            coreBounds: {
              minX: col === 0 ? -74 : col * 104 - 52,
              maxX: col === 3 ? 385 : col * 104 + 52,
              minZ: row === 0 ? -74 : row * 104 - 52,
              maxZ: row === 1 ? 177 : row * 104 + 52,
            },
            exitMarginMeters: 4,
            combatExitMarginMeters: 12,
            combatGraceHoldMs: 3000,
            combatGraceMaxMs: 8000,
            safetyBufferMeters: 6,
            transitionClearanceMeters: 10,
          };
        }),
        ...[100, 101, 102, 103].map((mapConfigId, idx) => {
          const col = idx % 2;
          const row = Math.floor(idx / 2);
          return {
            worldId: 2,
            mapConfigId,
            worldOriginX: col * 38,
            worldOriginZ: row * 38,
            coreBounds: {
              minX: col === 0 ? -30 : col * 38 - 19,
              maxX: col === 1 ? 68 : col * 38 + 19,
              minZ: row === 0 ? -30 : row * 38 - 19,
              maxZ: row === 1 ? 68 : row * 38 + 19,
            },
            exitMarginMeters: 2,
            combatExitMarginMeters: 4,
            combatGraceHoldMs: 3000,
            combatGraceMaxMs: 8000,
            safetyBufferMeters: 4,
            transitionClearanceMeters: 0,
          };
        }),
      ];
      const validated12z = ValidateWorldTopologyPayload({
        formatVersion: 1,
        zones: twoAxisZones,
        customMaps: [
          {
            id: 11,
            cloneFromMapConfigId: 1,
            entryPlayersPerTick: 4,
            aoi: {
              gridSizeCells: 15,
              enterRangeGrids: 3,
              detachRangeGrids: 5,
              tiers: [{ rangeGrids: 3, syncHz: 10 }, { rangeGrids: 5, syncHz: 5 }],
            },
          },
          {
            id: 101,
            cloneFromMapConfigId: 100,
            spawnX: 11,
            spawnY: 1,
            spawnZ: 11,
            entryPlayersPerTick: 4,
            aoi: {
              gridSizeCells: 6,
              enterRangeGrids: 3,
              detachRangeGrids: 5,
              tiers: [{ rangeGrids: 3, syncHz: 10 }, { rangeGrids: 5, syncHz: 5 }],
            },
          },
        ],
      });
      expect(validated12z.customMaps?.[0]?.entryPlayersPerTick).toBe(4);
      expect(validated12z.customMaps?.[1]?.aoi?.gridSizeCells).toBe(6);

      const topo12z = new WorldZoneTopology(validated12z.zones);
      expect(topo12z.AdjacentEdges(1).map((e) => `${e.axis}${e.direction > 0 ? "+" : "-"}:${e.toMapConfigId}`).sort()).toEqual([
        "x+:2",
        "z+:13",
      ]);
      expect(topo12z.AdjacentEdges(100).map((e) => `${e.axis}${e.direction > 0 ? "+" : "-"}:${e.toMapConfigId}`).sort()).toEqual([
        "x+:101",
        "z+:102",
      ]);
      expect(() =>
        topo12z.ValidateSpatialAndContent([
          ...[1, 2, 11, 12, 13, 14, 15, 16].map((id) => ({
            mapConfigId: id,
            spatialMode: SpatialMode.Grid2D,
            widthCells: 150,
            depthCells: 150,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
            contentPoints:
              id === 1
                ? [
                    { label: "monsterArea#10001", localX: 40, localZ: 40 },
                    { label: "monsterArea#10002", localX: 20, localZ: 20 },
                  ]
                : id === 2
                  ? [{ label: "monsterArea#10003", localX: 24, localZ: 22 }]
                  : [],
          })),
          ...[100, 101, 102, 103].map((id) => ({
            mapConfigId: id,
            spatialMode: SpatialMode.NavMesh3D,
            widthCells: 60,
            depthCells: 60,
            cellSizeMeters: 1,
            fixedUpdateMs: 50,
          })),
        ]),
      ).not.toThrow();

      expect(() =>
        ValidateWorldTopologyPayload({
          formatVersion: 1,
          zones: twoAxisZones,
          customMaps: [
            {
              id: 102,
              cloneFromMapConfigId: 100,
              aoi: {
                gridSizeCells: 6,
                enterRangeGrids: 4,
                detachRangeGrids: 5,
                tiers: [{ rangeGrids: 5, syncHz: 10 }],
              },
            },
          ],
        }),
      ).toThrow(/invalid grid\/range\/tiers/);
    } finally {
      WorldTopologyRegistry.Reset();
    }
  });
});
