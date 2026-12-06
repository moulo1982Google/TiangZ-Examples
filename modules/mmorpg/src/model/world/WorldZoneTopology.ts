import type { RuntimeDataPack } from "#tiangz/core";
import { SpatialMode } from "../generated/facade";
import type { PublicMapPolicy } from "../mapHost/MapAdmission";
import { canOccupyCell } from "../movement/CellMovement";

export const WORLD_TOPOLOGY_PACK_ID = "org.tiangz.mmorpg.world-topology";
export const WORLD_TOPOLOGY_OWNER = "org.tiangz.mmorpg";

export const DEFAULT_ZONE_EXIT_MARGIN_METERS = 6;
export const DEFAULT_ZONE_COMBAT_EXIT_MARGIN_METERS = 18;
export const DEFAULT_ZONE_COMBAT_GRACE_HOLD_MS = 3_000;
export const DEFAULT_ZONE_COMBAT_GRACE_MAX_MS = 8_000;
export const DEFAULT_ZONE_SAFETY_BUFFER_METERS = 8;
export const DEFAULT_ZONE_TRANSITION_CLEARANCE_METERS = 25;
export const DEFAULT_ZONE_HANDOFF_RETRY_COOLDOWN_MS = 1_500;

export interface WorldBounds2D {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

export interface WorldZoneDefinitionInput {
  readonly worldId: number;
  readonly mapConfigId: number;
  readonly worldOriginX: number;
  readonly worldOriginY?: number;
  readonly worldOriginZ: number;
  readonly coreBounds: WorldBounds2D;
  readonly exitMarginMeters?: number;
  readonly combatExitMarginMeters?: number;
  readonly combatGraceHoldMs?: number;
  readonly combatGraceMaxMs?: number;
  readonly safetyBufferMeters?: number;
  readonly transitionClearanceMeters?: number;
}

export interface WorldZoneDefinition {
  readonly worldId: number;
  readonly mapConfigId: number;
  readonly worldOriginX: number;
  readonly worldOriginY: number;
  readonly worldOriginZ: number;
  readonly coreBounds: WorldBounds2D;
  readonly exitMarginMeters: number;
  readonly combatExitMarginMeters: number;
  readonly combatGraceHoldMs: number;
  readonly combatGraceMaxMs: number;
  readonly safetyBufferMeters: number;
  readonly transitionClearanceMeters: number;
}

/** 共享接缝边定义，同时作为 B1.5 边界只读视觉投影的预留拓扑契约。 / Shared seam edge metadata, also reserved as the B1.5 border visual-mirror topology hook. */
export interface WorldZoneAdjacentEdge {
  readonly fromMapConfigId: number;
  readonly toMapConfigId: number;
  readonly axis: "x" | "z";
  readonly direction: -1 | 1;
  readonly seamCoordinate: number;
  readonly spanMin: number;
  readonly spanMax: number;
}

export interface ZoneContentClearancePoint {
  readonly label: string;
  readonly localX: number;
  readonly localZ: number;
  readonly radiusMeters?: number;
}

export interface ZoneSpatialCheckInput {
  readonly mapConfigId: number;
  readonly spatialMode: SpatialMode;
  readonly widthCells: number;
  readonly depthCells: number;
  readonly cellSizeMeters: number;
  readonly fixedUpdateMs?: number;
  readonly contentPoints?: readonly ZoneContentClearancePoint[];
}

export interface WorldPoint3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface ZoneBoundaryCrossing {
  readonly sourceZone: WorldZoneDefinition;
  readonly targetZone: WorldZoneDefinition;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly penetrationMeters: number;
  readonly usedCombatGrace: boolean;
}

const EPSILON = 1e-6;

function requirePositiveSafeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer: ${value}`);
  }
}

function requireFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) {
    throw new Error(`${label} must be finite: ${value}`);
  }
}

function requireNonNegativeFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be non-negative finite: ${value}`);
  }
}

function normalizeZone(input: WorldZoneDefinitionInput): WorldZoneDefinition {
  requirePositiveSafeInt(input.worldId, "worldId");
  requirePositiveSafeInt(input.mapConfigId, "mapConfigId");
  requireFinite(input.worldOriginX, "worldOriginX");
  const worldOriginY = input.worldOriginY ?? 0;
  requireFinite(worldOriginY, "worldOriginY");
  requireFinite(input.worldOriginZ, "worldOriginZ");

  const b = input.coreBounds;
  if (!b) throw new Error(`zone ${input.mapConfigId} coreBounds is required`);
  requireFinite(b.minX, "coreBounds.minX");
  requireFinite(b.maxX, "coreBounds.maxX");
  requireFinite(b.minZ, "coreBounds.minZ");
  requireFinite(b.maxZ, "coreBounds.maxZ");
  if (b.minX >= b.maxX || b.minZ >= b.maxZ) {
    throw new Error(`zone ${input.mapConfigId} coreBounds must have positive area`);
  }

  const exitMarginMeters = input.exitMarginMeters ?? DEFAULT_ZONE_EXIT_MARGIN_METERS;
  const combatExitMarginMeters = input.combatExitMarginMeters ?? DEFAULT_ZONE_COMBAT_EXIT_MARGIN_METERS;
  const combatGraceHoldMs = input.combatGraceHoldMs ?? DEFAULT_ZONE_COMBAT_GRACE_HOLD_MS;
  const combatGraceMaxMs = input.combatGraceMaxMs ?? DEFAULT_ZONE_COMBAT_GRACE_MAX_MS;
  const safetyBufferMeters = input.safetyBufferMeters ?? DEFAULT_ZONE_SAFETY_BUFFER_METERS;
  const transitionClearanceMeters = input.transitionClearanceMeters ?? DEFAULT_ZONE_TRANSITION_CLEARANCE_METERS;

  if (!Number.isFinite(exitMarginMeters) || exitMarginMeters <= 0) {
    throw new Error(`zone ${input.mapConfigId} exitMarginMeters must be positive`);
  }
  if (!Number.isFinite(combatExitMarginMeters) || combatExitMarginMeters < exitMarginMeters) {
    throw new Error(`zone ${input.mapConfigId} combatExitMarginMeters must be >= exitMarginMeters`);
  }
  requireNonNegativeFinite(combatGraceHoldMs, "combatGraceHoldMs");
  if (!Number.isFinite(combatGraceMaxMs) || combatGraceMaxMs < combatGraceHoldMs) {
    throw new Error(`zone ${input.mapConfigId} combatGraceMaxMs must be >= combatGraceHoldMs`);
  }
  requireNonNegativeFinite(safetyBufferMeters, "safetyBufferMeters");
  requireNonNegativeFinite(transitionClearanceMeters, "transitionClearanceMeters");

  return Object.freeze({
    worldId: input.worldId,
    mapConfigId: input.mapConfigId,
    worldOriginX: input.worldOriginX,
    worldOriginY,
    worldOriginZ: input.worldOriginZ,
    coreBounds: Object.freeze({ minX: b.minX, maxX: b.maxX, minZ: b.minZ, maxZ: b.maxZ }),
    exitMarginMeters,
    combatExitMarginMeters,
    combatGraceHoldMs,
    combatGraceMaxMs,
    safetyBufferMeters,
    transitionClearanceMeters,
  });
}

