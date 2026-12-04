import type { SceneConfig, SceneMessageHelper } from "#tiangz/core";
import { PublicMapMessages } from "../generated/server/demo/protocol/messageDescriptors";
import { PublicMapHostProtocol, PublicMapProtocol } from "../generated/server/demo/protocol/rpcs";

export interface PublicMapAcquireOptions {
  readonly preferredInstanceId?: bigint;
  readonly chaseTargetCharacterId?: bigint;
  readonly partyNamespace?: string;
}

/** 公共地图业务入口；调用方只选择模板与偏好实例，不选择进程。 / Public-map facade; callers select a template and optional instance affinity, never a process. */
export class PublicMapProxy {
  constructor(private readonly scenes: SceneMessageHelper) {}

  /** 预留已鉴权角色的进图名额；到期后必须重新申请。 / Reserves admission for an authenticated character; expired reservations must be reacquired. */
  Acquire(
    mapConfigId: number,
    characterId: bigint,
    preferredOrOptions: bigint | PublicMapAcquireOptions = 0n,
  ) {
    const options = typeof preferredOrOptions === "bigint"
      ? { preferredInstanceId: preferredOrOptions }
      : preferredOrOptions;
    return this.scenes.callOne("MapManager", PublicMapProtocol.Acquire, {
      mapConfigId,
      characterId,
      preferredInstanceId: options.preferredInstanceId ?? 0n,
      chaseTargetCharacterId: options.chaseTargetCharacterId,
      partyNamespace: options.partyNamespace,
    });
  }

  /** 获取分线列表供业务投影给客户端，不暴露宿主地址到UI。 / Lists channels for business projection without exposing host endpoints in UI. */
  List(mapConfigId: number) {
    return this.scenes.callOne("MapManager", PublicMapProtocol.List, { mapConfigId });
  }

  /** 迁移中止或取消时按 reservationId 精确释放目标宿主预留席位。 / Releases a target-host seat reservation by exact reservationId on transfer cancellation. */
  ReleaseReservation(
    mapHost: SceneConfig,
    mapInstanceId: bigint,
    characterId: bigint,
    reservationId: string,
  ) {
    if (!reservationId) return Promise.resolve({ released: false });
    return this.scenes.call(mapHost, PublicMapHostProtocol.ReleaseReservation, {
      mapInstanceId,
      characterId,
      reservationId,
    });
  }

  /** 玩家跨Zone落定某分片后异步通知MapManager更新短时效跨区去向表。 / Notifies MapManager after a player lands on a zone shard to update short-TTL crossing affinity hints. */
  RecordZoneCrossing(
    characterId: bigint,
    mapConfigId: number,
    mapInstanceId: bigint,
    channelId: number,
  ): void {
    const manager = this.scenes.many("MapManager")[0];
    if (!manager) return;
    void Promise.resolve(this.scenes.send(manager, PublicMapMessages.RecordZoneCrossing, {
      characterId,
      mapConfigId,
      mapInstanceId,
      channelId,
    })).catch(() => undefined);
  }
}
