import {
  EntryScene,
  RuntimeDataPackRegistry,
  entryScene,
  applyEntityExtensions,
  type RuntimeEntrySceneConfig,
  type SceneMetricsSnapshot,
} from "#tiangz/core";
import { MapHostComponent } from "../mapHost/MapHostComponent";
import { MAP_DEPLOYMENT_PACK_ID, ResolveMapHostDeployment } from "../mapHost/MapHostDeployment";
import { MapContentProfileComponent } from "../map/MapContentProfileComponent";
import { GameConfigs } from "../generated/facade";
import {
  WORLD_TOPOLOGY_PACK_ID,
  WorldTopologyRegistry,
  type ZoneContentClearancePoint,
  type ZoneSpatialCheckInput,
} from "../world/WorldZoneTopology";
import { PlayerDirectoryComponent } from "../mapHost/PlayerDirectoryComponent";
import { DynamicMapLifecycleComponent } from "../mapHost/DynamicMapLifecycleComponent";
import { MapHostRegistrationComponent } from "../mapHost/MapHostRegistrationComponent";
import { CreatePlayerRepository } from "../persistence/DbProxyPlayerRepository";
import type { G2M_QueryPlayerOffline, M2G_QueryPlayerOffline } from "../generated/server/demo/protocol/messages";

@entryScene()
export class MapHostScene extends EntryScene {
  protected override readonly mailbox = "unordered" as const;
  private readonly mapHost: MapHostComponent;


  constructor(config: RuntimeEntrySceneConfig) {
    // 在创建 Scene/组件前拒绝部署冲突，避免已开始的资源需要回滚。
    // Reject deployment conflicts before constructing the Scene or its components.
    const deployment = ResolveMapHostDeployment(config.self, RuntimeDataPackRegistry.Instance.TryGet(MAP_DEPLOYMENT_PACK_ID));
    super(config);
    this.AddComponent(PlayerDirectoryComponent);
    const mapContent = this.AddComponent(MapContentProfileComponent);
    this.mapHost = this.AddComponent(
      MapHostComponent,
      CreatePlayerRepository(config.process),
      deployment,
    );
    this.AddComponent(DynamicMapLifecycleComponent);
    this.AddComponent(MapHostRegistrationComponent);
    applyEntityExtensions(this);
    const resolvedTopology = WorldTopologyRegistry.LoadFromDataPack(
      RuntimeDataPackRegistry.Instance.TryGet(WORLD_TOPOLOGY_PACK_ID),
    );
    if (resolvedTopology && resolvedTopology.customMaps.length > 0) {
      for (const custom of resolvedTopology.customMaps) {
        const template = mapContent.Resolve(custom.cloneFromMapConfigId);
        if (!template) {
          throw new Error(`world topology customMap ${custom.id} references missing template ${custom.cloneFromMapConfigId}`);
        }
        const cold = GameConfigs.MapConfig.TryGet(custom.cloneFromMapConfigId);
        mapContent.Register(WORLD_TOPOLOGY_PACK_ID, [
          {
            id: custom.id,
            entryPlayersPerTick: template.entryPlayersPerTick,
            entryQueueCapacity: template.entryQueueCapacity,
            aoi: template.aoi,
            spatial: {
              ...template.spatial,
              ...(cold?.navigationVersion ? { navigationVersion: cold.navigationVersion } : {}),
              spawnX: custom.spawnX ?? template.spatial.spawnX,
              spawnY: custom.spawnY ?? template.spatial.spawnY,
              spawnZ: custom.spawnZ ?? template.spatial.spawnZ,
              spawnYaw: custom.spawnYaw ?? template.spatial.spawnYaw,
            },
          },
        ]);
      }
    }
    mapContent.Seal();
    if (resolvedTopology) {
      const checks: ZoneSpatialCheckInput[] = [];
      const monsterAreas = GameConfigs.MonsterAreaConfig.GetAll();
      const fixedUpdateMs = config.process.game?.fixedUpdateMs;
      for (const zone of resolvedTopology.topology.AllZones()) {
        const resolvedMap = mapContent.Resolve(zone.mapConfigId);
        if (!resolvedMap) {
          throw new Error(`world topology references unknown mapConfigId: ${zone.mapConfigId}`);
        }
        const contentPoints: ZoneContentClearancePoint[] = monsterAreas
          .filter((area) => area.mapConfigId === zone.mapConfigId)
          .map((area) => ({
            label: `monsterArea#${area.id}`,
            localX: area.spawnX,
            localZ: area.spawnZ,
          }));
        if (zone.mapConfigId === 100) {
          contentPoints.push(
            { label: "starterNpc#9001", localX: resolvedMap.spatial.spawnX + 3, localZ: resolvedMap.spatial.spawnZ },
            { label: "starterShopNpc#9002", localX: resolvedMap.spatial.spawnX + 8, localZ: resolvedMap.spatial.spawnZ },
          );
        }
        checks.push({
          mapConfigId: zone.mapConfigId,
          spatialMode: resolvedMap.spatial.spatialMode,
          widthCells: resolvedMap.spatial.widthCells,
          depthCells: resolvedMap.spatial.depthCells,
          cellSizeMeters: resolvedMap.spatial.cellSizeMeters,
          ...(fixedUpdateMs !== undefined ? { fixedUpdateMs } : {}),
          contentPoints,
        });
      }
      resolvedTopology.topology.ValidateSpatialAndContent(checks);
    }
    this.mapHost.InitializeStaticMaps();
  }

  override metricsSnapshot(): SceneMetricsSnapshot {
    const metrics = super.metricsSnapshot();
    metrics.customMetrics.push(...this.mapHost.BroadcastMetricSnapshots());
    return metrics;
  }

  /** 查询本宿主保留的离线成功证据，不向外暴露玩家目录写入能力。 / Queries offline completion evidence retained by this host without exposing directory mutation APIs. */
  QueryPlayerOffline(request: G2M_QueryPlayerOffline): M2G_QueryPlayerOffline {
    return { unitId: request.unitId,
      completed: this.GetComponent(PlayerDirectoryComponent).HasCompletedOffline(request) };
  }

  protected override onStop(): Promise<void> {
    return this.mapHost.Shutdown("map-host-stopping");
  }
}