function coreBoundsOverlapInterior(a: WorldBounds2D, b: WorldBounds2D): boolean {
  const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const overlapZ = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
  return overlapX > EPSILON && overlapZ > EPSILON;
}

/** 计算 Grid2D 考虑 3x3 占地留边后的真实物理可占世界包络。 / Computes Grid2D physical occupiable world bounds including the 3x3 footprint border. */
export function ComputeGrid2DPhysicalWorldBounds(
  zone: WorldZoneDefinition,
  widthCells: number,
  depthCells: number,
  cellSizeMeters: number,
): WorldBounds2D {
  const minCellX = -Math.floor(widthCells / 2) + 1;
  const maxCellX = Math.floor((widthCells - 1) / 2) - 1;
  const minCellZ = -Math.floor(depthCells / 2) + 1;
  const maxCellZ = Math.floor((depthCells - 1) / 2) - 1;
  if (!canOccupyCell(minCellX, minCellZ, widthCells, depthCells) ||
      !canOccupyCell(maxCellX, maxCellZ, widthCells, depthCells)) {
    throw new Error(`zone ${zone.mapConfigId} Grid2D dimensions too small for 3x3 unit footprint: ${widthCells}x${depthCells}`);
  }
  return Object.freeze({
    minX: zone.worldOriginX + minCellX * cellSizeMeters,
    maxX: zone.worldOriginX + maxCellX * cellSizeMeters,
    minZ: zone.worldOriginZ + minCellZ * cellSizeMeters,
    maxZ: zone.worldOriginZ + maxCellZ * cellSizeMeters,
  });
}

/** 无缝大世界区域拓扑与几何校验器；纯数据只读对象，启动期冻结。 / Immutable seamless-world zone topology and startup validator. */
export class WorldZoneTopology {
  private readonly zonesByMapId = new Map<number, WorldZoneDefinition>();
  private readonly zonesByWorldId = new Map<number, readonly WorldZoneDefinition[]>();
  private readonly adjacentEdgesByMapId = new Map<number, readonly WorldZoneAdjacentEdge[]>();

