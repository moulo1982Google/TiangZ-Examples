import { Component, component } from "#tiangz/core";

export const DEFAULT_ENGAGEMENT_TTL_MS = 20_000;

export interface RecentEngagementTransferState {
  readonly targetCharacterId: bigint;
  readonly expiresAtMs: number;
}

/**
 * 服务端权威玩家近期交战记录组件，仅由服务端合法 PvP/对抗结算写入，绝不信任客户端上报。
 * 用于 B1 追击亲和性（Chase Affinity）扩展钩子，使追击者跨界后优先落入目标所在分片。
 *
 * Server-authoritative recent player-engagement record for B1 Chase Affinity.
 * Only server combat hooks may write it; never populated from untrusted client payloads.
 */
@component()
export class RecentEngagementComponent extends Component {
  private targetCharacterId = 0n;
  private expiresAtMs = 0;

  RecordEngagement(
    targetCharacterId: bigint,
    nowMs = Date.now(),
    ttlMs = DEFAULT_ENGAGEMENT_TTL_MS,
  ): void {
    if (targetCharacterId <= 0n || ttlMs <= 0) return;
    this.targetCharacterId = targetCharacterId;
    this.expiresAtMs = nowMs + ttlMs;
  }

  ActiveTargetCharacterId(nowMs = Date.now()): bigint {
    if (this.targetCharacterId <= 0n || nowMs >= this.expiresAtMs) {
      this.targetCharacterId = 0n;
      this.expiresAtMs = 0;
      return 0n;
    }
    return this.targetCharacterId;
  }

  Clear(): void {
    this.targetCharacterId = 0n;
    this.expiresAtMs = 0;
  }

  CaptureTransfer(nowMs = Date.now()): RecentEngagementTransferState {
    const active = this.ActiveTargetCharacterId(nowMs);
    return {
      targetCharacterId: active,
      expiresAtMs: active > 0n ? this.expiresAtMs : 0,
    };
  }

  RestoreTransfer(state: RecentEngagementTransferState | undefined, nowMs = Date.now()): void {
    if (!state || state.targetCharacterId <= 0n || state.expiresAtMs <= nowMs) {
      this.Clear();
      return;
    }
    this.targetCharacterId = state.targetCharacterId;
    this.expiresAtMs = state.expiresAtMs;
  }
}
