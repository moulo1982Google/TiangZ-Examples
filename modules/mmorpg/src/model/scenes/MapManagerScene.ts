import {
  EntryScene,
  RuntimeDataPackRegistry,
  entryScene,
  message,
  applyEntityExtensions,
  type RuntimeEntrySceneConfig,
  type SceneMetricsSnapshot,
} from "#tiangz/core";
import { MapManagerComponent } from "../mapManager/MapManagerComponent";
import { PublicMapMessages } from "../generated/server/demo/protocol/messageDescriptors";
import type { S2MM_RecordZoneCrossing } from "../generated/server/demo/protocol/messages";
import { WORLD_TOPOLOGY_PACK_ID, WorldTopologyRegistry } from "../world/WorldZoneTopology";

/** 动态地图的单例调度入口；它可以与LoginMgr共享Process，也可以独立部署。 / Singleton scheduler for dynamic maps; it may share a Process with LoginMgr or be deployed separately. */
@entryScene()
export class MapManagerScene extends EntryScene {
  protected override readonly mailbox = "unordered" as const;
  private readonly manager: MapManagerComponent;

  constructor(config: RuntimeEntrySceneConfig) {
    super(config);
    this.manager = this.AddComponent(MapManagerComponent);
    const resolvedTopology = WorldTopologyRegistry.LoadFromDataPack(
      RuntimeDataPackRegistry.Instance.TryGet(WORLD_TOPOLOGY_PACK_ID),
    );
    if (resolvedTopology && resolvedTopology.publicMapPolicies.length > 0) {
      this.manager.ConfigurePublicMaps(resolvedTopology.publicMapPolicies);
    }
    applyEntityExtensions(this);
  }

  @message(PublicMapMessages.RecordZoneCrossing)
  protected RecordZoneCrossing(payload: S2MM_RecordZoneCrossing): void {
    this.manager.RecordZoneCrossing(payload);
  }

  override metricsSnapshot(): SceneMetricsSnapshot {
    const metrics = super.metricsSnapshot();
    metrics.customMetrics.push(this.manager.Metrics());
    return metrics;
  }
}