  constructor(zones: readonly WorldZoneDefinitionInput[]) {
    const grouped = new Map<number, WorldZoneDefinition[]>();
    for (const raw of zones) {
      const zone = normalizeZone(raw);
      if (this.zonesByMapId.has(zone.mapConfigId)) {
        throw new Error(`duplicate world zone mapConfigId: ${zone.mapConfigId}`);
      }
      this.zonesByMapId.set(zone.mapConfigId, zone);
      let list = grouped.get(zone.worldId);
      if (!list) {
        list = [];
        grouped.set(zone.worldId, list);
      }
      list.push(zone);
    }

    for (const [worldId, worldZones] of grouped) {
      worldZones.sort((a, b) => a.mapConfigId - b.mapConfigId);
      const edgesByMap = new Map<number, WorldZoneAdjacentEdge[]>();
      for (const zone of worldZones) edgesByMap.set(zone.mapConfigId, []);

      for (let i = 0; i < worldZones.length; i += 1) {
        const a = worldZones[i];
        for (let j = i + 1; j < worldZones.length; j += 1) {
          const b = worldZones[j];
          if (coreBoundsOverlapInterior(a.coreBounds, b.coreBounds)) {
            throw new Error(
              `world ${worldId} zones ${a.mapConfigId} and ${b.mapConfigId} have overlapping coreBounds`,
            );
          }
          // Check shared vertical seam (constant X)
          const zSpanMin = Math.max(a.coreBounds.minZ, b.coreBounds.minZ);
          const zSpanMax = Math.min(a.coreBounds.maxZ, b.coreBounds.maxZ);
          if (zSpanMax - zSpanMin > EPSILON) {
            if (Math.abs(a.coreBounds.maxX - b.coreBounds.minX) <= EPSILON) {
              edgesByMap.get(a.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: a.mapConfigId,
                toMapConfigId: b.mapConfigId,
                axis: "x",
                direction: 1,
                seamCoordinate: a.coreBounds.maxX,
                spanMin: zSpanMin,
                spanMax: zSpanMax,
              }));
              edgesByMap.get(b.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: b.mapConfigId,
                toMapConfigId: a.mapConfigId,
                axis: "x",
                direction: -1,
                seamCoordinate: b.coreBounds.minX,
                spanMin: zSpanMin,
                spanMax: zSpanMax,
              }));
            } else if (Math.abs(b.coreBounds.maxX - a.coreBounds.minX) <= EPSILON) {
              edgesByMap.get(b.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: b.mapConfigId,
                toMapConfigId: a.mapConfigId,
                axis: "x",
                direction: 1,
                seamCoordinate: b.coreBounds.maxX,
                spanMin: zSpanMin,
                spanMax: zSpanMax,
              }));
              edgesByMap.get(a.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: a.mapConfigId,
                toMapConfigId: b.mapConfigId,
                axis: "x",
                direction: -1,
                seamCoordinate: a.coreBounds.minX,
                spanMin: zSpanMin,
                spanMax: zSpanMax,
              }));
            }
          }
          // Check shared horizontal seam (constant Z)
          const xSpanMin = Math.max(a.coreBounds.minX, b.coreBounds.minX);
          const xSpanMax = Math.min(a.coreBounds.maxX, b.coreBounds.maxX);
          if (xSpanMax - xSpanMin > EPSILON) {
            if (Math.abs(a.coreBounds.maxZ - b.coreBounds.minZ) <= EPSILON) {
              edgesByMap.get(a.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: a.mapConfigId,
                toMapConfigId: b.mapConfigId,
                axis: "z",
                direction: 1,
                seamCoordinate: a.coreBounds.maxZ,
                spanMin: xSpanMin,
                spanMax: xSpanMax,
              }));
              edgesByMap.get(b.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: b.mapConfigId,
                toMapConfigId: a.mapConfigId,
                axis: "z",
                direction: -1,
                seamCoordinate: b.coreBounds.minZ,
                spanMin: xSpanMin,
                spanMax: xSpanMax,
              }));
            } else if (Math.abs(b.coreBounds.maxZ - a.coreBounds.minZ) <= EPSILON) {
              edgesByMap.get(b.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: b.mapConfigId,
                toMapConfigId: a.mapConfigId,
                axis: "z",
                direction: 1,
                seamCoordinate: b.coreBounds.maxZ,
                spanMin: xSpanMin,
                spanMax: xSpanMax,
              }));
              edgesByMap.get(a.mapConfigId)!.push(Object.freeze({
                fromMapConfigId: a.mapConfigId,
                toMapConfigId: b.mapConfigId,
                axis: "z",
                direction: -1,
                seamCoordinate: a.coreBounds.minZ,
                spanMin: xSpanMin,
                spanMax: xSpanMax,
              }));
            }
          }
        }
      }

      this.zonesByWorldId.set(worldId, Object.freeze([...worldZones]));
      for (const [mapId, edges] of edgesByMap) {
        this.adjacentEdgesByMapId.set(mapId, Object.freeze(edges));
      }
    }
  }

  GetZone(mapConfigId: number): WorldZoneDefinition | undefined {
    return this.zonesByMapId.get(mapConfigId);
  }

  RequireZone(mapConfigId: number): WorldZoneDefinition {
    const zone = this.zonesByMapId.get(mapConfigId);
    if (!zone) throw new Error(`map ${mapConfigId} is not registered in WorldZoneTopology`);
    return zone;
  }

  HasZone(mapConfigId: number): boolean {
    return this.zonesByMapId.has(mapConfigId);
  }

  ZonesInWorld(worldId: number): readonly WorldZoneDefinition[] {
    return this.zonesByWorldId.get(worldId) ?? [];
  }

  AllZones(): readonly WorldZoneDefinition[] {
    return [...this.zonesByMapId.values()];
  }

  /** 返回某 Zone 的全部共享接缝边（同时预留给 B1.5 边界视觉桥使用）。 / Returns shared seam edges for a zone (also reserved for B1.5 border visual mirror). */
  AdjacentEdges(mapConfigId: number): readonly WorldZoneAdjacentEdge[] {
    return this.adjacentEdgesByMapId.get(mapConfigId) ?? [];
  }

  LocalToWorld(mapConfigId: number, localX: number, localY: number, localZ: number): WorldPoint3D {
    const zone = this.RequireZone(mapConfigId);
    return {
      x: zone.worldOriginX + localX,
      y: zone.worldOriginY + localY,
      z: zone.worldOriginZ + localZ,
    };
  }

  WorldToLocal(mapConfigId: number, worldX: number, worldY: number, worldZ: number): WorldPoint3D {
    const zone = this.RequireZone(mapConfigId);
    return {
      x: worldX - zone.worldOriginX,
      y: worldY - zone.worldOriginY,
      z: worldZ - zone.worldOriginZ,
    };
  }

  ZoneToZoneLocal(
    sourceMapConfigId: number,
    targetMapConfigId: number,
    localX: number,
    localY: number,
    localZ: number,
  ): WorldPoint3D {
    const src = this.RequireZone(sourceMapConfigId);
    const dst = this.RequireZone(targetMapConfigId);
    if (src.worldId !== dst.worldId) {
      throw new Error(`cannot translate local coordinates across different worlds: ${src.worldId} -> ${dst.worldId}`);
    }
    return {
      x: localX + (src.worldOriginX - dst.worldOriginX),
      y: localY + (src.worldOriginY - dst.worldOriginY),
      z: localZ + (src.worldOriginZ - dst.worldOriginZ),
    };
  }

  /** 计算 Grid2D 跨区精确整数格偏移（dstCell = srcCell + delta）。 / Computes exact integer Grid2D cell delta (dstCell = srcCell + delta). */
  GridDeltaCells(
    sourceMapConfigId: number,
    targetMapConfigId: number,
    cellSizeMeters: number,
  ): { readonly deltaCellX: number; readonly deltaCellZ: number } {
    const src = this.RequireZone(sourceMapConfigId);
    const dst = this.RequireZone(targetMapConfigId);
    if (src.worldId !== dst.worldId) {
      throw new Error(`cannot compute grid delta across worlds: ${src.worldId} -> ${dst.worldId}`);
    }
    const rawX = (src.worldOriginX - dst.worldOriginX) / cellSizeMeters;
    const rawZ = (src.worldOriginZ - dst.worldOriginZ) / cellSizeMeters;
    const deltaCellX = Math.round(rawX);
    const deltaCellZ = Math.round(rawZ);
    if (Math.abs(rawX - deltaCellX) > EPSILON || Math.abs(rawZ - deltaCellZ) > EPSILON) {
      throw new Error(
        `world origins for maps ${sourceMapConfigId}->${targetMapConfigId} are not aligned to cellSizeMeters=${cellSizeMeters}`,
      );
    }
    return { deltaCellX, deltaCellZ };
  }

  /** 根据世界坐标定位归属 Zone；天然支持 4-Zone 十字角点一步直达。 / Resolves owning zone from world coordinates, supporting single-hop 4-zone diagonal crossings. */
  FindOwningZone(worldId: number, worldX: number, worldZ: number): WorldZoneDefinition | undefined {
    const zones = this.zonesByWorldId.get(worldId);
    if (!zones) return undefined;
    // Prefer strict interior or lower-bound inclusive / upper-bound exclusive convention,
    // then fall back to closed-bounds match for outer world boundary edges.
    for (const zone of zones) {
      const b = zone.coreBounds;
      if (worldX >= b.minX - EPSILON && worldX < b.maxX - EPSILON &&
          worldZ >= b.minZ - EPSILON && worldZ < b.maxZ - EPSILON) {
        return zone;
      }
    }
    for (const zone of zones) {
      const b = zone.coreBounds;
      if (worldX >= b.minX - EPSILON && worldX <= b.maxX + EPSILON &&
          worldZ >= b.minZ - EPSILON && worldZ <= b.maxZ + EPSILON) {
        return zone;
      }
    }
    return undefined;
  }

  /** 计算点位越出某 Zone 核心区边界的最大穿透深度（米）。 / Computes maximum penetration depth outside a zone's coreBounds in meters. */
  PenetrationOutsideCore(mapConfigId: number, worldX: number, worldZ: number): number {
    const zone = this.RequireZone(mapConfigId);
    const b = zone.coreBounds;
    const dx = worldX < b.minX ? b.minX - worldX : (worldX > b.maxX ? worldX - b.maxX : 0);
    const dz = worldZ < b.minZ ? b.minZ - worldZ : (worldZ > b.maxZ ? worldZ - b.maxZ : 0);
    return Math.max(dx, dz);
  }

  /** 启动期全量空间对齐、物理裙边（含 3x3 占地留边）与刷怪/NPC 净空强校验。 / Startup validation for spatial alignment, physical skirts (including 3x3 footprint), and spawn/NPC border clearance. */
  ValidateSpatialAndContent(
    inputs: ReadonlyMap<number, ZoneSpatialCheckInput> | readonly ZoneSpatialCheckInput[],
  ): void {
    const byMapId: ReadonlyMap<number, ZoneSpatialCheckInput> = Array.isArray(inputs)
      ? new Map(inputs.map((item) => [item.mapConfigId, item]))
      : (inputs as ReadonlyMap<number, ZoneSpatialCheckInput>);

    for (const [worldId, zones] of this.zonesByWorldId) {
      let expectedSpatialMode: SpatialMode | undefined;
      let expectedCellSize: number | undefined;
      let expectedFixedUpdateMs: number | undefined;
      const anchor = zones[0];

      for (const zone of zones) {
        const spatial = byMapId.get(zone.mapConfigId);
        if (!spatial) {
          throw new Error(`world ${worldId} zone ${zone.mapConfigId} is missing spatial check input`);
        }
        if (expectedSpatialMode === undefined) {
          expectedSpatialMode = spatial.spatialMode;
          expectedCellSize = spatial.cellSizeMeters;
          expectedFixedUpdateMs = spatial.fixedUpdateMs;
        } else {
          if (spatial.spatialMode !== expectedSpatialMode) {
            throw new Error(`world ${worldId} zone ${zone.mapConfigId} spatialMode mismatch`);
          }
          if (Math.abs(spatial.cellSizeMeters - expectedCellSize!) > EPSILON) {
            throw new Error(`world ${worldId} zone ${zone.mapConfigId} cellSizeMeters mismatch`);
          }
          if (
            expectedFixedUpdateMs !== undefined &&
            spatial.fixedUpdateMs !== undefined &&
            spatial.fixedUpdateMs !== expectedFixedUpdateMs
          ) {
            throw new Error(`world ${worldId} zone ${zone.mapConfigId} fixedUpdateMs mismatch`);
          }
        }

        if (spatial.spatialMode === SpatialMode.Grid2D) {
          this.GridDeltaCells(anchor.mapConfigId, zone.mapConfigId, spatial.cellSizeMeters);
          const phys = ComputeGrid2DPhysicalWorldBounds(
            zone,
            spatial.widthCells,
            spatial.depthCells,
            spatial.cellSizeMeters,
          );
          const core = zone.coreBounds;
          if (
            phys.minX > core.minX + EPSILON ||
            phys.maxX < core.maxX - EPSILON ||
            phys.minZ > core.minZ + EPSILON ||
            phys.maxZ < core.maxZ - EPSILON
          ) {
            throw new Error(
              `world ${worldId} zone ${zone.mapConfigId} physical Grid2D bounds [${phys.minX}..${phys.maxX}, ${phys.minZ}..${phys.maxZ}] do not cover coreBounds [${core.minX}..${core.maxX}, ${core.minZ}..${core.maxZ}]`,
            );
          }

          const requiredSkirt = zone.combatExitMarginMeters + zone.safetyBufferMeters;
          const edges = this.AdjacentEdges(zone.mapConfigId);
          for (const edge of edges) {
            let actualSkirt = 0;
            if (edge.axis === "x" && edge.direction === 1) actualSkirt = phys.maxX - core.maxX;
            else if (edge.axis === "x" && edge.direction === -1) actualSkirt = core.minX - phys.minX;
            else if (edge.axis === "z" && edge.direction === 1) actualSkirt = phys.maxZ - core.maxZ;
            else actualSkirt = core.minZ - phys.minZ;
            if (actualSkirt + EPSILON < requiredSkirt) {
              throw new Error(
                `world ${worldId} zone ${zone.mapConfigId} skirt on ${edge.axis}${edge.direction > 0 ? "+" : "-"} toward zone ${edge.toMapConfigId} is ${actualSkirt}m, requires >= ${requiredSkirt}m`,
              );
            }
          }
        } else if (spatial.spatialMode === SpatialMode.NavMesh3D) {
          // For NavMesh3D, validate nominal map bounding envelope covers core + skirt.
          const halfW = (spatial.widthCells * spatial.cellSizeMeters) / 2;
          const halfD = (spatial.depthCells * spatial.cellSizeMeters) / 2;
          const phys: WorldBounds2D = {
            minX: zone.worldOriginX - halfW,
            maxX: zone.worldOriginX + halfW,
            minZ: zone.worldOriginZ - halfD,
            maxZ: zone.worldOriginZ + halfD,
          };
          const core = zone.coreBounds;
          if (
            phys.minX > core.minX + EPSILON ||
            phys.maxX < core.maxX - EPSILON ||
            phys.minZ > core.minZ + EPSILON ||
            phys.maxZ < core.maxZ - EPSILON
          ) {
            throw new Error(
              `world ${worldId} NavMesh3D zone ${zone.mapConfigId} physical bounds [${phys.minX}..${phys.maxX}, ${phys.minZ}..${phys.maxZ}] do not cover coreBounds [${core.minX}..${core.maxX}, ${core.minZ}..${core.maxZ}]`,
            );
          }
          const requiredSkirt = zone.combatExitMarginMeters + zone.safetyBufferMeters;
          for (const edge of this.AdjacentEdges(zone.mapConfigId)) {
            let actualSkirt = 0;
            if (edge.axis === "x" && edge.direction === 1) actualSkirt = phys.maxX - core.maxX;
            else if (edge.axis === "x" && edge.direction === -1) actualSkirt = core.minX - phys.minX;
            else if (edge.axis === "z" && edge.direction === 1) actualSkirt = phys.maxZ - core.maxZ;
            else actualSkirt = core.minZ - phys.minZ;
            if (actualSkirt + EPSILON < requiredSkirt) {
              throw new Error(
                `world ${worldId} NavMesh3D zone ${zone.mapConfigId} skirt on ${edge.axis}${edge.direction > 0 ? "+" : "-"} is ${actualSkirt}m, requires >= ${requiredSkirt}m`,
              );
            }
          }
        }

        // Content border clearance validation (monsters + wanderRadius/waypoints, NPCs, interactables)
        if (spatial.contentPoints) {
          this.ValidateZoneContentClearance(zone.mapConfigId, spatial.contentPoints);
        }
      }
    }
  }

  /** 校验单个大世界 Zone 内的怪物（含游走半径/路径点）、NPC 与可交互物是否满足接缝有向内部净空距离。 / Validates that all monsters (including wanderRadius/waypoints), NPCs, and interactables stay inside the zone with sufficient border seam clearance. */
  ValidateZoneContentClearance(
    mapConfigId: number,
    contentPoints: readonly ZoneContentClearancePoint[],
  ): void {
    const zone = this.zonesByMapId.get(mapConfigId);
    if (!zone || zone.transitionClearanceMeters <= 0 || contentPoints.length === 0) return;
    const edges = this.AdjacentEdges(mapConfigId);
    if (edges.length === 0) return;
    for (const point of contentPoints) {
      requireFinite(point.localX, `content "${point.label}".localX`);
      requireFinite(point.localZ, `content "${point.label}".localZ`);
      const radius = point.radiusMeters ?? 0;
      requireNonNegativeFinite(radius, `content "${point.label}".radiusMeters`);
      const worldX = zone.worldOriginX + point.localX;
      const worldZ = zone.worldOriginZ + point.localZ;
      for (const edge of edges) {
        // Signed interior distance: positive when inside this zone's side of the seam, negative if placed past the seam.
        const signedInteriorDist = edge.axis === "x"
          ? (edge.direction === 1 ? edge.seamCoordinate - worldX : worldX - edge.seamCoordinate) - radius
          : (edge.direction === 1 ? edge.seamCoordinate - worldZ : worldZ - edge.seamCoordinate) - radius;
        const alongSpan = edge.axis === "x"
          ? worldZ >= edge.spanMin - radius - zone.transitionClearanceMeters &&
            worldZ <= edge.spanMax + radius + zone.transitionClearanceMeters
          : worldX >= edge.spanMin - radius - zone.transitionClearanceMeters &&
            worldX <= edge.spanMax + radius + zone.transitionClearanceMeters;
        if (alongSpan && signedInteriorDist + EPSILON < zone.transitionClearanceMeters) {
          throw new Error(
            `world ${zone.worldId} zone ${zone.mapConfigId} content "${point.label}" has signed clearance ${signedInteriorDist.toFixed(2)}m from seam to zone ${edge.toMapConfigId}, requires >= ${zone.transitionClearanceMeters}m`,
          );
        }
      }
    }
  }
}

