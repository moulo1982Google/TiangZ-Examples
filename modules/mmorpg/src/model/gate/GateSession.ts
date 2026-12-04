import { Session, actor } from "#tiangz/core";
import type { GatePlayerRoute } from "./GatePlayerRoute";

/** Gate连接允许RPC跨await并发；需要一致性的玩家状态由GateScene按账号显式加锁。 / Gate RPCs may overlap across awaits; GateScene explicitly locks account state that requires consistency. */
@actor({ mailbox: "unordered" })
export class GateSession extends Session {
  account = "";
  characterId = 0n;
  playerConfigId = 0;
  token = "";
  route: GatePlayerRoute | null = null;
  needsSecondEnter = false;
  supportsSeamlessHandoff = false;
  lastMapId = 0;
  lastMapInstanceId = 0n;

  /** 绑定本次物理连接的认证信息与长期玩家路由；地图位置不属于 Session。 / Binds authentication and the long-lived player route; map location does not belong to this Session. */
  BindLogin(
    account: string,
    token: string,
    route: GatePlayerRoute,
    supportsSeamlessHandoff = false,
    lastMapId = 0,
    lastMapInstanceId = 0n,
  ): void {
    this.account = account;
    this.characterId = route.characterId;
    this.playerConfigId = route.playerConfigId;
    this.token = token;
    this.route = route;
    this.needsSecondEnter = route.map !== undefined;
    this.supportsSeamlessHandoff = supportsSeamlessHandoff;
    this.lastMapId = lastMapId;
    this.lastMapInstanceId = lastMapInstanceId;
  }

  /**
   * 使旧物理连接上的会话立即失去业务所有权；不能只依赖Socket关闭，因为在途Handler可能仍会继续执行。
   * Invalidates business ownership on a superseded physical connection; a
   * socket close alone is insufficient because an in-flight Handler may still
   * continue after the transport close is queued.
   */
  Invalidate(): void {
    this.account = "";
    this.characterId = 0n;
    this.playerConfigId = 0;
    this.token = "";
    this.route = null;
    this.needsSecondEnter = false;
    this.supportsSeamlessHandoff = false;
    this.lastMapId = 0;
    this.lastMapInstanceId = 0n;
  }

  get IsAuthenticated(): boolean {
    return this.account.length > 0 && this.token.length > 0;
  }
}
