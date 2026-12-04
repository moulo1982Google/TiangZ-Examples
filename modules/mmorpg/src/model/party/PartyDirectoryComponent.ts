import { Component, component, type HostDbProxyRecords } from "#tiangz/core";
import type { PartyMemberSnapshot, MM2S_PartyAction, S2MM_PartyAction } from "../generated/server/demo/protocol/messages";

/** 模块配置的会话队伍预算和过期时间，不包含具体玩法知识。 / Module-owned session-party limits without game-specific rules. */
export interface PartyDirectoryPolicy {
  readonly persistent?: boolean;
  readonly maxMembers: number;
  readonly invitationMs: number;
  readonly offlineRetentionMs: number;
}
export interface PartyPresence {
  member: PartyMemberSnapshot;
  lastSeenAt: number;
}
export interface PartyRecord {
  id: bigint;
  leaderId: bigint;
  revision: number;
  members: bigint[];
}
export interface PartyInvitation {
  id: string;
  partyId: bigint;
  recipientId: bigint;
  expiresAt: number;
}
export interface PartyDirectoryDomain {
  policy: Readonly<PartyDirectoryPolicy>;
  persistedRevision?: bigint;
  parties: Map<bigint, PartyRecord>;
  membership: Map<bigint, bigint>;
  presence: Map<bigint, PartyPresence>;
  invitations: Map<string, PartyInvitation>;
  receipts: Map<string, {fingerprint: string; expiresAt: number}>;
}

/** MapManager拥有的队伍会话；多游戏namespace互不串队。 / MapManager-owned party sessions isolated by game namespace. */
@component()
export class PartyDirectoryComponent extends Component {
  protected records: HostDbProxyRecords | undefined = undefined;
  protected readonly domains = new Map<string, PartyDirectoryDomain>();

  /** 只读查询角色所在队伍的成员列表与队长；供 MapManager 组队亲和选片使用，不修改队伍状态。 / Read-only lookup of party leader and member character IDs for MapManager party-affinity shard placement. */
  MemberIdsOf(
    characterId: bigint,
    namespace?: string,
  ): { readonly leaderId: bigint; readonly members: readonly bigint[] } | undefined {
    const inspectDomain = (domain: PartyDirectoryDomain | undefined) => {
      if (!domain) return undefined;
      const partyId = domain.membership.get(characterId);
      if (!partyId) return undefined;
      const party = domain.parties.get(partyId);
      if (!party) return undefined;
      return { leaderId: party.leaderId, members: [...party.members] };
    };
    if (namespace) return inspectDomain(this.domains.get(namespace));
    const preferred = inspectDomain(this.domains.get("org.tiangz.mmorpg"));
    if (preferred) return preferred;
    for (const domain of this.domains.values()) {
      const found = inspectDomain(domain);
      if (found) return found;
    }
    return undefined;
  }
}
export interface PartyDirectoryComponent {
  /** Factory中注册独立策略；同namespace不可覆盖。 / Registers an immutable namespace policy at the Factory boundary. */
  Register(namespace: string, policy: PartyDirectoryPolicy): void;
  /** 单线程同步完成版本检查与成员变更；调用前完成异步身份验证。 / Atomically validates revisions and mutates membership after asynchronous authentication. */
  Act(request: S2MM_PartyAction): MM2S_PartyAction;
  /** 持久模式通过场景锁和 DBProxy CAS 提交，成功后才发布内存状态。 / Durable transitions commit under scene lock and DBProxy CAS before publishing memory. */
  Execute(request: S2MM_PartyAction): Promise<MM2S_PartyAction>;
}