interface UnitBoundaryState {
  lastInCombatAtMs: number;
  combatGraceStartedAtMs: number;
  nextRetryAtMs: number;
}

/** 地图内单实例玩家的边界迟滞、战斗宽限/脱战冷却与节流评估器。 / Per-map player hysteresis, combat grace (with post-leash hold), and handoff throttle tracker. */
export class ZoneBoundaryHandoffTracker {
  private readonly states = new Map<number, UnitBoundaryState>();

  constructor(
    private readonly topology: WorldZoneTopology,
    private readonly retryCooldownMs = DEFAULT_ZONE_HANDOFF_RETRY_COOLDOWN_MS,
  ) {}

  Remove(unitId: number): void {
    this.states.delete(unitId);
  }

  Clear(): void {
    this.states.clear();
  }

  /** 标记某玩家已触发一次建议，进入短暂节流窗口防止每帧重发。 / Marks a handoff hint as dispatched and applies retry cooldown throttling. */
  MarkDispatched(unitId: number, nowMs: number, cooldownMs = this.retryCooldownMs): void {
    const state = this.getOrCreate(unitId);
    state.nextRetryAtMs = nowMs + cooldownMs;
  }

  /**
   * 评估当前帧是否应当触发跨 Zone 无缝热切（只读判定，不修改实体位置）。
   * Evaluates whether the unit should trigger a seamless cross-zone handoff on this tick.
   */
  Evaluate(
    unitId: number,
    currentMapConfigId: number,
    localX: number,
    localY: number,
    localZ: number,
    isInCombat: boolean,
    nowMs: number,
    ignoreThrottle = false,
  ): ZoneBoundaryCrossing | undefined {
    const zone = this.topology.GetZone(currentMapConfigId);
    if (!zone) return undefined;

    const state = this.getOrCreate(unitId);
    if (isInCombat) {
      state.lastInCombatAtMs = nowMs;
    }

    const worldX = zone.worldOriginX + localX;
    const worldY = zone.worldOriginY + localY;
    const worldZ = zone.worldOriginZ + localZ;
    const penetration = this.topology.PenetrationOutsideCore(currentMapConfigId, worldX, worldZ);

    if (penetration <= zone.exitMarginMeters + EPSILON) {
      state.combatGraceStartedAtMs = 0;
      return undefined;
    }

    const inCombatGraceWindow = isInCombat || (
      state.lastInCombatAtMs > 0 &&
      nowMs - state.lastInCombatAtMs <= zone.combatGraceHoldMs
    );

    let effectiveMargin = zone.exitMarginMeters;
    let usedCombatGrace = false;
    if (inCombatGraceWindow) {
      if (state.combatGraceStartedAtMs === 0) {
        state.combatGraceStartedAtMs = nowMs;
      }
      if (nowMs - state.combatGraceStartedAtMs < zone.combatGraceMaxMs) {
        effectiveMargin = zone.combatExitMarginMeters;
        usedCombatGrace = true;
      }
    } else {
      state.combatGraceStartedAtMs = 0;
    }

    if (penetration <= effectiveMargin + EPSILON) {
      return undefined;
    }

    if (!ignoreThrottle && nowMs < state.nextRetryAtMs) {
      return undefined;
    }

    const targetZone = this.topology.FindOwningZone(zone.worldId, worldX, worldZ);
    if (!targetZone || targetZone.mapConfigId === currentMapConfigId) {
      return undefined;
    }

    return {
      sourceZone: zone,
      targetZone,
      worldX,
      worldY,
      worldZ,
      penetrationMeters: penetration,
      usedCombatGrace,
    };
  }

