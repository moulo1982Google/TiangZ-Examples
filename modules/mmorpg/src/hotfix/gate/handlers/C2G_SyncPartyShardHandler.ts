import {
  GateProtocol,
  GateScene,
  GateSession,
  type C2G_SyncPartyShard,
  type G2C_SyncPartyShard,
} from "#tiangz/module";
import { sessionRpcHandler, type SessionRpcHandler } from "#tiangz/model";

@sessionRpcHandler(GateScene, GateProtocol.SyncPartyShard)
export class C2G_SyncPartyShardHandler implements SessionRpcHandler<
  GateScene,
  GateSession,
  C2G_SyncPartyShard,
  G2C_SyncPartyShard
> {
  /** 非战斗态原地无感切换至队长所在同区域分片。 / Seamlessly switches an out-of-combat player in-place to their party leader's shard. */
  handle(
    scene: GateScene,
    session: GateSession,
    request: C2G_SyncPartyShard,
  ): Promise<G2C_SyncPartyShard> {
    return scene.SyncPartyShard(session, request);
  }
}