  private getOrCreate(unitId: number): UnitBoundaryState {
    let state = this.states.get(unitId);
    if (!state) {
      state = { lastInCombatAtMs: 0, combatGraceStartedAtMs: 0, nextRetryAtMs: 0 };
      this.states.set(unitId, state);
    }
    return state;
  }
}

export interface WorldTopologyCustomMapAoiTierInput {
  readonly rangeGrids: number;
  readonly syncHz: number;
}

export interface WorldTopologyCustomMapAoiInput {
  readonly gridSizeCells: number;
  readonly enterRangeGrids: number;
  readonly detachRangeGrids: number;
  readonly tiers: readonly WorldTopologyCustomMapAoiTierInput[];
}

export interface WorldTopologyCustomMapInput {
  readonly id: number;
  readonly cloneFromMapConfigId: number;
  readonly spawnX?: number;
  readonly spawnY?: number;
  readonly spawnZ?: number;
  readonly spawnYaw?: number;
  readonly entryPlayersPerTick?: number;
  readonly aoi?: WorldTopologyCustomMapAoiInput;
}

export interface WorldTopologyPackPayload {
  readonly formatVersion: 1;
  readonly zones: readonly WorldZoneDefinitionInput[];
  readonly publicMapPolicies?: readonly PublicMapPolicy[];
  readonly customMaps?: readonly WorldTopologyCustomMapInput[];
}

export interface ResolvedWorldTopologyPack {
  readonly topology: WorldZoneTopology;
  readonly publicMapPolicies: readonly PublicMapPolicy[];
  readonly customMaps: readonly WorldTopologyCustomMapInput[];
}

const PACK_TOP_KEYS = new Set(["formatVersion", "zones", "publicMapPolicies", "customMaps"]);
const CUSTOM_MAP_KEYS = new Set([
  "id",
  "cloneFromMapConfigId",
  "spawnX",
  "spawnY",
  "spawnZ",
  "spawnYaw",
  "entryPlayersPerTick",
  "aoi",
]);
const CUSTOM_MAP_AOI_KEYS = new Set(["gridSizeCells", "enterRangeGrids", "detachRangeGrids", "tiers"]);
const CUSTOM_MAP_AOI_TIER_KEYS = new Set(["rangeGrids", "syncHz"]);
const ZONE_KEYS = new Set([
  "worldId",
  "mapConfigId",
  "worldOriginX",
  "worldOriginY",
  "worldOriginZ",
  "coreBounds",
  "exitMarginMeters",
  "combatExitMarginMeters",
  "combatGraceHoldMs",
  "combatGraceMaxMs",
  "safetyBufferMeters",
  "transitionClearanceMeters",
]);
const BOUNDS_KEYS = new Set(["minX", "maxX", "minZ", "maxZ"]);
const POLICY_KEYS = new Set(["mapConfigId", "maxPlayers", "softMaxPlayers", "minChannels", "idleTimeoutMs"]);

function requireObjectWithAllowedKeys(
  value: unknown,
  allowedKeys: ReadonlySet<string>,
  requiredKeys: readonly string[],
  label: string,
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new Error(`${label} contains unknown field: ${key}`);
  }
  for (const key of requiredKeys) {
    if (!Object.hasOwn(record, key)) throw new Error(`${label} is missing required field: ${key}`);
  }
  return record;
}

/** 构建工具与运行时共用拓扑数据包校验；拒绝未知字段、非法几何和冲突分片策略。 / Shared build/runtime validator for world-topology data packs. */
export function ValidateWorldTopologyPayload(value: unknown): WorldTopologyPackPayload {
  const payload = requireObjectWithAllowedKeys(
    value,
    PACK_TOP_KEYS,
    ["formatVersion", "zones"],
    "world topology",
  );
  if (payload.formatVersion !== 1 || !Array.isArray(payload.zones) || payload.zones.length === 0 || payload.zones.length > 1024) {
    throw new Error("world topology requires formatVersion=1 and 1..1024 zones");
  }
  const zones: WorldZoneDefinitionInput[] = payload.zones.map((raw, index) => {
    const entry = requireObjectWithAllowedKeys(
      raw,
      ZONE_KEYS,
      ["worldId", "mapConfigId", "worldOriginX", "worldOriginZ", "coreBounds"],
      `world topology zone[${index}]`,
    );
    const bounds = requireObjectWithAllowedKeys(
      entry.coreBounds,
      BOUNDS_KEYS,
      ["minX", "maxX", "minZ", "maxZ"],
      `world topology zone[${index}].coreBounds`,
    );
    const zone: WorldZoneDefinitionInput = {
      worldId: entry.worldId as number,
      mapConfigId: entry.mapConfigId as number,
      worldOriginX: entry.worldOriginX as number,
      ...(entry.worldOriginY !== undefined ? { worldOriginY: entry.worldOriginY as number } : {}),
      worldOriginZ: entry.worldOriginZ as number,
      coreBounds: Object.freeze({
        minX: bounds.minX as number,
        maxX: bounds.maxX as number,
        minZ: bounds.minZ as number,
        maxZ: bounds.maxZ as number,
      }),
      ...(entry.exitMarginMeters !== undefined ? { exitMarginMeters: entry.exitMarginMeters as number } : {}),
      ...(entry.combatExitMarginMeters !== undefined ? { combatExitMarginMeters: entry.combatExitMarginMeters as number } : {}),
      ...(entry.combatGraceHoldMs !== undefined ? { combatGraceHoldMs: entry.combatGraceHoldMs as number } : {}),
      ...(entry.combatGraceMaxMs !== undefined ? { combatGraceMaxMs: entry.combatGraceMaxMs as number } : {}),
      ...(entry.safetyBufferMeters !== undefined ? { safetyBufferMeters: entry.safetyBufferMeters as number } : {}),
      ...(entry.transitionClearanceMeters !== undefined ? { transitionClearanceMeters: entry.transitionClearanceMeters as number } : {}),
    };
    return Object.freeze(zone);
  });
  // 运行几何与接缝合法性校验。 / Validate zone geometry and seams eagerly.
  new WorldZoneTopology(zones);

  let publicMapPolicies: readonly PublicMapPolicy[] | undefined;
  if (payload.publicMapPolicies !== undefined) {
    if (!Array.isArray(payload.publicMapPolicies) || payload.publicMapPolicies.length > 1024) {
      throw new Error("world topology publicMapPolicies must be an array of at most 1024 entries");
    }
    const seen = new Set<number>();
    publicMapPolicies = Object.freeze(payload.publicMapPolicies.map((raw, index) => {
      const entry = requireObjectWithAllowedKeys(
        raw,
        POLICY_KEYS,
        ["mapConfigId", "maxPlayers", "minChannels", "idleTimeoutMs"],
        `world topology publicMapPolicies[${index}]`,
      );
      const mapConfigId = entry.mapConfigId as number;
      const maxPlayers = entry.maxPlayers as number;
      const softMaxPlayers = entry.softMaxPlayers as number | undefined;
      const effectiveSoft = softMaxPlayers ?? maxPlayers;
      const minChannels = entry.minChannels as number;
      const idleTimeoutMs = entry.idleTimeoutMs as number;
      if (
        !Number.isSafeInteger(mapConfigId) || mapConfigId <= 0 ||
        !Number.isSafeInteger(maxPlayers) || maxPlayers <= 0 ||
        !Number.isSafeInteger(effectiveSoft) || effectiveSoft <= 0 || effectiveSoft > maxPlayers ||
        !Number.isSafeInteger(minChannels) || minChannels < 1 ||
        !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 30_000 ||
        seen.has(mapConfigId)
      ) {
        throw new Error(`world topology publicMapPolicies[${index}] is invalid or duplicate`);
      }
      seen.add(mapConfigId);
      return Object.freeze({
        mapConfigId,
        maxPlayers,
        ...(softMaxPlayers !== undefined ? { softMaxPlayers } : {}),
        minChannels,
        idleTimeoutMs,
      });
    }));
  }

  let customMaps: readonly WorldTopologyCustomMapInput[] | undefined;
  if (payload.customMaps !== undefined) {
    if (!Array.isArray(payload.customMaps) || payload.customMaps.length > 1024) {
      throw new Error("world topology customMaps must be an array of at most 1024 entries");
    }
    const seenCustom = new Set<number>();
    customMaps = Object.freeze(payload.customMaps.map((raw, index) => {
      const entry = requireObjectWithAllowedKeys(
        raw,
        CUSTOM_MAP_KEYS,
        ["id", "cloneFromMapConfigId"],
        `world topology customMaps[${index}]`,
      );
      const id = entry.id as number;
      const cloneFromMapConfigId = entry.cloneFromMapConfigId as number;
      if (
        !Number.isSafeInteger(id) || id <= 0 ||
        !Number.isSafeInteger(cloneFromMapConfigId) || cloneFromMapConfigId <= 0 ||
        id === cloneFromMapConfigId ||
        seenCustom.has(id)
      ) {
        throw new Error(`world topology customMaps[${index}] is invalid or duplicate`);
      }
      for (const field of ["spawnX", "spawnY", "spawnZ", "spawnYaw"] as const) {
        if (entry[field] !== undefined && (typeof entry[field] !== "number" || !Number.isFinite(entry[field] as number))) {
          throw new Error(`world topology customMaps[${index}].${field} must be finite`);
        }
      }
      let entryPlayersPerTick: number | undefined;
      if (entry.entryPlayersPerTick !== undefined) {
        const rate = entry.entryPlayersPerTick as number;
        if (!Number.isSafeInteger(rate) || rate <= 0 || rate > 10_000) {
          throw new Error(`world topology customMaps[${index}].entryPlayersPerTick must be 1..10000`);
        }
        entryPlayersPerTick = rate;
      }
      let aoi: WorldTopologyCustomMapAoiInput | undefined;
      if (entry.aoi !== undefined) {
        const rawAoi = requireObjectWithAllowedKeys(
          entry.aoi,
          CUSTOM_MAP_AOI_KEYS,
          ["gridSizeCells", "enterRangeGrids", "detachRangeGrids", "tiers"],
          `world topology customMaps[${index}].aoi`,
        );
        const gridSizeCells = rawAoi.gridSizeCells as number;
        const enterRangeGrids = rawAoi.enterRangeGrids as number;
        const detachRangeGrids = rawAoi.detachRangeGrids as number;
        if (
          !Number.isSafeInteger(gridSizeCells) || gridSizeCells <= 0 ||
          !Number.isSafeInteger(enterRangeGrids) || enterRangeGrids <= 0 || enterRangeGrids % 2 !== 1 ||
          !Number.isSafeInteger(detachRangeGrids) || detachRangeGrids < enterRangeGrids || detachRangeGrids % 2 !== 1 ||
          !Array.isArray(rawAoi.tiers) || rawAoi.tiers.length === 0 || rawAoi.tiers.length > 8
        ) {
          throw new Error(`world topology customMaps[${index}].aoi has invalid grid/range/tiers`);
        }
        const seenRanges = new Set<number>();
        const tiers = Object.freeze(rawAoi.tiers.map((rawTier, tierIdx) => {
          const tier = requireObjectWithAllowedKeys(
            rawTier,
            CUSTOM_MAP_AOI_TIER_KEYS,
            ["rangeGrids", "syncHz"],
            `world topology customMaps[${index}].aoi.tiers[${tierIdx}]`,
          );
          const rangeGrids = tier.rangeGrids as number;
          const syncHz = tier.syncHz as number;
          if (
            !Number.isSafeInteger(rangeGrids) || rangeGrids <= 0 || rangeGrids % 2 !== 1 ||
            seenRanges.has(rangeGrids) ||
            typeof syncHz !== "number" || !Number.isFinite(syncHz) || syncHz <= 0
          ) {
            throw new Error(`world topology customMaps[${index}].aoi.tiers[${tierIdx}] is invalid`);
          }
          seenRanges.add(rangeGrids);
          return Object.freeze({ rangeGrids, syncHz });
        }));
        if (Math.max(...tiers.map((t) => t.rangeGrids)) < detachRangeGrids) {
          throw new Error(`world topology customMaps[${index}].aoi max tier rangeGrids must be >= detachRangeGrids`);
        }
        aoi = Object.freeze({ gridSizeCells, enterRangeGrids, detachRangeGrids, tiers });
      }
      seenCustom.add(id);
      return Object.freeze({
        id,
        cloneFromMapConfigId,
        ...(entry.spawnX !== undefined ? { spawnX: entry.spawnX as number } : {}),
        ...(entry.spawnY !== undefined ? { spawnY: entry.spawnY as number } : {}),
        ...(entry.spawnZ !== undefined ? { spawnZ: entry.spawnZ as number } : {}),
        ...(entry.spawnYaw !== undefined ? { spawnYaw: entry.spawnYaw as number } : {}),
        ...(entryPlayersPerTick !== undefined ? { entryPlayersPerTick } : {}),
        ...(aoi !== undefined ? { aoi } : {}),
      });
    }));
  }

  return Object.freeze({
    formatVersion: 1,
    zones: Object.freeze(zones),
    ...(publicMapPolicies !== undefined ? { publicMapPolicies } : {}),
    ...(customMaps !== undefined ? { customMaps } : {}),
  });
}

/** 校验并解析运行时数据包；未挂载数据包时返回 undefined，保持传统非无缝模式零侵入。 / Validates and resolves the runtime data pack, returning undefined when absent. */
export function ResolveWorldTopologyPack(pack?: RuntimeDataPack): ResolvedWorldTopologyPack | undefined {
  if (!pack) return undefined;
  if (pack.id !== WORLD_TOPOLOGY_PACK_ID || pack.ownerModuleId !== WORLD_TOPOLOGY_OWNER) {
    throw new Error("world topology pack has the wrong module identity");
  }
  const payload = ValidateWorldTopologyPayload(pack.payload);
  return Object.freeze({
    topology: new WorldZoneTopology(payload.zones),
    publicMapPolicies: payload.publicMapPolicies ?? Object.freeze([]),
    customMaps: payload.customMaps ?? Object.freeze([]),
  });
}

/** 进程级大世界拓扑注册表；默认空，不干扰传统非无缝地图单测与示例。 / Process-level world topology registry; empty by default to keep legacy maps unaffected. */
export class WorldTopologyRegistry {
  private static current: WorldZoneTopology | undefined;
  private static loadedPack: RuntimeDataPack | undefined;
  private static loadedResolved: ResolvedWorldTopologyPack | undefined;

  static Get(): WorldZoneTopology | undefined {
    return this.current;
  }

  static Configure(topology: WorldZoneTopology | undefined): void {
    this.current = topology;
    this.loadedPack = undefined;
    this.loadedResolved = undefined;
  }

  /** 从运行时数据包幂等加载并激活大世界拓扑；未传数据包时不做任何修改。 / Idempotently loads and activates world topology from a runtime data pack. */
  static LoadFromDataPack(pack?: RuntimeDataPack): ResolvedWorldTopologyPack | undefined {
    if (!pack) return undefined;
    if (this.loadedPack === pack && this.loadedResolved) {
      this.current = this.loadedResolved.topology;
      return this.loadedResolved;
    }
    const resolved = ResolveWorldTopologyPack(pack);
    if (!resolved) return undefined;
    this.current = resolved.topology;
    this.loadedPack = pack;
    this.loadedResolved = resolved;
    return resolved;
  }

  static Reset(): void {
    this.current = undefined;
    this.loadedPack = undefined;
    this.loadedResolved = undefined;
  }
}
